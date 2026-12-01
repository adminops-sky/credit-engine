-- ============================================================
-- محرك التقييم الائتماني - مخطط SQL Server
-- يُنفَّذ تلقائيًا عند تشغيل الخادم (آمن للتكرار)، ويمكن لفريق قواعد البيانات
-- مراجعته وتشغيله يدويًا. الفاصل بين الجمل هو سطر GO.
-- الأوقات تُخزَّن كأعداد (ملّي ثانية منذ 1970) في أعمدة FLOAT.
-- ============================================================

IF OBJECT_ID(N'dbo.users', N'U') IS NULL
CREATE TABLE dbo.users (
  id              NVARCHAR(36)  NOT NULL PRIMARY KEY,
  username        NVARCHAR(64)  NOT NULL,
  display_name    NVARCHAR(200) NOT NULL,
  role            NVARCHAR(16)  NOT NULL,
  pw_hash         NVARCHAR(400) NOT NULL,
  must_change     INT           NOT NULL DEFAULT 0,
  active          INT           NOT NULL DEFAULT 1,
  failed_attempts INT           NOT NULL DEFAULT 0,
  locked_until    FLOAT         NOT NULL DEFAULT 0,
  created_at      FLOAT         NOT NULL,
  created_by      NVARCHAR(36)  NULL,
  last_login      FLOAT         NULL,
  CONSTRAINT UQ_users_username UNIQUE (username)
)
GO

IF OBJECT_ID(N'dbo.sessions', N'U') IS NULL
CREATE TABLE dbo.sessions (
  token_hash  NVARCHAR(64) NOT NULL PRIMARY KEY,
  user_id     NVARCHAR(36) NOT NULL,
  created_at  FLOAT        NOT NULL,
  expires_at  FLOAT        NOT NULL,
  last_seen   FLOAT        NOT NULL
)
GO

IF OBJECT_ID(N'dbo.app_config', N'U') IS NULL
CREATE TABLE dbo.app_config (
  id          INT            NOT NULL PRIMARY KEY,
  body        NVARCHAR(MAX)  NOT NULL,
  version     INT            NOT NULL,
  updated_at  FLOAT          NOT NULL,
  updated_by  NVARCHAR(36)   NULL
)
GO

IF OBJECT_ID(N'dbo.applications', N'U') IS NULL
CREATE TABLE dbo.applications (
  id              NVARCHAR(36)  NOT NULL PRIMARY KEY,
  name            NVARCHAR(200) NOT NULL,
  age             FLOAT NOT NULL,
  edu             NVARCHAR(40)  NOT NULL,
  job             NVARCHAR(40)  NOT NULL,
  emp             FLOAT NOT NULL,
  income          FLOAT NOT NULL,
  debt            FLOAT NOT NULL,
  late            INT   NOT NULL,
  util            FLOAT NOT NULL,
  area            NVARCHAR(40)  NOT NULL,
  club            NVARCHAR(40)  NOT NULL,
  school          NVARCHAR(40)  NOT NULL,
  coll            NVARCHAR(40)  NOT NULL,
  amount          FLOAT NOT NULL,
  created_at      FLOAT NOT NULL,
  created_by      NVARCHAR(36)  NULL,
  status          NVARCHAR(16)  NOT NULL DEFAULT 'pending',
  score           FLOAT NULL,
  decision        NVARCHAR(16)  NULL,
  dti             FLOAT NULL,
  reason_primary  NVARCHAR(40)  NULL,
  result_json     NVARCHAR(MAX) NULL,
  cfg_version     INT   NULL,
  reviewed_at     FLOAT NULL,
  reviewed_by     NVARCHAR(36)  NULL,
  is_example      INT   NOT NULL DEFAULT 0,
  extra_json      NVARCHAR(MAX) NULL        -- قيم البنود المخصصة المضافة من الإعدادات
)
GO

-- ترقية قواعد بيانات قائمة: إضافة عمود البنود المخصصة إن لم يوجد (آمن للتكرار)
IF COL_LENGTH(N'dbo.applications', N'extra_json') IS NULL
  ALTER TABLE dbo.applications ADD extra_json NVARCHAR(MAX) NULL
GO

IF OBJECT_ID(N'dbo.audit_log', N'U') IS NULL
CREATE TABLE dbo.audit_log (
  id         NVARCHAR(36)   NOT NULL PRIMARY KEY,
  ts         FLOAT          NOT NULL,
  user_id    NVARCHAR(36)   NULL,
  username   NVARCHAR(64)   NULL,
  act        NVARCHAR(40)   NOT NULL,
  target_id  NVARCHAR(100)  NULL,
  info       NVARCHAR(1000) NULL,
  ip         NVARCHAR(64)   NULL
)
GO

IF OBJECT_ID(N'dbo.application_docs', N'U') IS NULL
CREATE TABLE dbo.application_docs (
  id              NVARCHAR(36)  NOT NULL PRIMARY KEY,
  application_id  NVARCHAR(36)  NOT NULL,
  kind            NVARCHAR(16)  NOT NULL,   -- iscore | bank
  source          NVARCHAR(16)  NOT NULL,   -- ai_pdf | excel | csv | manual
  status          NVARCHAR(16)  NOT NULL,   -- draft | confirmed
  extracted_json  NVARCHAR(MAX) NULL,       -- القيم المستخرجة والمؤشرات (بلا نص المستند الأصلي)
  inputs_json     NVARCHAR(MAX) NULL,       -- المدخلات التي اعتمدها المحلل وتدخل في المحرك
  narrative       NVARCHAR(MAX) NULL,       -- ملخص نصي من الذكاء الاصطناعي (معلومة مساعدة فقط)
  warnings_json   NVARCHAR(MAX) NULL,
  file_name       NVARCHAR(260) NULL,
  file_sha256     NVARCHAR(64)  NULL,
  file_size       INT NULL,
  ai_model        NVARCHAR(80)  NULL,
  created_at      FLOAT NOT NULL,
  created_by      NVARCHAR(36)  NULL,
  confirmed_at    FLOAT NULL,
  confirmed_by    NVARCHAR(36)  NULL
)
GO

IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'IX_docs_app' AND object_id = OBJECT_ID(N'dbo.application_docs'))
CREATE INDEX IX_docs_app ON dbo.application_docs (application_id, kind)
GO

IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'IX_applications_status' AND object_id = OBJECT_ID(N'dbo.applications'))
CREATE INDEX IX_applications_status ON dbo.applications (status, created_at)
GO

IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'IX_sessions_user' AND object_id = OBJECT_ID(N'dbo.sessions'))
CREATE INDEX IX_sessions_user ON dbo.sessions (user_id)
GO

IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'IX_audit_ts' AND object_id = OBJECT_ID(N'dbo.audit_log'))
CREATE INDEX IX_audit_ts ON dbo.audit_log (ts)
GO

IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'IX_audit_ip' AND object_id = OBJECT_ID(N'dbo.audit_log'))
CREATE INDEX IX_audit_ip ON dbo.audit_log (ip, ts)
GO

-- حصة استخدام الذكاء الاصطناعي لكل مستخدم (30 في الساعة)
IF OBJECT_ID(N'dbo.ai_usage', N'U') IS NULL
CREATE TABLE dbo.ai_usage (
  id       NVARCHAR(36) NOT NULL PRIMARY KEY,
  user_id  NVARCHAR(36) NOT NULL,
  ts       FLOAT        NOT NULL
)
GO

IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'IX_ai_usage_user' AND object_id = OBJECT_ID(N'dbo.ai_usage'))
CREATE INDEX IX_ai_usage_user ON dbo.ai_usage (user_id, ts)
GO

-- عرض للتقارير (Power BI / Excel): قراءة فقط، بتواريخ حقيقية وأسماء المستخدمين
CREATE OR ALTER VIEW dbo.vw_credit_applications AS
SELECT
  a.id,
  a.name                                              AS customer_name,
  DATEADD(SECOND, CAST(a.created_at / 1000 AS INT), CAST('19700101' AS DATETIME2)) AS created_at_utc,
  a.status,
  a.decision,
  a.score,
  a.dti                                               AS debt_to_income_pct,
  a.reason_primary,
  a.amount                                            AS requested_amount,
  a.age, a.edu, a.job, a.emp AS years_employed, a.income, a.debt, a.late AS late_payments_12m,
  a.util AS credit_utilization_pct, a.area, a.club, a.school, a.coll AS collateral,
  a.cfg_version,
  DATEADD(SECOND, CAST(a.reviewed_at / 1000 AS INT), CAST('19700101' AS DATETIME2)) AS reviewed_at_utc,
  cu.display_name                                     AS created_by_name,
  ru.display_name                                     AS reviewed_by_name,
  a.is_example
FROM dbo.applications a
LEFT JOIN dbo.users cu ON cu.id = a.created_by
LEFT JOIN dbo.users ru ON ru.id = a.reviewed_by
GO
