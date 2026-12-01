-- مخطط SQLite للتجربة والتطوير فقط (نفس البنية المنطقية لمخطط SQL Server)

CREATE TABLE IF NOT EXISTS users (
  id              TEXT PRIMARY KEY,
  username        TEXT NOT NULL UNIQUE,
  display_name    TEXT NOT NULL,
  role            TEXT NOT NULL,
  pw_hash         TEXT NOT NULL,
  must_change     INTEGER NOT NULL DEFAULT 0,
  active          INTEGER NOT NULL DEFAULT 1,
  failed_attempts INTEGER NOT NULL DEFAULT 0,
  locked_until    REAL NOT NULL DEFAULT 0,
  created_at      REAL NOT NULL,
  created_by      TEXT,
  last_login      REAL
)
GO

CREATE TABLE IF NOT EXISTS sessions (
  token_hash  TEXT PRIMARY KEY,
  user_id     TEXT NOT NULL,
  created_at  REAL NOT NULL,
  expires_at  REAL NOT NULL,
  last_seen   REAL NOT NULL
)
GO

CREATE TABLE IF NOT EXISTS app_config (
  id          INTEGER PRIMARY KEY,
  body        TEXT NOT NULL,
  version     INTEGER NOT NULL,
  updated_at  REAL NOT NULL,
  updated_by  TEXT
)
GO

CREATE TABLE IF NOT EXISTS applications (
  id              TEXT PRIMARY KEY,
  name            TEXT NOT NULL,
  age             REAL NOT NULL,
  edu             TEXT NOT NULL,
  job             TEXT NOT NULL,
  emp             REAL NOT NULL,
  income          REAL NOT NULL,
  debt            REAL NOT NULL,
  late            INTEGER NOT NULL,
  util            REAL NOT NULL,
  area            TEXT NOT NULL,
  club            TEXT NOT NULL,
  school          TEXT NOT NULL,
  coll            TEXT NOT NULL,
  amount          REAL NOT NULL,
  created_at      REAL NOT NULL,
  created_by      TEXT,
  status          TEXT NOT NULL DEFAULT 'pending',
  score           REAL,
  decision        TEXT,
  dti             REAL,
  reason_primary  TEXT,
  result_json     TEXT,
  cfg_version     INTEGER,
  reviewed_at     REAL,
  reviewed_by     TEXT,
  is_example      INTEGER NOT NULL DEFAULT 0,
  extra_json      TEXT
)
GO

CREATE TABLE IF NOT EXISTS audit_log (
  id         TEXT PRIMARY KEY,
  ts         REAL NOT NULL,
  user_id    TEXT,
  username   TEXT,
  act        TEXT NOT NULL,
  target_id  TEXT,
  info       TEXT,
  ip         TEXT
)
GO

CREATE TABLE IF NOT EXISTS application_docs (
  id              TEXT PRIMARY KEY,
  application_id  TEXT NOT NULL,
  kind            TEXT NOT NULL,
  source          TEXT NOT NULL,
  status          TEXT NOT NULL,
  extracted_json  TEXT,
  inputs_json     TEXT,
  narrative       TEXT,
  warnings_json   TEXT,
  file_name       TEXT,
  file_sha256     TEXT,
  file_size       INTEGER,
  ai_model        TEXT,
  created_at      REAL NOT NULL,
  created_by      TEXT,
  confirmed_at    REAL,
  confirmed_by    TEXT
)
GO

CREATE INDEX IF NOT EXISTS IX_docs_app ON application_docs (application_id, kind)
GO

CREATE INDEX IF NOT EXISTS IX_applications_status ON applications (status, created_at)
GO

CREATE INDEX IF NOT EXISTS IX_sessions_user ON sessions (user_id)
GO

CREATE INDEX IF NOT EXISTS IX_audit_ts ON audit_log (ts)
GO

CREATE INDEX IF NOT EXISTS IX_audit_ip ON audit_log (ip, ts)
GO

CREATE TABLE IF NOT EXISTS ai_usage (
  id       TEXT PRIMARY KEY,
  user_id  TEXT NOT NULL,
  ts       REAL NOT NULL
)
GO

CREATE INDEX IF NOT EXISTS IX_ai_usage_user ON ai_usage (user_id, ts)
GO

CREATE VIEW IF NOT EXISTS vw_credit_applications AS
SELECT
  a.id,
  a.name AS customer_name,
  datetime(a.created_at / 1000, 'unixepoch') AS created_at_utc,
  a.status, a.decision, a.score,
  a.dti AS debt_to_income_pct,
  a.reason_primary,
  a.amount AS requested_amount,
  a.age, a.edu, a.job, a.emp AS years_employed, a.income, a.debt, a.late AS late_payments_12m,
  a.util AS credit_utilization_pct, a.area, a.club, a.school, a.coll AS collateral,
  a.cfg_version,
  datetime(a.reviewed_at / 1000, 'unixepoch') AS reviewed_at_utc,
  cu.display_name AS created_by_name,
  ru.display_name AS reviewed_by_name,
  a.is_example
FROM applications a
LEFT JOIN users cu ON cu.id = a.created_by
LEFT JOIN users ru ON ru.id = a.reviewed_by
GO
