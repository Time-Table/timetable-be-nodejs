const mongoose = require("mongoose");
const Table = require("../models/Table");
const Schedule = require("../models/Schedule");
const DeletedUser = require("../models/DeletedUser");
const Chat = require("../models/Chat");
const User = require("../models/User");
const activationService = require("./activationService");
const { createSnapshot } = require("../utils/activationDefinition");
const { v4: uuid } = require("uuid");
const visitService = require("./visitService");
const { runTelemetry } = require("../utils/telemetry");
const { isBlankHour, isDateOnlyTable } = require("../utils/tableType");

const createTable = async (data, options = {}) => {
  const { title, dates, startHour, endHour, banedCells, creatorVisitorId } = data;
  const tableId = uuid();
  const createdAt = new Date();

  const table = new Table({
    title,
    tableId,
    createdAt,
    activationSnapshot: createSnapshot(data, createdAt, !!options.skipStats),
    dates,
    startHour,
    endHour,
    banedCells,
    creatorVisitorId: !options.skipStats && typeof creatorVisitorId === "string" &&
      creatorVisitorId.length > 0 && creatorVisitorId.length <= 64 ? creatorVisitorId : undefined,
  });

  const savedTable = await table.save();

  // 관리자가 테스트로 만든 테이블은 생성 카운터에 반영하지 않는다.
  if (!options.skipStats) {
    const updateFields = {
      todayTableCreateCount: 1,
      totalTableCreateCount: 1,
    };

    await Promise.all([
      runTelemetry("table_create_counter", () => visitService.updateVisitStats(updateFields)),
      activationService.recordCreation(savedTable),
    ]);
  } else {
    await activationService.recordCreation(savedTable);
  }

  return savedTable;
};

const getTableByTableId = async (tableId) => {
  return await Table.findOne({ tableId: tableId });
};

const getAllTables = async () => {
  const tables = await Table.find().sort({ createdAt: -1 }).lean();

  const userCounts = await User.aggregate([
    { $group: { _id: "$tableId", count: { $sum: 1 } } },
  ]);

  const countsMap = userCounts.reduce((acc, curr) => {
    acc[curr._id] = curr.count;
    return acc;
  }, {});

  return tables.map((t) => ({
    ...t,
    participantCount: countsMap[t.tableId] || 0,
  }));
};

/**
 * 관리자 수정(2026-10-09 날짜 투표): 시간 표와 날짜 투표 표는 서로 바꾸지 않는다. 참여자 저장값 형식이
 * ("YYYY-MM-DD-HH:mm"과 "YYYY-MM-DD") 달라 바꾸면 이미 넣은 값이 섞인다. 시각 키를 보내지 않으면 유형은 그대로다.
 */
const typeChangeError = (message) => Object.assign(new Error(message), { status: 400 });

const guardTableType = async (tableId, updateData) => {
  if (!updateData || typeof updateData !== "object") return updateData;
  // MongoDB 갱신 연산자($unset 등)는 아래 유형 검사를 건너뛸 수 있어 받지 않는다. 관리자 화면은 필드 값만 보낸다.
  if (Object.keys(updateData).some((key) => key.startsWith("$"))) throw typeChangeError("지원하지 않는 수정 형식입니다.");
  const touchesHours = "startHour" in updateData || "endHour" in updateData;
  if (!touchesHours) return updateData;
  const current = await Table.findOne({ tableId }).select("startHour endHour").lean();
  if (!current) return updateData;
  const next = { ...updateData };
  const nextStart = "startHour" in next ? next.startHour : current.startHour;
  const nextEnd = "endHour" in next ? next.endHour : current.endHour;
  const nextDateOnly = isBlankHour(nextStart) && isBlankHour(nextEnd);
  if (!nextDateOnly && (isBlankHour(nextStart) || isBlankHour(nextEnd))) {
    throw typeChangeError("시작 시간과 종료 시간은 함께 입력해주세요.");
  }
  if (nextDateOnly !== isDateOnlyTable(current)) {
    throw typeChangeError("시간 표와 날짜 투표 표는 서로 바꿀 수 없습니다.");
  }
  // 날짜 투표 표에 빈 시각이 오면 저장하지 않는다(빈 문자열이 남지 않게).
  if (nextDateOnly) {
    delete next.startHour;
    delete next.endHour;
  }
  return next;
};

const updateTable = async (tableId, updateData) => {
  const data = await guardTableType(tableId, updateData);
  const table = await Table.findOneAndUpdate({ tableId }, data, { new: true }).select("+activationSnapshot");
  await activationService.recordTableChange(table);
  return table;
};

const deleteTable = async (tableId) => {
  const table = await mongoose.connection.transaction(async (session) => {
    const deleted = await Table.findOneAndDelete({ tableId }, { session }).select("+activationSnapshot");
    if (!deleted) return null;
    // Sequential operations: the driver does not support parallel work in a transaction.
    await User.deleteMany({ tableId }, { session });
    await Schedule.deleteMany({ tableId }, { session });
    await DeletedUser.deleteMany({ tableId }, { session });
    await Chat.deleteMany({ tableId }, { session });
    return deleted;
  });
  await activationService.recordTableChange(table);
  return table;
};

module.exports = {
  createTable,
  getTableByTableId,
  getAllTables,
  updateTable,
  deleteTable,
};
