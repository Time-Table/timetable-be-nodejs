/** 비교에 쓰는 로컬 Mongo의 내용을 D1에 넣을 SQL로 바꾼다. 읽는 코드는 운영 데이터 복사와 같은 것을 쓴다(migrate/mongo.mjs). */
import { readMongoRows } from "../../migrate/mongo.mjs";

const sql = (value) => {
  if (value === null || value === undefined) return "NULL";
  if (typeof value === "number") return String(value);
  if (typeof value === "boolean") return value ? "1" : "0";
  return `'${String(value).replace(/'/g, "''")}'`;
};
const insert = (table, row) => `INSERT INTO ${table} (${Object.keys(row).join(", ")}) VALUES (${Object.values(row).map(sql).join(", ")});`;

/** Mongo 내용을 D1에 넣을 SQL 문장으로. */
export const buildSql = async () => {
  const { rows, notes } = await readMongoRows();
  const statements = [];
  const counts = {};
  for (const [table, list] of Object.entries(rows)) {
    counts[table] = list.length;
    for (const row of list) statements.push(insert(table, row));
  }
  return { statements, counts, notes };
};
