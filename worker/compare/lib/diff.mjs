/**
 * 두 서버의 답을 비교한다. 같아야 하는 것: 상태 코드, 지켜보는 헤더, 본문.
 * JSON 본문은 뜻으로 비교한다(객체의 키 순서는 보지 않고, 배열의 순서는 본다).
 *
 * 서버가 그때그때 만드는 값(새 _id, 시각, 새 표 ID)은 같을 수 없으므로 요청마다 "느슨하게 볼 자리"를 적는다.
 *   rules: { "data.tableId": "uuid", "data.*._id": "oid", "data.startedAt": "time", "err": "ignore" }
 *   - uuid/oid/hex64 : 둘 다 그 모양이면 같다고 본다
 *   - present  : 둘 다 빈 값이 아니면 같다고 본다
 *   - time     : 둘 다 시각이고 5초 안이면 같다고 본다
 *   - ignore   : 보지 않는다
 */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const OID = /^[0-9a-f]{24}$/;
const HEX64 = /^[0-9a-f]{64}$/;
const TIME_TOLERANCE_MS = 5000;

// ETag의 모양(npm etag의 약한 ETag): W/"<바이트 수 16진수>-<SHA-1 base64 앞 27자>"
const ETAG = /^W\/"[0-9a-f]+-[A-Za-z0-9+/]{27}"$/;

// 지켜보는 헤더. date·content-length·연결 관련·ratelimit-* 는 뺀다(아래 run.mjs의 설명 참고). etag는 아래에서 따로 본다.
export const WATCHED_HEADERS = [
  "content-type", "cache-control", "vary",
  "access-control-allow-origin", "access-control-allow-methods", "access-control-allow-headers",
  "content-security-policy", "cross-origin-opener-policy", "cross-origin-resource-policy", "origin-agent-cluster",
  "referrer-policy", "strict-transport-security", "x-content-type-options", "x-dns-prefetch-control",
  "x-download-options", "x-frame-options", "x-permitted-cross-domain-policies", "x-xss-protection",
];

// 규칙의 자리 이름에서 "*"는 그 칸의 어떤 이름·번호와도 맞는다("data.*._id", "tables.*.created_at").
const ruleFor = (rules, at) => {
  if (!rules) return undefined;
  if (rules[at]) return rules[at];
  const parts = at.split(".");
  for (const [pattern, kind] of Object.entries(rules)) {
    const wanted = pattern.split(".");
    if (wanted.length === parts.length && wanted.every((part, i) => part === "*" || part === parts[i])) return kind;
  }
  return undefined;
};

const loose = (kind, a, b) => {
  if (kind === "ignore" || a === b) return true; // 둘 다 null처럼 똑같은 값이면 더 볼 것이 없다
  if (typeof a !== "string" || typeof b !== "string") return false;
  if (kind === "uuid") return UUID.test(a) && UUID.test(b);
  if (kind === "hex64") return HEX64.test(a) && HEX64.test(b);
  if (kind === "present") return a.length > 0 && b.length > 0;
  if (kind === "oid") return OID.test(a) && OID.test(b);
  if (kind === "time") {
    const [x, y] = [Date.parse(a), Date.parse(b)];
    return Number.isFinite(x) && Number.isFinite(y) && Math.abs(x - y) <= TIME_TOLERANCE_MS;
  }
  return false;
};

const short = (value) => {
  const text = value === undefined ? "(없음)" : JSON.stringify(value);
  return text.length > 160 ? `${text.slice(0, 160)}…(${text.length}자)` : text;
};

const walk = (a, b, rules, at, out) => {
  const kind = ruleFor(rules, at);
  if (kind) {
    if (!loose(kind, a, b)) out.push(`${at}: [${kind}] 기존 ${short(a)} / 새 ${short(b)}`);
    return;
  }
  if (a === b) return;
  if (Array.isArray(a) && Array.isArray(b)) {
    if (a.length !== b.length) out.push(`${at}: 배열 길이 기존 ${a.length} / 새 ${b.length}`);
    for (let i = 0; i < Math.min(a.length, b.length); i += 1) walk(a[i], b[i], rules, at ? `${at}.${i}` : String(i), out);
    return;
  }
  if (a && b && typeof a === "object" && typeof b === "object" && !Array.isArray(a) && !Array.isArray(b)) {
    for (const key of new Set([...Object.keys(a), ...Object.keys(b)])) {
      walk(a[key], b[key], rules, at ? `${at}.${key}` : key, out);
    }
    return;
  }
  out.push(`${at || "(본문)"}: 기존 ${short(a)} / 새 ${short(b)}`);
};

/** @returns {string[]} 다른 점 목록. 비어 있으면 같은 답이다. */
export const diffResponses = (legacy, worker, rules) => {
  const out = [];
  if (legacy.status !== worker.status) out.push(`상태 코드: 기존 ${legacy.status} / 새 ${worker.status}`);
  for (const name of WATCHED_HEADERS) {
    if (ruleFor(rules, `header.${name}`) === "ignore") continue;
    const [x, y] = [legacy.headers[name], worker.headers[name]];
    if (x !== y) out.push(`헤더 ${name}: 기존 ${short(x)} / 새 ${short(y)}`);
  }
  // ETag: 본문 글자가 똑같으면 값도 똑같아야 한다. 본문 글자가 다르면(JSON 키 순서, 서버가 만든 ID·시각) 값은 다를 수밖에 없으니
  // 양쪽 다 있거나 양쪽 다 없는지와 모양만 본다. 본문이 없는 답(HEAD·304)도 모양만 본다.
  const [tagA, tagB] = [legacy.headers.etag, worker.headers.etag];
  const sameBody = legacy.text === worker.text && legacy.text !== "";
  if (sameBody ? tagA !== tagB : (tagA === undefined) !== (tagB === undefined) || (tagB !== undefined && !ETAG.test(tagB))) {
    out.push(`헤더 etag: 기존 ${short(tagA)} / 새 ${short(tagB)}`);
  }
  if (legacy.json !== undefined && worker.json !== undefined) walk(legacy.json, worker.json, rules, "", out);
  else if (legacy.text !== worker.text) out.push(`본문(글자): 기존 ${short(legacy.text)} / 새 ${short(worker.text)}`);
  return out;
};

/** 두 값(객체·배열)을 같은 규칙으로 비교한다. DB 끝 상태 비교에 쓴다. */
export const diffValues = (legacy, worker, rules) => {
  const out = [];
  walk(legacy, worker, rules, "", out);
  return out;
};
