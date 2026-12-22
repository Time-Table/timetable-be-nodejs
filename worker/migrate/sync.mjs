/** 두 DB의 줄을 맞대어 무엇이 다른지 찾는다. 다른 것만 옮기므로 중간에 끊겨도 다시 돌리면 이어진다. */
import { isDeepStrictEqual } from "node:util";
import { DAY_MS } from "../src/lib/time.js";
import { D1_TABLES } from "./d1.mjs";

export const TABLE_NAMES = Object.keys(D1_TABLES);
const JSON_COLUMNS = new Set(["dates", "baned_cells", "available_times", "time_info", "participants", "activation_snapshot"]);
const keyOf = (table, row) => (table === "table_activations" ? row.table_id : row.oid);

// 이벤트는 180일이 지나면 양쪽이 저마다 다른 때에 지운다. 곧 지워질 것은 옮기지도 견주지도 않는다.
const EVENT_KEEP_DAYS = 179;

/** Mongo에서 읽은 줄(undefined, true/false)과 D1에서 읽은 줄(null, 1/0)을 같은 모양으로 맞춘다. */
export const normalize = (rows) => {
  const oldest = new Date(Date.now() - EVENT_KEEP_DAYS * DAY_MS).toISOString();
  return Object.fromEntries(TABLE_NAMES.map((table) => [table, (rows[table] || [])
    .filter((row) => table !== "events" || row.created_at >= oldest)
    .map((row) => Object.fromEntries(Object.entries(row).map(([column, value]) => [column, typeof value === "boolean" ? Number(value) : value ?? null])))]));
};

/** 목록(JSON 글자)은 글자가 아니라 내용으로 견준다. 두 서버가 필드를 적는 순서가 다를 수 있다. */
const sameValue = (column, a, b) => a === b || (JSON_COLUMNS.has(column) && a !== null && b !== null && isDeepStrictEqual(JSON.parse(a), JSON.parse(b)));

/** @returns {{ insert: object[], update: { row: object, old: object, columns: string[] }[], remove: object[] }} from과 같아지려면 to에 할 일 */
export const diffRows = (table, from, to) => {
  const left = new Map(to.map((row) => [keyOf(table, row), row]));
  const insert = [];
  const update = [];
  for (const row of from) {
    const old = left.get(keyOf(table, row));
    if (!old) { insert.push(row); continue; }
    left.delete(keyOf(table, row));
    const columns = Object.keys(row).filter((column) => column !== "id" && !sameValue(column, row[column], old[column]));
    if (columns.length) update.push({ row, old, columns });
  }
  return { insert, update, remove: [...left.values()] };
};

/**
 * 되돌릴 때: 새 서버는 옮겨 온 사람이 로그인하면 비밀번호를 새 방식(s1$)으로 바꿔 둔다.
 * Mongo에는 같은 비밀번호의 옛 방식 값이 그대로 있으므로 그 값을 지킨다(새 방식 값은 새로 참여한 사람만 옮긴다).
 */
export const keepOldPasswords = (d1Users, mongoUsers) => {
  const old = new Map(mongoUsers.map((row) => [row.oid, row.password]));
  return d1Users.map((row) => (row.password.startsWith("s1$") && old.get(row.oid)?.startsWith("$2") ? { ...row, password: old.get(row.oid) } : row));
};

/** 같은 표 안에서 줄 순서가 다른 표의 수(참여자 순서와 대화 순서는 화면에 그대로 나온다). 양쪽 내용이 같을 때만 뜻이 있다. */
export const countOrderDiffs = (table, a, b) => {
  const sequence = (rows) => {
    const out = new Map();
    for (const row of rows) out.set(row.table_id, `${out.get(row.table_id) || ""},${row.oid}`);
    return out;
  };
  const [left, right] = [sequence(a), sequence(b)];
  return [...left].filter(([tableId, order]) => right.get(tableId) !== order).length;
};
