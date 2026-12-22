/**
 * 지금 저장된 표 모양으로 본 마감과, 마감까지 참여 등록한 사람 수. 3인 참여 달성률·랜딩 A/B·표 화면 A/B·핵심 지표가 함께 쓴다.
 * 기존 services/participationReportService.js의 deadlineFor와 같은 규칙이다.
 */
import { validDate } from "./activation.js";
import { isDateOnlyTable } from "./legacy.js";

const KST_MS = 9 * 60 * 60 * 1000;
const END_HOUR = /^(?:[01]\d|2[0-3]):[0-5]\d$|^24:00$/;

/** DB 한 줄 → 계산에 쓰는 표 모양. 시각은 ms 숫자(모르면 NaN). */
export const tableShape = (row) => ({
  tableId: row.table_id,
  dates: JSON.parse(row.dates),
  startHour: row.start_hour ?? undefined,
  endHour: row.end_hour ?? undefined,
  createdAt: row.created_at ? Date.parse(row.created_at) : NaN,
});

/**
 * 마감(ms): 마지막 후보일의 끝 시각(한국시간). 날짜 투표 표는 마지막 후보일 24:00.
 * 만든 시각을 모르거나 날짜·끝 시각이 틀렸거나 마감이 만든 시각보다 앞이면 null.
 */
export const deadlineFor = (table) => {
  const dateOnly = isDateOnlyTable(table);
  if (!Number.isFinite(table.createdAt) || !Array.isArray(table.dates) || !table.dates.length || !table.dates.every(validDate) ||
      (!dateOnly && (typeof table.endHour !== "string" || !END_HOUR.test(table.endHour)))) return null;
  const [hours, minutes] = dateOnly ? [24, 0] : table.endHour.split(":").map(Number);
  const deadline = Date.parse(`${[...table.dates].sort().at(-1)}T00:00:00Z`) - KST_MS + (hours * 60 + minutes) * 60000;
  return deadline >= table.createdAt ? deadline : null;
};

const CHUNK = 2000; // 한 번에 묶어 보내는 표 수(묶는 값 하나의 크기를 작게 둔다)

/**
 * 표마다 [from, to] 사이에 참여 등록한 서로 다른 이름 수.
 * @param windows [{ tableId, from(ms), to(ms) }]
 * @returns {Promise<Map<string, number>>} 한 명도 없는 표는 들어 있지 않다
 */
export const registeredWithin = async (db, windows) => {
  const counts = new Map();
  for (let i = 0; i < windows.length; i += CHUNK) {
    const part = windows.slice(i, i + CHUNK).map((w) => [w.tableId, new Date(w.from).toISOString(), new Date(w.to).toISOString()]);
    const { results } = await db
      .prepare(
        // 표마다 따로 센다. 한꺼번에 이어 붙여 묶으면(JOIN + GROUP BY) 정렬하느라 참여자 줄을 두 번 읽는다.
        "SELECT json_extract(w.value, '$[0]') AS table_id, (SELECT COUNT(DISTINCT u.name) FROM users u " +
          "WHERE u.table_id = json_extract(w.value, '$[0]') AND u.name != '' " +
          "AND u.created_at >= json_extract(w.value, '$[1]') AND u.created_at <= json_extract(w.value, '$[2]')) AS count FROM json_each(?) AS w",
      )
      .bind(JSON.stringify(part))
      .all();
    for (const row of results) if (row.count > 0) counts.set(row.table_id, row.count);
  }
  return counts;
};
