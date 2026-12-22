import { hasRoom, quotaDayStart } from "../lib/budget.js";
import { fail, send } from "../lib/http.js";
import { newOid } from "../lib/ids.js";
import { EVENTS, validators } from "../lib/legacy.js";
import { queryRaw } from "../lib/query.js";
import { firstOf, firstTime, firstValue, sinceDate } from "../lib/sql.js";
import { dateRange, kstDay, startDayOf } from "../lib/time.js";
import { runValidator } from "../lib/validate.js";

const DEVICES = ["mobile", "tablet", "desktop"];
const MAX_DAYS = 365;
const UNKNOWN_SOURCE = "(알 수 없음)";
const percent = (value, base) => (base > 0 ? Number(((value / base) * 100).toFixed(1)) : 0);

/** POST /blog-views (공개). 블로그 글 조회 한 번을 적는다. 관리자 브라우저의 조회는 적지 않는다. */
export const trackView = async (req) => {
  const { body } = req;
  const blocked = runValidator(validators.validateBlogView, body);
  if (blocked) return blocked;
  if (req.isAdmin) return send(200, { success: true, skipped: true });

  await req.db
    .prepare(
      "INSERT INTO blog_views (oid, slug, visitor_id, source, device, date, created_at) SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7 " +
        `WHERE ${hasRoom("blog_views", "?8")}`, // 오늘 몫이 찼으면 적지 않는다(lib/budget.js)
    )
    .bind(
      newOid(), body.slug, body.visitorId, typeof body.source === "string" ? body.source.slice(0, 100) : null,
      DEVICES.includes(body.device) ? body.device : null, kstDay(), new Date().toISOString(), quotaDayStart(),
    )
    .run();
  return send(200, { success: true });
};

/**
 * GET /blog-views/stats?days= (관리자). 글별 조회수·방문자, 날짜별 조회수, 첫 진입 출처, 블로그를 본 뒤 서비스에 온 방문자 수.
 * days를 넘기지 않거나 0이면 전체 기간. 집계는 전부 DB가 하고 결과(글 수·날짜 수·출처 수만큼)만 받는다.
 */
export const getStats = async (req) => {
  const raw = queryRaw(req.query, "days");
  const days = raw === undefined || raw === "" ? 0 : typeof raw === "string" && /^\d{1,4}$/.test(raw) ? Number(raw) : NaN;
  if (!Number.isInteger(days) || days > MAX_DAYS) return fail(400, `days는 0 또는 1~${MAX_DAYS} 사이의 정수여야 합니다.`);

  const today = kstDay();
  const startDate = startDayOf(days, today);
  const { db } = req;
  const within = sinceDate(startDate);
  const cameAfter = (name) =>
    `SUM(EXISTS (SELECT 1 FROM events e INDEXED BY events_visitor_date WHERE e.visitor_id = b.visitor_id AND e.date >= ?2 AND e.name = ${name} AND e.created_at > ${firstTime("b.first")}))`;
  const [postRes, dateRes, firstRes, visitorRes] = await db.batch([
    db.prepare(
      "SELECT slug, COUNT(*) AS views, COUNT(DISTINCT visitor_id) AS visitors, MAX(created_at) AS last_viewed_at " +
        `FROM blog_views WHERE ${within} GROUP BY slug`,
    ).bind(startDate),
    db.prepare(`SELECT date, COUNT(*) AS views FROM blog_views WHERE ${within} GROUP BY date`).bind(startDate),
    db.prepare("SELECT MIN(date) AS date FROM blog_views"),
    // 방문자마다 첫 조회를 구해 그 출처로 묶는다(출처는 방문자당 하나. "-"는 기록 없음, 빈 글자 출처와 구분한다).
    // 블로그를 본 "뒤에" 서비스에 온 방문자: 첫 조회보다 늦은 이벤트가 기간 안에 하나라도 있는 사람만 센다.
    db.prepare(
      `SELECT ${firstValue("b.first")} AS source, COUNT(*) AS count, ${cameAfter("?3")} AS landed, ${cameAfter("?4")} AS created ` +
        `FROM (SELECT visitor_id, ${firstOf("CASE WHEN source IS NULL THEN '-' ELSE '+' || source END")} AS first ` +
        `FROM blog_views WHERE ${within} GROUP BY visitor_id) b GROUP BY 1`,
    ).bind(startDate, startDate ?? "", EVENTS.LANDING_VIEW, EVENTS.CREATE_SUCCESS),
  ]);

  const sumOf = (key) => visitorRes.results.reduce((sum, row) => sum + row[key], 0);
  const visitorCount = sumOf("count");
  const posts = postRes.results
    .map((row) => ({ slug: row.slug, views: row.views, visitors: row.visitors, lastViewedAt: row.last_viewed_at || null }))
    .sort((a, b) => b.views - a.views || a.slug.localeCompare(b.slug));
  const sources = visitorRes.results
    .map((row) => ({ label: row.source.slice(1) || UNKNOWN_SOURCE, count: row.count, percent: percent(row.count, visitorCount) }))
    .sort((a, b) => b.count - a.count || a.label.localeCompare(b.label));
  // 기록이 없는 날도 0으로 채운다. 전체 기간이면 첫 기록일부터, 기록이 하나도 없으면 빈 배열.
  const byDate = new Map(dateRes.results.map((row) => [row.date, row.views]));
  const seriesStart = startDate || firstRes.results[0]?.date || null;
  const series = seriesStart ? dateRange(seriesStart, today).map((date) => ({ date, views: byDate.get(date) || 0 })) : [];
  const reachedLanding = sumOf("landed");
  const createdTable = sumOf("created");

  return send(200, {
    success: true,
    data: {
      days: days || null,
      startDate,
      total: { views: posts.reduce((sum, post) => sum + post.views, 0), visitors: visitorCount },
      posts,
      sources,
      series,
      conversion: {
        blogVisitors: visitorCount,
        reachedLanding,
        createdTable,
        reachedLandingPercent: percent(reachedLanding, visitorCount),
        createdTablePercent: percent(createdTable, visitorCount),
      },
    },
  });
};
