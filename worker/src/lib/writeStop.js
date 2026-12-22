/**
 * 쓰기 멈춤 스위치. 기존 서버의 middlewares/writeStop.js와 같은 규칙·같은 답이다(가르는 함수와 문구를 그 파일에서 불러 쓴다).
 * 전환을 되돌릴 때 쓴다: 새 서버의 쓰기를 멈춘다 → D1에서 MongoDB로 옮긴다 → 기존 서버의 멈춤을 푼다.
 * 멈추지 않고 옮기면 옮기는 동안 새 서버에 들어온 쓰기를 잃는다.
 *
 * 켜는 법: 환경변수 WRITE_STOP=1로 다시 올린다(wrangler deploy --var WRITE_STOP:1). 빼고 다시 올리면 꺼진다.
 * 켜져 있으면
 *   - 읽기와 비밀번호 확인(POST /api/users/verify)만 받고 나머지는 D1에 닿기 전에 503으로 거절한다(index.js).
 *   - 옛 방식 비밀번호가 맞아도 새 방식으로 바꿔 저장하지 않는다(lib/password.js).
 *   - /api의 모든 답에 X-Write-Stop: 1을 붙인다. 켜졌는지 이 헤더로 확인한다.
 * 멈춘 동안 D1을 바꾸는 것은 정해진 시각 작업(src/cleanup.js) 하나다. 180일 지난 이벤트, 10년 지난 문의, 끝난 요청 제한 줄만 지운다.
 * 앞의 둘은 MongoDB도 같은 기간에 스스로 지우고, 요청 제한 줄은 MongoDB로 옮기지 않는 것이라 되돌리기에 영향이 없다.
 */
import { fail } from "./http.js";
import { WRITE_STOP_MESSAGE, passesWriteStop } from "./legacy.js";

/** 값이 정확히 "1"일 때만 켜진다. */
export const isWriteStopped = (env) => env.WRITE_STOP === "1";

export const WRITE_STOP_HEADERS = { "x-write-stop": "1" };

/** 멈춤 중에 받지 않는 요청이면 거절하는 답, 받는 요청이면 null. pathname은 "/api"로 시작하는 주소다. */
export const refuseWrite = (method, pathname) => (passesWriteStop(method, pathname.slice("/api".length)) ? null : fail(503, WRITE_STOP_MESSAGE));
