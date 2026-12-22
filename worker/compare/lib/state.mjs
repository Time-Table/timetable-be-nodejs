/**
 * DB 끝 상태 비교. 요청을 다 보낸 뒤 Mongo와 D1에 남은 내용이 같은지 본다.
 * 응답에 드러나지 않는 것(취소한 사람 기록, 활성화 장부, 표의 숨은 값)까지 확인하기 위해서다.
 *
 * 같을 수 없는 값은 느슨하게 본다: 서버가 만든 ID·시각, 비밀번호 저장값(기존 bcrypt / 새 s1), 표마다 무작위인 소금과 그 소금으로 만든 참여자 키.
 */
import { readMongoRows } from "../../migrate/mongo.mjs";
import { diffValues } from "./diff.mjs";
import { queryD1 } from "./servers.mjs";

const ORDER = {
  tables: "created_at, table_id", users: "id", schedules: "table_id", chats: "id", deleted_users: "id",
  table_activations: "table_id", visiters: "date", events: "id", experiments: "key", inquiries: "id", blog_views: "id",
};
const JSON_COLUMNS = ["dates", "baned_cells", "available_times", "time_info", "participants", "activation_snapshot"];

const parseJson = (row) => {
  const out = { ...row };
  delete out.id; // D1의 줄 번호. Mongo에는 없다.
  for (const column of JSON_COLUMNS) {
    if (typeof out[column] === "string") out[column] = JSON.parse(out[column]);
  }
  // Mongo 쪽은 false/true, D1 쪽은 0/1
  for (const column of ["schedule_changed", "incomplete"]) {
    if (column in out) out[column] = Number(out[column]);
  }
  for (const key of Object.keys(out)) if (out[key] === undefined) out[key] = null;
  return out;
};

/** 표마다 묶는다. 표 안에서는 넣은 순서를 지킨다. */
const shape = (rows, mapTableId) => {
  const fix = (row, column = "table_id") => ({ ...parseJson(row), [column]: row[column] == null ? null : mapTableId(row[column]) });
  const byKey = (list, keyOf) => Object.fromEntries(list.map((row) => [keyOf(row), row]));
  const grouped = (list) => {
    const out = {};
    for (const row of list) (out[row.table_id] ||= []).push(row);
    return out;
  };
  const users = (rows.users || []).map((row) => fix(row));
  return {
    tables: byKey((rows.tables || []).map((row) => fix(row)), (row) => row.table_id),
    users: byKey(users, (row) => `${row.table_id}/${row.name}`),
    userOrder: Object.fromEntries(Object.entries(grouped(users)).map(([id, list]) => [id, list.map((row) => row.name)])),
    schedules: byKey((rows.schedules || []).map((row) => fix(row)), (row) => row.table_id),
    chats: grouped((rows.chats || []).map((row) => fix(row))),
    deleted_users: grouped((rows.deleted_users || []).map((row) => fix(row))),
    table_activations: byKey((rows.table_activations || []).map((row) => fix(row)), (row) => row.table_id),
    visiters: byKey((rows.visiters || []).map(parseJson), (row) => row.date),
    experiments: byKey((rows.experiments || []).map(parseJson), (row) => row.key),
    // 넣은 순서 그대로 줄 단위로 본다(두 서버가 같은 요청을 같은 순서로 받았으므로 순서도 같아야 한다).
    events: (rows.events || []).map((row) => fix(row)),
    inquiries: (rows.inquiries || []).map((row) => fix(row, "ctx_table_id")),
    blog_views: (rows.blog_views || []).map(parseJson),
  };
};

const RULES = {
  "tables.*.oid": "oid", "tables.*.created_at": "time", "tables.*.updated_at": "time",
  "tables.*.activation_snapshot.createdAt": "time", "tables.*.activation_snapshot.keySalt": "hex64",
  "users.*.oid": "oid", "users.*.password": "present", "users.*.created_at": "time", "users.*.updated_at": "time",
  "schedules.*.oid": "oid", "schedules.*.created_at": "time", "schedules.*.updated_at": "time", "schedules.*.time_info.*._id": "oid",
  "chats.*.*.oid": "oid", "chats.*.*.timestamp": "time",
  "deleted_users.*.*.oid": "oid", "deleted_users.*.*.user_id": "oid", "deleted_users.*.*.created_at": "time", "deleted_users.*.*.updated_at": "time",
  "table_activations.*.created_at": "time", "table_activations.*.key_salt": "hex64",
  "table_activations.*.participants.*.key": "hex64", "table_activations.*.participants.*.firstSavedAt": "time",
  "visiters.*.oid": "oid",
  "experiments.*.oid": "oid", "experiments.*.started_at": "time", "experiments.*.stopped_at": "time",
  "events.*.oid": "oid", "events.*.created_at": "time",
  "inquiries.*.oid": "oid", "inquiries.*.created_at": "time",
  "blog_views.*.oid": "oid", "blog_views.*.created_at": "time",
};

/**
 * @param workerToLegacyTableId 비교 중에 새로 만든 표의 ID 짝(새 서버 ID → 기존 서버 ID). 두 서버가 서로 다른 ID를 만들기 때문이다.
 * @param extraRules 이번 비교에서만 느슨하게 볼 자리(관리자가 고친 표의 version 등)
 * @returns {{ differences: string[], summary: string }}
 */
export const compareState = async (workerToLegacyTableId, extraRules = {}) => {
  const mongo = await readMongoRows();
  const names = Object.keys(ORDER);
  const results = queryD1(names.map((name) => `SELECT * FROM ${name} ORDER BY ${ORDER[name]}`));
  const d1 = Object.fromEntries(names.map((name, i) => [name, results[i]]));

  const legacy = shape(mongo.rows, (id) => id);
  const worker = shape(d1, (id) => workerToLegacyTableId.get(id) || id);
  const differences = diffValues(legacy, worker, { ...RULES, ...extraRules });
  const summary = names.map((name) => `${name} ${(mongo.rows[name] || []).length}/${d1[name].length}`).join(" · ");
  return { differences, summary };
};
