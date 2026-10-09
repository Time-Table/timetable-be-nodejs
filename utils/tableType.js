/**
 * 표 유형(2026-10-09 날짜 투표). 시작·끝 시각이 둘 다 없으면 날짜 투표 표(date), 아니면 시간 표(time).
 * 날짜 투표 표의 참여자 저장값은 "YYYY-MM-DD"이고, 마감은 마지막 후보일 24:00(한국시간)이다.
 */
const isBlankHour = (value) => value === undefined || value === null || value === "";

const isDateOnlyTable = (table) => Boolean(table) && isBlankHour(table.startHour) && isBlankHour(table.endHour);

const tableTypeOf = (table) => (isDateOnlyTable(table) ? "date" : "time");

module.exports = { isBlankHour, isDateOnlyTable, tableTypeOf };
