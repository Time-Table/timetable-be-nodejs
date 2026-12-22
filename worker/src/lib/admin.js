import { fail } from "./http.js";

const encoder = new TextEncoder();
const digest = async (value) => new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(String(value))));

/** 길이가 달라도 걸린 시간으로 값을 짐작하지 못하게 양쪽을 해시한 뒤 끝까지 비교한다(기존 safeEqual과 같은 뜻). */
export const safeEqual = async (a, b) => {
  const [left, right] = await Promise.all([digest(a), digest(b)]);
  let diff = 0;
  for (let i = 0; i < left.length; i += 1) diff |= left[i] ^ right[i];
  return diff === 0;
};

/** 관리자 API 문지기. 통과하면 null, 막으면 응답을 돌려준다. */
export const requireAdmin = async (req) => {
  const expected = req.env.ADMIN_TOKEN;
  if (!expected) return fail(503, "관리자 토큰이 서버에 설정되지 않았습니다.");
  const token = req.header("x-admin-token");
  if (!token || !(await safeEqual(token, expected))) return fail(401, "관리자 권한이 필요합니다.");
  return null;
};
