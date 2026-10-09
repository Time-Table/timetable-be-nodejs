const moment = require("moment-timezone");
const Event = require("../models/Event");
const Table = require("../models/Table");
const User = require("../models/User");
const { TIMEZONE } = require("../utils/constants");
const { validCellsOf } = require("../utils/activationDefinition");
const { tableTypeOf } = require("../utils/tableType");
const { deadlineFor } = require("./participationReportService");

/**
 * 핵심 유저 지표(2026-10-09 사람 지시 "중요한 유저 지표 모아서 백오피스 … 업데이트"). 정의·한계의 정본은 하네스 specs/metrics.md다.
 * 관리자 전용 GET /api/admin/metrics/overview?days= 가 돌려준다. 이름·visitorId·표 ID는 응답에 담지 않는다(건수와 비율만).
 *
 * 기간: days > 0이면 오늘(한국시간)을 포함한 최근 days일, 0이면 전체. 직전 기간은 그 바로 앞 같은 길이다.
 * - 표 단위 결과(3인 달성·입력·공통 시간·소요 시간)는 마감이 기간 안에 끝난 표를 본다(3인 참여 달성률 탭과 같은 기준).
 * - 초대 도달은 생성 + 7일(판정 시각)이 기간 안에 끝난 표를 본다.
 * - 방문·생성·실패는 그 일이 기간 안에 일어난 것을 센다.
 */

const DAY_MS = 24 * 60 * 60 * 1000;
const REACH_DAYS = 7;
const RETENTION_WINDOWS = [7, 28];
const MAX_SOURCES = 8;
const EVENT_NAMES = ["landing_view", "create_success", "table_view", "join_submit", "join_success",
  "schedule_save", "join_fail", "save_fail", "ui_load_fail"];
const REACH_EVENTS = ["table_view", "join_submit", "join_success", "schedule_save"];

const ratio = (count, total) => (total > 0 ? Math.round((count / total) * 1000) / 10 : null);
const dayString = (m) => m.format("YYYY-MM-DD");
const kstDay = (date) => dayString(moment(date).tz(TIMEZONE));
const inRange = (time, startAt, endAt) => (startAt === null || time >= startAt) && time <= endAt;
const isAdminTable = (table) => table.activationSnapshot?.excludedReason === "admin";

const median = (values) => {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
};

/** 기간 경계. startAt이 null이면 전체 기간이고 직전 기간도 없다. */
const periodOf = (days, now) => {
  const span = Number.isInteger(days) && days > 0 ? Math.min(days, 3660) : 0;
  if (!span) return { span: 0, startAt: null, endAt: now, previous: null };
  const startAt = moment(now).tz(TIMEZONE).startOf("day").subtract(span - 1, "days").toDate();
  const prevStartAt = moment(startAt).tz(TIMEZONE).subtract(span, "days").toDate();
  return { span, startAt, endAt: now, previous: { startAt: prevStartAt, endAt: new Date(+startAt - 1) } };
};

/** 활동: 방문 브라우저, 만든 표(유형별). 관리자가 만든 표는 뺀다. */
const activityOf = ({ tables, visitorDates }, { startAt, endAt }) => {
  const from = startAt ? kstDay(startAt) : null;
  const to = kstDay(endAt);
  let visitors = 0;
  for (const dates of visitorDates.values()) {
    if (dates.some((date) => (from === null || date >= from) && date <= to)) visitors += 1;
  }
  const created = tables.filter((t) => !isAdminTable(t) && inRange(+t.createdAt, startAt && +startAt, +endAt));
  const date = created.filter((t) => tableTypeOf(t) === "date").length;
  return { visitors, tables: { total: created.length, time: created.length - date, date, dateRate: ratio(date, created.length) } };
};

/** 만든 사람: 기간에 표를 만든 브라우저, 그중 2개 이상 만든 브라우저, 기간 전에도 만든 적 있는 브라우저. */
const creatorsOf = ({ tables }, { startAt, endAt }) => {
  const created = tables.filter((t) => !isAdminTable(t) && inRange(+t.createdAt, startAt && +startAt, +endAt));
  const known = created.filter((t) => t.creatorVisitorId);
  const counts = new Map();
  for (const t of known) counts.set(t.creatorVisitorId, (counts.get(t.creatorVisitorId) || 0) + 1);
  const before = new Set(tables
    .filter((t) => !isAdminTable(t) && t.creatorVisitorId && startAt && +t.createdAt < +startAt)
    .map((t) => t.creatorVisitorId));
  const creators = counts.size;
  const repeat = [...counts.values()].filter((n) => n >= 2).length;
  const returning = [...counts.keys()].filter((id) => before.has(id)).length;
  return {
    tables: created.length, knownTables: known.length, creators,
    repeat, repeatRate: ratio(repeat, creators),
    returning: startAt ? returning : null, returningRate: startAt ? ratio(returning, creators) : null,
  };
};

/**
 * 초대 도달: 생성 7일 안에 만든 사람이 아닌 브라우저가 그 표를 열거나 참여·저장한 기록이 있는 표.
 * 만든 브라우저가 기록된 표(2026-09-21 뒤 비관리자 생성)만 판정할 수 있다.
 */
const inviteOf = ({ tables, reachByTable }, { startAt, endAt }, now) => {
  let judged = 0;
  let reached = 0;
  let ongoing = 0;
  let ongoingReached = 0;
  for (const t of tables) {
    if (isAdminTable(t) || !t.creatorVisitorId) continue;
    const created = +t.createdAt;
    const judgeAt = created + REACH_DAYS * DAY_MS;
    const firstOther = reachByTable.get(t.tableId);
    const hit = firstOther !== undefined && firstOther <= judgeAt;
    if (judgeAt <= +now) {
      if (!inRange(judgeAt, startAt && +startAt, +endAt)) continue;
      judged += 1;
      if (hit) reached += 1;
    } else if (+endAt >= +now) {
      // 진행 중(판정 전): 지금 기간을 볼 때만 센다.
      ongoing += 1;
      if (hit) ongoingReached += 1;
    }
  }
  return { judged, reached, rate: ratio(reached, judged), ongoing, ongoingReached };
};

/**
 * 표 단위 결과: 마감이 기간 안에 끝난 표(관리자 표·마감을 못 구하는 표 제외).
 * - 3인 달성: 마감까지 참여 등록한 서로 다른 이름이 3개 이상(3인 참여 달성률과 같은 정의, 지금 남은 등록 기준).
 * - 생성 → 3인 소요 시간: 세 번째 이름의 첫 등록 시각 - 표 생성 시각(시간 단위 중앙값).
 * - 입력 완료: 마감까지 등록한 사람 중 그 표에서 유효한 칸(날짜 투표는 후보 날짜)을 1개 이상 저장해 둔 사람. 저장값은 지금 값이다.
 * - 공통 시간: 유효한 칸을 넣은 사람이 2명 이상인 표 중, 넣은 사람 모두가 되는 칸이 1개 이상 있는 표.
 */
const outcomesOf = ({ tables, usersByTable }, { startAt, endAt }, now) => {
  const empty = () => ({ ended: 0, achieved: 0 });
  const byType = { time: empty(), date: empty() };
  const hoursTo3 = [];
  let registered = 0;
  let withInput = 0;
  let commonBase = 0;
  let withCommon = 0;
  for (const t of tables) {
    if (isAdminTable(t)) continue;
    const deadlineAt = deadlineFor(t);
    if (!deadlineAt || +deadlineAt > +now || +deadlineAt > +endAt || (startAt && +deadlineAt < +startAt)) continue;
    const type = tableTypeOf(t);
    byType[type].ended += 1;

    const firstByName = new Map();
    const lastByName = new Map();
    for (const u of usersByTable.get(t.tableId) || []) {
      if (typeof u.name !== "string" || !u.name || !(u.createdAt instanceof Date)) continue;
      if (+u.createdAt < +t.createdAt || +u.createdAt > +deadlineAt) continue;
      const prev = firstByName.get(u.name);
      if (prev === undefined || +u.createdAt < prev) firstByName.set(u.name, +u.createdAt);
      lastByName.set(u.name, u);
    }
    if (firstByName.size >= 3) {
      byType[type].achieved += 1;
      const third = [...firstByName.values()].sort((a, b) => a - b)[2];
      hoursTo3.push((third - +t.createdAt) / (60 * 60 * 1000));
    }

    const inputs = [];
    for (const u of lastByName.values()) {
      registered += 1;
      const cells = validCellsOf(t, u.availableTimes);
      if (cells.length) {
        withInput += 1;
        inputs.push(new Set(cells));
      }
    }
    if (inputs.length >= 2) {
      commonBase += 1;
      const [first, ...rest] = inputs;
      if ([...first].some((cell) => rest.every((set) => set.has(cell)))) withCommon += 1;
    }
  }
  const ended = byType.time.ended + byType.date.ended;
  const achieved = byType.time.achieved + byType.date.achieved;
  for (const key of ["time", "date"]) byType[key].rate = ratio(byType[key].achieved, byType[key].ended);
  const med = median(hoursTo3);
  return {
    ended, achieved, rate: ratio(achieved, ended), byType,
    timeTo3: { tables: hoursTo3.length, medianHours: med === null ? null : Math.round(med * 10) / 10 },
    input: { registered, withInput, rate: ratio(withInput, registered) },
    common: { tables: commonBase, withCommon, rate: ratio(withCommon, commonBase) },
  };
};

/**
 * 실패율(요청 기준). 참여: 서버·네트워크 실패(join_fail 중 invalid_input 제외) / 참여 시도(join_submit).
 * 저장: save_fail / (schedule_save + save_fail). 조각: 새 화면 조각 다시 받기·못 받음 건수.
 * 실패 기록은 2026-10-09 배포 전에는 표 화면 A/B 실험 안에서만 저장됐다.
 */
const failuresOf = ({ events }, { startAt, endAt }) => {
  const list = events.filter((e) => inRange(+e.createdAt, startAt && +startAt, +endAt));
  const count = (pred) => list.filter(pred).length;
  const submits = count((e) => e.name === "join_submit");
  const joinFails = count((e) => e.name === "join_fail" && e.reason !== "invalid_input");
  const invalidInput = count((e) => e.name === "join_fail" && e.reason === "invalid_input");
  const saves = count((e) => e.name === "schedule_save");
  const saveFails = count((e) => e.name === "save_fail");
  const retried = count((e) => e.name === "ui_load_fail" && e.reason === "chunk_retry");
  const loadFailed = count((e) => e.name === "ui_load_fail" && e.reason === "chunk_failed");
  return {
    join: { submits, failed: joinFails, rate: ratio(joinFails, submits), invalidInput },
    save: { attempts: saves + saveFails, failed: saveFails, rate: ratio(saveFails, saves + saveFails) },
    load: { retried, failed: loadFailed },
    rate: ratio(joinFails + saveFails, submits + saves + saveFails),
  };
};

/** 출처별 생성 전환: 기간에 랜딩을 본 브라우저를 첫 유입 출처로 나눠, 같은 기간 생성 성공(경로 무관)이 있는 비율. */
const sourcesOf = ({ events }, { startAt, endAt }) => {
  // 첫 유입 출처는 시간순 첫 랜딩 기록에서 고른다(조회 순서에 기대지 않는다, Codex 2차 지적).
  const list = events.filter((e) => inRange(+e.createdAt, startAt && +startAt, +endAt)).sort((a, b) => +a.createdAt - +b.createdAt);
  const sourceOf = new Map();
  const created = new Set();
  for (const e of list) {
    if (e.name === "landing_view" && !sourceOf.has(e.visitorId)) sourceOf.set(e.visitorId, e.source || "(알 수 없음)");
    if (e.name === "create_success") created.add(e.visitorId);
  }
  const groups = new Map();
  for (const [visitorId, source] of sourceOf) {
    const g = groups.get(source) || { label: source, visitors: 0, converted: 0 };
    g.visitors += 1;
    if (created.has(visitorId)) g.converted += 1;
    groups.set(source, g);
  }
  const sorted = [...groups.values()].sort((a, b) => b.visitors - a.visitors || a.label.localeCompare(b.label));
  const top = sorted.slice(0, MAX_SOURCES);
  const rest = sorted.slice(MAX_SOURCES);
  if (rest.length) {
    // 실제 출처 이름(utm_source 등)과 겹치지 않게 묶음 표시(rest)를 따로 둔다.
    top.push(rest.reduce((acc, g) => ({ ...acc, visitors: acc.visitors + g.visitors, converted: acc.converted + g.converted }),
      { label: `그 밖 ${rest.length}곳`, rest: true, visitors: 0, converted: 0 }));
  }
  return top.map((g) => ({ ...g, rate: ratio(g.converted, g.visitors) }));
};

/**
 * 재방문: 첫 기록 날짜(보관 180일 안)가 기간 안인 브라우저 중, 그 뒤 7일·28일 안의 다른 날에 다시 기록이 있는 비율.
 * 창이 다 지나지 않은 브라우저(첫 기록이 오늘 - 7일·28일보다 늦음)는 분모에서 뺀다.
 */
const retentionOf = ({ visitorDates }, { startAt, endAt }) => {
  const from = startAt ? kstDay(startAt) : null;
  const today = kstDay(endAt);
  const result = { cohort: 0 };
  for (const n of RETENTION_WINDOWS) result[`d${n}`] = { eligible: 0, returned: 0, rate: null };
  for (const dates of visitorDates.values()) {
    const sorted = [...dates].sort();
    const first = sorted[0];
    if (!first || (from !== null && first < from) || first > today) continue;
    result.cohort += 1;
    for (const n of RETENTION_WINDOWS) {
      const limit = dayString(moment.tz(first, TIMEZONE).add(n, "days"));
      if (limit > today) continue;
      const bucket = result[`d${n}`];
      bucket.eligible += 1;
      if (sorted.some((date) => date > first && date <= limit)) bucket.returned += 1;
    }
  }
  for (const n of RETENTION_WINDOWS) {
    const bucket = result[`d${n}`];
    bucket.rate = ratio(bucket.returned, bucket.eligible);
  }
  return result;
};

/** 한 기간의 핵심 지표 묶음. */
const coreOf = (data, period, now) => ({
  activity: activityOf(data, period),
  creators: creatorsOf(data, period),
  invite: inviteOf(data, period, now),
  outcomes: outcomesOf(data, period, now),
  failures: failuresOf(data, period),
});

/**
 * 순수 조립. tables는 Table 문서(creatorVisitorId·activationSnapshot 포함), users는 User 문서(tableId·name·availableTimes·createdAt),
 * events는 Event 문서, visitorDates는 브라우저별 기록 날짜(YYYY-MM-DD) 목록 Map.
 */
const assembleOverview = ({ days, now, tables, users, events, visitorDates, eventsSince = null }) => {
  const period = periodOf(days, now);
  const usersByTable = new Map();
  for (const u of users) {
    if (!usersByTable.has(u.tableId)) usersByTable.set(u.tableId, []);
    usersByTable.get(u.tableId).push(u);
  }
  const creatorOf = new Map(tables.filter((t) => t.creatorVisitorId).map((t) => [t.tableId, t]));
  const reachByTable = new Map();
  for (const e of events) {
    if (!REACH_EVENTS.includes(e.name) || !e.tableId || !creatorOf.has(e.tableId)) continue;
    const table = creatorOf.get(e.tableId);
    if (e.visitorId === table.creatorVisitorId) continue;
    const at = +e.createdAt;
    // 표가 생기기 전 기록(시계 어긋남 등)은 도달로 보지 않는다(Codex 2차 지적).
    if (at < +table.createdAt) continue;
    const prev = reachByTable.get(e.tableId);
    if (prev === undefined || at < prev) reachByTable.set(e.tableId, at);
  }
  const data = { tables, usersByTable, events, visitorDates, reachByTable };
  return {
    days: period.span,
    startDate: period.startAt ? kstDay(period.startAt) : null,
    endDate: kstDay(now),
    asOf: moment(now).tz(TIMEZONE).format(),
    eventsSince,
    current: coreOf(data, period, now),
    previous: period.previous ? coreOf(data, { ...period.previous }, now) : null,
    sources: sourcesOf(data, period),
    retention: retentionOf(data, period),
  };
};

const getOverview = async (days, now = new Date()) => {
  const period = periodOf(days, now);
  // 직전 기간의 초대 도달 판정(생성 + 7일)에 필요한 기록까지 읽는다.
  const eventsFrom = period.previous ? new Date(+period.previous.startAt - REACH_DAYS * DAY_MS) : null;
  const [tables, events, visitorRows, firstEvent] = await Promise.all([
    Table.find().select("tableId dates startHour endHour banedCells createdAt +creatorVisitorId +activationSnapshot -_id")
      .maxTimeMS(3000).lean(),
    Event.find({ name: { $in: EVENT_NAMES }, ...(eventsFrom ? { createdAt: { $gte: eventsFrom } } : {}) })
      .select("name visitorId tableId source reason createdAt -_id").maxTimeMS(5000).lean(),
    Event.aggregate([{ $group: { _id: "$visitorId", dates: { $addToSet: "$date" } } }]).option({ maxTimeMS: 5000 }),
    Event.findOne().sort({ date: 1 }).select("date -_id").lean(),
  ]);
  // 표 단위 결과는 마감이 지금 기간·직전 기간에 든 표만 본다. 그 표들의 참여자만 읽는다(비밀번호는 읽지 않는다).
  const from = period.previous ? +period.previous.startAt : null;
  const tableIds = tables
    .map((t) => ({ id: t.tableId, deadlineAt: deadlineFor(t) }))
    .filter((t) => t.deadlineAt && +t.deadlineAt <= +now && (from === null || +t.deadlineAt >= from))
    .map((t) => t.id);
  const users = tableIds.length
    ? await User.find({ tableId: { $in: tableIds } }).select("tableId name availableTimes createdAt -_id").maxTimeMS(5000).lean()
    : [];
  const visitorDates = new Map(visitorRows.filter((row) => row._id).map((row) => [row._id, row.dates || []]));
  return assembleOverview({ days: period.span, now, tables, users, events, visitorDates, eventsSince: firstEvent?.date || null });
};

module.exports = { assembleOverview, getOverview, periodOf, REACH_DAYS };
