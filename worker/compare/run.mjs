/**
 * 두 서버 답 비교: 기존 서버(Express + Mongo)와 새 서버(Workers + D1)에 같은 요청을 보내 답이 같은지 본다.
 *
 *   node compare/run.mjs            전체
 *   node compare/run.mjs --show     다른 답의 양쪽 본문 앞부분도 보여 준다
 *   node compare/run.mjs --bodies   compare/.out/last.json에 기존 서버 답의 앞부분도 적는다
 *
 * 순서
 *   1. 로컬 Mongo와 기존 서버를 띄운다
 *   2. 기존 서버 API로 가짜 데이터를 넣는다
 *   3. Mongo 내용을 D1로 복사하고 Worker를 띄운다
 *   4. 같은 요청을 양쪽에 보내 답을 비교한다
 *   5. 두 DB에 남은 내용(끝 상태)을 비교한다
 *   6. 일부러 다르게 만든 요청(의도한 차이)을 보내고, 새 서버가 아무것도 쓰지 않았는지 본다
 *   7. 같은 IP로 한도를 넘겨 보내 두 서버가 같은 요청에서 막는지 본다(요청 제한)
 *   8. 새 서버의 정해진 시각 작업이 기간 지난 기록만 지우는지 본다
 * 다른 답이나 끝 상태 차이가 하나라도 있으면 종료 코드 1.
 *
 * 비교하는 것: 상태 코드, 본문, 헤더 18개(lib/diff.mjs의 WATCHED_HEADERS), DB 끝 상태.
 * ETag는 본문 글자가 같으면 값까지, 다르면 있고 없음과 모양을 본다(lib/diff.mjs).
 * 비교하지 않는 것: date·content-length·연결 관련 헤더, ratelimit-*·retry-after(새 서버는 막을 때만 붙인다. 의도한 차이).
 * 전부 이 컴퓨터 안에서 돈다. 운영 서버·운영 DB는 건드리지 않는다.
 */
import fs from "node:fs";
import path from "node:path";
import {
  ADMIN_TOKEN, BE_DIR, LEGACY, TMP_DIR, WORKER, WORKER_DIR, beRequire, queryD1, startLegacy, startMongo, startWorker, stopAll,
} from "./lib/servers.mjs";
import { buildSql } from "./lib/copy.mjs";
import { call, nextIp } from "./lib/call.mjs";
import { diffResponses } from "./lib/diff.mjs";
import { compareState } from "./lib/state.mjs";
import { seed } from "./seed.mjs";
import { buildCases } from "./cases.mjs";
import { runLimits } from "./limits.mjs";
import { PORTED_COUNT, ROUTE_COUNT } from "../src/router.js";

const SHOW = process.argv.includes("--show");
const BODIES = process.argv.includes("--bodies"); // .out/last.json에 기존 서버 답의 앞부분도 적는다(보고서 내용을 눈으로 볼 때)
const NOT_PORTED_MESSAGE = "아직 Workers로 옮기지 않은 API입니다.";
const TABLE_NAMES = ["tables", "users", "schedules", "chats", "deleted_users", "table_activations", "visiters", "events", "experiments", "inquiries", "blog_views"];
const step = (text) => console.log(`\n${text}`);
const preview = (res) => `${res.status} ${res.text.replace(/\s+/g, " ").slice(0, 220)}`;
const valueOf = (value, ctx) => (typeof value === "function" ? value(ctx) : value);

/** 요청 하나를 양쪽에 보내고 판정한다. ctx는 서버마다 따로다. */
const runCase = async (item, contexts) => {
  const ip = nextIp();
  const sendTo = async (side) => {
    const ctx = contexts[side];
    const res = await call(side === "legacy" ? LEGACY : WORKER, {
      method: item.method, path: valueOf(item.path, ctx), body: valueOf(item.body, ctx), raw: item.raw, type: item.type,
      headers: { ...(item.admin ? { "x-admin-token": ADMIN_TOKEN } : {}), ...valueOf(item.headers, ctx) },
      ip,
    });
    if (item.capture) item.capture(res, ctx);
    return res;
  };
  const order = item.workerFirst ? ["worker", "legacy"] : ["legacy", "worker"];
  const answers = {};
  for (const side of order) answers[side] = await sendTo(side);
  // 순서가 정해져 있지 않은 목록, 서버마다 다른 새 ID처럼 비교 전에 양쪽을 같은 방식으로 다듬어야 하는 답
  if (item.prepare) {
    for (const side of order) {
      if (answers[side].json !== undefined) answers[side].json = item.prepare(structuredClone(answers[side].json), contexts[side]);
    }
  }

  const differences = diffResponses(answers.legacy, answers.worker, item.rules);
  const notPorted = answers.worker.status === 501 && answers.worker.json?.message === NOT_PORTED_MESSAGE;
  const verdict = notPorted ? "notPorted" : item.intended ? "intended" : differences.length ? "different" : "same";
  return { ...item, shownPath: valueOf(item.path, contexts.legacy), verdict, differences, legacy: answers.legacy, worker: answers.worker };
};

const main = async () => {
  const runId = Date.now().toString(36);
  fs.mkdirSync(TMP_DIR, { recursive: true });

  // 요청 제한 숫자는 wrangler.jsonc에 따로 적혀 있다. 기존 서버의 숫자와 같은지 먼저 본다.
  const config = JSON.parse(fs.readFileSync(path.join(WORKER_DIR, "wrangler.jsonc"), "utf8").replace(/^\s*\/\/.*$/gm, ""));
  const { RATE_LIMIT } = beRequire(path.join(BE_DIR, "utils/constants"));
  const wanted = { LIMIT_GENERAL: RATE_LIMIT.GENERAL_MAX, LIMIT_BLOG_IP: RATE_LIMIT.BLOG_VIEW_IP_MAX, LIMIT_BLOG_VISITOR: RATE_LIMIT.BLOG_VIEW_VISITOR_MAX };
  for (const [name, limit] of Object.entries(wanted)) {
    const found = (config.ratelimits || []).find((entry) => entry.name === name);
    if (found?.simple?.limit !== limit || found?.simple?.period !== 60) throw new Error(`wrangler.jsonc의 요청 제한 ${name}이 기존 서버(1분 ${limit}회)와 다르다.`);
  }

  step("1/8 로컬 Mongo와 기존 서버를 띄운다");
  const mongoUrl = await startMongo(runId);
  await startLegacy(mongoUrl);
  const mongoose = beRequire("mongoose");
  await mongoose.connect(mongoUrl);

  step("2/8 기존 서버에 가짜 데이터를 넣는다");
  const seeded = await seed();
  console.log(`  표 ${Object.keys(seeded.tables).length}개 · 지난 날짜 데이터: ${Object.entries(seeded.historyCounts).map(([name, n]) => `${name} ${n}`).join(" · ")}`);

  step("3/8 Mongo 내용을 D1로 복사하고 Worker를 띄운다");
  const { statements, counts, notes } = await buildSql();
  const seedFile = path.join(TMP_DIR, `seed-${runId}.sql`);
  fs.writeFileSync(seedFile, `${statements.join("\n")}\n`);
  // usage.mjs가 같은 데이터를 불려 쓴다(임시 폴더는 며칠 뒤 운영체제가 지운다).
  fs.mkdirSync(path.join(WORKER_DIR, "compare/.out"), { recursive: true });
  fs.copyFileSync(seedFile, path.join(WORKER_DIR, "compare/.out/seed.sql"));
  const longest = statements.reduce((max, line) => Math.max(max, Buffer.byteLength(line)), 0);
  console.log(`  ${Object.entries(counts).map(([table, n]) => `${table} ${n}`).join(" · ")}`);
  console.log(`  가장 긴 SQL 한 문장 ${(longest / 1024).toFixed(1)}KB (운영 D1의 한 문장 한도는 100KB)`);
  for (const note of notes) console.log(`  참고: ${note}`);
  await startWorker(runId, seedFile);

  step("4/8 같은 요청을 양쪽에 보낸다");
  // 표 화면 A/B는 API로 "지금" 시작할 수만 있다. 결과 보고서를 지난 기록으로 확인하려고 시작 시각을 두 DB에서 직접 40일 전으로 돌린다.
  const backdateTableAb = async () => {
    const startedAt = new Date(Date.now() - 40 * 86400000);
    const Experiment = beRequire(path.join(BE_DIR, "models/Experiment"));
    await Experiment.collection.updateOne({ key: "table-ab-2" }, { $set: { startedAt }, $unset: { stoppedAt: "" } });
    queryD1([`UPDATE experiments SET started_at = '${startedAt.toISOString()}', stopped_at = NULL WHERE key = 'table-ab-2'`]);
  };
  const cases = buildCases(seeded, { backdateTableAb });
  const contexts = { legacy: { created: [] }, worker: { created: [] } };
  const results = [];
  for (const item of cases.main) {
    if (item.hook) await item.hook();
    else results.push(await runCase(item, contexts));
  }

  const groups = [...new Set(results.map((r) => r.group))];
  for (const group of groups) {
    const rows = results.filter((r) => r.group === group);
    const count = (verdict) => rows.filter((r) => r.verdict === verdict).length;
    const parts = [`같음 ${count("same")}`];
    if (count("different")) parts.push(`다름 ${count("different")}`);
    if (count("notPorted")) parts.push(`아직 안 옮김 ${count("notPorted")}`);
    console.log(`  [${group}] ${rows.length}건: ${parts.join(" · ")}`);
  }

  step("5/8 두 DB에 남은 내용(끝 상태)을 비교한다");
  // 응답이 나간 뒤에 끝나는 쓰기(옛 방식 비밀번호를 새 방식으로 바꿔 두기)를 잠깐 기다린다.
  await new Promise((resolve) => setTimeout(resolve, 500));
  const pairs = new Map(contexts.worker.created.map((id, i) => [id, contexts.legacy.created[i]]));
  const state = await compareState(pairs, cases.stateRules);
  console.log(`  줄 수(기존/새): ${state.summary}`);
  console.log(state.differences.length ? `  다른 곳 ${state.differences.length}곳` : "  같음");
  for (const line of state.differences.slice(0, 25)) console.log(`    ${line}`);
  if (state.differences.length > 25) console.log(`    … 그 밖에 ${state.differences.length - 25}곳`);

  step("6/8 일부러 다르게 만든 요청(의도한 차이)을 보낸다");
  const dump = () => JSON.stringify(queryD1(TABLE_NAMES.map((name) => `SELECT * FROM ${name} ORDER BY 1`)));
  const before = dump();
  const tailResults = [];
  for (const item of cases.tail) tailResults.push(await runCase(item, contexts));
  await new Promise((resolve) => setTimeout(resolve, 300));
  const untouched = dump() === before;
  for (const row of tailResults) {
    console.log(`  - [${row.group}] ${row.name}  (${row.method} ${String(row.shownPath).slice(0, 70)})`);
    console.log(`      기존: ${preview(row.legacy).slice(0, 150)}`);
    console.log(`      새  : ${preview(row.worker).slice(0, 150)}`);
  }
  console.log(untouched ? `  새 서버는 이 ${tailResults.length}건에 아무것도 쓰지 않았다(DB 내용 그대로).` : "  새 서버의 DB 내용이 바뀌었다 ← 고쳐야 한다");

  step("7/8 요청 제한: 같은 IP로 한도를 넘겨 보낸다");
  const limits = await runLimits(seeded);
  for (const row of limits) {
    console.log(`  ${row.problems.length ? "다름" : "같음"} · ${row.name} (요청 ${row.total}건)`);
    for (const line of row.problems.slice(0, 8)) console.log(`      ${line}`);
  }
  const limitProblems = limits.reduce((sum, row) => sum + row.problems.length, 0);

  step("8/8 기간 지난 기록 지우기(새 서버의 정해진 시각 작업)");
  // 기존 서버는 MongoDB가 알아서 지운다(이벤트 180일, 문의 10년). 새 서버는 하루 한 번 도는 작업이 지운다.
  const ago = (days) => new Date(Date.now() - days * 86400000).toISOString();
  const marks = { oldEvent: "cleanup-old", newEvent: "cleanup-new" };
  queryD1([
    `INSERT INTO events (oid, name, visitor_id, date, created_at) VALUES ('${"c".repeat(24)}', 'landing_view', '${marks.oldEvent}', '2026-01-01', '${ago(181)}')`,
    `INSERT INTO events (oid, name, visitor_id, date, created_at) VALUES ('${"d".repeat(24)}', 'landing_view', '${marks.newEvent}', '2026-01-01', '${ago(179)}')`,
    `INSERT INTO inquiries (oid, category, summary, detail, created_at) VALUES ('${"e".repeat(24)}', 'other', 'cleanup-old', 'x', '${ago(3651)}')`,
    `INSERT INTO inquiries (oid, category, summary, detail, created_at) VALUES ('${"f".repeat(24)}', 'other', 'cleanup-new', 'x', '${ago(3649)}')`,
    `INSERT INTO rate_hits (key, hits, reset_at) VALUES ('cleanup-old', 9, '${ago(1)}')`,
    `INSERT INTO rate_hits (key, hits, reset_at) VALUES ('cleanup-new', 9, '${ago(-1)}')`,
  ]);
  const countRows = () => queryD1([
    "SELECT COUNT(*) AS n FROM events", "SELECT COUNT(*) AS n FROM inquiries",
    "SELECT visitor_id AS mark FROM events WHERE visitor_id LIKE 'cleanup-%' UNION ALL SELECT summary FROM inquiries WHERE summary LIKE 'cleanup-%' " +
      "UNION ALL SELECT key FROM rate_hits WHERE key LIKE 'cleanup-%' ORDER BY 1",
  ]);
  const beforeCleanup = countRows();
  const ran = await call(WORKER, { method: "GET", path: "/__scheduled?cron=30+18+*+*+*" });
  await new Promise((resolve) => setTimeout(resolve, 1000));
  const afterCleanup = countRows();
  const left = afterCleanup[2].map((row) => row.mark).join(", ");
  const cleanupOk = ran.status === 200 && left === "cleanup-new, cleanup-new, cleanup-new" &&
    afterCleanup[0][0].n === beforeCleanup[0][0].n - 1 && afterCleanup[1][0].n === beforeCleanup[1][0].n - 1;
  console.log(`  작업 응답 ${ran.status} · 이벤트 ${beforeCleanup[0][0].n} → ${afterCleanup[0][0].n}줄 · 문의 ${beforeCleanup[1][0].n} → ${afterCleanup[1][0].n}줄 · 남은 시험 줄: ${left}`);
  console.log(cleanupOk ? "  기간 지난 줄(이벤트 181일·문의 10년 1일·끝난 제한 횟수)만 지워졌다." : "  예상과 다르다 ← 고쳐야 한다");

  const list = (verdict, title) => {
    const rows = results.filter((r) => r.verdict === verdict);
    if (!rows.length) return;
    console.log(`\n${title} ${rows.length}건`);
    for (const row of rows) {
      console.log(`  - [${row.group}] ${row.name}  (${row.method} ${String(row.shownPath).slice(0, 90)})`);
      for (const line of row.differences.slice(0, 8)) console.log(`      ${line}`);
      if (row.differences.length > 8) console.log(`      … 그 밖에 ${row.differences.length - 8}곳`);
      if (SHOW) {
        console.log(`      기존: ${preview(row.legacy)}`);
        console.log(`      새  : ${preview(row.worker)}`);
      }
    }
  };
  list("different", "다른 답");
  list("notPorted", "아직 안 옮긴 API에 닿은 요청");

  // D1 사용량(새 서버가 요청마다 읽고 쓴 줄 수). 주소의 ID를 지워 같은 종류끼리 묶고 가장 많이 쓴 값을 본다.
  const usage = new Map();
  for (const row of [...results, ...tailResults]) {
    if (!row.worker.headers["x-d1-rows"]) continue; // METER=0으로 돌렸거나 Worker까지 가지 못한 요청
    const [read, written] = row.worker.headers["x-d1-rows"].split(",").map(Number);
    const kind = `${row.method} ${String(row.shownPath).split("?")[0].toLowerCase().replace(/[0-9a-f]{8}-[0-9a-f-]{27}|[0-9a-f]{24}/g, ":id").replace(/\/+/g, "/")}`;
    const entry = usage.get(kind) || { kind, requests: 0, maxRead: 0, maxWritten: 0 };
    entry.requests += 1;
    entry.maxRead = Math.max(entry.maxRead, read);
    entry.maxWritten = Math.max(entry.maxWritten, written);
    usage.set(kind, entry);
  }
  const usageRows = [...usage.values()];
  console.log("\nD1 사용량(요청 한 번의 최댓값, 이번 가짜 데이터 기준)");
  if (!usageRows.length) console.log("  재지 않음(METER=0). 운영 크기에서 재려면 node compare/usage.mjs");
  if (usageRows.length) console.log("  읽기 많은 순");
  for (const row of [...usageRows].sort((a, b) => b.maxRead - a.maxRead).slice(0, 12)) console.log(`    ${String(row.maxRead).padStart(6)}줄  ${row.kind}`);
  if (usageRows.length) console.log("  쓰기 많은 순");
  for (const row of [...usageRows].sort((a, b) => b.maxWritten - a.maxWritten).slice(0, 12)) console.log(`    ${String(row.maxWritten).padStart(6)}줄  ${row.kind}`);

  const total = (verdict) => results.filter((r) => r.verdict === verdict).length;
  const failed = total("different") > 0 || state.differences.length > 0 || !untouched || limitProblems > 0 || !cleanupOk;
  console.log(
    `\n결과: 요청 ${results.length}건 가운데 같은 답 ${total("same")} · 다른 답 ${total("different")} · 아직 안 옮김 ${total("notPorted")}` +
      ` | DB 끝 상태 차이 ${state.differences.length}곳 | 의도한 차이 ${tailResults.length}건(새 서버 쓰기 ${untouched ? "없음" : "있음"})` +
      `\n요청 제한 ${limits.length}종 ${limits.reduce((sum, row) => sum + row.total, 0)}건: ${limitProblems ? `다른 곳 ${limitProblems}` : "같음"} | 기간 지난 기록 삭제: ${cleanupOk ? "통과" : "실패"}` +
      `\n옮긴 API ${PORTED_COUNT}/${ROUTE_COUNT}`,
  );

  const outDir = path.join(WORKER_DIR, "compare/.out");
  fs.mkdirSync(outDir, { recursive: true });
  const brief = (r) => ({
    group: r.group, name: r.name, method: r.method, path: r.shownPath, verdict: r.verdict, differences: r.differences,
    legacy: { status: r.legacy.status, ms: Math.round(r.legacy.ms) }, worker: { status: r.worker.status, ms: Math.round(r.worker.ms) },
    ...(BODIES ? { legacyBody: r.legacy.text.slice(0, 6000) } : {}),
  });
  fs.writeFileSync(path.join(outDir, "last.json"), JSON.stringify({
    requests: results.map(brief), intended: tailResults.map(brief), stateDifferences: state.differences, workerUntouchedByIntended: untouched,
    limits, cleanupOk, d1Usage: usageRows,
  }, null, 1));

  await mongoose.disconnect();
  return failed ? 1 : 0;
};

main()
  .then((code) => { stopAll(); process.exit(code); })
  .catch((error) => { console.error(`\n[비교] 실패: ${error.stack || error}`); stopAll(); process.exit(2); });
