const test = require("node:test");
const assert = require("node:assert/strict");

// requireAdmin은 호출 시점에 env를 읽으므로 앱을 만들기 전에 심어둔다.
process.env.ADMIN_TOKEN = "test-admin-token";
process.env.ADMIN_PASSWORD = "test-admin-password";

const { startTestServer } = require("./helpers/testApp");
const { collectRoutes } = require("./helpers/routeList");
const { WRITE_STOP_MESSAGE } = require("../middlewares/writeStop");

/**
 * 쓰기 멈춤 스위치(middlewares/writeStop.js). Cloudflare로 옮기는 전환 때 이 서버가 MongoDB를 더 바꾸지 않게 한다.
 *
 * 테스트용 앱은 DB에 붙지 않는다. 그래서 "DB에 닿기 전에 거절했다"는 503과 안내 문구로,
 * "스위치를 지나갔다"는 컨트롤러가 내는 답(입력이 비어 400, 관리자 확인 200)으로 가린다.
 * 실제 MongoDB가 그대로인지는 worker/compare/migrate.mjs가 본다.
 */
const VERIFY = "POST /api/users/verify";
const admin = { "X-Admin-Token": process.env.ADMIN_TOKEN };
const send = (base, method, path, headers = {}) =>
  fetch(`${base}${path}`, {
    method,
    headers: { "Content-Type": "application/json", ...headers },
    body: method === "GET" || method === "HEAD" || method === "OPTIONS" ? undefined : "{}",
  });

/** 이 테스트 동안만 WRITE_STOP을 바꾼다. undefined면 지운다. */
const setStop = (t, value) => {
  const original = process.env.WRITE_STOP;
  const put = (next) => {
    if (next === undefined) delete process.env.WRITE_STOP;
    else process.env.WRITE_STOP = next;
  };
  put(value);
  t.after(() => put(original));
};

test("꺼져 있으면 아무것도 막지 않는다(값이 정확히 1일 때만 켜진다)", async (t) => {
  const { base, close } = await startTestServer();
  t.after(close);

  for (const value of [undefined, "", "0", "true", "on"]) {
    setStop(t, value);
    const res = await send(base, "POST", "/api/users");
    assert.equal(res.status, 400, `WRITE_STOP=${value}: 참여 요청이 검증 단계까지 가야 한다`);
    assert.equal(res.headers.get("x-write-stop"), null, `WRITE_STOP=${value}: 멈춤 표시가 붙으면 안 된다`);
  }
});

test("켜면 DB를 바꾸는 경로는 관리자 토큰이 있어도 모두 503으로 거절한다", async (t) => {
  setStop(t, "1");
  const { base, close } = await startTestServer();
  t.after(close);

  const writes = collectRoutes().filter((route) => !route.startsWith("GET ") && route !== VERIFY);
  // 경로를 못 읽어 목록이 비면 아래 반복이 아무것도 확인하지 않고 통과한다.
  for (const known of ["POST /api/tables", "POST /api/users", "DELETE /api/users", "POST /api/schedules", "POST /api/chats", "POST /api/visits", "POST /api/events", "DELETE /api/tables/:tableId"]) {
    assert.ok(writes.includes(known), `${known} 이 경로 목록에 있어야 한다`);
  }

  for (const route of writes) {
    const [method, template] = route.split(" ");
    const res = await send(base, method, template.replace(/:\w+/g, "any-id"), admin);
    assert.equal(res.status, 503, `${route} 가 쓰기 멈춤을 지나갔다(실제 ${res.status})`);
    assert.deepEqual(await res.json(), { success: false, message: WRITE_STOP_MESSAGE }, route);
    assert.equal(res.headers.get("x-write-stop"), "1", route);
  }
});

test("켜도 읽기는 지나간다", async (t) => {
  setStop(t, "1");
  const { base, close } = await startTestServer();
  t.after(close);

  // DB를 쓰지 않는 관리자 확인으로 끝까지 가는지 본다.
  for (const method of ["GET", "HEAD"]) {
    const res = await send(base, method, "/api/admin/verify", admin);
    assert.equal(res.status, 200, method);
    assert.equal(res.headers.get("x-write-stop"), "1", `${method}: 켜져 있다는 표시`);
  }
  // DB에 닿는 조회는 이 앱에서 성공할 수 없다. 503만 아니면 스위치는 지나간 것이다.
  for (const path of ["/api/tables/any-id", "/api/users?tableId=any-id", "/api/schedules?tableId=any-id", "/api/chats?tableId=any-id"]) {
    const res = await send(base, "GET", path);
    assert.notEqual(res.status, 503, path);
  }
  assert.notEqual((await send(base, "OPTIONS", "/api/users")).status, 503, "브라우저의 사전 요청");
});

test("켜도 비밀번호 확인은 지나가고, 비슷한 경로는 막힌다", async (t) => {
  setStop(t, "1");
  const { base, close } = await startTestServer();
  t.after(close);

  // 본문이 비어 컨트롤러가 400을 낸다 = 스위치를 지나 컨트롤러까지 갔다. Express가 같은 경로로 보는 모양도 같다.
  for (const path of ["/api/users/verify", "/api/users/verify/", "/api/Users/Verify"]) {
    assert.equal((await send(base, "POST", path)).status, 400, path);
  }
  for (const [method, path] of [["POST", "/api/users"], ["POST", "/api/users/verify/extra"], ["DELETE", "/api/users/verify"], ["PUT", "/api/users/verify"], ["POST", "/api/admin/login"]]) {
    assert.equal((await send(base, method, path)).status, 503, `${method} ${path}`);
  }
});
