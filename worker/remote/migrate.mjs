/**
 * 복사 도구(migrate/run.mjs)를 Cloudflare에 올린 시험용 D1에서 돌려 본다. 가짜 데이터만 다룬다.
 *
 *   node remote/migrate.mjs      약 3분
 *
 * 시험용 D1의 내용을 이 컴퓨터의 Mongo로 내려받고(되돌리기 방향), 기존 서버로 몇 가지를 바꾼 뒤
 * 다시 D1에 올린다(옮기기 방향). 올린 것은 실제 Worker의 답으로 확인하고, 끝에 바꾼 것을 지워 D1을 되돌린다.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { call } from "../compare/lib/call.mjs";
import { ADMIN_TOKEN, LEGACY, TMP_DIR, startLegacy, startMongo, stopAll } from "../compare/lib/servers.mjs";
import { connectMongo, model, mongoose } from "../migrate/mongo.mjs";
import { DB_NAME, WORKER_DIR, callRemote, remoteRows } from "./lib.mjs";

const step = (text) => console.log(`\n${text}`);
let mongoUrl;
/** 도구를 사람이 쓰는 것과 똑같이 명령으로 부른다. */
const tool = (args, status = 0) => {
  const started = performance.now();
  const result = spawnSync(process.execPath, ["migrate/run.mjs", ...args, "--db", DB_NAME], { cwd: WORKER_DIR, encoding: "utf8", env: { ...process.env, MONGO_URL: mongoUrl } });
  const out = result.stdout + result.stderr;
  assert.equal(result.status, status, `${args.join(" ")}\n${out}`);
  console.log(`  $ ${args.join(" ")}  (${((performance.now() - started) / 1000).toFixed(1)}초)`);
  return out;
};
const show = (out, pattern) => console.log(out.split("\n").filter((line) => pattern.test(line)).map((line) => `    ${line.trim()}`).join("\n"));
const post = async (pathname, body, { method = "POST", headers } = {}) => {
  const res = await call(LEGACY, { method, path: pathname, body, headers });
  assert.equal(res.status, 200, `${method} ${pathname}: ${res.text.slice(0, 200)}`);
  return res.json;
};
const views = (id) => [`/api/tables/${id}`, `/api/users?tableId=${id}`, `/api/schedules?tableId=${id}`, `/api/chats?tableId=${id}`];

const main = async () => {
  fs.mkdirSync(TMP_DIR, { recursive: true });
  mongoUrl = await startMongo(Date.now().toString(36));

  step("1/5 시험용 D1 → 이 컴퓨터의 빈 Mongo (되돌리기 방향)");
  // 도구의 switch는 양쪽이 같을 때만 되므로, 이 시험에서만 "D1이 정본"이라고 직접 적어 둔다.
  remoteRows([
    "CREATE TABLE IF NOT EXISTS migration_state (key TEXT PRIMARY KEY, value TEXT NOT NULL) WITHOUT ROWID",
    "INSERT INTO migration_state (key, value) VALUES ('master', 'd1') ON CONFLICT (key) DO UPDATE SET value = 'd1'",
  ]);
  show(tool(["to-mongo"]), /\|/);
  assert.match(tool(["to-mongo", "--apply"]), /양쪽이 같다/);
  tool(["switch", "mongo"]);

  step("2/5 기존 서버(로컬)에서 참여·저장·대화·표 만들기, 이벤트 300건");
  await startLegacy(mongoUrl);
  await connectMongo(mongoUrl);
  const existing = (await model("Schedule").collection.findOne({ "timeInfo.20": { $exists: true } })).tableId;
  const dates = ["2027-03-01", "2027-03-02"];
  const created = (await post("/api/tables", { title: "원격 복사 확인", dates, startHour: "09:00", endHour: "12:00" })).data.tableId;
  for (const name of ["하나", "두리", "세찬"]) {
    await post("/api/users", { tableId: created, name, password: "7788" });
    await post("/api/schedules", { tableId: created, name, availableTimes: ["2027-03-01-09:00", "2027-03-01-09:30", "2027-03-02-10:00"] });
  }
  await post("/api/chats", { tableId: created, name: "하나", message: "원격 복사 확인 '따옴표' \"큰따옴표\" 😀\n둘째 줄" });
  await post("/api/users", { tableId: existing, name: "원격확인", password: "7788" });
  await post("/api/schedules", { tableId: existing, name: "원격확인", availableTimes: [] });
  const now = Date.now();
  await model("Event").collection.insertMany(Array.from({ length: 300 }, (_, i) => (
    { name: "landing_view", visitorId: `remote-copy-${i % 40}`, date: new Date(now + 9 * 3600_000).toISOString().slice(0, 10), createdAt: new Date(now - i * 1000), __v: 0 })));

  step("3/5 Mongo → 시험용 D1 (옮기기 방향)");
  const plan = tool(["to-d1"]);
  show(plan, /\||D1 쓰기 약/);
  const applied = tool(["to-d1", "--apply"]);
  show(applied, /D1에 .*줄을 썼다|양쪽이 같다|아직 다른/);
  assert.match(applied, /양쪽이 같다/);

  step("4/5 올린 Worker의 답이 기존 서버(로컬)의 답과 같은지");
  let same = 0;
  for (const pathname of [...views(created), ...views(existing)]) {
    const [legacy, worker] = [await call(LEGACY, { method: "GET", path: pathname }), await callRemote({ method: "GET", path: pathname })];
    assert.equal(worker.status, legacy.status, pathname);
    assert.deepEqual(worker.json, legacy.json, pathname);
    same += 1;
  }
  console.log(`  표 화면이 여는 조회 ${same}건이 같다`);

  step("5/5 바꾼 것을 지우고 D1을 되돌린다(지우기 확인)");
  await post(`/api/tables/${created}`, undefined, { method: "DELETE", headers: { "x-admin-token": ADMIN_TOKEN } });
  await post("/api/users", { tableId: existing, name: "원격확인", password: "7788" }, { method: "DELETE" });
  await model("Event").collection.deleteMany({ visitorId: /^remote-copy-/ });
  const undone = tool(["to-d1", "--apply"]);
  show(undone, /\||D1에 .*줄을 썼다|양쪽이 같다|아직 다른/);
  assert.match(undone, /양쪽이 같다/);
  assert.equal((await callRemote({ method: "GET", path: `/api/tables/${created}` })).status, 404);
  console.log("\n모두 통과");
};

main().then(() => 0, (error) => { console.error(`\n실패: ${error.stack}`); return 1; })
  .then(async (code) => { await mongoose.disconnect(); stopAll(); process.exit(code); });
