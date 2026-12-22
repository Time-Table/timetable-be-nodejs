/**
 * 운영 크기 흉내: 비교용 가짜 데이터를 여러 벌로 불리는 SQL과, 그 크기에서 재는 요청 목록.
 * usage.mjs(로컬)와 remote/(Cloudflare에 올린 시험용 Worker)가 함께 쓴다.
 * 불린 벌마다 방문자·표 ID에 번호를 붙이고 날짜를 5일씩 뒤로 민다(이벤트가 180일에 고르게 퍼진다).
 */
export const growStatements = (copies) => {
  const numbers = `WITH RECURSIVE n(k) AS (SELECT 1 UNION ALL SELECT k + 1 FROM n WHERE k < ${copies})`;
  const back = (column) => `strftime('%Y-%m-%dT%H:%M:%fZ', ${column}, '-' || (k * 5) || ' days')`;
  const tagged = (column) => `CASE WHEN ${column} IS NULL THEN NULL ELSE ${column} || '-' || k END`;
  return [
    `${numbers} INSERT INTO tables (table_id, oid, title, dates, start_hour, end_hour, baned_cells, creator_visitor_id, activation_snapshot, version, created_at, updated_at)
     SELECT table_id || '-' || k, lower(hex(randomblob(12))), title, dates, start_hour, end_hour, baned_cells, ${tagged("creator_visitor_id")}, activation_snapshot, version, ${back("created_at")}, ${back("updated_at")} FROM tables, n`,
    `${numbers} INSERT INTO users (oid, table_id, name, password, available_times, created_at, updated_at)
     SELECT lower(hex(randomblob(12))), table_id || '-' || k, name, password, available_times, ${back("created_at")}, ${back("updated_at")} FROM users, n`,
    `${numbers} INSERT INTO table_activations (table_id, version, created_at, deadline_at, excluded_reason, key_salt, schedule_fingerprint, schedule_changed, incomplete, participants)
     SELECT table_id || '-' || k, version, ${back("created_at")}, ${back("deadline_at")}, excluded_reason, key_salt, schedule_fingerprint, schedule_changed, incomplete, participants FROM table_activations, n`,
    `${numbers} INSERT INTO events (oid, name, visitor_id, table_id, source, device, creation_path, ui_version, table_type, view_id, tab_id, seq, reason, join_type, table_role, date, created_at)
     SELECT lower(hex(randomblob(12))), name, visitor_id || '-' || k, ${tagged("table_id")}, source, device, creation_path, ui_version, table_type, view_id, tab_id, seq, reason, join_type, table_role,
       date(date, '-' || (k * 5) || ' days'), ${back("created_at")} FROM events, n`,
  ];
};

/** 관리자 보고서와 손님 요청. [이름, 메서드, 경로, 본문] */
export const usageRequests = (anyTable) => [
  ["핵심 지표 · 전체 기간", "GET", "/api/admin/metrics/overview?days=0"],
  ["핵심 지표 · 90일", "GET", "/api/admin/metrics/overview?days=90"],
  ["핵심 지표 · 30일", "GET", "/api/admin/metrics/overview?days=30"],
  ["퍼널 · 전체 기간", "GET", "/api/events/funnels?days=0"],
  ["퍼널 · 90일", "GET", "/api/events/funnels?days=90"],
  ["퍼널 · 30일", "GET", "/api/events/funnels?days=30"],
  ["추이 · 90일", "GET", "/api/admin/trends?days=90"],
  ["추이 · 30일", "GET", "/api/admin/trends?days=30"],
  ["유입 · 90일", "GET", "/api/admin/audience?days=90"],
  ["유입 · 30일", "GET", "/api/admin/audience?days=30"],
  ["랜딩 A/B 결과", "GET", "/api/admin/experiments/landing-ab"],
  ["표 화면 A/B 결과", "GET", "/api/admin/experiments/table-ab"],
  ["블로그 통계 · 30일", "GET", "/api/blog-views/stats?days=30"],
  ["관리자 표 목록", "GET", "/api/tables"],
  ["대화 모아 보기", "GET", "/api/admin/chats?limit=200"],
  ["문의 목록", "GET", "/api/admin/inquiries"],
  ["방문 집계", "GET", "/api/visits"],
  ["랜딩 집계(손님)", "GET", "/api/stats/landing"],
  ["표 정보(손님)", "GET", `/api/tables/${anyTable}`],
  ["참여자 목록(손님)", "GET", `/api/users?tableId=${anyTable}`],
  ["저장된 집계(손님)", "GET", `/api/schedules?tableId=${anyTable}`],
  ["이벤트 기록(손님)", "POST", "/api/events", { name: "landing_view", visitorId: "usage-check-visitor" }],
  ["방문 기록(손님)", "POST", "/api/visits", { page: "landing" }],
];

// 관리자 화면을 열고 탭을 한 번씩 다 눌렀을 때 나가는 요청(운영 FE ManagerPage.jsx, 기본 기간 30일 · "3인 참여"만 전체 기간).
// 핵심 지표는 세 탭(대시보드·3인 참여·사용자 분석)이 따로 부른다.
export const LAP = [
  "추이 · 30일", "방문 집계", "랜딩 집계(손님)", "핵심 지표 · 30일", // 대시보드
  "방문 집계", // 월별 추이
  "퍼널 · 전체 기간", "핵심 지표 · 전체 기간", // 3인 참여 달성률
  "퍼널 · 30일", // 퍼널 분석
  "유입 · 30일", "관리자 표 목록", "핵심 지표 · 30일", // 사용자 분석
  "블로그 통계 · 30일", "관리자 표 목록", "대화 모아 보기", "문의 목록", "랜딩 A/B 결과", "표 화면 A/B 결과",
];
