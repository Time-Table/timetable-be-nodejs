/**
 * 두 서버에 똑같이 보낼 요청 목록. 위에서 아래로 한 번씩 보낸다(상태를 바꾸는 요청이 있어 순서가 뜻이 있다).
 *
 * 요청 하나: { group, name, method, path, headers?, body?, raw?, type?, admin?, rules?, intended?, capture?, workerFirst? }
 *   path·body   : 값이거나 (ctx) => 값. ctx는 서버마다 따로 있다(두 서버가 새로 만든 표의 ID가 서로 달라서).
 *   admin       : 관리자 토큰을 붙인다
 *   rules       : 느슨하게 볼 자리(lib/diff.mjs)
 *   intended    : 일부러 다르게 만든 답이면 그 이유. "다른 답"이 아니라 "의도한 차이"로 세고, 맨 끝에 따로 보낸다.
 *   capture     : (응답, ctx) => 뒤 요청이 쓸 값을 ctx에 적는다
 *   workerFirst : 새 서버에 먼저 보낸다(옛 방식 비밀번호 확인을 기존 서버에 맡기는 요청이 기존 서버의 삭제보다 먼저여야 할 때)
 */
import { FE_ORIGIN } from "./lib/servers.mjs";
import { PASSWORD, TABLE_LABELS, slots } from "./seed.mjs";
import { REPORT_TIMES, addGateCases, addReportCases, addStopCases, addWriteCases } from "./casesAdmin.mjs";

const NO_SUCH_TABLE = "00000000-0000-4000-8000-000000000000";
const TIMES = { "data.startedAt": "time", "data.stoppedAt": "time" };
const NEW_TABLE = { "data._id": "oid", "data.tableId": "uuid", "data.createdAt": "time", "data.updatedAt": "time" };
const IDS = { "data.*._id": "oid" };
const CHATS = { "data.*._id": "oid", "data.*.timestamp": "time" };

// 글자여야 하는 값(표 ID·이름·비밀번호·메시지)에 조건 객체·숫자가 오면 두 서버 모두 400이다(기존 서버는 BE a05c5ef부터).
// 아래는 기존 서버가 아직 확인하지 않는 자리다. 새 서버만 400으로 답한다.
const WRONG_LIST =
  "목록이어야 하는 값(가능 시간·금지 칸)이 다른 모양이다. 기존 서버는 그대로 저장하거나 500을 냈고, 새 서버는 400으로 답한다.";
const WRONG_TITLE = '제목이 글자가 아니다. 기존 서버는 DB 오류 내용을 담은 400을 냈고, 새 서버는 400 "요청 형식이 올바르지 않습니다."로 답한다.';
const NE = { $ne: "" };

export const buildCases = (S, hooks = {}) => {
  const main = [];
  // 의도한 차이는 맨 끝(DB 끝 상태 비교 뒤)에 따로 보낸다. 기존 서버는 이런 요청에 데이터를 바꾸기도 해서
  // 앞에 두면 그 뒤 비교가 전부 어긋난다.
  const tail = [];
  const add = (group, name, method, path, extra = {}) => (extra.intended ? tail : main).push({ group, name, method, path, ...extra });
  const T = S.tables;
  const [d0, d1, d2] = S.week;

  /** 표 화면이 여는 조회 넷. idOf: 표 ID 또는 (ctx) => 표 ID */
  const view = (group, label, idOf, isNew = false) => {
    const id = (ctx) => (typeof idOf === "function" ? idOf(ctx) : idOf);
    add(group, `표 정보 · ${label}`, "GET", (ctx) => `/api/tables/${id(ctx)}`, isNew ? { rules: NEW_TABLE } : {});
    add(group, `참여자 목록 · ${label}`, "GET", (ctx) => `/api/users?tableId=${id(ctx)}`, { rules: IDS });
    add(group, `저장된 집계 · ${label}`, "GET", (ctx) => `/api/schedules?tableId=${id(ctx)}`, { rules: IDS });
    // 대화가 없으면 응답에 물어본 표 ID(queriedId)가 실린다. 새로 만든 표는 두 서버의 ID가 서로 다르다.
    add(group, `대화 · ${label}`, "GET", (ctx) => `/api/chats?tableId=${id(ctx)}`, { rules: isNew ? { ...CHATS, queriedId: "uuid" } : CHATS });
  };

  // ── 표 보기: 복사 직후 그대로의 조회(느슨한 규칙 없이 글자 그대로 같아야 한다) ──
  for (const [key, id] of Object.entries(T)) {
    const label = TABLE_LABELS[key];
    add("표 보기", `표 정보 · ${label}`, "GET", `/api/tables/${id}`);
    add("표 보기", `참여자 목록 · ${label}`, "GET", `/api/users?tableId=${id}`);
    add("표 보기", `저장된 집계 · ${label}`, "GET", `/api/schedules?tableId=${id}`);
    add("표 보기", `대화 · ${label}`, "GET", `/api/chats?tableId=${id}`);
  }
  add("표 보기", "표 정보 · 없는 표", "GET", `/api/tables/${NO_SUCH_TABLE}`);
  add("표 보기", "표 정보 · 한글 ID", "GET", `/api/tables/${encodeURIComponent("없는 표")}`);
  add("표 보기", "표 정보 · ID에 %2F", "GET", "/api/tables/a%2Fb");
  add("표 보기", "표 정보 · 깨진 % 글자", "GET", "/api/tables/%E0%A4%A");
  add("표 보기", "참여자 목록 · 없는 표", "GET", `/api/users?tableId=${NO_SUCH_TABLE}`);
  add("표 보기", "참여자 목록 · tableId 없음", "GET", "/api/users");
  add("표 보기", "참여자 목록 · tableId 빈 값", "GET", "/api/users?tableId=");
  add("표 보기", "저장된 집계 · 없는 표", "GET", `/api/schedules?tableId=${NO_SUCH_TABLE}`);
  add("표 보기", "저장된 집계 · tableId 없음", "GET", "/api/schedules");
  add("표 보기", "대화 · 없는 표", "GET", `/api/chats?tableId=${NO_SUCH_TABLE}`);
  add("표 보기", "대화 · tableId 없음", "GET", "/api/chats");
  add("표 보기", "랜딩 집계(어제까지 30일 참여 건수)", "GET", "/api/stats/landing");

  // ── 관리자 보고서: 지난 날짜의 가짜 데이터만 있는 상태(표 화면 A/B는 아직 꺼짐) ──
  addReportCases(add, "관리자 보고서(복사 직후)", S);

  // ── 주소·메서드·출처(CORS)·본문 형식: 처리 함수에 닿기 전의 공통 동작 ──
  add("주소·형식", "HEAD 표 정보", "HEAD", `/api/tables/${T.time}`);
  add("주소·형식", "HEAD 참여자 목록", "HEAD", `/api/users?tableId=${T.time}`);
  add("주소·형식", "끝에 / 붙은 주소", "GET", `/api/users/?tableId=${T.time}`);
  add("주소·형식", "대문자 주소", "GET", `/API/Users?tableId=${T.time}`);
  add("주소·형식", "대문자 주소(표 정보)", "GET", `/api/TABLES/${T.time}`);
  add("주소·형식", "// 겹친 주소", "GET", `/api//users?tableId=${T.time}`);
  add("주소·형식", "// 겹친 주소(둘째 칸 뒤)", "GET", `/api/users//?tableId=${T.time}`);
  add("주소·형식", "/// 겹친 주소", "GET", `/api///users?tableId=${T.time}`);
  add("주소·형식", "맨 앞 // 주소", "GET", `//api/users?tableId=${T.time}`);
  add("주소·형식", "없는 경로 /api/nope", "GET", "/api/nope");
  add("주소·형식", "없는 경로 /api", "GET", "/api");
  add("주소·형식", "없는 경로 /", "GET", "/");
  add("주소·형식", "없는 경로(특수 문자)", "GET", "/api/%3Cb%3E&%22x%22'");
  add("주소·형식", "없는 메서드 PUT /api/users", "PUT", "/api/users", { body: {} });
  add("주소·형식", "없는 경로 POST /api/tables/a/b", "POST", "/api/tables/a/b", { body: {} });
  add("주소·형식", "허용한 출처의 GET", "GET", `/api/tables/${T.time}`, { headers: { origin: FE_ORIGIN } });
  add("주소·형식", "운영 출처의 GET", "GET", `/api/tables/${T.time}`, { headers: { origin: "https://www.timetable2.com" } });
  add("주소·형식", "허용하지 않은 출처의 GET", "GET", `/api/tables/${T.time}`, { headers: { origin: "https://evil.example" } });
  add("주소·형식", "미리 묻기(허용한 출처)", "OPTIONS", "/api/users", {
    headers: { origin: FE_ORIGIN, "access-control-request-method": "POST", "access-control-request-headers": "content-type,x-admin-mode" },
  });
  add("주소·형식", "미리 묻기(허용하지 않은 출처)", "OPTIONS", "/api/users", {
    headers: { origin: "https://evil.example", "access-control-request-method": "POST" },
  });
  add("주소·형식", "미리 묻기(없는 경로)", "OPTIONS", "/nope", { headers: { origin: FE_ORIGIN, "access-control-request-method": "GET" } });
  add("주소·형식", "깨진 JSON 본문", "POST", "/api/users", { raw: '{"tableId":', type: "application/json" });
  add("주소·형식", "JSON이지만 객체가 아닌 본문", "POST", "/api/users", { raw: '"text"', type: "application/json" });
  add("주소·형식", "100KB 넘는 본문", "POST", "/api/users", { raw: JSON.stringify({ a: "x".repeat(150 * 1024) }), type: "application/json" });
  add("주소·형식", "빈 JSON 본문", "POST", "/api/users", { raw: "", type: "application/json" });
  add("주소·형식", "배열 본문", "POST", "/api/users", { raw: "[1,2]", type: "application/json" });
  add("주소·형식", "Content-Type 없는 본문", "POST", "/api/users", { raw: JSON.stringify({ tableId: T.empty, name: "무형식", password: "1" }) });

  // ── 조건부 요청(ETag·304): 손님이 가진 사본과 같으면 본문 없이 304로 답한다. ETag 값은 서버마다 받아 둔 것을 되보낸다 ──
  const C = "조건부 요청";
  const keep = (key) => (res, ctx) => { ctx[key] = res.headers.etag; };
  const own = (key, extra = {}) => (ctx) => ({ "if-none-match": ctx[key], ...extra });
  const tablePath = `/api/tables/${T.time}`;
  add(C, "표 정보(ETag를 받아 둠)", "GET", tablePath, { capture: keep("etag") });
  add(C, "같은 ETag로 다시", "GET", tablePath, { headers: own("etag") });
  add(C, "같은 ETag로 HEAD", "HEAD", tablePath, { headers: own("etag") });
  add(C, "다른 ETag", "GET", tablePath, { headers: { "if-none-match": 'W/"10-AAAAAAAAAAAAAAAAAAAAAAAAAAA"' } });
  add(C, "별표(*)", "GET", tablePath, { headers: { "if-none-match": "*" } });
  add(C, "여러 개 가운데 하나가 맞음", "GET", tablePath, { headers: (ctx) => ({ "if-none-match": `"x", ${ctx.etag}` }) });
  add(C, "W/ 없이 보냄", "GET", tablePath, { headers: (ctx) => ({ "if-none-match": ctx.etag.replace(/^W\//, "") }) });
  add(C, "맞는 ETag + Cache-Control: no-cache", "GET", tablePath, { headers: own("etag", { "cache-control": "no-cache" }) });
  add(C, "맞는 ETag + Cache-Control: max-age=0", "GET", tablePath, { headers: own("etag", { "cache-control": "max-age=0" }) });
  add(C, "맞는 ETag + If-Modified-Since", "GET", tablePath, { headers: own("etag", { "if-modified-since": "Wed, 01 Jan 2020 00:00:00 GMT" }) });
  add(C, "If-Modified-Since만", "GET", tablePath, { headers: { "if-modified-since": "Wed, 01 Jan 2020 00:00:00 GMT" } });
  add(C, "큰 표 집계(ETag를 받아 둠)", "GET", `/api/schedules?tableId=${T.big}`, { capture: keep("bigEtag") });
  add(C, "큰 표 집계 · 같은 ETag", "GET", `/api/schedules?tableId=${T.big}`, { headers: own("bigEtag") });
  add(C, "참여자 목록 · 다른 요청의 ETag", "GET", `/api/users?tableId=${T.time}`, { headers: own("bigEtag") });
  add(C, "없는 표 · 별표(404는 304가 되지 않는다)", "GET", `/api/tables/${NO_SUCH_TABLE}`, { headers: { "if-none-match": "*" } });
  add(C, "POST · 별표(304가 되지 않는다)", "POST", "/api/users/verify", { body: { tableId: T.time, name: "없는사람", password: "x" }, headers: { "if-none-match": "*" } });
  add(C, "관리자 표 목록 · 별표", "GET", "/api/tables", { admin: true, headers: { "if-none-match": "*" } });
  add(C, "토큰 없는 관리자 요청 · 별표(401 그대로)", "GET", "/api/tables", { headers: { "if-none-match": "*" } });
  add(C, "없는 경로 · 별표", "GET", "/api/nope", { headers: { "if-none-match": "*" } });
  add(C, "실험 상태(no-store) · 별표", "GET", "/api/experiments/table-ab", { headers: { "if-none-match": "*" } });

  // ── 관리자 문지기 ──
  add("관리자 문지기", "토큰 확인 · 토큰 없음", "GET", "/api/admin/verify");
  add("관리자 문지기", "토큰 확인 · 틀린 토큰", "GET", "/api/admin/verify", { headers: { "x-admin-token": "wrong-token" } });
  add("관리자 문지기", "토큰 확인 · 맞는 토큰", "GET", "/api/admin/verify", { admin: true });
  add("관리자 문지기", "/api/admin 아래 없는 경로 · 토큰 없음", "GET", "/api/admin/nope");
  add("관리자 문지기", "/api/admin 아래 없는 경로 · 맞는 토큰", "GET", "/api/admin/nope", { admin: true });
  add("관리자 문지기", "/api/admin · 토큰 없음", "GET", "/api/admin");
  add("관리자 문지기", "로그인 경로에 GET · 토큰 없음", "GET", "/api/admin/login");
  add("관리자 문지기", "실험 시작 · 토큰 없음", "POST", "/api/admin/experiments/table-ab/start", { body: {} });
  add("관리자 문지기", "방문 집계 조회 · 토큰 없음", "GET", "/api/visits");
  addGateCases(add, S);

  // ── 표 화면 A/B 상태: 꺼짐 → 시작 → 진행 → 중단 ──
  add("실험 상태", "상태 · 꺼짐", "GET", "/api/experiments/table-ab");
  add("실험 상태", "중단 · 시작 전이라 409", "POST", "/api/admin/experiments/table-ab/stop", { admin: true, body: {}, rules: TIMES });
  add("실험 상태", "시작", "POST", "/api/admin/experiments/table-ab/start", { admin: true, body: {}, rules: TIMES });
  add("실험 상태", "상태 · 진행", "GET", "/api/experiments/table-ab", { rules: TIMES });
  add("실험 상태", "시작 · 이미 시작해 409", "POST", "/api/admin/experiments/table-ab/start", { admin: true, body: {}, rules: TIMES });
  add("실험 상태", "중단", "POST", "/api/admin/experiments/table-ab/stop", { admin: true, body: {}, rules: TIMES });
  add("실험 상태", "상태 · 중단", "GET", "/api/experiments/table-ab", { rules: TIMES });
  add("실험 상태", "중단 · 이미 중단해 409", "POST", "/api/admin/experiments/table-ab/stop", { admin: true, body: {}, rules: TIMES });
  add("실험 상태", "시작 · 중단 뒤라 409", "POST", "/api/admin/experiments/table-ab/start", { admin: true, body: {}, rules: TIMES });
  add("실험 상태", "결과 · 방금 시작해 방금 중단한 실험", "GET", "/api/admin/experiments/table-ab", { admin: true, rules: REPORT_TIMES });
  // 비교 도구가 두 DB를 직접 고쳐 "40일 전에 시작해 진행 중"으로 돌려 둔다. 그 뒤로는 지난 기록이 결과에 들어온다.
  main.push({ group: "실험 상태", name: "시작 시각을 40일 전으로", hook: hooks.backdateTableAb });
  add("실험 상태", "상태 · 40일 전부터 진행", "GET", "/api/experiments/table-ab", { rules: TIMES });
  add("실험 상태", "결과 · 40일 전부터 진행", "GET", "/api/admin/experiments/table-ab", { admin: true, rules: REPORT_TIMES });

  // ── 참여 ──
  const joinBody = (tableId, name, extra = {}) => ({ tableId, name, password: "1234", ...extra });
  add("참여", "새 참여(가능 시간 함께)", "POST", "/api/users", { body: joinBody(T.empty, "새사람", { availableTimes: slots(d0, 600, 720) }) });
  add("참여", "같은 이름 다시(새 방식 비밀번호 확인)", "POST", "/api/users", { body: joinBody(T.empty, "새사람") });
  add("참여", "같은 이름 틀린 비밀번호", "POST", "/api/users", { body: { tableId: T.empty, name: "새사람", password: "9999" } });
  add("참여", "옮겨 온 사람 다시(옛 방식 → 기존 서버에 확인)", "POST", "/api/users", { body: { tableId: T.time, name: "민준", password: PASSWORD } });
  add("참여", "옮겨 온 사람 틀린 비밀번호", "POST", "/api/users", { body: { tableId: T.time, name: "서연", password: "0000" } });
  add("참여", "옮겨 온 사람 한 번 더(새 방식으로 바뀐 뒤)", "POST", "/api/users", { body: { tableId: T.time, name: "민준", password: PASSWORD } });
  add("참여", "가능 시간 없이 새 참여", "POST", "/api/users", { body: joinBody(T.empty, "둘째") });
  add("참여", "이름 앞뒤 공백(다른 이름으로 다룸)", "POST", "/api/users", { body: joinBody(T.empty, " 새사람 ") });
  add("참여", "관리자 브라우저의 새 참여(카운터 제외)", "POST", "/api/users", { body: joinBody(T.empty, "관리자참여"), headers: { "x-admin-mode": "true" } });
  add("참여", "폼 형식 본문으로 새 참여", "POST", "/api/users", { raw: `tableId=${T.empty}&name=${encodeURIComponent("폼사람")}&password=1234`, type: "application/x-www-form-urlencoded" });
  add("참여", "없는 표", "POST", "/api/users", { body: joinBody(NO_SUCH_TABLE, "누구") });
  add("참여", "tableId 없음", "POST", "/api/users", { body: { name: "누구", password: "1234" } });
  add("참여", "이름 없음", "POST", "/api/users", { body: { tableId: T.empty, password: "1234" } });
  add("참여", "이름에 특수 문자", "POST", "/api/users", { body: joinBody(T.empty, "a!b") });
  add("참여", "이름 16자", "POST", "/api/users", { body: joinBody(T.empty, "가".repeat(16)) });
  add("참여", "이름 15자", "POST", "/api/users", { body: joinBody(T.empty, "가".repeat(15)) });
  add("참여", "비밀번호 없음", "POST", "/api/users", { body: { tableId: T.empty, name: "누구" } });
  add("참여", "비밀번호 빈 글자", "POST", "/api/users", { body: { tableId: T.empty, name: "누구", password: "" } });
  add("참여", "비밀번호 40자", "POST", "/api/users", { body: { tableId: T.empty, name: "긴비번", password: "p".repeat(40) } });
  view("참여", "참여 뒤 빈 표", T.empty);
  add("참여", "표·이름에 DB 조건", "POST", "/api/users", { body: { tableId: NE, name: "누구", password: "1234" } });
  add("참여", "가능 시간이 글자", "POST", "/api/users", { body: joinBody(T.empty, "글자시간", { availableTimes: "2026-01-01-09:00" }), intended: WRONG_LIST });
  add("참여", "비밀번호가 숫자", "POST", "/api/users", { body: { tableId: T.empty, name: "숫자비번", password: 1234 } });

  // ── 이름·비밀번호 확인 ──
  add("확인", "맞음(새 방식)", "POST", "/api/users/verify", { body: joinBody(T.empty, "새사람") });
  add("확인", "맞음(옛 방식 → 기존 서버에 확인)", "POST", "/api/users/verify", { body: { tableId: T.time, name: "서연", password: PASSWORD } });
  add("확인", "틀린 비밀번호(새 방식)", "POST", "/api/users/verify", { body: { tableId: T.empty, name: "새사람", password: "x" } });
  add("확인", "틀린 비밀번호(옛 방식)", "POST", "/api/users/verify", { body: { tableId: T.time, name: "지호", password: "x" } });
  add("확인", "없는 사람", "POST", "/api/users/verify", { body: joinBody(T.empty, "없는사람") });
  add("확인", "비밀번호 빠짐", "POST", "/api/users/verify", { body: { tableId: T.empty, name: "새사람" } });
  add("확인", "빈 본문", "POST", "/api/users/verify", { body: {} });
  add("확인", "표·이름에 DB 조건", "POST", "/api/users/verify", { body: { tableId: NE, name: NE, password: PASSWORD } });

  // ── 일정 저장 ──
  const saveBody = (tableId, name, availableTimes) => ({ tableId, name, availableTimes });
  add("저장", "새 참여자 저장(같은 칸 두 번 → 한 번)", "POST", "/api/schedules", { body: saveBody(T.empty, "새사람", [...slots(d0, 600, 780), `${d0}-10:00`]) });
  add("저장", "옮겨 온 표에서 저장(5명 표)", "POST", "/api/schedules", { body: saveBody(T.time, "민준", slots(d1, 600, 900)) });
  add("저장", "장부에 없던 사람이 유효한 칸 저장", "POST", "/api/schedules", { body: saveBody(T.time, "도윤", slots(d1, 600, 720)) });
  add("저장", "금지 칸·범위 밖 칸만 저장", "POST", "/api/schedules", { body: saveBody(T.time, "하린", [`${d0}-12:00`, `${d0}-23:00`, "2020-01-01-10:00", "아무 글자"]) });
  add("저장", "빈 목록 저장", "POST", "/api/schedules", { body: saveBody(T.time, "지호", []) });
  add("저장", "날짜 투표 표 저장(후보 밖·시간 칸·중복은 버림)", "POST", "/api/schedules", {
    body: saveBody(T.date, "서연", [S.voteDates[0], S.voteDates[2], S.voteDates[0], "2020-01-01", `${S.voteDates[1]}-10:00`, "2026-02-31"]),
  });
  add("저장", "큰 표에서 저장(54명)", "POST", "/api/schedules", { body: saveBody(T.big, "참여자1", S.week.flatMap((date) => slots(date, 540, 1440)).filter((_, i) => i % 2 === 0)) });
  add("저장", "지난 표에서 저장(마감 뒤)", "POST", "/api/schedules", { body: saveBody(T.past, "사랑", slots("2026-01-06", 540, 660)) });
  add("저장", "관리자가 만든 표에서 참여", "POST", "/api/users", { body: joinBody(T.adminMade, "손님") });
  add("저장", "관리자가 만든 표에서 저장", "POST", "/api/schedules", { body: saveBody(T.adminMade, "손님", slots(d0, 540, 600)) });
  add("저장", "관리자 브라우저의 저장(장부 제외)", "POST", "/api/schedules", { body: saveBody(T.empty, "둘째", slots(d0, 600, 660)), headers: { "x-admin-mode": "true" } });
  add("저장", "참여만 한 표에서 첫 저장", "POST", "/api/schedules", { body: saveBody(T.joinOnly, "가람", slots(d0, 540, 600)) });
  add("저장", "없는 사람", "POST", "/api/schedules", { body: saveBody(T.time, "없는사람", []) });
  add("저장", "없는 표", "POST", "/api/schedules", { body: saveBody(NO_SUCH_TABLE, "민준", []) });
  add("저장", "가능 시간이 배열 아님", "POST", "/api/schedules", { body: { tableId: T.time, name: "민준", availableTimes: "x" } });
  add("저장", "가능 시간 없음", "POST", "/api/schedules", { body: { tableId: T.time, name: "민준" } });
  add("저장", "이름 없음", "POST", "/api/schedules", { body: { tableId: T.time, availableTimes: [] } });
  for (const key of ["empty", "time", "date", "big", "past", "adminMade", "joinOnly"]) view("저장", `저장 뒤 ${TABLE_LABELS[key]}`, T[key]);
  add("저장", "이름에 DB 조건(남의 일정 덮어쓰기)", "POST", "/api/schedules", { body: saveBody(T.withDeleted, NE, []) });
  add("저장", "가능 시간에 숫자", "POST", "/api/schedules", { body: saveBody(T.withDeleted, "자람", [1, 2]), intended: WRONG_LIST });

  // ── 집계 재계산 ──
  add("재계산", "참여자 있는 표", "POST", "/api/schedules/generation", { body: { tableId: T.generated } });
  add("재계산", "저장된 집계 · 재계산 뒤", "GET", `/api/schedules?tableId=${T.generated}`, { rules: IDS });
  add("재계산", "없는 표", "POST", "/api/schedules/generation", { body: { tableId: NO_SUCH_TABLE } });
  add("재계산", "tableId 없음", "POST", "/api/schedules/generation", { body: {} });
  add("재계산", "표에 DB 조건", "POST", "/api/schedules/generation", { body: { tableId: NE } });

  // ── 대화 ──
  const chatBody = (tableId, name, message) => ({ tableId, name, message });
  add("대화", "대화 덧붙이기", "POST", "/api/chats", { body: chatBody(T.time, "하린", "저는 토요일이 좋아요") });
  add("대화", "빈 표의 첫 대화", "POST", "/api/chats", { body: chatBody(T.empty, "새사람", "안녕하세요") });
  add("대화", "참여자가 아닌 이름", "POST", "/api/chats", { body: chatBody(T.empty, "지나가던사람", "구경 왔어요") });
  add("대화", "500자", "POST", "/api/chats", { body: chatBody(T.empty, "새사람", "나".repeat(500)) });
  add("대화", "특수 문자", "POST", "/api/chats", { body: chatBody(T.empty, "새사람", '줄\n바꿈 "따옴표" <b>&amp;</b> 😀') });
  add("대화", "501자", "POST", "/api/chats", { body: chatBody(T.empty, "새사람", "나".repeat(501)) });
  add("대화", "공백만", "POST", "/api/chats", { body: chatBody(T.empty, "새사람", "   ") });
  add("대화", "메시지 없음", "POST", "/api/chats", { body: { tableId: T.empty, name: "새사람" } });
  add("대화", "이름 없음", "POST", "/api/chats", { body: { tableId: T.empty, message: "x" } });
  add("대화", "없는 표", "POST", "/api/chats", { body: chatBody(NO_SUCH_TABLE, "누구", "x") });
  view("대화", "대화 뒤 시간 표", T.time);
  view("대화", "대화 뒤 빈 표", T.empty);
  add("대화", "표에 DB 조건", "POST", "/api/chats", { body: chatBody(NE, "누구", "x") });

  // ── 참여 취소 ──
  const leave = (tableId, name, password) => ({ tableId, name, password });
  add("취소", "틀린 비밀번호(새 방식)", "DELETE", "/api/users", { body: leave(T.empty, "새사람", "0") });
  add("취소", "틀린 비밀번호(옛 방식)", "DELETE", "/api/users", { body: leave(T.withDeleted, "자람", "0") });
  add("취소", "없는 사람", "DELETE", "/api/users", { body: leave(T.empty, "없는사람", "1234") });
  add("취소", "없는 표", "DELETE", "/api/users", { body: leave(NO_SUCH_TABLE, "새사람", "1234") });
  add("취소", "이름 없음", "DELETE", "/api/users", { body: { tableId: T.empty, password: "1234" } });
  add("취소", "새 방식 사람 취소", "DELETE", "/api/users", { body: leave(T.empty, "새사람", "1234") });
  add("취소", "옛 방식 사람 취소(기존 서버에 확인)", "DELETE", "/api/users", { body: leave(T.withDeleted, "자람", PASSWORD), workerFirst: true });
  add("취소", "이미 취소한 사람 다시", "DELETE", "/api/users", { body: leave(T.empty, "새사람", "1234") });
  add("취소", "취소한 이름으로 다시 참여", "POST", "/api/users", { body: { tableId: T.empty, name: "새사람", password: "다른비번" } });
  view("취소", "취소 뒤 빈 표", T.empty);
  view("취소", "취소 뒤 취소한 사람 있는 표", T.withDeleted);
  add("취소", "비밀번호 빠짐", "DELETE", "/api/users", { body: { tableId: T.withDeleted, name: "카이" }, intended: "기존 서버는 500을 냈다. 새 서버는 400(문구는 이름·비밀번호를 모두 입력하라는 기존 문구)으로 답한다." });
  add("취소", "표·이름에 DB 조건", "DELETE", "/api/users", { body: { tableId: NE, name: NE, password: PASSWORD } });

  // ── 표 만들기와 새 표에서의 한 바퀴 ──
  const created = (key) => (res, ctx) => {
    ctx[key] = res.json?.data?.tableId;
    ctx.created.push(ctx[key]);
  };
  const make = (name, body, extra = {}) => add("표 만들기", name, "POST", "/api/tables", { body, rules: { "data.tableId": "uuid" }, ...extra });
  const timeTable = { title: "새 시간 표", dates: [d0, d1, d2], startHour: "09:00", endHour: "18:00" };
  make("시간 표", { ...timeTable, banedCells: [`${d0}-12:00`, `${d0}-12:00`, `${d1}-09:00`], creatorVisitorId: "visitor-new-1" }, { capture: created("newTime") });
  view("표 만들기", "새 시간 표", (ctx) => ctx.newTime, true);
  make("날짜 투표 표(시각 없음)", { title: "새 날짜 표", dates: [d2, d0, d1], creatorVisitorId: "visitor-new-1" }, { capture: created("newDate") });
  make("날짜 투표 표(빈 글자 시각 + 금지 칸은 버림)", { title: "빈 시각", dates: [d0], startHour: "", endHour: null, banedCells: [`${d0}-09:00`] }, { capture: created("newBlank") });
  add("표 만들기", "표 정보 · 빈 시각으로 만든 표", "GET", (ctx) => `/api/tables/${ctx.newBlank}`, { rules: NEW_TABLE });
  make("관리자 브라우저가 만든 표", { ...timeTable, title: "관리자 새 표", creatorVisitorId: "visitor-admin" }, { headers: { "x-admin-mode": "true" }, capture: created("newAdmin") });
  make("금지 칸 없이", timeTable, { capture: created("newPlain") });
  make("제목 25자·이모지", { ...timeTable, title: `${"가".repeat(23)}😀` }, { capture: created("newLong") });
  make("지난 날짜", { ...timeTable, dates: ["2025-03-01"] }, { capture: created("newPast") });
  make("달력에 없는 날짜(2월 31일)", { ...timeTable, dates: ["2027-02-31"] }, { capture: created("newBadDate") });
  make("00:00~24:00", { ...timeTable, startHour: "00:00", endHour: "24:00" }, { capture: created("newFull") });
  make("만든 사람 ID 65자(버림)", { ...timeTable, creatorVisitorId: "v".repeat(65) }, { capture: created("newLongVisitor") });
  make("제목 없음", { ...timeTable, title: "" });
  make("제목 26자", { ...timeTable, title: "가".repeat(26) });
  make("날짜 빈 배열", { ...timeTable, dates: [] });
  make("날짜가 배열 아님", { ...timeTable, dates: d0 });
  make("날짜 형식 틀림", { ...timeTable, dates: ["2026/12/20"] });
  make("날짜에 숫자", { ...timeTable, dates: [20261220] });
  make("시작 시각만", { title: "x", dates: [d0], startHour: "09:00" });
  make("시각 형식 틀림", { ...timeTable, startHour: "9:00" });
  make("24:30", { ...timeTable, endHour: "24:30" });
  make("끝이 시작보다 이름", { ...timeTable, startHour: "18:00", endHour: "09:00" });
  make("시작과 끝이 같음", { ...timeTable, startHour: "09:00", endHour: "09:00" });
  make("빈 본문", {});
  make("제목이 객체", { ...timeTable, title: { $ne: "" } }, { intended: WRONG_TITLE });
  make("금지 칸이 글자", { ...timeTable, banedCells: `${d0}-09:00` }, { intended: WRONG_LIST });

  const N = "새 표 한 바퀴";
  const onNew = (key) => (ctx) => ctx[key];
  add(N, "새 시간 표에 첫 참여", "POST", "/api/users", { body: (ctx) => joinBody(ctx.newTime, "하나") });
  add(N, "둘째 참여(가능 시간 함께)", "POST", "/api/users", { body: (ctx) => joinBody(ctx.newTime, "두리", { availableTimes: slots(d0, 540, 660) }) });
  add(N, "첫 사람 저장", "POST", "/api/schedules", { body: (ctx) => saveBody(ctx.newTime, "하나", slots(d0, 540, 720)) });
  add(N, "둘째 저장", "POST", "/api/schedules", { body: (ctx) => saveBody(ctx.newTime, "두리", slots(d0, 600, 780)) });
  for (const name of ["세찌", "네찌"]) {
    add(N, `${name} 참여`, "POST", "/api/users", { body: (ctx) => joinBody(ctx.newTime, name) });
    add(N, `${name} 저장`, "POST", "/api/schedules", { body: (ctx) => saveBody(ctx.newTime, name, slots(d1, 600, 660)) });
  }
  add(N, "첫 사람 다시 저장(장부의 첫 시각은 그대로)", "POST", "/api/schedules", { body: (ctx) => saveBody(ctx.newTime, "하나", slots(d2, 540, 600)) });
  add(N, "금지 칸만 저장", "POST", "/api/schedules", { body: (ctx) => saveBody(ctx.newTime, "네찌", [`${d0}-12:00`]) });
  add(N, "대화", "POST", "/api/chats", { body: (ctx) => chatBody(ctx.newTime, "하나", "새 표 첫 대화") });
  add(N, "둘째 취소", "DELETE", "/api/users", { body: (ctx) => leave(ctx.newTime, "두리", "1234") });
  view(N, "새 시간 표(한 바퀴 뒤)", onNew("newTime"), true);
  add(N, "참여자 없는 새 표의 집계 재계산", "POST", "/api/schedules/generation", { body: (ctx) => ({ tableId: ctx.newPlain }) });
  add(N, "새 날짜 표에 참여", "POST", "/api/users", { body: (ctx) => joinBody(ctx.newDate, "하나") });
  add(N, "새 날짜 표 저장", "POST", "/api/schedules", { body: (ctx) => saveBody(ctx.newDate, "하나", [d1, d0, "2020-01-01"]) });
  view(N, "새 날짜 표", onNew("newDate"), true);
  add(N, "관리자 새 표에 참여", "POST", "/api/users", { body: (ctx) => joinBody(ctx.newAdmin, "손님") });
  add(N, "관리자 새 표 저장", "POST", "/api/schedules", { body: (ctx) => saveBody(ctx.newAdmin, "손님", slots(d0, 540, 600)) });
  add(N, "지난 날짜 새 표에 참여·저장", "POST", "/api/users", { body: (ctx) => joinBody(ctx.newPast, "손님", { availableTimes: slots("2025-03-01", 540, 600) }) });
  add(N, "지난 날짜 새 표 저장", "POST", "/api/schedules", { body: (ctx) => saveBody(ctx.newPast, "손님", slots("2025-03-01", 540, 600)) });
  add(N, "달력에 없는 날짜 표에 참여", "POST", "/api/users", { body: (ctx) => joinBody(ctx.newBadDate, "손님") });
  add(N, "달력에 없는 날짜 표 저장", "POST", "/api/schedules", { body: (ctx) => saveBody(ctx.newBadDate, "손님", ["2027-02-31-09:00"]) });

  // ── 방문 집계 ──
  const visit = (name, body, headers) => add("방문", name, "POST", "/api/visits", { body, headers });
  for (const page of ["landing", "create", "about", "table", "table"]) visit(`${page} 방문`, { page });
  visit("모르는 page 값", { page: "nope" });
  visit("page 없음", {});
  visit("관리자 브라우저", { page: "landing" }, { "x-admin-mode": "true" });
  visit("스스로 봇이라 밝힌 요청", { page: "landing" }, { "user-agent": "Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)" });
  visit("User-Agent 없음", { page: "landing" }, { "user-agent": undefined });
  add("방문", "날짜별 카운터 전체(관리자)", "GET", "/api/visits", { admin: true });

  // ── 주소로 DB 조건을 넣는 요청: 두 서버 모두 받지 않는다(a[b]=c는 다른 이름으로 읽고, 같은 이름 두 번은 400) ──
  add("조건 넣기", "참여자 목록 · tableId[$ne]", "GET", "/api/users?tableId[$ne]=x");
  add("조건 넣기", "대화 · tableId[$ne]", "GET", "/api/chats?tableId[$ne]=x");
  add("조건 넣기", "저장된 집계 · tableId[$ne]", "GET", "/api/schedules?tableId[$ne]=x");
  add("조건 넣기", "참여자 목록 · tableId[$in][]", "GET", `/api/users?tableId[$in][]=${T.time}`);
  add("조건 넣기", "참여자 목록 · tableId 두 번", "GET", `/api/users?tableId=${T.time}&tableId=${T.date}`);
  add("조건 넣기", "대화 · tableId 두 번", "GET", `/api/chats?tableId=${T.time}&tableId=${T.time}`);
  add("조건 넣기", "저장된 집계 · tableId 두 번", "GET", `/api/schedules?tableId=${T.time}&tableId=`);

  // ── 관리자 로그인 · 이벤트 · 블로그 조회 · 문의 · 문의함 · 표 수정/삭제 ──
  const { patched, stateRules } = addWriteCases(add, S);

  // ── 관리자 보고서: 두 서버가 위 요청을 각자 받은 뒤 ──
  addReportCases(add, "관리자 보고서(요청 뒤)", S, { late: true, patched });
  addStopCases(add);

  return { main, tail, stateRules };
};
