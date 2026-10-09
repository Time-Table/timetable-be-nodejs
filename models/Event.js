const mongoose = require("mongoose");
const moment = require("moment-timezone");
const { TIMEZONE } = require("../utils/constants");

const EVENT_TTL_DAYS = 180;

const eventSchema = new mongoose.Schema({
  // 퍼널 단계 이름 (utils/funnels.js의 EVENTS)
  name: {
    type: String,
    required: true,
  },
  // 브라우저 단위 익명 식별자. 한 사람이 어느 단계까지 갔는지 이어붙이는 용도로만 쓴다.
  visitorId: {
    type: String,
    required: true,
  },
  tableId: {
    type: String,
    required: false,
  },
  // 유입 경로. 어느 채널이 실제로 사용자를 데려오는지 보기 위해 첫 진입에만 기록한다.
  source: {
    type: String,
    required: false,
  },
  // 화면 폭 기준 기기 구분 (mobile / tablet / desktop)
  device: {
    type: String,
    required: false,
  },
  // 생성 경로(2026-09-29 랜딩 A/B). 생성 퍼널 이벤트에서 랜딩 폼과 빠른 생성을 나눈다.
  // 이 필드를 넣기 전 이벤트와 헤더 외 경로에는 없다. 집계할 때는 없음으로 따로 센다.
  creationPath: {
    type: String,
    enum: ["landing", "quick_create"],
    required: false,
  },
  // 테이블 A/B(2026-09-29). 그 이벤트 때 보고 있던 표 화면. 실험이 켜진 뒤 표 이벤트에만 있다.
  // table_view에는 없다(FE가 표 정보를 받기 전에 보낸다). 배정과 ui_switch로 되살린다.
  uiVersion: {
    type: String,
    enum: ["A", "B"],
    required: false,
  },
  // 표 유형(2026-10-09 날짜 투표): time = 시간 표, date = 날짜 투표 표. 생성 이벤트와 표 이벤트에만 있다.
  // 이 필드를 넣기 전 기록과 표 정보를 받기 전 기록(table_view)에는 없다.
  tableType: {
    type: String,
    enum: ["time", "date"],
    required: false,
  },
  // 표 화면 A/B 2회차(2026-10-01). 화면 구간 ID, 탭 ID, 그 탭의 순번.
  viewId: { type: String, required: false },
  tabId: { type: String, required: false },
  seq: { type: Number, required: false },
  // 실패·상태 기록의 정해진 이유 값(eventService가 이름별로 허용한 값만 저장한다).
  reason: { type: String, required: false },
  // join_success: 새 참여(201)인지 다시 들어옴(200)인지.
  joinType: { type: String, enum: ["new", "returning"], required: false },
  // 기존 이벤트의 미설정 값도 집계할 때는 unknown으로 취급한다.
  tableRole: {
    type: String,
    enum: ["creator", "participant", "unknown"],
    required: false,
  },
  // KST 기준 날짜. Visiter 모델과 같은 방식으로 일자별 조회에 쓴다.
  date: {
    type: String,
    required: true,
    default: () => moment().tz(TIMEZONE).format("YYYY-MM-DD"),
  },
  // 무한정 쌓이지 않도록 TTL 인덱스를 건다.
  createdAt: {
    type: Date,
    default: Date.now,
    expires: 60 * 60 * 24 * EVENT_TTL_DAYS,
  },
});

// 기간별 퍼널 집계(date로 필터 → visitorId로 그룹)에 맞춘 인덱스
eventSchema.index({ date: 1, visitorId: 1 });

const Event = mongoose.model("Event", eventSchema);
module.exports = Event;
