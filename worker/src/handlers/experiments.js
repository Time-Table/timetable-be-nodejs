import { fail, ok } from "../lib/http.js";
import { newOid } from "../lib/ids.js";
import { kstIso } from "../lib/time.js";

// 기존 utils/tableExperiment.js의 TABLE_AB.key와 같아야 한다. 바꾸면 쌓인 기록의 배정이 바뀐다.
export const TABLE_AB_KEY = "table-ab-2";

const stateOf = (row) => (!row?.started_at ? "off" : row.stopped_at ? "stopped" : "running");

export const readTableAbState = async (db) => {
  const row = await db.prepare("SELECT started_at, stopped_at FROM experiments WHERE key = ?").bind(TABLE_AB_KEY).first();
  return {
    key: TABLE_AB_KEY,
    state: stateOf(row),
    startedAt: kstIso(row?.started_at),
    stoppedAt: kstIso(row?.stopped_at),
  };
};

/** GET /experiments/table-ab (공개). FE가 표 화면을 열 때 읽는다. 캐시하지 않는다. */
export const getTableAbState = async (req) => ({
  ...ok(await readTableAbState(req.db)),
  headers: { "cache-control": "no-store" },
});

/** POST /admin/experiments/table-ab/start (관리자). 처음 한 번만 시작 시각을 적는다. 이미 시작했으면 409와 지금 상태. */
export const startTableAb = async (req) => {
  const written = await req.db
    .prepare(
      "INSERT INTO experiments (key, oid, started_at) VALUES (?1, ?2, ?3) " +
        "ON CONFLICT(key) DO UPDATE SET started_at = excluded.started_at WHERE experiments.started_at IS NULL",
    )
    .bind(TABLE_AB_KEY, newOid(), new Date().toISOString())
    .run();
  const state = await readTableAbState(req.db);
  if (!written.meta.changes) return fail(409, "이미 시작한 실험입니다.", { data: state });
  return ok(state);
};

/** POST /admin/experiments/table-ab/stop (관리자). 시작한 뒤 처음 한 번만 된다. 되돌리기는 없다. */
export const stopTableAb = async (req) => {
  const written = await req.db
    .prepare("UPDATE experiments SET stopped_at = ?1 WHERE key = ?2 AND started_at IS NOT NULL AND stopped_at IS NULL")
    .bind(new Date().toISOString(), TABLE_AB_KEY)
    .run();
  const state = await readTableAbState(req.db);
  if (!written.meta.changes) return fail(409, "시작하지 않았거나 이미 중단한 실험입니다.", { data: state });
  return ok(state);
};
