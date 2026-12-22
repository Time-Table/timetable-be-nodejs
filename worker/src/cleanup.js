/**
 * 기간이 지난 기록 지우기. 정해진 시각(wrangler.jsonc의 triggers.crons, 하루 한 번)에 돈다.
 * 기존 서버는 MongoDB의 자동 삭제(TTL 인덱스)가 하던 일이다. 기간은 기존 models/Event.js·Inquiry.js와 같다.
 *   - 퍼널 이벤트: 180일
 *   - 문의: 10년
 *   - 요청 제한 횟수(rate_hits): 창이 끝난 줄
 * Mongo는 1분마다 지웠고 여기는 하루 한 번이라 최대 하루 더 남는다.
 */
import { DAY_MS, kstDay } from "./lib/time.js";

export const EVENT_TTL_DAYS = 180;
export const INQUIRY_TTL_DAYS = 365 * 10;

export const cleanup = async (db, now = new Date()) => {
  const before = (days) => new Date(+now - days * DAY_MS).toISOString();
  const [events, inquiries, hits] = await db.batch([
    // 날짜 조건은 (날짜, 브라우저) 인덱스로 지울 줄만 읽기 위한 것이다. 지우는 기준은 시각이다.
    db.prepare("DELETE FROM events INDEXED BY events_date_visitor WHERE date <= ? AND created_at < ?").bind(kstDay(new Date(+now - EVENT_TTL_DAYS * DAY_MS)), before(EVENT_TTL_DAYS)),
    db.prepare("DELETE FROM inquiries WHERE created_at < ?").bind(before(INQUIRY_TTL_DAYS)),
    db.prepare("DELETE FROM rate_hits WHERE reset_at <= ?").bind(now.toISOString()),
  ]);
  return { events: events.meta.changes, inquiries: inquiries.meta.changes, rateHits: hits.meta.changes };
};
