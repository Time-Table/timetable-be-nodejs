/**
 * 관리자 탭을 쉬지 않고 여러 바퀴 열어 CPU 한도에 끊기는 요청이 있는지 본다.
 *   node remote/laps.mjs [바퀴=5]      한 바퀴마다 D1을 많이 읽으니 바퀴 수를 함부로 늘리지 않는다
 */
import { LAP, usageRequests } from "../compare/lib/production.mjs";
import { callRemote, secrets } from "./lib.mjs";

const laps = Number(process.argv[2] || 5);
const urls = new Map(usageRequests("-").map(([name, , url]) => [name, url]));
const bad = [];
let read = 0;
for (let lap = 1; lap <= laps; lap += 1) {
  const started = performance.now();
  // 탭 안의 요청은 브라우저처럼 함께 나간다. 넷씩 묶어 흉내 낸다.
  const slowest = [];
  for (let i = 0; i < LAP.length; i += 4) {
    const names = LAP.slice(i, i + 4);
    const answers = await Promise.all(names.map((name) => callRemote({ path: urls.get(name), headers: { "x-admin-token": secrets().ADMIN_TOKEN } })));
    answers.forEach((res, k) => {
      read += Number((res.headers["x-d1-rows"] || "0").split(",")[0]);
      if (res.status !== 200) bad.push(`${lap}바퀴 ${names[k]}: ${res.status} ${res.text.slice(0, 80)}`);
    });
    slowest.push(Math.max(...answers.map((res) => res.ms)));
  }
  console.log(`${lap}바퀴: ${Math.round(performance.now() - started)}ms · 가장 느린 답 ${Math.round(Math.max(...slowest))}ms`);
}
console.log(`요청 ${laps * LAP.length}건 · 실패 ${bad.length}건 · 읽은 줄 ${read.toLocaleString("en-US")}`);
bad.forEach((line) => console.log("  ", line));
