const test = require("node:test");
const assert = require("node:assert/strict");

process.env.ADMIN_TOKEN = "test-admin-token";

const Table = require("../models/Table");
const Event = require("../models/Event");
const User = require("../models/User");
const Experiment = require("../models/Experiment");
const TableActivation = require("../models/TableActivation");
const tableService = require("../services/tableService");
const { createTable, updateTable } = require("../controllers/tableController");
const { validateTableCreate } = require("../middlewares/validators");
const { createSnapshot, hasValidCell, validCellsOf } = require("../utils/activationDefinition");
const { isDateOnlyTable, tableTypeOf } = require("../utils/tableType");
const { deadlineFor } = require("../services/participationReportService");
const { recordEvent } = require("../services/eventService");
const { getReport } = require("../services/tableAbService");
const { tableUiFor } = require("../utils/tableExperiment");

// 날짜 투표 표(2026-10-09, 하네스 specs/api-contract.md "날짜 투표 표"). 시작·끝 시각이 없고 저장값은 "YYYY-MM-DD"다.

const fakeRes = () => {
  const res = { statusCode: 200, body: null };
  res.status = (code) => { res.statusCode = code; return res; };
  res.json = (body) => { res.body = body; return res; };
  return res;
};

const runValidator = (body) => {
  const res = fakeRes();
  let passed = false;
  validateTableCreate({ body }, res, () => { passed = true; });
  return { passed, status: res.statusCode, message: res.body?.message };
};

const base = { title: "동아리 회식", dates: ["2026-10-20", "2026-10-21"] };

test("생성 검사: 시작·끝 시각을 둘 다 비우면 날짜 투표로 통과, 하나만 비우면 400, 둘 다 있으면 기존 검사", () => {
  assert.equal(runValidator({ ...base }).passed, true, "둘 다 없음");
  assert.equal(runValidator({ ...base, startHour: "", endHour: "" }).passed, true, "빈 문자열");
  assert.equal(runValidator({ ...base, startHour: null, endHour: null }).passed, true, "null");
  for (const hours of [{ startHour: "09:00" }, { endHour: "18:00" }, { startHour: "09:00", endHour: "" }, { startHour: null, endHour: "18:00" }]) {
    const result = runValidator({ ...base, ...hours });
    assert.equal(result.passed, false, JSON.stringify(hours));
    assert.equal(result.status, 400);
  }
  assert.equal(runValidator({ ...base, startHour: "09:00", endHour: "18:00" }).passed, true);
  assert.equal(runValidator({ ...base, startHour: "18:00", endHour: "09:00" }).status, 400, "끝이 시작보다 빠름");
  assert.equal(runValidator({ ...base, startHour: 9, endHour: 18 }).status, 400, "문자열이 아닌 시각");
  // 제목·날짜 검사는 날짜 투표에도 그대로다.
  assert.equal(runValidator({ ...base, title: "" }).status, 400);
  assert.equal(runValidator({ ...base, dates: ["2026/10/20"] }).status, 400);
});

test("생성: 빈 시각은 저장하지 않고 서비스에 넘기지 않는다", async (t) => {
  const calls = [];
  t.mock.method(tableService, "createTable", async (data) => { calls.push(data); return { tableId: "new-id" }; });
  const res = fakeRes();
  await createTable({ body: { ...base, startHour: "", endHour: "", banedCells: ["2026-10-20-09:00"] }, isAdmin: false }, res);
  assert.equal(res.statusCode, 200);
  assert.equal(calls[0].startHour, undefined);
  assert.equal(calls[0].endHour, undefined);
  assert.equal(calls[0].banedCells, undefined, "날짜 투표 표는 잠근 칸도 저장하지 않는다");
  await createTable({ body: { ...base, startHour: "09:00", endHour: "18:00" }, isAdmin: false }, fakeRes());
  assert.deepEqual([calls[1].startHour, calls[1].endHour], ["09:00", "18:00"]);

  const doc = new Table({ title: "t", tableId: "t", dates: base.dates });
  assert.equal(doc.validateSync(), undefined, "시각 없는 표도 모델 검사를 통과한다");
  assert.equal(doc.toJSON().startHour, undefined);
});

test("유형 판정: 시각이 둘 다 없을 때만 날짜 투표", () => {
  assert.equal(isDateOnlyTable({ dates: base.dates }), true);
  assert.equal(isDateOnlyTable({ dates: base.dates, startHour: "", endHour: null }), true);
  assert.equal(isDateOnlyTable({ dates: base.dates, startHour: "09:00", endHour: "18:00" }), false);
  assert.equal(tableTypeOf({ startHour: "09:00", endHour: "18:00" }), "time");
  assert.equal(tableTypeOf({}), "date");
  assert.equal(isDateOnlyTable(null), false);
});

test("마감: 날짜 투표 표는 마지막 후보일 24:00(한국시간)", () => {
  const createdAt = new Date("2026-10-09T00:00:00Z");
  const snapshot = createSnapshot({ dates: ["2026-10-21", "2026-10-20"] }, createdAt);
  assert.equal(snapshot.deadlineAt.toISOString(), "2026-10-21T15:00:00.000Z");
  assert.equal(snapshot.excludedReason, null);
  assert.equal(createSnapshot({ dates: ["2026-10-01"] }, createdAt).excludedReason, "invalid_period", "이미 지난 날짜");
  assert.equal(createSnapshot({ dates: ["2026-02-30"] }, createdAt).excludedReason, "invalid_period");
  assert.equal(createSnapshot({ dates: base.dates }, createdAt, true).excludedReason, "admin");

  assert.equal(deadlineFor({ dates: ["2026-10-21", "2026-10-20"], createdAt }).toISOString(), "2026-10-21T15:00:00.000Z");
  assert.equal(deadlineFor({ dates: ["2026-10-21"], startHour: "09:00", endHour: "18:00", createdAt }).toISOString(),
    "2026-10-21T09:00:00.000Z", "시간 표는 그대로 끝 시각");
  assert.equal(deadlineFor({ dates: ["2026-10-21"], startHour: "09:00", endHour: "bad", createdAt }), null);
  assert.equal(deadlineFor({ dates: ["2026-10-21"], startHour: "09:00", createdAt }), null, "끝 시각만 없는 표는 날짜 투표가 아니다");
});

test("유효 입력: 날짜 투표 표는 후보 날짜만, 시간 표는 기존 칸 규칙 그대로", () => {
  const dateTable = { dates: ["2026-10-20", "2026-10-21"] };
  assert.equal(hasValidCell(dateTable, ["2026-10-20"]), true);
  assert.equal(hasValidCell(dateTable, ["2026-10-22"]), false, "후보가 아닌 날짜");
  assert.equal(hasValidCell(dateTable, ["2026-10-20-09:00"]), false, "시간 칸 형식");
  assert.equal(hasValidCell(dateTable, []), false);
  assert.equal(hasValidCell(dateTable, "2026-10-20"), false);
  assert.deepEqual(validCellsOf(dateTable, ["2026-10-21", "2026-10-21", "bad", "2026-10-20"]), ["2026-10-21", "2026-10-20"]);

  const timeTable = { dates: ["2026-10-20"], startHour: "09:00", endHour: "10:00", banedCells: ["2026-10-20-09:30"] };
  assert.deepEqual(validCellsOf(timeTable, ["2026-10-20-09:00", "2026-10-20-09:30", "2026-10-20-10:00", "2026-10-20"]), ["2026-10-20-09:00"]);
  assert.equal(hasValidCell(timeTable, ["2026-10-20"]), false, "시간 표에 날짜 값");
});

test("일정 저장: 날짜 투표 표는 후보 날짜 값만 저장하고, 시간 표는 그대로 둔다(Codex 2차 지적)", async (t) => {
  const scheduleService = require("../services/scheduleService");
  const tableMutation = require("../services/tableMutation");
  const Schedule = require("../models/Schedule");
  const activationService = require("../services/activationService");
  let stored = { dates: ["2026-10-20", "2026-10-21"] };
  t.mock.method(tableMutation, "withTableMutation", async (_, write) => write(null));
  t.mock.method(Table, "findOne", () => ({ select: () => ({ session: () => ({ lean: async () => stored }) }) }));
  const updates = [];
  t.mock.method(User, "findOneAndUpdate", async (filter, update) => { updates.push(update.availableTimes); return { availableTimes: update.availableTimes }; });
  t.mock.method(User, "find", () => ({ session: async () => [] }));
  t.mock.method(Schedule, "findOneAndUpdate", async () => null);
  t.mock.method(activationService, "recordSchedule", async () => {});
  const input = { tableId: "D", name: "민준", availableTimes: ["2026-10-21", "2026-10-21-09:00", "2026-10-25", "2026-10-20", "2026-10-21"] };
  const result = await scheduleService.addSchedule(input);
  assert.deepEqual(updates[0], ["2026-10-21", "2026-10-20"]);
  assert.deepEqual(result.userAvailableTimes, ["2026-10-21", "2026-10-20"]);
  stored = { dates: ["2026-10-20"], startHour: "09:00", endHour: "18:00" };
  await scheduleService.addSchedule({ ...input, availableTimes: ["2026-10-20-09:00", "anything"] });
  assert.deepEqual(updates[1], ["2026-10-20-09:00", "anything"], "시간 표 저장 규칙은 바꾸지 않는다");
});

test("관리자 수정: 시간 표와 날짜 투표 표는 서로 바꾸지 못하고, 시각 키가 없으면 그대로 저장한다", async (t) => {
  let stored = { startHour: "09:00", endHour: "18:00" };
  t.mock.method(Table, "findOne", () => ({ select: () => ({ lean: async () => stored }) }));
  const saved = [];
  t.mock.method(Table, "findOneAndUpdate", (filter, data) => {
    saved.push(data);
    return { select: async () => ({ tableId: filter.tableId, ...data }) };
  });

  const call = async (body) => {
    const res = fakeRes();
    await updateTable({ params: { tableId: "T" }, body }, res);
    return res;
  };
  // 시간 표 → 날짜 투표
  let res = await call({ startHour: "", endHour: "" });
  assert.equal(res.statusCode, 400);
  assert.match(res.body.message, /바꿀 수 없습니다/);
  // 하나만 비움
  res = await call({ endHour: "" });
  assert.equal(res.statusCode, 400);
  // MongoDB 갱신 연산자로 유형 검사를 건너뛰지 못한다(Codex 1차 지적)
  res = await call({ $unset: { startHour: 1, endHour: 1 } });
  assert.equal(res.statusCode, 400);
  res = await call({ $set: { title: "x" } });
  assert.equal(res.statusCode, 400);
  // 시각 범위만 바꿈, 제목만 바꿈
  assert.equal((await call({ startHour: "10:00", endHour: "20:00" })).statusCode, 200);
  assert.equal((await call({ title: "새 제목" })).statusCode, 200);

  stored = {};
  // 날짜 투표 → 시간 표
  res = await call({ startHour: "09:00", endHour: "18:00" });
  assert.equal(res.statusCode, 400);
  // 날짜 투표 표에 빈 시각을 보내면 시각 키를 지우고 저장한다
  saved.length = 0;
  res = await call({ title: "날짜만", startHour: "", endHour: "" });
  assert.equal(res.statusCode, 200);
  assert.deepEqual(saved[0], { title: "날짜만" });
});

test("이벤트: 표 유형은 생성·표 이벤트에서 두 값만 저장한다", async (t) => {
  t.mock.method(Table, "findOne", () => ({ select: () => ({ lean: async () => null }) }));
  t.mock.method(Event, "create", async (data) => data);
  assert.equal((await recordEvent({ name: "create_success", visitorId: "v", tableId: "t", tableType: "date" })).tableType, "date");
  assert.equal((await recordEvent({ name: "create_submit", visitorId: "v", tableType: "time" })).tableType, "time");
  assert.equal((await recordEvent({ name: "schedule_save", visitorId: "v", tableId: "t", tableType: "date" })).tableType, "date");
  assert.equal((await recordEvent({ name: "schedule_save", visitorId: "v", tableId: "t", tableType: "week" })).tableType, undefined);
  assert.equal((await recordEvent({ name: "landing_view", visitorId: "v", tableType: "date" })).tableType, undefined);
});

test("실패 기록: 실험 밖(화면 값 없음)에서도 저장하고, 화면 기록(ui_view·ui_vote)은 여전히 화면 값이 있어야 한다", async (t) => {
  t.mock.method(Table, "findOne", () => ({ select: () => ({ lean: async () => null }) }));
  t.mock.method(Event, "create", async (data) => data);
  const plain = { visitorId: "v", tableId: "t", tabId: "tab-1", seq: 1 };
  const join = await recordEvent({ name: "join_fail", ...plain, reason: "server", tableType: "date" });
  assert.equal(join.reason, "server");
  assert.equal(join.uiVersion, undefined);
  assert.equal(join.tableType, "date");
  assert.equal((await recordEvent({ name: "save_fail", ...plain, reason: "network" })).reason, "network");
  assert.equal((await recordEvent({ name: "ui_load_fail", ...plain, reason: "chunk_failed" })).reason, "chunk_failed");
  assert.equal(await recordEvent({ name: "join_fail", ...plain, reason: "모르는 값" }), null, "이유 값 검사는 그대로");
  assert.equal(await recordEvent({ name: "join_fail", visitorId: "v", reason: "server" }), null, "표 ID는 여전히 필요");
  assert.equal(await recordEvent({ name: "ui_view", ...plain, viewId: "view-1" }), null);
  assert.equal(await recordEvent({ name: "ui_vote", ...plain, reason: "vote" }), null);
});

const chain = (value, methods) => {
  const obj = {};
  for (const m of methods) obj[m] = () => obj;
  obj.lean = async () => value;
  return obj;
};

test("표 A/B 보고서: 화면 값 없는 실패 기록과 날짜 투표 표는 세지 않는다", async (t) => {
  const startedAt = new Date("2026-10-10T00:00:00Z");
  const now = new Date("2026-10-30T00:00:00Z");
  t.mock.method(Experiment, "findOne", () => ({ lean: async () => ({ key: "table-ab-2", startedAt }) }));
  const V_A = "00000000-0000-4000-8000-000000000000";
  const V_B = "11111111-1111-4111-8111-111111111111";
  assert.deepEqual([tableUiFor(V_A), tableUiFor(V_B)], ["A", "B"]);
  const at = (h) => new Date(+startedAt + h * 3600 * 1000);
  const events = [
    { name: "ui_view", visitorId: V_B, tableId: "T1", uiVersion: "B", viewId: "b1", tabId: "x", seq: 1, createdAt: at(1) },
    { name: "ui_load_fail", visitorId: V_B, tableId: "T1", uiVersion: "B", reason: "chunk_retry", createdAt: at(1.1) },
    // 날짜 투표 표에서 실험 밖으로 남은 실패 기록(화면 값 없음)
    { name: "ui_load_fail", visitorId: V_A, tableId: "D1", reason: "chunk_failed", createdAt: at(2) },
    { name: "join_fail", visitorId: V_A, tableId: "D1", reason: "server", createdAt: at(2.1) },
    { name: "save_fail", visitorId: V_A, tableId: "D1", reason: "network", createdAt: at(2.2) },
    // 날짜 투표 표 화면 기록이 잘못 들어와도 대상 표가 되지 않는다
    { name: "ui_view", visitorId: V_A, tableId: "D1", uiVersion: "A", viewId: "a1", tabId: "y", seq: 1, createdAt: at(3) },
  ];
  t.mock.method(Event, "find", () => chain(events, ["select", "sort", "maxTimeMS"]));
  t.mock.method(Event, "distinct", () => ({ maxTimeMS: async () => [] }));
  t.mock.method(Table, "find", () => chain([
    { tableId: "T1", dates: ["2026-10-11"], startHour: "09:00", endHour: "20:00", createdAt: at(-1) },
    { tableId: "D1", dates: ["2026-10-11"], createdAt: at(-1) },
  ], ["select", "maxTimeMS"]));
  t.mock.method(User, "aggregate", () => ({ option: async () => [{ _id: "T1", count: 1 }, { _id: "D1", count: 5 }] }));
  t.mock.method(TableActivation, "find", () => chain([], ["select", "maxTimeMS"]));

  const report = await getReport(now);
  assert.equal(report.tables.closed, 1, "날짜 투표 표는 마감된 표 목록에서도 빠진다");
  assert.equal(report.tables.qualifying, 0);
  assert.deepEqual(report.failures.B.load, { people: 1, retried: 1, retryRate: 100, failed: 0, failedRate: 0 });
  assert.equal(report.failures.A.join.failed, 0);
  assert.equal(report.failures.A.save.failed, 0);
});
