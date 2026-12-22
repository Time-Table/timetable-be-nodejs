/**
 * 3인 참여 달성 보고서 둘. 퍼널 화면(GET /events/funnels)이 함께 내보낸다.
 *   activationReport    : 활성화 장부(만든 때의 마감 기준, 가장 이른 저장 3명) — 기존 services/activationReportService.js
 *   participationReport : 지금 남은 등록 기준(지금 저장된 마감까지 등록한 이름 3명) — 기존 services/participationReportService.js
 * 이름·표 ID는 내보내지 않는다(건수만).
 */
import { deadlineFor, registeredWithin, tableShape } from "./deadline.js";
import { TIMEZONE, addDays, kstDay, kstMidnight } from "./time.js";

const periodOf = (days, asOf) => {
  const periodDays = Number.isInteger(days) && days > 0 ? Math.min(days, 3660) : 0;
  const startAt = periodDays ? kstMidnight(addDays(kstDay(asOf), -(periodDays - 1))) : null;
  return { periodDays, startAt };
};

const rate = (achieved, total) => Math.round((achieved / total) * 1000) / 10;

/**
 * 장부 기준. 장부 줄이 없는 살아 있는 표(만들 때 장부를 적지 못한 표)는 "빠진 기록 있음"으로 센다.
 * 집계는 DB가 하고 한 줄만 받는다.
 */
export const activationReport = async (db, days = 0, asOf = new Date()) => {
  const { periodDays, startAt } = periodOf(days, asOf);
  const now = asOf.toISOString();
  const from = startAt ? startAt.toISOString() : null;
  const ended = "excluded_reason IS NULL AND deadline_at IS NOT NULL AND deadline_at <= ?1 AND (?2 IS NULL OR deadline_at >= ?2)";
  const ongoing = "excluded_reason IS NULL AND deadline_at > ?1";
  const counts = (prefix, when) =>
    `COALESCE(SUM(${when}), 0) AS ${prefix}_total, COALESCE(SUM(${when} AND achieved), 0) AS ${prefix}_achieved, ` +
    `COALESCE(SUM(${when} AND incomplete), 0) AS ${prefix}_incomplete, COALESCE(SUM(${when} AND NOT achieved AND NOT incomplete), 0) AS ${prefix}_not_achieved`;

  const [summaryRes, legacyRes] = await db.batch([
    db.prepare(
      "WITH tracked AS (" +
        "SELECT created_at, deadline_at, excluded_reason, incomplete, schedule_changed, " +
        "json_array_length(participants) >= 3 AS achieved, 0 AS fallback FROM table_activations " +
        "UNION ALL " +
        "SELECT json_extract(t.activation_snapshot, '$.createdAt'), json_extract(t.activation_snapshot, '$.deadlineAt'), " +
        "json_extract(t.activation_snapshot, '$.excludedReason'), 1, 0, 0, 1 FROM tables t " +
        "WHERE json_extract(t.activation_snapshot, '$.version') = 1 " +
        "AND NOT EXISTS (SELECT 1 FROM table_activations a WHERE a.table_id = t.table_id)" +
        ") SELECT " +
        `${counts("ended", ended)}, ${counts("ongoing", ongoing)}, ` +
        "COALESCE(SUM(fallback), 0) AS missing_ledgers, MIN(created_at) AS first_collected_at, " +
        "COALESCE(SUM(excluded_reason IS 'admin'), 0) AS excluded_admin, COALESCE(SUM(excluded_reason IS 'invalid_period'), 0) AS invalid, " +
        "COALESCE(SUM(schedule_changed), 0) AS schedule_changed FROM tracked",
    ).bind(now, from),
    db.prepare("SELECT COUNT(*) AS count FROM tables WHERE activation_snapshot IS NULL"),
  ]);
  const row = summaryRes.results[0];
  const bucket = (prefix) => ({
    total: row[`${prefix}_total`], achieved: row[`${prefix}_achieved`],
    incomplete: row[`${prefix}_incomplete`], notAchieved: row[`${prefix}_not_achieved`],
  });
  const endedCounts = bucket("ended");
  const ongoingCounts = bucket("ongoing");
  const partial = endedCounts.incomplete > 0 || ongoingCounts.incomplete > 0 || row.missing_ledgers > 0;

  return {
    version: 1,
    status: partial ? "partial" : "ok",
    collectionMode: "best_effort",
    asOf,
    period: { days: periodDays, startAt, endAt: asOf, timezone: TIMEZONE, basis: "deadline" },
    firstCollectedAt: row.first_collected_at || null,
    ended: { ...endedCounts, ratePercent: !partial && endedCounts.total > 0 ? rate(endedCounts.achieved, endedCounts.total) : null },
    ongoing: ongoingCounts,
    quality: {
      scope: "all_tracked",
      legacyTables: legacyRes.results[0].count,
      excludedAdminTables: row.excluded_admin,
      invalidTables: row.invalid,
      scheduleChangedTables: row.schedule_changed,
      missingLedgers: row.missing_ledgers,
      // 기존 서버는 장부 쓰기가 실패한 때를 프로세스 안에 적어 두었다. Worker는 표 쓰기와 장부 쓰기가 한 묶음이라 따로 실패하지 않는다.
      collectionFailureSince: null,
    },
  };
};

/** 지금 남은 등록 기준. 표마다 지금 저장된 마감을 다시 계산한다. */
export const participationReport = async (db, days = 0, asOf = new Date()) => {
  const { periodDays, startAt } = periodOf(days, asOf);
  const { results } = await db
    .prepare(
      "SELECT table_id, dates, start_hour, end_hour, created_at, " +
        "json_extract(activation_snapshot, '$.excludedReason') AS excluded_reason FROM tables",
    )
    .all();

  const quality = {
    existingTables: results.length, trackedTables: 0, excludedAdminTables: 0,
    invalidTables: 0, missingLedgers: 0, collectionFailureSince: null,
  };
  const eligible = [];
  for (const row of results) {
    if (row.excluded_reason === "admin") { quality.excludedAdminTables += 1; continue; }
    const table = tableShape(row);
    const deadlineAt = deadlineFor(table);
    if (deadlineAt === null || table.createdAt > +asOf) { quality.invalidTables += 1; continue; }
    if (startAt && deadlineAt < +startAt) continue;
    eligible.push({ tableId: table.tableId, createdAt: table.createdAt, deadlineAt });
  }

  const counts = await registeredWithin(
    db,
    eligible.map((table) => ({ tableId: table.tableId, from: table.createdAt, to: Math.min(table.deadlineAt, +asOf) })),
  );
  const ended = { total: 0, achieved: 0, notAchieved: 0, incomplete: 0 };
  const ongoing = { total: 0, achieved: 0, notAchieved: 0, incomplete: 0 };
  for (const table of eligible) {
    const bucket = table.deadlineAt <= +asOf ? ended : ongoing;
    bucket.total += 1;
    if ((counts.get(table.tableId) || 0) >= 3) bucket.achieved += 1;
    else bucket.notAchieved += 1;
  }

  return {
    version: 1, status: "ok", definition: "current_registration_before_deadline", asOf,
    period: { days: periodDays, startAt, endAt: asOf, timezone: TIMEZONE, basis: "deadline" },
    ended: { ...ended, ratePercent: ended.total ? rate(ended.achieved, ended.total) : null },
    ongoing, quality,
  };
};
