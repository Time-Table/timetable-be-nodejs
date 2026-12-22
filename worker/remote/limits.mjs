/**
 * 요청 제한이 실제 Cloudflare에서 걸리는지 본다(시험용 Worker만).
 *   node remote/limits.mjs
 * 바인딩은 정확한 횟수가 아니라 어림값이라 "몇 번째부터 막혔는지"를 적는다. DB에 적는 셋(표 만들기·로그인·문의)은 정확해야 한다.
 */
import { callRemote, remoteSql } from "./lib.mjs";

const run = async (label, limit, total, request, parallel = 1) => {
  const answers = [];
  for (let i = 0; i < total; i += parallel) answers.push(...await Promise.all(Array.from({ length: Math.min(parallel, total - i) }, (_, k) => callRemote(request(i + k)))));
  const first = answers.findIndex((res) => res.status === 429);
  const tally = answers.reduce((sum, res) => ({ ...sum, [res.status]: (sum[res.status] || 0) + 1 }), {});
  const blocked = answers[first];
  console.log(`${label}: 정한 값 ${limit}번 · ${total}번 보냄 · ${first < 0 ? "막히지 않음" : `${first + 1}번째부터 막힘`} · 상태`, tally,
    blocked ? `· "${blocked.text}" retry-after ${blocked.headers["retry-after"]}` : "");
};
const visitor = (i) => `limit-check-${i}`;

// 한꺼번에 보내도 정한 횟수만 통과해야 한다.
await run("표 만들기(IP당 1분, 동시에)", 8, 16, (i) => ({ method: "POST", path: "/api/tables", body: { title: `제한 ${i}`, dates: ["2027-03-01"], startHour: "09:00", endHour: "10:00" } }), 16);
await run("블로그 조회(방문자당 1분)", 20, 40, () => ({ method: "POST", path: "/api/blog-views", body: { slug: "limit-check", visitorId: visitor("same") } }));
await run("블로그 조회(IP당 1분)", 120, 200, (i) => ({ method: "POST", path: "/api/blog-views", body: { slug: "limit-check", visitorId: visitor(i) } }), 10);
await run("관리자 로그인 실패(15분)", 5, 8, () => ({ method: "POST", path: "/api/admin/login", body: { password: "wrong-on-purpose" } }));
await run("문의 접수(10분)", 3, 5, () => ({ method: "POST", path: "/api/inquiries", body: { category: "other", summary: "제한 확인", detail: "요청 제한을 확인하는 문의입니다." } }));
remoteSql("DELETE FROM rate_hits"); // 다음 확인이 막히지 않게
