/** 한국시간 도우미. 한국은 서머타임이 없어 UTC+9로 고정해 계산한다(moment-timezone을 싣지 않는다). */
const KST_MS = 9 * 60 * 60 * 1000;
export const DAY_MS = 24 * 60 * 60 * 1000;
export const TIMEZONE = "Asia/Seoul";

/** 그 시각의 한국 날짜 "YYYY-MM-DD". */
export const kstDay = (date = new Date()) => new Date(date.getTime() + KST_MS).toISOString().slice(0, 10);

/** 시각(Date 또는 ISO 글자) → 한국시간 글자 "YYYY-MM-DDTHH:mm:ss+09:00"(moment().tz().format()과 같은 모양). 없으면 null. */
export const kstIso = (value) => (value ? `${new Date(new Date(value).getTime() + KST_MS).toISOString().slice(0, 19)}+09:00` : null);

// 기존 서버(moment)는 날 수를 더하고 뺄 때 소수를 0에서 먼 쪽으로 반올림한다. 같은 답을 내려고 맞춘다.
const roundDays = (count) => (count < 0 ? -Math.round(-count) : Math.round(count));

/** "YYYY-MM-DD"에 날 수를 더한다. */
export const addDays = (day, count) => {
  const date = new Date(`${day}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() + roundDays(count));
  return date.toISOString().slice(0, 10);
};

/** 한국 날짜 "YYYY-MM-DD"가 시작하는 순간(Date). */
export const kstMidnight = (day) => new Date(Date.parse(`${day}T00:00:00Z`) - KST_MS);

/** 오늘을 포함한 최근 days일의 첫 날짜. days가 0 이하면 전체 기간을 뜻하는 null. */
export const startDayOf = (days, today = kstDay()) => (days > 0 ? addDays(today, -(days - 1)) : null);

/** 시작일부터 끝일까지 하루도 빠짐없는 날짜 목록. */
export const dateRange = (startDay, endDay) => {
  const days = [];
  for (let day = startDay; day <= endDay; day = addDays(day, 1)) days.push(day);
  return days;
};
