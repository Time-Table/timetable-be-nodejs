import { DAILY_MAX } from "../lib/budget.js";
import { send } from "../lib/http.js";
import { isBotUserAgent } from "../lib/legacy.js";
import { COUNTERS, counterStatement } from "../lib/visits.js";

// 방문 집계가 받는 page 값. 그 밖의 값은 세지 않고 오늘 줄만 있게 한다(기존과 같다).
const PAGES = ["landing", "create", "about", "table"];

/** POST /visits (공개). 페이지 방문을 오늘 카운터에 더한다. 관리자 브라우저와 스스로 봇이라 밝힌 요청은 세지 않는다. */
export const trackVisit = async (req) => {
  if (req.isAdmin) return send(200, { success: true, skipped: true, message: "관리자 방문은 집계에서 제외됩니다." });
  if (isBotUserAgent(req.header("user-agent"))) return send(200, { success: true, skipped: true });

  const { page } = req.body;
  await counterStatement(req.db, PAGES.includes(page) ? page : null, { visitMax: DAILY_MAX.visits }).run();
  return send(200, { success: true, message: `${page} 페이지 방문 기록 업데이트 완료` });
};

const CAMEL = { visit_landing_page: "VisitLandingPage", visit_create_page: "VisitCreatePage", visit_about_page: "VisitAboutPage",
  visit_use_page: "VisitUsePage", table_create_count: "TableCreateCount", sign_up: "SignUp", login: "Login" };

/** DB 한 줄 → 기존 응답 모양(todayVisitLandingPage …). 생성 카운터만 이름이 today/total + TableCreateCount다. */
const visiterJson = (row) => {
  const out = { _id: row.oid, date: row.date };
  for (const column of Object.values(COUNTERS)) {
    out[`today${CAMEL[column]}`] = row[`today_${column}`];
    out[`total${CAMEL[column]}`] = row[`total_${column}`];
  }
  if (row.version !== null) out.__v = row.version;
  return out;
};

/** GET /visits (관리자). 날짜별 카운터 전부, 최근 날짜부터. */
export const getTrackVisit = async (req) => {
  const { results } = await req.db.prepare("SELECT * FROM visiters ORDER BY date DESC").all();
  if (results.length === 0) return send(200, { success: true, data: { "정보가 비었어요.": "😭" } });
  return send(200, { success: true, data: results.map(visiterJson) });
};
