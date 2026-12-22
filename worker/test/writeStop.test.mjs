/**
 * 쓰기 멈춤 스위치(src/lib/writeStop.js)를 로컬 D1에서 실제 요청으로 확인한다. 기존 서버의 test/writeStop.test.js와 같은 것을 본다.
 *   node --test test/
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import { after, before, beforeEach, test } from "node:test";
import { fileURLToPath } from "node:url";
import { getPlatformProxy } from "wrangler";
import worker from "../src/index.js";
import { WRITE_STOP_MESSAGE } from "../src/lib/legacy.js";
import { hashPassword } from "../src/lib/password.js";
import { ROUTE_LIST } from "../src/router.js";

const at = (name) => fileURLToPath(new URL(`../${name}`, import.meta.url));
const ADMIN = { "x-admin-token": "test-admin-token" };
const STOP = { WRITE_STOP: "1" };
const TABLE = "write-stop-table";
const PASSWORD = "4821";
const OLD_HASH = `$2b$10$${"x".repeat(53)}`; // 옛 방식(bcrypt) 모양. 맞는지는 아래 가짜 기존 서버가 답한다.
const REFUSED = { success: false, message: WRITE_STOP_MESSAGE };
// 건드리면 오류를 내는 DB. 거절이 D1에 닿기 전에 일어나는지 본다(닿으면 500이 되어 테스트가 실패한다).
const untouchable = { prepare() { throw new Error("DB에 닿았다"); }, batch() { throw new Error("DB에 닿았다"); } };
let proxy, db, legacy, legacyUrl;
let legacyStatus = 200; // 가짜 기존 서버가 비밀번호 확인에 답할 상태

before(async () => {
  proxy = await getPlatformProxy({ configPath: at("wrangler.jsonc"), persist: false });
  db = proxy.env.DB;
  const schema = fs.readFileSync(at("migrations/0001_init.sql"), "utf8").replace(/--.*$/gm, "");
  await db.batch(schema.split(";").map((sql) => sql.trim()).filter(Boolean).map((sql) => db.prepare(sql)));
  legacy = http.createServer((req, res) => { res.writeHead(legacyStatus, { "content-type": "application/json" }); res.end("{}"); });
  await new Promise((resolve) => legacy.listen(0, "127.0.0.1", resolve));
  legacyUrl = `http://127.0.0.1:${legacy.address().port}`;
});
after(async () => {
  await proxy.dispose();
  legacy.close();
});
beforeEach(async () => {
  legacyStatus = 200;
  const now = new Date().toISOString();
  const user = (name, password) => db
    .prepare("INSERT INTO users (oid, table_id, name, password, available_times, created_at, updated_at) VALUES (?, ?, ?, ?, '[]', ?, ?)")
    .bind(name, TABLE, name, password, now, now);
  await db.batch([
    ...["users", "tables", "rate_hits", "chats"].map((name) => db.prepare(`DELETE FROM ${name}`)),
    db.prepare("INSERT INTO tables (table_id, oid, title, dates, start_hour, end_hour, version, created_at, updated_at) VALUES (?, 'oid', '표', '[\"2026-12-24\"]', '09:00', '12:00', 0, ?, ?)").bind(TABLE, now, now),
    user("새방식", await hashPassword(PASSWORD)),
    user("옛방식", OLD_HASH),
  ]);
});

const ask = async (method, path, body, env = {}) => {
  const waiting = [];
  const res = await worker.fetch(
    new Request(`https://api.test${path}`, {
      method,
      headers: { "content-type": "application/json", "cf-connecting-ip": "10.2.2.2", "user-agent": "Mozilla/5.0 Chrome/131", ...ADMIN },
      body: body && JSON.stringify(body),
    }),
    { DB: db, ADMIN_TOKEN: ADMIN["x-admin-token"], LEGACY_API: legacyUrl, ...env }, { waitUntil: (promise) => waiting.push(promise) },
  );
  await Promise.all(waiting);
  const text = await res.text();
  return { status: res.status, json: text.startsWith("{") ? JSON.parse(text) : null, stopHeader: res.headers.get("x-write-stop") };
};
const urlOf = (path) => `/api${path.replace(/:\w+/g, "x")}`;
const storedPassword = (name) => db.prepare("SELECT password FROM users WHERE table_id = ? AND name = ?").bind(TABLE, name).first("password");
const verify = (name, password, env) => ask("POST", "/api/users/verify", { tableId: TABLE, name, password }, env);

test("값이 정확히 1이 아니면 꺼져 있다", async () => {
  for (const value of [undefined, "", "0", "true", "on"]) {
    const res = await ask("POST", "/api/users", {}, { WRITE_STOP: value });
    assert.equal(res.status, 400, `WRITE_STOP=${value}`);
    assert.equal(res.stopHeader, null, `WRITE_STOP=${value}`);
  }
});

test("켜져 있으면 읽기가 아닌 경로는 관리자여도 모두 D1에 닿기 전에 거절한다", async () => {
  const writes = ROUTE_LIST.filter(({ method, path }) => method !== "GET" && !(method === "POST" && path === "/users/verify"));
  const names = writes.map(({ method, path }) => `${method} ${path}`);
  for (const known of ["POST /tables", "POST /users", "DELETE /users", "POST /schedules", "POST /chats", "POST /visits", "POST /events", "POST /admin/login", "DELETE /tables/:tableId"]) {
    assert.ok(names.includes(known), `${known}이 경로 목록에 있어야 한다`);
  }
  for (const { method, path } of [...writes, { method: "POST", path: "/nope" }, { method: "PUT", path: "/users" }]) {
    const res = await ask(method, urlOf(path), {}, { ...STOP, DB: untouchable });
    assert.equal(res.status, 503, `${method} ${path}`);
    assert.deepEqual(res.json, REFUSED, `${method} ${path}`);
    assert.equal(res.stopHeader, "1", `${method} ${path}`);
  }
});

test("켜져 있어도 읽기는 받고 헤더로 켜졌음을 알린다", async () => {
  for (const [method, path] of [["GET", `/api/tables/${TABLE}`], ["HEAD", `/api/tables/${TABLE}`], ["GET", `/api/users?tableId=${TABLE}`], ["GET", "/api/admin/verify"]]) {
    const res = await ask(method, path, undefined, STOP);
    assert.equal(res.status, 200, `${method} ${path}`);
    assert.equal(res.stopHeader, "1", `${method} ${path}`);
  }
  for (const { path } of ROUTE_LIST.filter(({ method }) => method === "GET")) {
    assert.notEqual((await ask("GET", urlOf(path), undefined, STOP)).status, 503, `GET ${path}`);
  }
  assert.equal((await ask("OPTIONS", "/api/users", undefined, STOP)).status, 204);
});

test("켜져 있어도 비밀번호 확인은 받고 그 옆 경로는 거절한다", async () => {
  assert.equal((await verify("새방식", PASSWORD, STOP)).status, 200);
  assert.equal((await verify("새방식", "0000", STOP)).status, 401);
  for (const path of ["/api/users/verify/", "/api/Users/Verify"]) {
    assert.equal((await ask("POST", path, { tableId: TABLE, name: "새방식", password: PASSWORD }, STOP)).status, 200, path);
  }
  for (const [method, path] of [["POST", "/api/users/verify/extra"], ["DELETE", "/api/users/verify"], ["PUT", "/api/users/verify"], ["POST", "/api/users"]]) {
    assert.equal((await ask(method, path, { tableId: TABLE, name: "새방식", password: PASSWORD }, { ...STOP, DB: untouchable })).status, 503, `${method} ${path}`);
  }
});

test("옛 방식 비밀번호는 멈춘 동안 확인만 하고 새 방식으로 바꿔 저장하지 않는다", async () => {
  assert.equal((await verify("옛방식", PASSWORD, STOP)).status, 200);
  assert.equal(await storedPassword("옛방식"), OLD_HASH, "멈춘 동안에는 D1이 그대로다");
  legacyStatus = 401;
  assert.equal((await verify("옛방식", "0000", STOP)).status, 401);

  legacyStatus = 200;
  assert.equal((await verify("옛방식", PASSWORD)).status, 200);
  assert.match(await storedPassword("옛방식"), /^s1\$/, "꺼져 있으면 평소대로 바꿔 저장한다");
});
