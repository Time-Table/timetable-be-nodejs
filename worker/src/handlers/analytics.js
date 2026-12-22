import { fail, send } from "../lib/http.js";
import { queryRaw } from "../lib/query.js";
import { eventsByVisitor, firstOf, firstValue } from "../lib/sql.js";
import { addDays, dateRange, kstDay, kstMidnight, startDayOf } from "../lib/time.js";
import { tableJson } from "./tables.js";

const UNKNOWN = "(알 수 없음)";
const percent = (value, base) => (base > 0 ? Number(((value / base) * 100).toFixed(1)) : 0);
const data = (value) => send(200, { success: true, data: value });

const TREND_KEYS = ["visitors", "visitDays", "visits", "tables", "signUps", "logins"];
const periodChange = (now, before) => ({
  total: now,
  previousTotal: before,
  // 직전 기간이 0이면 증가율은 정의되지 않는다. null로 두고 화면이 "—"로 보여 준다.
  changePercent: before > 0 ? Number((((now - before) / before) * 100).toFixed(1)) : null,
  changeAbsolute: now - before,
});

/**
 * GET /admin/trends?days= (관리자, 기본 30일). 날짜별 추이와 직전 같은 길이 기간 대비 증감.
 * 방문 브라우저 수는 퍼널 이벤트의 (날짜, 브라우저) 쌍으로 센다. 기록이 없는 날은 0으로 채운다.
 */
export const getTrends = async (req) => {
  const days = Number(queryRaw(req.query, "days")) || 30;
  const span = days > 0 ? days : 30;
  const today = kstDay();
  const currentStart = addDays(today, -(span - 1));
  const previousStart = addDays(today, -(span * 2 - 1));
  const previousEnd = addDays(today, -span);
  const { db } = req;

  const uniqueIn = "SELECT COUNT(DISTINCT visitor_id) AS count FROM events WHERE date >= ? AND date <= ?";
  const [counterRes, dailyRes, currentRes, previousRes, firstRes] = await db.batch([
    db.prepare(
      "SELECT date, COALESCE(today_visit_landing_page, 0) + COALESCE(today_visit_create_page, 0) + COALESCE(today_visit_use_page, 0) + " +
        "COALESCE(today_visit_about_page, 0) AS visits, COALESCE(today_table_create_count, 0) AS tables, " +
        "COALESCE(today_sign_up, 0) AS sign_ups, COALESCE(today_login, 0) AS logins FROM visiters WHERE date >= ?",
    ).bind(previousStart),
    db.prepare("SELECT date, COUNT(DISTINCT visitor_id) AS visitors FROM events WHERE date >= ? GROUP BY date").bind(previousStart),
    // 기간 전체의 서로 다른 브라우저 수는 날짜별 합이 아니다(여러 날 온 브라우저를 한 번만 센다).
    db.prepare(uniqueIn).bind(currentStart, today),
    db.prepare(uniqueIn).bind(previousStart, previousEnd),
    db.prepare("SELECT MIN(date) AS date FROM events"),
  ]);

  const counters = new Map(counterRes.results.map((row) => [row.date, row]));
  const visitors = new Map(dailyRes.results.map((row) => [row.date, row.visitors]));
  const toSeries = (dates) => dates.map((date) => {
    const row = counters.get(date);
    return {
      date, visitors: visitors.get(date) || 0, visits: row?.visits || 0, tables: row?.tables || 0,
      signUps: row?.sign_ups || 0, logins: row?.logins || 0,
    };
  });
  const current = toSeries(dateRange(currentStart, today));
  const previous = toSeries(dateRange(previousStart, previousEnd));
  const sum = (series, key) => series.reduce((total, row) => total + row[key], 0);
  const metrics = TREND_KEYS.map((key) => {
    if (key === "visitors") return { key, ...periodChange(currentRes.results[0].count, previousRes.results[0].count) };
    if (key === "visitDays") return { key, ...periodChange(sum(current, "visitors"), sum(previous, "visitors")) };
    return { key, ...periodChange(sum(current, key), sum(previous, key)) };
  });

  return data({ days: span, startDate: currentStart, previousStart, eventsSince: firstRes.results[0]?.date || null, series: current, metrics });
};

/**
 * GET /admin/audience?days= (관리자, 0·없음이면 전체). 기기 구성, 유입 경로, 재방문율, 참여 취소 비율.
 * 기기·유입은 브라우저당 하나로 센다. 값이 여럿이면 가장 먼저 적힌 값을 쓴다(기존 서버는 그중 아무 값이나 골랐다).
 * 건수가 같은 항목은 이름순으로 둔다(기존 서버는 순서가 정해져 있지 않았다).
 */
export const getAudience = async (req) => {
  const days = Number(queryRaw(req.query, "days")) || 0;
  const span = days > 0 ? days : 0;
  const startDate = startDayOf(span);
  const since = startDate ? kstMidnight(startDate).toISOString() : null;
  const { db } = req;

  const [visitorRes, activeRes, deletedRes] = await db.batch([
    // 브라우저마다 온 날 수·첫 기기·첫 출처를 한 번에 구하고, (기기, 출처)로 묶은 몇 줄만 받는다. 기기·출처 기록이 없으면 NULL이다.
    db.prepare(
      `SELECT ${firstValue("device")} AS device, ${firstValue("source")} AS source, COUNT(*) AS count, SUM(days >= 2) AS came_back FROM (` +
        `SELECT COUNT(DISTINCT date) AS days, ${firstOf("device", "device != ''")} AS device, ${firstOf("source", "source != ''")} AS source ` +
        `FROM ${eventsByVisitor(startDate)} GROUP BY visitor_id) GROUP BY 1, 2`,
    ).bind(startDate),
    db.prepare("SELECT COUNT(*) AS count FROM users WHERE (?1 IS NULL OR created_at >= ?1)").bind(since),
    db.prepare("SELECT COUNT(*) AS count FROM deleted_users WHERE (?1 IS NULL OR created_at >= ?1)").bind(since),
  ]);

  const groups = visitorRes.results;
  const totalVisitors = groups.reduce((sum, row) => sum + row.count, 0);
  const returning = groups.reduce((sum, row) => sum + row.came_back, 0);
  const tally = (column) => {
    const counts = new Map();
    for (const row of groups) if (row[column] !== null) counts.set(row[column], (counts.get(row[column]) || 0) + row.count);
    const list = [...counts].map(([label, count]) => ({ label, count }));
    const known = list.reduce((sum, row) => sum + row.count, 0);
    if (totalVisitors > known) list.push({ label: UNKNOWN, count: totalVisitors - known });
    return list
      .map((row) => ({ ...row, percent: percent(row.count, totalVisitors) }))
      .sort((a, b) => b.count - a.count || (a.label < b.label ? -1 : a.label > b.label ? 1 : 0));
  };
  const active = activeRes.results[0].count;
  const deleted = deletedRes.results[0].count;

  return data({
    days: span || null,
    startDate,
    totalVisitors,
    devices: tally("device"),
    sources: tally("source"),
    retention: { returning, once: totalVisitors - returning, returningPercent: percent(returning, totalVisitors) },
    // 참여했다가 스스로 취소한 사람의 비율(지금 남은 사람 + 취소한 사람 가운데)
    churn: { active, deleted, deletedPercent: percent(deleted, active + deleted) },
  });
};

/** GET /admin/chats?limit= (관리자, 기본 100·최대 300). 모든 표의 대화를 표 제목과 함께 최신순으로. */
export const getChatFeed = async (req) => {
  const limit = Math.min(Number(queryRaw(req.query, "limit")) || 100, 300);
  const { db } = req;
  const [countRes, rowRes] = await db.batch([
    db.prepare("SELECT COUNT(*) AS total, COUNT(DISTINCT table_id) AS tables FROM chats"),
    db.prepare(
      "SELECT c.table_id, t.title, c.name, c.message, c.timestamp FROM chats c LEFT JOIN tables t ON t.table_id = c.table_id " +
        "ORDER BY c.timestamp DESC, c.id LIMIT ?",
    ).bind(limit < 0 ? -1 : Math.trunc(limit)),
  ]);
  // 음수 limit은 기존 서버의 slice(0, limit)과 같게 끝에서 그만큼 뺀다.
  const rows = limit < 0 ? rowRes.results.slice(0, Math.trunc(limit)) : rowRes.results;
  return data({
    total: countRes.results[0].total,
    tablesWithChat: countRes.results[0].tables,
    messages: rows.map((row) => ({
      tableId: row.table_id,
      tableTitle: row.title || "(삭제된 테이블)",
      name: row.name,
      message: row.message,
      ...(row.timestamp !== null ? { timestamp: row.timestamp } : {}),
    })),
  });
};

/** GET /admin/tables/:tableId (관리자). 표 하나의 참여자(넣은 칸 수)·취소한 사람·대화 수·가장 많이 겹친 칸 5개. */
export const getTableDetail = async (req) => {
  const { tableId } = req.params;
  const { db } = req;
  const [tableRes, userRes, slotRes, deletedRes, chatRes] = await db.batch([
    db.prepare(
      "SELECT table_id, oid, title, dates, start_hour, end_hour, baned_cells, version, created_at, updated_at FROM tables WHERE table_id = ?",
    ).bind(tableId),
    db.prepare("SELECT name, json_array_length(available_times) AS slot_count, created_at FROM users WHERE table_id = ? ORDER BY id").bind(tableId),
    // 칸마다 몇 명이 되는지. 같은 수면 먼저 나온 칸(참여 순서, 그 사람이 넣은 순서)이 앞이다.
    db.prepare(
      "SELECT j.value AS cell, COUNT(*) AS count FROM users u, json_each(u.available_times) j WHERE u.table_id = ? " +
        "GROUP BY j.value ORDER BY count DESC, MIN(u.id * 10000000 + j.key) LIMIT 5",
    ).bind(tableId),
    db.prepare("SELECT name, created_at FROM deleted_users WHERE table_id = ? ORDER BY id").bind(tableId),
    db.prepare("SELECT COUNT(*) AS count FROM chats WHERE table_id = ?").bind(tableId),
  ]);
  const table = tableRes.results[0];
  if (!table) return fail(404, "찾을 수 없습니다.");

  const withTime = (name, createdAt) => ({ name, ...(createdAt !== null ? { createdAt } : {}) });
  return data({
    table: tableJson(table),
    participants: userRes.results
      .map((row) => ({ name: row.name, slotCount: row.slot_count, ...(row.created_at !== null ? { createdAt: row.created_at } : {}) }))
      .sort((a, b) => b.slotCount - a.slotCount),
    deleted: deletedRes.results.map((row) => withTime(row.name, row.created_at)),
    chatCount: chatRes.results[0].count,
    topSlots: slotRes.results.map((row) => ({ cell: row.cell, count: row.count })),
  });
};
