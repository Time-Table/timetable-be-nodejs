/**
 * 비교에 쓸 가짜 데이터를 기존 서버에 넣는다. 사람 이름·내용은 전부 지어낸 것이다.
 * 기존 서버의 API로 넣어야 운영에서 생기는 것과 같은 모양(비밀번호 해시, 집계 문서, 활성화 장부, 카운터)이 만들어진다.
 * API로 만들 수 없는 것(지난 날짜의 카운터)만 모델로 직접 넣는다.
 */
import path from "node:path";
import { call } from "./lib/call.mjs";
import { BE_DIR, LEGACY, beRequire } from "./lib/servers.mjs";
import { seedHistory } from "./seedHistory.mjs";

export const PASSWORD = "4821"; // 가짜 참여자 공통 비밀번호

const KST_MS = 9 * 60 * 60 * 1000;
const kstDay = (offset = 0) => new Date(Date.now() + KST_MS + offset * 86400000).toISOString().slice(0, 10);

/** 날짜의 [시작 분, 끝 분) 사이 30분 칸 "YYYY-MM-DD-HH:mm". */
export const slots = (date, fromMinute, toMinute) => {
  const out = [];
  for (let m = fromMinute; m + 30 <= toMinute; m += 30) {
    out.push(`${date}-${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`);
  }
  return out;
};

// 돌릴 때마다 같은 값을 내는 난수(같은 데이터로 다시 비교할 수 있게).
const randomOf = (seedValue) => {
  let a = seedValue >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
};

const must = (res, expected, what) => {
  if (res.status !== expected) throw new Error(`가짜 데이터 넣기 실패(${what}): 상태 ${res.status} ${res.text.slice(0, 200)}`);
  return res;
};

export const seed = async () => {
  const api = (method, apiPath, body, headers) => call(LEGACY, { method, path: apiPath, body, headers });
  const createTable = async (body, headers) => must(await api("POST", "/api/tables", body, headers), 200, `표 만들기 ${body.title}`).json.data.tableId;
  const join = async (tableId, name, availableTimes) => must(await api("POST", "/api/users", { tableId, name, password: PASSWORD, availableTimes }), 200, `참여 ${name}`);
  const save = async (tableId, name, availableTimes) => must(await api("POST", "/api/schedules", { tableId, name, availableTimes }), 200, `저장 ${name}`);
  const chat = async (tableId, name, message) => must(await api("POST", "/api/chats", { tableId, name, message }), 200, `대화 ${name}`);

  // 지난 45일의 날짜별 카운터(랜딩 집계가 읽는다). 오늘 것은 아래 API 호출이 만든다.
  const Visiter = beRequire(path.join(BE_DIR, "models/Visiter"));
  const random = randomOf(20261212);
  let totalSignUp = 0;
  const past = [];
  for (let offset = -45; offset <= -1; offset += 1) {
    const todaySignUp = Math.floor(random() * 40);
    totalSignUp += todaySignUp;
    past.push({ date: kstDay(offset), todaySignUp, totalSignUp, todayVisitLandingPage: 100 + offset, totalVisitLandingPage: 5000 + offset });
  }
  await Visiter.insertMany(past);

  const week = [1, 2, 3, 4, 5, 6, 7].map(kstDay);
  const tables = {};
  const people = {};

  // 1) 흔한 시간 표: 5명, 금지 칸 3개, 대화 3개
  tables.time = await createTable({
    title: "팀 회의 일정", dates: week, startHour: "09:00", endHour: "22:00",
    banedCells: [`${week[0]}-12:00`, `${week[0]}-12:30`, `${week[2]}-18:00`], creatorVisitorId: "seed-visitor-creator",
  });
  people.time = {
    민준: [...slots(week[2], 18 * 60, 22 * 60), ...slots(week[4], 19 * 60, 22 * 60), ...slots(week[5], 13 * 60, 18 * 60)],
    서연: [...slots(week[2], 19 * 60, 22 * 60), ...slots(week[4], 19 * 60, 22 * 60), ...slots(week[6], 14 * 60, 20 * 60)],
    지호: [...slots(week[4], 18 * 60, 21 * 60 + 30), ...slots(week[5], 12 * 60, 17 * 60)],
    하린: [...slots(week[1], 20 * 60, 22 * 60), ...slots(week[4], 20 * 60, 22 * 60), ...slots(week[5], 14 * 60, 19 * 60)],
    도윤: [],
  };
  for (const [name, times] of Object.entries(people.time)) {
    await join(tables.time, name, []);
    await save(tables.time, name, times);
  }
  await chat(tables.time, "민준", "금요일 저녁 어때요?");
  await chat(tables.time, "서연", "좋아요. 7시 이후면 됩니다.");
  await chat(tables.time, "지호", "저는 9시 반까지만 가능해요");

  // 2) 날짜 투표 표(시작·끝 시각 없음): 4명
  const voteDates = [2, 3, 5, 6, 9, 10, 13, 14].map(kstDay);
  tables.date = await createTable({ title: "송년회 날짜 투표", dates: voteDates, creatorVisitorId: "seed-visitor-creator" });
  people.date = { 민준: [voteDates[1], voteDates[3], voteDates[6]], 서연: [voteDates[1], voteDates[3]], 지호: [voteDates[3], voteDates[7]], 하린: [] };
  for (const [name, days] of Object.entries(people.date)) {
    await join(tables.date, name, []);
    await save(tables.date, name, days);
  }

  // 3) 아무도 없는 표
  tables.empty = await createTable({ title: "빈 표", dates: week.slice(0, 3), startHour: "10:00", endHour: "18:00" });

  // 4) 큰 표: 54명, 09:00~24:00, 사람마다 칸의 절반쯤
  tables.big = await createTable({ title: "동아리 전체 일정", dates: week, startHour: "09:00", endHour: "24:00" });
  const bigCells = week.flatMap((date) => slots(date, 9 * 60, 24 * 60));
  people.big = {};
  for (let i = 1; i <= 54; i += 1) {
    const name = `참여자${i}`;
    people.big[name] = bigCells.filter(() => random() < 0.5);
    await join(tables.big, name, []);
    await save(tables.big, name, people.big[name]);
  }

  // 5) 참여만 하고 저장은 안 한 표(집계 문서가 없다)
  tables.joinOnly = await createTable({ title: "참여만 한 표", dates: week.slice(0, 2), startHour: "09:00", endHour: "12:00" });
  for (const name of ["가람", "나래", "다온"]) await join(tables.joinOnly, name, slots(week[0], 9 * 60, 11 * 60));

  // 6) 집계 재계산 API를 부른 표(count·members 없이 저장된다)
  tables.generated = await createTable({ title: "재계산한 표", dates: week.slice(0, 2), startHour: "09:00", endHour: "12:00" });
  for (const name of ["라온", "마루", "바다"]) await join(tables.generated, name, slots(week[1], 9 * 60, 10 * 60 + 30));
  must(await api("POST", "/api/schedules/generation", { tableId: tables.generated }), 200, "집계 재계산");

  // 7) 특수 문자: 제목·이름·대화
  tables.special = await createTable({ title: '<b>"회의" & 😀</b>', dates: week.slice(0, 1), startHour: "00:00", endHour: "24:00" });
  for (const name of ["Kim 영희", "ㄱㄴㄷ", "A1"]) {
    await join(tables.special, name, []);
    await save(tables.special, name, slots(week[0], 0, 90));
  }
  await chat(tables.special, "Kim 영희", '첫 줄\n둘째 줄 "따옴표" \\ 역슬래시');
  await chat(tables.special, "ㄱㄴㄷ", "<script>alert(1)</script> & 'x'");
  await chat(tables.special, "A1", "가".repeat(500));

  // 8) 관리자 브라우저가 만든 표(통계에서 뺀다)
  tables.adminMade = await createTable(
    { title: "관리자 시험 표", dates: week.slice(0, 2), startHour: "09:00", endHour: "11:00", creatorVisitorId: "seed-visitor-admin" },
    { "x-admin-mode": "true" },
  );

  // 9) 이미 지난 날짜의 표
  tables.past = await createTable({ title: "지난 표", dates: ["2026-01-05", "2026-01-06"], startHour: "09:00", endHour: "18:00" });
  for (const name of ["사랑", "아름"]) {
    await join(tables.past, name, []);
    await save(tables.past, name, slots("2026-01-05", 9 * 60, 12 * 60));
  }

  // 10) 참여를 취소한 사람이 있는 표
  tables.withDeleted = await createTable({ title: "취소한 사람 있는 표", dates: week.slice(0, 2), startHour: "13:00", endHour: "17:00" });
  for (const name of ["자람", "차오", "카이"]) {
    await join(tables.withDeleted, name, []);
    await save(tables.withDeleted, name, slots(week[0], 13 * 60, 15 * 60));
  }
  must(await api("DELETE", "/api/users", { tableId: tables.withDeleted, name: "차오", password: PASSWORD }), 200, "참여 취소");

  // 11) 30분에 시작해 24:00에 끝나는 표
  tables.halfHour = await createTable({ title: "반 시간 시작", dates: week.slice(0, 1), startHour: "09:30", endHour: "24:00" });
  await join(tables.halfHour, "타조", []);
  await save(tables.halfHour, "타조", slots(week[0], 9 * 60 + 30, 12 * 60));

  // 지난 날짜의 표·이벤트·블로그 조회·문의(관리자 보고서가 읽는다). API로는 지난 시각을 만들 수 없어 직접 넣는다.
  const history = await seedHistory();

  return { tables, people, week, voteDates, past: history.past, inquiryIds: history.inquiryIds, historyCounts: history.counts };
};

export const TABLE_LABELS = {
  time: "시간 표 5명", date: "날짜 투표 표 4명", empty: "빈 표", big: "큰 표 54명", joinOnly: "참여만 한 표",
  generated: "재계산한 표", special: "특수 문자 표", adminMade: "관리자가 만든 표", past: "지난 표",
  withDeleted: "취소한 사람 있는 표", halfHour: "09:30 시작 표",
};
