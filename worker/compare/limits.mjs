/**
 * 요청 제한 비교. 같은 IP(또는 같은 방문자)로 한도를 넘겨 보내 두 서버가 같은 요청에서 막기 시작하는지 본다.
 * DB 끝 상태 비교 뒤에 돈다(표·문의가 여러 개 생기고 기존 서버의 횟수가 남기 때문이다).
 *
 * 로컬 Worker의 1분 제한은 시계의 분이 바뀔 때 창이 바뀐다(기존 서버는 첫 요청부터 1분). 몰아 보내는 도중에 분이 바뀌면
 * 횟수가 둘로 갈려 결과가 흔들리므로, 분이 넉넉히 남았을 때 시작한다.
 */
import { call } from "./lib/call.mjs";
import { diffResponses } from "./lib/diff.mjs";
import { ADMIN_PASSWORD, LEGACY, WORKER } from "./lib/servers.mjs";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const waitForRoom = async (seconds) => {
  const left = 60 - ((Date.now() / 1000) % 60);
  if (left < seconds + 2) await sleep((left + 0.5) * 1000);
};

const BOT_FREE_BLOG = (visitorId) => ({ method: "POST", path: "/api/blog-views", body: { slug: "limit-test", visitorId } });

/** @returns 시나리오 목록. steps: [보낼 횟수, (차례) => 요청, 기대하는 상태 코드, 선택: (차례) => IP] */
const sequences = (S) => {
  const [d0] = S.week;
  const table = { title: "제한 시험 표", dates: [d0], startHour: "09:00", endHour: "10:00" };
  const create = (body) => () => ({ method: "POST", path: "/api/tables", body });
  const login = (password) => () => ({ method: "POST", path: "/api/admin/login", body: { password } });
  const inquiry = { category: "other", summary: "제한 시험", detail: "요청 제한을 확인하는 문의입니다." };
  const ask = (body) => () => ({ method: "POST", path: "/api/inquiries", body });
  const state = () => ({ method: "GET", path: "/api/experiments/table-ab" });
  const created = { "data.tableId": "uuid" };

  return [
    { name: "표 만들기 · IP당 1분 8회", ip: "10.250.0.1", need: 5, rules: created, steps: [
      [8, create(table), 200], [1, create(table), 429], [1, create({}), 429],
      [1, create(table), 200, () => "10.250.0.2"],
    ] },
    { name: "표 만들기 · 형식이 틀린 요청도 센다", ip: "10.250.0.3", need: 5, rules: created, steps: [
      [8, create({ title: "" }), 400], [1, create(table), 429],
    ] },
    { name: "관리자 로그인 · 15분에 실패 5회", ip: "10.250.0.4", need: 0, steps: [
      [5, login("9999"), 401], [1, login(ADMIN_PASSWORD), 429], [1, login("9999"), 429],
    ] },
    { name: "관리자 로그인 · 성공은 세지 않는다", ip: "10.250.0.5", need: 0, steps: [
      [7, login(ADMIN_PASSWORD), 200], [4, login("9999"), 401], [1, login(ADMIN_PASSWORD), 200], [1, login("9999"), 401], [1, login(ADMIN_PASSWORD), 429],
    ] },
    { name: "문의 · 10분에 3건(거절된 요청은 세지 않는다)", ip: "10.250.0.6", need: 0, steps: [
      [4, ask({ ...inquiry, category: "spam" }), 400], [3, ask(inquiry), 201], [1, ask(inquiry), 429], [1, ask({}), 429],
    ] },
    { name: "문의 · 함정 칸을 채운 요청도 센다", ip: "10.250.0.7", need: 0, steps: [
      [3, ask({ ...inquiry, website: "http://spam.example" }), 201], [1, ask(inquiry), 429],
    ] },
    { name: "블로그 조회 · 방문자당 1분 20회(IP는 매번 다름)", need: 8, steps: [
      [20, () => BOT_FREE_BLOG("limit-visitor-1"), 200, (i) => `10.251.0.${i + 1}`],
      [1, () => BOT_FREE_BLOG("limit-visitor-1"), 429, () => "10.251.0.99"],
      [1, () => BOT_FREE_BLOG("limit-visitor-2"), 200, () => "10.251.0.99"],
    ] },
    { name: "블로그 조회 · 방문자 ID가 없으면 IP로 센다", ip: "10.250.0.8", need: 8, steps: [
      [20, () => ({ method: "POST", path: "/api/blog-views", body: { slug: "limit-test" } }), 400],
      [1, () => ({ method: "POST", path: "/api/blog-views", body: { slug: "limit-test" } }), 429],
    ] },
    { name: "블로그 조회 · IP당 1분 120회(방문자는 매번 다름)", ip: "10.250.0.9", need: 15, steps: [
      [120, (i) => BOT_FREE_BLOG(`limit-many-${i}`), 200], [1, () => BOT_FREE_BLOG("limit-many-last"), 429],
    ] },
    { name: "전체 · IP당 1분 1500회", ip: "10.250.0.10", need: 40, steps: [
      [1500, state, 200], [1, state, 429],
      [1, () => ({ method: "GET", path: "/api/nope" }), 429],
      [1, () => ({ method: "POST", path: "/api/users", body: {} }), 429],
      [1, () => ({ method: "GET", path: "/nope" }), 404],
      [1, () => ({ method: "OPTIONS", path: "/api/users", headers: { origin: "http://localhost:3000", "access-control-request-method": "POST" } }), 204],
      [1, state, 200, () => "10.250.0.11"],
    ] },
  ];
};

/** @returns {{ name: string, total: number, problems: string[] }[]} */
export const runLimits = async (S) => {
  const out = [];
  let serial = 0;
  for (const sequence of sequences(S)) {
    await waitForRoom(sequence.need);
    const problems = [];
    let total = 0;
    for (const [count, request, expected, ipOf] of sequence.steps) {
      for (let i = 0; i < count; i += 1) {
        serial += 1;
        total += 1;
        const ip = ipOf ? ipOf(i) : sequence.ip || `10.252.${(serial >> 8) & 255}.${serial & 255}`;
        const req = { ...request(i), ip };
        const legacy = await call(LEGACY, req);
        const worker = await call(WORKER, req);
        const where = `${total}번째 요청(${req.method} ${req.path})`;
        if (legacy.status !== expected) problems.push(`${where}: 기존 서버가 ${legacy.status}로 답했다(예상 ${expected}). 시나리오를 다시 본다.`);
        const differences = diffResponses(legacy, worker, sequence.rules);
        if (differences.length && problems.length < 6) problems.push(`${where}: ${differences.slice(0, 3).join(" | ")}`);
        else if (differences.length) problems.push(`${where}: 다름`);
      }
    }
    out.push({ name: sequence.name, total, problems });
  }
  return out;
};
