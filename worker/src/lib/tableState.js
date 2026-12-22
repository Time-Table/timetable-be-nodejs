/**
 * 표에 딸린 것(참여자·집계·대화)을 바꿀 때 함께 쓰는 조각.
 *
 * 기존 서버는 Mongo 트랜잭션에서 표의 __v를 먼저 올려 같은 표의 쓰기를 한 줄로 세웠다(services/tableMutation.js).
 * D1에는 요청 중간에 값을 보고 갈라지는 트랜잭션이 없다. 그래서 "읽은 뒤 표의 version이 그대로일 때만 쓴다"는 조건을
 * 한 묶음(batch = 한 트랜잭션)의 모든 문장에 걸고, 마지막 문장에서 version을 올린다. 그 사이 다른 쓰기가 끼면
 * 아무것도 쓰이지 않고(마지막 문장의 changes가 0) 처음부터 다시 한다.
 */
import { newOid, oidSequence } from "./ids.js";

export const TABLE_NOT_FOUND = "테이블을 찾을 수 없습니다.";
export const MAX_TRIES = 8;

/**
 * 다시 하기 전에 잠깐 쉰다. 같이 밀려난 요청들이 또 같은 순간에 읽지 않게 길이를 제각각으로 한다
 * (기다리는 시간은 Workers의 CPU 한도에 들어가지 않는다).
 */
export const pause = (attempt) => new Promise((resolve) => setTimeout(resolve, Math.random() * 25 * (attempt + 1)));

/** 읽은 version이 그대로인가. 이 조건 뒤에는 (tableId, 읽은 version)을 차례로 묶는다. */
export const UNCHANGED = "(SELECT version FROM tables WHERE table_id = ?) IS ?";

/** DB 한 줄 → 계산에 쓰는 표 모양(기존 코드의 table과 같은 키). */
export const tableOf = (row) => ({
  dates: JSON.parse(row.dates),
  startHour: row.start_hour ?? undefined,
  endHour: row.end_hour ?? undefined,
  banedCells: JSON.parse(row.baned_cells),
});

/** 칸별 집계를 저장 모양으로(Mongo가 칸마다 _id를 붙이던 것과 같게). */
export const storedTimeInfo = (timeInfo) => {
  const nextOid = oidSequence();
  return JSON.stringify(timeInfo.map((entry) => ({ ...entry, _id: nextOid() })));
};

/** 집계를 넣거나 바꾼다. 표가 그대로일 때만. */
export const upsertSchedule = (db, tableId, timeInfoJson, seenVersion, now) => db
  .prepare(
    `INSERT INTO schedules (table_id, oid, time_info, created_at, updated_at) SELECT ?, ?, ?, ?, ? WHERE ${UNCHANGED} ` +
      "ON CONFLICT(table_id) DO UPDATE SET time_info = excluded.time_info, updated_at = excluded.updated_at",
  )
  .bind(tableId, newOid(), timeInfoJson, now, now, tableId, seenVersion);

/** 묶음의 마지막 문장. 표가 그대로였으면 version을 1 올린다(changes 1 = 묶음 전체가 쓰였다). */
export const bumpIfUnchanged = (db, tableId, seenVersion) => db
  .prepare("UPDATE tables SET version = COALESCE(version, 0) + 1 WHERE table_id = ? AND version IS ?")
  .bind(tableId, seenVersion);

/** 조건 없이 version을 1 올린다(읽은 값에 기대지 않는 쓰기용). */
export const bump = (db, tableId) => db
  .prepare("UPDATE tables SET version = COALESCE(version, 0) + 1 WHERE table_id = ?")
  .bind(tableId);

export const tooBusy = () => new Error("같은 표에 쓰기가 몰려 여러 번 다시 해도 저장하지 못했다");
