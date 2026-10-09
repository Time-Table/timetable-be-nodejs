const test = require("node:test");
const assert = require("node:assert/strict");

process.env.ADMIN_TOKEN = "test-admin-token";

const Event = require("../models/Event");
const Table = require("../models/Table");
const User = require("../models/User");
const { assembleOverview, getOverview, periodOf } = require("../services/metricsService");
const { startTestServer } = require("./helpers/testApp");

// 핵심 유저 지표(2026-10-09, 하네스 specs/metrics.md).
// 기준 시각: 2026-10-30 12:00 KST. 7일 기간 = 10-24 00:00 ~ 10-30 12:00 KST, 직전 = 10-17 ~ 10-23.
const now = new Date("2026-10-30T03:00:00Z");
const kst = (text) => new Date(`${text}+09:00`);
const H = 60 * 60 * 1000;

test("기간: 오늘을 포함한 최근 N일(한국시간 자정 기준), 0이면 전체·직전 기간 없음", () => {
  const p = periodOf(7, now);
  assert.equal(p.startAt.toISOString(), kst("2026-10-24T00:00:00").toISOString());
  assert.equal(p.previous.startAt.toISOString(), kst("2026-10-17T00:00:00").toISOString());
  assert.equal(+p.previous.endAt, +p.startAt - 1);
  assert.deepEqual(periodOf(0, now), { span: 0, startAt: null, endAt: now, previous: null });
});

const fixture = () => {
  const tables = [
    // 시간 표, 마감 10-25 20:00(기간 안). 4명 등록, 3명 입력, 셋 모두 되는 칸 있음.
    { tableId: "T1", dates: ["2026-10-25"], startHour: "18:00", endHour: "20:00", banedCells: [],
      createdAt: kst("2026-10-24T10:00:00"), creatorVisitorId: "c1", activationSnapshot: { excludedReason: null } },
    // 날짜 투표 표, 마감 10-27 24:00(기간 안). 2명 등록·입력, 겹치는 날 없음.
    { tableId: "D1", dates: ["2026-10-26", "2026-10-27"],
      createdAt: kst("2026-10-24T12:00:00"), creatorVisitorId: "c1", activationSnapshot: { excludedReason: null } },
    // 관리자 표(어디에도 세지 않음)
    { tableId: "ADM", dates: ["2026-10-25"], startHour: "09:00", endHour: "10:00",
      createdAt: kst("2026-10-24T09:00:00"), activationSnapshot: { excludedReason: "admin" } },
    // 직전 기간에 만든 표(c2). 생성 + 7일 = 10-26 → 지금 기간에 초대 도달 판정. 마감 10-20(직전 기간).
    { tableId: "P1", dates: ["2026-10-20"], startHour: "09:00", endHour: "10:00",
      createdAt: kst("2026-10-19T09:00:00"), creatorVisitorId: "c2", activationSnapshot: { excludedReason: null } },
    // 만든 브라우저가 없는 옛 표(초대 도달 판정 불가). 지금 기간에 생성.
    { tableId: "OLD", dates: ["2026-11-20"], startHour: "09:00", endHour: "10:00", createdAt: kst("2026-10-28T09:00:00") },
    // c2가 그 전(9월)에도 만든 표 → c2는 다시 온 생성자. 지금 기간에 c2가 또 만든 표.
    { tableId: "S1", dates: ["2026-09-10"], startHour: "09:00", endHour: "10:00", createdAt: kst("2026-09-01T09:00:00"), creatorVisitorId: "c2" },
    { tableId: "N1", dates: ["2026-11-30"], createdAt: kst("2026-10-29T09:00:00"), creatorVisitorId: "c2" },
  ];
  const u = (tableId, name, createdAt, availableTimes) => ({ tableId, name, createdAt: kst(createdAt), availableTimes });
  const users = [
    u("T1", "가", "2026-10-24T11:00:00", ["2026-10-25-18:00", "2026-10-25-18:30"]),
    u("T1", "나", "2026-10-24T13:00:00", ["2026-10-25-18:30", "2026-10-25-19:00"]),
    u("T1", "다", "2026-10-24T16:00:00", ["2026-10-25-18:30"]),
    u("T1", "라", "2026-10-24T17:00:00", []),
    // 마감 뒤 등록은 세지 않는다
    u("T1", "마", "2026-10-26T09:00:00", ["2026-10-25-18:30"]),
    u("D1", "가", "2026-10-24T13:00:00", ["2026-10-26"]),
    u("D1", "나", "2026-10-24T14:00:00", ["2026-10-27", "2026-10-30"]),
    u("ADM", "가", "2026-10-24T10:00:00", ["2026-10-25-09:00"]),
    u("ADM", "나", "2026-10-24T10:00:00", ["2026-10-25-09:00"]),
    u("ADM", "다", "2026-10-24T10:00:00", ["2026-10-25-09:00"]),
    u("P1", "가", "2026-10-19T10:00:00", ["2026-10-20-09:00"]),
  ];
  const e = (name, visitorId, createdAt, extra = {}) => ({ name, visitorId, createdAt: kst(createdAt), ...extra });
  const events = [
    // 출처: v1(naver, 생성함), v2(naver), v3(direct, 생성함)
    e("landing_view", "v1", "2026-10-25T10:00:00", { source: "naver" }),
    e("create_success", "v1", "2026-10-25T10:05:00", { tableId: "X" }),
    e("landing_view", "v2", "2026-10-25T11:00:00", { source: "naver" }),
    e("landing_view", "v3", "2026-10-26T11:00:00", { source: "direct" }),
    e("create_success", "v3", "2026-10-26T11:05:00", { tableId: "Y" }),
    // 직전 기간 랜딩은 출처 집계에 안 들어간다
    e("landing_view", "v9", "2026-10-20T11:00:00", { source: "google" }),
    // 초대 도달: T1은 다른 브라우저가 엶, D1은 만든 사람만 엶, P1은 생성 9일 뒤에야 다른 사람(7일 밖)
    e("table_view", "c1", "2026-10-24T10:30:00", { tableId: "T1" }),
    e("table_view", "p1", "2026-10-24T11:00:00", { tableId: "T1" }),
    e("table_view", "c1", "2026-10-24T12:30:00", { tableId: "D1" }),
    e("table_view", "p9", "2026-10-28T09:00:00", { tableId: "P1" }),
    // N1(진행 중)은 이미 도달
    e("join_submit", "p2", "2026-10-29T10:00:00", { tableId: "N1" }),
    // 실패: 참여 시도 4번(N1의 p2 포함) 중 서버 실패 1·입력 오류 1, 저장 3번 성공 + 실패 1, 조각 다시 받기 1
    e("join_submit", "p1", "2026-10-24T11:01:00", { tableId: "T1" }),
    e("join_submit", "p3", "2026-10-25T11:01:00", { tableId: "T1" }),
    e("join_submit", "p4", "2026-10-25T11:02:00", { tableId: "T1" }),
    e("join_fail", "p3", "2026-10-25T11:01:10", { tableId: "T1", reason: "server" }),
    e("join_fail", "p4", "2026-10-25T11:02:10", { tableId: "T1", reason: "invalid_input" }),
    e("schedule_save", "p1", "2026-10-24T11:05:00", { tableId: "T1" }),
    e("schedule_save", "p3", "2026-10-25T11:05:00", { tableId: "T1" }),
    e("schedule_save", "p4", "2026-10-25T11:06:00", { tableId: "T1" }),
    e("save_fail", "p4", "2026-10-25T11:05:30", { tableId: "T1", reason: "network" }),
    e("ui_load_fail", "p4", "2026-10-25T11:00:00", { tableId: "D1", reason: "chunk_retry" }),
    // 직전 기간 실패
    e("join_submit", "q1", "2026-10-19T10:00:00", { tableId: "Z9" }),
    e("join_fail", "q1", "2026-10-19T10:00:10", { tableId: "Z9", reason: "network" }),
  ];
  const visitorDates = new Map([
    ["r1", ["2026-10-02", "2026-10-05", "2026-10-25"]], // 첫날 10-02: 지금 기간 밖
    ["r2", ["2026-10-24", "2026-10-29"]], // 첫날 지금 기간 안, 7일 창이 안 끝남
    ["r3", ["2026-10-25"]],
    ["r4", ["2026-10-20", "2026-10-24"]], // 직전 기간 방문자, 지금도 옴
  ]);
  return { tables, users, events, visitorDates };
};

test("핵심 지표: 활동·만든 사람·초대 도달·표 단위 결과·실패를 정의대로 센다", () => {
  const report = assembleOverview({ days: 7, now, ...fixture(), eventsSince: "2026-08-01" });
  assert.equal(report.days, 7);
  assert.equal(report.startDate, "2026-10-24");
  assert.equal(report.endDate, "2026-10-30");
  assert.equal(report.eventsSince, "2026-08-01");
  const cur = report.current;

  // 방문 브라우저: 지금 기간에 기록이 있는 r1·r2·r3·r4
  assert.equal(cur.activity.visitors, 4);
  // 만든 표: T1·D1·OLD·N1(관리자 표 ADM 제외), 날짜 투표 D1·N1
  assert.deepEqual(cur.activity.tables, { total: 4, time: 2, date: 2, dateRate: 50 });

  // 만든 사람: c1(2개) c2(1개, 9월에도 만듦). OLD는 만든 브라우저 모름.
  assert.deepEqual(cur.creators, { tables: 4, knownTables: 3, creators: 2, repeat: 1, repeatRate: 50, returning: 1, returningRate: 50 });

  // 초대 도달: 판정 시각(생성 + 7일)이 지금 기간 안 = P1(10-26)만. P1은 7일 안에 다른 사람이 안 옴.
  // 진행 중: T1·D1·N1(판정 전), 그중 T1·N1 도달. OLD·ADM은 만든 브라우저가 없어 빠짐.
  assert.deepEqual(cur.invite, { judged: 1, reached: 0, rate: 0, ongoing: 3, ongoingReached: 2 });

  // 표 단위: 마감이 기간 안에 끝난 T1(시간)·D1(날짜). T1은 4명 등록(마감 뒤 1명 제외) → 3인 달성.
  const o = cur.outcomes;
  assert.equal(o.ended, 2);
  assert.equal(o.achieved, 1);
  assert.equal(o.rate, 50);
  assert.deepEqual(o.byType, { time: { ended: 1, achieved: 1, rate: 100 }, date: { ended: 1, achieved: 0, rate: 0 } });
  // 세 번째 이름(다) 등록 = 생성 6시간 뒤
  assert.deepEqual(o.timeTo3, { tables: 1, medianHours: 6 });
  // 입력: T1 4명 중 3명, D1 2명 중 2명(후보 아닌 10-30은 무시)
  assert.deepEqual(o.input, { registered: 6, withInput: 5, rate: 83.3 });
  // 공통: T1(18:30 모두 됨) 예, D1(겹침 없음) 아니오
  assert.deepEqual(o.common, { tables: 2, withCommon: 1, rate: 50 });

  const f = cur.failures;
  assert.deepEqual(f.join, { submits: 4, failed: 1, rate: 25, invalidInput: 1 });
  assert.deepEqual(f.save, { attempts: 4, failed: 1, rate: 25 });
  assert.deepEqual(f.load, { retried: 1, failed: 0 });
  assert.equal(f.rate, 25);

  // 직전 기간: P1이 마감(10-20) → 1명 등록이라 미달성. 실패는 참여 1건 중 1건.
  const prev = report.previous;
  assert.equal(prev.outcomes.ended, 1);
  assert.equal(prev.outcomes.achieved, 0);
  assert.deepEqual(prev.failures.join, { submits: 1, failed: 1, rate: 100, invalidInput: 0 });
  assert.equal(prev.invite.ongoing, 0, "직전 기간에는 진행 중을 세지 않는다");
  assert.equal(prev.activity.visitors, 1, "직전 기간 방문 r4");

  // 출처: naver 2명 중 1명 생성, direct 1명 중 1명
  assert.deepEqual(report.sources, [
    { label: "naver", visitors: 2, converted: 1, rate: 50 },
    { label: "direct", visitors: 1, converted: 1, rate: 100 },
  ]);

  // 재방문: 첫날이 기간 안 = r2(10-24)·r3(10-25). 7일 창이 다 지난 사람은 없음(10-24 + 7 = 10-31 > 10-30).
  assert.equal(report.retention.cohort, 2);
  assert.deepEqual(report.retention.d7, { eligible: 0, returned: 0, rate: null });
});

test("재방문: 창이 끝난 브라우저만 분모에 넣고, 창 안의 다른 날 기록을 센다", () => {
  const visitorDates = new Map([
    ["a", ["2026-09-01", "2026-09-05"]], // 7일 안 재방문
    ["b", ["2026-09-01", "2026-09-20"]], // 28일 안, 7일 밖
    ["c", ["2026-09-01"]],
    ["d", ["2026-10-25"]], // 창이 안 끝남
  ]);
  const report = assembleOverview({ days: 0, now, tables: [], users: [], events: [], visitorDates });
  assert.equal(report.previous, null);
  assert.equal(report.retention.cohort, 4);
  assert.deepEqual(report.retention.d7, { eligible: 3, returned: 1, rate: 33.3 });
  assert.deepEqual(report.retention.d28, { eligible: 3, returned: 2, rate: 66.7 });
  assert.equal(report.current.creators.returning, null, "전체 기간에는 '기간 전' 생성자가 없다");
});

test("출처는 상위 8개와 나머지 묶음(실제 출처 이름과 겹치지 않음)으로 나눈다", () => {
  const events = [];
  for (let i = 0; i < 10; i += 1) {
    for (let j = 0; j <= i; j += 1) {
      events.push({ name: "landing_view", visitorId: `s${i}-${j}`, source: `src${i}`, createdAt: kst("2026-10-29T10:00:00") });
    }
  }
  const report = assembleOverview({ days: 7, now, tables: [], users: [], events, visitorDates: new Map() });
  assert.equal(report.sources.length, 9);
  assert.equal(report.sources[0].label, "src9");
  assert.deepEqual(report.sources[8], { label: "그 밖 2곳", rest: true, visitors: 3, converted: 0, rate: 0 });
  // 실제 출처가 "기타"여도 묶음과 겹치지 않는다(Codex 1차 지적).
  const withEtc = assembleOverview({ days: 7, now, tables: [], users: [], visitorDates: new Map(),
    events: [...events, ...Array.from({ length: 20 }, (_, i) => ({ name: "landing_view", visitorId: `e${i}`, source: "기타", createdAt: kst("2026-10-29T10:00:00") }))] });
  const labels = withEtc.sources.map((s) => s.label);
  assert.equal(new Set(labels).size, labels.length);
  assert.equal(withEtc.sources[0].label, "기타");
});

test("출처는 시간순 첫 랜딩 기록, 초대 도달은 표가 생긴 뒤 기록만 센다", () => {
  const events = [
    { name: "landing_view", visitorId: "v", source: "later", createdAt: kst("2026-10-29T12:00:00") },
    { name: "landing_view", visitorId: "v", source: "first", createdAt: kst("2026-10-29T10:00:00") },
    { name: "table_view", visitorId: "x", tableId: "R1", createdAt: kst("2026-10-20T08:00:00") },
  ];
  const tables = [{ tableId: "R1", dates: ["2026-10-30"], createdAt: kst("2026-10-20T09:00:00"), creatorVisitorId: "c" }];
  const forward = assembleOverview({ days: 7, now, tables, users: [], events, visitorDates: new Map() });
  const backward = assembleOverview({ days: 7, now, tables, users: [], events: [...events].reverse(), visitorDates: new Map() });
  assert.deepEqual(forward.sources.map((s) => s.label), ["first"]);
  assert.deepEqual(backward.sources.map((s) => s.label), ["first"]);
  // R1: 판정 시각 10-27 09:00(기간 안). 생성 전 조회 하나뿐이라 미도달.
  assert.deepEqual([forward.current.invite.judged, forward.current.invite.reached], [1, 0]);
});

test("다시 온 생성자는 기간 전 관리자 표를 세지 않는다", () => {
  const tables = [
    { tableId: "A0", dates: ["2026-09-10"], createdAt: kst("2026-09-01T00:00:00"), creatorVisitorId: "c9", activationSnapshot: { excludedReason: "admin" } },
    { tableId: "A1", dates: ["2026-11-10"], createdAt: kst("2026-10-28T00:00:00"), creatorVisitorId: "c9", activationSnapshot: { excludedReason: null } },
  ];
  const report = assembleOverview({ days: 7, now, tables, users: [], events: [], visitorDates: new Map() });
  assert.equal(report.current.creators.creators, 1);
  assert.equal(report.current.creators.returning, 0);
});

test("응답에 이름·브라우저 ID·표 ID가 없다", () => {
  const data = fixture();
  const text = JSON.stringify(assembleOverview({ days: 7, now, ...data }));
  for (const secret of ["T1", "D1", "P1", "c1", "c2", "v1", "p1", "r2", "가", "나"]) {
    assert.ok(!text.includes(`"${secret}"`), `${secret}가 응답에 없어야 한다`);
  }
});

const chain = (value, methods) => {
  const obj = {};
  for (const m of methods) obj[m] = () => obj;
  obj.lean = async () => value;
  return obj;
};

test("getOverview는 직전 기간 - 7일부터 기록을 읽고, 마감된 표의 참여자만 비밀번호 없이 읽는다", async (t) => {
  const data = fixture();
  const finds = [];
  t.mock.method(Table, "find", () => chain(data.tables, ["select", "maxTimeMS"]));
  t.mock.method(Event, "find", (filter) => { finds.push(filter); return chain(data.events, ["select", "maxTimeMS"]); });
  t.mock.method(Event, "aggregate", () => ({ option: async () => [...data.visitorDates].map(([_id, dates]) => ({ _id, dates })) }));
  t.mock.method(Event, "findOne", () => ({ sort: () => ({ select: () => ({ lean: async () => ({ date: "2026-08-01" }) }) }) }));
  let userFilter = null;
  let userFields = null;
  t.mock.method(User, "find", (filter) => {
    userFilter = filter;
    const obj = { select: (fields) => { userFields = fields; return obj; }, maxTimeMS: () => obj, lean: async () => data.users };
    return obj;
  });
  const report = await getOverview(7, now);
  assert.equal(finds[0].createdAt.$gte.toISOString(), kst("2026-10-10T00:00:00").toISOString());
  // 마감이 직전 기간 시작(10-17) 뒤이고 지금 전인 표만. S1(9월 마감)·OLD·N1(마감 전)은 읽지 않는다.
  assert.deepEqual([...userFilter.tableId.$in].sort(), ["ADM", "D1", "P1", "T1"]);
  assert.ok(!userFields.includes("password"));
  assert.equal(report.current.outcomes.ended, 2);
  assert.equal(report.eventsSince, "2026-08-01");
});

test("GET /api/admin/metrics/overview는 관리자만, days를 정수로 넘긴다", async (t) => {
  const metricsService = require("../services/metricsService");
  const calls = [];
  t.mock.method(metricsService, "getOverview", async (days) => { calls.push(days); return { days }; });
  const { base, close } = await startTestServer();
  try {
    const anonymous = await fetch(`${base}/api/admin/metrics/overview?days=7`);
    assert.equal(anonymous.status, 401);
    const ok = await fetch(`${base}/api/admin/metrics/overview?days=30`, { headers: { "X-Admin-Token": "test-admin-token" } });
    assert.equal(ok.status, 200);
    assert.deepEqual(await ok.json(), { success: true, data: { days: 30 } });
    await fetch(`${base}/api/admin/metrics/overview?days=abc`, { headers: { "X-Admin-Token": "test-admin-token" } });
    await fetch(`${base}/api/admin/metrics/overview`, { headers: { "X-Admin-Token": "test-admin-token" } });
    assert.deepEqual(calls, [30, 0, 0]);
  } finally {
    await close();
  }
});
