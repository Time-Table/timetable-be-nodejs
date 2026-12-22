/**
 * 응답 도우미. 처리 함수는 아래 모양 가운데 하나를 돌려주고 index.js가 Response로 바꾼다.
 *   { status, json }           객체를 JSON으로
 *   { status, raw }            이미 JSON 글자인 본문(DB의 JSON 글자를 풀지 않고 이어 붙일 때)
 *   { status, text, headers }  그 밖의 글자 본문
 * noEtag: true면 ETag를 붙이지 않는다(기존 서버가 res.send를 거치지 않고 쓰던 답).
 */
export const send = (status, json, headers) => ({ status, json, headers });
export const ok = (data) => send(200, { success: true, data });
export const fail = (status, message, extra) => send(status, { success: false, message, ...extra });

// 기존 서버 app.js의 helmet()(8.1 기본값)이 모든 응답에 붙이는 헤더. 비교 도구가 값이 같은지 본다.
export const SECURITY_HEADERS = {
  "content-security-policy":
    "default-src 'self';base-uri 'self';font-src 'self' https: data:;form-action 'self';frame-ancestors 'self';" +
    "img-src 'self' data:;object-src 'none';script-src 'self';script-src-attr 'none';style-src 'self' https: 'unsafe-inline';" +
    "upgrade-insecure-requests",
  "cross-origin-opener-policy": "same-origin",
  "cross-origin-resource-policy": "same-origin",
  "origin-agent-cluster": "?1",
  "referrer-policy": "no-referrer",
  "strict-transport-security": "max-age=31536000; includeSubDomains",
  "x-content-type-options": "nosniff",
  "x-dns-prefetch-control": "off",
  "x-download-options": "noopen",
  "x-frame-options": "SAMEORIGIN",
  "x-permitted-cross-domain-policies": "none",
  "x-xss-protection": "0",
};

const HTML_ESCAPES = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
const escapeHtml = (value) => value.replace(/[&<>"']/g, (ch) => HTML_ESCAPES[ch]);

/** 없는 경로. Express가 주던 404 본문과 같은 글자다. */
export const cannot = (method, pathname) => ({
  status: 404,
  text:
    '<!DOCTYPE html>\n<html lang="en">\n<head>\n<meta charset="utf-8">\n<title>Error</title>\n</head>\n<body>\n' +
    `<pre>${escapeHtml(`Cannot ${method} ${pathname}`)}</pre>\n</body>\n</html>\n`,
  headers: {
    "content-type": "text/html; charset=utf-8",
    "content-security-policy": "default-src 'none'",
    "x-content-type-options": "nosniff",
  },
  noEtag: true, // Express의 마지막 처리기(finalhandler)가 직접 쓰는 답이라 ETag가 없다
});

/**
 * 읽을 수 없는 본문(깨진 JSON, 100KB 초과 등). 기존 서버는 app.js 마지막 오류 처리기가
 * 상태 500에 글자 "undefined\n"을 보낸다(Sentry가 잡지 않는 4xx 오류라 res.sentry가 비어 있다).
 * FE는 500으로만 다루므로 같은 답을 준다.
 */
export const unreadableBody = () => ({ status: 500, text: "undefined\n", noEtag: true });

/** 아직 옮기지 않은 API. 비교 도구가 "다름"과 구분해 센다. */
export const notPorted = () => send(501, { success: false, message: "아직 Workers로 옮기지 않은 API입니다." });
