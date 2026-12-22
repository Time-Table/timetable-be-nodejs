/**
 * 이벤트·블로그 조회를 적게 읽기 위한 SQL 조각.
 *
 * D1은 "훑은 줄 + 묶느라 임시로 정렬한 줄"을 읽은 줄로 센다.
 * 그래서 관리자 보고서는 ① 기간을 정하면 그 기간만 ② 전체 기간이면 묶는 순서와 같은 인덱스로 ③ 한 번만 훑게 쓴다.
 * 고친 뒤에는 node compare/usage.mjs로 운영 크기에서 읽은 줄 수를 다시 잰다.
 *
 * 인덱스는 INDEXED BY로 못 박는다. D1에는 줄 수 통계가 없어 DB가 스스로 고르면 기간이 짧아도 전체를 훑는 쪽을 고르곤 한다.
 * 인덱스 이름(migrations/0001_init.sql)을 바꾸면 이 문장들이 오류를 낸다.
 */

/**
 * 기간 조건(?1 = 시작일, 전체 기간이면 NULL).
 * "?1 IS NULL OR date >= ?1" 하나로 쓰면 값이 있어도 인덱스를 못 타고 표 전체를 훑어서 둘로 나눈다. 두 경우 모두 ?1은 자리를 지킨다.
 */
export const sinceDate = (startDate) => (startDate ? "date >= ?1" : "?1 IS NULL");

/** 이벤트를 브라우저별로 묶을 때 쓰는 FROM … WHERE. 기간이 있으면 그 날짜들만, 전체면 브라우저 순서로(정렬 없이) 한 번 훑는다. */
export const eventsByVisitor = (startDate) =>
  `events INDEXED BY ${startDate ? "events_date_visitor" : "events_visitor_date"} WHERE ${sinceDate(startDate)}`;

// created_at은 늘 toISOString()의 24자, id는 15자리로 맞추므로 글자순이 곧 (시각, id) 순서다.
const ORDER_KEY = "created_at || printf('%015d', id)";
const ORDER_KEY_LENGTH = 24 + 15;

/**
 * 묶음에서 가장 먼저 적힌 줄의 값을 고르는 집계식. 순서 열쇠를 값 앞에 붙여 최솟값 하나로 구한다.
 * (ROW_NUMBER()로 고르면 같은 표를 여러 번 정렬하느라 읽은 줄이 3배가 된다.) 값이 NULL인 줄은 건너뛴다.
 */
export const firstOf = (value, when = null) =>
  `MIN(${when ? `CASE WHEN ${when} THEN ` : ""}${ORDER_KEY} || ${value}${when ? " END" : ""})`;
/** firstOf가 고른 글자에서 값과 시각을 꺼낸다. */
export const firstValue = (column) => `substr(${column}, ${ORDER_KEY_LENGTH + 1})`;
export const firstTime = (column) => `substr(${column}, 1, 24)`;
