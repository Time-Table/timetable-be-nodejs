/**
 * 핵심 유저 지표(GET /admin/metrics/overview?days=, 관리자). 정의·한계의 정본은 하네스 specs/metrics.md, 계산은 기존 services/metricsService.js와 같다.
 * 이름·visitorId·표 ID는 응답에 담지 않는다(건수와 비율만).
 *
 * 기간: days > 0이면 오늘(한국시간)을 포함한 최근 days일, 0이면 전체. 직전 기간은 그 바로 앞 같은 길이다.
 * - 표 단위 결과(3인 달성·입력·공통 시간·소요 시간)는 마감이 기간 안에 끝난 표를 본다.
 * - 초대 도달은 생성 + 7일(판정 시각)이 기간 안에 끝난 표를 본다.
 * - 방문·생성·실패는 그 일이 기간 안에 일어난 것을 센다.
 *
 * 이벤트를 세는 일(방문 브라우저·실패·출처·재방문·초대 도달)은 DB가 하고, 표와 그 참여자를 보는 일만 여기서 한다.
 */
import { send } from "../lib/http.js";
import { validCellsOf } from "../lib/activation.js";
import { deadlineFor, tableShape } from "../lib/deadline.js";
import { tableTypeOf } from "../lib/legacy.js";
import { queryRaw } from "../lib/query.js";
import { eventsByVisitor, firstOf, firstValue } from "../lib/sql.js";
import { DAY_MS, addDays, kstDay, kstIso, kstMidnight } from "../lib/time.js";

const REACH_DAYS = 7;
const MAX_SOURCES = 8;
const UNKNOWN = "(알 수 없음)";
const CHUNK = 2000;

const ratio = (count, total) => (total > 0 ? Math.round((count / total) * 1000) / 10 : null);
const inRange = (time, startAt, endAt) => (startAt === null || time >= startAt) && time <= endAt;
const iso = (ms) => (ms === null ? null : new Date(ms).toISOString());
const median = (values) => {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
};

/** 기간 경계(ms). startAt이 null이면 전체 기간이고 직전 기간도 없다. */
const periodOf = (days, now) => {
  const span = Number.isInteger(days) && days > 0 ? Math.min(days, 3660) : 0;
  if (!span) return { span: 0, startAt: null, endAt: now, previous: null };
  const startAt = +kstMidnight(addDays(kstDay(new Date(now)), -(span - 1)));
  return { span, startAt, endAt: now, previous: { startAt: startAt - span * DAY_MS, endAt: startAt - 1 } };
};

/** 활동: 만든 표(유형별). 관리자가 만든 표는 뺀다. 방문 브라우저 수는 DB가 센 값을 받는다. */
const activityOf = (tables, { startAt, endAt }, visitors) => {
  const created = tables.filter((t) => !t.admin && inRange(t.createdAt, startAt, endAt));
  const date = created.filter((t) => t.type === "date").length;
  return { visitors, tables: { total: created.length, time: created.length - date, date, dateRate: ratio(date, created.length) } };
};

/** 만든 사람: 기간에 표를 만든 브라우저, 그중 2개 이상 만든 브라우저, 기간 전에도 만든 적 있는 브라우저. */
const creatorsOf = (tables, { startAt, endAt }) => {
  const created = tables.filter((t) => !t.admin && inRange(t.createdAt, startAt, endAt));
  const known = created.filter((t) => t.creator);
  const counts = new Map();
  for (const t of known) counts.set(t.creator, (counts.get(t.creator) || 0) + 1);
  const before = new Set(tables.filter((t) => !t.admin && t.creator && startAt && t.createdAt < startAt).map((t) => t.creator));
  const creators = counts.size;
  const repeat = [...counts.values()].filter((n) => n >= 2).length;
  const returning = [...counts.keys()].filter((id) => before.has(id)).length;
  return {
    tables: created.length, knownTables: known.length, creators,
    repeat, repeatRate: ratio(repeat, creators),
    returning: startAt ? returning : null, returningRate: startAt ? ratio(returning, creators) : null,
  };
};

/** 초대 도달: 생성 7일 안에 만든 사람이 아닌 브라우저가 그 표를 열거나 참여·저장한 기록이 있는 표. */
const inviteOf = (tables, reachByTable, { startAt, endAt }, now) => {
  let judged = 0;
  let reached = 0;
  let ongoing = 0;
  let ongoingReached = 0;
  for (const t of tables) {
    if (t.admin || !t.creator) continue;
    const judgeAt = t.createdAt + REACH_DAYS * DAY_MS;
    const firstOther = reachByTable.get(t.tableId);
    const hit = firstOther !== undefined && firstOther <= judgeAt;
    if (judgeAt <= now) {
      if (!inRange(judgeAt, startAt, endAt)) continue;
      judged += 1;
      if (hit) reached += 1;
    } else if (endAt >= now) {
      // 진행 중(판정 전): 지금 기간을 볼 때만 센다.
      ongoing += 1;
      if (hit) ongoingReached += 1;
    }
  }
  return { judged, reached, rate: ratio(reached, judged), ongoing, ongoingReached };
};

/**
 * 표 단위 결과: 마감이 기간 안에 끝난 표(관리자 표·마감을 못 구하는 표 제외).
 * - 3인 달성: 마감까지 참여 등록한 서로 다른 이름이 3개 이상. 생성 → 3인 소요 시간은 세 번째 이름의 등록 시각 - 표 생성 시각.
 * - 입력 완료: 마감까지 등록한 사람 중 그 표에서 유효한 칸을 1개 이상 저장해 둔 사람(저장값은 지금 값).
 * - 공통 시간: 유효한 칸을 넣은 사람이 2명 이상인 표 중, 넣은 사람 모두가 되는 칸이 1개 이상 있는 표.
 */
const outcomesOf = (tables, usersByTable, { startAt, endAt }, now) => {
  const empty = () => ({ ended: 0, achieved: 0 });
  const byType = { time: empty(), date: empty() };
  const hoursTo3 = [];
  let registered = 0;
  let withInput = 0;
  let commonBase = 0;
  let withCommon = 0;
  for (const t of tables) {
    if (t.admin) continue;
    const { deadlineAt } = t;
    if (deadlineAt === null || deadlineAt > now || deadlineAt > endAt || (startAt && deadlineAt < startAt)) continue;
    byType[t.type].ended += 1;
    const firstByName = new Map();
    const lastByName = new Map();
    for (const u of usersByTable.get(t.tableId) || []) {
      if (!u.name || !Number.isFinite(u.createdAt)) continue;
      if (u.createdAt < t.createdAt || u.createdAt > deadlineAt) continue;
      const prev = firstByName.get(u.name);
      if (prev === undefined || u.createdAt < prev) firstByName.set(u.name, u.createdAt);
      lastByName.set(u.name, u);
    }
    if (firstByName.size >= 3) {
      byType[t.type].achieved += 1;
      const third = [...firstByName.values()].sort((a, b) => a - b)[2];
      hoursTo3.push((third - t.createdAt) / (60 * 60 * 1000));
    }
    const inputs = [];
    for (const u of lastByName.values()) {
      registered += 1;
      const cells = validCellsOf(t, JSON.parse(u.availableTimes));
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
 * 실패율(요청 기준). rows: [{ name, reason, count }] (기간 안의 기록을 이름·이유로 묶은 것).
 * 참여: 서버·네트워크 실패(join_fail 중 invalid_input 제외) / 참여 시도. 저장: save_fail / (schedule_save + save_fail).
 */
const failuresOf = (rows) => {
  const count = (name, pick = () => true) => rows.reduce((sum, row) => sum + (row.name === name && pick(row.reason) ? row.count : 0), 0);
  const submits = count("join_submit");
  const joinFails = count("join_fail", (reason) => reason !== "invalid_input");
  const invalidInput = count("join_fail", (reason) => reason === "invalid_input");
  const saves = count("schedule_save");
  const saveFails = count("save_fail");
  return {
    join: { submits, failed: joinFails, rate: ratio(joinFails, submits), invalidInput },
    save: { attempts: saves + saveFails, failed: saveFails, rate: ratio(saveFails, saves + saveFails) },
    load: { retried: count("ui_load_fail", (reason) => reason === "chunk_retry"), failed: count("ui_load_fail", (reason) => reason === "chunk_failed") },
    rate: ratio(joinFails + saveFails, submits + saves + saveFails),
  };
};

/** 출처별 생성 전환. rows: [{ label, visitors, converted }]. 많은 순 8곳까지, 나머지는 한 줄로 묶는다. */
const sourcesOf = (rows) => {
  const sorted = [...rows].sort((a, b) => b.visitors - a.visitors || a.label.localeCompare(b.label));
  const top = sorted.slice(0, MAX_SOURCES);
  const rest = sorted.slice(MAX_SOURCES);
  if (rest.length) {
    // 실제 출처 이름과 겹치지 않게 묶음 표시(rest)를 따로 둔다.
    top.push(rest.reduce((acc, g) => ({ ...acc, visitors: acc.visitors + g.visitors, converted: acc.converted + g.converted }),
      { label: `그 밖 ${rest.length}곳`, rest: true, visitors: 0, converted: 0 }));
  }
  return top.map((g) => ({ ...g, rate: ratio(g.converted, g.visitors) }));
};

const FAIL_NAMES = ["join_submit", "join_fail", "schedule_save", "save_fail", "ui_load_fail"];
const quoted = (names) => names.map((name) => `'${name}'`).join(", ");
// 전체 기간이면 ?1에 빈 글자를 넣는다. 모든 시각은 빈 글자보다 뒤라 조건이 늘 맞고, (이름, 시각) 인덱스도 그대로 탄다.
const FAILURES_SQL =
  `SELECT name, reason, COUNT(*) AS count FROM events INDEXED BY events_name_time WHERE name IN (${quoted(FAIL_NAMES)}) ` +
  "AND created_at >= ?1 AND created_at <= ?2 GROUP BY name, reason";
const VISITORS_SQL = "SELECT COUNT(DISTINCT visitor_id) AS count FROM events INDEXED BY events_date_visitor WHERE visitor_id != '' AND date >= ?1 AND date <= ?2";
// 만든 사람이 아닌 브라우저가 그 표에 처음 남긴 기록의 시각. 표가 생기기 전 기록(시계 어긋남 등)은 도달로 보지 않는다.
const REACH_SQL =
  "SELECT e.table_id, MIN(e.created_at) AS first_at FROM events e INDEXED BY events_name_time JOIN tables t ON t.table_id = e.table_id " +
  `WHERE e.name IN (${quoted(["table_view", "join_submit", "join_success", "schedule_save"])}) AND e.created_at >= ?1 ` +
  "AND t.creator_visitor_id IS NOT NULL AND t.creator_visitor_id != '' AND e.visitor_id != t.creator_visitor_id " +
  "AND e.created_at >= t.created_at GROUP BY e.table_id";
// 기간에 랜딩을 본 브라우저를 첫 랜딩 기록의 출처로 나누고, 같은 기간에 생성 성공이 있는지 붙인다.
const SOURCES_SQL =
  `SELECT ${firstValue("first")} AS label, COUNT(*) AS visitors, SUM(converted) AS converted FROM (` +
  `SELECT ${firstOf(`COALESCE(NULLIF(source, ''), '${UNKNOWN}')`, "name = 'landing_view'")} AS first, MAX(name = 'create_success') AS converted ` +
  "FROM events INDEXED BY events_name_time WHERE name IN ('landing_view', 'create_success') AND created_at >= ?1 AND created_at <= ?2 GROUP BY visitor_id) " +
  "WHERE first IS NOT NULL GROUP BY label";
// 기간 안 브라우저 수(visitors)와, 그 가운데 첫 기록이 기간 안인 브라우저(fresh)가 7일·28일 안의 다른 날에 다시 온 수.
// 브라우저마다 앞선 기록이 있는지·다음 온 날이 언제인지를 인덱스로 한 번씩만 찾는다(MATERIALIZED가 없으면 합계 칸마다 다시 찾는다).
const retentionSql = (startDate) =>
  "WITH visitor AS MATERIALIZED (SELECT first, " +
  "?1 IS NULL OR NOT EXISTS (SELECT 1 FROM events o INDEXED BY events_visitor_date WHERE o.visitor_id = v.visitor_id AND o.date < ?1) AS fresh, " +
  "CASE WHEN last > first THEN " +
  "(SELECT MIN(date) FROM events n INDEXED BY events_visitor_date WHERE n.visitor_id = v.visitor_id AND n.date > v.first) END AS second " +
  `FROM (SELECT visitor_id, MIN(date) AS first, MAX(date) AS last FROM ${eventsByVisitor(startDate)} AND visitor_id != '' ` +
  "GROUP BY visitor_id HAVING first <= ?2) v) " +
  "SELECT COUNT(*) AS visitors, COALESCE(SUM(fresh), 0) AS cohort, " +
  "COALESCE(SUM(fresh AND date(first, '+7 days') <= ?2), 0) AS e7, " +
  "COALESCE(SUM(fresh AND date(first, '+7 days') <= ?2 AND second <= date(first, '+7 days')), 0) AS r7, " +
  "COALESCE(SUM(fresh AND date(first, '+28 days') <= ?2), 0) AS e28, " +
  "COALESCE(SUM(fresh AND date(first, '+28 days') <= ?2 AND second <= date(first, '+28 days')), 0) AS r28 FROM visitor";

export const getMetricsOverview = async (req) => {
  const requested = Number(queryRaw(req.query, "days"));
  const now = Date.now();
  const period = periodOf(Number.isInteger(requested) && requested > 0 ? requested : 0, now);
  const { previous } = period;
  const { db } = req;
  const dayOf = (ms) => (ms === null ? null : kstDay(new Date(ms)));
  const today = dayOf(now);
  const startDate = dayOf(period.startAt);
  const from = (ms) => iso(ms) ?? ""; // 전체 기간이면 빈 글자(FAILURES_SQL의 설명)
  // 직전 기간의 초대 도달 판정(생성 + 7일)에 필요한 기록까지 본다.
  const eventsFrom = previous ? previous.startAt - REACH_DAYS * DAY_MS : null;

  const statements = [
    db.prepare(
      "SELECT table_id, dates, start_hour, end_hour, created_at, creator_visitor_id, " +
        "json_extract(activation_snapshot, '$.excludedReason') AS excluded_reason FROM tables",
    ),
    db.prepare(REACH_SQL).bind(from(eventsFrom)),
    db.prepare("SELECT MIN(date) AS date FROM events"),
    db.prepare(SOURCES_SQL).bind(from(period.startAt), iso(period.endAt)),
    db.prepare(retentionSql(startDate)).bind(startDate, today),
    db.prepare(FAILURES_SQL).bind(from(period.startAt), iso(period.endAt)),
  ];
  if (previous) {
    statements.push(
      db.prepare(VISITORS_SQL).bind(dayOf(previous.startAt), dayOf(previous.endAt)),
      db.prepare(FAILURES_SQL).bind(iso(previous.startAt), iso(previous.endAt)),
    );
  }
  const [tableRes, reachRes, firstRes, sourceRes, retentionRes, failureRes, prevVisitorRes, prevFailureRes] = await db.batch(statements);

  const tables = tableRes.results.map((row) => {
    const shape = tableShape(row);
    return {
      ...shape, admin: row.excluded_reason === "admin", creator: row.creator_visitor_id || null,
      type: tableTypeOf(shape), deadlineAt: deadlineFor(shape), banedCells: [],
    };
  });
  const reachByTable = new Map(reachRes.results.map((row) => [row.table_id, Date.parse(row.first_at)]));

  // 표 단위 결과는 마감이 지금 기간·직전 기간에 든 표만 본다. 그 표들의 금지 칸과 참여자만 더 읽는다(비밀번호는 읽지 않는다).
  const ended = tables.filter((t) => t.deadlineAt !== null && t.deadlineAt <= now && (!previous || t.deadlineAt >= previous.startAt));
  const endedById = new Map(ended.map((t) => [t.tableId, t]));
  const usersByTable = new Map();
  for (let i = 0; i < ended.length; i += CHUNK) {
    const ids = JSON.stringify(ended.slice(i, i + CHUNK).map((t) => t.tableId));
    const [banRes, userRes] = await db.batch([
      db.prepare("SELECT table_id, baned_cells FROM tables WHERE table_id IN (SELECT value FROM json_each(?))").bind(ids),
      db.prepare(
        "SELECT table_id, name, available_times, created_at FROM users WHERE table_id IN (SELECT value FROM json_each(?)) ORDER BY id",
      ).bind(ids),
    ]);
    for (const row of banRes.results) endedById.get(row.table_id).banedCells = JSON.parse(row.baned_cells);
    for (const row of userRes.results) {
      if (!usersByTable.has(row.table_id)) usersByTable.set(row.table_id, []);
      usersByTable.get(row.table_id).push({
        name: row.name, availableTimes: row.available_times, createdAt: row.created_at ? Date.parse(row.created_at) : NaN,
      });
    }
  }

  const coreOf = (range, visitors, failures) => ({
    activity: activityOf(tables, range, visitors),
    creators: creatorsOf(tables, range),
    invite: inviteOf(tables, reachByTable, range, now),
    outcomes: outcomesOf(tables, usersByTable, range, now),
    failures: failuresOf(failures),
  });
  const kept = retentionRes.results[0];

  return send(200, {
    success: true,
    data: {
      days: period.span,
      startDate,
      endDate: today,
      asOf: kstIso(new Date(now)),
      eventsSince: firstRes.results[0]?.date || null,
      current: coreOf(period, kept.visitors, failureRes.results),
      previous: previous ? coreOf(previous, prevVisitorRes.results[0].count, prevFailureRes.results) : null,
      sources: sourcesOf(sourceRes.results),
      // 창이 다 지나지 않은 브라우저(첫 기록이 오늘 - 7일·28일보다 늦음)는 분모에서 뺀다.
      retention: {
        cohort: kept.cohort,
        d7: { eligible: kept.e7, returned: kept.r7, rate: ratio(kept.r7, kept.e7) },
        d28: { eligible: kept.e28, returned: kept.r28, rate: ratio(kept.r28, kept.e28) },
      },
    },
  });
};
