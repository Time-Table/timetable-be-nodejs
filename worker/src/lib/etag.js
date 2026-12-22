/**
 * ETag와 304. 기존 서버(Express)는 res.send로 나가는 모든 응답에 약한 ETag를 붙이고,
 * GET·HEAD 요청이 같은 ETag를 If-None-Match로 보내면 본문 없이 304로 답한다. 브라우저가 같은 답을 다시 내려받지 않게 하는 장치다.
 * 형식은 npm etag와 같다: W/"<본문 바이트 수(16진수)>-<SHA-1의 base64 앞 27자>"
 */
export const etagOf = async (bytes) => {
  if (bytes.length === 0) return 'W/"0-2jmj7l5rSw0yVb/vlWAYkK/YBwk"';
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-1", bytes));
  return `W/"${bytes.length.toString(16)}-${btoa(String.fromCharCode(...hash)).slice(0, 27)}"`;
};

const NO_CACHE = /(?:^|,)\s*?no-cache\s*?(?:,|$)/;

/** 손님이 가진 사본이 지금 답과 같은가(npm fresh 0.5와 같은 판정). Last-Modified는 보내지 않으므로 If-Modified-Since가 있으면 늘 아니다. */
export const isFresh = (request, etag) => {
  const noneMatch = request.headers.get("if-none-match");
  if (!noneMatch) return false;
  const cacheControl = request.headers.get("cache-control");
  if (cacheControl && NO_CACHE.test(cacheControl)) return false;
  if (noneMatch !== "*") {
    const wanted = noneMatch.split(",").map((value) => value.trim());
    if (!wanted.some((value) => value === etag || value === `W/${etag}` || `W/${value}` === etag)) return false;
  }
  return !request.headers.get("if-modified-since");
};
