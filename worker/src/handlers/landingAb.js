/**
 * 랜딩 A/B 1회차 결과·중단(관리자). 설계: 하네스 specs/landing-ab-manager.md, 계산은 기존 services/experimentService.js와 같다.
 * 이미 쌓인 이벤트를 visitorId 해시로 v1·v2에 나눈다. 순서·같은 세션은 보지 않는다(퍼널과 같은 규칙).
 * 브라우저마다 "첫 랜딩 방문"과 "거친 단계"를 DB가 한 줄로 묶어 주고, 배정(해시)과 합계만 여기서 한다.
 */
import { fail, send } from "../lib/http.js";
import { deadlineFor, registeredWithin, tableShape } from "../lib/deadline.js";
import { newOid } from "../lib/ids.js";
import { LANDING_AB, VERDICT_RULE, landingVariantFor, newcombe, srmPValue, verdictFor, wilson } from "../lib/legacy.js";
import { queryRaw } from "../lib/query.js";
import { firstOf, firstTime, firstValue } from "../lib/sql.js";
import { kstDay, kstIso } from "../lib/time.js";

const DEVICES = ["all", "desktop", "mobile"];
// path: undefined면 경로 무관, null이면 경로 없는 기록만, 글자면 그 경로만.
const STEPS = [
  { key: "landing_view", event: "landing_view", label: "랜딩 방문" },
  { key: "create_view", event: "create_view", path: "landing", label: "생성 폼 표시" },
  { key: "create_cta_click", event: "create_cta_click", path: "landing", label: "만들기 클릭" },
  { key: "create_submit", event: "create_submit", path: "landing", label: "생성 요청" },
  { key: "create_success", event: "create_success", path: "landing", label: "랜딩 폼 생성 성공" },
  { key: "invite_share", event: "invite_share", label: "공유·복사 시도" },
];
const EXTRA_STEPS = [
  { key: "create_success_quick", event: "create_success", path: "quick_create", label: "빠른 생성 성공" },
  { key: "create_success_unknown", event: "create_success", path: null, label: "경로 없는 생성 성공" },
];
const ALL_STEPS = [...STEPS, ...EXTRA_STEPS];
const EVENT_NAMES = [...new Set(ALL_STEPS.map((step) => step.event))];
const CHUNK = 2000;
const percent = (value) => (value === null || value === undefined ? null : Math.round(value * 1000) / 10);

// 단계마다 자리(비트)를 하나씩 준다. 기록 하나는 단계 하나에만 맞는다.
const STEP_BIT = Object.fromEntries(ALL_STEPS.map((step, index) => [step.key, 2 ** index]));
const stepCondition = (step) =>
  `name = '${step.event}'` +
  (step.path === undefined ? "" : step.path === null ? " AND (creation_path IS NULL OR creation_path = '')" : ` AND creation_path = '${step.path}'`);
const STEP_SQL = `CASE ${ALL_STEPS.map((step) => `WHEN ${stepCondition(step)} THEN ${STEP_BIT[step.key]}`).join(" ")} END`;
// 집계 구간: 시작 시각부터 끝(중단했으면 중단 시각, 아니면 지금)까지. 시각으로 거른다(날짜로 거르면 배포 전 같은 날 기록이 섞인다).
const SCOPE =
  "created_at >= ?1 AND created_at < COALESCE((SELECT MIN(stopped_at, ?2) FROM experiments WHERE key = ?3), ?2) " +
  `AND name IN (${EVENT_NAMES.map((name) => `'${name}'`).join(", ")}) AND visitor_id NOT IN (SELECT value FROM json_each(?4))`;

/** 표 모음의 생성 수·마감된 수·마감까지 서로 다른 이름 3명 이상 등록한 수(3인 참여 달성률과 같은 규칙). */
const summarizeTables = (tableIds, tablesById, reached) => {
  const found = tableIds.map((id) => tablesById.get(id)).filter(Boolean);
  const closed = found.filter((table) => table.closed);
  return { created: found.length, closed: closed.length, reachedThree: closed.filter((table) => (reached.get(table.tableId) || 0) >= 3).length };
};

export const landingAbReport = async (db, { device = "all", now = new Date() } = {}) => {
  const deviceFilter = DEVICES.includes(device) ? device : "all";
  const startAt = new Date(LANDING_AB.startAt);
  const scope = [startAt.toISOString(), now.toISOString(), LANDING_AB.key, JSON.stringify(LANDING_AB.testVisitorIds)];

  const [stateRes, firstRes, visitorRes, createdRes] = await db.batch([
    db.prepare("SELECT stopped_at FROM experiments WHERE key = ?").bind(LANDING_AB.key),
    // 배포 시각 점검: 가장 이른 "랜딩 생성 폼 표시" 기록이 시작 시각보다 10분 넘게 앞서면 시작 시각을 늦게 적은 것이다.
    db.prepare("SELECT MIN(created_at) AS at FROM events INDEXED BY events_name_time WHERE name = 'create_view' AND creation_path = 'landing'"),
    // 노출 = 구간 안에 랜딩 방문이 있는 브라우저. 기기는 그 브라우저의 첫 랜딩 방문 기기다.
    db.prepare(
      `SELECT visitor_id, ${firstTime("first")} AS first_at, mask FROM (` +
        `SELECT visitor_id, SUM(DISTINCT ${STEP_SQL}) AS mask, ${firstOf("COALESCE(device, '')", "name = 'landing_view'")} AS first ` +
        `FROM events INDEXED BY events_name_time WHERE ${SCOPE} GROUP BY visitor_id) ` +
        `WHERE first IS NOT NULL AND (?5 = 'all' OR ${firstValue("first")} = ?5)`,
    ).bind(...scope, deviceFilter),
    db.prepare(
      `SELECT DISTINCT visitor_id, table_id, creation_path FROM events INDEXED BY events_name_time WHERE ${SCOPE} AND name = 'create_success' ` +
        "AND table_id IS NOT NULL AND table_id != '' AND creation_path IN ('landing', 'quick_create')",
    ).bind(...scope),
  ]);

  const stoppedAt = stateRes.results[0]?.stopped_at ? new Date(stateRes.results[0].stopped_at) : null;
  const endAt = stoppedAt && stoppedAt < now ? stoppedAt : now;

  const emptySide = () => ({ exposed: 0, counts: {}, landingTables: new Set(), quickTables: new Set() });
  const sides = { v1: emptySide(), v2: emptySide() };
  const variantOf = new Map();
  const daily = new Map();
  for (const row of visitorRes.results) {
    const variant = landingVariantFor(row.visitor_id);
    variantOf.set(row.visitor_id, variant);
    const side = sides[variant];
    side.exposed += 1;
    for (const step of ALL_STEPS) if (row.mask & STEP_BIT[step.key]) side.counts[step.key] = (side.counts[step.key] || 0) + 1;
    const day = kstDay(new Date(row.first_at));
    const dayRow = daily.get(day) || { date: day, v1: 0, v2: 0 };
    dayRow[variant] += 1;
    daily.set(day, dayRow);
  }
  for (const row of createdRes.results) {
    const variant = variantOf.get(row.visitor_id);
    if (!variant) continue;
    sides[variant][row.creation_path === "landing" ? "landingTables" : "quickTables"].add(row.table_id);
  }

  // 두 쪽이 만든 표를 한 번에 읽어 마감과 "마감까지 등록한 사람 수"를 구한다.
  const tableIds = [...new Set(Object.values(sides).flatMap((side) => [...side.landingTables, ...side.quickTables]))];
  const tablesById = new Map();
  for (let i = 0; i < tableIds.length; i += CHUNK) {
    const { results } = await db
      .prepare("SELECT table_id, dates, start_hour, end_hour, created_at FROM tables WHERE table_id IN (SELECT value FROM json_each(?))")
      .bind(JSON.stringify(tableIds.slice(i, i + CHUNK)))
      .all();
    for (const row of results) {
      const table = tableShape(row);
      const deadlineAt = deadlineFor(table);
      tablesById.set(table.tableId, { ...table, deadlineAt, closed: deadlineAt !== null && deadlineAt <= +now });
    }
  }
  const reached = await registeredWithin(
    db,
    [...tablesById.values()].filter((table) => table.closed).map((table) => ({ tableId: table.tableId, from: table.createdAt, to: table.deadlineAt })),
  );

  const variants = {};
  for (const variant of ["v1", "v2"]) {
    const side = sides[variant];
    const stepRow = (step) => {
      const count = side.counts[step.key] || 0;
      return { key: step.key, event: step.event, label: step.label, count, rate: side.exposed ? percent(count / side.exposed) : null };
    };
    const success = side.counts.create_success || 0;
    const ci = wilson(success, side.exposed);
    variants[variant] = {
      exposed: side.exposed,
      steps: STEPS.map(stepRow),
      extraSteps: EXTRA_STEPS.map(stepRow),
      primary: { count: success, rate: side.exposed ? percent(success / side.exposed) : null, ci95: ci ? ci.map(percent) : null },
      tables: {
        landing: summarizeTables([...side.landingTables], tablesById, reached),
        quickCreate: summarizeTables([...side.quickTables], tablesById, reached),
      },
    };
  }
  const diff = newcombe(variants.v1.primary.count, variants.v1.exposed, variants.v2.primary.count, variants.v2.exposed);
  const srm = srmPValue(variants.v1.exposed, variants.v2.exposed, LANDING_AB.v2Percent / 100);
  const verdict = verdictFor({
    srm,
    v1: { exposed: variants.v1.exposed, success: variants.v1.primary.count },
    v2: { exposed: variants.v2.exposed, success: variants.v2.primary.count },
    difference: diff,
  });
  const firstTrackedAt = firstRes.results[0]?.at ? new Date(firstRes.results[0].at) : null;

  return {
    experiment: {
      key: LANDING_AB.key,
      plannedStartDate: LANDING_AB.plannedStartDate,
      startAt: kstIso(startAt),
      stoppedAt: kstIso(stoppedAt),
      v2Percent: LANDING_AB.v2Percent,
      asOf: kstIso(now),
      day: Math.max(1, Math.floor((endAt - startAt) / 86400000) + 1),
      phase: stoppedAt ? "stopped" : "running",
      rule: VERDICT_RULE,
      excludedVisitors: LANDING_AB.testVisitorIds.length,
      firstTrackedAt: kstIso(firstTrackedAt),
      startAtWarning: Boolean(firstTrackedAt && firstTrackedAt < new Date(+startAt - 10 * 60 * 1000)),
    },
    device: deviceFilter,
    assignment: {
      v1: variants.v1.exposed,
      v2: variants.v2.exposed,
      expectedV2Share: LANDING_AB.v2Percent,
      srmPValue: srm === null ? null : Math.round(srm * 10000) / 10000,
    },
    variants,
    difference: diff ? { primaryPoints: percent(diff.diff), ci95: diff.ci.map(percent) } : null,
    verdict,
    daily: [...daily.values()].sort((a, b) => a.date.localeCompare(b.date)),
  };
};

/** GET /admin/experiments/landing-ab?device= (관리자). device: all|desktop|mobile(그 밖의 값은 all). */
export const getLandingAb = async (req) =>
  send(200, { success: true, data: await landingAbReport(req.db, { device: queryRaw(req.query, "device") }) });

/** POST /admin/experiments/landing-ab/stop (관리자). 처음 한 번만 중단 시각을 적는다. 이미 중단했으면 409와 그때 시각. 되돌리기는 없다. */
export const stopLandingAb = async (req) => {
  const { db } = req;
  const now = new Date();
  const written = await db
    .prepare(
      "INSERT INTO experiments (key, oid, stopped_at) VALUES (?1, ?2, ?3) " +
        "ON CONFLICT(key) DO UPDATE SET stopped_at = excluded.stopped_at WHERE experiments.stopped_at IS NULL",
    )
    .bind(LANDING_AB.key, newOid(), now.toISOString())
    .run();
  if (!written.meta.changes) {
    const row = await db.prepare("SELECT stopped_at FROM experiments WHERE key = ?").bind(LANDING_AB.key).first();
    return fail(409, "이미 중단한 실험입니다.", { stoppedAt: kstIso(row?.stopped_at) });
  }
  return send(200, { success: true, data: await landingAbReport(db, { now }) });
};
