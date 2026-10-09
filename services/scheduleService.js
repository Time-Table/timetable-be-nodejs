const User = require("../models/User");
const tableMutation = require("./tableMutation");
const activationService = require("./activationService");
const Schedule = require("../models/Schedule");
const { calculateTimeInfo, calculateSimpleTimeInfo } = require("../utils/scheduleHelper");
const Table = require("../models/Table");
const { isDateOnlyTable } = require("../utils/tableType");
const { validCellsOf } = require("../utils/activationDefinition");

const addSchedule = async (data, options = {}) => {
  const { tableId, name, availableTimes } = data;

  const result = await tableMutation.withTableMutation(tableId, async (session) => {
    // 날짜 투표 표(2026-10-09)는 후보 날짜 "YYYY-MM-DD"만 받는다(시간 칸·후보 밖 날짜는 버림, Codex 2차 지적). 시간 표는 지금처럼 그대로.
    const table = await Table.findOne({ tableId }).select("dates startHour endHour").session(session).lean();
    const unique = Array.from(new Set([...availableTimes]));
    const user = await User.findOneAndUpdate(
      { tableId, name },
      { availableTimes: isDateOnlyTable(table) ? validCellsOf(table, unique) : unique },
      { new: true, session }
    );
    if (!user) throw { status: 404, message: "유저를 찾을 수 없습니다." };
    const users = await User.find({ tableId }).session(session);
    const timeInfo = calculateTimeInfo(users);
    await Schedule.findOneAndUpdate({ tableId }, { timeInfo }, { upsert: true, session });
    return { userAvailableTimes: user.availableTimes, scheduleTimeInfo: timeInfo };
  });
  if (!options.skipStats) {
    await activationService.recordSchedule({ tableId, name, availableTimes: result.userAvailableTimes, completedAt: new Date() });
  }
  return result;
};

const generateSchedule = async (tableId) => tableMutation.withTableMutation(tableId, async (session) => {
  const users = await User.find({ tableId }).session(session);
  if (!users || users.length === 0) throw { status: 404, message: "No users found for the given TableId." };
  const timeInfo = calculateSimpleTimeInfo(users);
  await Schedule.findOneAndUpdate({ tableId }, { timeInfo }, { upsert: true, session });
  return timeInfo;
});

const getSchedule = async (tableId) => {
  const schedule = await Schedule.findOne({ tableId });
  return schedule ? schedule.timeInfo : null;
};

module.exports = {
  addSchedule,
  generateSchedule,
  getSchedule,
};
