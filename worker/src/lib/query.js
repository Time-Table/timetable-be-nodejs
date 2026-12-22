/**
 * 주소의 값 하나를 기존 서버(Express의 단순 해석)가 읽던 모양으로 돌려준다.
 * 없으면 undefined, 한 번이면 글자, 같은 이름이 두 번 이상이면 배열이다.
 * 기존 처리 함수의 식(Number(값) || 0 등)을 그대로 옮겨 쓰기 위해서다.
 */
export const queryRaw = (query, name) => {
  const all = query.getAll(name);
  return all.length === 0 ? undefined : all.length === 1 ? all[0] : all;
};
