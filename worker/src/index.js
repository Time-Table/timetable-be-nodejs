/**
 * 시간표 BE의 Cloudflare Workers 판. 기존 Express 서버(app.js)와 같은 요청에 같은 답을 주는 것이 목표다.
 * 틀(Express)을 쓰지 않는다. 요청마다 드는 CPU 시간을 줄이기 위해서다.
 *
 * 처리 순서는 app.js와 같다: 보안 헤더 → CORS(OPTIONS는 여기서 끝) → 본문 읽기 → 쓰기 멈춤 → /api 라우터(전체 요청 제한 → 관리자 표시 → 경로).
 * 정해진 시각에는 scheduled가 기간 지난 기록을 지운다(src/cleanup.js).
 */
import { SECURITY_HEADERS, cannot, fail, unreadableBody } from "./lib/http.js";
import { corsHeaders, preflight } from "./lib/cors.js";
import { requireAdmin } from "./lib/admin.js";
import { findRoute, isAdminArea, isApiArea } from "./router.js";
import { LIMITS, LONG_LIMITS, checkLimit, checkLongLimit } from "./lib/rateLimit.js";
import { etagOf, isFresh } from "./lib/etag.js";
import { isQuotaError, quotaFull } from "./lib/budget.js";
import { cleanup } from "./cleanup.js";
import { metered } from "./lib/meter.js";
import { WRITE_STOP_HEADERS, isWriteStopped, refuseWrite } from "./lib/writeStop.js";

export { OldPasswordCheck } from "./oldPasswordCheck.js"; // Durable Object는 시작 파일에서 내보내야 한다(wrangler.jsonc)

const BODY_LIMIT_BYTES = 100 * 1024; // express.json()·express.urlencoded() 기본 한도 100kb
const DEFAULT_ERROR_MESSAGE = "서버 오류가 발생했습니다.";
const encoder = new TextEncoder();

const isOverLimit = (text, limit) => {
  if (text.length > limit) return true;
  if (text.length * 3 <= limit) return false; // UTF-8은 글자당 최대 3바이트(UTF-16 단위 기준)
  return encoder.encode(text).length > limit;
};

/**
 * 본문을 읽는다. { value } 또는 { broken: true }. JSON은 express.json()처럼 객체·배열만 받는다.
 * textLimit: 그 경로가 text/plain 본문을 글자 그대로 받는 한도(바이트). 이벤트 기록만 쓴다(기존 eventRoutes의 express.text).
 */
const readBody = async (request, textLimit) => {
  if (request.method === "GET" || request.method === "HEAD") return { value: {} };
  const type = (request.headers.get("content-type") || "").split(";")[0].trim().toLowerCase();

  if (type === "application/json") {
    const text = await request.text();
    if (isOverLimit(text, BODY_LIMIT_BYTES)) return { broken: true };
    if (text.length === 0) return { value: {} };
    const first = /^[\x20\x09\x0a\x0d]*([^\x20\x09\x0a\x0d])/.exec(text)?.[1];
    if (first !== "{" && first !== "[") return { broken: true };
    try {
      const value = JSON.parse(text);
      // 배열 본문은 이름 붙은 값이 없으니 빈 객체와 같다(기존 처리 함수가 구조 분해로 읽던 것과 같은 결과).
      return { value: Array.isArray(value) ? {} : value };
    } catch {
      return { broken: true };
    }
  }
  if (type === "application/x-www-form-urlencoded") {
    const text = await request.text();
    if (isOverLimit(text, BODY_LIMIT_BYTES)) return { broken: true };
    return { value: Object.fromEntries(new URLSearchParams(text)) };
  }
  if (type === "text/plain" && textLimit) {
    const text = await request.text();
    if (isOverLimit(text, textLimit)) return { broken: true };
    return { value: text.length ? text : {} };
  }
  return { value: {} };
};

/** @param {Record<string,string>} alwaysHeaders 여기에 넣은 헤더는 답이 무엇이든(오류여도) 붙는다. */
const respond = async (request, env, ctx, db, alwaysHeaders) => {
  if (request.method === "OPTIONS") return preflight(request, env);

  const url = new URL(request.url);
  const found = findRoute(request.method === "HEAD" ? "GET" : request.method, url.pathname);
  const body = await readBody(request, found.route?.textBodyLimit);
  if (body.broken) return unreadableBody();

  const req = {
    env,
    ctx,
    db,
    params: {},
    query: url.searchParams,
    body: body.value,
    header: (name) => request.headers.get(name),
    // 손님 IP. Cloudflare가 붙이는 값이라 손님이 바꿀 수 없다(요청 제한의 기준).
    ip: request.headers.get("cf-connecting-ip") || "unknown",
    // 통계에서 관리자 브라우저를 빼는 표시일 뿐 인증이 아니다(기존 detectAdminMode와 같다).
    isAdmin: request.headers.get("x-admin-mode") === "true",
  };

  // 기존 routes/index.js의 generalLimiter: /api 아래 모든 요청(없는 경로 포함)을 IP당 1분 1500회로 막는다.
  if (isApiArea(url.pathname)) {
    // 쓰기 멈춤(lib/writeStop.js). 기존 app.js가 라우터 앞에 붙인 것과 같은 자리다.
    if (isWriteStopped(env)) {
      Object.assign(alwaysHeaders, WRITE_STOP_HEADERS);
      const refused = refuseWrite(request.method, url.pathname);
      if (refused) return refused;
    }
    const blocked = await checkLimit(req, LIMITS.general);
    if (blocked) return blocked;
  }

  if (found.badParam) return unreadableBody();
  if (!found.route) {
    // 기존 adminRoutes는 login·verify 뒤에 router.use(requireAdmin)을 건다. /api/admin 아래 없는 경로도 토큰부터 본다.
    if (isAdminArea(url.pathname)) {
      const blocked = await requireAdmin(req);
      if (blocked) return blocked;
    }
    return cannot(request.method, url.pathname);
  }

  const { route } = found;
  req.params = found.params;
  if (route.admin) {
    const blocked = await requireAdmin(req);
    if (blocked) return blocked;
  }
  // 경로별 요청 제한(기존 routes/*.js에서 처리 함수 앞에 걸던 것). 검증보다 먼저 센다.
  for (const name of route.limits || []) {
    const blocked = await checkLimit(req, LIMITS[name]);
    if (blocked) return blocked;
  }
  const counts = [];
  for (const name of route.longLimits || []) {
    const { blocked, count } = await checkLongLimit(req, LONG_LIMITS[name]);
    if (blocked) return blocked;
    counts.push(count);
  }

  let result;
  try {
    result = await route.handler(req);
  } catch (error) {
    if (isQuotaError(error)) throw error;
    console.error(`${route.method} ${route.path} 실패:`, error?.stack || error);
    result = fail(500, route.errorMessage || DEFAULT_ERROR_MESSAGE);
  }
  for (const count of counts) {
    try {
      await count(result.status);
    } catch (error) {
      console.error(`${route.method} ${route.path} 요청 횟수 기록 실패:`, error?.stack || error);
    }
  }
  return result;
};

const toResponse = async (request, env, result) => {
  const headers = new Headers(SECURITY_HEADERS);
  if (request.method !== "OPTIONS") {
    for (const [key, value] of Object.entries(corsHeaders(request, env))) headers.set(key, value);
  }

  // 본문은 바이트로 넘긴다. 글자를 그대로 넘기면 런타임이 text/plain을 붙이는데, 기존 서버에는 Content-Type 없이 보내는 응답이 있다.
  let body = null;
  if (result.json !== undefined) {
    body = encoder.encode(JSON.stringify(result.json));
    headers.set("content-type", "application/json; charset=utf-8");
  } else if (result.raw !== undefined) {
    body = encoder.encode(result.raw);
    headers.set("content-type", "application/json; charset=utf-8");
  } else if (result.text !== undefined) {
    body = encoder.encode(result.text);
  }
  for (const [key, value] of Object.entries(result.headers || {})) headers.set(key, value);

  let { status } = result;
  if (body && !result.noEtag) {
    const etag = await etagOf(body);
    headers.set("etag", etag);
    // 손님이 가진 사본과 같으면 본문 없이 304(GET·HEAD의 성공 응답만).
    if ((request.method === "GET" || request.method === "HEAD") && status >= 200 && status < 300 && isFresh(request, etag)) {
      status = 304;
      headers.delete("content-type");
      body = null;
    }
  }

  if (request.method === "HEAD") body = null;
  return new Response(body, { status, headers });
};

export default {
  async fetch(request, env, ctx) {
    // METER=1이면 이 요청이 D1에서 읽고 쓴 줄 수를 세어 응답 헤더로 알려 준다(lib/meter.js).
    const meter = env.METER === "1" ? metered(env.DB) : null;
    const alwaysHeaders = {};
    let result;
    try {
      result = await respond(request, env, ctx, meter ? meter.db : env.DB, alwaysHeaders);
    } catch (error) {
      console.error("처리 중 오류:", error?.stack || error);
      result = isQuotaError(error) ? quotaFull() : fail(500, DEFAULT_ERROR_MESSAGE);
    }
    const response = await toResponse(request, env, result);
    for (const [key, value] of Object.entries(alwaysHeaders)) response.headers.set(key, value);
    if (meter) response.headers.set("x-d1-rows", `${meter.used.read},${meter.used.written},${meter.used.statements}`);
    return response;
  },

  /** 정해진 시각에 기간 지난 기록을 지운다. */
  async scheduled(controller, env, ctx) {
    ctx.waitUntil(
      cleanup(env.DB).then(
        (deleted) => console.log("기간 지난 기록 삭제:", JSON.stringify(deleted)),
        (error) => console.error("기간 지난 기록 삭제 실패:", error?.stack || error),
      ),
    );
  },
};
