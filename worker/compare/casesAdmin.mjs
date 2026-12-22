/**
 * 관리자 화면과 기록 수집(이벤트·문의·블로그 조회) API의 비교 요청. cases.mjs가 부른다.
 *
 * 보고서는 두 번 본다.
 *   - 복사 직후: 지난 날짜의 가짜 데이터(seedHistory.mjs)만 있는 상태. 느슨한 규칙 없이 글자 그대로 같아야 한다(지금 시각 칸만 뺀다).
 *   - 요청 뒤  : 두 서버가 참여·저장·표 만들기·이벤트를 각자 받은 뒤. 새로 생긴 ID·시각만 느슨하게 본다.
 */
import { ADMIN_PASSWORD } from "./lib/servers.mjs";
import { ADMIN_ROUTES } from "../src/router.js";
import { TABLE_LABELS } from "./seed.mjs";

const NO_SUCH_TABLE = "00000000-0000-4000-8000-000000000000";
const NE = { $ne: "" };
const BOT_UA = "Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)";

// 보고서에 실리는 "지금 시각" 칸. 두 서버가 몇 밀리초 차이로 답하므로 5초 안이면 같다고 본다.
export const REPORT_TIMES = {
  "data.asOf": "time",
  "data.metricsV2.asOf": "time", "data.metricsV2.period.endAt": "time",
  "data.participationMetrics.asOf": "time", "data.participationMetrics.period.endAt": "time",
  "data.experiment.asOf": "time", "data.experiment.startedAt": "time", "data.experiment.stoppedAt": "time",
  stoppedAt: "time",
};

// [주소 뒤에 붙일 값, 이름, 36일보다 오래된 기록까지 보는가]
const DAY_VARIANTS = [
  ["", "기간 없음(전체)", true], ["?days=7", "7일", false], ["?days=30", "30일", false], ["?days=90", "90일", true],
  ["?days=0", "0", true], ["?days=abc", "글자", true], ["?days=-3", "음수", true], ["?days=1.5", "소수", false],
  ["?days=400", "400일", true], ["?days=4000", "4000일", true], ["?days=", "빈 값", true],
  ["?days=7&days=30", "두 번", true], ["?days=07", "07", false], ["?days=1e1", "1e1", false],
];

/**
 * 유입 통계의 기기·출처 목록은 건수가 같은 줄끼리의 순서가 기존 서버에서 정해져 있지 않다(Mongo가 묶어 준 순서 그대로).
 * 비교 전에 양쪽을 건수 → 이름 순으로 다시 세운다.
 */
export const sortTies = (json) => {
  for (const key of ["devices", "sources"]) {
    const list = json?.data?.[key];
    if (Array.isArray(list)) list.sort((a, b) => b.count - a.count || (a.label < b.label ? -1 : a.label > b.label ? 1 : 0));
  }
  return json;
};

/** 비교 중에 새로 만든 표의 ID는 두 서버가 서로 다르다. 만든 차례 번호로 바꿔 놓고 비교한다. */
const maskNewTables = (json, ctx) => {
  let text = JSON.stringify(json);
  ctx.created.forEach((id, index) => {
    if (id) text = text.replaceAll(id, `new-table-${index}`);
  });
  return JSON.parse(text);
};

export const addReportCases = (add, group, S, { late = false, patched = new Set() } = {}) => {
  const get = (name, path, extra = {}) => add(group, name, "GET", path, { admin: true, ...extra });
  const variants = late ? DAY_VARIANTS.slice(0, 3) : DAY_VARIANTS;

  for (const [query, label, old] of variants) {
    get(`퍼널 · ${label}`, `/api/events/funnels${query}`, { rules: REPORT_TIMES });
    get(`추이 · ${label}`, `/api/admin/trends${query}`);
    // 36일보다 오래된 가짜 방문자 가운데에는 출처가 여럿인 브라우저가 있다. 기존 서버는 그중 아무 값이나 골라 세므로 출처 칸은 뺀다.
    get(`유입 · ${label}`, `/api/admin/audience${query}`, { prepare: sortTies, rules: old ? { "data.sources": "ignore" } : undefined });
    get(`핵심 지표 · ${label}`, `/api/admin/metrics/overview${query}`, { rules: REPORT_TIMES });
    get(`블로그 통계 · ${label}`, `/api/blog-views/stats${query}`, late ? { rules: { "data.posts.*.lastViewedAt": "time" } } : {});
  }

  const devices = late ? [""] : ["", "?device=all", "?device=desktop", "?device=mobile", "?device=tablet", "?device=desktop&device=mobile"];
  for (const query of devices) get(`랜딩 A/B 결과 ${query || "(기기 전체)"}`, `/api/admin/experiments/landing-ab${query}`, { rules: REPORT_TIMES });
  get("표 화면 A/B 결과", "/api/admin/experiments/table-ab", { rules: REPORT_TIMES });

  // 표 목록: 새 표는 ID·시각이 서로 다르고, 관리자가 고친 표는 __v가 다르다(의도한 차이).
  const listPrepare = (json, ctx) => {
    const out = maskNewTables(json, ctx);
    for (const row of Array.isArray(out?.data) ? out.data : []) if (patched.has(row.tableId)) delete row.__v;
    return out;
  };
  const listRules = { "data.*._id": "oid", "data.*.createdAt": "time", "data.*.updatedAt": "time" };
  get("표 목록", "/api/tables", late ? { prepare: listPrepare, rules: listRules } : {});

  const feedRules = late ? { prepare: maskNewTables, rules: { "data.messages.*.timestamp": "time" } } : {};
  for (const query of late ? ["", "?limit=3"] : ["", "?limit=2", "?limit=0", "?limit=abc", "?limit=1000", "?limit=-1", "?limit=1.5", "?limit=2&limit=3"]) {
    get(`대화 모아 보기 ${query}`, `/api/admin/chats${query}`, feedRules);
  }

  const inquiryRules = late ? { rules: { "data.inquiries.*.id": "oid", "data.inquiries.*._id": "oid", "data.inquiries.*.createdAt": "time" } } : {};
  for (const query of late ? ["", "?limit=3"] : ["", "?limit=2", "?limit=0", "?limit=abc", "?limit=500", "?limit=-1", "?limit=1.5", "?limit=2&limit=3"]) {
    get(`문의함 ${query}`, `/api/admin/inquiries${query}`, inquiryRules);
  }

  if (late) return;
  for (const [key, id] of Object.entries(S.tables)) get(`표 자세히 · ${TABLE_LABELS[key]}`, `/api/admin/tables/${id}`);
  for (const [key, id] of Object.entries(S.past)) get(`표 자세히 · 지난 표 ${key}`, `/api/admin/tables/${id}`);
  get("표 자세히 · 없는 표", `/api/admin/tables/${NO_SUCH_TABLE}`);
};

/** 새로 옮긴 관리자 API도 토큰 없이는 닿지 않는다. */
export const addGateCases = (add, S) => {
  const G = "관리자 문지기";
  const id = S.tables.time;
  add(G, "표 목록 · 토큰 없음", "GET", "/api/tables");
  add(G, "표 수정 · 토큰 없음", "PATCH", `/api/tables/${id}`, { body: { title: "x" } });
  add(G, "표 삭제 · 토큰 없음", "DELETE", `/api/tables/${id}`);
  add(G, "표 삭제 · 틀린 토큰", "DELETE", `/api/tables/${id}`, { headers: { "x-admin-token": "wrong-token" } });
  add(G, "퍼널 · 토큰 없음", "GET", "/api/events/funnels");
  add(G, "블로그 통계 · 틀린 토큰", "GET", "/api/blog-views/stats", { headers: { "x-admin-token": "wrong-token" } });
  add(G, "문의함 · 토큰 없음", "GET", "/api/admin/inquiries");
  add(G, "문의 상태 바꾸기 · 토큰 없음", "PATCH", `/api/admin/inquiries/${S.inquiryIds[0]}`, { body: { status: "done" } });
  add(G, "문의 지우기 · 토큰 없음", "DELETE", `/api/admin/inquiries/${S.inquiryIds[0]}`);
  add(G, "핵심 지표 · 토큰 없음", "GET", "/api/admin/metrics/overview");
  add(G, "랜딩 A/B 중단 · 토큰 없음", "POST", "/api/admin/experiments/landing-ab/stop", { body: {} });
  add(G, "표 화면 A/B 결과 · 토큰 없음", "GET", "/api/admin/experiments/table-ab");
  add(G, "관리자 모드 헤더만 있고 토큰 없음", "GET", "/api/tables", { headers: { "x-admin-mode": "true" } });
  // 새 서버가 관리자 전용으로 둔 경로 전부를 토큰 없이 두드린다. 기존 서버도 막는 경로여야 같은 답(401)이 나온다.
  for (const { method, path } of ADMIN_ROUTES) {
    add(G, `토큰 없이 ${method} ${path}`, method, `/api${path.replace(/:[A-Za-z]+/g, "x")}`, method === "GET" ? {} : { body: {} });
  }
};

/**
 * 쓰는 요청: 관리자 로그인, 이벤트, 블로그 조회, 문의, 문의함 관리, 표 수정·삭제.
 * @returns {{ patched: Set<string>, stateRules: object }} 관리자가 고친 표(__v가 의도대로 다르다)와 DB 끝 상태 비교에서 뺄 자리
 */
export const addWriteCases = (add, S) => {
  const T = S.tables;
  const P = S.past;
  const [d0] = S.week;

  // ── 관리자 로그인 ──
  const login = (name, extra) => add("관리자 로그인", name, "POST", "/api/admin/login", extra);
  login("맞는 비밀번호", { body: { password: ADMIN_PASSWORD } });
  login("틀린 비밀번호", { body: { password: "9999" } });
  login("비밀번호 없음", { body: {} });
  login("비밀번호가 빈 글자", { body: { password: "" } });
  login("비밀번호가 숫자", { body: { password: 222 } });
  login("비밀번호가 조건 객체", { body: { password: NE } });
  login("비밀번호가 목록", { body: { password: [ADMIN_PASSWORD] } });
  login("앞뒤 공백", { body: { password: ` ${ADMIN_PASSWORD} ` } });
  login("본문 없음", {});
  login("깨진 JSON", { raw: '{"password":', type: "application/json" });

  // ── 이벤트 기록 ──
  const event = (name, body, extra = {}) => add("이벤트", name, "POST", "/api/events", { body, ...extra });
  const creator = "seed-visitor-creator"; // 시간 표·날짜 표를 만든 브라우저
  event("랜딩 방문(출처·기기)", { name: "landing_view", visitorId: "run-v-01", source: "google", device: "mobile" });
  event("생성 폼 표시(랜딩)", { name: "create_view", visitorId: "run-v-01", device: "mobile", creationPath: "landing" });
  event("만들기 클릭", { name: "create_cta_click", visitorId: "run-v-01", device: "mobile", creationPath: "landing" });
  event("생성 요청(표 종류)", { name: "create_submit", visitorId: "run-v-01", device: "mobile", creationPath: "landing", tableType: "time" });
  event("생성 성공 · 만든 사람", { name: "create_success", visitorId: creator, tableId: T.time, creationPath: "landing", tableType: "time" });
  event("생성 성공 · 빠른 생성", { name: "create_success", visitorId: creator, tableId: T.date, creationPath: "quick_create", tableType: "date" });
  event("생성 성공 · 모르는 경로는 버림", { name: "create_success", visitorId: "run-v-02", tableId: T.empty, creationPath: "popup", tableType: "week" });
  event("공유 · 만든 사람", { name: "invite_share", visitorId: creator, tableId: T.time });
  event("표 열기 · 참여자", { name: "table_view", visitorId: "run-v-03", tableId: T.time, device: "desktop", tableType: "time" });
  event("표 열기 · 만든 사람 기록이 없는 표", { name: "table_view", visitorId: "run-v-03", tableId: T.empty, device: "desktop" });
  event("표 열기 · 없는 표", { name: "table_view", visitorId: "run-v-03", tableId: NO_SUCH_TABLE, device: "desktop" });
  event("표 열기 · 표 ID 없음", { name: "table_view", visitorId: "run-v-03", device: "desktop" });
  event("표 열기 · 표 ID 65자(버림)", { name: "table_view", visitorId: "run-v-03", tableId: "t".repeat(65), device: "desktop" });
  event("표 열기 · 관리자가 만든 표", { name: "table_view", visitorId: "run-v-04", tableId: T.adminMade });
  event("표 열기 · 새로 만든 표의 만든 사람", (ctx) => ({ name: "table_view", visitorId: "visitor-new-1", tableId: ctx.newTime }));
  event("표 열기 · 새로 만든 표의 참여자", (ctx) => ({ name: "table_view", visitorId: "run-v-05", tableId: ctx.newTime, uiVersion: "B" }));
  event("참여 요청", { name: "join_submit", visitorId: "run-v-03", tableId: T.time, device: "desktop", uiVersion: "A" });
  event("참여 성공 · 새 참여", { name: "join_success", visitorId: "run-v-03", tableId: T.time, device: "desktop", uiVersion: "A", joinType: "new" });
  event("참여 성공 · 다시 들어옴", { name: "join_success", visitorId: "run-v-05", tableId: T.time, joinType: "returning" });
  event("참여 성공 · 모르는 종류는 버림", { name: "join_success", visitorId: "run-v-06", tableId: T.time, joinType: "again" });
  event("참여 종류는 참여 성공에만", { name: "join_submit", visitorId: "run-v-06", tableId: T.time, joinType: "new" });
  event("저장", { name: "schedule_save", visitorId: "run-v-03", tableId: T.time, device: "desktop", uiVersion: "A" });
  event("순위 열기", { name: "ranking_open", visitorId: "run-v-03", tableId: T.time, device: "desktop", uiVersion: "C" });
  event("화면 봄 · 값 모두", { name: "ui_view", visitorId: "run-v-07", tableId: T.time, uiVersion: "A", viewId: "view-1", tabId: "tab-1", seq: 1, source: "버려지는 글자" });
  event("화면 봄 · B", { name: "ui_view", visitorId: "run-v-07", tableId: T.time, uiVersion: "B", viewId: "view-2", tabId: "tab-1", seq: 3 });
  event("화면 봄 · 화면 구간 ID 없음(저장 안 함)", { name: "ui_view", visitorId: "run-v-07", tableId: T.time, uiVersion: "A" });
  event("화면 봄 · 화면 값 틀림(저장 안 함)", { name: "ui_view", visitorId: "run-v-07", tableId: T.time, uiVersion: "C", viewId: "view-1" });
  event("화면 봄 · 표 ID 없음(저장 안 함)", { name: "ui_view", visitorId: "run-v-07", uiVersion: "A", viewId: "view-1" });
  event("화면 봄 · 구간 ID 41자(저장 안 함)", { name: "ui_view", visitorId: "run-v-07", tableId: T.time, uiVersion: "A", viewId: "v".repeat(41) });
  event("화면 봄 · 탭 ID에 특수 문자·차례 음수(그 칸만 버림)", { name: "ui_view", visitorId: "run-v-07", tableId: T.time, uiVersion: "A", viewId: "view-3", tabId: "tab 1!", seq: -1 });
  event("화면 봄 · 차례가 소수·너무 큼", { name: "ui_view", visitorId: "run-v-08", tableId: T.time, uiVersion: "B", viewId: "view-4", tabId: "tab-2", seq: 1.5 });
  event("화면 봄 · 차례 100만", { name: "ui_view", visitorId: "run-v-08", tableId: T.time, uiVersion: "B", viewId: "view-4", tabId: "tab-2", seq: 1000000 });
  event("화면 봄 · 차례 100만 1", { name: "ui_view", visitorId: "run-v-08", tableId: T.time, uiVersion: "B", viewId: "view-4", tabId: "tab-2", seq: 1000001 });
  event("화면 바꿈", { name: "ui_switch", visitorId: "run-v-07", tableId: T.time, uiVersion: "B", viewId: "view-1", tabId: "tab-1", seq: 2 });
  event("화면 바꿈 · 표 ID 없음(저장 안 함)", { name: "ui_switch", visitorId: "run-v-07", uiVersion: "B" });
  event("화면 바꿈 · 화면 값 없음(저장 안 함)", { name: "ui_switch", visitorId: "run-v-07", tableId: T.time });
  event("실험 상태 못 받음 · timeout", { name: "ab_state_fail", visitorId: "run-v-09", tableId: T.time, reason: "timeout" });
  event("실험 상태 못 받음 · 모르는 이유(저장 안 함)", { name: "ab_state_fail", visitorId: "run-v-09", tableId: T.time, reason: "offline" });
  for (const reason of ["invalid_input", "wrong_password", "rate_limited", "network", "server"]) {
    event(`참여 실패 · ${reason}`, { name: "join_fail", visitorId: "run-v-10", tableId: T.time, uiVersion: "A", reason });
  }
  event("참여 실패 · 이유 없음(저장 안 함)", { name: "join_fail", visitorId: "run-v-10", tableId: T.time, uiVersion: "A" });
  event("저장 실패 · rejected", { name: "save_fail", visitorId: "run-v-10", tableId: T.time, uiVersion: "B", reason: "rejected" });
  event("저장 실패 · 화면 값 없이", { name: "save_fail", visitorId: "run-v-10", tableId: T.time, reason: "network" });
  event("새 화면 불러오기 실패 · 다시 시도", { name: "ui_load_fail", visitorId: "run-v-11", tableId: T.time, uiVersion: "B", reason: "chunk_retry" });
  event("새 화면 불러오기 실패 · 끝내 실패", { name: "ui_load_fail", visitorId: "run-v-11", tableId: T.time, uiVersion: "B", reason: "chunk_failed" });
  event("하트 투표", { name: "ui_vote", visitorId: "run-v-07", tableId: T.time, uiVersion: "B", reason: "vote", tabId: "tab-1", seq: 4 });
  event("하트 취소", { name: "ui_vote", visitorId: "run-v-08", tableId: T.time, uiVersion: "A", reason: "cancel" });
  event("하트 투표 · 화면 값 없음(저장 안 함)", { name: "ui_vote", visitorId: "run-v-08", tableId: T.time, reason: "vote" });
  event("모르는 이벤트 이름", { name: "page_view", visitorId: "run-v-12" });
  event("이름 없음", { visitorId: "run-v-12" });
  event("이름이 조건 객체", { name: NE, visitorId: "run-v-12" });
  event("방문자 ID 없음", { name: "landing_view" });
  event("방문자 ID 빈 글자", { name: "landing_view", visitorId: "" });
  event("방문자 ID 64자", { name: "landing_view", visitorId: "v".repeat(64) });
  event("방문자 ID 65자", { name: "landing_view", visitorId: "v".repeat(65) });
  event("방문자 ID가 숫자", { name: "landing_view", visitorId: 12345 });
  event("출처 150자(100자로 자름)·모르는 기기", { name: "landing_view", visitorId: "run-v-13", source: "s".repeat(150), device: "watch" });
  event("출처가 숫자", { name: "landing_view", visitorId: "run-v-14", source: 5, device: "tablet" });
  event("생성 경로는 생성 이벤트에만", { name: "landing_view", visitorId: "run-v-14", creationPath: "landing", tableType: "time", device: "tablet" });
  event("빈 본문", {});
  event("배열 본문", undefined, { raw: "[1,2]", type: "application/json" });
  event("관리자 브라우저(적지 않음)", { name: "landing_view", visitorId: "run-v-admin" }, { headers: { "x-admin-mode": "true" } });
  event("스스로 봇이라 밝힌 요청(적지 않음)", { name: "landing_view", visitorId: "run-v-bot" }, { headers: { "user-agent": BOT_UA } });
  event("User-Agent 없음", { name: "landing_view", visitorId: "run-v-noua" }, { headers: { "user-agent": undefined } });
  event("글자 형식 본문(페이지가 사라질 때 보내는 기록)", undefined, {
    raw: JSON.stringify({ name: "ui_view", visitorId: "run-v-15", tableId: T.time, uiVersion: "A", viewId: "view-9", tabId: "tab-9", seq: 7 }), type: "text/plain",
  });
  event("글자 형식 본문 · charset 붙음", undefined, {
    raw: JSON.stringify({ name: "schedule_save", visitorId: "run-v-15", tableId: T.time, uiVersion: "A" }), type: "text/plain;charset=UTF-8",
  });
  event("글자 형식 본문 · 깨진 JSON", undefined, { raw: '{"name":"landing_view"', type: "text/plain" });
  event("글자 형식 본문 · 배열", undefined, { raw: "[1,2]", type: "text/plain" });
  event("글자 형식 본문 · 빈 본문", undefined, { raw: "", type: "text/plain" });
  event("글자 형식 본문 · 8KB 넘음", undefined, { raw: JSON.stringify({ name: "landing_view", visitorId: "run-v-big", source: "x".repeat(9000) }), type: "text/plain" });
  event("형식 없는 본문", undefined, { raw: JSON.stringify({ name: "landing_view", visitorId: "run-v-notype" }) });

  // ── 블로그 조회 ──
  const blog = (name, body, extra = {}) => add("블로그 조회", name, "POST", "/api/blog-views", { body, ...extra });
  blog("기록(출처·기기)", { slug: "when-to-meet", visitorId: "run-b-01", source: "google", device: "mobile" });
  blog("출처·기기 없이", { slug: "brand-new-post", visitorId: "run-b-02" });
  blog("같은 글 한 번 더", { slug: "brand-new-post", visitorId: "run-b-02" });
  blog("서비스에 온 적 있는 브라우저", { slug: "meeting-poll-tips", visitorId: "run-v-01", source: "naver", device: "desktop" });
  blog("모르는 기기·긴 출처", { slug: "brand-new-post", visitorId: "run-b-03", source: "s".repeat(150), device: "watch" });
  blog("출처·기기가 숫자", { slug: "brand-new-post", visitorId: "run-b-04", source: 5, device: 5 });
  blog("관리자 브라우저(적지 않음)", { slug: "when-to-meet", visitorId: "run-b-admin" }, { headers: { "x-admin-mode": "true" } });
  blog("스스로 봇이라 밝힌 요청", { slug: "when-to-meet", visitorId: "run-b-bot" }, { headers: { "user-agent": BOT_UA } });
  blog("slug 80자", { slug: "a".repeat(80), visitorId: "run-b-05" });
  blog("slug 81자", { slug: "a".repeat(81), visitorId: "run-b-05" });
  blog("slug 대문자", { slug: "When-To-Meet", visitorId: "run-b-05" });
  blog("slug가 숫자", { slug: 5, visitorId: "run-b-05" });
  blog("slug 없음", { visitorId: "run-b-05" });
  blog("slug가 조건 객체", { slug: NE, visitorId: "run-b-05" });
  blog("방문자 ID 없음", { slug: "when-to-meet" });
  blog("방문자 ID 65자", { slug: "when-to-meet", visitorId: "v".repeat(65) });
  blog("방문자 ID가 숫자", { slug: "when-to-meet", visitorId: 5 });
  blog("빈 본문", {});

  // ── 문의 ──
  const inquiry = { category: "bug", email: "someone@example.com", summary: "비교용 문의", detail: "비교 도구가 넣는 문의입니다. 열 자를 넘깁니다.", hope: "없음" };
  const ask = (name, body, extra = {}) => add("문의", name, "POST", "/api/inquiries", { body, ...extra });
  ask("모든 칸", {
    ...inquiry,
    context: { name: "민준", tableId: T.time, fromPath: `/table/${T.time}`, userAgent: "Mozilla/5.0 (test)", viewport: "390x844", timeZone: "Asia/Seoul", visitorId: "run-v-03" },
  });
  ask("필수 칸만", { category: "other", summary: "짧은 문의", detail: "열 자가 넘는 자세한 내용입니다." });
  ask("앞뒤 공백", { category: "suggestion", email: "  spaced@example.com  ", summary: "  공백 요약  ", detail: "   앞뒤 공백이 있는 자세한 내용   ", hope: "  바람  " });
  ask("이메일 빈 글자·바라는 점 빈 글자", { ...inquiry, email: "", hope: "" });
  ask("이메일 null·바라는 점 null", { ...inquiry, email: null, hope: null });
  ask("이메일 공백만", { ...inquiry, email: "   " });
  ask("브라우저 정보가 글자", { ...inquiry, context: "x" });
  ask("브라우저 정보가 너무 길거나 글자가 아님", {
    ...inquiry,
    context: { name: "가".repeat(300), tableId: 5, fromPath: "/x".repeat(400), userAgent: "u".repeat(700), viewport: {}, timeZone: null, visitorId: "v".repeat(100), extra: "x" },
  });
  ask("브라우저 정보가 빈 객체", { ...inquiry, context: {} });
  ask("함정 칸을 채운 요청(봇, 적지 않음)", { ...inquiry, website: "http://spam.example" });
  ask("관리자 브라우저(적지 않음)", inquiry, { headers: { "x-admin-mode": "true" } });
  ask("요약 100자", { ...inquiry, summary: "가".repeat(100) });
  ask("자세한 내용 2000자", { ...inquiry, detail: "나".repeat(2000) });
  ask("바라는 점 1000자", { ...inquiry, hope: "다".repeat(1000) });
  ask("유형 없음", { ...inquiry, category: undefined });
  ask("모르는 유형", { ...inquiry, category: "spam" });
  ask("유형이 조건 객체", { ...inquiry, category: NE });
  ask("이메일 형식 틀림", { ...inquiry, email: "not-an-email" });
  ask("이메일이 숫자", { ...inquiry, email: 5 });
  ask("이메일 255자", { ...inquiry, email: `${"a".repeat(243)}@example.com` });
  ask("요약 없음", { ...inquiry, summary: "" });
  ask("요약 공백만", { ...inquiry, summary: "   " });
  ask("요약 101자", { ...inquiry, summary: "가".repeat(101) });
  ask("요약이 숫자", { ...inquiry, summary: 5 });
  ask("자세한 내용 9자", { ...inquiry, detail: "가".repeat(9) });
  ask("자세한 내용 2001자", { ...inquiry, detail: "나".repeat(2001) });
  ask("자세한 내용 없음", { ...inquiry, detail: undefined });
  ask("바라는 점 1001자", { ...inquiry, hope: "다".repeat(1001) });
  ask("바라는 점이 숫자", { ...inquiry, hope: 5 });
  ask("빈 본문", {});

  // ── 문의함 관리 ──
  const I = S.inquiryIds;
  const box = (name, method, id, extra = {}) =>
    add("문의함", name, method, typeof id === "function" ? (ctx) => `/api/admin/inquiries/${id(ctx)}` : `/api/admin/inquiries/${id}`, { admin: true, ...extra });
  const listed = { "data.inquiries.*.id": "oid", "data.inquiries.*._id": "oid", "data.inquiries.*.createdAt": "time" };
  add("문의함", "목록 · 새 문의가 들어온 뒤", "GET", "/api/admin/inquiries", {
    admin: true, rules: listed,
    capture: (res, ctx) => { ctx.newInquiry = res.json?.data?.inquiries?.[0]?.id ?? res.json?.data?.inquiries?.[0]?._id; },
  });
  box("상태 바꾸기 · 완료", "PATCH", I[0], { body: { status: "done" } });
  box("상태 바꾸기 · 상태 없던 옛 문의를 보류로", "PATCH", I[2], { body: { status: "onHold" } });
  box("상태 바꾸기 · 같은 상태로", "PATCH", I[1], { body: { status: "planned" } });
  box("상태 바꾸기 · 대문자 ID", "PATCH", I[3].toUpperCase(), { body: { status: "ignored" } });
  box("상태 바꾸기 · 새로 들어온 문의", "PATCH", (ctx) => ctx.newInquiry, { body: { status: "planned" }, rules: { "data.id": "oid", "data._id": "oid" } });
  box("상태 바꾸기 · 모르는 상태", "PATCH", I[1], { body: { status: "wip" } });
  box("상태 바꾸기 · 상태 없음", "PATCH", I[1], { body: {} });
  box("상태 바꾸기 · 상태가 조건 객체", "PATCH", I[1], { body: { status: NE } });
  box("상태 바꾸기 · ID 형식 틀림", "PATCH", "not-an-id", { body: { status: "done" } });
  box("상태 바꾸기 · 없는 문의", "PATCH", "a".repeat(24), { body: { status: "done" } });
  box("지우기", "DELETE", I[4]);
  box("지우기 · 이미 지운 문의", "DELETE", I[4]);
  box("지우기 · ID 형식 틀림", "DELETE", "not-an-id");
  box("지우기 · 없는 문의", "DELETE", "b".repeat(24));
  box("상태 바꾸기 · 지운 문의", "PATCH", I[4], { body: { status: "done" } });
  add("문의함", "목록 · 바꾸고 지운 뒤", "GET", "/api/admin/inquiries", { admin: true, rules: listed });

  // ── 표 관리(관리자): 수정·삭제 ──
  // 의도한 차이: 새 서버는 수정할 때마다 __v를 1 올린다(기존 서버는 받은 값으로 덮어쓴다). 그래서 __v는 비교에서 뺀다.
  const M = "표 관리";
  const patched = new Set();
  const changed = { "data.__v": "ignore", "data.updatedAt": "time" };
  const patch = (name, id, body, extra = {}) => {
    patched.add(id);
    add(M, name, "PATCH", `/api/tables/${id}`, { admin: true, body, rules: changed, ...extra });
  };
  const look = (label, id) => {
    add(M, `표 정보 · ${label}`, "GET", `/api/tables/${id}`, { rules: changed });
    add(M, `표 자세히 · ${label}`, "GET", `/api/admin/tables/${id}`, { admin: true, rules: { "data.table.__v": "ignore", "data.table.updatedAt": "time", "data.__v": "ignore", "data.updatedAt": "time" } });
  };
  // 관리자 화면은 목록에서 받은 줄을 통째로 되보낸다(_id·tableId·시각·__v·participantCount까지).
  add(M, "표 목록(수정 화면이 쓰는 줄을 받아 둠)", "GET", "/api/tables", {
    admin: true,
    prepare: (json, ctx) => {
      const text = JSON.stringify(json);
      return JSON.parse(ctx.created.reduce((out, id, index) => (id ? out.replaceAll(id, `new-table-${index}`) : out), text));
    },
    rules: { "data.*._id": "oid", "data.*.createdAt": "time", "data.*.updatedAt": "time" },
    capture: (res, ctx) => { ctx.listRow = (res.json?.data || []).find((row) => row.tableId === P.pH); },
  });
  patched.add(P.pH);
  add(M, "제목 수정 · 목록의 줄을 통째로 되보냄", "PATCH", `/api/tables/${P.pH}`, { admin: true, body: (ctx) => ({ ...ctx.listRow, title: "관리자가 고친 제목" }), rules: changed });
  look("제목 고친 표", P.pH);
  patch("제목만", P.pE, { title: "제목만 고친 표" });
  patch("날짜 바꿈(장부에 모양 바뀜 표시)", P.pE, { dates: [d0, "2026-01-07"] });
  look("날짜 바꾼 표", P.pE);
  patch("시작·끝 시각 바꿈", P.pB, { startHour: "10:00", endHour: "16:00" });
  patch("시작 시각만 바꿈", P.pB, { startHour: "10:30" });
  patch("금지 칸 바꿈", P.pA, { banedCells: [] });
  patch("같은 값으로 수정(바뀐 것 없음)", P.pA, { banedCells: [] });
  patch("빈 본문", P.pA, {});
  patch("날짜 투표 표의 날짜 바꿈", P.pC, { dates: [d0] });
  patch("날짜 투표 표에 빈 시각을 보냄(그대로 날짜 표)", P.pC, { startHour: "", endHour: null });
  patch("장부 없는 표 수정", P.pK, { title: "장부 없는 표 수정" });
  patch("기준값 없는 옛 표 수정", P.pJ, { dates: [d0] });
  patch("관리자가 만든 표 수정", T.adminMade, { title: "관리자 표 수정" });
  patch("모르는 칸은 버림", P.pK, { title: "모르는 칸", color: "red", participantCount: 99 });
  for (const [label, id] of [["시각 바꾼 표", P.pB], ["금지 칸 바꾼 표", P.pA], ["날짜 표", P.pC], ["장부 없는 표", P.pK], ["옛 표", P.pJ]]) look(label, id);
  const refuse = (name, id, body) => add(M, name, "PATCH", `/api/tables/${id}`, { admin: true, body });
  refuse("시간 표를 날짜 표로 바꾸려 함", P.pG, { startHour: "", endHour: "" });
  refuse("시작 시각만 비움", P.pG, { startHour: "" });
  refuse("끝 시각만 null", P.pG, { endHour: null });
  refuse("날짜 표에 시각을 넣으려 함", P.pC, { startHour: "09:00", endHour: "18:00" });
  refuse("날짜 표에 시작 시각만", T.date, { startHour: "09:00" });
  refuse("DB 갱신 연산자", P.pG, { $unset: { startHour: "" } });
  refuse("없는 표", NO_SUCH_TABLE, { title: "x" });
  add(M, "제목이 숫자", "PATCH", `/api/tables/${P.pG}`, {
    admin: true, body: { title: 5 },
    intended: '기존 서버는 숫자를 글자 "5"로 바꿔 저장했다. 새 서버는 400 "요청 형식이 올바르지 않습니다."로 답하고 저장하지 않는다.',
  });
  add(M, "날짜가 글자", "PATCH", `/api/tables/${P.pG}`, {
    admin: true, body: { dates: "2026-01-01" },
    intended: "기존 서버는 글자 하나를 목록으로 바꿔 저장했다. 새 서버는 400으로 답하고 저장하지 않는다.",
  });
  add(M, "표 ID를 바꾸려 함", "PATCH", `/api/tables/${P.pG}`, {
    admin: true, body: { tableId: "renamed-by-admin" },
    intended: "기존 서버는 표 ID를 바꿔 버려(참여자·대화가 옛 ID에 남아 표가 비어 보인다) 링크가 끊겼다. 새 서버는 400으로 답하고 바꾸지 않는다.",
  });

  const remove = (name, id) => add(M, name, "DELETE", `/api/tables/${id}`, { admin: true });
  remove("삭제 · 참여자·대화·집계가 있는 표", T.special);
  remove("삭제 · 이미 지운 표", T.special);
  remove("삭제 · 처음부터 지난 표", P.pM);
  remove("삭제 · 기준값 없는 옛 표(취소한 사람 기록은 없음)", P.pO);
  remove("삭제 · 취소한 사람이 있는 지난 표", P.pD);
  remove("삭제 · 없는 표", NO_SUCH_TABLE);
  add(M, "표 정보 · 지운 표", "GET", `/api/tables/${T.special}`);
  add(M, "참여자 목록 · 지운 표", "GET", `/api/users?tableId=${T.special}`);
  add(M, "저장된 집계 · 지운 표", "GET", `/api/schedules?tableId=${T.special}`);
  add(M, "대화 · 지운 표", "GET", `/api/chats?tableId=${T.special}`);
  add(M, "표 자세히 · 지운 표", "GET", `/api/admin/tables/${T.special}`, { admin: true });
  add(M, "지운 표에 참여", "POST", "/api/users", { body: { tableId: T.special, name: "늦은사람", password: "1234" } });
  add(M, "지운 표의 이벤트(구분은 unknown)", "POST", "/api/events", { body: { name: "table_view", visitorId: "run-v-16", tableId: P.pD } });

  const stateRules = Object.fromEntries([...patched].map((id) => [`tables.${id}.version`, "ignore"]));
  return { patched, stateRules };
};

/** 맨 끝: 실험 두 개를 중단하고 결과를 한 번 더 본다. */
export const addStopCases = (add) => {
  const G = "실험 중단";
  const report = (name, path) => add(G, name, "GET", path, { admin: true, rules: REPORT_TIMES });
  add(G, "표 화면 A/B 중단(40일 전부터 진행)", "POST", "/api/admin/experiments/table-ab/stop", { admin: true, body: {}, rules: { "data.startedAt": "time", "data.stoppedAt": "time" } });
  report("표 화면 A/B 결과 · 중단 뒤", "/api/admin/experiments/table-ab");
  add(G, "표 화면 A/B 상태 · 중단 뒤", "GET", "/api/experiments/table-ab", { rules: { "data.startedAt": "time", "data.stoppedAt": "time" } });
  add(G, "랜딩 A/B 중단", "POST", "/api/admin/experiments/landing-ab/stop", { admin: true, body: {}, rules: REPORT_TIMES });
  add(G, "랜딩 A/B 중단 · 이미 중단해 409", "POST", "/api/admin/experiments/landing-ab/stop", { admin: true, body: {}, rules: REPORT_TIMES });
  report("랜딩 A/B 결과 · 중단 뒤", "/api/admin/experiments/landing-ab");
  report("랜딩 A/B 결과 · 중단 뒤 모바일", "/api/admin/experiments/landing-ab?device=mobile");
};
