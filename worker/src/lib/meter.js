/**
 * D1 사용량 재기. 어느 요청이 몇 줄을 읽고 쓰는지 본다.
 *
 * 환경변수 METER가 "1"일 때만 켠다(비교 도구가 켠다). 켜면 응답 헤더 x-d1-rows에 "읽은 줄,쓴 줄,문장 수"를 싣는다.
 * 꺼져 있으면 DB를 그대로 쓴다.
 */
export const metered = (db) => {
  const used = { read: 0, written: 0, statements: 0 };
  const add = (result) => {
    used.statements += 1;
    used.read += result?.meta?.rows_read || 0;
    used.written += result?.meta?.rows_written || 0;
    return result;
  };
  const wrap = (statement) => ({
    raw: statement,
    bind: (...values) => wrap(statement.bind(...values)),
    all: async () => add(await statement.all()),
    run: async () => add(await statement.run()),
    // first()는 사용량을 돌려주지 않아 all()로 읽고 첫 줄만 준다.
    first: async (column) => {
      const row = add(await statement.all()).results[0];
      if (row === undefined) return null;
      return column === undefined ? row : row[column];
    },
  });
  return {
    used,
    db: {
      prepare: (sql) => wrap(db.prepare(sql)),
      batch: async (statements) => (await db.batch(statements.map((statement) => statement.raw))).map(add),
    },
  };
};
