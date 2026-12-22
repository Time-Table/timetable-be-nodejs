import { newOid } from "./ids.js";
import { kstDay } from "./time.js";

/** 날짜별 카운터 이름 → visiters 표의 칸 이름(today_*, total_*). */
export const COUNTERS = {
  landing: "visit_landing_page",
  create: "visit_create_page",
  about: "visit_about_page",
  table: "visit_use_page",
  tableCreate: "table_create_count",
  signUp: "sign_up",
  login: "login",
};
const ALL = Object.values(COUNTERS);
const VISITS_TODAY = ["landing", "create", "about", "table"].map((name) => `today_${COUNTERS[name]}`).join(" + ");

/**
 * 오늘(한국시간) 카운터를 1 올리는 문장. 기존 visitService.updateVisitStats와 같은 규칙이다.
 *   - 오늘 줄이 있으면 today_*와 total_*를 함께 1 올린다.
 *   - 없으면 새로 만들면서 누적값(total_*)을 가장 최근 날에서 이어 받는다.
 * counter가 null이면 올리지 않고 오늘 줄만 있게 한다(모르는 page 값을 받은 기존 동작).
 * guard: 이 조건이 참일 때만 실행한다(같은 묶음의 앞 문장이 성공했을 때만 세기 위해).
 * visitMax: 오늘 페이지 방문 합이 이 값이면 더 세지 않는다(lib/budget.js). 생성·참여·로그인 카운터에는 쓰지 않는다.
 */
export const counterStatement = (db, counter, { guard = { sql: "1", binds: [] }, visitMax } = {}) => {
  const column = counter ? COUNTERS[counter] : null;
  const columns = ALL.flatMap((name) => [`today_${name}`, `total_${name}`]);
  const values = ALL.flatMap((name) => [
    name === column ? "1" : "0",
    `COALESCE(last.total_${name}, 0)${name === column ? " + 1" : ""}`,
  ]);
  const onConflict = column
    ? `DO UPDATE SET today_${column} = today_${column} + 1, total_${column} = total_${column} + 1${visitMax ? ` WHERE ${VISITS_TODAY} < ${visitMax}` : ""}`
    : "DO NOTHING";
  return db
    .prepare(
      `INSERT INTO visiters (date, oid, version, ${columns.join(", ")}) ` +
        `SELECT ?, ?, 0, ${values.join(", ")} ` +
        "FROM (SELECT 1) LEFT JOIN (SELECT * FROM visiters ORDER BY date DESC LIMIT 1) AS last ON 1 " +
        `WHERE ${guard.sql} ON CONFLICT(date) ${onConflict}`,
    )
    .bind(kstDay(), newOid(), ...guard.binds);
};
