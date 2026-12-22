/**
 * 활성화 기준값·장부 계산. 기존 utils/activationDefinition.js · services/activationService.js와 같은 값을 내야 한다
 * (test/activation.test.mjs가 기존 코드와 결과를 맞대어 본다). 기존 파일은 moment-timezone을 불러 Worker에 싣지 않는다.
 */
import { createHash, createHmac, randomBytes } from "node:crypto";
import { isDateOnlyTable } from "./legacy.js";

const KST_MS = 9 * 60 * 60 * 1000;
const DAY_END = 24 * 60;

const minuteOfDay = (value) => {
  if (typeof value !== "string" || !/^(?:[01]\d|2[0-3]):[0-5]\d$|^24:00$/.test(value)) return null;
  const [hours, minutes] = value.split(":").map(Number);
  return hours * 60 + minutes;
};

/** "YYYY-MM-DD" 모양이고 달력에 있는 날짜인가(2월 31일 같은 값은 거짓). */
export const validDate = (value) => {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
};

/** 표의 날짜·시간 범위·금지 칸을 대표하는 값. 만든 뒤 표가 바뀌었는지 볼 때 쓴다. */
export const scheduleFingerprint = (table) => createHash("sha256").update(JSON.stringify({
  dates: [...new Set(table.dates || [])].sort(),
  startHour: table.startHour,
  endHour: table.endHour,
  banedCells: [...new Set(table.banedCells || [])].sort(),
})).digest("hex");

/**
 * 표를 만들 때 적어 두는 기준값. 마감 = 마지막 후보일의 끝 시각(한국시간). 날짜 투표 표는 마지막 후보일 24:00.
 * @param table { dates, startHour, endHour, banedCells } (날짜 투표 표는 startHour·endHour가 undefined)
 */
export const createSnapshot = (table, createdAt, isAdmin = false) => {
  const dateOnly = isDateOnlyTable(table);
  const start = dateOnly ? 0 : minuteOfDay(table.startHour);
  const end = dateOnly ? DAY_END : minuteOfDay(table.endHour);
  const valid = Array.isArray(table.dates) && table.dates.length > 0 && table.dates.every(validDate) &&
    start !== null && end !== null && start < end;
  const deadlineAt = valid
    ? new Date(Date.parse(`${[...table.dates].sort().at(-1)}T00:00:00Z`) - KST_MS + end * 60000)
    : null;
  return {
    version: 1,
    createdAt: createdAt.toISOString(),
    deadlineAt: deadlineAt ? deadlineAt.toISOString() : null,
    excludedReason: isAdmin ? "admin" : (!deadlineAt || deadlineAt < createdAt ? "invalid_period" : null),
    keySalt: randomBytes(32).toString("hex"),
    scheduleFingerprint: scheduleFingerprint(table),
  };
};

/**
 * 저장값 중 그 표에서 유효한 칸만(중복 제거). 시간 표는 후보 날짜·시간 범위 안의 30분 칸이고 금지 칸이 아니어야 한다.
 * 날짜 투표 표는 후보 날짜 "YYYY-MM-DD" 그대로다.
 */
export const validCellsOf = (table, cells) => {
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

/** 이름을 그대로 두지 않고 표마다 다른 소금으로 섞은 값. 장부에는 이 값만 남는다. */
export const participantKey = (snapshot, name) => createHmac("sha256", snapshot.keySalt).update(name).digest("hex");

/**
 * 일정 저장 한 번이 장부에 남길 것을 계산한다(기존 recordSchedule과 같은 규칙).
 * 세지 않는 저장(기준값 없음·제외된 표·기간 밖·유효한 칸 없음)이면 null.
 * @param table    { dates, startHour, endHour, banedCells }
 * @param snapshot 표를 만들 때의 기준값
 * @param ledger   지금 장부 줄({ participants }) 또는 없으면 null
 * @returns {{ participants: Array, scheduleChanged: boolean } | null}
 */
export const ledgerAfterSave = ({ table, snapshot, ledger, name, savedTimes, completedAt }) => {
  if (!snapshot || snapshot.excludedReason) return null;
  const at = completedAt.toISOString();
  if (at < snapshot.createdAt || !snapshot.deadlineAt || at > snapshot.deadlineAt) return null;
  if (validCellsOf(table, savedTimes).length === 0) return null;

  const key = participantKey(snapshot, name);
  const current = ledger?.participants || [];
  const previous = current.find((p) => p.key === key);
  const others = current.filter((p) => p.key !== key);
  // 같은 이름은 가장 이른 저장 시각 하나만. 가장 이른 3명만 남긴다.
  const candidate = { key, firstSavedAt: previous && previous.firstSavedAt < at ? previous.firstSavedAt : at };
  const participants = [
    ...others.filter((p) => p.firstSavedAt <= candidate.firstSavedAt),
    candidate,
    ...others.filter((p) => p.firstSavedAt > candidate.firstSavedAt),
  ].slice(0, 3);
  return { participants, scheduleChanged: scheduleFingerprint(table) !== snapshot.scheduleFingerprint };
};
