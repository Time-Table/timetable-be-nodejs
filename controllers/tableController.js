const tableService = require("../services/tableService");
const Sentry = require("@sentry/node");
const { isBlankHour } = require("../utils/tableType");

const createTable = async (req, res) => {
  const { title, dates, banedCells, creatorVisitorId } = req.body;
  // 날짜 투표 표(2026-10-09)는 시작·끝 시각을 저장하지 않는다(빈 문자열·null도 없음으로). 검사는 validateTableCreate가 끝냈다.
  const dateOnly = isBlankHour(req.body.startHour) && isBlankHour(req.body.endHour);
  const startHour = dateOnly ? undefined : req.body.startHour;
  const endHour = dateOnly ? undefined : req.body.endHour;

  try {
    const savedTable = await tableService.createTable(
      { title, dates, startHour, endHour, banedCells: dateOnly ? undefined : banedCells, creatorVisitorId },
      { skipStats: req.isAdmin },
    );

    res.status(200).json({
      success: true,
      code: 200,
      message: "테이블 등록 성공",
      data: { tableId: savedTable.tableId },
    });
  } catch (err) {
    Sentry.captureException(err);
    console.error("/api/create error:", err);
    res.status(400).json({ success: false, err: err, code: 400 });
  }
};

const getTableInfo = async (req, res) => {
  const { tableId } = req.params;

  if (!tableId) {
    return res.status(400).json({ success: false, message: "TableId를 받지 못했습니다." });
  }

  try {
    const tableData = await tableService.getTableByTableId(tableId);
    if (!tableData) {
      return res.status(404).json({
        success: false,
        message: "테이블을 찾을 수 없습니다.",
        queriedId: tableId,
      });
    }

    return res.status(200).json({ success: true, data: tableData });
  } catch (err) {
    Sentry.captureException(err);
    res.status(500).json({ success: false, message: "서버 오류가 발생했습니다.", err });
  }
};

const getAllTables = async (req, res) => {
  try {
    const tables = await tableService.getAllTables();
    return res.status(200).json({ success: true, data: tables });
  } catch (err) {
    Sentry.captureException(err);
    res.status(500).json({ success: false, message: "서버 오류가 발생했습니다.", err });
  }
};

const updateTable = async (req, res) => {
  const { tableId } = req.params;
  try {
    const updatedTable = await tableService.updateTable(tableId, req.body);
    if (!updatedTable) return res.status(404).json({ success: false, message: "테이블을 찾을 수 없습니다." });
    return res.status(200).json({ success: true, data: updatedTable });
  } catch (err) {
    if (err?.status === 400) return res.status(400).json({ success: false, message: err.message });
    Sentry.captureException(err);
    res.status(500).json({ success: false, message: "서버 오류", err });
  }
};

const deleteTable = async (req, res) => {
  const { tableId } = req.params;
  try {
    const deletedTable = await tableService.deleteTable(tableId);
    if (!deletedTable) return res.status(404).json({ success: false, message: "테이블을 찾을 수 없습니다." });
    return res.status(200).json({ success: true, message: "삭제 완료" });
  } catch (err) {
    Sentry.captureException(err);
    res.status(500).json({ success: false, message: "서버 오류", err });
  }
};

module.exports = {
  createTable,
  getTableInfo,
  getAllTables,
  updateTable,
  deleteTable,
};
