import { ok } from "../lib/http.js";
import { addDays, kstDay } from "../lib/time.js";

const WINDOW_DAYS = 30;

/**
 * GET /stats/landing (공개). 어제까지 30일 동안의 참여 등록 건수(날짜별 카운터 today_sign_up의 합).
 * 오늘을 빼므로 값은 한국시간 자정에 한 번만 바뀐다. 브라우저가 한 시간 들고 있는다.
 */
export const getLandingStats = async (req) => {
  const asOf = addDays(kstDay(), -1);
  const startDate = addDays(asOf, -(WINDOW_DAYS - 1));
  const row = await req.db
    .prepare("SELECT COALESCE(SUM(today_sign_up), 0) AS count FROM visiters WHERE date >= ? AND date <= ?")
    .bind(startDate, asOf)
    .first();
  return {
    ...ok({ startDate, asOf, days: WINDOW_DAYS, count: row.count }),
    headers: { "cache-control": "public, max-age=3600" },
  };
};
