import { fail, send } from "../lib/http.js";
import { safeEqual } from "../lib/admin.js";

/**
 * POST /admin/login (공개). 비밀번호가 맞으면 뒤 요청에 쓸 토큰을 준다. 비밀번호는 요청마다 오가지 않는다.
 * 글자가 아닌 비밀번호(숫자·객체)는 틀린 것으로 본다(기존 safeEqual과 같다).
 */
export const login = async (req) => {
  const expected = req.env.ADMIN_PASSWORD;
  if (!expected || !req.env.ADMIN_TOKEN) return fail(503, "관리자 인증이 서버에 설정되지 않았습니다.");
  const given = req.body.password || "";
  if (typeof given !== "string" || !(await safeEqual(given, expected))) return fail(401, "비밀번호가 틀렸습니다.");
  return send(200, { success: true, data: { token: req.env.ADMIN_TOKEN } });
};

/** GET /admin/verify (관리자). 문지기를 통과했으면 토큰이 맞다. */
export const verify = async () => send(200, { success: true });
