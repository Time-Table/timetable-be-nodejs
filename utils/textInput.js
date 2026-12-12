/**
 * 글자여야 하는 요청 값(표 ID·이름·비밀번호·메시지)의 형식 확인.
 *
 * 이 값들은 DB 조건에 그대로 들어간다. Mongoose는 조건 자리에 객체가 오면 연산자로 실행하므로
 * ("표 ID가 ~가 아닌 것" 같은 조건), 글자가 아닌 값은 DB에 닿기 전에 여기서 거절한다(2026-12-13).
 * 없는 값(undefined·null)은 다루지 않는다. 각 검증이 쓰던 "빠졌습니다" 문구를 그대로 두기 위해서다.
 */
const WRONG_TYPE_MESSAGE = "요청 형식이 올바르지 않습니다.";

/** fields 가운데 값이 있는데 글자가 아닌 것(객체·배열·숫자·참거짓)이 하나라도 있는가. */
const hasWrongType = (source, fields) =>
  fields.some((field) => source?.[field] != null && typeof source[field] !== "string");

const rejectWrongType = (res) => res.status(400).json({ success: false, message: WRONG_TYPE_MESSAGE });

module.exports = { WRONG_TYPE_MESSAGE, hasWrongType, rejectWrongType };
