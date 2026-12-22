import { fail, send } from "../lib/http.js";
import { ledgerAfterSave, validCellsOf } from "../lib/activation.js";
import { calculateSimpleTimeInfo, calculateTimeInfo, isDateOnlyTable, validators } from "../lib/legacy.js";
import { MAX_TRIES, TABLE_NOT_FOUND, UNCHANGED, bumpIfUnchanged, pause, storedTimeInfo, tableOf, tooBusy, upsertSchedule } from "../lib/tableState.js";
import { repeatedQuery, runValidator, wrongList, wrongText } from "../lib/validate.js";

/** GET /schedules?tableId= (공개). 저장해 둔 칸별 집계를 그대로 준다. FE 표 화면은 2026-09-30부터 부르지 않는다. */
export const getSchedule = async (req) => {
  const blocked = repeatedQuery(req.query, "tableId");
  if (blocked) return blocked;
  const tableId = req.query.get("tableId");
  if (!tableId) return fail(400, "TableId is required.");

  const row = await req.db.prepare("SELECT time_info FROM schedules WHERE table_id = ?").bind(tableId).first();
  if (!row) return send(201, { success: true, message: "등록된 스케줄이 없습니다." });
  return { status: 200, raw: `{"success":true,"data":${row.time_info}}` };
};

/**
 * POST /schedules (공개). 내 가능 시간을 통째로 바꾸고 표 전체 집계를 다시 계산해 저장한다.
 * 날짜 투표 표는 후보 날짜만 받는다(그 밖의 값은 버린다). 시간 표는 받은 값을 그대로 저장한다(중복만 제거).
 * 관리자 브라우저가 아니면 활성화 장부(가장 이른 저장 3명)도 함께 적는다.
 */
export const addSchedule = async (req) => {
  const { body, db } = req;
  const blocked = wrongText(body, ["tableId", "name"]) ||
    runValidator(validators.validateScheduleAdd, body) || wrongList(body, ["availableTimes"]);
  if (blocked) return blocked;
  const { tableId, name } = body;
  const unique = [...new Set(body.availableTimes)];

  for (let attempt = 0; attempt < MAX_TRIES; attempt += 1) {
    const reads = [
      db.prepare("SELECT dates, start_hour, end_hour, baned_cells, version, activation_snapshot FROM tables WHERE table_id = ?").bind(tableId),
      db.prepare("SELECT name, available_times FROM users WHERE table_id = ? ORDER BY id").bind(tableId),
    ];
    if (!req.isAdmin) reads.push(db.prepare("SELECT participants FROM table_activations WHERE table_id = ?").bind(tableId));
    const [tableRes, usersRes, ledgerRes] = await db.batch(reads);

    const row = tableRes.results[0];
    if (!row) return send(404, { status: 404, message: TABLE_NOT_FOUND });
    if (!usersRes.results.some((user) => user.name === name)) return send(404, { status: 404, message: "유저를 찾을 수 없습니다." });

    const table = tableOf(row);
    const mine = isDateOnlyTable(table) ? validCellsOf(table, unique) : unique;
    const users = usersRes.results.map((user) => ({
      name: user.name,
      availableTimes: user.name === name ? mine : JSON.parse(user.available_times),
    }));
    const timeInfo = calculateTimeInfo(users);
    const completedAt = new Date();
    const now = completedAt.toISOString();

    const writes = [
      db.prepare(`UPDATE users SET available_times = ?, updated_at = ? WHERE table_id = ? AND name = ? AND ${UNCHANGED}`)
        .bind(JSON.stringify(mine), now, tableId, name, tableId, row.version),
      upsertSchedule(db, tableId, storedTimeInfo(timeInfo), row.version, now),
    ];
    if (!req.isAdmin) {
      const snapshot = row.activation_snapshot ? JSON.parse(row.activation_snapshot) : null;
      const ledgerRow = ledgerRes.results[0];
      const ledger = ledgerRow ? { participants: JSON.parse(ledgerRow.participants) } : null;
      const next = ledgerAfterSave({ table, snapshot, ledger, name, savedTimes: mine, completedAt });
      if (next) {
        // 장부 줄이 없으면(만들 때 적지 못한 표) 지금 만들되 "빠진 기록이 있을 수 있음"(incomplete)으로 표시한다.
        writes.push(db.prepare(
          "INSERT INTO table_activations (table_id, version, created_at, deadline_at, excluded_reason, key_salt, " +
            "schedule_fingerprint, schedule_changed, incomplete, participants) " +
            `SELECT ?, ?, ?, ?, ?, ?, ?, ?, 1, ? WHERE ${UNCHANGED} ` +
            "ON CONFLICT(table_id) DO UPDATE SET participants = excluded.participants, " +
            "schedule_changed = MAX(schedule_changed, excluded.schedule_changed)",
        ).bind(
          tableId, snapshot.version, snapshot.createdAt, snapshot.deadlineAt, snapshot.excludedReason, snapshot.keySalt,
          snapshot.scheduleFingerprint, next.scheduleChanged ? 1 : 0, JSON.stringify(next.participants), tableId, row.version,
        ));
      }
    }
    writes.push(bumpIfUnchanged(db, tableId, row.version));

    const results = await db.batch(writes);
    if (results.at(-1).meta.changes === 1) {
      return send(200, {
        success: true,
        message: "스케줄이 성공적으로 업데이트되었습니다.",
        data: { userAvailableTimes: mine, scheduleTimeInfo: timeInfo },
      });
    }
    await pause(attempt);
  }
  throw tooBusy();
};

/**
 * POST /schedules/generation (공개). 집계를 다시 계산해 저장한다(인원·이름 없이 색 단계만). FE는 부르지 않는다.
 */
export const generateSchedule = async (req) => {
  const { body, db } = req;
  const blocked = wrongText(body, ["tableId"]);
  if (blocked) return blocked;
  const { tableId } = body;
  if (!tableId) return fail(400, "TableId is required.");

  for (let attempt = 0; attempt < MAX_TRIES; attempt += 1) {
    const [tableRes, usersRes] = await db.batch([
      db.prepare("SELECT version FROM tables WHERE table_id = ?").bind(tableId),
      db.prepare("SELECT name, available_times FROM users WHERE table_id = ? ORDER BY id").bind(tableId),
    ]);
    const table = tableRes.results[0];
    if (!table) return send(404, { status: 404, message: TABLE_NOT_FOUND });
    if (usersRes.results.length === 0) return send(404, { status: 404, message: "No users found for the given TableId." });

    const users = usersRes.results.map((user) => ({ name: user.name, availableTimes: JSON.parse(user.available_times) }));
    const timeInfo = calculateSimpleTimeInfo(users);
    // 기존 저장 모양: 인원(count)은 없고 이름 목록(members)은 빈 배열로 남는다.
    const stored = storedTimeInfo(timeInfo.map((entry) => ({ ...entry, members: [] })));
    const results = await db.batch([
      upsertSchedule(db, tableId, stored, table.version, new Date().toISOString()),
      bumpIfUnchanged(db, tableId, table.version),
    ]);
    if (results.at(-1).meta.changes === 1) {
      return send(200, { success: true, message: "Schedule generated successfully.", data: timeInfo });
    }
    await pause(attempt);
  }
  throw tooBusy();
};
