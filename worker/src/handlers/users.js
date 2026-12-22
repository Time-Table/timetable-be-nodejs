import { fail, send } from "../lib/http.js";
import { newOid } from "../lib/ids.js";
import { calculateTimeInfo, validators } from "../lib/legacy.js";
import { checkPassword, hashPassword } from "../lib/password.js";
import { MAX_TRIES, TABLE_NOT_FOUND, UNCHANGED, bump, bumpIfUnchanged, pause, storedTimeInfo, tooBusy, upsertSchedule } from "../lib/tableState.js";
import { repeatedQuery, runValidator, wrongList, wrongText } from "../lib/validate.js";
import { counterStatement } from "../lib/visits.js";

const NEED_NAME_AND_PASSWORD = "이름과 비밀번호를 모두 입력해주세요.";

/**
 * GET /users?tableId= (공개). 표 화면이 가장 자주 부르고 가장 큰 응답이다.
 * available_times는 DB에 JSON 글자로 들어 있어 풀지 않고 그대로 이어 붙인다(큰 표에서 계산 시간을 아낀다).
 */
export const getUsers = async (req) => {
  const blocked = repeatedQuery(req.query, "tableId");
  if (blocked) return blocked;
  const tableId = req.query.get("tableId");
  if (!tableId) return fail(400, "tableId가 제공되지 않았습니다.");

  const { results } = await req.db
    .prepare("SELECT oid, name, available_times FROM users WHERE table_id = ? ORDER BY id")
    .bind(tableId)
    .all();
  if (results.length === 0) {
    return send(201, { success: true, message: "해당 테이블에 유저가 존재하지 않습니다.", code: 201 });
  }
  const users = results.map(
    (row) => `{"_id":${JSON.stringify(row.oid)},"name":${JSON.stringify(row.name)},"availableTimes":${row.available_times}}`,
  );
  return { status: 200, raw: `{"success":true,"data":[${users.join(",")}],"code":200}` };
};

const joined = (isNewUser, name, availableTimes) => send(200, {
  success: true,
  code: isNewUser ? 201 : 200,
  message: isNewUser ? "유저 등록 성공" : "해당 유저로 로그인됩니다.",
  data: { name, availableTimes },
});

/**
 * POST /users (공개). 없는 이름이면 새 참여(code 201), 있는 이름이면 비밀번호를 확인해 다시 들어옴(code 200).
 * HTTP 상태는 둘 다 200이다(기존과 같다). 관리자 브라우저(X-Admin-Mode)는 카운터에 넣지 않는다.
 */
export const join = async (req) => {
  const { body, db } = req;
  const blocked = wrongText(body, ["tableId", "name", "password"]) ||
    runValidator(validators.validateUserJoin, body) || wrongList(body, ["availableTimes"]);
  if (blocked) return blocked;
  const { tableId, name, password } = body;
  const availableTimes = body.availableTimes ?? [];

  for (let attempt = 0; attempt < MAX_TRIES; attempt += 1) {
    const [tableRes, userRes] = await db.batch([
      db.prepare("SELECT 1 AS found FROM tables WHERE table_id = ?").bind(tableId),
      db.prepare("SELECT password, available_times FROM users WHERE table_id = ? AND name = ?").bind(tableId, name),
    ]);
    if (!tableRes.results[0]) return send(404, { success: false, code: 404, message: TABLE_NOT_FOUND });

    const existing = userRes.results[0];
    if (existing) {
      if (!(await checkPassword(req, { tableId, name, password, stored: existing.password }))) {
        return send(401, { success: false, code: 401, message: "비밀번호가 일치하지 않습니다." });
      }
      const writes = [bump(db, tableId)];
      if (!req.isAdmin) writes.push(counterStatement(db, "login"));
      await db.batch(writes);
      return joined(false, name, JSON.parse(existing.available_times));
    }

    // 새 참여. 표가 아직 있고 같은 이름이 그 사이 생기지 않았을 때만 들어간다. 뒤 문장들은 내 줄이 들어갔을 때만 실행된다.
    const oid = newOid();
    const now = new Date().toISOString();
    const mine = "EXISTS (SELECT 1 FROM users WHERE table_id = ? AND name = ? AND oid = ?)";
    const writes = [
      db.prepare(
        "INSERT INTO users (oid, table_id, name, password, available_times, created_at, updated_at) " +
          "SELECT ?, ?, ?, ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM tables WHERE table_id = ?) ON CONFLICT(table_id, name) DO NOTHING",
      ).bind(oid, tableId, name, await hashPassword(password), JSON.stringify(availableTimes), now, now, tableId),
      db.prepare(`UPDATE tables SET version = COALESCE(version, 0) + 1 WHERE table_id = ? AND ${mine}`).bind(tableId, tableId, name, oid),
    ];
    if (!req.isAdmin) writes.push(counterStatement(db, "signUp", { guard: { sql: mine, binds: [tableId, name, oid] } }));
    const [inserted] = await db.batch(writes);
    if (inserted.meta.changes === 1) return joined(true, name, availableTimes);
    // 그 사이 같은 이름이 들어왔거나 표가 지워졌다. 다시 읽어 맞는 답을 준다.
  }
  throw tooBusy();
};

/** POST /users/verify (공개). 이름과 비밀번호가 맞는지 보고 그 사람의 저장값을 준다. */
export const userInfo = async (req) => {
  const { body } = req;
  const blocked = wrongText(body, ["tableId", "name", "password"]);
  if (blocked) return blocked;
  const { tableId, name, password } = body;
  if (!tableId || !name || !password) return fail(400, NEED_NAME_AND_PASSWORD);

  const row = await req.db
    .prepare("SELECT password, available_times FROM users WHERE table_id = ? AND name = ?")
    .bind(tableId, name)
    .first();
  if (!row) return send(201, { status: 201, message: "존재하지 않는 유저입니다." });
  if (!(await checkPassword(req, { tableId, name, password, stored: row.password }))) {
    return send(401, { status: 401, message: "비밀번호가 틀렸습니다." });
  }
  return send(200, { success: true, code: 200, data: { availableTimes: JSON.parse(row.available_times), name } });
};

/**
 * DELETE /users (공개, 비밀번호 필요). 참여를 취소한다: 지운 사람을 deleted_users에 남기고 집계를 남은 사람으로 다시 계산한다.
 */
export const deleteUser = async (req) => {
  const { body, db } = req;
  const blocked = wrongText(body, ["tableId", "name", "password"]);
  if (blocked) return blocked;
  const { tableId, name, password } = body;
  // 기존 서버는 비밀번호가 빠지면 500을 냈다. 문구가 이미 "모두 입력"이라 같은 400으로 답한다(의도한 차이).
  if (!tableId || !name || !password) return fail(400, NEED_NAME_AND_PASSWORD);

  for (let attempt = 0; attempt < MAX_TRIES; attempt += 1) {
    const [tableRes, usersRes] = await db.batch([
      db.prepare("SELECT version FROM tables WHERE table_id = ?").bind(tableId),
      db.prepare("SELECT oid, name, password, available_times FROM users WHERE table_id = ? ORDER BY id").bind(tableId),
    ]);
    const table = tableRes.results[0];
    if (!table) return send(404, { status: 404, message: TABLE_NOT_FOUND });
    const user = usersRes.results.find((row) => row.name === name);
    if (!user) return send(404, { status: 404, message: "유저를 찾을 수 없습니다." });
    if (!(await checkPassword(req, { tableId, name, password, stored: user.password }))) {
      return send(401, { status: 401, message: "비밀번호가 일치하지 않습니다." });
    }

    const remaining = usersRes.results
      .filter((row) => row.name !== name)
      .map((row) => ({ name: row.name, availableTimes: JSON.parse(row.available_times) }));
    const now = new Date().toISOString();
    const results = await db.batch([
      db.prepare(
        "INSERT INTO deleted_users (oid, table_id, name, user_id, available_times, created_at, updated_at) " +
          `SELECT ?, ?, ?, ?, ?, ?, ? WHERE ${UNCHANGED}`,
      ).bind(newOid(), tableId, name, user.oid, user.available_times, now, now, tableId, table.version),
      db.prepare(`DELETE FROM users WHERE table_id = ? AND name = ? AND ${UNCHANGED}`).bind(tableId, name, tableId, table.version),
      upsertSchedule(db, tableId, storedTimeInfo(calculateTimeInfo(remaining)), table.version, now),
      bumpIfUnchanged(db, tableId, table.version),
    ]);
    if (results.at(-1).meta.changes === 1) return send(200, { success: true, message: "유저가 성공적으로 삭제되었습니다." });
    await pause(attempt);
  }
  throw tooBusy();
};
