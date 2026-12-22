/**
 * D1 쪽 읽기와 쓰기. 로컬 D1과 Cloudflare에 올린 D1을 같은 코드로 다룬다(wrangler가 로그인과 연결을 맡는다).
 *
 * 값은 SQL 문장에 넣지 않고 JSON 하나로 묶어 따로 보낸다. 문장 하나가 100KB를 넘을 수 없고(사람 많은 표의 집계가 넘는다),
 * 묶으면 한 번 왕복에 수백 줄을 넣을 수 있다.
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { getPlatformProxy } from "wrangler";

const WORKER_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

/**
 * 옮기는 순서대로. 이벤트가 마지막이라 하루 쓰기 한도가 모자라면 이벤트가 밀린다.
 *   pk     : D1에서 줄을 가리키는 열(읽는 순서이기도 하다)
 *   writes : 줄 하나를 넣을 때 D1이 세는 쓰기 줄 수(줄 + 인덱스마다 1)
 *   page   : 한 번에 읽는 줄 수. 칸별 집계는 한 줄이 커서 조금씩 읽는다.
 */
export const D1_TABLES = {
  tables: { pk: "table_id", writes: 3, page: 500 },
  users: { pk: "id", writes: 2, page: 500 },
  schedules: { pk: "table_id", writes: 2, page: 50 },
  chats: { pk: "id", writes: 2, page: 1000 },
  deleted_users: { pk: "id", writes: 2, page: 500 },
  table_activations: { pk: "table_id", writes: 2, page: 1000 },
  visiters: { pk: "date", writes: 2, page: 1000 },
  experiments: { pk: "key", writes: 2, page: 1000 },
  inquiries: { pk: "id", writes: 3, page: 500 },
  blog_views: { pk: "id", writes: 3, page: 1000 },
  events: { pk: "id", writes: 4, page: 2000 },
};
const MAX_ROWS = 400;
const MAX_BYTES = 700_000; // D1의 값 하나 한도는 2MB

/** @param {{ local?: string, name?: string }} target local: 로컬 D1 폴더(wrangler dev의 --persist-to), name: Cloudflare에 있는 D1 이름 */
export const openD1 = async ({ local, name }) => {
  if (local) {
    const proxy = await getPlatformProxy({ configPath: path.join(WORKER_DIR, "wrangler.jsonc"), persist: { path: path.join(local, "v3") } });
    return { db: proxy.env.DB, close: () => proxy.dispose() };
  }
  const out = execFileSync(path.join(WORKER_DIR, "node_modules/.bin/wrangler"), ["d1", "list", "--json"], { cwd: WORKER_DIR, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  const found = JSON.parse(out.slice(out.indexOf("["), out.lastIndexOf("]") + 1)).find((db) => db.name === name);
  if (!found) throw new Error(`Cloudflare에 "${name}"이라는 D1이 없다.`);
  const config = path.join(WORKER_DIR, "compare/.out/migrate.json"); // git에 올리지 않는 폴더
  fs.mkdirSync(path.dirname(config), { recursive: true });
  fs.writeFileSync(config, JSON.stringify({
    name: "timetable-migrate", compatibility_date: "2026-10-01",
    d1_databases: [{ binding: "DB", database_name: name, database_id: found.uuid, remote: true }],
  }));
  const proxy = await getPlatformProxy({ configPath: config, persist: false, remoteBindings: true });
  return { db: proxy.env.DB, close: () => proxy.dispose() };
};

/** 표 하나를 넣은 순서대로 모두 읽는다. */
const readTable = async (db, table) => {
  const { pk, page } = D1_TABLES[table];
  const rows = [];
  for (let last = pk === "id" ? 0 : ""; ;) {
    const { results } = await db.prepare(`SELECT * FROM ${table} WHERE ${pk} > ?1 ORDER BY ${pk} LIMIT ${page}`).bind(last).all();
    rows.push(...results);
    if (results.length < page) return rows;
    last = results.at(-1)[pk];
  }
};

export const readD1Rows = async (db) => {
  const rows = {};
  for (const table of Object.keys(D1_TABLES)) rows[table] = await readTable(db, table);
  return rows;
};

/** 줄들을 한 번에 보낼 크기로 나눈다. */
const chunk = (lists) => {
  const out = [];
  let size = Infinity;
  for (const list of lists) {
    const bytes = Buffer.byteLength(JSON.stringify(list));
    if (bytes > 1_900_000) throw new Error("한 줄이 1.9MB를 넘어 D1에 넣을 수 없다.");
    if (size + bytes > MAX_BYTES || out.at(-1).length >= MAX_ROWS) { out.push([]); size = 0; }
    out.at(-1).push(list);
    size += bytes;
  }
  return out;
};

/**
 * 달라진 것을 D1에 적을 문장들로 바꾼다. 지우기 → 고치기 → 넣기 순서다
 * (참여를 취소하고 같은 이름으로 다시 들어온 사람은 옛 줄을 먼저 지워야 새 줄이 들어간다).
 * @param change { insert, update, remove } (sync.mjs의 diffRows)
 * @returns {{ sql: string, json: string, rows: number, cost: number }[]} cost: 쓰기 한도에서 빠지는 줄 수(어림, 많게 잡는다)
 */
export const d1Statements = (table, { insert, update, remove }) => {
  const { pk, writes } = D1_TABLES[table];
  const out = [];
  const push = (sql, lists, cost) => {
    for (const part of chunk(lists)) out.push({ sql, json: JSON.stringify(part), rows: part.length, cost: part.length * cost + 2 }); // 줄 번호 표와 오늘 쓴 줄 수에 한 줄씩
  };
  push(`DELETE FROM ${table} WHERE ${pk} IN (SELECT json_extract(value, '$[0]') FROM json_each(?1))`, remove.map((row) => [row[pk]]), writes);

  // 바뀐 열만 고친다. 인덱스가 걸린 열까지 다시 적으면 쓰기가 몇 배로 든다.
  const groups = Map.groupBy(update, ({ columns }) => columns.join(","));
  for (const items of groups.values()) {
    const { columns } = items[0];
    push(
      `UPDATE ${table} SET ${columns.map((column, i) => `${column} = json_extract(value, '$[${i + 1}]')`).join(", ")} FROM json_each(?1) WHERE ${table}.${pk} = json_extract(value, '$[0]')`,
      items.map(({ row, old }) => [old[pk], ...columns.map((column) => row[column])]), writes,
    );
  }

  if (insert.length) {
    const columns = Object.keys(insert[0]);
    push(
      `INSERT INTO ${table} (${columns.join(", ")}) SELECT ${columns.map((_, i) => `json_extract(value, '$[${i}]')`).join(", ")} FROM json_each(?1) ORDER BY key`,
      insert.map((row) => columns.map((column) => row[column])), writes,
    );
  }
  return out;
};

// ---------- 어느 쪽이 정본인지와 오늘 쓴 줄 수 ----------

const STATE_TABLE = "CREATE TABLE IF NOT EXISTS migration_state (key TEXT PRIMARY KEY, value TEXT NOT NULL) WITHOUT ROWID";
/** D1이 쓴 줄을 세는 하루는 00:00 UTC(한국시간 09:00)에 바뀐다. */
const todayKey = () => `writes:${new Date().toISOString().slice(0, 10)}`;

export const readState = async (db) => {
  const { results } = await db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all();
  const names = new Set(results.map((row) => row.name));
  const missing = Object.keys(D1_TABLES).filter((table) => !names.has(table));
  if (missing.length) throw new Error(`D1에 표가 없다(${missing.join(", ")}). migrations/0001_init.sql을 먼저 적용한다.`);
  const saved = names.has("migration_state") ? (await db.prepare("SELECT key, value FROM migration_state").all()).results : [];
  const state = Object.fromEntries(saved.map(({ key, value }) => [key, value]));
  return { master: state.master || "mongo", usedToday: Number(state[todayKey()] || 0) };
};
const saveState = (db, key, value) =>
  db.prepare("INSERT INTO migration_state (key, value) VALUES (?1, ?2) ON CONFLICT (key) DO UPDATE SET value = ?2").bind(key, String(value));
export const saveMaster = (db, master) => db.batch([db.prepare(STATE_TABLE), saveState(db, "master", master)]);

/**
 * 문장들을 하루 상한까지 차례로 돌린다. 문장과 "오늘 쓴 줄 수"를 한 묶음으로 적어, 도중에 강제로 꺼도 쓴 만큼은 반드시 세어 둔다.
 * @returns {{ written: number, used: number, left: number }} 이번에 쓴 줄 수(D1이 센 값), 오늘 합계(어림, 많게), 못 옮긴 줄 수
 */
export const runStatements = async (db, statements, { usedToday, maxWrites }) => {
  await db.prepare(STATE_TABLE).run();
  let used = usedToday;
  let written = 0;
  let done = 0;
  for (const { sql, json, cost } of statements) {
    if (used + cost > maxWrites) break;
    used += cost;
    const results = await db.batch([db.prepare(sql).bind(json), saveState(db, todayKey(), used)]);
    written += results.reduce((sum, { meta }) => sum + meta.rows_written, 0);
    done += 1;
  }
  return { written, used, left: statements.slice(done).reduce((sum, { rows }) => sum + rows, 0) };
};
