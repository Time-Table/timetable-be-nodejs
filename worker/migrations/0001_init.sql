-- D1 표 구조. 기준은 models/ 의 Mongoose 모델 11개다.
-- 공통 규칙
--   * oid       : 기존 응답의 "_id"(24자 16진수). 옮겨 온 줄은 기존 값 그대로, 새 줄은 같은 모양으로 만든다.
--   * 시각      : ISO 8601 UTC 글자("2026-12-12T03:04:05.678Z"). 글자 순서가 시간 순서와 같다.
--   * 목록      : JSON 글자(공백 없이). 응답에 그대로 이어 붙여 풀고 다시 싸는 계산을 아낀다.
--   * 조회 순서 : 넣은 순서(id). Mongo에서 정렬 없이 읽던 순서와 같다.

-- 표(Table)
CREATE TABLE tables (
  table_id            TEXT PRIMARY KEY,
  oid                 TEXT NOT NULL,
  title               TEXT NOT NULL,
  dates               TEXT NOT NULL DEFAULT '[]',
  start_hour          TEXT,                         -- 날짜 투표 표는 NULL
  end_hour            TEXT,
  baned_cells         TEXT NOT NULL DEFAULT '[]',
  creator_visitor_id  TEXT,                         -- 통계 전용. 응답에 내보내지 않는다.
  activation_snapshot TEXT,                         -- 만든 때의 기준값(JSON). 응답에 내보내지 않는다.
  version             INTEGER,                      -- 응답의 "__v". 참여·저장·대화마다 1씩 오른다.
  created_at          TEXT,
  updated_at          TEXT
);
CREATE INDEX tables_created_at ON tables (created_at);

-- 참여자(User). 비밀번호: 옮겨 온 사람은 bcrypt 값 그대로, Worker에서 새로 만든 사람은 "s1$소금$해시".
CREATE TABLE users (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  oid             TEXT NOT NULL,
  table_id        TEXT NOT NULL,
  name            TEXT NOT NULL,
  password        TEXT NOT NULL,
  available_times TEXT NOT NULL DEFAULT '[]',
  created_at      TEXT,
  updated_at      TEXT
);
CREATE UNIQUE INDEX users_table_name ON users (table_id, name);

-- 저장해 둔 칸별 집계(Schedule). 표마다 한 줄.
CREATE TABLE schedules (
  table_id   TEXT PRIMARY KEY,
  oid        TEXT NOT NULL,
  time_info  TEXT NOT NULL DEFAULT '[]',
  created_at TEXT,
  updated_at TEXT
);

-- 대화(Chat). Mongo는 표마다 문서 하나에 배열로 쌓았고, 여기서는 메시지마다 한 줄이다.
CREATE TABLE chats (
  id        INTEGER PRIMARY KEY AUTOINCREMENT,
  oid       TEXT NOT NULL,
  table_id  TEXT NOT NULL,
  name      TEXT NOT NULL,
  message   TEXT NOT NULL,
  timestamp TEXT
);
CREATE INDEX chats_table ON chats (table_id, id);

-- 참여 취소한 사람(DeletedUser)
CREATE TABLE deleted_users (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  oid             TEXT NOT NULL,
  table_id        TEXT NOT NULL,
  name            TEXT NOT NULL,
  user_id         TEXT NOT NULL,
  available_times TEXT NOT NULL DEFAULT '[]',
  created_at      TEXT,
  updated_at      TEXT
);
CREATE INDEX deleted_users_table ON deleted_users (table_id);

-- 활성화 장부(TableActivation). 표를 지워도 남는다. 이름·칸은 없다.
CREATE TABLE table_activations (
  table_id             TEXT PRIMARY KEY,
  version              INTEGER,
  created_at           TEXT,
  deadline_at          TEXT,
  excluded_reason      TEXT,
  key_salt             TEXT,
  schedule_fingerprint TEXT,
  schedule_changed     INTEGER NOT NULL DEFAULT 0,
  incomplete           INTEGER NOT NULL DEFAULT 0,
  participants         TEXT NOT NULL DEFAULT '[]'   -- [{key, firstSavedAt}] 가장 이른 3명
);

-- 날짜별 방문·생성·참여 카운터(Visiter). 날짜는 한국시간 YYYY-MM-DD.
CREATE TABLE visiters (
  date                     TEXT PRIMARY KEY,
  oid                      TEXT NOT NULL,
  version                  INTEGER,
  today_visit_landing_page INTEGER NOT NULL DEFAULT 0,
  total_visit_landing_page INTEGER NOT NULL DEFAULT 0,
  today_visit_create_page  INTEGER NOT NULL DEFAULT 0,
  total_visit_create_page  INTEGER NOT NULL DEFAULT 0,
  today_visit_about_page   INTEGER NOT NULL DEFAULT 0,
  total_visit_about_page   INTEGER NOT NULL DEFAULT 0,
  today_visit_use_page     INTEGER NOT NULL DEFAULT 0,
  total_visit_use_page     INTEGER NOT NULL DEFAULT 0,
  today_table_create_count INTEGER NOT NULL DEFAULT 0,
  total_table_create_count INTEGER NOT NULL DEFAULT 0,
  today_sign_up            INTEGER NOT NULL DEFAULT 0,
  total_sign_up            INTEGER NOT NULL DEFAULT 0,
  today_login              INTEGER NOT NULL DEFAULT 0,
  total_login              INTEGER NOT NULL DEFAULT 0
);

-- 퍼널 이벤트(Event). 180일 지난 줄은 정해진 시각에 도는 작업이 지운다(Mongo의 자동 삭제를 대신한다).
CREATE TABLE events (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  oid           TEXT NOT NULL,
  name          TEXT NOT NULL,
  visitor_id    TEXT NOT NULL,
  table_id      TEXT,
  source        TEXT,
  device        TEXT,
  creation_path TEXT,
  ui_version    TEXT,
  table_type    TEXT,
  view_id       TEXT,
  tab_id        TEXT,
  seq           INTEGER,
  reason        TEXT,
  join_type     TEXT,
  table_role    TEXT,
  date          TEXT NOT NULL,
  created_at    TEXT NOT NULL
);
-- 관리자 보고서가 읽는 줄을 줄이는 인덱스(src/lib/sql.js 설명). 인덱스 하나마다 이벤트 한 건이 쓰는 줄이 1 늘어난다.
CREATE INDEX events_date_visitor ON events (date, visitor_id);   -- 기간을 정한 집계, 기간 지난 기록 지우기
CREATE INDEX events_visitor_date ON events (visitor_id, date);   -- 브라우저별로 묶는 전체 기간 집계, 첫 방문·재방문
CREATE INDEX events_name_time ON events (name, created_at);      -- 정해진 이벤트만 보는 집계(실패·출처·실험)

-- 실험 상태(Experiment). 줄이 없으면: 랜딩 A/B는 진행 중, 표 화면 A/B 2회차는 꺼짐.
CREATE TABLE experiments (
  key        TEXT PRIMARY KEY,
  oid        TEXT NOT NULL,
  started_at TEXT,
  stopped_at TEXT
);

-- 문의(Inquiry). 받은 날부터 10년 지난 줄은 정해진 시각에 도는 작업이 지운다.
CREATE TABLE inquiries (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  oid             TEXT NOT NULL,
  category        TEXT NOT NULL,
  email           TEXT,
  summary         TEXT NOT NULL,
  detail          TEXT NOT NULL,
  hope            TEXT,
  status          TEXT,
  ctx_name        TEXT,
  ctx_table_id    TEXT,
  ctx_from_path   TEXT,
  ctx_user_agent  TEXT,
  ctx_viewport    TEXT,
  ctx_time_zone   TEXT,
  ctx_visitor_id  TEXT,
  created_at      TEXT NOT NULL
);
CREATE UNIQUE INDEX inquiries_oid ON inquiries (oid);
CREATE INDEX inquiries_created_at ON inquiries (created_at);

-- 정확해야 하는 요청 제한의 횟수(표 만들기 1분, 쓰기 전체 하루, 관리자 로그인 실패 15분, 문의 접수 10분).
-- Mongo에는 없던 표다(기존 서버는 메모리에서 셌다). WITHOUT ROWID라서 횟수를 적을 때 한 줄만 쓴다.
-- key는 "종류:IP"의 해시다(IP를 그대로 두지 않는다). 창이 끝난 줄은 정해진 시각에 도는 작업이 지운다.
CREATE TABLE rate_hits (
  key      TEXT PRIMARY KEY,
  hits     INTEGER NOT NULL,
  reset_at TEXT NOT NULL
) WITHOUT ROWID;

-- 블로그 글 조회(BlogView). 지우지 않는다.
CREATE TABLE blog_views (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  oid        TEXT NOT NULL,
  slug       TEXT NOT NULL,
  visitor_id TEXT NOT NULL,
  source     TEXT,
  device     TEXT,
  date       TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX blog_views_date_slug ON blog_views (date, slug);
CREATE INDEX blog_views_visitor ON blog_views (visitor_id);
