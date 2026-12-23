/**
 * 옛 방식(bcrypt) 비밀번호를 계산하는 Durable Object. 저장하는 것은 없다.
 * 보통 요청 안에서 계산하면 CPU 한도를 넘어, 몰릴 때 끊긴다(remote/oldPassword.mjs로 확인). Durable Object는 한도가 넉넉하다.
 * 옛 방식 비밀번호가 다 없어지면 이 파일과 wrangler.jsonc의 durable_objects를 지운다.
 */
import bcrypt from "bcryptjs";

export class OldPasswordCheck {
  async fetch(request) {
    const { password, stored } = await request.json();
    return Response.json({ matched: bcrypt.compareSync(password, stored) });
  }
}

/** 요청마다 새 작업자를 써서 여러 명이 몰려도 줄을 서지 않는다. */
export const checkOldPassword = async (env, password, stored) => {
  const checker = env.OLD_PASSWORD_CHECK.get(env.OLD_PASSWORD_CHECK.newUniqueId());
  const res = await checker.fetch("https://old-password-check/", { method: "POST", body: JSON.stringify({ password, stored }) });
  if (!res.ok) throw new Error(`옛 방식 비밀번호 계산이 ${res.status}로 답했다`);
  return (await res.json()).matched;
};
