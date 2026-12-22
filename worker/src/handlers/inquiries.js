import { fail, send } from "../lib/http.js";
import { newOid } from "../lib/ids.js";
import { VALIDATION_RULES, validators } from "../lib/legacy.js";
import { queryRaw } from "../lib/query.js";
import { runValidator } from "../lib/validate.js";

const TABLE_ID = /^[A-Za-z0-9-]{1,64}$/;
const VISITOR_ID = /^[A-Za-z0-9-]{1,64}$/;
// "/"로 시작하는 사이트 안 경로만 받는다. "//"나 역슬래시는 브라우저가 다른 도메인으로 읽으므로 막는다.
const FROM_PATH = /^\/(?![/\\])[^\s\\]{0,299}$/;
const VIEWPORT = /^\d{1,5}x\d{1,5}$/;
const TIME_ZONE = /^[A-Za-z0-9_+\-/]{1,64}$/;
const USER_AGENT_MAX_LENGTH = 300;
// ObjectId 모양(16진수 24자)만 받는다.
const INQUIRY_ID = /^[a-f0-9]{24}$/i;
const NOT_FOUND = "문의를 찾을 수 없습니다.";
const WRONG_ID = "문의 ID 형식이 올바르지 않습니다.";

const matches = (value, pattern) => (typeof value === "string" && pattern.test(value) ? value : null);
const isValidName = (value) =>
  typeof value === "string" && value.length <= VALIDATION_RULES.NAME.MAX_LENGTH && VALIDATION_RULES.NAME.REGEX.test(value);

/** 브라우저가 함께 보낸 정보. 자동으로 모은 값 때문에 문의가 막히면 안 되므로 틀린 값은 400 대신 버린다. */
const contextOf = (context, userAgent) => {
  const raw = context && typeof context === "object" ? context : {};
  return {
    name: isValidName(raw.name) ? raw.name : null,
    tableId: matches(raw.tableId, TABLE_ID),
    fromPath: matches(raw.fromPath, FROM_PATH),
    userAgent: typeof userAgent === "string" && userAgent ? userAgent.slice(0, USER_AGENT_MAX_LENGTH) : null,
    viewport: matches(raw.viewport, VIEWPORT),
    timeZone: matches(raw.timeZone, TIME_ZONE),
    visitorId: matches(raw.visitorId, VISITOR_ID),
  };
};

/**
 * POST /inquiries (공개). 문의 양식. 관리자 브라우저가 보낸 문의는 저장하지 않는다.
 * 사람에게 안 보이는 칸(website)이 채워졌으면 봇이므로 저장하지 않고 성공처럼 답한다.
 */
export const createInquiry = async (req) => {
  const { body } = req;
  const blocked = runValidator(validators.validateInquiry, body);
  if (blocked) return blocked;
  if (req.isAdmin) return send(200, { success: true, skipped: true });
  if (body.website) return send(201, { success: true });

  const { category, email, summary, detail, hope } = body;
  const trimmedHope = typeof hope === "string" ? hope.trim() : "";
  const ctx = contextOf(body.context, req.header("user-agent"));
  await req.db
    .prepare(
      "INSERT INTO inquiries (oid, category, email, summary, detail, hope, status, ctx_name, ctx_table_id, ctx_from_path, " +
        "ctx_user_agent, ctx_viewport, ctx_time_zone, ctx_visitor_id, created_at) VALUES (?, ?, ?, ?, ?, ?, 'new', ?, ?, ?, ?, ?, ?, ?, ?)",
    )
    .bind(
      newOid(), category, typeof email === "string" && email.trim() ? email.trim() : null, summary.trim(), detail.trim(),
      trimmedHope || null, ctx.name, ctx.tableId, ctx.fromPath, ctx.userAgent, ctx.viewport, ctx.timeZone, ctx.visitorId,
      new Date().toISOString(),
    )
    .run();
  return send(201, { success: true });
};

const CONTEXT_COLUMNS = {
  name: "ctx_name", tableId: "ctx_table_id", fromPath: "ctx_from_path", userAgent: "ctx_user_agent",
  viewport: "ctx_viewport", timeZone: "ctx_time_zone", visitorId: "ctx_visitor_id",
};

/** DB 한 줄 → 기존 응답 모양. 없는 값은 키를 두지 않는다. 처리 상태가 생기기 전의 문의는 "new"로 본다. */
const inquiryJson = (row) => {
  const out = { id: row.oid, status: row.status ?? "new", category: row.category };
  if (row.email !== null) out.email = row.email;
  out.summary = row.summary;
  out.detail = row.detail;
  if (row.hope !== null) out.hope = row.hope;
  const context = {};
  for (const [key, column] of Object.entries(CONTEXT_COLUMNS)) if (row[column] !== null) context[key] = row[column];
  if (Object.keys(context).length) out.context = context;
  out.createdAt = row.created_at;
  return out;
};

/** GET /admin/inquiries?limit= (관리자). 최신순 limit건(1~300, 기본 100)과 전체 건수. */
export const getInquiries = async (req) => {
  const limit = Math.min(Math.max(Math.floor(Number(queryRaw(req.query, "limit"))) || 100, 1), 300);
  const { db } = req;
  const [totalRes, rowsRes] = await db.batch([
    db.prepare("SELECT COUNT(*) AS count FROM inquiries"),
    db.prepare("SELECT * FROM inquiries ORDER BY created_at DESC, id DESC LIMIT ?").bind(limit),
  ]);
  return send(200, { success: true, data: { total: totalRes.results[0].count, inquiries: rowsRes.results.map(inquiryJson) } });
};

/** PATCH /admin/inquiries/:inquiryId (관리자). 처리 상태를 바꾼다. */
export const updateInquiryStatus = async (req) => {
  const { inquiryId } = req.params;
  const { status } = req.body;
  if (!INQUIRY_ID.test(inquiryId)) return fail(400, WRONG_ID);
  if (!VALIDATION_RULES.INQUIRY.STATUSES.includes(status)) return fail(400, "문의 상태가 올바르지 않습니다.");

  const row = await req.db
    .prepare("UPDATE inquiries SET status = ? WHERE oid = ? RETURNING oid, status")
    .bind(status, inquiryId.toLowerCase())
    .first();
  if (!row) return fail(404, NOT_FOUND);
  return send(200, { success: true, data: { id: row.oid, status: row.status } });
};

/** DELETE /admin/inquiries/:inquiryId (관리자). 문의를 지운다. 되돌릴 수 없다. */
export const deleteInquiry = async (req) => {
  const { inquiryId } = req.params;
  if (!INQUIRY_ID.test(inquiryId)) return fail(400, WRONG_ID);

  const deleted = await req.db.prepare("DELETE FROM inquiries WHERE oid = ?").bind(inquiryId.toLowerCase()).run();
  if (!deleted.meta.changes) return fail(404, NOT_FOUND);
  return send(200, { success: true });
};
