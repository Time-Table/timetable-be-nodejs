/**
 * 옛 방식(bcrypt) 비밀번호를 기존 서버 없이도 확인하는지 본다(src/lib/password.js).
 * 해시는 기존 서버가 쓰는 bcrypt 모듈로 만든다. 두 모듈의 답이 갈리면 기존 참여자가 못 들어온다.
 *   node --test test/
 */
import assert from "node:assert/strict";
import http from "node:http";
import { after, before, test } from "node:test";
import bcrypt from "bcrypt";
import { checkPassword } from "../src/lib/password.js";
import { OldPasswordCheck } from "../src/oldPasswordCheck.js";

const PASSWORD = "4821";
const stored = bcrypt.hashSync(PASSWORD, 10);
const OLD_PASSWORD_CHECK = { newUniqueId: () => "id", get: () => ({ fetch: (url, init) => new OldPasswordCheck().fetch(new Request(url, init)) }) };
let legacy, legacyUrl;
let legacyStatus = 200;
let asked = 0; // 기존 서버에 물은 횟수

before(async () => {
  legacy = http.createServer((req, res) => { asked += 1; res.writeHead(legacyStatus, { "content-type": "application/json" }); res.end("{}"); });
  await new Promise((resolve) => legacy.listen(0, "127.0.0.1", resolve));
  legacyUrl = `http://127.0.0.1:${legacy.address().port}`;
});
after(() => legacy.close());

/** 비밀번호를 확인하고 { matched, saved(바꿔 저장한 값), asked }를 돌려준다. */
const check = async (password, env = {}, hash = stored) => {
  asked = 0;
  let saved = null;
  const waiting = [];
  const db = { prepare: () => ({ bind: (upgraded) => ({ run: async () => { saved = upgraded; } }) }) };
  const matched = await checkPassword({ env: { OLD_PASSWORD_CHECK, ...env }, db, ctx: { waitUntil: (promise) => waiting.push(promise) } }, { tableId: "t", name: "서연", password, stored: hash });
  await Promise.all(waiting);
  return { matched, saved, asked };
};

test("기존 서버 주소가 없으면 직접 계산하고, 맞을 때만 새 방식으로 바꿔 저장한다", async () => {
  const right = await check(PASSWORD);
  assert.equal(right.matched, true);
  assert.match(right.saved, /^s1\$/);
  assert.equal((await check(PASSWORD, {}, right.saved)).matched, true, "바꿔 저장한 값으로도 들어온다");
  assert.deepEqual(await check("0000"), { matched: false, saved: null, asked: 0 });
});

test("쓰기 멈춤 중에는 직접 계산해도 바꿔 저장하지 않는다", async () => {
  assert.deepEqual(await check(PASSWORD, { WRITE_STOP: "1" }), { matched: true, saved: null, asked: 0 });
});

test("기존 서버가 답하면 그 답을 따른다", async () => {
  legacyStatus = 200;
  assert.equal((await check(PASSWORD, { LEGACY_API: legacyUrl })).asked, 1);
  legacyStatus = 401;
  assert.deepEqual(await check(PASSWORD, { LEGACY_API: legacyUrl }), { matched: false, saved: null, asked: 1 });
});

test("기존 서버가 꺼졌거나 이상한 답을 하면 직접 계산한다", async (t) => {
  t.mock.method(console, "error", () => {});
  for (const status of [201, 404, 500, 503]) {
    legacyStatus = status;
    assert.equal((await check(PASSWORD, { LEGACY_API: legacyUrl })).matched, true, `맞는 비밀번호, 기존 서버 ${status}`);
    assert.equal((await check("0000", { LEGACY_API: legacyUrl })).matched, false, `틀린 비밀번호, 기존 서버 ${status}`);
  }
  assert.equal((await check(PASSWORD, { LEGACY_API: "http://127.0.0.1:1" })).matched, true, "닿지 못함");
});

test("기존 서버의 bcrypt와 답이 같다", async () => {
  const passwords = ["1", "0222", "비밀번호", "a b\"c\\d", "🙂🙂", "가".repeat(24), "가".repeat(30), "x".repeat(80)];
  for (const password of passwords) {
    const hash = bcrypt.hashSync(password, 10);
    for (const typed of [password, `${password}x`, password.slice(0, -1) || "2", "가".repeat(24)]) {
      assert.equal((await check(typed, {}, hash)).matched, bcrypt.compareSync(typed, hash), `${password.slice(0, 10)}… ← ${typed.slice(0, 10)}… (${typed.length}글자)`);
    }
  }
});
