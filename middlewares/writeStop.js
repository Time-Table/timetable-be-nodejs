/**
 * 쓰기 멈춤 스위치. Cloudflare(Workers + D1)로 옮기는 전환 때 이 서버가 MongoDB를 더 바꾸지 않게 한다.
 *
 * 켜는 법: 환경변수 WRITE_STOP=1로 서버를 다시 띄운다. 끄려면 값을 지우고 다시 띄운다.
 * 켜져 있으면
 *   - 읽기(GET·HEAD·OPTIONS)는 그대로 받는다. 전환 전에 화면을 열어 둔 손님이 표를 계속 볼 수 있다.
 *   - 비밀번호 확인(POST /api/users/verify)도 받는다. DB를 바꾸지 않고, 새 서버가 옛 방식(bcrypt) 비밀번호를
 *     이 서버에 물어본다(worker/src/lib/password.js).
 *   - 나머지(표 만들기·참여·저장·대화·취소·방문과 이벤트 기록·관리자 쓰기·관리자 로그인)는 DB에 닿기 전에
 *     503으로 거절한다. 새 화면(B)은 본문의 message를 그대로 안내로 보여 준다.
 *   - /api의 모든 답에 X-Write-Stop: 1을 붙인다. 전환할 때 켜졌는지 이 헤더로 확인한다.
 *
 * 이 서버에서 DB를 바꾸는 코드는 전부 POST·PATCH·DELETE 경로에만 있다(2026-12-22 확인). 조회 경로에 쓰기를
 * 넣으면 이 스위치로 막히지 않으니 넣지 않는다. 새로 만든 쓰기 경로는 따로 등록하지 않아도 막힌다.
 *
 * 새 서버(worker/src/lib/writeStop.js)도 같은 스위치를 쓴다. 받을 요청을 가르는 passesWriteStop과 문구를 이 파일에서 불러 간다.
 */
const READ_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);
// DB를 바꾸지 않는 POST. 여기에 없는 POST는 모두 막는다.
const READ_ONLY_POSTS = new Set(["/users/verify"]);
// 표 화면 공지("서버를 확장 중이에요")와 같은 말로 쓴다.
const WRITE_STOP_MESSAGE = "서버를 확장하는 중이에요. 잠시 뒤 새로고침해 주세요.";

/** 요청마다 읽는다. 값이 정확히 "1"일 때만 켜진다. */
const isWriteStopped = () => process.env.WRITE_STOP === "1";

/**
 * 쓰기 멈춤 중에도 받는 요청인가. path는 "/api" 뒤쪽이다("/users/verify").
 * Express는 끝 빗금과 대소문자를 가리지 않고 경로를 찾으므로 같은 모양으로 맞춰 견준다.
 */
const passesWriteStop = (method, path) =>
  READ_METHODS.has(method) || (method === "POST" && READ_ONLY_POSTS.has(path.replace(/\/+$/, "").toLowerCase()));

/** app.js가 "/api"에 붙인다. 그래서 req.path는 "/users/verify"처럼 /api 뒤쪽이다. */
const writeStop = (req, res, next) => {
  if (!isWriteStopped()) return next();
  res.set("X-Write-Stop", "1");
  if (passesWriteStop(req.method, req.path)) return next();
  return res.status(503).json({ success: false, message: WRITE_STOP_MESSAGE });
};

module.exports = { writeStop, isWriteStopped, passesWriteStop, WRITE_STOP_MESSAGE };
