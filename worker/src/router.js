import { notPorted } from "./lib/http.js";
import { createTable, deleteTable, getAllTables, getTableInfo, updateTable } from "./handlers/tables.js";
import { deleteUser, getUsers, join, userInfo } from "./handlers/users.js";
import { addSchedule, generateSchedule, getSchedule } from "./handlers/schedules.js";
import { getChats, postChat } from "./handlers/chats.js";
import { getTrackVisit, trackVisit } from "./handlers/visits.js";
import { getTableAbState, startTableAb, stopTableAb } from "./handlers/experiments.js";
import { getLandingStats } from "./handlers/stats.js";
import { login, verify } from "./handlers/admin.js";
import { getFunnels, trackEvent } from "./handlers/events.js";
import { getStats as getBlogStats, trackView } from "./handlers/blogViews.js";
import { createInquiry, deleteInquiry, getInquiries, updateInquiryStatus } from "./handlers/inquiries.js";
import { getAudience, getChatFeed, getTableDetail, getTrends } from "./handlers/analytics.js";
import { getMetricsOverview } from "./handlers/metrics.js";
import { getLandingAb, stopLandingAb } from "./handlers/landingAb.js";
import { getTableAbReport } from "./handlers/tableAbReport.js";

const ADMIN = { admin: true };
const SHORT = { errorMessage: "서버 오류 발생" };
const WRITE = { longLimits: ["write"] };

/**
 * 기존 routes/*.js 38개와 같은 순서·같은 경로다. notPorted는 아직 옮기지 않은 API(501).
 * [메서드, 경로, 처리 함수, { admin: 관리자 토큰 필요, errorMessage: 500일 때 문구, textBodyLimit: text/plain 본문을 받는 한도,
 *   limits: 1분짜리 요청 제한 이름들, longLimits: D1에 적는 요청 제한 이름들(lib/rateLimit.js) }]
 */
const ROUTES = [
  // 방문 집계
  ["POST", "/visits", trackVisit, SHORT],
  ["GET", "/visits", getTrackVisit, { ...ADMIN, ...SHORT }],
  // 표
  ["POST", "/tables", createTable, { longLimits: ["create", "write"] }],
  ["GET", "/tables/:tableId", getTableInfo],
  ["GET", "/tables", getAllTables, ADMIN],
  ["PATCH", "/tables/:tableId", updateTable, { ...ADMIN, errorMessage: "서버 오류" }],
  ["DELETE", "/tables/:tableId", deleteTable, { ...ADMIN, errorMessage: "서버 오류" }],
  // 참여자
  ["POST", "/users", join, WRITE],
  ["POST", "/users/verify", userInfo],
  ["DELETE", "/users", deleteUser, WRITE],
  ["GET", "/users", getUsers],
  // 일정
  ["POST", "/schedules", addSchedule, WRITE],
  ["POST", "/schedules/generation", generateSchedule, { ...WRITE, errorMessage: "An error occurred while generating the schedule." }],
  ["GET", "/schedules", getSchedule, { errorMessage: "An error occurred while fetching the schedule." }],
  // 대화
  ["POST", "/chats", postChat, WRITE],
  ["GET", "/chats", getChats],
  // 퍼널 이벤트
  ["POST", "/events", trackEvent, { ...SHORT, textBodyLimit: 8 * 1024 }],
  ["GET", "/events/funnels", getFunnels, { ...ADMIN, ...SHORT }],
  // 관리자
  ["POST", "/admin/login", login, { longLimits: ["login"] }],
  ["GET", "/admin/verify", verify, ADMIN],
  ["GET", "/admin/trends", getTrends, { ...ADMIN, ...SHORT }],
  ["GET", "/admin/audience", getAudience, { ...ADMIN, ...SHORT }],
  ["GET", "/admin/chats", getChatFeed, { ...ADMIN, ...SHORT }],
  ["GET", "/admin/tables/:tableId", getTableDetail, { ...ADMIN, ...SHORT }],
  ["GET", "/admin/metrics/overview", getMetricsOverview, { ...ADMIN, ...SHORT }],
  ["GET", "/admin/inquiries", getInquiries, { ...ADMIN, ...SHORT }],
  ["PATCH", "/admin/inquiries/:inquiryId", updateInquiryStatus, { ...ADMIN, ...SHORT }],
  ["DELETE", "/admin/inquiries/:inquiryId", deleteInquiry, { ...ADMIN, ...SHORT }],
  ["GET", "/admin/experiments/landing-ab", getLandingAb, { ...ADMIN, ...SHORT }],
  ["POST", "/admin/experiments/landing-ab/stop", stopLandingAb, { ...ADMIN, ...SHORT }],
  ["GET", "/admin/experiments/table-ab", getTableAbReport, { ...ADMIN, ...SHORT }],
  ["POST", "/admin/experiments/table-ab/start", startTableAb, { ...ADMIN, ...SHORT }],
  ["POST", "/admin/experiments/table-ab/stop", stopTableAb, { ...ADMIN, ...SHORT }],
  // 블로그 조회
  ["POST", "/blog-views", trackView, { ...SHORT, limits: ["blogIp", "blogVisitor"] }],
  ["GET", "/blog-views/stats", getBlogStats, { ...ADMIN, ...SHORT }],
  // 문의
  ["POST", "/inquiries", createInquiry, { ...SHORT, longLimits: ["inquiry"] }],
  // 공개 집계·실험 상태
  ["GET", "/stats/landing", getLandingStats, SHORT],
  ["GET", "/experiments/table-ab", getTableAbState, SHORT],
].map(([method, path, handler, options = {}]) => ({
  method,
  path,
  handler,
  ...options,
  segments: path.split("/").slice(1).map((part) => (part.startsWith(":") ? { param: part.slice(1) } : { literal: part })),
}));

export const ROUTE_COUNT = ROUTES.length;
/** 모든 경로(쓰기 멈춤 테스트가 하나씩 두드려 본다). */
export const ROUTE_LIST = ROUTES.map(({ method, path }) => ({ method, path }));
/** 관리자 토큰이 있어야 하는 경로(비교 도구가 토큰 없이 하나씩 두드려 본다). */
export const ADMIN_ROUTES = ROUTES.filter((route) => route.admin).map(({ method, path }) => ({ method, path }));
export const PORTED_COUNT = ROUTES.filter((route) => route.handler !== notPorted).length;

/** /api 또는 그 아래 경로인가(대소문자 무시). 기존 app.use("/api", …)가 받던 범위다. */
export const isApiArea = (pathname) => /^\/api(\/|$)/i.test(pathname);

/** /api/admin 또는 그 아래 경로인가(대소문자 무시). */
export const isAdminArea = (pathname) => /^\/api\/admin(\/|$)/i.test(pathname);

/**
 * 경로를 찾는다. Express와 같게 대소문자를 가리지 않고 끝의 "/" 하나는 있어도 된다.
 * 돌려주는 값: { route, params } | { badParam: true }(주소의 % 글자가 깨짐) | {}(없는 경로)
 */
export const findRoute = (method, pathname) => {
  const parts = pathname.split("/");
  if (parts.length > 2 && parts.at(-1) === "") parts.pop();
  if (parts[0] !== "" || (parts[1] || "").toLowerCase() !== "api") return {};
  // Express는 라우터를 붙인 자리("/api", "/api/users") 바로 뒤의 "/" 하나를 더 삼킨다. "/api//users"가 통하던 것을 그대로 둔다.
  if (parts[2] === "") parts.splice(2, 1);
  if (parts[3] === "") parts.splice(3, 1);
  const rest = parts.slice(2);
  if (rest.includes("")) return {};

  for (const route of ROUTES) {
    if (route.method !== method || route.segments.length !== rest.length) continue;
    const params = {};
    let matched = true;
    for (let i = 0; i < rest.length; i += 1) {
      const segment = route.segments[i];
      if (segment.param) params[segment.param] = rest[i];
      else if (segment.literal !== rest[i].toLowerCase()) {
        matched = false;
        break;
      }
    }
    if (!matched) continue;
    try {
      for (const key of Object.keys(params)) params[key] = decodeURIComponent(params[key]);
    } catch {
      return { badParam: true };
    }
    return { route, params };
  }
  return {};
};
