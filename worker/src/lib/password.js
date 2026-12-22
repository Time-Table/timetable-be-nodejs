/**
 * 참여 비밀번호. 일정 수정용의 가벼운 잠금이다(사람 결정 2026-12: 약해도 된다).
 *   새 방식  "s1$소금$해시" : 소금 + SHA-256 한 번. Worker 안에서 확인한다.
 *   옛 방식  "$2b$10$..."   : bcrypt. Worker에서 계산하기에는 무겁다.
 *                            확인만 기존 서버의 POST /api/users/verify에 맡기고, 맞으면 새 방식으로 바꿔 저장한다.
 *                            쓰기 멈춤 중에는 바꿔 저장하지 않는다(되돌리는 동안 D1이 바뀌지 않게).
 */
import { isWriteStopped } from "./writeStop.js";

const encoder = new TextEncoder();
const hex = (bytes) => Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
const sha256Hex = async (text) => hex(new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(text))));

export const hashPassword = async (password) => {
  const salt = hex(crypto.getRandomValues(new Uint8Array(8)));
  return `s1$${salt}$${await sha256Hex(`${salt}:${password}`)}`;
};

const sameText = (a, b) => {
  let diff = a.length ^ b.length;
  for (let i = 0; i < Math.min(a.length, b.length); i += 1) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
};

const LEGACY_TIMEOUT_MS = 5000;

/**
 * @returns {Promise<boolean>} 맞으면 true. 옛 방식인데 기존 서버에 물을 수 없으면 오류를 던진다(500으로 나간다).
 */
export const checkPassword = async (req, { tableId, name, password, stored }) => {
  if (stored.startsWith("s1$")) {
    const [, salt, hash] = stored.split("$");
    return sameText(await sha256Hex(`${salt}:${password}`), hash);
  }

  if (!req.env.LEGACY_API) throw new Error("옛 방식 비밀번호를 확인할 기존 서버 주소(LEGACY_API)가 없다");
  const res = await fetch(`${req.env.LEGACY_API}/api/users/verify`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ tableId, name, password }),
    signal: AbortSignal.timeout(LEGACY_TIMEOUT_MS),
  });
  if (res.status === 401) return false;
  if (res.status !== 200) throw new Error(`기존 서버의 비밀번호 확인이 ${res.status}로 답했다`);

  if (isWriteStopped(req.env)) return true;
  // 다음부터는 Worker 안에서 확인하도록 새 방식으로 바꿔 둔다. 응답을 기다리게 하지 않는다.
  const upgraded = await hashPassword(password);
  req.ctx.waitUntil(
    req.db.prepare("UPDATE users SET password = ?1 WHERE table_id = ?2 AND name = ?3 AND password = ?4")
      .bind(upgraded, tableId, name, stored).run().catch((error) => console.error("비밀번호 방식 바꾸기 실패:", error)),
  );
  return true;
};
