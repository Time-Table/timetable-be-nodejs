const assert = require("node:assert/strict");
const { test } = require("node:test");
const bcrypt = require("bcrypt");
const User = require("../models/User");

const userWith = (password) => new User({ tableId: "t", name: "이름", password });

test("기존 방식(bcrypt) 비밀번호를 확인한다", async () => {
  const user = userWith(await bcrypt.hash("4821", 4));
  assert.equal(await user.comparePassword("4821"), true);
  assert.equal(await user.comparePassword("4822"), false);
});

// Cloudflare로 옮긴 서버(worker/src/lib/password.js의 hashPassword)가 만든 값이다.
test("옮긴 서버의 방식(s1) 비밀번호를 확인한다", async () => {
  const user = userWith("s1$3867c3def3c18445$2521bf0ad241d85b6a51b3cc77dbf83b15bafe9f022d0f18ce37e1abc2052590");
  assert.equal(await user.comparePassword("4821"), true);
  assert.equal(await user.comparePassword("4822"), false);
  assert.equal(await user.comparePassword(""), false);
});
