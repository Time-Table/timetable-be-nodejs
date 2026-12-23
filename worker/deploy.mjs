/**
 * 운영 Worker(timetable-api)와 운영 D1(timetable)을 다룬다. 먼저 wrangler login이 되어 있어야 한다.
 *
 *   node deploy.mjs db                   D1이 없으면 미국 서부에 만들고, 아직 안 넣은 표 구조(migrations/)를 넣는다
 *   node deploy.mjs --write-stop on      Worker 올리기. 쓰기 멈춤을 켠다
 *   node deploy.mjs --write-stop off     Worker 올리기. 쓰기 멈춤을 끈다. 정본이 D1일 때만 된다(migrate/run.mjs switch d1)
 *
 * 쓰기 멈춤은 매번 적게 한다. 적지 않아도 되면 코드만 고쳐 올리려다 스위치가 바뀔 수 있다.
 * 비밀값(NEEDED)은 여기서 넣지 않는다. npx wrangler secret put <이름> --name timetable-api 로 넣고, 다시 올려도 남는다.
 */
import fs from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { openD1, readState } from "./migrate/d1.mjs";
import { OUT_DIR, WORKER_DIR, findDb, wrangler } from "./remote/lib.mjs";

const SITE = "timetable2.com";
const WORKER = "timetable-api";
const DB = "timetable";
const CONFIG = path.join(OUT_DIR, "production.json");
const NEEDED = ["ADMIN_PASSWORD", "ADMIN_TOKEN"];

/** wrangler.jsonc에 운영에서만 쓰는 값을 얹는다. workers.dev 주소는 도메인 앞단의 요청 제한을 비켜 가므로 닫는다. */
const writeConfig = (id, vars = {}) => {
  const base = JSON.parse(fs.readFileSync(path.join(WORKER_DIR, "wrangler.jsonc"), "utf8").replace(/^\s*\/\/.*$/gm, ""));
  delete base.$schema;
  fs.mkdirSync(OUT_DIR, { recursive: true });
  fs.writeFileSync(CONFIG, JSON.stringify({
    ...base, name: WORKER, main: "../../src/index.js", workers_dev: false, preview_urls: false,
    routes: [{ pattern: `${SITE}/api/*`, zone_name: SITE }],
    vars: { CORS: `https://${SITE}`, ...vars },
    d1_databases: [{ binding: "DB", database_name: DB, database_id: id, migrations_dir: "../../migrations" }],
  }, null, 2));
};

const setUpDb = () => {
  if (!findDb(DB)) wrangler(["d1", "create", DB, "--location", "wnam"]);
  const id = findDb(DB);
  if (!id) throw new Error("만든 D1을 찾지 못했다.");
  writeConfig(id);
  console.log(wrangler(["d1", "migrations", "apply", DB, "--remote", "--force", "-c", CONFIG]));
};

const deploy = async (writeStop) => {
  const id = findDb(DB);
  if (!id) throw new Error("운영 D1이 없다. node deploy.mjs db를 먼저 돌린다.");
  const saved = wrangler(["secret", "list", "--name", WORKER]);
  const missing = NEEDED.filter((name) => !saved.includes(`"${name}"`));
  if (missing.length) throw new Error(`비밀값이 없다: ${missing.join(", ")}`);
  if (writeStop === "off") {
    const { db, close } = await openD1({ name: DB });
    const { master } = await readState(db).finally(close);
    if (master !== "d1") throw new Error("아직 정본이 MongoDB다. 지금 쓰기 멈춤을 끄면 두 DB에 따로 쌓인다. migrate/run.mjs switch d1을 먼저 한다.");
  }
  writeConfig(id, writeStop === "on" ? { WRITE_STOP: "1" } : {});
  console.log(wrangler(["deploy", "-c", CONFIG]));
  console.log(`쓰기 멈춤: ${writeStop === "on" ? "켬" : "끔"}`);
  // LEGACY_API(기존 서버 주소)가 있으면 옛 방식 비밀번호를 그쪽에 먼저 묻는다. 지우면 새 서버가 직접 계산한다(src/lib/password.js).
  console.log(`옛 방식 비밀번호: ${saved.includes('"LEGACY_API"') ? "기존 서버에 먼저 묻는다" : "직접 계산한다"}`);
};

const { values, positionals } = parseArgs({ allowPositionals: true, options: { "write-stop": { type: "string" } } });
const writeStop = values["write-stop"];
try {
  if (positionals[0] === "db") setUpDb();
  else if (writeStop === "on" || writeStop === "off") await deploy(writeStop);
  else throw new Error("쓰는 법: node deploy.mjs db | node deploy.mjs --write-stop on|off");
} catch (error) {
  console.error(`멈췄다: ${error.message}${error.stderr ? `\n${error.stderr}` : ""}`);
  process.exitCode = 1;
}
