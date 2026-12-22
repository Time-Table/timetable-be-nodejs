/**
 * 하루 쓰기 나눠 쓰기(src/lib/budget.js)와 IP별 하루 쓰기 제한을 로컬 D1에서 실제 요청으로 확인한다.
 *   node --test test/
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import { after, before, beforeEach, test } from "node:test";
import { fileURLToPath } from "node:url";
import { getPlatformProxy } from "wrangler";
import worker from "../src/index.js";
import { DAILY_MAX, quotaDayStart } from "../src/lib/budget.js";
import { DAILY_WRITES_PER_IP } from "../src/lib/rateLimit.js";
import { kstDay } from "../src/lib/time.js";

const at = (name) => fileURLToPath(new URL(`../${name}`, import.meta.url));
const TABLES = ["events", "blog_views", "visiters", "rate_hits", "users", "tables", "schedules", "chats", "table_activations"];
const TODAY = new Date().toISOString();
const YESTERDAY = new Date(Date.parse(quotaDayStart()) - 1).toISOString(); // 오늘 몫이 시작하기 1밀리초 전
let proxy, db;

before(async () => {
  proxy = await getPlatformProxy({ configPath: at("wrangler.jsonc"), persist: false });
  db = proxy.env.DB;
  const schema = fs.readFileSync(at("migrations/0001_init.sql"), "utf8").replace(/--.*$/gm, "");
  await db.batch(schema.split(";").map((sql) => sql.trim()).filter(Boolean).map((sql) => db.prepare(sql)));
});
after(() => proxy.dispose());
beforeEach(() => db.batch(TABLES.map((name) => db.prepare(`DELETE FROM ${name}`))));

const ask = async (method, path, body, { ip = "10.1.1.1", env = {} } = {}) => {
  const waiting = [];
  const res = await worker.fetch(
    new Request(`https://api.test${path}`, { method, headers: { "content-type": "application/json", "cf-connecting-ip": ip, "user-agent": "Mozilla/5.0 Chrome/131" }, body: body && JSON.stringify(body) }),
    { DB: db, ...env }, { waitUntil: (promise) => waiting.push(promise) },
  );
  await Promise.all(waiting);
  const text = await res.text();
  return { status: res.status, text, json: text.startsWith("{") ? JSON.parse(text) : null, headers: res.headers };
};
const count = async (table) => (await db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).first()).n;
const fill = (table, columns, values, n, createdAt) =>
  db.prepare(`WITH RECURSIVE k(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM k WHERE i < ${n}) INSERT INTO ${table} (${columns}, created_at) SELECT ${values}, '${createdAt}' FROM k`).run();
const fillEvents = (n, createdAt) => fill("events", "oid, name, visitor_id, date", "i, 'landing_view', 'v', '2026-01-01'", n, createdAt);
const event = () => ask("POST", "/api/events", { name: "landing_view", visitorId: "v" });

test("이벤트는 하루 몫까지만 적고 그 뒤에는 성공으로 답하되 적지 않는다", async () => {
  await fillEvents(20, YESTERDAY);
  await fillEvents(DAILY_MAX.events - 1, TODAY);
  assert.deepEqual((await event()).json, { success: true });
  assert.equal(await count("events"), 20 + DAILY_MAX.events, "마지막 한 자리는 적는다");
  assert.deepEqual((await event()).json, { success: true });
  assert.equal(await count("events"), 20 + DAILY_MAX.events, "몫이 차면 적지 않는다");
});

test("어제 쓴 이벤트는 오늘 몫에 들지 않는다", async () => {
  await fillEvents(DAILY_MAX.events + 500, YESTERDAY);
  await event();
  assert.equal(await count("events"), DAILY_MAX.events + 501);
});

test("블로그 조회도 하루 몫까지만 적는다", async () => {
  await fill("blog_views", "oid, slug, visitor_id, date", "i, 'a', 'v', '2026-01-01'", DAILY_MAX.blog_views - 1, TODAY);
  const view = () => ask("POST", "/api/blog-views", { slug: "a", visitorId: "v" });
  assert.deepEqual([(await view()).status, (await view()).status], [200, 200]);
  assert.equal(await count("blog_views"), DAILY_MAX.blog_views);
});

test("방문 집계는 네 페이지를 더한 값이 몫에 닿으면 멈추고 생성·참여 카운터는 계속 센다", async () => {
  await ask("POST", "/api/visits", { page: "landing" });
  await db.prepare("UPDATE visiters SET today_visit_landing_page = ?, today_visit_use_page = 10").bind(DAILY_MAX.visits - 11).run();
  const visits = () => db.prepare("SELECT today_visit_landing_page + today_visit_use_page AS n, today_table_create_count AS made, today_sign_up AS joined FROM visiters WHERE date = ?").bind(kstDay()).first();
  await ask("POST", "/api/visits", { page: "table" });
  assert.equal((await visits()).n, DAILY_MAX.visits);
  await ask("POST", "/api/visits", { page: "table" });
  assert.equal((await visits()).n, DAILY_MAX.visits);
  const { json } = await ask("POST", "/api/tables", { title: "표", dates: ["2027-03-01"], startHour: "09:00", endHour: "10:00" });
  await ask("POST", "/api/users", { tableId: json.data.tableId, name: "가", password: "1234" });
  assert.deepEqual(await visits(), { n: DAILY_MAX.visits, made: 1, joined: 1 });
});

test("기록 몫이 모두 차도 표 만들기·참여·저장·대화는 된다", async () => {
  await fillEvents(DAILY_MAX.events + 1, TODAY);
  await fill("blog_views", "oid, slug, visitor_id, date", "i, 'a', 'v', '2026-01-01'", DAILY_MAX.blog_views + 1, TODAY);
  const { json } = await ask("POST", "/api/tables", { title: "표", dates: ["2027-03-01"], startHour: "09:00", endHour: "10:00" });
  const { tableId } = json.data;
  assert.equal((await ask("POST", "/api/users", { tableId, name: "가", password: "1234" })).status, 200);
  assert.equal((await ask("POST", "/api/schedules", { tableId, name: "가", availableTimes: ["2027-03-01-09:00"] })).status, 200);
  assert.equal((await ask("POST", "/api/chats", { tableId, name: "가", message: "안녕" })).status, 200);
});

test("한 IP는 하루에 정한 횟수까지만 쓰고 조회와 다른 IP는 막히지 않는다", async () => {
  const { json } = await ask("POST", "/api/tables", { title: "표", dates: ["2027-03-01"], startHour: "09:00", endHour: "10:00" });
  const { tableId } = json.data;
  await db.prepare("UPDATE rate_hits SET hits = ? WHERE hits = 1 AND reset_at > ?").bind(DAILY_WRITES_PER_IP - 1, new Date(Date.now() + 3600000).toISOString()).run();
  const join = (name, ip) => ask("POST", "/api/users", { tableId, name, password: "1234" }, { ip });
  assert.equal((await join("가")).status, 200, "마지막 한 번은 된다");
  const blocked = await join("나");
  assert.equal(blocked.status, 429);
  assert.match(blocked.text, /오늘 이 네트워크에서/);
  assert.ok(Number(blocked.headers.get("retry-after")) > 80000);
  assert.equal(await count("users"), 1, "막힌 요청은 아무것도 쓰지 않는다");
  assert.equal((await ask("GET", `/api/users?tableId=${tableId}`)).status, 200);
  assert.equal((await join("나", "10.9.9.9")).status, 200);
});

test("D1이 하루 한도를 넘겼다고 거절하면 429와 안내 문구로 답한다", async () => {
  const refuse = () => { throw new Error("D1_ERROR: Your account has exceeded D1's free tier daily row write limit. Upgrade to a paid plan or wait until tomorrow (midnight UTC) to continue."); };
  const env = { DB: { prepare: () => ({ bind: refuse, all: refuse, run: refuse, first: refuse }), batch: refuse } };
  for (const [method, path, body] of [["POST", "/api/events", { name: "landing_view", visitorId: "v" }], ["POST", "/api/users", { tableId: "t", name: "가", password: "1234" }], ["GET", "/api/stats/landing"]]) {
    const res = await ask(method, path, body, { env });
    assert.equal(res.status, 429, path);
    assert.match(res.text, /오전 9시 이후/);
  }
});
