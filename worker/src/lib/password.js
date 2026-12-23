/**
 * 참여 비밀번호. 일정 수정용의 가벼운 잠금이다(사람 결정 2026-12: 약해도 된다).
 *   새 방식  "s1$소금$해시" : 소금 + SHA-256 한 번. Worker 안에서 확인한다.
 *   옛 방식  "$2b$10$..."   : bcrypt. 한 번 계산이 무거우므로 맞으면 새 방식으로 바꿔 저장해 한 사람이 한 번만 하게 한다.
 *                            기존 서버가 있는 동안(LEGACY_API)은 그쪽 POST /api/users/verify에 맡긴다.
 *                            주소가 없거나 기존 서버가 답하지 못하면 직접 계산한다(oldPasswordCheck.js). 기존 서버를 끄기 전에 LEGACY_API를 지워 미리 확인한다.
 *                            쓰기 멈춤 중에는 바꿔 저장하지 않는다(되돌리는 동안 D1이 바뀌지 않게).
 */
import { checkOldPassword } from "../oldPasswordCheck.js";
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

/** 기존 서버에 묻는다. 맞으면 true, 틀리면 false, 답을 못 받으면 null. */
const askLegacy = async (legacyApi, credentials) => {
  try {
    const res = await fetch(`${legacyApi}/api/users/verify`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(credentials),
      signal: AbortSignal.timeout(LEGACY_TIMEOUT_MS),
    });
    if (res.status === 200) return true;
    if (res.status === 401) return false;
    console.error(`기존 서버의 비밀번호 확인이 ${res.status}로 답해 직접 계산한다`);
  } catch (error) {
    console.error("기존 서버에 비밀번호를 묻지 못해 직접 계산한다:", error);
  }
  return null;
};

/** @returns {Promise<boolean>} 맞으면 true. */
export const checkPassword = async (req, { tableId, name, password, stored }) => {
  if (stored.startsWith("s1$")) {
    const [, salt, hash] = stored.split("$");
    return sameText(await sha256Hex(`${salt}:${password}`), hash);
  }

  const answer = req.env.LEGACY_API ? await askLegacy(req.env.LEGACY_API, { tableId, name, password }) : null;
  if (!(answer ?? await checkOldPassword(req.env, password, stored))) return false;

  if (isWriteStopped(req.env)) return true;
  // 다음부터는 Worker 안에서 확인하도록 새 방식으로 바꿔 둔다. 응답을 기다리게 하지 않는다.
  const upgraded = await hashPassword(password);
  req.ctx.waitUntil(
    req.db.prepare("UPDATE users SET password = ?1 WHERE table_id = ?2 AND name = ?3 AND password = ?4")
      .bind(upgraded, tableId, name, stored).run().catch((error) => console.error("비밀번호 방식 바꾸기 실패:", error)),
  );
  return true;
};
