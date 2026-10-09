const { createHash, createHmac, randomBytes } = require("node:crypto");
const moment = require("moment-timezone");
const { TIMEZONE } = require("./constants");
const { isDateOnlyTable } = require("./tableType");

const minuteOfDay = (value) => {
  if (typeof value !== "string" || !/^(?:[01]\d|2[0-3]):[0-5]\d$|^24:00$/.test(value)) return null;
  const [hours, minutes] = value.split(":").map(Number);
  return hours * 60 + minutes;
};
const validDate = (value) => typeof value === "string" &&
  /^\d{4}-\d{2}-\d{2}$/.test(value) && moment.tz(value, "YYYY-MM-DD", true, TIMEZONE).isValid();
const scheduleFingerprint = (table) => createHash("sha256").update(JSON.stringify({
  dates: [...new Set(table.dates || [])].sort(), startHour: table.startHour, endHour: table.endHour,
  banedCells: [...new Set(table.banedCells || [])].sort(),
})).digest("hex");

const DAY_END = 24 * 60;

const createSnapshot = (table, createdAt, isAdmin = false) => {
  // 날짜 투표 표(2026-10-09, 시작·끝 시각 없음)의 마감은 마지막 후보일 24:00(한국시간)이다.
  const dateOnly = isDateOnlyTable(table);
  const start = dateOnly ? 0 : minuteOfDay(table.startHour);
  const end = dateOnly ? DAY_END : minuteOfDay(table.endHour);
  const valid = Array.isArray(table.dates) && table.dates.length > 0 && table.dates.every(validDate) &&
    start !== null && end !== null && start < end;
  const deadlineAt = valid
    ? moment.tz([...table.dates].sort().at(-1), "YYYY-MM-DD", TIMEZONE).add(end, "minutes").toDate()
    : null;
  return {
    version: 1,
    createdAt,
    deadlineAt,
    excludedReason: isAdmin ? "admin" : (!deadlineAt || deadlineAt < createdAt ? "invalid_period" : null),
    keySalt: randomBytes(32).toString("hex"),
    scheduleFingerprint: scheduleFingerprint(table),
  };
};

/**
 * 저장값 중 그 표에서 유효한 칸만 돌려준다(중복 제거). 시간 표는 후보 날짜·시간 범위 안의 30분 칸이고 금지 칸이 아니어야 한다.
 * 날짜 투표 표(2026-10-09)는 후보 날짜 "YYYY-MM-DD" 그대로다.
 */
const validCellsOf = (table, cells) => {
  if (!table || !Array.isArray(cells) || !Array.isArray(table.dates)) return [];
  if (isDateOnlyTable(table)) {
    return [...new Set(cells.filter((cell) => validDate(cell) && table.dates.includes(cell)))];
  }
  const start = minuteOfDay(table.startHour);
  const end = minuteOfDay(table.endHour);
  if (start === null || end === null) return [];
  return [...new Set(cells.filter((cell) => {
    if (typeof cell !== "string" || !/^\d{4}-\d{2}-\d{2}-\d{2}:(00|30)$/.test(cell)) return false;
    const date = cell.slice(0, 10);
    const minute = minuteOfDay(cell.slice(11));
    return validDate(date) && table.dates.includes(date) && minute !== null &&
      minute >= start && minute + 30 <= end && !(table.banedCells || []).includes(cell);
  }))];
};

const hasValidCell = (table, cells) => validCellsOf(table, cells).length > 0;

const participantKey = (snapshot, name) => createHmac("sha256", snapshot.keySalt).update(name).digest("hex");
module.exports = { createSnapshot, scheduleFingerprint, hasValidCell, validCellsOf, participantKey };
