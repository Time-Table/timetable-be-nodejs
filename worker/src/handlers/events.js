import { hasRoom, quotaDayStart } from "../lib/budget.js";
import { send } from "../lib/http.js";
import { activationReport, participationReport } from "../lib/activationReport.js";
import { newOid } from "../lib/ids.js";
import { EVENTS, EVENT_NAMES, FUNNELS, MATURITY_FUNNEL, isBotUserAgent } from "../lib/legacy.js";
import { queryRaw } from "../lib/query.js";
import { eventsByVisitor } from "../lib/sql.js";
import { kstDay, kstMidnight, startDayOf } from "../lib/time.js";

// 표에서 일어난 이벤트. 그때 보던 화면(uiVersion A/B)을 둘 수 있다. 아래 규칙은 기존 services/eventService.js와 같다.
const TABLE_EVENTS = [EVENTS.CREATE_SUCCESS, EVENTS.INVITE_SHARE, EVENTS.TABLE_VIEW,
  EVENTS.JOIN_SUBMIT, EVENTS.JOIN_SUCCESS, EVENTS.SCHEDULE_SAVE, EVENTS.RANKING_OPEN, EVENTS.UI_SWITCH,
  EVENTS.UI_VIEW, EVENTS.AB_STATE_FAIL, EVENTS.JOIN_FAIL, EVENTS.SAVE_FAIL,
  EVENTS.UI_LOAD_FAIL, EVENTS.UI_VOTE];
// 만든 사람·참여자 구분은 원래 표 이벤트에만 붙인다.
const ROLE_EVENTS = [EVENTS.CREATE_SUCCESS, EVENTS.INVITE_SHARE, EVENTS.TABLE_VIEW,
  EVENTS.JOIN_SUBMIT, EVENTS.JOIN_SUCCESS, EVENTS.SCHEDULE_SAVE, EVENTS.RANKING_OPEN, EVENTS.UI_SWITCH];
const UI_VERSIONS = ["A", "B"];
/**
 * 표 화면 A/B 2회차 기록. 정해진 필드만 받고 자유 글자(source)는 버린다.
 * needsUi: 그때 화면(A/B)이 있어야 저장. needsView: 화면 구간 ID가 있어야 저장. reasons: 받는 이유 값.
 */
const AB_RULES = {
  [EVENTS.UI_VIEW]: { needsUi: true, needsView: true },
  [EVENTS.AB_STATE_FAIL]: { reasons: ["timeout", "error"] },
  [EVENTS.JOIN_FAIL]: { reasons: ["invalid_input", "wrong_password", "rate_limited", "network", "server"] },
  [EVENTS.SAVE_FAIL]: { reasons: ["network", "server", "rejected"] },
  [EVENTS.UI_LOAD_FAIL]: { reasons: ["chunk_retry", "chunk_failed"] },
  [EVENTS.UI_VOTE]: { needsUi: true, reasons: ["vote", "cancel"] },
};
const ID_PATTERN = /^[A-Za-z0-9-]{1,40}$/;
const cleanId = (value) => (typeof value === "string" && ID_PATTERN.test(value) ? value : undefined);
const cleanInt = (value, max) => (Number.isInteger(value) && value >= 0 && value <= max ? value : undefined);
const CREATION_EVENTS = [EVENTS.CREATE_VIEW, EVENTS.CREATE_CTA_CLICK, EVENTS.CREATE_SUBMIT, EVENTS.CREATE_SUCCESS];
const CREATION_PATHS = ["landing", "quick_create"];
const TABLE_TYPES = ["time", "date"];
const DEVICES = ["mobile", "tablet", "desktop"];

/** 받은 값에서 저장할 줄을 만든다. 저장하지 않을 기록이면 null. */
const eventRow = ({ name, visitorId, tableId, source, device, creationPath, uiVersion, viewId, tabId, seq, reason, joinType, tableType }) => {
  // 정의하지 않은 이름은 저장하지 않는다(오타·외부 호출로 표가 더러워지지 않게).
  if (!EVENT_NAMES.includes(name) || typeof visitorId !== "string" || visitorId.length === 0 || visitorId.length > 64) return null;

  const validTableId = typeof tableId === "string" && tableId.length > 0 && tableId.length <= 64 ? tableId : undefined;
  const validUiVersion = TABLE_EVENTS.includes(name) && UI_VERSIONS.includes(uiVersion) ? uiVersion : undefined;
  if (name === EVENTS.UI_SWITCH && (!validTableId || !validUiVersion)) return null;

  const rule = AB_RULES[name];
  const isAb = Boolean(rule) || name === EVENTS.UI_SWITCH;
  const validViewId = isAb ? cleanId(viewId) : undefined;
  const validReason = rule?.reasons?.includes(reason) ? reason : undefined;
  if (rule) {
    if (!validTableId) return null;
    if (rule.needsUi && !validUiVersion) return null;
    if (rule.needsView && !validViewId) return null;
    if (rule.reasons && !validReason) return null;
  }

  return {
    name,
    visitorId,
    tableId: validTableId,
    needsRole: ROLE_EVENTS.includes(name),
    source: !rule && typeof source === "string" ? source.slice(0, 100) : undefined,
    device: DEVICES.includes(device) ? device : undefined,
    creationPath: CREATION_EVENTS.includes(name) && CREATION_PATHS.includes(creationPath) ? creationPath : undefined,
    uiVersion: validUiVersion,
    viewId: validViewId,
    tabId: isAb ? cleanId(tabId) : undefined,
    seq: isAb ? cleanInt(seq, 1e6) : undefined,
    reason: validReason,
    joinType: name === EVENTS.JOIN_SUCCESS && ["new", "returning"].includes(joinType) ? joinType : undefined,
    tableType: (CREATION_EVENTS.includes(name) || TABLE_EVENTS.includes(name)) && TABLE_TYPES.includes(tableType) ? tableType : undefined,
  };
};

// 만든 사람·참여자 구분을 저장하는 문장 안에서 정한다(표를 따로 읽지 않는다). 표가 없거나 만든 사람 기록이 없으면 unknown.
const ROLE_SQL =
  "CASE WHEN ?15 = 0 THEN NULL ELSE COALESCE((SELECT CASE WHEN creator_visitor_id IS NULL OR creator_visitor_id = '' THEN 'unknown' " +
  "WHEN creator_visitor_id = ?3 THEN 'creator' ELSE 'participant' END FROM tables WHERE table_id = ?4), 'unknown') END";

/** 페이지가 사라지는 중에 보내는 기록은 Content-Type이 text/plain이고 본문이 JSON 글자다. 못 읽으면 빈 기록으로 본다. */
const bodyOf = (body) => {
  if (typeof body !== "string") return body || {};
  try {
    const parsed = JSON.parse(body);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
};

/** POST /events (공개). 퍼널 이벤트 하나를 적는다. 관리자 브라우저와 스스로 봇이라 밝힌 요청은 적지 않는다. */
export const trackEvent = async (req) => {
  const input = bodyOf(req.body);
  if (req.isAdmin || isBotUserAgent(req.header("user-agent"))) return send(200, { success: true, skipped: true });

  const row = eventRow(input);
  if (!row) return send(200, { success: true });

  const saved = await req.db
    .prepare(
      "INSERT INTO events (oid, name, visitor_id, table_id, source, device, creation_path, ui_version, table_type, view_id, tab_id, " +
        `seq, reason, join_type, table_role, date, created_at) SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ${ROLE_SQL}, ?16, ?17 ` +
        `WHERE ${hasRoom("events", "?18")} ` + // 오늘 몫이 찼으면 적지 않는다(lib/budget.js)
        "RETURNING table_role",
    )
    .bind(
      newOid(), row.name, row.visitorId, row.tableId ?? null, row.source ?? null, row.device ?? null, row.creationPath ?? null,
      row.uiVersion ?? null, row.tableType ?? null, row.viewId ?? null, row.tabId ?? null, row.seq ?? null, row.reason ?? null,
      row.joinType ?? null, row.needsRole ? 1 : 0, kstDay(), new Date().toISOString(), quotaDayStart(),
    )
    .first();
  return send(200, { success: true, ...(saved?.table_role ? { tableRole: saved.table_role } : {}) });
};

const percent = (value, base) => (base > 0 ? Number(((value / base) * 100).toFixed(1)) : 0);
const withTotals = (funnel, steps, extra = {}) => {
  const entered = steps[0]?.completed || 0;
  const finished = steps.at(-1)?.completed || 0;
  return {
    ...funnel,
    steps: steps.map((step) => ({ ...step, conversionFromStart: percent(step.completed, entered) })),
    entered,
    finished,
    overallConversion: percent(finished, entered),
    ...extra,
  };
};
const stepsOf = (definitions, count) => {
  let previous = 0;
  return definitions.map((step, index) => {
    const { completed, reached } = count(step, index);
    const result = {
      ...step, completed, reached,
      conversionFromPrev: index === 0 ? 100 : percent(completed, previous),
      dropFromPrev: index === 0 ? 0 : Math.max(previous - completed, 0),
    };
    previous = completed;
    return result;
  });
};

// 이벤트 이름마다 자리(비트)를 하나씩 준다. 방문자마다 "한 번이라도 남긴 이벤트"를 숫자 하나로 묶어 DB가 세게 한다.
const BIT = Object.fromEntries(EVENT_NAMES.map((name, index) => [name, 2 ** index]));
const BIT_SQL = `CASE name ${EVENT_NAMES.map((name) => `WHEN '${name}' THEN ${BIT[name]}`).join(" ")} END`;

/**
 * GET /events/funnels?days= (관리자). 이벤트 퍼널 3개 + 현재 등록 인원 현황 + 3인 참여 달성 보고서 둘.
 * 이벤트 퍼널은 기간 안에 앞 단계 이벤트가 모두 있는 브라우저만 센다(순서·같은 표인지는 보지 않는다).
 */
export const getFunnels = async (req) => {
  const days = Number(queryRaw(req.query, "days")) || 0;
  const startDate = startDayOf(days);
  const { db } = req;

  const [maskRes, maturityRes] = await db.batch([
    db.prepare(
      `SELECT mask, COUNT(*) AS visitors FROM (SELECT SUM(DISTINCT ${BIT_SQL}) AS mask ` +
        `FROM ${eventsByVisitor(startDate)} GROUP BY visitor_id) GROUP BY mask`,
    ).bind(startDate),
    // 표마다 지금 등록된 사람 수 → 사람 수별 표 개수. 만든 시각이 없는 옛 표는 기간을 정하면 빠진다(기존과 같다).
    db.prepare(
      "SELECT participants, COUNT(*) AS tables FROM (SELECT (SELECT COUNT(*) FROM users u WHERE u.table_id = t.table_id) AS participants " +
        "FROM tables t WHERE (?1 IS NULL OR t.created_at >= ?1)) GROUP BY participants",
    ).bind(startDate ? kstMidnight(startDate).toISOString() : null),
  ]);

  const masks = maskRes.results.map((row) => ({ mask: row.mask || 0, visitors: row.visitors }));
  const visitorsWith = (bits) => masks.reduce((sum, row) => sum + ((row.mask & bits) === bits ? row.visitors : 0), 0);
  const eventFunnels = FUNNELS.map((funnel) => withTotals(funnel, stepsOf(funnel.steps, (step, index) => ({
    completed: visitorsWith(funnel.steps.slice(0, index + 1).reduce((bits, s) => bits | BIT[s.event], 0)),
    reached: visitorsWith(BIT[step.event]),
  }))));

  const sizes = maturityRes.results;
  const tableCount = sizes.reduce((sum, row) => sum + row.tables, 0);
  const participantTotal = sizes.reduce((sum, row) => sum + row.participants * row.tables, 0);
  const maturity = withTotals(
    MATURITY_FUNNEL,
    stepsOf(MATURITY_FUNNEL.steps, (step) => {
      const completed = sizes.reduce((sum, row) => sum + (row.participants >= step.threshold ? row.tables : 0), 0);
      return { completed, reached: completed };
    }),
    { averageParticipants: tableCount ? Number((participantTotal / tableCount).toFixed(1)) : 0 },
  );

  // 두 보고서는 실패해도 퍼널은 내보낸다(기존 서버와 같다).
  const unavailable = { version: 1, status: "unavailable" };
  const [metricsV2, participationMetrics] = await Promise.all([
    activationReport(db, days).catch((error) => { console.error("3인 참여 달성 보고서(장부) 실패:", error); return unavailable; }),
    participationReport(db, days).catch((error) => { console.error("3인 참여 달성 보고서(현재 등록) 실패:", error); return unavailable; }),
  ]);

  return send(200, {
    success: true,
    data: {
      days: days > 0 ? days : null,
      startDate,
      visitors: masks.reduce((sum, row) => sum + row.visitors, 0),
      funnels: [...eventFunnels, maturity],
      metricsV2,
      participationMetrics,
    },
  });
};
