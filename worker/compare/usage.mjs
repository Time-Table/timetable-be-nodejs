/**
 * 운영 크기에서 요청 하나가 D1을 몇 줄 읽고 쓰는지 잰다(새 서버만, 로컬).
 *
 *   node compare/usage.mjs        (먼저 node compare/run.mjs를 한 번 돌려 둔다. 그때 만든 가짜 데이터 복사본을 쓴다)
 *
 * 비교용 가짜 데이터는 작아서 관리자 보고서가 운영에서 몇 줄을 읽을지 알 수 없다. 가짜 데이터를 27벌로 불려 운영과 비슷한 크기에서 잰다.
 */
import fs from "node:fs";
import path from "node:path";
import { ADMIN_TOKEN, WORKER, WORKER_DIR, queryD1, startWorker, stopAll } from "./lib/servers.mjs";
import { call } from "./lib/call.mjs";
import { LAP, growStatements, usageRequests } from "./lib/production.mjs";

const OUT_DIR = path.join(WORKER_DIR, "compare/.out");
const main = async () => {
  const seedFile = path.join(OUT_DIR, "seed.sql");
  if (!fs.existsSync(seedFile)) throw new Error("가짜 데이터 복사본이 없다. node compare/run.mjs를 먼저 돌린다.");
  await startWorker(`usage${Date.now().toString(36)}`, seedFile);
  // 표 화면 A/B는 꺼져 있으면 보고서가 아무것도 읽지 않는다. 40일 전에 시작한 것으로 둔다.
  queryD1([`INSERT INTO experiments (key, oid, started_at) VALUES ('table-ab-2', '${"a".repeat(24)}', '${new Date(Date.now() - 40 * 86400000).toISOString()}') ` +
    "ON CONFLICT(key) DO UPDATE SET started_at = excluded.started_at, stopped_at = NULL"]);

  const count = () => queryD1(["SELECT (SELECT COUNT(*) FROM tables) AS tables, (SELECT COUNT(*) FROM users) AS users, (SELECT COUNT(*) FROM events) AS events, " +
    "(SELECT COUNT(DISTINCT visitor_id) FROM events) AS visitors, (SELECT MIN(date) FROM events) AS first_day, (SELECT COUNT(*) FROM blog_views) AS blog_views, (SELECT COUNT(*) FROM visiters) AS days"])[0][0];
  const small = count();
  const measure = async (requests) => {
    const out = [];
    for (const [name, method, pathname, body] of requests) {
      const res = await call(WORKER, { method, path: pathname, body, headers: { "x-admin-token": ADMIN_TOKEN } });
      const [read, written] = (res.headers["x-d1-rows"] || "").split(",").map(Number);
      out.push({ name, status: res.status, read, written, ms: Math.round(res.ms) });
    }
    return out;
  };
  const anyTable = queryD1(["SELECT u.table_id AS id FROM users u GROUP BY u.table_id ORDER BY COUNT(*) DESC LIMIT 1 OFFSET 3"])[0][0].id;
  const requests = usageRequests(anyTable);
  const before = await measure(requests);

  for (const statement of growStatements(26)) queryD1([statement]); // 원본 1벌 + 26벌
  const big = count();
  const after = await measure(requests);

  console.log(`가짜 데이터: 표 ${small.tables} · 참여자 ${small.users} · 이벤트 ${small.events}(방문자 ${small.visitors}명)`);
  console.log(`불린 뒤   : 표 ${big.tables} · 참여자 ${big.users} · 이벤트 ${big.events}(방문자 ${big.visitors}명, 가장 이른 날 ${big.first_day}) · 블로그 조회 ${big.blog_views} · 날짜 카운터 ${big.days}`);
  console.log("\n요청 한 번이 읽은 줄(가짜 → 불린 뒤) · 쓴 줄 · 불린 뒤 응답 시간(로컬)");
  for (const [i, row] of after.entries()) {
    console.log(`  ${String(before[i].read).padStart(7)} → ${String(row.read).padStart(8)}줄 · 쓰기 ${String(row.written).padStart(2)} · ${String(row.ms).padStart(4)}ms · ${row.name}${row.status >= 400 ? ` (상태 ${row.status})` : ""}`);
  }
  const lap = LAP.reduce((sum, name) => sum + after.find((row) => row.name === name).read, 0);
  console.log(`\n관리자 탭 한 바퀴: ${lap.toLocaleString("en-US")}줄`);
  fs.writeFileSync(path.join(OUT_DIR, "usage.json"), JSON.stringify({ at: new Date().toISOString(), small, big, lap, before, after }, null, 2));
};

main().catch((error) => { console.error(error); process.exitCode = 1; }).finally(stopAll);
