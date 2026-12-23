/**
 * 옛 방식(bcrypt) 비밀번호를 올린 시험용 Worker가 직접 계산할 때 끊기지 않는지 본다. 가짜 표와 참여자만 쓰고 끝나면 지운다.
 *   node remote/up.mjs deploy && node remote/oldPassword.mjs
 * 틀린 비밀번호는 바꿔 저장되지 않아 보낼 때마다 다시 계산한다. 그래서 몰리는 상황은 틀린 비밀번호로 만든다.
 * 끊긴 요청은 401이 아니라 5xx로 나온다. CPU 시간은 wrangler tail이 잡은 표본에서만 읽는다.
 */
import { spawn } from "node:child_process";
import bcrypt from "bcrypt";
import { WORKER_DIR, WORKER_NAME, WRANGLER, callRemote, remoteSql } from "./lib.mjs";

const TABLE = "old-password-check";
const PEOPLE = 60;
const PASSWORD = "4821";
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const cleanUp = () => remoteSql(`DELETE FROM users WHERE table_id = '${TABLE}'`);
cleanUp();
const now = new Date().toISOString();
const hash = bcrypt.hashSync(PASSWORD, 10);
remoteSql(`INSERT INTO users (oid, table_id, name, password, available_times, created_at, updated_at) VALUES ${
  Array.from({ length: PEOPLE }, (_, i) => `('${String(i).padStart(24, "0")}', '${TABLE}', '사람${i}', '${hash}', '[]', '${now}', '${now}')`).join(",")}`);

const cpu = [];
const outcomes = {};
const errors = {}; // 오류 로그의 앞부분과 나온 횟수
let raw = "";
const tail = spawn(WRANGLER, ["tail", WORKER_NAME, "--format", "json"], { cwd: WORKER_DIR, stdio: ["ignore", "pipe", "ignore"] });
tail.stdout.on("data", (data) => {
  raw += data;
  // 기록 하나는 줄 맨 앞의 "{"에서 시작해 줄 맨 앞의 "}"에서 끝난다.
  for (let end = raw.indexOf("\n}"); end >= 0; end = raw.indexOf("\n}")) {
    const chunk = raw.slice(raw.indexOf("{"), end + 2);
    raw = raw.slice(end + 2);
    try {
      const event = JSON.parse(chunk);
      if (!event.event?.request?.url?.includes("/users/verify")) continue;
      outcomes[event.outcome] = (outcomes[event.outcome] || 0) + 1;
      if (typeof event.cpuTime === "number") cpu.push(event.cpuTime);
      for (const { level, message } of event.logs || []) {
        if (level !== "error") continue;
        const text = [message].flat().join(" ").slice(0, 200);
        errors[text] = (errors[text] || 0) + 1;
      }
    } catch { /* 깨진 조각은 버린다 */ }
  }
});
await sleep(5000);

const verify = (i, password) => callRemote({ method: "POST", path: "/api/users/verify", body: { tableId: TABLE, name: `사람${i % PEOPLE}`, password } });
const run = async (label, total, parallel, password, expected, gap = 0) => {
  const answers = [];
  const started = Date.now();
  for (let i = 0; i < total; i += parallel) {
    answers.push(...await Promise.all(Array.from({ length: Math.min(parallel, total - i) }, (_, k) => verify(i + k, password))));
    if (gap) await sleep(gap);
  }
  const tally = answers.reduce((sum, { status }) => ({ ...sum, [status]: (sum[status] || 0) + 1 }), {});
  const ms = answers.map((answer) => answer.ms).sort((a, b) => a - b);
  const bad = answers.find(({ status }) => status !== expected);
  console.log(`${label}: ${total}번 · 기대 ${expected} · 상태 ${JSON.stringify(tally)} · 중간 ${Math.round(ms[Math.floor(ms.length / 2)])}ms · 최대 ${Math.round(ms.at(-1))}ms · ${((Date.now() - started) / 1000).toFixed(1)}초`,
    bad ? `· 어긋난 답 "${bad.text.slice(0, 120)}"` : "");
};

try {
  await run("한 명씩 띄엄띄엄(맞는 비밀번호)", 6, 1, PASSWORD, 200, 1500);
  await run("같은 사람 다시(새 방식으로 바뀜)", 6, 1, PASSWORD, 200);
  await run("54명이 한꺼번에(맞는 비밀번호)", 54, 54, PASSWORD, 200); // 앞의 6명은 이미 새 방식
  remoteSql(`UPDATE users SET password = '${hash}' WHERE table_id = '${TABLE}'`);
  await run("쉬지 않고 한 줄로(틀린 비밀번호)", 40, 1, "0000", 401);
  await run("10명씩 쉬지 않고(틀린 비밀번호)", 300, 10, "0000", 401);
  await sleep(3000);
  cpu.sort((a, b) => a - b);
  console.log(`tail 표본 ${cpu.length}개 · 끝난 모양 ${JSON.stringify(outcomes)}`, cpu.length ? `· CPU 중간 ${Math.round(cpu[Math.floor(cpu.length / 2)])}ms · 최대 ${Math.round(cpu.at(-1))}ms` : "");
  for (const [text, count] of Object.entries(errors)) console.log(`  오류 ${count}번: ${text}`);
} finally {
  tail.kill();
  cleanUp();
}
