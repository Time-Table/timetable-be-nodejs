import { fail } from "./http.js";

/**
 * 기존 검증 미들웨어(middlewares/validators.js)를 그대로 돌린다. 문구와 순서가 기존 서버와 같다.
 * 통과하면 null, 막으면 400 응답을 돌려준다.
 */
export const runValidator = (validator, body) => {
  let blocked = null;
  const res = { status: (code) => ({ json: (payload) => { blocked = { status: code, json: payload }; } }) };
  validator({ body }, res, () => {});
  return blocked;
};

const WRONG_TYPE = () => fail(400, "요청 형식이 올바르지 않습니다.");

/**
 * 글자여야 하는 값에 객체·배열·숫자가 오면 400. 없는 값(undefined·null)은 기존 검증이 다룬다.
 * 기존 서버도 2026-12-13(BE a05c5ef)부터 같은 문구로 거절한다(utils/textInput.js).
 */
export const wrongText = (body, fields) =>
  fields.some((field) => body[field] !== undefined && body[field] !== null && typeof body[field] !== "string") ? WRONG_TYPE() : null;

/** 주소에 같은 이름을 두 번 넣으면(tableId=a&tableId=b) 400. 기존 서버는 이런 값을 배열로 읽어 같은 문구로 거절한다. */
export const repeatedQuery = (query, name) => (query.getAll(name).length > 1 ? WRONG_TYPE() : null);

/** 글자 목록이어야 하는 값이 다른 모양이면 400. 없는 값은 통과. 기존 서버에는 없는 확인이다(의도한 차이). */
export const wrongList = (body, fields) =>
  fields.some((field) => {
    const value = body[field];
    return value !== undefined && value !== null && !(Array.isArray(value) && value.every((item) => typeof item === "string"));
  }) ? WRONG_TYPE() : null;
