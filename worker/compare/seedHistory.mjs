/**
 * 지난 날짜의 가짜 데이터. 관리자 보고서(퍼널·추이·유입·핵심 지표·랜딩 A/B·표 화면 A/B·블로그 통계·문의함)는
 * "며칠 전에 생긴 표와 기록"을 읽는데 API로는 지난 시각을 만들 수 없어서 Mongo에 직접 넣는다.
 * 사람 이름·내용은 전부 지어낸 것이다. 돌릴 때마다 같은 모양이 나오게 정해진 난수를 쓴다.
 *
 * 같은 값이 겹쳐 순서가 정해지지 않는 일을 피하려고 기록 시각은 전부 서로 다른 밀리초로 만든다.
 */
import path from "node:path";
import crypto from "node:crypto";
import { BE_DIR, beRequire } from "./lib/servers.mjs";

const KST_MS = 9 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
const MINUTE = 60 * 1000;

const randomOf = (seedValue) => {
  let a = seedValue >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
};

export const seedHistory = async () => {
  const model = (name) => beRequire(path.join(BE_DIR, "models", name));
  const { createSnapshot, participantKey } = beRequire(path.join(BE_DIR, "utils/activationDefinition"));
  const [Table, User, DeletedUser, TableActivation, Event, BlogView, Inquiry] =
    ["Table", "User", "DeletedUser", "TableActivation", "Event", "BlogView", "Inquiry"].map(model);

  const now = Date.now();
  const random = randomOf(20261213);
  const pick = (list) => list[Math.floor(random() * list.length)];
  const kstDayOf = (ms) => new Date(ms + KST_MS).toISOString().slice(0, 10);
  const today = kstDayOf(now);
  /** 오늘에서 offset일 떨어진 한국 날짜 */
  const day = (offset) => kstDayOf(Date.parse(`${today}T00:00:00Z`) - KST_MS + offset * DAY_MS + 12 * 60 * MINUTE);
  /** 그 한국 날짜의 minute분째 시각(ms) */
  const at = (offset, minute) => Date.parse(`${day(offset)}T00:00:00+09:00`) + minute * MINUTE;
  let serial = 0;
  /** 겹치지 않는 시각: 분 단위 시각에 차례 번호(ms)를 더한다. 지금보다 뒤로 가지 않게 5분 전에서 자른다. */
  const unique = (ms) => {
    serial += 1;
    return new Date(Math.min(ms, now - 5 * MINUTE) + (serial % 50000));
  };
  const cells = (date, fromMinute, toMinute) => {
    const out = [];
    for (let m = fromMinute; m + 30 <= toMinute; m += 30) {
      out.push(`${date}-${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`);
    }
    return out;
  };

  // ── 지난 표: [이름표, 만든 날(며칠 전), 표 모양, 만든 브라우저, 선택] ──
  const tableDocs = [];
  const userDocs = [];
  const ledgerDocs = [];
  const past = {};
  const shapes = {};
  const addTable = (key, title, createdOffset, shape, { creator, admin = false, noSnapshot = false, noLedger = false, noTimes = false, ledger = {} } = {}) => {
    const tableId = crypto.randomUUID();
    const createdAt = unique(at(createdOffset, 10 * 60));
    const snapshot = noSnapshot ? null : createSnapshot(shape, createdAt, admin);
    const doc = { title, tableId, dates: shape.dates, banedCells: shape.banedCells || [], __v: 0 };
    if (shape.startHour) Object.assign(doc, { startHour: shape.startHour, endHour: shape.endHour });
    if (creator && !admin) doc.creatorVisitorId = creator;
    if (snapshot) doc.activationSnapshot = snapshot;
    if (!noTimes) Object.assign(doc, { createdAt, updatedAt: createdAt });
    tableDocs.push(doc);
    if (snapshot && !noLedger) ledgerDocs.push({ _id: tableId, ...snapshot, participants: [], scheduleChanged: false, incomplete: false, __v: 0, ...ledger });
    past[key] = tableId;
    shapes[key] = { tableId, createdAt: +createdAt, snapshot, shape, deadlineAt: snapshot?.deadlineAt ? +snapshot.deadlineAt : null };
    return tableId;
  };
  /** 참여자. registeredAt: 등록 시각(ms). 장부에는 유효한 칸을 저장한 가장 이른 3명만 남긴다. */
  const addUser = (key, name, registeredAt, availableTimes, { inLedger = true } = {}) => {
    const createdAt = unique(registeredAt);
    userDocs.push({ tableId: past[key], name, password: "$2b$10$seedseedseedseedseedse.seedseedseedseedseedseedseedsee", availableTimes, createdAt, updatedAt: createdAt, __v: 0 });
    const info = shapes[key];
    const ledger = ledgerDocs.find((doc) => doc._id === past[key]);
    if (inLedger && ledger && availableTimes.length && info.deadlineAt && +createdAt <= info.deadlineAt && ledger.participants.length < 3) {
      ledger.participants.push({ key: participantKey(info.snapshot, name), firstSavedAt: createdAt });
    }
  };

  // A: 30일 전에 만들고 28일 전에 마감. 4명 등록(3명 칸 입력, 모두 되는 칸 있음) → 3인 달성
  addTable("pA", "지난 스터디 모임", -30, { dates: [day(-29), day(-28)], startHour: "09:00", endHour: "18:00", banedCells: [`${day(-29)}-12:00`] }, { creator: "seed-c-01" });
  addUser("pA", "가은", at(-30, 11 * 60), cells(day(-29), 9 * 60, 12 * 60));
  addUser("pA", "나윤", at(-30, 15 * 60), cells(day(-29), 10 * 60, 13 * 60));
  addUser("pA", "다인", at(-29, 8 * 60), cells(day(-29), 10 * 60, 11 * 60));
  addUser("pA", "라희", at(-29, 9 * 60), []);
  // B: 20일 전, 18일 전 마감. 2명(겹치는 칸 없음) → 미달성
  addTable("pB", "지난 점심 약속", -20, { dates: [day(-18)], startHour: "11:00", endHour: "15:00" }, { creator: "seed-c-02" });
  addUser("pB", "마루", at(-20, 12 * 60), cells(day(-18), 11 * 60, 12 * 60));
  addUser("pB", "바름", at(-19, 12 * 60), cells(day(-18), 13 * 60, 14 * 60));
  // C: 날짜 투표 표. 12일 전, 마지막 후보일 8일 전 → 3명 달성(모두 되는 날 있음)
  addTable("pC", "지난 회식 날짜", -12, { dates: [day(-10), day(-9), day(-8)] }, { creator: "seed-c-03" });
  addUser("pC", "사랑", at(-12, 13 * 60), [day(-10), day(-9)]);
  addUser("pC", "아진", at(-11, 13 * 60), [day(-9)]);
  addUser("pC", "자윤", at(-10, 7 * 60), [day(-9), day(-8), "2020-01-01"]);
  // D: 5일 전, 3일 전 마감. 같은 사람(seed-c-01)이 또 만든 표. 5명 가운데 1명은 마감 뒤 등록
  addTable("pD", "지난 프로젝트 회의", -5, { dates: [day(-4), day(-3)], startHour: "13:00", endHour: "20:00" }, { creator: "seed-c-01" });
  addUser("pD", "차민", at(-5, 12 * 60), cells(day(-4), 13 * 60, 16 * 60));
  addUser("pD", "카이", at(-5, 14 * 60), cells(day(-4), 14 * 60, 17 * 60));
  addUser("pD", "타미", at(-4, 9 * 60), cells(day(-3), 13 * 60, 15 * 60));
  addUser("pD", "파랑", at(-4, 10 * 60), cells(day(-4), 15 * 60, 16 * 60));
  addUser("pD", "하늘", at(-2, 10 * 60), cells(day(-3), 13 * 60, 14 * 60));
  // E: 3일 전, 2일 전 마감. 1명(칸 없음)
  addTable("pE", "지난 짧은 표", -3, { dates: [day(-2)], startHour: "10:00", endHour: "12:00" }, { creator: "seed-c-04" });
  addUser("pE", "거북", at(-3, 11 * 60), []);
  // F: 진행 중(마감이 3일 뒤). 3명
  addTable("pF", "진행 중인 표", -6, { dates: [day(1), day(3)], startHour: "09:00", endHour: "21:00" }, { creator: "seed-c-05" });
  for (const [i, name] of ["너울", "더기", "러기"].entries()) addUser("pF", name, at(-6 + i, 16 * 60), cells(day(1), 9 * 60, 11 * 60));
  // G: 50일 전, 45일 전 마감. 3명 달성(직전 기간 쪽). seed-c-01이 예전에 만든 표
  addTable("pG", "예전 동아리 표", -50, { dates: [day(-46), day(-45)], startHour: "18:00", endHour: "22:00" }, { creator: "seed-c-01" });
  for (const [i, name] of ["머루", "버들", "서리"].entries()) addUser("pG", name, at(-50 + i, 17 * 60), cells(day(-46), 18 * 60, 20 * 60));
  // H: 40일 전, 35일 전 마감. 아무도 없음
  addTable("pH", "아무도 안 온 표", -40, { dates: [day(-35)], startHour: "09:00", endHour: "10:00" }, { creator: "seed-c-06" });
  // I: 관리자 브라우저가 만든 표(통계 제외). 3명
  addTable("pI", "관리자 지난 표", -14, { dates: [day(-10)], startHour: "09:00", endHour: "12:00" }, { creator: "seed-c-admin", admin: true });
  for (const [i, name] of ["어진", "저울", "처음"].entries()) addUser("pI", name, at(-14 + i, 9 * 60), cells(day(-10), 9 * 60, 10 * 60));
  // J: 기준값이 생기기 전의 옛 표(기준값·장부·만든 브라우저 없음)
  addTable("pJ", "아주 옛 표", -90, { dates: [day(-86), day(-85)], startHour: "09:00", endHour: "18:00" }, { noSnapshot: true });
  for (const [i, name] of ["커피", "터전", "퍼즐"].entries()) addUser("pJ", name, at(-90 + i, 10 * 60), cells(day(-86), 9 * 60, 10 * 60));
  // K: 기준값은 있는데 장부 줄이 없는 표(만들 때 장부 쓰기에 실패한 경우)
  addTable("pK", "장부 없는 표", -15, { dates: [day(-14)], startHour: "09:00", endHour: "18:00" }, { creator: "seed-c-02", noLedger: true });
  addUser("pK", "허브", at(-15, 12 * 60), cells(day(-14), 9 * 60, 10 * 60));
  // L: 장부에 "빠진 기록 있음"·"표 모양 바뀜"이 켜진 표
  addTable("pL", "모양 바뀐 표", -25, { dates: [day(-22)], startHour: "09:00", endHour: "18:00" }, { creator: "seed-c-03", ledger: { incomplete: true, scheduleChanged: true } });
  for (const [i, name] of ["고래", "노루", "두루"].entries()) addUser("pL", name, at(-25 + i, 12 * 60), cells(day(-22), 9 * 60, 11 * 60));
  // M: 만들 때 이미 지난 날짜였던 표(기간 오류로 제외)
  addTable("pM", "처음부터 지난 표", -8, { dates: ["2026-01-05"], startHour: "09:00", endHour: "18:00" }, { creator: "seed-c-04" });
  // N: 달력에 없는 날짜가 든 표(마감을 못 구한다)
  addTable("pN", "없는 날짜 표", -9, { dates: ["2027-02-31"], startHour: "09:00", endHour: "18:00" }, { creator: "seed-c-05" });
  // O: 만든 시각이 없는 아주 옛 표
  addTable("pO", "시각 없는 표", -120, { dates: ["2025-05-01"], startHour: "09:00", endHour: "18:00" }, { noSnapshot: true, noTimes: true });

  await Table.collection.insertMany(tableDocs);
  await User.collection.insertMany(userDocs);
  await TableActivation.collection.insertMany(ledgerDocs);
  await DeletedUser.collection.insertMany([
    { tableId: past.pA, name: "떠난이", userId: "0".repeat(24), availableTimes: [], createdAt: unique(at(-29, 10 * 60)), updatedAt: unique(at(-29, 10 * 60)), __v: 0 },
    { tableId: past.pD, name: "나간이", userId: "1".repeat(24), availableTimes: cells(day(-4), 13 * 60, 14 * 60), createdAt: unique(at(-4, 18 * 60)), updatedAt: unique(at(-4, 18 * 60)), __v: 0 },
  ]);

  // ── 이벤트 ──
  const events = [];
  const event = (name, visitorId, ms, extra = {}) => {
    const createdAt = unique(ms);
    events.push({ name, visitorId, ...extra, date: kstDayOf(+createdAt), createdAt, __v: 0 });
  };
  const DEVICES = ["mobile", "mobile", "mobile", "desktop", "desktop", "tablet", undefined];
  const SOURCES = ["google", "google", "google", "naver", "naver", "instagram", "kakao", "direct", "direct", "blog", "twitter", "facebook", "bing", "daum", undefined];
  const drop = (object) => Object.fromEntries(Object.entries(object).filter(([, value]) => value !== undefined));

  // 만든 사람들: 랜딩 → 생성 폼 → 만들기 → 생성 성공 → 공유. 경로는 랜딩·빠른 생성·없음이 섞인다.
  const creations = [
    ["seed-c-01", "pG", "landing", "desktop", "google"], ["seed-c-01", "pA", "landing", "desktop", "google"], ["seed-c-01", "pD", "quick_create", "desktop", "google"],
    ["seed-c-02", "pB", "landing", "mobile", "naver"], ["seed-c-02", "pK", undefined, "mobile", "naver"],
    ["seed-c-03", "pC", "quick_create", "mobile", "instagram"], ["seed-c-03", "pL", "landing", "mobile", "instagram"],
    ["seed-c-04", "pE", "landing", "tablet", undefined], ["seed-c-04", "pM", "landing", "tablet", undefined],
    ["seed-c-05", "pF", "landing", "desktop", "kakao"], ["seed-c-05", "pN", "quick_create", "desktop", "kakao"],
    ["seed-c-06", "pH", "landing", "mobile", "direct"],
  ];
  for (const [visitorId, key, creationPath, device, source] of creations) {
    const base = shapes[key].createdAt;
    const common = drop({ device, source });
    event("landing_view", visitorId, base - 9 * MINUTE, common);
    if (creationPath) {
      event("create_view", visitorId, base - 8 * MINUTE, drop({ ...common, creationPath }));
      event("create_cta_click", visitorId, base - 6 * MINUTE, drop({ ...common, creationPath }));
      event("create_submit", visitorId, base - 1 * MINUTE, drop({ ...common, creationPath, tableType: shapes[key].shape.startHour ? "time" : "date" }));
    }
    event("create_success", visitorId, base + 1000, drop({ ...common, creationPath, tableId: past[key], tableRole: "creator", tableType: shapes[key].shape.startHour ? "time" : "date" }));
    if (random() < 0.7) event("invite_share", visitorId, base + 3 * MINUTE, drop({ ...common, tableId: past[key], tableRole: "creator" }));
  }
  // 지워진 표를 만들었던 기록(표가 없다)과, 집계에서 빼는 점검용 방문자의 기록
  event("landing_view", "seed-c-gone", at(-33, 600), { device: "mobile", source: "google" });
  event("create_success", "seed-c-gone", at(-33, 605), { device: "mobile", source: "google", creationPath: "landing", tableId: "00000000-0000-4000-8000-00000000dead", tableRole: "unknown" });
  event("landing_view", "00000000-0000-4000-8000-000000000000", at(-20, 600), { device: "desktop" });
  event("create_success", "00000000-0000-4000-8000-000000000000", at(-20, 601), { device: "desktop", creationPath: "landing", tableId: past.pB });
  // 랜딩 A/B 시작(2026-09-29) 전의 기록: 구간 밖이라 A/B 결과에는 안 들어가고 "첫 계측 시각" 점검에만 쓰인다
  event("landing_view", "seed-l-old", Date.parse("2026-09-20T12:00:00+09:00"), { device: "desktop", source: "google" });
  event("create_view", "seed-l-old", Date.parse("2026-09-20T12:01:00+09:00"), { device: "desktop", creationPath: "landing" });

  // 랜딩만 보고 간 방문자 90명: 기기·출처·다시 온 날이 제각각.
  // 유입 통계(/admin/audience)는 브라우저 하나에 출처가 여럿이면 기존 서버가 그중 아무 값이나 고른다(Mongo가 묶어 준 순서).
  // 그래서 출처가 바뀌는 브라우저는 36일보다 오래된 기록만 갖게 한다. 최근 30일 통계는 글자 그대로 비교하고,
  // 전체 기간 통계는 출처 칸만 빼고 비교한다. "첫 랜딩 방문의 출처"를 쓰는 핵심 지표는 전체 기간에서 이 브라우저들로 확인된다.
  for (let i = 1; i <= 90; i += 1) {
    const visitorId = `seed-l-${String(i).padStart(3, "0")}`;
    const device = pick(DEVICES);
    const source = pick(SOURCES);
    const first = -Math.floor(random() * 60);
    const old = first <= -40;
    const visits = 1 + Math.floor(random() * 3);
    for (let n = 0; n < visits; n += 1) {
      const offset = n ? Math.min(old ? -36 : 0, first + Math.floor(random() * 35)) : first;
      event("landing_view", visitorId, at(offset, 8 * 60 + Math.floor(random() * 600)), drop({ device, source: n && old ? pick(SOURCES) : source }));
      if (random() < 0.35) event("create_view", visitorId, at(offset, 19 * 60), drop({ device, creationPath: pick(["landing", "quick_create"]) }));
      if (random() < 0.15) event("create_cta_click", visitorId, at(offset, 19 * 60 + 5), drop({ device, creationPath: "landing" }));
      if (random() < 0.08) event("create_submit", visitorId, at(offset, 19 * 60 + 9), drop({ device, creationPath: "landing" }));
    }
  }

  // 참여자 브라우저 60명: 지난 표를 열고 참여·저장하고, 표 화면 A/B의 화면 기록(본 화면·바꾼 화면·투표·실패)을 남긴다
  const viewable = ["pA", "pA", "pD", "pD", "pD", "pB", "pC", "pF", "pG"];
  const tabs = ["t1", "t1", "t2"];
  for (let i = 1; i <= 60; i += 1) {
    const visitorId = `seed-p-${String(i).padStart(3, "0")}`;
    const device = pick(DEVICES);
    const key = pick(viewable);
    const info = shapes[key];
    const tableId = past[key];
    const isTime = Boolean(info.shape.startHour);
    const base = drop({ device, tableId, tableRole: "participant", tableType: isTime ? "time" : "date" });
    // 표가 만들어진 뒤부터 마감 조금 뒤까지 사이의 어느 때
    const span = Math.max((info.deadlineAt ?? now) - info.createdAt, 60 * MINUTE);
    const when = () => info.createdAt + 30 * MINUTE + Math.floor(random() * (span + 6 * 60 * MINUTE));
    let cursor = when();
    const step = () => { cursor += (1 + Math.floor(random() * 40)) * 1000; return cursor; };
    const viewId = `view-${i}`;
    const seqByTab = {};
    const mark = (name, ui, extra = {}) => {
      const tabId = pick(tabs);
      seqByTab[tabId] = (seqByTab[tabId] || 0) + 1;
      event(name, visitorId, step(), { ...base, uiVersion: ui, viewId, tabId: random() < 0.9 ? tabId : undefined, seq: random() < 0.9 ? seqByTab[tabId] : undefined, ...extra });
    };

    if (i % 10 === 0) {
      // 실험 상태를 못 받아 화면 기록이 없는 브라우저
      event("ab_state_fail", visitorId, step(), { tableId, reason: pick(["timeout", "error"]) });
      continue;
    }
    event("table_view", visitorId, step(), base);
    if (isTime) {
      let ui = pick(["A", "B"]);
      mark("ui_view", ui);
      const changes = Math.floor(random() * 4);
      for (let n = 0; n < changes; n += 1) {
        if (random() < 0.3) cursor += Math.floor(random() * 3 * DAY_MS);
        ui = ui === "A" ? "B" : "A";
        mark("ui_switch", ui);
        if (random() < 0.85) mark("ui_view", ui);
      }
      if (random() < 0.3) mark("ui_vote", ui, { reason: "vote" });
      if (random() < 0.1) mark("ui_vote", ui, { reason: "cancel" });
      if (random() < 0.15) event("ui_load_fail", visitorId, step(), { tableId, uiVersion: "B", reason: pick(["chunk_retry", "chunk_failed"]) });
      const uiNow = random() < 0.9 ? ui : undefined;
      if (random() < 0.8) {
        event("join_submit", visitorId, step(), drop({ ...base, uiVersion: uiNow }));
        if (random() < 0.25) {
          event("join_fail", visitorId, step(), drop({ tableId, uiVersion: uiNow, reason: pick(["invalid_input", "wrong_password", "network", "server", "rate_limited"]) }));
        } else {
          event("join_success", visitorId, step(), drop({ ...base, uiVersion: uiNow, joinType: pick(["new", "new", "returning", undefined]) }));
          if (random() < 0.8) event("schedule_save", visitorId, step(), drop({ ...base, uiVersion: uiNow }));
          if (random() < 0.2) event("save_fail", visitorId, step(), drop({ tableId, uiVersion: uiNow, reason: pick(["network", "server", "rejected"]) }));
          if (random() < 0.5) event("ranking_open", visitorId, step(), drop({ ...base, uiVersion: uiNow }));
        }
      }
    } else {
      // 날짜 투표 표는 화면 값 없이 참여·저장 기록만 남는다
      event("join_submit", visitorId, step(), base);
      event("join_success", visitorId, step(), { ...base, joinType: "new" });
      if (random() < 0.7) event("schedule_save", visitorId, step(), base);
      if (random() < 0.3) event("save_fail", visitorId, step(), { tableId, reason: "server" });
    }
    // 몇 명은 다른 날 랜딩도 본다(재방문·출처 집계)
    if (random() < 0.4) event("landing_view", visitorId, when() + 2 * DAY_MS, drop({ device, source: pick(SOURCES) }));
    // 몇 명은 표 화면 A/B가 시작되기 전(45일 전쯤)에도 기록이 있다
    if (random() < 0.25) event("table_view", visitorId, at(-45, 600 + i), drop({ device, tableId: past.pG, tableRole: "participant" }));
  }
  await Event.collection.insertMany(events);

  // ── 블로그 조회 ──
  const slugs = ["when-to-meet", "when-to-meet", "when-to-meet", "meeting-poll-tips", "meeting-poll-tips", "group-schedule", "timetable-guide", "old-post"];
  const views = [];
  for (let i = 1; i <= 70; i += 1) {
    // 절반쯤은 랜딩 방문자와 같은 브라우저다(블로그를 본 뒤 서비스에 온 사람 집계)
    const visitorId = random() < 0.5 ? `seed-l-${String(1 + Math.floor(random() * 90)).padStart(3, "0")}` : `seed-b-${String(1 + Math.floor(random() * 25)).padStart(2, "0")}`;
    const createdAt = unique(at(-Math.floor(random() * 70), 6 * 60 + Math.floor(random() * 900)));
    views.push(drop({ slug: pick(slugs), visitorId, source: pick(SOURCES), device: pick(DEVICES), date: kstDayOf(+createdAt), createdAt, __v: 0 }));
  }
  for (const visitorId of ["seed-c-02", "seed-c-05"]) {
    const createdAt = unique(at(-55, 600));
    views.push({ slug: "when-to-meet", visitorId, source: "google", device: "mobile", date: kstDayOf(+createdAt), createdAt, __v: 0 });
  }
  await BlogView.collection.insertMany(views);

  // ── 문의 ──
  const inquiryAt = (offset, minute) => unique(at(offset, minute));
  const inquiries = [
    { category: "bug", email: "tester1@example.com", summary: "저장이 안 돼요", detail: "모바일에서 저장 버튼을 눌러도 반응이 없습니다.", hope: "빨리 고쳐 주세요", status: "new",
      context: { name: "가은", tableId: past.pA, fromPath: `/table/${past.pA}`, userAgent: "Mozilla/5.0 (iPhone)", viewport: "390x844", timeZone: "Asia/Seoul", visitorId: "seed-p-001" }, createdAt: inquiryAt(-20, 600), __v: 0 },
    { category: "suggestion", summary: "다크 모드가 있으면 좋겠어요", detail: "밤에 볼 때 눈이 부셔서 어두운 화면이 있으면 합니다.", status: "planned",
      context: { userAgent: "Mozilla/5.0 (Macintosh)" }, createdAt: inquiryAt(-12, 700), __v: 0 },
    // 처리 상태가 생기기 전에 들어온 문의(status 없음, 조회 때 new로 본다)
    { category: "other", email: "tester2@example.com", summary: "문의 상태가 없는 옛 문의", detail: "처리 상태 칸이 생기기 전에 들어온 문의입니다.",
      context: { fromPath: "/", userAgent: "Mozilla/5.0 (Windows NT 10.0)", viewport: "1920x1080" }, createdAt: inquiryAt(-40, 800), __v: 0 },
    // 브라우저 정보가 하나도 없는 문의
    { category: "partnership", email: "biz@example.com", summary: "제휴 문의", detail: "서비스 제휴를 제안드리고 싶습니다. 연락 부탁드립니다.", status: "onHold", createdAt: inquiryAt(-5, 900), __v: 0 },
    { category: "bug", summary: "지울 문의", detail: "비교 중에 지우는 데 쓰는 문의입니다. 내용은 없습니다.", status: "ignored",
      context: { userAgent: "Mozilla/5.0 (Linux; Android 14)" }, createdAt: inquiryAt(-2, 950), __v: 0 },
  ];
  const inserted = await Inquiry.collection.insertMany(inquiries);
  const inquiryIds = Object.values(inserted.insertedIds).map(String);

  return { past, inquiryIds, counts: { tables: tableDocs.length, users: userDocs.length, events: events.length, blogViews: views.length, inquiries: inquiries.length } };
};
