/**
 * 요청 제한. 기존 middlewares/rateLimiters.js의 여섯 가지를 옮긴 것이다. 숫자는 기존 utils/constants.js의 RATE_LIMIT을 그대로 쓴다(쓰기 전체만 새로 정한 값).
 *
 *   전체            IP당 1분 1500회   Workers 요청 제한 바인딩
 *   블로그 조회      IP당 1분 120회    Workers 요청 제한 바인딩
 *   블로그 조회      방문자당 1분 20회  Workers 요청 제한 바인딩
 *   표 만들기        IP당 1분 8회           D1 표 rate_hits
 *   관리자 로그인    IP당 15분에 실패 5회   D1 표 rate_hits
 *   문의            IP당 10분에 접수 3건   D1 표 rate_hits
 *   쓰기 전체        IP당 하루              D1 표 rate_hits. 기존 서버에는 없던 제한이다(하루 쓰기를 한 곳에서 다 쓰지 못하게, lib/budget.js)
 *
 * 바인딩은 기간이 10초·60초만 되고 DB에 쓰지 않는다. 횟수가 어림값이라 몰아치는 요청을 거칠게 줄이는 데만 쓴다.
 * 정확해야 하는 것은 D1에 적는다.
 *
 * 기존 서버와 다른 점(의도한 차이): 막지 않은 응답에는 RateLimit-* 헤더를 붙이지 않는다(바인딩이 남은 횟수를 알려 주지 않는다).
 * FE는 이 헤더를 읽지 않고 상태 429와 본문 문구만 쓴다.
 */
import { RATE_LIMIT } from "./legacy.js";
import { DAY_MS } from "./time.js";

const WINDOW_SECONDS = 60; // wrangler.jsonc의 ratelimits[].simple.period와 같아야 한다
export const DAILY_WRITES_PER_IP = 1000;
const encoder = new TextEncoder();

/** 기존 express-rate-limit이 주던 429와 같은 답(본문은 문구 글자 그대로, text/html). */
const tooMany = (message, max, windowSeconds, retryAfter = windowSeconds) => ({
  status: 429,
  text: message,
  headers: {
    "content-type": "text/html; charset=utf-8",
    "ratelimit-policy": `${max};w=${windowSeconds}`,
    "ratelimit-limit": String(max),
    "ratelimit-remaining": "0",
    "ratelimit-reset": String(retryAfter),
    "retry-after": String(retryAfter),
  },
});

/** IPv6는 앞 56비트로 묶는다(기존 ipKeyGenerator와 같다). 한 사람이 받은 주소 대역 안에서 주소를 바꿔 가며 피하지 못하게 한다. */
export const ipKey = (ip) => {
  if (!ip.includes(":")) return ip;
  const [head, tail = ""] = ip.split("::");
  const left = head ? head.split(":") : [];
  const right = tail ? tail.split(":") : [];
  const groups = ip.includes("::") ? [...left, ...Array(Math.max(8 - left.length - right.length, 0)).fill("0"), ...right] : left;
  return `${groups.map((group) => group.padStart(4, "0")).join("").slice(0, 14)}/56`;
};

const BLOG_MESSAGE = "조회 기록 요청이 너무 많습니다.";
export const LIMITS = {
  general: { binding: "LIMIT_GENERAL", max: RATE_LIMIT.GENERAL_MAX, message: "요청이 너무 많습니다. 잠시 후 다시 시도해주세요." },
  blogIp: { binding: "LIMIT_BLOG_IP", max: RATE_LIMIT.BLOG_VIEW_IP_MAX, message: BLOG_MESSAGE },
  // 방문자 ID가 없으면(검증 전 단계) IP로 센다.
  blogVisitor: {
    binding: "LIMIT_BLOG_VISITOR", max: RATE_LIMIT.BLOG_VIEW_VISITOR_MAX, message: BLOG_MESSAGE,
    keyOf: (req) => (typeof req.body?.visitorId === "string" && req.body.visitorId ? `visitor:${req.body.visitorId.slice(0, 64)}` : `ip:${ipKey(req.ip)}`),
  },
};

export const LONG_LIMITS = {
  // 답과 상관없이 모두 센다(기존과 같이 형식이 틀린 요청도 센다). counts가 없으면 처리하기 전에 센다.
  create: { scope: "create", max: RATE_LIMIT.CREATE_MAX, windowMs: WINDOW_SECONDS * 1000, message: "연속적인 생성 요청은 제한됩니다. 잠시 후 다시 시도하세요." },
  // 학교처럼 한 IP를 여럿이 쓰는 곳도 걸리지 않을 만큼 넉넉하다.
  write: { scope: "write", max: DAILY_WRITES_PER_IP, windowMs: DAY_MS, message: "오늘 이 네트워크에서 보낸 요청이 너무 많습니다. 내일 다시 시도해 주세요." },
  // 무차별 대입을 막는다. 실패한 요청만 세므로 정상 로그인은 걸리지 않는다.
  login: {
    scope: "login", max: RATE_LIMIT.ADMIN_LOGIN_MAX, windowMs: RATE_LIMIT.ADMIN_LOGIN_WINDOW_MS,
    counts: (status) => status >= 400, message: "로그인 시도가 너무 많습니다. 잠시 후 다시 시도해주세요.",
  },
  // 형식이 틀려 거절된 요청은 세지 않는다(이메일을 잘못 적어 다시 보내는 사람이 걸리지 않게).
  inquiry: {
    scope: "inquiry", max: RATE_LIMIT.INQUIRY_MAX, windowMs: RATE_LIMIT.INQUIRY_WINDOW_MS,
    counts: (status) => status < 400, message: "문의는 10분에 3건까지 보낼 수 있습니다. 잠시 후 다시 시도해 주세요.",
  },
};

let warned = false;
/** 1분짜리 제한. 넘었으면 429 응답, 아니면 null. */
export const checkLimit = async (req, limit) => {
  const binding = req.env[limit.binding];
  if (!binding) {
    // 설정에서 바인딩이 빠진 것이다. 요청을 막지는 않되 로그에 남긴다.
    if (!warned) console.warn(`요청 제한 바인딩 ${limit.binding}이 없어 제한 없이 처리한다.`);
    warned = true;
    return null;
  }
  const { success } = await binding.limit({ key: limit.keyOf ? limit.keyOf(req) : ipKey(req.ip) });
  return success ? null : tooMany(limit.message, limit.max, WINDOW_SECONDS);
};

/** DB에는 IP를 그대로 두지 않고 해시로 적는다. */
const hitKey = async (scope, ip) => {
  const bytes = new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(`${scope}:${ipKey(ip)}`)));
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
};

const COUNT_SQL =
  "INSERT INTO rate_hits (key, hits, reset_at) VALUES (?1, 1, ?2) ON CONFLICT(key) DO UPDATE SET " +
  "hits = CASE WHEN reset_at <= ?3 THEN 1 ELSE hits + 1 END, reset_at = CASE WHEN reset_at <= ?3 THEN ?2 ELSE reset_at END";
const ROW_SQL = "SELECT hits, reset_at FROM rate_hits WHERE key = ?1 AND reset_at > ?2";

/**
 * D1에 적는 제한. 창은 첫 횟수부터 windowMs 동안이고 그 안에 max번 찼으면 막는다(기존 express-rate-limit과 같다).
 * 모두 세는 제한은 여기서 바로 센다. 꽉 찼으면 쓰지 않으므로 동시에 몰려도 max번만 통과하고, 막힌 요청은 DB에 쓰지 않는다.
 * @returns {{ blocked: object|null, count: (status: number) => Promise<void> }} count는 응답 상태를 보고 셀 요청이면 한 줄 쓴다.
 */
export const checkLongLimit = async (req, limit) => {
  const now = new Date();
  const key = await hitKey(limit.scope, req.ip);
  const end = new Date(+now + limit.windowMs).toISOString();
  const none = async () => {};
  const blockedUntil = (resetAt) => ({
    blocked: tooMany(limit.message, limit.max, limit.windowMs / 1000, Math.max(1, Math.ceil((Date.parse(resetAt) - now) / 1000))),
    count: none,
  });

  if (!limit.counts) {
    const [counted, found] = await req.db.batch([
      req.db.prepare(`${COUNT_SQL} WHERE hits < ?4 OR reset_at <= ?3`).bind(key, end, now.toISOString(), limit.max),
      req.db.prepare(ROW_SQL).bind(key, now.toISOString()),
    ]);
    return counted.meta.changes ? { blocked: null, count: none } : blockedUntil(found.results[0].reset_at);
  }

  const row = await req.db.prepare(ROW_SQL).bind(key, now.toISOString()).first();
  if (row && row.hits >= limit.max) return blockedUntil(row.reset_at);
  const count = async (status) => {
    if (!limit.counts(status)) return;
    await req.db.prepare(COUNT_SQL).bind(key, end, now.toISOString()).run();
  };
  return { blocked: null, count };
};
