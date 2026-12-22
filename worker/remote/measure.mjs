/**
 * 올린 Worker의 응답 시간(이 컴퓨터에서 잰 왕복)과 Cloudflare가 잰 CPU 시간을 모은다.
 *
 *   node remote/measure.mjs <이름> [보고서 반복=6, 0이면 안 잼] [손님 반복=12]
 *
 * CPU 시간은 `wrangler tail` 기록에서 가져온다. tail은 요청을 다 잡지 못하므로 표본 수를 함께 적는다.
 * 요청이 읽고 쓴 줄을 모두 더해 끝에 찍는다.
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { usageRequests } from "../compare/lib/production.mjs";
import { OUT_DIR, WORKER_DIR, WORKER_NAME, WRANGLER, callRemote, secrets } from "./lib.mjs";

const [name = "기본", reportRepeat = 6, guestRepeat = 12] = process.argv.slice(2);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const runId = Date.now().toString(36);
const totals = { read: 0, written: 0, requests: 0 };
let seq = 0;
const send = async (method, pathname, body) => {
  const mark = `${runId}-${++seq}`;
  const res = await callRemote({ method, path: `${pathname}${pathname.includes("?") ? "&" : "?"}_m=${mark}`, body, headers: { "x-admin-token": secrets().ADMIN_TOKEN } });
  const [read, written, statements] = (res.headers["x-d1-rows"] || "0,0,0").split(",").map(Number);
  totals.read += read; totals.written += written; totals.requests += 1;
  return { mark, status: res.status, code: res.json?.code, json: res.json, ms: res.ms, read, written, statements, colo: (res.headers["cf-ray"] || "").split("-")[1], placement: res.headers["cf-placement"] };
};

// wrangler tail의 JSON(여러 줄)을 객체 단위로 잘라 읽는다.
const events = new Map();
const outcomes = {};
let raw = "";
const feed = (chunk) => {
  raw += chunk;
  let depth = 0, start = -1, inString = false, escaped = false, consumed = 0;
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i];
    if (inString) { if (escaped) escaped = false; else if (ch === "\\") escaped = true; else if (ch === '"') inString = false; continue; }
    if (ch === '"') inString = true;
    else if (ch === "{") { if (depth === 0) start = i; depth += 1; }
    else if (ch === "}") {
      depth -= 1;
      if (depth === 0 && start >= 0) {
        try {
          const event = JSON.parse(raw.slice(start, i + 1));
          outcomes[event.outcome] = (outcomes[event.outcome] || 0) + 1;
          const mark = /[?&]_m=([^&]+)/.exec(event?.event?.request?.url || "")?.[1];
          if (mark) events.set(mark, event.cpuTime);
        } catch { /* 깨진 조각은 버린다 */ }
        consumed = i + 1; start = -1;
      }
    }
  }
  raw = raw.slice(consumed);
};
const tail = spawn(WRANGLER, ["tail", WORKER_NAME, "--format", "json"], { cwd: WORKER_DIR, stdio: ["ignore", "pipe", "ignore"] });
tail.stdout.on("data", (data) => feed(String(data)));

const main = async () => {
  let attached = false;
  for (let i = 0; i < 12 && !attached; i += 1) {
    await sleep(2000);
    const { mark } = await send("GET", "/api/nope");
    await sleep(1500);
    attached = events.has(mark);
  }
  console.log(attached ? "tail 연결됨" : "tail 기록을 못 받았다. 응답 시간만 잰다.");

  const rows = [];
  const add = (label, runs) => {
    const ms = runs.map((run) => run.ms).sort((a, b) => a - b);
    const cpu = runs.map((run) => events.get(run.mark)).filter((value) => typeof value === "number").sort((a, b) => a - b);
    const at = (list, q) => (list.length ? Math.round(list[Math.min(list.length - 1, Math.floor(list.length * q))]) : "-");
    rows.push({ 요청: label, 상태: [...new Set(runs.map((run) => run.code ?? run.status))].join(","), "응답 중간값": at(ms, 0.5), "가장 느림": at(ms, 1),
      "CPU 중간값": at(cpu, 0.5), "CPU 최대": at(cpu, 1), "CPU 표본": `${cpu.length}/${runs.length}`, "SQL 문장": runs.at(-1).statements, 위치: [...new Set(runs.map((run) => run.placement || run.colo))].join(",") });
  };
  const groups = [];
  const repeat = async (label, times, make) => {
    const runs = [];
    for (let i = 0; i <= Number(times); i += 1) { const run = await send(...make(i)); if (i) runs.push(run); } // 첫 번은 데우기
    groups.push([label, runs]);
  };

  await repeat("DB 없는 답", guestRepeat, () => ["GET", "/api/nope"]);
  await repeat("사전 확인(OPTIONS)", guestRepeat, () => ["OPTIONS", "/api/schedules"]);
  // 손님 흐름: 표 만들기는 1분에 8번까지라 여섯 번만 잰다.
  const dates = ["2027-03-01", "2027-03-02", "2027-03-03"];
  const created = [];
  for (let i = 0; i < 6; i += 1) created.push(await send("POST", "/api/tables", { title: `측정 ${i}`, dates, startHour: "09:00", endHour: "18:00", creatorVisitorId: "measure" }));
  groups.push(["표 만들기", created]);
  const tableId = created[0].json.data.tableId;
  await repeat("새 참여", guestRepeat, (i) => ["POST", "/api/users", { tableId, name: `사람${i}`, password: "1234" }]);
  await repeat("다시 들어오기", guestRepeat, (i) => ["POST", "/api/users", { tableId, name: `사람${i}`, password: "1234" }]);
  await repeat("가능 시간 저장", guestRepeat, (i) => ["POST", "/api/schedules", { tableId, name: `사람${i}`, availableTimes: ["2027-03-01-10:00", "2027-03-01-10:30", `2027-03-02-1${i % 8}:00`] }]);
  await repeat("대화 보내기", 4, (i) => ["POST", "/api/chats", { tableId, name: "사람1", message: `측정 ${i}` }]);
  await repeat("대화 목록", guestRepeat, () => ["GET", `/api/chats?tableId=${tableId}`]);
  for (const [label, method, url, body] of usageRequests(tableId)) {
    const times = Number(label.includes("손님") ? guestRepeat : reportRepeat);
    if (times) await repeat(label, times, () => [method, url, body]);
  }

  await sleep(6000); // 늦게 오는 tail 기록
  for (const [label, runs] of groups) add(label, runs);
  console.table(rows);
  console.log(`요청 ${totals.requests}건 · 읽은 줄 ${totals.read.toLocaleString("en-US")} · 쓴 줄 ${totals.written.toLocaleString("en-US")} · tail 결과`, outcomes);
  fs.writeFileSync(path.join(OUT_DIR, `remote-measure-${runId}.json`), JSON.stringify({ name, at: new Date().toISOString(), totals, outcomes, rows }, null, 2));
};
main().catch((error) => { console.error(error); process.exitCode = 1; }).finally(() => { tail.kill("SIGINT"); setTimeout(() => process.exit(), 500); });
