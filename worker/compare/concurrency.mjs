/**
 * 같은 표에 쓰기가 동시에 몰릴 때의 검사(새 서버만).
 *
 *   node compare/concurrency.mjs             로컬 Worker
 *   node compare/concurrency.mjs --remote    Cloudflare에 올린 시험용 Worker(remote/up.mjs로 올린 것)
 *
 * 보는 것
 *   - 덮어쓰기 없음: 200을 받은 저장은 전부 DB에 남고, 실패(500)한 저장은 흔적이 없다
 *   - 집계(schedules)가 끝난 뒤의 참여자 저장값으로 다시 계산한 값과 같다
 *   - 표의 version이 성공한 쓰기 수만큼만 오른다
 *   - 같은 이름으로 동시에 참여하면 한 사람만 생긴다
 * 로컬 D1은 왕복이 1ms 안쪽이라 운영보다 겹치는 틈이 훨씬 짧다. 여기서 재는 것은 "겹쳤을 때 맞게 처리하는가"이고
 * "운영에서 얼마나 자주 겹치는가"는 아니다. --remote로 돌리면 실제 왕복 시간에서 겹쳐 본다.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { TMP_DIR, WORKER, queryD1, startWorker, stopAll } from "./lib/servers.mjs";
import { call } from "./lib/call.mjs";
import { calculateTimeInfo } from "../src/lib/legacy.js";

const DATES = ["2027-03-01", "2027-03-02", "2027-03-03"];
const remote = process.argv.includes("--remote") ? await import("../remote/lib.mjs") : null;
const send = remote ? remote.callRemote : (request) => call(WORKER, request);
const post = (pathname, body, method = "POST") => send({ method, path: pathname, body });
const slot = (i) => `${DATES[i % 3]}-${String(9 + (Math.floor(i / 3) % 9)).padStart(2, "0")}:${i % 2 ? "30" : "00"}`;

const readTable = (tableId) => {
  const [tables, users, schedules, chats, deleted] = (remote ? remote.remoteRows : queryD1)([
    `SELECT version FROM tables WHERE table_id = '${tableId}'`,
    `SELECT name, available_times FROM users WHERE table_id = '${tableId}' ORDER BY id`,
    `SELECT time_info FROM schedules WHERE table_id = '${tableId}'`,
    `SELECT COUNT(*) AS n FROM chats WHERE table_id = '${tableId}'`,
    `SELECT COUNT(*) AS n FROM deleted_users WHERE table_id = '${tableId}'`,
  ]);
  return {
    version: tables[0].version,
    users: users.map((row) => ({ name: row.name, availableTimes: JSON.parse(row.available_times) })),
    timeInfo: schedules[0] ? JSON.parse(schedules[0].time_info).map(({ _id, ...rest }) => rest) : null,
    chats: chats[0].n,
    deleted: deleted[0].n,
  };
};

const main = async () => {
  if (!remote) {
    fs.mkdirSync(TMP_DIR, { recursive: true });
    const empty = path.join(TMP_DIR, "empty.sql");
    fs.writeFileSync(empty, "SELECT 1;\n");
    await startWorker(Date.now().toString(36), empty);
  }

  const created = await post("/api/tables", { title: "동시 저장", dates: DATES, startHour: "09:00", endHour: "18:00" });
  const tableId = created.json.data.tableId;
  const names = Array.from({ length: 30 }, (_, i) => `사람${i + 1}`);
  for (const name of names) assert.equal((await post("/api/users", { tableId, name, password: "1234" })).json.code, 201);

  console.log("\n같은 표에 서로 다른 사람이 동시에 저장");
  const expected = new Map(names.map((name) => [name, []]));
  let round = 0;
  for (const size of [2, 4, 8, 12, 20, 30]) {
    for (let repeat = 0; repeat < 3; repeat += 1) {
      round += 1;
      const before = readTable(tableId);
      const batch = names.slice(0, size).map((name, i) => ({ name, times: [slot(round * 7 + i), slot(round * 11 + i + 1), slot(i)] }));
      const answers = await Promise.all(batch.map(({ name, times }) => post("/api/schedules", { tableId, name, availableTimes: times })));
      const okCount = answers.filter((res) => res.status === 200).length;
      answers.forEach((res, i) => {
        assert.ok([200, 500].includes(res.status), `뜻밖의 상태 ${res.status}`);
        if (res.status === 200) expected.set(batch[i].name, [...new Set(batch[i].times)]);
      });
      const after = readTable(tableId);
      for (const user of after.users) assert.deepEqual(user.availableTimes, expected.get(user.name), `${user.name}의 저장값`);
      assert.deepEqual(after.timeInfo, calculateTimeInfo(after.users), "집계 = 저장값으로 다시 계산한 값");
      assert.equal(after.version - before.version, okCount, "version은 성공한 쓰기 수만큼");
      const slowest = Math.round(Math.max(...answers.map((res) => res.ms)));
      console.log(`  동시 ${String(size).padStart(2)}건 (${repeat + 1}/3): 성공 ${okCount} · 실패(500) ${size - okCount} · 가장 느린 답 ${slowest}ms`);
    }
  }

  console.log("\n저장·참여·대화·취소가 한꺼번에");
  const before = readTable(tableId);
  const mixed = await Promise.all([
    post("/api/schedules", { tableId, name: "사람1", availableTimes: [slot(1)] }),
    post("/api/schedules", { tableId, name: "사람2", availableTimes: [slot(2)] }),
    post("/api/users", { tableId, name: "새사람A", password: "1234", availableTimes: [slot(3)] }),
    post("/api/users", { tableId, name: "새사람B", password: "1234" }),
    post("/api/chats", { tableId, name: "사람3", message: "동시에 보낸 대화" }),
    post("/api/users", { tableId, name: "사람12", password: "1234" }, "DELETE"),
    post("/api/users", { tableId, name: "사람4", password: "1234" }),
  ]);
  const labels = ["저장1", "저장2", "새 참여A", "새 참여B", "대화", "취소", "다시 들어옴"];
  console.log(`  ${mixed.map((res, i) => `${labels[i]} ${res.status}`).join(" · ")}`);
  const after = readTable(tableId);
  const guardedOk = [mixed[0], mixed[1], mixed[5]].filter((res) => res.status === 200).length;
  assert.equal(after.version - before.version, guardedOk + 4, "version");
  assert.equal(after.chats, 1);
  assert.equal(after.deleted, mixed[5].status === 200 ? 1 : 0);
  assert.equal(after.users.some((user) => user.name === "사람12"), mixed[5].status !== 200);
  assert.ok(after.users.some((user) => user.name === "새사람A") && after.users.some((user) => user.name === "새사람B"));
  // 참여(가능 시간 함께)는 집계를 다시 계산하지 않는다(기존과 같다). 집계에는 저장·취소가 반영한 값만 들어간다.
  const lastWriterView = calculateTimeInfo(after.users);
  const stored = JSON.stringify(after.timeInfo);
  const withoutNewcomers = JSON.stringify(calculateTimeInfo(after.users.filter((user) => !user.name.startsWith("새사람"))));
  const withA = JSON.stringify(calculateTimeInfo(after.users.filter((user) => user.name !== "새사람B")));
  assert.ok([JSON.stringify(lastWriterView), withoutNewcomers, withA].includes(stored), "집계가 어느 한 시점의 참여자 전체와 맞는다");

  console.log("\n같은 이름으로 동시에 참여 10건");
  const same = await Promise.all(Array.from({ length: 10 }, () => post("/api/users", { tableId, name: "쌍둥이", password: "1234" })));
  const codes = same.map((res) => res.json?.code);
  console.log(`  새 참여(code 201) ${codes.filter((c) => c === 201).length}건 · 다시 들어옴(code 200) ${codes.filter((c) => c === 200).length}건`);
  assert.equal(codes.filter((c) => c === 201).length, 1, "새 참여는 한 건만");
  assert.equal(codes.filter((c) => c === 200).length, 9);
  assert.equal(readTable(tableId).users.filter((user) => user.name === "쌍둥이").length, 1);

  console.log("\n통과: 덮어쓰기·어긋난 집계·겹친 참여 없음");
};

main()
  .then(() => { stopAll(); process.exit(0); })
  .catch((error) => { console.error(`\n[동시 검사] 실패: ${error.stack || error}`); stopAll(); process.exit(1); });
