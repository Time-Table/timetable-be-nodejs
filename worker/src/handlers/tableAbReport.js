/**
 * 표 화면 A/B 2회차 결과(GET /admin/experiments/table-ab, 관리자). 설계·계산 규칙의 정본은 하네스 specs/table-ab-2.md,
 * 계산은 기존 services/tableAbService.js와 같다. 단위는 식별된 브라우저(visitorId), 배정은 visitorId 해시다.
 * 이름·visitorId·표 ID는 응답에 담지 않는다.
 */
import { send } from "../lib/http.js";
import { deadlineFor, registeredWithin, tableShape } from "../lib/deadline.js";
import { TABLE_AB, isDateOnlyTable, srmPValue, tableUiFor, wilson } from "../lib/legacy.js";
import { DAY_MS, kstDay, kstIso } from "../lib/time.js";

const SRM_ALPHA = 0.01;
const AMBIGUOUS_MS = 30 * 1000;
const EVENT_NAMES = ["ui_view", "ui_switch", "ab_state_fail", "join_submit", "join_success",
  "join_fail", "schedule_save", "save_fail", "ui_load_fail", "ui_vote"];
// 판정 문턱은 [시작] 전에 사람이 정한다. 정하기 전에는 판정하지 않는다.
const RULE = { srmAlpha: SRM_ALPHA, minTriedPerArm: null };
const CHUNK = 2000;
const percent = (value) => (value === null || value === undefined ? null : Math.round(value * 1000) / 10);
const ratio = (count, total) => (total ? percent(count / total) : null);
const stateOf = (row) => (!row?.started_at ? "off" : row.stopped_at ? "stopped" : "running");

/**
 * 어느 시각의 화면 선택 = 그때까지의 선택 기록(본 화면·바꾼 화면, 모든 표) 중 마지막 것.
 * 같은 탭 안에서는 seq, 탭이 다르면 서버 시각으로 순서를 정한다.
 * 다른 탭의 마지막 두 기록이 30초 안이고 서로 다르면 순서 불명(ambiguous).
 */
const finalOf = (segments) => {
  if (!segments.length) return null;
  const lastByTab = new Map();
  for (const seg of segments) {
    const key = seg.tabId || "-";
    const prev = lastByTab.get(key);
    const later = !prev || (Number.isInteger(seg.seq) && Number.isInteger(prev.seq) ? seg.seq > prev.seq : seg.at > prev.at);
    if (later) lastByTab.set(key, seg);
  }
  const tails = [...lastByTab.values()].sort((a, b) => b.at - a.at);
  if (tails.length > 1 && tails[0].ui !== tails[1].ui && tails[0].at - tails[1].at < AMBIGUOUS_MS) return { ambiguous: true };
  return { ui: tails[0].ui, at: tails[0].at };
};

/** 배정별 "화면을 교체한 사람 중 마감 때 B를 유지한" 비율과 평균(조건부 선호). */
const preferenceOf = (rows) => {
  const side = (arm) => {
    const list = rows.filter((row) => row.assigned === arm && row.switched && row.final);
    const decided = list.filter((row) => !row.final.ambiguous);
    const finalB = decided.filter((row) => row.final.ui === "B").length;
    const n = decided.length;
    const ci = wilson(finalB, n);
    return { tried: n, finalB, ambiguous: list.length - n, rate: n ? percent(finalB / n) : null, ci95: ci ? ci.map(percent) : null };
  };
  const a = side("A");
  const b = side("B");
  let mean = null;
  let ci95 = null;
  if (a.tried && b.tried) {
    // 평균 구간: 배정별 Wilson 구간을 합친다(표본이 적거나 0%·100%여도 폭이 0이 되지 않는다).
    const pa = a.finalB / a.tried;
    const pb = b.finalB / b.tried;
    const wa = wilson(a.finalB, a.tried);
    const wb = wilson(b.finalB, b.tried);
    const m = (pa + pb) / 2;
    mean = percent(m);
    ci95 = [
      percent(Math.max(0, m - Math.sqrt((pa - wa[0]) ** 2 + (pb - wb[0]) ** 2) / 2)),
      percent(Math.min(1, m + Math.sqrt((wa[1] - pa) ** 2 + (wb[1] - pb) ** 2) / 2)),
    ];
  }
  return { A: a, B: b, mean, ci95 };
};

const verdictOf = ({ srm, preference }) => {
  if (srm !== null && srm < RULE.srmAlpha) return "srm_alert";
  if (!RULE.minTriedPerArm) return "rule_pending";
  if (preference.A.tried < RULE.minTriedPerArm || preference.B.tried < RULE.minTriedPerArm || !preference.ci95) return "insufficient";
  if (preference.ci95[0] > 50) return "b_preferred";
  if (preference.ci95[1] < 50) return "a_preferred";
  return "no_difference";
};

const inList = async (db, sql, values, ...binds) => {
  const out = [];
  for (let i = 0; i < values.length; i += CHUNK) {
    const { results } = await db.prepare(sql).bind(JSON.stringify(values.slice(i, i + CHUNK)), ...binds).all();
    out.push(...results);
  }
  return out;
};

export const getTableAbReport = async (req) => {
  const { db } = req;
  const now = new Date();
  const doc = await db.prepare("SELECT started_at, stopped_at FROM experiments WHERE key = ?").bind(TABLE_AB.key).first();
  const state = stateOf(doc);
  const experiment = {
    key: TABLE_AB.key, state, startedAt: kstIso(doc?.started_at), stoppedAt: kstIso(doc?.stopped_at), asOf: kstIso(now),
    maxDeadlineDays: TABLE_AB.maxDeadlineDays, rule: RULE,
  };
  if (state === "off") return send(200, { success: true, data: { experiment } });

  const startAt = Date.parse(doc.started_at);
  const stoppedAt = doc.stopped_at ? Date.parse(doc.stopped_at) : null;
  const endAt = stoppedAt !== null && stoppedAt < +now ? stoppedAt : +now;
  experiment.day = Math.max(1, Math.floor((endAt - startAt) / DAY_MS) + 1);

  const { results } = await db
    .prepare(
      "SELECT name, visitor_id, table_id, ui_version, tab_id, seq, reason, join_type, created_at FROM events INDEXED BY events_name_time " +
        `WHERE created_at >= ?1 AND created_at < ?2 AND name IN (${EVENT_NAMES.map((name) => `'${name}'`).join(", ")}) ORDER BY created_at, id`,
    )
    .bind(new Date(startAt).toISOString(), new Date(endAt).toISOString())
    .all();
  const events = results
    .filter((row) => typeof row.visitor_id === "string" && row.visitor_id)
    .map((row) => ({
      name: row.name, visitorId: row.visitor_id, tableId: row.table_id, uiVersion: row.ui_version, tabId: row.tab_id,
      seq: row.seq, reason: row.reason, joinType: row.join_type, at: Date.parse(row.created_at),
    }));

  // 브라우저별로 모은다.
  const visitors = new Map();
  const visitorOf = (id) => {
    if (!visitors.has(id)) visitors.set(id, { id, assigned: tableUiFor(id), views: [], marks: [], votes: [], stateFail: false });
    return visitors.get(id);
  };
  for (const e of events) {
    const v = visitorOf(e.visitorId);
    if (e.name === "ab_state_fail") v.stateFail = true;
    if (e.name === "ui_vote" && e.uiVersion) {
      // 투표 기록: 마지막 것이 지금 표다(취소면 표 없음). 순서는 화면 선택과 같은 규칙.
      v.votes.push({ ui: e.reason === "cancel" ? "none" : e.uiVersion, tabId: e.tabId, seq: e.seq, at: e.at });
    }
    if ((e.name === "ui_view" || e.name === "ui_switch") && e.uiVersion) {
      const mark = { tableId: e.tableId, ui: e.uiVersion, tabId: e.tabId, seq: e.seq, at: e.at };
      v.marks.push(mark);
      if (e.name === "ui_view") v.views.push(mark);
    }
  }

  // 대상 표: 마감이 지났고 시작 + 150일 안이며, 마감까지 3명 이상 참여 등록. 날짜 투표 표는 늘 새 화면이라 대상이 아니다.
  const viewedTableIds = [...new Set([...visitors.values()].flatMap((v) => v.views.map((s) => s.tableId)))].filter(Boolean);
  const tableRows = await inList(
    db, "SELECT table_id, dates, start_hour, end_hour, created_at FROM tables WHERE table_id IN (SELECT value FROM json_each(?))", viewedTableIds,
  );
  const limit = startAt + TABLE_AB.maxDeadlineDays * DAY_MS;
  const closed = tableRows
    .map(tableShape)
    .filter((table) => !isDateOnlyTable(table))
    .map((table) => ({ ...table, deadlineAt: deadlineFor(table) }))
    // 마감 상한은 집계 끝(중단했으면 중단 시각). 중단 뒤에 마감된 표는 마감 때 선택을 볼 수 없어 넣지 않는다.
    .filter((table) => table.deadlineAt !== null && table.deadlineAt <= endAt && table.deadlineAt <= limit);
  const counts = await registeredWithin(db, closed.map((table) => ({ tableId: table.tableId, from: table.createdAt, to: table.deadlineAt })));
  const qualifying = new Map(closed.filter((t) => (counts.get(t.tableId) || 0) >= 3).map((t) => [t.tableId, t]));
  const changedRows = await inList(
    db, "SELECT table_id FROM table_activations WHERE schedule_changed = 1 AND table_id IN (SELECT value FROM json_each(?))", [...qualifying.keys()],
  );

  // 브라우저별 마감 때 유지한 화면(대상 표 조건부, 모든 표). 브라우저 한 줄로 센다.
  // - 기준 시각: 그 브라우저가 마감 전에 본 대상 표들 중 가장 늦은 마감. 모든 표 기준은 집계 끝.
  // - 유지한 화면: 기준 시각까지의 마지막 선택. 교체한 사람: 기준 시각까지 A·B 두 화면을 모두 실제로 본 사람.
  const stateAt = (v, before) => {
    const final = finalOf(v.marks.filter((m) => m.at < before));
    const seen = new Set(v.views.filter((s) => s.at < before).map((s) => s.ui));
    return { final, switched: Boolean(final) && seen.has("A") && seen.has("B") };
  };
  const rows = [];
  for (const v of visitors.values()) {
    if (!v.views.length) continue;
    let cutoff = null;
    for (const s of v.views) {
      const table = qualifying.get(s.tableId);
      if (table && s.at < table.deadlineAt && (cutoff === null || table.deadlineAt > cutoff)) cutoff = table.deadlineAt;
    }
    const inQualifying = cutoff === null ? { final: null, switched: false } : stateAt(v, cutoff);
    const all = stateAt(v, Infinity);
    rows.push({
      assigned: v.assigned, switched: inQualifying.switched, switchedAll: all.switched,
      final: inQualifying.final, finalAll: all.final, observedBefore: false, id: v.id,
    });
  }
  // 실험 전 기록이 관측된 브라우저(보관 180일 안에서만 보인다).
  const beforeRows = await inList(
    // 브라우저마다 하나만 찾으면 멈춘다. 날짜 조건은 (브라우저, 날짜) 인덱스로 시작 뒤 기록을 건너뛰기 위한 것이다.
    db, "SELECT v.value AS visitor_id FROM json_each(?1) v WHERE EXISTS (SELECT 1 FROM events e INDEXED BY events_visitor_date " +
      "WHERE e.visitor_id = v.value AND e.date <= ?3 AND e.created_at < ?2)",
    rows.map((row) => row.id), new Date(startAt).toISOString(), kstDay(new Date(startAt)),
  );
  const before = new Set(beforeRows.map((row) => row.visitor_id));
  for (const row of rows) row.observedBefore = before.has(row.id);

  const exposed = { A: rows.filter((r) => r.assigned === "A").length, B: rows.filter((r) => r.assigned === "B").length };
  const stateFailOnly = { A: 0, B: 0 };
  for (const v of visitors.values()) if (v.stateFail && !v.views.length) stateFailOnly[v.assigned] += 1;
  const srm = srmPValue(exposed.A, exposed.B, TABLE_AB.bPercent / 100);
  const preference = preferenceOf(rows);
  const allTables = preferenceOf(rows.map((r) => ({ ...r, final: r.finalAll, switched: r.switchedAll })));
  const triedShare = {
    A: ratio(rows.filter((r) => r.assigned === "A" && r.switchedAll).length, exposed.A),
    B: ratio(rows.filter((r) => r.assigned === "B" && r.switchedAll).length, exposed.B),
  };
  const byHistory = {
    observed: preferenceOf(rows.filter((r) => r.observedBefore)),
    notObserved: preferenceOf(rows.filter((r) => !r.observedBefore)),
  };

  // 실패(화면 = 그 기록의 uiVersion). 요청 기준과 브라우저 기준을 따로 센다. 실험 집계는 화면 값이 있는 기록만 쓴다.
  const failures = {};
  const joins = {};
  for (const ui of ["A", "B"]) {
    const of = (name) => events.filter((e) => e.name === name && e.uiVersion === ui);
    const peopleWith = (names) => new Set(events.filter((e) => names.includes(e.name) && e.uiVersion === ui).map((e) => e.visitorId));
    const joinFails = of("join_fail");
    const invalid = joinFails.filter((e) => e.reason === "invalid_input").length;
    const serverFails = joinFails.length - invalid;
    const submits = of("join_submit").length;
    const byReason = {};
    for (const e of joinFails) byReason[e.reason] = (byReason[e.reason] || 0) + 1;
    const joinTried = peopleWith(["join_submit", "join_fail"]);
    const joinFailed = peopleWith(["join_fail"]);
    const saves = of("schedule_save").length;
    const saveFails = of("save_fail").length;
    const saveTried = peopleWith(["schedule_save", "save_fail"]);
    const saveFailed = peopleWith(["save_fail"]);
    failures[ui] = {
      join: {
        requests: submits, failed: serverFails, rate: ratio(serverFails, submits),
        invalidInput: invalid, invalidRate: ratio(invalid, submits + invalid), byReason,
        people: joinTried.size, peopleFailed: joinFailed.size, peopleRate: ratio(joinFailed.size, joinTried.size),
      },
      save: {
        attempts: saves + saveFails, failed: saveFails, rate: ratio(saveFails, saves + saveFails),
        people: saveTried.size, peopleFailed: saveFailed.size, peopleRate: ratio(saveFailed.size, saveTried.size),
      },
    };
    const success = of("join_success");
    joins[ui] = {
      new: success.filter((e) => e.joinType === "new").length,
      returning: success.filter((e) => e.joinType === "returning").length,
      unknown: success.filter((e) => !e.joinType).length,
    };
  }
  const bLoadFail = (e) => e.name === "ui_load_fail" && e.uiVersion === "B";
  const bTried = new Set(events.filter((e) => (e.name === "ui_view" && e.uiVersion === "B") || bLoadFail(e)).map((e) => e.visitorId));
  const bRetry = new Set(events.filter((e) => bLoadFail(e) && e.reason === "chunk_retry").map((e) => e.visitorId));
  const bFailed = new Set(events.filter((e) => bLoadFail(e) && e.reason === "chunk_failed").map((e) => e.visitorId));
  failures.B.load = {
    people: bTried.size, retried: bRetry.size, retryRate: ratio(bRetry.size, bTried.size),
    failed: bFailed.size, failedRate: ratio(bFailed.size, bTried.size),
  };

  // 띠 하트 투표(보조): 브라우저마다 집계 끝 기준 마지막 표. 취소했거나 순서 불명이면 표 없음. 판정에는 쓰지 않는다.
  const votes = { A: 0, B: 0, voters: 0, exposed: rows.length, rate: null };
  for (const v of visitors.values()) {
    if (!v.votes.length) continue;
    const last = finalOf(v.votes);
    if (!last || last.ambiguous || (last.ui !== "A" && last.ui !== "B")) continue;
    votes.voters += 1;
    votes[last.ui] += 1;
  }
  votes.rate = ratio(votes.voters, votes.exposed);

  // 마지막으로 켜 둔 화면: 화면을 본 브라우저마다 집계 끝 기준 마지막 선택. 순서를 모르면 unknown. 판정에는 쓰지 않는다.
  const lastUi = { A: 0, B: 0, unknown: 0, total: rows.length };
  for (const row of rows) {
    const ui = row.finalAll && !row.finalAll.ambiguous ? row.finalAll.ui : null;
    if (ui === "A" || ui === "B") lastUi[ui] += 1;
    else lastUi.unknown += 1;
  }

  return send(200, {
    success: true,
    data: {
      experiment,
      assignment: { A: exposed.A, B: exposed.B, srmPValue: srm === null ? null : Math.round(srm * 10000) / 10000, stateFailOnly },
      tables: { qualifying: qualifying.size, changed: changedRows.length, closed: closed.length },
      preference: { conditional: preference, allTables, triedShare, byHistory },
      failures,
      joins,
      votes,
      lastUi,
      verdict: verdictOf({ srm, preference }),
    },
  });
};
