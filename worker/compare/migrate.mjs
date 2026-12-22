/**
 * 복사 도구(migrate/run.mjs) 시험. 가짜 데이터로 옮기기 → 기존 서버 쓰기 멈춤 → 전환 → 새 서버에서 쓰기 → 새 서버 쓰기 멈춤 → 되돌리기를 통째로 돈다.
 *
 *   node compare/migrate.mjs      약 30초. 이 컴퓨터 안에서만 돈다(로컬 Mongo · 기존 서버 · 로컬 D1 · wrangler dev).
 *
 * 도구는 사람이 쓰는 것과 똑같이 명령으로 부른다. 마지막 판정은 도구의 말이 아니라 두 서버의 실제 답으로 한다.
 */
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { connectMongo, model, mongoose } from "../migrate/mongo.mjs";
import { REPORT_TIMES, sortTies } from "./casesAdmin.mjs";
import { call } from "./lib/call.mjs";
import { diffValues } from "./lib/diff.mjs";
import { usageRequests } from "./lib/production.mjs";
import { ADMIN_TOKEN, LEGACY, TMP_DIR, WORKER, WORKER_DIR, beRequire, createD1, queryD1, runWorker, startLegacy, startMongo, stopAll, stopLegacy, stopWorker } from "./lib/servers.mjs";
import { PASSWORD, seed, slots } from "./seed.mjs";

const { WRITE_STOP_MESSAGE } = beRequire("./middlewares/writeStop.js");
const DAY_MS = 86400000;
const step = (text) => console.log(`\n${text}`);
const ok = (text) => console.log(`  통과 · ${text}`);
const admin = { "x-admin-token": ADMIN_TOKEN };
let state, mongoUrl;

const toolArgs = (args) => ["migrate/run.mjs", ...args, "--local", state];
const toolOptions = () => ({ cwd: WORKER_DIR, encoding: "utf8", env: { ...process.env, MONGO_URL: mongoUrl } });
/** 도구를 부르고 끝 상태(0 끝남 · 1 멈춤 · 2 남은 것 있음)를 확인한다. */
const tool = (args, status) => {
  const result = spawnSync(process.execPath, toolArgs(args), toolOptions());
  assert.equal(result.status, status, `${args.join(" ")} 의 끝 상태\n${result.stdout}\n${result.stderr}`);
  return result.stdout + result.stderr;
};
const differing = (out) => Number((out.match(/다른 줄 ([\d,]+)개/)?.[1] || "0").replace(/,/g, ""));
const usedToday = (out) => Number(out.match(/오늘 합계 약 ([\d,]+)줄/)[1].replace(/,/g, ""));

const post = async (base, pathname, body, { method = "POST", status = 200, headers } = {}) => {
  const res = await call(base, { method, path: pathname, body, headers });
  assert.equal(res.status, status, `${method} ${pathname}: ${res.text.slice(0, 200)}`);
  return res.json;
};

/** 표 화면이 여는 조회 넷과 관리자 보고서를 모두 받아 둔다. */
const snapshot = async (base, tableIds) => {
  const out = {};
  const get = async (pathname) => { const res = await call(base, { method: "GET", path: pathname, headers: admin }); out[pathname] = { status: res.status, body: res.json ?? res.text }; };
  for (const id of tableIds) for (const pathname of [`/api/tables/${id}`, `/api/users?tableId=${id}`, `/api/schedules?tableId=${id}`, `/api/chats?tableId=${id}`]) await get(pathname);
  for (const [, method, pathname] of usageRequests(tableIds[0])) if (method === "GET") await get(pathname);
  return out;
};
/**
 * 같은 규칙(casesAdmin.mjs)으로 견준다: 보고서를 만든 시각은 뺀다. 건수가 같은 줄끼리의 순서는 정해져 있지 않다.
 * 90일 유입의 출처 칸도 뺀다(출처가 여럿인 옛 방문자를 기존 서버는 아무 값으로나 센다).
 * anyTime: 보고서를 만든 시각을 아예 보지 않는다(같은 서버의 답을 시간을 두고 두 번 받아 견줄 때).
 */
const sameAnswers = (legacy, worker, { anyTime = false } = {}) => {
  const rules = Object.fromEntries(Object.entries(REPORT_TIMES).map(([key, rule]) => [`body.${key}`, anyTime ? "ignore" : rule]));
  const found = Object.keys(legacy).flatMap((key) => {
    const [a, b] = [legacy, worker].map((side) => (key.startsWith("/api/admin/audience") ? { ...side[key], body: sortTies(structuredClone(side[key].body)) } : side[key]));
    return diffValues(a, b, key.startsWith("/api/admin/audience?days=90") ? { ...rules, "body.data.sources": "ignore" } : rules).map((line) => `${key} ${line}`);
  });
  for (const line of found.slice(0, 12)) console.log(`    다름 ${line}`);
  assert.equal(found.length, 0, `두 서버의 답이 ${found.length}곳 다르다`);
  return Object.keys(legacy).length;
};

const main = async () => {
  const runId = Date.now().toString(36);
  fs.mkdirSync(TMP_DIR, { recursive: true });

  step("1/7 기존 서버에 가짜 데이터를 넣는다");
  mongoUrl = await startMongo(runId);
  await startLegacy(mongoUrl);
  await connectMongo(mongoUrl);
  const S = await seed();
  const T = S.tables;
  const raw = (name) => model(name).collection;
  const oid = () => new mongoose.Types.ObjectId();
  // 운영에 있을 법한 어긋난 문서들
  const addDuplicate = () => raw("User").insertOne({ tableId: T.time, name: "민준", password: "$2b$10$duplicate", availableTimes: [], createdAt: new Date(), updatedAt: new Date(), __v: 0 }); // 같은 표 같은 이름
  const removeDuplicate = () => raw("User").deleteOne({ password: "$2b$10$duplicate" });
  const oldId = oid();
  await addDuplicate();
  await raw("BlogView").insertOne({ _id: oldId, slug: "no-date-post", visitorId: "v-old" }); // 날짜와 시각이 없는 옛 기록
  await raw("Chat").updateOne({ tableId: T.special }, { $push: { chats: { _id: oldId, name: "A1", message: "시각 없는 대화 👨‍👩‍👧 \u0001 끝" } } });
  const events = Array.from({ length: 6000 }, (_, i) => {
    const createdAt = new Date(Date.now() - (170 - i / 40) * DAY_MS);
    return { _id: oid(), name: "landing_view", visitorId: `grow-${i % 900}`, date: createdAt.toISOString().slice(0, 10), createdAt, source: i % 3 ? "direct" : "'따옴표\" \\ 😀", __v: 0 };
  });
  await raw("Event").insertMany(events);
  await raw("Event").insertOne({ name: "landing_view", visitorId: "expiring", date: "2026-01-01", createdAt: new Date(Date.now() - 179.5 * DAY_MS), __v: 0 }); // 곧 지워질 이벤트
  state = createD1(runId);

  step("2/7 옮기기: 보기만 → 하루 한도 → 중간에 끊김 → 이어서");
  // 버리는 같은 이름 줄에 시간이 들어 있으면 알려 준다(날짜가 안 지난 표인지까지).
  const duplicate = { password: "$2b$10$duplicate" };
  assert.match(tool(["to-d1"], 0), /같은 이름인 참여자 1줄은 첫 줄만 옮김\(첫 줄에 없는 시간이 든 줄 0개, 그중 날짜가 안 지난 표 0개\)/);
  await raw("User").updateOne(duplicate, { $set: { availableTimes: ["2026-01-01-09:00"] } });
  assert.match(tool(["to-d1"], 0), /시간이 든 줄 1개, 그중 날짜가 안 지난 표 1개/);
  const { dates } = await raw("Table").findOne({ tableId: T.time });
  await raw("Table").updateOne({ tableId: T.time }, { $set: { dates: ["2026-01-01"] } });
  assert.match(tool(["to-d1"], 0), /시간이 든 줄 1개, 그중 날짜가 안 지난 표 0개/);
  await raw("Table").updateOne({ tableId: T.time }, { $set: { dates } });
  await raw("User").updateOne(duplicate, { $set: { availableTimes: [] } });
  ok("버리는 같은 이름 줄에 든 시간을 세어 알려 준다");
  const first = differing(tool(["to-d1"], 0));
  assert.ok(first > 6000);
  assert.equal(queryD1(["SELECT COUNT(*) AS n FROM sqlite_master WHERE name = 'migration_state'"])[0][0].n, 0);
  assert.equal(queryD1(["SELECT COUNT(*) AS n FROM tables"])[0][0].n, 0);
  ok(`--apply 없이는 아무것도 안 쓴다(다른 줄 ${first}개를 보여 주기만 함)`);

  let out = tool(["to-d1", "--apply", "--max-writes", "6000"], 2);
  const firstDay = usedToday(out);
  assert.ok(firstDay > 4000 && firstDay <= 6000, `상한 6,000줄인데 ${firstDay}줄`);
  ok(`하루 상한 6,000줄에서 멈춘다(${firstDay}줄 쓰고 멈춤)`);
  assert.equal(usedToday(tool(["to-d1", "--apply", "--max-writes", "6000"], 2)), firstDay);
  ok("같은 날 다시 돌려도 상한을 넘기지 않는다");
  const afterLimit = differing(tool(["to-d1"], 0));
  const counted = () => Number(queryD1(["SELECT value FROM migration_state WHERE key LIKE 'writes:%'"])[0][0].value);

  let killedLeft = afterLimit;
  for (let i = 0; i < 4; i += 1) {
    await new Promise((resolve) => {
      const child = spawn(process.execPath, toolArgs(["to-d1", "--apply"]), { ...toolOptions(), stdio: ["ignore", "pipe", "ignore"] });
      child.stdout.on("data", (text) => { if (String(text).includes("이벤트")) setTimeout(() => child.kill("SIGKILL"), 15 + i * 25); });
      child.on("exit", resolve);
    });
    const left = differing(tool(["to-d1"], 0));
    assert.ok(left <= killedLeft);
    if (left < killedLeft && left > 0) {
      const used = counted();
      assert.ok(used >= firstDay + (afterLimit - left) * 2, "강제로 꺼도 오늘 쓴 줄 수를 세어 둔다");
      ok(`옮기는 도중 강제로 끔: 남은 줄 ${killedLeft} → ${left} (오늘 쓴 줄 ${used}로 기록됨)`);
    }
    killedLeft = left;
  }
  if (killedLeft) assert.match(tool(["to-d1", "--apply"], 0), /양쪽이 같다/);
  assert.match(tool(["to-d1", "--apply"], 0), /옮길 것이 없다/);
  ok("다시 돌리면 남은 것만 옮겨 끝나고, 한 번 더 돌리면 할 일이 없다");
  const [[{ n: copied }], [{ n: unique }], [{ n: expiring }], [oldBlog]] = queryD1([
    "SELECT COUNT(*) AS n FROM events", "SELECT COUNT(DISTINCT oid) AS n FROM events", "SELECT COUNT(*) AS n FROM events WHERE visitor_id = 'expiring'", "SELECT date, created_at FROM blog_views WHERE slug = 'no-date-post'",
  ]);
  assert.equal(copied, unique);
  assert.equal(expiring, 0);
  assert.ok(oldBlog.date && oldBlog.created_at);
  ok(`이벤트 ${copied}건이 겹치지 않고 들어갔다. 곧 지워질 1건은 뺐다`);

  step("3/7 옮긴 뒤 기존 서버에 쌓인 하루치를 다시 맞춘다");
  await post(LEGACY, "/api/users", { tableId: T.time, name: "하루뒤", password: PASSWORD });
  await post(LEGACY, "/api/schedules", { tableId: T.time, name: "하루뒤", availableTimes: slots(S.week[4], 19 * 60, 21 * 60) });
  await post(LEGACY, "/api/chats", { tableId: T.time, name: "하루뒤", message: "전환 전날 대화" });
  await post(LEGACY, "/api/users", { tableId: T.generated, name: "라온", password: PASSWORD }, { method: "DELETE" });
  await post(LEGACY, "/api/users", { tableId: T.generated, name: "라온", password: PASSWORD }); // 같은 이름으로 다시
  const beforeCutover = (await post(LEGACY, "/api/tables", { title: "전환 전날 표", dates: S.week.slice(0, 2), startHour: "09:00", endHour: "12:00" })).data.tableId;
  await post(LEGACY, `/api/tables/${T.past}`, undefined, { method: "DELETE", headers: admin });
  const daily = differing(tool(["to-d1"], 0));
  const dailyWrites = Number(tool(["to-d1", "--apply"], 0).match(/D1에 ([\d,]+)줄을 썼다/)[1].replace(/,/g, ""));
  ok(`다른 줄 ${daily}개만 옮긴다(D1 쓰기 ${dailyWrites}줄)`);

  step("4/7 전환: 기존 서버의 쓰기를 멈추고 D1을 정본으로 한다");
  assert.match(tool(["to-mongo", "--apply"], 1), /지금 정본은 MongoDB/);
  await post(LEGACY, "/api/chats", { tableId: T.time, name: "민준", message: "전환 직전 대화" });
  assert.match(tool(["switch", "d1"], 1), /아직 다르다/);
  // 쓰기 멈춤. 운영에서는 CloudType 환경변수에 WRITE_STOP=1을 넣고 다시 배포하는 일이다.
  await stopLegacy();
  await startLegacy(mongoUrl, { WRITE_STOP: "1" });
  tool(["to-d1", "--apply"], 0); // 멈추기 직전에 들어온 대화를 옮긴다
  // 멈춘 뒤에 오는 쓰기(전환하는 동안의 손님, 전환 뒤에도 화면을 열어 둔 손님)는 안내와 함께 거절한다.
  const stoppedWrites = [
    ["POST", "/api/chats", { tableId: T.time, name: "민준", message: "멈춘 뒤 대화" }],
    ["POST", "/api/users", { tableId: T.time, name: "멈춘뒤", password: PASSWORD }],
    ["POST", "/api/users", { tableId: T.time, name: "민준", password: PASSWORD }], // 있는 사람의 다시 들어오기도 같은 경로라 막힌다
    ["POST", "/api/schedules", { tableId: T.time, name: "민준", availableTimes: slots(S.week[4], 19 * 60, 20 * 60) }],
    ["DELETE", "/api/users", { tableId: T.time, name: "서연", password: PASSWORD }],
    ["POST", "/api/tables", { title: "멈춘 뒤 표", dates: S.week.slice(0, 2), startHour: "09:00", endHour: "12:00" }],
    ["POST", "/api/visits", { page: "landing" }],
    ["POST", "/api/events", { name: "landing_view", visitorId: "stopped-visitor" }],
    ["POST", "/api/blog-views", { slug: "stopped-post", visitorId: "stopped-visitor" }],
    ["DELETE", `/api/tables/${T.time}`, undefined, admin],
  ];
  for (const [method, pathname, body, headers] of stoppedWrites) {
    const answer = await post(LEGACY, pathname, body, { method, status: 503, headers });
    assert.equal(answer.message, WRITE_STOP_MESSAGE, `${method} ${pathname}`);
  }
  const opened = await call(LEGACY, { method: "GET", path: `/api/tables/${T.time}` });
  assert.equal(opened.status, 200);
  assert.equal(opened.headers["x-write-stop"], "1", "켜졌는지 확인하는 헤더");
  await post(LEGACY, "/api/users/verify", { tableId: T.time, name: "서연", password: PASSWORD });
  await post(LEGACY, "/api/users/verify", { tableId: T.time, name: "서연", password: "0000" }, { status: 401 });
  assert.match(tool(["to-d1"], 0), /옮길 것이 없다/, "거절한 쓰기가 MongoDB를 바꾸지 않았다");
  ok(`쓰기를 멈춘 기존 서버는 쓰기 ${stoppedWrites.length}가지를 거절하고 읽기와 비밀번호 확인만 받는다. 그동안 MongoDB는 그대로다`);
  tool(["switch", "d1"], 0);
  await post(LEGACY, "/api/chats", { tableId: T.time, name: "민준", message: "전환 뒤 옛 서버로 온 대화" }, { status: 503 });
  assert.match(tool(["to-d1", "--apply"], 1), /지금 정본은 D1/);
  ok("양쪽이 다르면 전환을 거절하고, 전환 뒤에는 MongoDB → D1을 거절한다");

  step("5/7 새 서버에서 참여·저장·취소·대화·표 만들기");
  await runWorker();
  const ids = [...Object.values(T), beforeCutover];
  // 두 서버가 원래 다르게 답하는 것을 치우고 견준다: 겹친 이름, 곧 지워질 이벤트,
  // 그리고 시각이 없는 문서(기존 서버는 읽을 때마다 "지금"이라고 답한다. D1에는 _id에 든 만든 시각을 넣었으므로 같은 값으로 채운다).
  // 전환 뒤 옛 서버로 온 대화는 쓰기 멈춤이 거절했으므로 치울 것이 없다(들어갔다면 아래 비교가 실패한다).
  await removeDuplicate();
  await raw("Event").deleteOne({ visitorId: "expiring" });
  const madeAt = oldId.getTimestamp();
  await raw("BlogView").updateOne({ _id: oldId }, { $set: { createdAt: madeAt, date: oldBlog.date } });
  await raw("Chat").updateOne({ "chats._id": oldId }, { $set: { "chats.$.timestamp": madeAt } });
  const reports = { legacy: await snapshot(LEGACY, ids), worker: await snapshot(WORKER, ids) };
  ok(`옮긴 직후 두 서버의 답 ${sameAnswers(reports.legacy, reports.worker)}건이 같다`);

  await post(WORKER, "/api/users", { tableId: T.time, name: "민준", password: PASSWORD }); // 옮겨 온 사람의 로그인(비밀번호가 새 방식으로 바뀐다)
  await post(WORKER, "/api/schedules", { tableId: T.time, name: "민준", availableTimes: slots(S.week[4], 19 * 60, 22 * 60) });
  await post(WORKER, "/api/users", { tableId: T.time, name: "새서버손님", password: "7788" });
  await post(WORKER, "/api/schedules", { tableId: T.time, name: "새서버손님", availableTimes: slots(S.week[4], 20 * 60, 21 * 60) });
  await post(WORKER, "/api/chats", { tableId: T.time, name: "새서버손님", message: "새 서버에서 쓴 대화 'x' \"y\" 😀" });
  await post(WORKER, "/api/chats", { tableId: T.date, name: "민준", message: "이 표의 첫 대화" });
  await post(WORKER, "/api/users", { tableId: T.withDeleted, name: "자람", password: PASSWORD }, { method: "DELETE" });
  const onWorker = (await post(WORKER, "/api/tables", { title: "새 서버에서 만든 표", dates: S.week.slice(0, 3), startHour: "10:00", endHour: "15:00", creatorVisitorId: "worker-creator" })).data.tableId;
  for (const name of ["하나", "두리", "세찬"]) {
    await post(WORKER, "/api/users", { tableId: onWorker, name, password: "7788" });
    await post(WORKER, "/api/schedules", { tableId: onWorker, name, availableTimes: slots(S.week[1], 10 * 60, 12 * 60) });
  }
  await post(WORKER, `/api/tables/${T.halfHour}`, undefined, { method: "DELETE", headers: admin });
  await post(WORKER, "/api/events", { name: "landing_view", visitorId: "worker-visitor" });
  await post(WORKER, "/api/visits", { page: "landing" });
  await new Promise((resolve) => setTimeout(resolve, 500)); // 응답 뒤에 끝나는 쓰기(비밀번호 방식 바꾸기)
  const [[{ password: upgraded }]] = queryD1([`SELECT password FROM users WHERE table_id = '${T.time}' AND name = '민준'`]);
  assert.ok(upgraded.startsWith("s1$"));
  const allIds = [...ids, onWorker];
  const onD1 = await snapshot(WORKER, allIds);
  await stopWorker();
  ok("새 서버에서 쓰기 17건");

  step("6/7 되돌리기: 새 서버의 쓰기를 멈추고 전환 뒤 쌓인 것을 MongoDB로 옮긴다");
  // 쓰기 멈춤. 운영에서는 Worker를 --var WRITE_STOP:1 로 다시 올리는 일이다.
  await runWorker({ WRITE_STOP: "1" });
  // 이제 두 서버가 모두 멈춘 상태다(기존 서버는 4단계부터). 같은 요청을 같은 답으로 거절하는지 견준다.
  const besideWrites = [
    ["POST", "/api/users/verify/extra", {}],
    ["PUT", "/api/users/verify", {}],
    ["POST", "/api/admin/login", { password: "0000" }],
    ["PATCH", `/api/admin/inquiries/${"a".repeat(24)}`, { status: "done" }, admin],
    ["POST", "/api/nope", {}],
  ];
  const refusal = { status: 503, body: { success: false, message: WRITE_STOP_MESSAGE }, mark: "1" };
  for (const [method, pathname, body, headers] of [...stoppedWrites, ...besideWrites]) {
    for (const [who, base] of [["기존 서버", LEGACY], ["새 서버", WORKER]]) {
      const res = await call(base, { method, path: pathname, body, headers });
      assert.deepEqual({ status: res.status, body: res.json, mark: res.headers["x-write-stop"] }, refusal, `${who} ${method} ${pathname}`);
    }
  }
  // 읽기와 비밀번호 확인은 받는다. 옮겨 온 서연은 아직 옛 방식 비밀번호라 새 서버가 멈춘 기존 서버에 물어본다.
  for (const [password, status] of [[PASSWORD, 200], ["0000", 401]]) {
    const [old, fresh] = await Promise.all([LEGACY, WORKER].map((base) => call(base, { method: "POST", path: "/api/users/verify", body: { tableId: T.time, name: "서연", password } })));
    assert.deepEqual([old.status, fresh.status], [status, status], `서연의 비밀번호 ${password}`);
    assert.deepEqual(fresh.json, old.json);
    assert.equal(fresh.headers["x-write-stop"], "1");
  }
  await new Promise((resolve) => setTimeout(resolve, 500)); // 평소라면 응답 뒤에 비밀번호 방식을 바꿔 저장하는 시간
  const [[{ password: kept }]] = queryD1([`SELECT password FROM users WHERE table_id = '${T.time}' AND name = '서연'`]);
  assert.ok(kept.startsWith("$2"), "멈춘 동안에는 비밀번호 방식을 바꿔 저장하지 않는다");
  ok(`쓰기를 멈춘 새 서버는 기존 서버와 같은 답으로 쓰기 ${stoppedWrites.length + besideWrites.length}가지를 거절하고 읽기와 비밀번호 확인만 받는다`);
  await addDuplicate();
  // 옛 표 가운데에는 마감 시각을 구하지 못해 기준값의 deadlineAt이 null인 것이 있다. Mongo에서 사라진 문서도 똑같이 되살리는지 본다.
  const lost = await raw("Table").findOneAndDelete({ "activationSnapshot.deadlineAt": { $type: "null" } }); // 칸이 없는 문서가 아니라 값이 null인 문서
  assert.ok(lost, "가짜 데이터에 마감이 빈 표가 있어야 한다");
  const back = differing(tool(["to-mongo"], 0));
  assert.match(tool(["switch", "mongo"], 1), /아직 다르다/);
  assert.match(tool(["to-mongo", "--apply"], 0), /양쪽이 같다/);
  // 옮기는 동안에 새 서버로 온 쓰기도 거절하므로 다시 견줘도 옮길 것이 없다.
  await post(WORKER, "/api/chats", { tableId: T.time, name: "새서버손님", message: "되돌리는 동안 온 대화" }, { status: 503 });
  assert.match(tool(["to-mongo", "--apply"], 0), /옮길 것이 없다/, "거절한 쓰기가 D1을 바꾸지 않았다");
  const stoppedD1 = await snapshot(WORKER, allIds);
  ok(`멈춘 새 서버의 조회 답 ${sameAnswers(onD1, stoppedD1, { anyTime: true })}건이 멈추기 전과 같다`);
  await stopWorker(); // 로컬 D1 파일에 정본 표시를 쓰려고 끈다. 운영에서는 멈춘 채로 둔다.
  tool(["switch", "mongo"], 0);
  ok(`다른 줄 ${back}개를 옮기고 정본을 MongoDB로 되돌렸다`);
  const duplicates = await raw("User").countDocuments({ tableId: T.time, name: "민준" });
  assert.equal(duplicates, 2, "D1로 옮기지 않은 겹친 이름 문서는 건드리지 않는다");
  await removeDuplicate();
  const { _id, ...restored } = await raw("Table").findOne({ tableId: lost.tableId });
  assert.deepEqual({ _id: String(_id), ...restored }, { ...lost, _id: String(lost._id) }, "되살린 문서가 지우기 전과 같다");
  ok("Mongo에서 사라진 표 문서(마감이 빈 옛 표)를 지우기 전과 똑같이 되살린다");

  step("7/7 되돌린 뒤 기존 서버로 확인한다");
  // 되돌리기의 마지막: 쓰기 멈춤을 푼다. 운영에서는 WRITE_STOP을 지우고 다시 배포하는 일이다.
  await stopLegacy();
  await startLegacy(mongoUrl);
  ok(`두 서버의 답 ${sameAnswers(await snapshot(LEGACY, allIds), stoppedD1)}건이 같다`);
  const login = (tableId, name, password, status) => post(LEGACY, "/api/users/verify", { tableId, name, password }, { status });
  await login(T.time, "새서버손님", "7788", 200);
  await login(T.time, "새서버손님", "0000", 401);
  await login(onWorker, "하나", "7788", 200);
  await login(T.time, "민준", PASSWORD, 200);
  await login(T.time, "민준", "0000", 401);
  ok("새 서버에서 참여한 사람과 옮겨 온 사람 모두 기존 서버에서 맞는 비밀번호만 통과한다");
  await post(LEGACY, "/api/schedules", { tableId: onWorker, name: "하나", availableTimes: slots(S.week[1], 11 * 60, 13 * 60) });
  await post(LEGACY, "/api/chats", { tableId: onWorker, name: "하나", message: "되돌린 뒤 대화" });
  assert.match(tool(["to-d1", "--apply"], 0), /양쪽이 같다/);
  ok("기존 서버에서 이어서 쓸 수 있고, 다시 D1로 옮길 수도 있다");

  const wrong = mongoUrl.replace("/cmp_", "/cmp_wrong_");
  const refused = spawnSync(process.execPath, toolArgs(["to-d1", "--apply"]), { ...toolOptions(), env: { ...process.env, MONGO_URL: wrong } });
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /원본에 표가 하나도 없다/);
  ok("주소의 DB 이름이 틀려 원본이 비어 있으면 D1을 지우지 않고 멈춘다");
  console.log("\n모두 통과");
};

main().then(() => 0, (error) => { console.error(`\n실패: ${error.stack}`); return 1; })
  .then(async (code) => { await mongoose.disconnect(); stopAll(); process.exit(code); });
