/**
 * 올린 Worker의 답이 로컬 Worker와 같은지 본다(로컬 Worker는 기존 서버와 같은 답임을 compare/run.mjs가 확인했다).
 *   node remote/parity.mjs     로컬에 같은 가짜 데이터를 넣고 조회 요청을 양쪽에 보낸다. 쓰기는 하지 않는다.
 */
import path from "node:path";
import { call } from "../compare/lib/call.mjs";
import { growStatements, usageRequests } from "../compare/lib/production.mjs";
import { ADMIN_TOKEN, WORKER, queryD1, startWorker, stopAll } from "../compare/lib/servers.mjs";
import { OUT_DIR, callRemote, remoteSql, secrets } from "./lib.mjs";

// 요청 시각, 표를 불릴 때 무작위로 만든 _id는 다를 수밖에 없다.
const clean = (value) => JSON.stringify(value, (key, v) => (["asOf", "endAt", "_id"].includes(key) ? 0 : v));

const main = async () => {
  await startWorker(`parity${Date.now().toString(36)}`, path.join(OUT_DIR, "seed.sql"));
  const { started_at: startedAt } = remoteSql("SELECT started_at FROM experiments WHERE key = 'table-ab-2'").results[0];
  queryD1([`INSERT INTO experiments (key, oid, started_at) VALUES ('table-ab-2', '${"a".repeat(24)}', '${startedAt}')`]);
  for (const statement of growStatements(20)) queryD1([statement]);
  const people = queryD1(["SELECT table_id AS id FROM users GROUP BY table_id ORDER BY COUNT(*) DESC, table_id LIMIT 60"])[0].map((row) => row.id);

  const gets = [...new Set([0, 3, 25, 59].flatMap((i) => usageRequests(people[i])).filter(([, method]) => method === "GET").map(([, , url]) => url))];
  for (const id of people.slice(0, 4)) gets.push(`/api/admin/tables/${id}`, `/api/chats?tableId=${id}`);
  gets.push("/api/admin/verify", "/api/tables/no-such-table", "/api/nope", "/api/users", "/api/blog-views/stats?days=abc", "/api/admin/experiments/landing-ab?device=mobile");
  let bad = 0;
  for (const url of gets) {
    for (const withToken of [true, false]) {
      const [local, remote] = await Promise.all([
        call(WORKER, { method: "GET", path: url, headers: withToken ? { "x-admin-token": ADMIN_TOKEN } : {} }),
        callRemote({ path: url, headers: withToken ? { "x-admin-token": secrets().ADMIN_TOKEN } : {} }),
      ]);
      const same = local.status === remote.status && clean(local.json ?? local.text) === clean(remote.json ?? remote.text) &&
        local.headers["x-d1-rows"] === remote.headers["x-d1-rows"] && Boolean(local.headers.etag) === Boolean(remote.headers.etag);
      if (!same) {
        bad += 1;
        console.log(`다름 ${url} (토큰 ${withToken ? "있음" : "없음"}) 상태 ${local.status}/${remote.status} · 읽은 줄 ${local.headers["x-d1-rows"]}/${remote.headers["x-d1-rows"]} · etag ${local.headers.etag}/${remote.headers.etag}`);
      }
    }
  }
  console.log(`로컬과 맞댄 조회 ${gets.length * 2}건 가운데 다름 ${bad}`);
};
main().catch((error) => { console.error(error); process.exitCode = 1; }).finally(stopAll);
