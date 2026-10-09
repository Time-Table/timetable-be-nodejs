const mongoose = require("mongoose");

const tableSchema = new mongoose.Schema(
  {
    title: {
      type: String,
      required: true,
      maxlength: 50,
    },
    tableId: {
      type: String,
      required: true,
      unique: true,
    },
    // 통계 전용. 생성 브라우저와 이후 표 이용을 연결하며 인증에 사용하지 않는다.
    creatorVisitorId: {
      type: String,
      maxlength: 64,
      immutable: true,
      select: false,
    },
    // Server-owned creation snapshot. Never expose or accept it over the public API.
    activationSnapshot: {
      type: new mongoose.Schema({
        version: Number, createdAt: Date, deadlineAt: Date, excludedReason: String,
        keySalt: String, scheduleFingerprint: String,
      }, { _id: false }),
      immutable: true,
      select: false,
    },
    dates: [
      {
        type: String,
        required: true,
      },
    ],
    // 시간 표의 하루 시간 범위(HH:mm, 끝은 24:00까지). 날짜 투표 표(2026-10-09)는 둘 다 없다.
    startHour: {
      type: String,
      required: false,
    },
    endHour: {
      type: String,
      required: false,
    },
    banedCells: [
      {
        type: String,
        required: false,
      },
    ],
    // expiresAfter: {
    //   type: Date,
    //   required: false,
    // },
  },
  {
    timestamps: true,
    toJSON: {
      transform: (_doc, value) => {
        delete value.creatorVisitorId;
        delete value.activationSnapshot;
        return value;
      },
    },
  }
);

const Table = mongoose.model("Table", tableSchema);
module.exports = Table;
