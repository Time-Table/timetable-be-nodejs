/**
 * 시험용 D1을 만들어 가짜 데이터를 넣고 Worker를 올린다.
 *
 *   node remote/up.mjs data      D1 만들기 + 표 구조 + 가짜 데이터(이미 있으면 멈춘다)
 *        --location wnam               D1을 둘 곳(기본 apac. wnam = 미국 서부)
 *        --copies 0                    가짜 데이터를 불릴 벌 수(기본 20. 0이면 원본 한 벌만)
 *   REMOTE_SET=usw node remote/up.mjs …   이름에 -usw를 붙인 둘째 묶음을 따로 다룬다(위치를 견줄 때)
 *   node remote/up.mjs deploy    Worker 올리기(코드를 고친 뒤 다시 돌려도 된다)
 *        --region aws:ap-northeast-1   Worker를 그 지역 가까이에서 돌린다(D1이 있는 쪽)
 *        --site timetable2.com         그 도메인의 /api/* 를 이 Worker로 보낸다(workers.dev 주소도 그대로 열린다)
 *        --triggers "* * * * *"        정해진 시각 작업을 바꿔 단다
 *        --worker timetable-api        이 묶음의 D1을 다른 이름의 Worker에 물려 올린다(이미 그 Worker에 붙은 주소는 wrangler로 못 옮기므로 Worker 쪽을 바꾼다)
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { growStatements } from "../compare/lib/production.mjs";
import { CONFIG, DB_NAME, OUT_DIR, SECRETS, WORKER_DIR, WORKER_NAME, findDb, remoteFile, remoteSql, saveUrl, wrangler } from "./lib.mjs";

const take = (list, name) => { const at = list.indexOf(name); return at >= 0 ? list.splice(at, 2)[1] : undefined; };

const writeConfig = (id, { placement, site, worker } = {}) => {
  const base = JSON.parse(fs.readFileSync(path.join(WORKER_DIR, "wrangler.jsonc"), "utf8").replace(/^\s*\/\/.*$/gm, ""));
  delete base.$schema;
  fs.writeFileSync(CONFIG, JSON.stringify({
    ...base, name: worker || WORKER_NAME, ...(placement ? { placement: { region: placement } } : {}), ...(site ? { routes: [{ pattern: `${site}/api/*`, zone_name: site }] } : {}), main: "../../src/index.js", workers_dev: true, preview_urls: false,
    vars: { CORS: site ? `https://${site}` : "http://localhost:3000", METER: "1" },
    d1_databases: [{ binding: "DB", database_name: DB_NAME, database_id: id, migrations_dir: "../../migrations" }],
  }, null, 2));
};

const data = (extra) => {
  const location = take(extra, "--location") || "apac";
  const copies = Number(take(extra, "--copies") ?? 20); // 원본 1벌 + 이만큼
  let id = findDb();
  if (!id) {
    wrangler(["d1", "create", DB_NAME, "--location", location]);
    id = findDb();
  }
  if (!id) throw new Error("만든 D1을 찾지 못했다.");
  writeConfig(id);
  if (remoteSql("SELECT COUNT(*) AS n FROM sqlite_master WHERE name = 'events'").results[0].n) throw new Error("이미 표가 있다. 다시 넣으려면 D1을 지우고 시작한다.");
  console.log("D1 준비 끝. 표 구조와 가짜 데이터를 넣는다.");
  remoteFile(path.join(WORKER_DIR, "migrations/0001_init.sql"));
  remoteFile(path.join(OUT_DIR, "seed.sql"));
  remoteSql(`INSERT INTO experiments (key, oid, started_at) VALUES ('table-ab-2', '${"a".repeat(24)}', '${new Date(Date.now() - 40 * 86400000).toISOString()}')`);
  let written = 0;
  for (const statement of copies > 0 ? growStatements(copies) : []) {
    const { meta } = remoteSql(statement.replace(/\s+/g, " "));
    written += meta.rows_written;
    console.log(`  ${/INTO (\w+)/.exec(statement)[1]}: ${meta.changes}줄 넣음 · 쓴 줄 ${meta.rows_written} · ${Math.round(meta.duration)}ms`);
  }
  console.log(`불리기에 쓴 줄 합계 ${written}`);
  console.log(remoteSql("SELECT (SELECT COUNT(*) FROM tables) AS tables, (SELECT COUNT(*) FROM users) AS users, (SELECT COUNT(*) FROM events) AS events, (SELECT COUNT(DISTINCT visitor_id) FROM events) AS visitors").results[0]);
};

const deploy = (extra) => {
  const id = findDb();
  if (!id) throw new Error("D1이 없다. node remote/up.mjs data를 먼저 돌린다.");
  const worker = take(extra, "--worker");
  writeConfig(id, { placement: take(extra, "--region"), site: take(extra, "--site"), worker });
  // 이 시험용 Worker에만 쓰는 무작위 값. 로컬·운영 비밀번호와 다르고 화면에 찍지 않는다.
  if (!fs.existsSync(SECRETS)) {
    fs.writeFileSync(SECRETS, JSON.stringify({ ADMIN_PASSWORD: crypto.randomBytes(12).toString("hex"), ADMIN_TOKEN: crypto.randomBytes(24).toString("hex") }), { mode: 0o600 });
  }
  const out = wrangler(["deploy", "-c", CONFIG, "--secrets-file", SECRETS, ...extra]);
  const url = /https:\/\/[A-Za-z0-9.-]*workers\.dev/.exec(out)?.[0];
  if (url && !worker) saveUrl(url);
  console.log(out.replace(/"?(ADMIN_\w+)"?[^\n]*/g, "$1 (가림)"));
};

const [step, ...extra] = process.argv.slice(2);
if (step === "data") data(extra);
else if (step === "deploy") deploy(extra);
else console.log("data 또는 deploy를 적는다.");
