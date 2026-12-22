/**
 * MongoDB 쪽 읽기. 기존 서버의 Mongoose 모델로 읽어 "기존 API가 내보내던 모양" 그대로 D1 줄로 바꾼다
 * (모델의 기본값·숨김 필드 규칙이 그대로 적용된다). 두 서버 답 비교(compare/)와 운영 데이터 복사(run.mjs)가 함께 쓴다.
 */
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { kstDay } from "../src/lib/time.js";

const BE_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const beRequire = createRequire(path.join(BE_DIR, "package.json"));
export const mongoose = beRequire("mongoose");
export const model = (name) => beRequire(path.join(BE_DIR, "models", name));

/** 모델을 등록하고 연결한다. 연결만으로 인덱스나 컬렉션을 만들지 않게 끈다. */
export const connectMongo = (url) => mongoose.connect(url, { autoIndex: false, autoCreate: false });

/** Mongoose 문서 → API가 내보내는 것과 같은 순수 JSON(ObjectId는 24자 글자, 날짜는 ISO 글자). */
const plain = (value) => JSON.parse(JSON.stringify(value));

const json = (value) => JSON.stringify(value ?? []);

// 시각이 빠진 옛 문서는 모델이 읽을 때마다 "지금"을 채운다. 읽을 때마다 값이 달라지므로 _id에 든 만든 시각을 대신 쓴다.
const timeOf = (doc, field, value) => (doc.$isDefault(field) ? doc._id.getTimestamp().toISOString() : value);
const dayOf = (doc, value) => (doc.$isDefault("date") ? kstDay(doc._id.getTimestamp()) : value);

/**
 * Mongo 내용을 D1 표의 줄 모양으로 읽는다. 읽는 순서는 Mongo에 들어간 순서($natural)다.
 * 정렬 없이 조회하던 API의 순서를 지키기 위해서다.
 * @returns {{ rows: Record<string, object[]>, notes: string[] }}
 *   notes: 그대로 옮기지 못한 것(표마다 둘 이상인 집계·대화 문서 등). 건수만 적고 내용은 적지 않는다.
 */
export const readMongoRows = async () => {
  const natural = { $natural: 1 };
  const rows = {};
  const notes = [];
  const add = (table, row) => {
    (rows[table] ||= []).push(row);
  };

  for (const doc of await model("Table").find().select("+creatorVisitorId +activationSnapshot").sort(natural)) {
    const j = plain(doc.toJSON());
    const snapshot = doc.get("activationSnapshot");
    add("tables", {
      table_id: j.tableId, oid: j._id, title: j.title, dates: json(j.dates),
      start_hour: j.startHour, end_hour: j.endHour, baned_cells: json(j.banedCells),
      creator_visitor_id: doc.get("creatorVisitorId"),
      activation_snapshot: snapshot ? JSON.stringify(plain(snapshot)) : null,
      version: j.__v, created_at: j.createdAt, updated_at: j.updatedAt,
    });
  }

  const lastDates = new Map(rows.tables?.map((table) => [table.table_id, JSON.parse(table.dates).map(String).sort().at(-1) || ""]));
  const today = kstDay();
  const seenUsers = new Map(); // "표 이름" → 옮긴 첫 줄의 시간
  let duplicateUsers = 0;
  let lostTimes = 0; // 버리는 줄 가운데, 첫 줄에 없는 시간이 든 것
  let lostActive = 0; // 그중 마지막 날짜가 아직 안 지난 표
  for (const doc of await model("User").find().sort(natural)) {
    const j = plain(doc.toJSON());
    // Mongo에는 (표, 이름) 고유 제약이 없었다. 같은 이름이 둘이면 기존 API가 먼저 찾는 첫 줄만 옮긴다.
    const key = `${j.tableId}\u0000${j.name}`;
    const kept = seenUsers.get(key);
    if (kept) {
      duplicateUsers += 1;
      if ((j.availableTimes || []).some((time) => !kept.has(time))) {
        lostTimes += 1;
        if (lastDates.get(j.tableId) >= today) lostActive += 1;
      }
      continue;
    }
    seenUsers.set(key, new Set(j.availableTimes));
    add("users", {
      oid: j._id, table_id: j.tableId, name: j.name, password: j.password,
      available_times: json(j.availableTimes), created_at: j.createdAt, updated_at: j.updatedAt,
    });
  }
  if (duplicateUsers) notes.push(`같은 표에 같은 이름인 참여자 ${duplicateUsers}줄은 첫 줄만 옮김(첫 줄에 없는 시간이 든 줄 ${lostTimes}개, 그중 날짜가 안 지난 표 ${lostActive}개)`);

  const seenSchedules = new Set();
  let extraSchedules = 0;
  for (const doc of await model("Schedule").find().sort(natural)) {
    const j = plain(doc.toJSON());
    if (seenSchedules.has(j.tableId)) { extraSchedules += 1; continue; }
    seenSchedules.add(j.tableId);
    add("schedules", { table_id: j.tableId, oid: j._id, time_info: json(j.timeInfo), created_at: j.createdAt, updated_at: j.updatedAt });
  }
  if (extraSchedules) notes.push(`표 하나에 둘 이상인 집계 문서 ${extraSchedules}개는 첫 문서만 옮김`);

  const seenChats = new Set();
  let extraChats = 0;
  for (const doc of await model("Chat").find().sort(natural)) {
    const j = plain(doc.toJSON());
    if (seenChats.has(j.tableId)) { extraChats += 1; continue; }
    seenChats.add(j.tableId);
    for (const chat of j.chats || []) {
      add("chats", { oid: chat._id, table_id: j.tableId, name: chat.name, message: chat.message, timestamp: timeOf(doc.chats.id(chat._id), "timestamp", chat.timestamp) });
    }
  }
  if (extraChats) notes.push(`표 하나에 둘 이상인 대화 문서 ${extraChats}개는 첫 문서만 옮김`);

  for (const doc of await model("DeletedUser").find().sort(natural)) {
    const j = plain(doc.toJSON());
    add("deleted_users", {
      oid: j._id, table_id: j.tableId, name: j.name, user_id: j.userId,
      available_times: json(j.availableTimes), created_at: j.createdAt, updated_at: j.updatedAt,
    });
  }

  for (const doc of await model("TableActivation").find().select("+keySalt").sort(natural)) {
    const j = plain(doc.toJSON());
    add("table_activations", {
      table_id: j._id, version: j.version, created_at: j.createdAt, deadline_at: j.deadlineAt,
      excluded_reason: j.excludedReason, key_salt: j.keySalt, schedule_fingerprint: j.scheduleFingerprint,
      schedule_changed: Boolean(j.scheduleChanged), incomplete: Boolean(j.incomplete), participants: json(j.participants),
    });
  }

  for (const doc of await model("Visiter").find().sort(natural)) {
    const j = plain(doc.toJSON());
    add("visiters", {
      date: j.date, oid: j._id, version: j.__v,
      today_visit_landing_page: j.todayVisitLandingPage, total_visit_landing_page: j.totalVisitLandingPage,
      today_visit_create_page: j.todayVisitCreatePage, total_visit_create_page: j.totalVisitCreatePage,
      today_visit_about_page: j.todayVisitAboutPage, total_visit_about_page: j.totalVisitAboutPage,
      today_visit_use_page: j.todayVisitUsePage, total_visit_use_page: j.totalVisitUsePage,
      today_table_create_count: j.todayTableCreateCount, total_table_create_count: j.totalTableCreateCount,
      today_sign_up: j.todaySignUp, total_sign_up: j.totalSignUp,
      today_login: j.todayLogin, total_login: j.totalLogin,
    });
  }

  for (const doc of await model("Event").find().sort(natural)) {
    const j = plain(doc.toJSON());
    add("events", {
      oid: j._id, name: j.name, visitor_id: j.visitorId, table_id: j.tableId, source: j.source, device: j.device,
      creation_path: j.creationPath, ui_version: j.uiVersion, table_type: j.tableType, view_id: j.viewId, tab_id: j.tabId,
      seq: j.seq, reason: j.reason, join_type: j.joinType, table_role: j.tableRole,
      date: dayOf(doc, j.date), created_at: timeOf(doc, "createdAt", j.createdAt),
    });
  }

  for (const doc of await model("Experiment").find().sort(natural)) {
    const j = plain(doc.toJSON());
    add("experiments", { key: j.key, oid: j._id, started_at: j.startedAt, stopped_at: j.stoppedAt });
  }

  for (const doc of await model("Inquiry").find().sort(natural)) {
    const j = plain(doc.toJSON());
    const ctx = j.context || {};
    add("inquiries", {
      oid: j._id, category: j.category, email: j.email, summary: j.summary, detail: j.detail, hope: j.hope, status: j.status,
      ctx_name: ctx.name, ctx_table_id: ctx.tableId, ctx_from_path: ctx.fromPath, ctx_user_agent: ctx.userAgent,
      ctx_viewport: ctx.viewport, ctx_time_zone: ctx.timeZone, ctx_visitor_id: ctx.visitorId, created_at: timeOf(doc, "createdAt", j.createdAt),
    });
  }

  for (const doc of await model("BlogView").find().sort(natural)) {
    const j = plain(doc.toJSON());
    add("blog_views", { oid: j._id, slug: j.slug, visitor_id: j.visitorId, source: j.source, device: j.device, date: dayOf(doc, j.date), created_at: timeOf(doc, "createdAt", j.createdAt) });
  }

  return { rows, notes };
};

// ---------- 되돌리기용: D1 줄 → Mongo 문서 ----------

const { ObjectId } = mongoose.Types;
const id = (value) => new ObjectId(value);
const date = (value) => new Date(value);
const list = (value) => JSON.parse(value);
const bool = (value) => Boolean(value);
// 마감 시각을 구하지 못한 표는 deadlineAt이 null로 적혀 있다. 칸을 빼지 않고 null 그대로 옮긴다.
const snapshot = (value) => {
  const doc = JSON.parse(value);
  for (const field of ["createdAt", "deadlineAt"]) if (doc[field]) doc[field] = date(doc[field]);
  return doc;
};
const timeInfo = (value) => JSON.parse(value).map(({ _id, ...slot }) => ({ ...slot, ...(_id && { _id: id(_id) }) }));
const participants = (value) => JSON.parse(value).map((one) => ({ ...one, firstSavedAt: one.firstSavedAt && date(one.firstSavedAt) }));
const stamps = { created_at: ["createdAt", date], updated_at: ["updatedAt", date] };

/** D1 열 → [Mongo 필드, 값 바꾸기]. 바꾸기가 없으면 그대로 넣는다. oid는 _id다. */
const DOCUMENTS = {
  tables: ["Table", {
    table_id: ["tableId"], title: ["title"], dates: ["dates", list], start_hour: ["startHour"], end_hour: ["endHour"], baned_cells: ["banedCells", list],
    creator_visitor_id: ["creatorVisitorId"], activation_snapshot: ["activationSnapshot", snapshot], version: ["__v"], ...stamps,
  }],
  users: ["User", { table_id: ["tableId"], name: ["name"], password: ["password"], available_times: ["availableTimes", list], ...stamps }],
  schedules: ["Schedule", { table_id: ["tableId"], time_info: ["timeInfo", timeInfo], ...stamps }],
  deleted_users: ["DeletedUser", { table_id: ["tableId"], name: ["name"], user_id: ["userId"], available_times: ["availableTimes", list], ...stamps }],
  table_activations: ["TableActivation", {
    version: ["version"], created_at: ["createdAt", date], deadline_at: ["deadlineAt", date], excluded_reason: ["excludedReason"], key_salt: ["keySalt"],
    schedule_fingerprint: ["scheduleFingerprint"], schedule_changed: ["scheduleChanged", bool], incomplete: ["incomplete", bool], participants: ["participants", participants],
  }],
  visiters: ["Visiter", {
    date: ["date"], version: ["__v"],
    today_visit_landing_page: ["todayVisitLandingPage"], total_visit_landing_page: ["totalVisitLandingPage"],
    today_visit_create_page: ["todayVisitCreatePage"], total_visit_create_page: ["totalVisitCreatePage"],
    today_visit_about_page: ["todayVisitAboutPage"], total_visit_about_page: ["totalVisitAboutPage"],
    today_visit_use_page: ["todayVisitUsePage"], total_visit_use_page: ["totalVisitUsePage"],
    today_table_create_count: ["todayTableCreateCount"], total_table_create_count: ["totalTableCreateCount"],
    today_sign_up: ["todaySignUp"], total_sign_up: ["totalSignUp"], today_login: ["todayLogin"], total_login: ["totalLogin"],
  }],
  experiments: ["Experiment", { key: ["key"], started_at: ["startedAt", date], stopped_at: ["stoppedAt", date] }],
  inquiries: ["Inquiry", {
    category: ["category"], email: ["email"], summary: ["summary"], detail: ["detail"], hope: ["hope"], status: ["status"],
    ctx_name: ["context.name"], ctx_table_id: ["context.tableId"], ctx_from_path: ["context.fromPath"], ctx_user_agent: ["context.userAgent"],
    ctx_viewport: ["context.viewport"], ctx_time_zone: ["context.timeZone"], ctx_visitor_id: ["context.visitorId"], created_at: ["createdAt", date],
  }],
  blog_views: ["BlogView", { slug: ["slug"], visitor_id: ["visitorId"], source: ["source"], device: ["device"], date: ["date"], created_at: ["createdAt", date] }],
  events: ["Event", {
    name: ["name"], visitor_id: ["visitorId"], table_id: ["tableId"], source: ["source"], device: ["device"], creation_path: ["creationPath"],
    ui_version: ["uiVersion"], table_type: ["tableType"], view_id: ["viewId"], tab_id: ["tabId"], seq: ["seq"], reason: ["reason"],
    join_type: ["joinType"], table_role: ["tableRole"], date: ["date"], created_at: ["createdAt", date],
  }],
};
const CHUNK = 500;
const idOf = (table, row) => (table === "table_activations" ? row.table_id : id(row.oid));

/** 넣기와 고치기를 같은 명령으로 한다(있으면 고치고 없으면 만든다). 값이 없는 열은 필드 자체를 없앤다. */
const upsert = (table, row, columns) => {
  const fields = DOCUMENTS[table][1];
  const $set = {};
  const $unset = {};
  for (const column of columns) {
    if (!fields[column]) continue; // oid, table_activations의 table_id처럼 _id로 쓰는 열
    const [field, convert = (value) => value] = fields[column];
    if (row[column] === null) $unset[field] = "";
    else $set[field] = convert(row[column]);
  }
  return {
    updateOne: {
      filter: { _id: idOf(table, row) }, upsert: true,
      update: { ...(Object.keys($set).length && { $set }), ...(Object.keys($unset).length && { $unset }), ...(fields.version ? {} : { $setOnInsert: { __v: 0 } }) },
    },
  };
};

/**
 * 달라진 것만 Mongo에 적는다. 모델의 저장 훅(비밀번호 해시)과 시각 자동 기록을 거치지 않게 드라이버로 직접 쓴다.
 * @param change { insert, update, remove } (sync.mjs의 diffRows)
 * @param allRows 그 표의 D1 줄 전부. 대화는 표마다 문서 하나라 달라진 표의 문서를 통째로 다시 만든다.
 */
export const writeMongo = async (table, change, allRows) => {
  if (table === "chats") return writeChats(change, allRows);
  const collection = model(DOCUMENTS[table][0]).collection;
  const ids = change.remove.map((row) => idOf(table, row));
  for (let i = 0; i < ids.length; i += CHUNK) await collection.deleteMany({ _id: { $in: ids.slice(i, i + CHUNK) } });
  const writes = [
    ...change.update.map(({ row, columns }) => upsert(table, row, columns)),
    ...change.insert.map((row) => upsert(table, row, Object.keys(row))),
  ];
  for (let i = 0; i < writes.length; i += CHUNK) await collection.bulkWrite(writes.slice(i, i + CHUNK), { ordered: true });
};

const writeChats = async (change, allRows) => {
  const collection = model("Chat").collection;
  const changed = new Set([...change.insert, ...change.remove, ...change.update.map(({ row }) => row)].map((row) => row.table_id));
  for (const tableId of changed) {
    const chats = allRows.filter((row) => row.table_id === tableId)
      .map((row) => ({ name: row.name, message: row.message, ...(row.timestamp && { timestamp: date(row.timestamp) }), _id: id(row.oid) }));
    if (chats.length) await collection.updateOne({ tableId }, { $set: { chats }, $setOnInsert: { __v: 0 } }, { upsert: true });
    else await collection.deleteMany({ tableId });
  }
};
