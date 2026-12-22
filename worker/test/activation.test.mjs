/**
 * src/lib/activation.js가 기존 utils/activationDefinition.js와 같은 값을 내는지 맞대어 본다.
 * 두 서버 답 비교(compare/)는 참여자 키·소금을 "모양만" 보므로, 값 자체는 여기서 확인한다.
 *   node --test test/
 */
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test from "node:test";
import * as mine from "../src/lib/activation.js";

const legacy = createRequire(import.meta.url)("../../utils/activationDefinition.js");

const TABLES = {
  "시간 표": { dates: ["2026-12-14", "2026-12-16", "2026-12-15"], startHour: "09:00", endHour: "18:00", banedCells: ["2026-12-14-12:00"] },
  "중복·순서 섞인 표": { dates: ["2026-12-16", "2026-12-14", "2026-12-16"], startHour: "09:30", endHour: "24:00", banedCells: ["b", "a", "b"] },
  "날짜 투표 표": { dates: ["2026-12-20", "2026-12-18"], startHour: undefined, endHour: undefined, banedCells: [] },
  "날짜 투표 표(빈 글자 시각)": { dates: ["2026-12-20"], startHour: "", endHour: null, banedCells: [] },
  "지난 표": { dates: ["2025-03-01"], startHour: "00:00", endHour: "24:00", banedCells: [] },
  "달력에 없는 날짜": { dates: ["2027-02-31"], startHour: "09:00", endHour: "18:00", banedCells: [] },
  "윤일": { dates: ["2028-02-29"], startHour: "09:00", endHour: "10:00", banedCells: [] },
  "윤년 아닌 해의 2월 29일": { dates: ["2027-02-29"], startHour: "09:00", endHour: "10:00", banedCells: [] },
  "시각 형식 틀림": { dates: ["2026-12-14"], startHour: "9:00", endHour: "18:00", banedCells: [] },
  "끝이 시작보다 이름": { dates: ["2026-12-14"], startHour: "18:00", endHour: "09:00", banedCells: [] },
  "날짜 없음": { dates: [], startHour: "09:00", endHour: "18:00", banedCells: [] },
  "금지 칸 없음": { dates: ["2026-12-14"], startHour: "09:00", endHour: "18:00" },
};
const CREATED = ["2026-12-12T03:00:00.000Z", "2026-12-16T08:59:59.999Z", "2026-12-16T09:00:00.000Z", "2026-12-16T09:00:00.001Z", "2030-01-01T00:00:00.000Z"];
const CELLS = [
  "2026-12-14-09:00", "2026-12-14-09:00", "2026-12-14-12:00", "2026-12-14-17:30", "2026-12-14-18:00", "2026-12-14-08:30",
  "2026-12-14-09:15", "2026-12-16-23:30", "2026-12-16-24:00", "2026-12-17-09:00", "2026-12-14", "2026-12-20", "2026-12-18",
  "2026-12-18", "2026-12-19", "2027-02-31", "2027-02-31-09:00", "2028-02-29-09:00", "2025-03-01-00:00", "2025-03-01-23:30",
  "", "아무 글자", "2026-12-14-9:00", "2026-12-14T09:00", 20261214, null, undefined, {}, ["2026-12-14-09:00"],
];

test("표 모양 대표값이 기존과 같다", () => {
  for (const [label, table] of Object.entries(TABLES)) {
    assert.equal(mine.scheduleFingerprint(table), legacy.scheduleFingerprint(table), label);
  }
});

test("기준값(마감·제외 사유)이 기존과 같다", () => {
  for (const [label, table] of Object.entries(TABLES)) {
    for (const created of CREATED) {
      for (const isAdmin of [false, true]) {
        const createdAt = new Date(created);
        const a = mine.createSnapshot(table, createdAt, isAdmin);
        const b = legacy.createSnapshot(table, createdAt, isAdmin);
        const at = `${label} / ${created} / 관리자 ${isAdmin}`;
        assert.equal(a.deadlineAt, b.deadlineAt ? b.deadlineAt.toISOString() : null, `마감: ${at}`);
        assert.equal(a.excludedReason, b.excludedReason, `제외 사유: ${at}`);
        assert.equal(a.createdAt, b.createdAt.toISOString(), at);
        assert.equal(a.version, b.version, at);
        assert.equal(a.scheduleFingerprint, b.scheduleFingerprint, at);
        assert.match(a.keySalt, /^[0-9a-f]{64}$/, at);
      }
    }
  }
});

test("유효한 칸 고르기가 기존과 같다", () => {
  for (const [label, table] of Object.entries(TABLES)) {
    assert.deepEqual(mine.validCellsOf(table, CELLS), legacy.validCellsOf(table, CELLS), label);
    for (const cell of CELLS) {
      assert.deepEqual(mine.validCellsOf(table, [cell]), legacy.validCellsOf(table, [cell]), `${label} / ${String(cell)}`);
    }
  }
  for (const cells of [null, undefined, "2026-12-14-09:00", {}]) {
    assert.deepEqual(mine.validCellsOf(TABLES["시간 표"], cells), legacy.validCellsOf(TABLES["시간 표"], cells));
  }
  assert.deepEqual(mine.validCellsOf(null, CELLS), legacy.validCellsOf(null, CELLS));
});

test("참여자 키가 기존과 같다", () => {
  const snapshot = { keySalt: "ab".repeat(32) };
  for (const name of ["민준", "a", " 공백 ", "😀", "가".repeat(15)]) {
    assert.equal(mine.participantKey(snapshot, name), legacy.participantKey(snapshot, name), name);
  }
});

// 기존 recordSchedule은 Mongo 안에서 계산하므로 여기서는 규칙을 직접 확인한다:
// 같은 이름은 가장 이른 시각 하나, 가장 이른 3명만, 세지 않는 저장은 null.
test("장부 규칙: 가장 이른 3명, 같은 이름은 한 번", () => {
  const table = TABLES["시간 표"];
  const snapshot = mine.createSnapshot(table, new Date("2026-12-12T00:00:00.000Z"));
  const cell = ["2026-12-14-09:00"];
  const save = (ledger, name, at, savedTimes = cell) => mine.ledgerAfterSave({
    table, snapshot, ledger, name, savedTimes, completedAt: new Date(at),
  });
  const keyOf = (name) => mine.participantKey(snapshot, name);

  let ledger = null;
  ledger = save(ledger, "가", "2026-12-12T01:00:00.000Z");
  assert.deepEqual(ledger.participants, [{ key: keyOf("가"), firstSavedAt: "2026-12-12T01:00:00.000Z" }]);
  assert.equal(ledger.scheduleChanged, false);

  ledger = save(ledger, "나", "2026-12-12T02:00:00.000Z");
  ledger = save(ledger, "가", "2026-12-12T03:00:00.000Z"); // 다시 저장해도 첫 시각 그대로
  assert.deepEqual(ledger.participants.map((p) => [p.key, p.firstSavedAt]), [
    [keyOf("가"), "2026-12-12T01:00:00.000Z"], [keyOf("나"), "2026-12-12T02:00:00.000Z"],
  ]);

  ledger = save(ledger, "다", "2026-12-12T04:00:00.000Z");
  ledger = save(ledger, "라", "2026-12-12T05:00:00.000Z"); // 넷째는 들어가지 않는다
  assert.deepEqual(ledger.participants.map((p) => p.key), [keyOf("가"), keyOf("나"), keyOf("다")]);

  // 늦게 도착했지만 더 이른 저장이면 앞에 끼고 맨 뒤가 밀려난다
  ledger = save(ledger, "마", "2026-12-12T01:30:00.000Z");
  assert.deepEqual(ledger.participants.map((p) => p.key), [keyOf("가"), keyOf("마"), keyOf("나")]);

  assert.equal(save(ledger, "바", "2026-12-12T06:00:00.000Z", ["2026-12-14-12:00"]), null, "금지 칸만");
  assert.equal(save(ledger, "바", "2026-12-12T06:00:00.000Z", []), null, "빈 저장");
  assert.equal(save(ledger, "바", "2026-12-11T23:59:59.999Z"), null, "만들기 전");
  assert.equal(save(ledger, "바", "2026-12-16T09:00:00.001Z"), null, "마감 뒤");
  assert.notEqual(save(ledger, "바", "2026-12-16T09:00:00.000Z"), undefined, "마감 시각 정각은 센다");

  const changed = mine.ledgerAfterSave({
    table: { ...table, endHour: "19:00" }, snapshot, ledger: null, name: "가", savedTimes: cell, completedAt: new Date("2026-12-12T01:00:00.000Z"),
  });
  assert.equal(changed.scheduleChanged, true, "표 모양이 바뀐 뒤의 저장");

  for (const excluded of [{ ...snapshot, excludedReason: "admin" }, { ...snapshot, excludedReason: "invalid_period" }, null]) {
    assert.equal(mine.ledgerAfterSave({ table, snapshot: excluded, ledger: null, name: "가", savedTimes: cell, completedAt: new Date("2026-12-12T01:00:00.000Z") }), null);
  }
});
