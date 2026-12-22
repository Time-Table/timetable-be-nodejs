import { fail, send } from "../lib/http.js";
import { newOid } from "../lib/ids.js";
import { validators } from "../lib/legacy.js";
import { TABLE_NOT_FOUND, bump } from "../lib/tableState.js";
import { repeatedQuery, runValidator, wrongText } from "../lib/validate.js";

/** 대화 한 줄 → 기존 응답 모양({name, message, timestamp, _id}). */
const chatJson = (row) => {
  const out = { name: row.name, message: row.message };
  if (row.timestamp !== null) out.timestamp = row.timestamp;
  out._id = row.oid;
  return out;
};

/** GET /chats?tableId= (공개) */
export const getChats = async (req) => {
  const blocked = repeatedQuery(req.query, "tableId");
  if (blocked) return blocked;
  const tableId = req.query.get("tableId");
  if (!tableId) return fail(400, "tableId를 입력하세요.");

  const { results } = await req.db
    .prepare("SELECT oid, name, message, timestamp FROM chats WHERE table_id = ? ORDER BY id")
    .bind(tableId)
    .all();
  if (results.length === 0) {
    return send(201, { success: true, message: "채팅 기록이 없습니다.", queriedId: tableId, status: 201 });
  }
  return send(200, { success: true, data: results.map(chatJson), status: 200 });
};

/** POST /chats (공개). 표가 있을 때만 대화 한 줄을 덧붙인다. 이름이 참여자인지는 보지 않는다(기존과 같다). */
export const postChat = async (req) => {
  const { body, db } = req;
  const blocked = wrongText(body, ["tableId", "name", "message"]) || runValidator(validators.validateChatPost, body);
  if (blocked) return blocked;
  const { tableId, name, message } = body;

  const [inserted] = await db.batch([
    db.prepare(
      "INSERT INTO chats (oid, table_id, name, message, timestamp) SELECT ?, ?, ?, ?, ? " +
        "WHERE EXISTS (SELECT 1 FROM tables WHERE table_id = ?)",
    ).bind(newOid(), tableId, name, message, new Date().toISOString(), tableId),
    bump(db, tableId),
  ]);
  if (inserted.meta.changes !== 1) return send(404, { status: 404, message: TABLE_NOT_FOUND });
  return send(200, { success: true, message: "채팅 메시지가 저장되었습니다." });
};
