/**
 * 기존 서버의 cors({ origin: [process.env.CORS, "https://www.timetable2.com"] })와 같은 헤더를 만든다.
 * 허용한 출처만 Access-Control-Allow-Origin을 받고, 허용하지 않은 출처의 요청도 처리는 한다(브라우저가 막는다).
 */
const allowedOrigins = (env) => [env.CORS, "https://www.timetable2.com"].filter((v) => typeof v === "string" && v);

export const corsHeaders = (request, env) => {
  const origin = request.headers.get("origin");
  const headers = { vary: "Origin" };
  if (origin && allowedOrigins(env).includes(origin)) headers["access-control-allow-origin"] = origin;
  return headers;
};

/** 미리 묻기(OPTIONS). 어떤 경로든 204로 끝낸다. */
export const preflight = (request, env) => {
  const headers = corsHeaders(request, env);
  headers["access-control-allow-methods"] = "GET,HEAD,PUT,PATCH,POST,DELETE";
  headers.vary = "Origin, Access-Control-Request-Headers";
  const asked = request.headers.get("access-control-request-headers");
  if (asked) headers["access-control-allow-headers"] = asked;
  headers["content-length"] = "0";
  return { status: 204, headers };
};
