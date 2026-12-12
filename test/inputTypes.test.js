const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const { startTestServer } = require("./helpers/testApp");
const { WRONG_TYPE_MESSAGE, hasWrongType } = require("../utils/textInput");
const { validateUserJoin, validateChatPost, validateScheduleAdd } = require("../middlewares/validators");

/**
 * 글자여야 하는 값(표 ID·이름·비밀번호·메시지)에 다른 것이 오면 DB에 닿기 전에 400으로 거절하는지 본다.
 *
 * 왜 필요한가: 이 값들은 DB 조건에 그대로 들어간다. 객체가 오면 Mongoose가 조건(연산자)으로 실행해서
 * 표 링크를 모르는 사람이 다른 표의 참여자를 읽거나 남의 입력을 바꿀 수 있었다(2026-12-13 수정).
 *
 * 테스트용 앱은 DB에 연결하지 않는다. DB까지 간 요청은 500이 되므로 "400이면 DB에 닿지 않았다"가 성립한다.
 */

const CONDITION = { $ne: "" }; // DB가 조건으로 실행할 수 있는 모양
const WRONG_VALUES = [["조건 객체", CONDITION], ["배열", ["a"]], ["숫자", 1234], ["참거짓", true]];

const send = (base, method, pathname, body) =>
  fetch(`${base}${pathname}`, {
    method,
    headers: body === undefined ? {} : { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });

// [메서드, 경로, 정상 본문, 글자여야 하는 칸]
const BODY_ENTRANCES = [
  ["POST", "/api/users", { tableId: "t1", name: "민준", password: "1234" }, ["tableId", "name", "password"]],
  ["POST", "/api/users/verify", { tableId: "t1", name: "민준", password: "1234" }, ["tableId", "name", "password"]],
  ["DELETE", "/api/users", { tableId: "t1", name: "민준", password: "1234" }, ["tableId", "name", "password"]],
  ["POST", "/api/schedules", { tableId: "t1", name: "민준", availableTimes: [] }, ["tableId", "name"]],
  ["POST", "/api/schedules/generation", { tableId: "t1" }, ["tableId"]],
  ["POST", "/api/chats", { tableId: "t1", name: "민준", message: "안녕하세요" }, ["tableId", "name", "message"]],
];
const QUERY_ENTRANCES = ["/api/users", "/api/chats", "/api/schedules"];

test("본문의 표 ID·이름·비밀번호·메시지가 글자가 아니면 400으로 거절한다", async (t) => {
  const { base, close } = await startTestServer();
  t.after(close);

  for (const [method, pathname, valid, fields] of BODY_ENTRANCES) {
    for (const field of fields) {
      for (const [label, value] of WRONG_VALUES) {
        const res = await send(base, method, pathname, { ...valid, [field]: value });
        const at = `${method} ${pathname} · ${field}에 ${label}`;
        assert.equal(res.status, 400, at);
        assert.deepEqual(await res.json(), { success: false, message: WRONG_TYPE_MESSAGE }, at);
      }
    }
  }
});

test("모든 칸을 조건 객체로 채워도 400으로 거절한다", async (t) => {
  const { base, close } = await startTestServer();
  t.after(close);

  for (const [method, pathname, valid, fields] of BODY_ENTRANCES) {
    const body = { ...valid, ...Object.fromEntries(fields.map((field) => [field, CONDITION])) };
    const res = await send(base, method, pathname, body);
    assert.equal(res.status, 400, `${method} ${pathname}`);
    assert.equal((await res.json()).message, WRONG_TYPE_MESSAGE, `${method} ${pathname}`);
  }
});

test("주소의 tableId에 조건을 넣거나 두 번 보내면 400으로 거절한다", async (t) => {
  const { base, close } = await startTestServer();
  t.after(close);

  for (const pathname of QUERY_ENTRANCES) {
    // 대괄호 모양은 객체로 풀리지 않아 tableId가 없는 요청이 된다(각 경로의 기존 "없음" 문구).
    for (const query of ["tableId[$ne]=x", "tableId[$in][]=a", "tableId[a][b]=c"]) {
      const res = await send(base, "GET", `${pathname}?${query}`);
      assert.equal(res.status, 400, `${pathname}?${query}`);
      assert.equal((await res.json()).success, false, `${pathname}?${query}`);
    }
    const twice = await send(base, "GET", `${pathname}?tableId=a&tableId=b`);
    assert.equal(twice.status, 400, `${pathname} 두 번`);
    assert.equal((await twice.json()).message, WRONG_TYPE_MESSAGE, `${pathname} 두 번`);
  }
});

test("글자로 온 정상 요청은 이 확인에 걸리지 않는다", async (t) => {
  const { base, close } = await startTestServer();
  t.after(close);

  // DB가 없어 500이 난다. 400이 아니라는 것만 본다(형식 확인을 지나 DB까지 갔다는 뜻).
  for (const pathname of QUERY_ENTRANCES) {
    const res = await send(base, "GET", `${pathname}?tableId=3f0c9c1e-0000-4000-8000-000000000000`);
    assert.equal(res.status, 500, pathname);
  }
  const verify = await send(base, "POST", "/api/users/verify", { tableId: "t1", name: "민준", password: "1234" });
  assert.equal(verify.status, 500);

  // 검증 미들웨어는 다음 단계로 넘긴다.
  const passes = (validator, body) => {
    let passed = false;
    let status = null;
    validator({ body }, { status: (code) => { status = code; return { json: () => {} }; } }, () => { passed = true; });
    return passed && status === null;
  };
  assert.ok(passes(validateUserJoin, { tableId: "t1", name: "민준", password: "1234" }));
  assert.ok(passes(validateChatPost, { tableId: "t1", name: "민준", message: "안녕하세요" }));
  assert.ok(passes(validateScheduleAdd, { tableId: "t1", name: "민준", availableTimes: ["2026-12-20-09:00"] }));
});

test("값이 빠진 요청은 기존 문구 그대로 답한다", async (t) => {
  const { base, close } = await startTestServer();
  t.after(close);

  const cases = [
    ["POST", "/api/users", { name: "민준", password: "1234" }, "TableId가 필요합니다."],
    ["POST", "/api/users", { tableId: null, name: "민준", password: "1234" }, "TableId가 필요합니다."],
    ["POST", "/api/users/verify", { tableId: "t1", name: "민준" }, "이름과 비밀번호를 모두 입력해주세요."],
    ["DELETE", "/api/users", { tableId: "t1" }, "이름과 비밀번호를 모두 입력해주세요."],
    ["POST", "/api/schedules", { name: "민준", availableTimes: [] }, "필수 정보가 누락되었습니다."],
    ["POST", "/api/schedules/generation", {}, "TableId is required."],
    ["POST", "/api/chats", { tableId: "t1", message: "안녕하세요" }, "필수 정보가 누락되었습니다."],
  ];
  for (const [method, pathname, body, message] of cases) {
    const res = await send(base, method, pathname, body);
    assert.equal(res.status, 400, `${method} ${pathname}`);
    assert.equal((await res.json()).message, message, `${method} ${pathname}`);
  }
  for (const [pathname, message] of [
    ["/api/users", "tableId가 제공되지 않았습니다."], ["/api/chats", "tableId를 입력하세요."], ["/api/schedules", "TableId is required."],
  ]) {
    for (const query of ["", "?tableId="]) {
      const res = await send(base, "GET", `${pathname}${query}`);
      assert.equal(res.status, 400, `${pathname}${query}`);
      assert.equal((await res.json()).message, message, `${pathname}${query}`);
    }
  }
});

test("hasWrongType은 없는 값은 넘기고 글자가 아닌 값만 잡는다", () => {
  assert.equal(hasWrongType({ a: "글자", b: "" }, ["a", "b"]), false);
  assert.equal(hasWrongType({ a: undefined, b: null }, ["a", "b", "c"]), false);
  assert.equal(hasWrongType(undefined, ["a"]), false);
  for (const value of [{}, { $ne: "" }, [], ["a"], 0, 1, false, true]) {
    assert.equal(hasWrongType({ a: "글자", b: value }, ["a", "b"]), true, JSON.stringify(value));
  }
  assert.equal(hasWrongType({ a: { $ne: "" } }, ["b"]), false, "보라고 한 칸만 본다");
});

test("app.js는 첫 app.use보다 앞에서 주소 해석 방식을 정한다", () => {
  // Express 4는 첫 app.use 때 주소 해석기를 고정한다. 그 뒤에 설정하면 아무 효과가 없다.
  const source = fs.readFileSync(path.join(__dirname, "../app.js"), "utf8");
  const setting = source.indexOf('app.set("query parser", "simple")');
  assert.notEqual(setting, -1, "app.js에 주소 해석 설정이 없습니다");
  assert.ok(setting < source.indexOf("app.use("), "주소 해석 설정이 첫 app.use보다 뒤에 있습니다");
});
