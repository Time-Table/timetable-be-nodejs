import { fail, send } from "../lib/http.js";
import { createSnapshot, scheduleFingerprint } from "../lib/activation.js";
import { newOid } from "../lib/ids.js";
import { isBlankHour, isDateOnlyTable, validators } from "../lib/legacy.js";
import { MAX_TRIES, TABLE_NOT_FOUND, UNCHANGED, pause, tableOf, tooBusy } from "../lib/tableState.js";
import { runValidator, wrongList, wrongText } from "../lib/validate.js";
import { counterStatement } from "../lib/visits.js";

const TABLE_COLUMNS = "table_id, oid, title, dates, start_hour, end_hour, baned_cells, version, created_at, updated_at";

/** DB 한 줄 → 기존 응답 모양. 통계용 값(creatorVisitorId, activationSnapshot)은 읽지도 내보내지도 않는다. */
export const tableJson = (row) => {
  const out = { _id: row.oid, title: row.title, tableId: row.table_id, dates: JSON.parse(row.dates) };
  if (row.start_hour !== null) out.startHour = row.start_hour;
  if (row.end_hour !== null) out.endHour = row.end_hour;
  out.banedCells = JSON.parse(row.baned_cells);
  if (row.created_at !== null) out.createdAt = row.created_at;
  if (row.updated_at !== null) out.updatedAt = row.updated_at;
  if (row.version !== null) out.__v = row.version;
  return out;
};

/** GET /tables/:tableId (공개) */
export const getTableInfo = async (req) => {
  const { tableId } = req.params;
  const row = await req.db.prepare(`SELECT ${TABLE_COLUMNS} FROM tables WHERE table_id = ?`).bind(tableId).first();
  if (!row) return fail(404, "테이블을 찾을 수 없습니다.", { queriedId: tableId });
  return send(200, { success: true, data: tableJson(row) });
};

/**
 * POST /tables (공개). 표를 만든다. 시작·끝 시각을 둘 다 비우면 날짜 투표 표다(시각·금지 칸을 저장하지 않는다).
 * 만든 때의 기준값(마감·표 모양 대표값)을 표와 활성화 장부에 적는다. 관리자 브라우저가 만든 표는 통계에서 뺀다.
 */
export const createTable = async (req) => {
  const { body, db } = req;
  const blocked = wrongText(body, ["title"]) || runValidator(validators.validateTableCreate, body) ||
    wrongList(body, ["dates", "banedCells"]);
  if (blocked) return blocked;

  const dateOnly = isBlankHour(body.startHour) && isBlankHour(body.endHour);
  const shape = {
    dates: body.dates,
    startHour: dateOnly ? undefined : body.startHour,
    endHour: dateOnly ? undefined : body.endHour,
    banedCells: dateOnly ? [] : body.banedCells ?? [],
  };
  const creator = body.creatorVisitorId;
  const creatorVisitorId = !req.isAdmin && typeof creator === "string" && creator.length > 0 && creator.length <= 64 ? creator : null;

  const tableId = crypto.randomUUID();
  const createdAt = new Date();
  const now = createdAt.toISOString();
  const snapshot = createSnapshot(shape, createdAt, req.isAdmin);

  const writes = [
    db.prepare(
      "INSERT INTO tables (table_id, oid, title, dates, start_hour, end_hour, baned_cells, creator_visitor_id, " +
        "activation_snapshot, version, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)",
    ).bind(
      tableId, newOid(), body.title, JSON.stringify(shape.dates), shape.startHour ?? null, shape.endHour ?? null,
      JSON.stringify(shape.banedCells), creatorVisitorId, JSON.stringify(snapshot), now, now,
    ),
    db.prepare(
      "INSERT INTO table_activations (table_id, version, created_at, deadline_at, excluded_reason, key_salt, " +
        "schedule_fingerprint, schedule_changed, incomplete, participants) VALUES (?, ?, ?, ?, ?, ?, ?, 0, 0, '[]')",
    ).bind(tableId, snapshot.version, snapshot.createdAt, snapshot.deadlineAt, snapshot.excludedReason, snapshot.keySalt, snapshot.scheduleFingerprint),
  ];
  if (!req.isAdmin) writes.push(counterStatement(db, "tableCreate"));
  await db.batch(writes);

  return send(200, { success: true, code: 200, message: "테이블 등록 성공", data: { tableId } });
};

/** DB 한 줄 → 응답 JSON 글자. 목록처럼 줄이 많을 때 쓴다(날짜·금지 칸은 DB의 JSON 글자를 풀지 않고 붙인다). */
const tableRaw = (row, extra = "") => {
  let out = `{"_id":${JSON.stringify(row.oid)},"title":${JSON.stringify(row.title)},"tableId":${JSON.stringify(row.table_id)},"dates":${row.dates}`;
  if (row.start_hour !== null) out += `,"startHour":${JSON.stringify(row.start_hour)}`;
  if (row.end_hour !== null) out += `,"endHour":${JSON.stringify(row.end_hour)}`;
  out += `,"banedCells":${row.baned_cells}`;
  if (row.created_at !== null) out += `,"createdAt":${JSON.stringify(row.created_at)}`;
  if (row.updated_at !== null) out += `,"updatedAt":${JSON.stringify(row.updated_at)}`;
  if (row.version !== null) out += `,"__v":${row.version}`;
  return `${out}${extra}}`;
};

/** GET /tables (관리자). 표 전부를 최근 만든 것부터, 지금 등록된 사람 수(participantCount)와 함께. */
export const getAllTables = async (req) => {
  const { results } = await req.db
    .prepare(
      `SELECT ${TABLE_COLUMNS}, (SELECT COUNT(*) FROM users u WHERE u.table_id = tables.table_id) AS participant_count ` +
        "FROM tables ORDER BY created_at DESC, rowid DESC",
    )
    .all();
  const rows = results.map((row) => tableRaw(row, `,"participantCount":${row.participant_count}`));
  return { status: 200, raw: `{"success":true,"data":[${rows.join(",")}]}` };
};

/**
 * 표가 바뀌거나 지워질 때 활성화 장부에 남기는 것(기존 recordTableChange와 같다).
 * 장부 줄이 없으면 "빠진 기록이 있을 수 있음"(incomplete)으로 만들고, 표 모양이 만들 때와 달라졌으면 schedule_changed를 켠다.
 */
const ledgerOnTableChange = (db, tableId, snapshot, changed, seenVersion) => db
  .prepare(
    "INSERT INTO table_activations (table_id, version, created_at, deadline_at, excluded_reason, key_salt, " +
      "schedule_fingerprint, schedule_changed, incomplete, participants) " +
      `SELECT ?, ?, ?, ?, ?, ?, ?, ?, 1, '[]' WHERE ${UNCHANGED} ` +
      "ON CONFLICT(table_id) DO UPDATE SET schedule_changed = MAX(schedule_changed, excluded.schedule_changed)",
  )
  .bind(
    tableId, snapshot.version, snapshot.createdAt, snapshot.deadlineAt, snapshot.excludedReason, snapshot.keySalt,
    snapshot.scheduleFingerprint, changed ? 1 : 0, tableId, seenVersion,
  );

/**
 * PATCH /tables/:tableId (관리자). 제목·날짜·시작/끝 시각·금지 칸을 바꾼다. 보내지 않은 값은 그대로 둔다.
 * 시간 표와 날짜 투표 표는 서로 바꾸지 않는다(참여자 저장값 형식이 달라 섞인다).
 * 기존 서버와 다른 점(의도한 차이): 표의 __v는 받은 값으로 덮어쓰지 않고 1 올린다(같은 표의 다른 쓰기와 순서를 세우는 값이라서).
 * 표 ID를 다른 값으로 바꾸려는 요청과 글자·목록이 아닌 값은 400으로 거절한다.
 */
export const updateTable = async (req) => {
  const { body, db } = req;
  const { tableId } = req.params;
  if (Object.keys(body).some((key) => key.startsWith("$"))) return fail(400, "지원하지 않는 수정 형식입니다.");
  // 관리자 화면은 목록의 줄을 통째로 되보내므로 같은 표 ID는 그대로 받는다. 다른 ID로 바꾸는 것만 막는다.
  if ("tableId" in body && body.tableId !== tableId) return fail(400, "표 ID는 바꿀 수 없습니다.");
  const blocked = wrongText(body, ["title", "startHour", "endHour"]) || wrongList(body, ["dates", "banedCells"]);
  if (blocked) return blocked;

  for (let attempt = 0; attempt < MAX_TRIES; attempt += 1) {
    const row = await db.prepare(`SELECT ${TABLE_COLUMNS}, activation_snapshot FROM tables WHERE table_id = ?`).bind(tableId).first();
    if (!row) return fail(404, TABLE_NOT_FOUND);
    const current = tableOf(row);

    let { startHour, endHour } = current;
    if ("startHour" in body || "endHour" in body) {
      const nextStart = "startHour" in body ? body.startHour : current.startHour;
      const nextEnd = "endHour" in body ? body.endHour : current.endHour;
      const nextDateOnly = isBlankHour(nextStart) && isBlankHour(nextEnd);
      if (!nextDateOnly && (isBlankHour(nextStart) || isBlankHour(nextEnd))) return fail(400, "시작 시간과 종료 시간은 함께 입력해주세요.");
      if (nextDateOnly !== isDateOnlyTable(current)) return fail(400, "시간 표와 날짜 투표 표는 서로 바꿀 수 없습니다.");
      // 날짜 투표 표에 빈 시각이 오면 저장하지 않는다(빈 글자가 남지 않게).
      if (!nextDateOnly) [startHour, endHour] = [nextStart, nextEnd];
    }
    const next = {
      title: typeof body.title === "string" ? body.title : row.title,
      dates: Array.isArray(body.dates) ? body.dates : current.dates,
      startHour,
      endHour,
      banedCells: Array.isArray(body.banedCells) ? body.banedCells : current.banedCells,
    };

    const writes = [];
    if (row.activation_snapshot) {
      const snapshot = JSON.parse(row.activation_snapshot);
      writes.push(ledgerOnTableChange(db, tableId, snapshot, scheduleFingerprint(next) !== snapshot.scheduleFingerprint, row.version));
    }
    writes.push(db.prepare(
      "UPDATE tables SET title = ?, dates = ?, start_hour = ?, end_hour = ?, baned_cells = ?, updated_at = ?, " +
        `version = COALESCE(version, 0) + 1 WHERE table_id = ? AND version IS ? RETURNING ${TABLE_COLUMNS}`,
    ).bind(
      next.title, JSON.stringify(next.dates), next.startHour ?? null, next.endHour ?? null, JSON.stringify(next.banedCells),
      new Date().toISOString(), tableId, row.version,
    ));
    const results = await db.batch(writes);
    const updated = results.at(-1).results[0];
    if (updated) return send(200, { success: true, data: tableJson(updated) });
    await pause(attempt);
  }
  throw tooBusy();
};

/**
 * DELETE /tables/:tableId (관리자). 표와 딸린 것(참여자·집계·취소한 사람·대화)을 한 묶음으로 지운다. 되돌릴 수 없다.
 * 활성화 장부와 이벤트 기록은 남는다(기존과 같다).
 */
export const deleteTable = async (req) => {
  const { db } = req;
  const { tableId } = req.params;

  for (let attempt = 0; attempt < MAX_TRIES; attempt += 1) {
    const row = await db
      .prepare("SELECT dates, start_hour, end_hour, baned_cells, version, activation_snapshot FROM tables WHERE table_id = ?")
      .bind(tableId)
      .first();
    if (!row) return fail(404, TABLE_NOT_FOUND);

    const writes = [];
    if (row.activation_snapshot) {
      const snapshot = JSON.parse(row.activation_snapshot);
      writes.push(ledgerOnTableChange(db, tableId, snapshot, scheduleFingerprint(tableOf(row)) !== snapshot.scheduleFingerprint, row.version));
    }
    for (const child of ["users", "schedules", "deleted_users", "chats"]) {
      writes.push(db.prepare(`DELETE FROM ${child} WHERE table_id = ? AND ${UNCHANGED}`).bind(tableId, tableId, row.version));
    }
    writes.push(db.prepare("DELETE FROM tables WHERE table_id = ? AND version IS ?").bind(tableId, row.version));
    const results = await db.batch(writes);
    if (results.at(-1).meta.changes === 1) return send(200, { success: true, message: "삭제 완료" });
    await pause(attempt);
  }
  throw tooBusy();
};
