/**
 * D1 하루 쓰기를 나눠 쓴다. 없어도 서비스가 도는 기록(이벤트·방문·블로그 조회)에 하루 몫을 정하고,
 * 몫이 차면 기록만 멈춘다. 참여와 저장이 먼저다. 손님에게는 평소와 같은 성공 답을 준다.
 *
 * 몫은 한 건이 쓰는 줄 수(compare/usage.mjs로 잰다)로 정했다. 인덱스를 늘리면 한 건이 쓰는 줄도 늘어나니 몫을 다시 계산한다.
 */
import { DAY_MS } from "./time.js";

export const DAILY_MAX = { events: 8000, blog_views: 2500, visits: 5000 };

/** 하루 한도가 다시 0이 된 시각(UTC 자정)의 ISO 글자. */
export const quotaDayStart = (now = new Date()) => `${now.toISOString().slice(0, 10)}T00:00:00.000Z`;

/**
 * 오늘 몫이 남았는지 보는 SQL 조건. 오늘 쓴 건수를 따로 세지 않는다(세려면 그만큼 읽거나 한 줄을 더 써야 한다).
 * id는 1씩 늘기만 하므로, 뒤에서 max번째 줄이 오늘 것이면 오늘 max건이 찼다는 뜻이다. 한두 줄만 읽는다.
 * @param {string} dayStart quotaDayStart() 값을 묶을 자리("?18"처럼)
 */
export const hasRoom = (table, dayStart) =>
  `NOT EXISTS (SELECT 1 FROM (SELECT created_at FROM ${table} WHERE id <= (SELECT MAX(id) FROM ${table}) - ${DAILY_MAX[table] - 1} ` +
  `ORDER BY id DESC LIMIT 1) WHERE created_at >= ${dayStart})`;

/** D1이 하루 한도를 넘겼다고 거절한 오류인가. 문구는 D1 문서(observability/debug-d1)의 것이다. */
export const isQuotaError = (error) => /exceeded D1's free tier daily row (read|write) limit/i.test(String(error?.message || error));

/** 한도가 찼을 때의 답. FE는 429의 본문 글자를 그대로 안내 창에 보여 준다(src/api/interceptors/index.js). */
export const quotaFull = (now = new Date()) => ({
  status: 429,
  text: "오늘 서비스가 처리할 수 있는 양이 모두 찼습니다. 오전 9시 이후에 다시 시도해 주세요.",
  headers: {
    "content-type": "text/html; charset=utf-8",
    "retry-after": String(Math.ceil((DAY_MS - (now.getTime() % DAY_MS)) / 1000)),
  },
});
