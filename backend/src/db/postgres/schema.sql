-- HotelRadar PostgreSQL Schema (与 MongoDB 模型 1:1 对应)
-- 约定：
--   _id 使用 TEXT 存 24 位 ObjectId 十六进制，保持与前端/现有 API 兼容
--   嵌套对象/数组统一用 JSONB，读写语义与 Mongoose 文档一致
--   未设置的可空唯一字段存 NULL（PG 唯一索引允许多个 NULL，等价 Mongo sparse）
--   枚举用 TEXT + CHECK，取值与 Mongoose enum 保持完全一致

BEGIN;

-- ============================================================
-- 用户与组织
-- ============================================================
CREATE TABLE IF NOT EXISTS users (
  _id                       TEXT PRIMARY KEY,
  openid                    TEXT UNIQUE,
  wechat_open_id            TEXT UNIQUE,
  wechat_union_id           TEXT,
  username                  TEXT UNIQUE,
  email                     TEXT UNIQUE,
  phone                     TEXT UNIQUE,
  email_verified            BOOLEAN NOT NULL DEFAULT false,
  email_verified_at         TIMESTAMPTZ,
  email_verify_token_hash   TEXT,
  email_verify_expire_at    TIMESTAMPTZ,
  password_hash             TEXT,
  password_reset_token_hash TEXT,
  password_reset_expire_at  TIMESTAMPTZ,
  magic_login_token_hash    TEXT,
  magic_login_expire_at     TIMESTAMPTZ,
  auth_providers            JSONB NOT NULL DEFAULT '[]',
  nickname                  TEXT NOT NULL DEFAULT '',
  avatar_url                TEXT NOT NULL DEFAULT '',
  role                      TEXT NOT NULL DEFAULT 'user',
  plan                      TEXT NOT NULL DEFAULT 'free',
  plan_expiry               TIMESTAMPTZ,
  is_active                 BOOLEAN NOT NULL DEFAULT true,
  scrape_notify_mode        TEXT NOT NULL DEFAULT 'every',
  alert_push_mode           TEXT NOT NULL DEFAULT 'private',
  notification_config       JSONB,
  entitlements              JSONB,
  last_login_at             TIMESTAMPTZ,
  created_at                TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at                TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_users_openid ON users (openid);
CREATE INDEX IF NOT EXISTS idx_users_wechat_open_id ON users (wechat_open_id);
CREATE INDEX IF NOT EXISTS idx_users_role ON users (role);

CREATE TABLE IF NOT EXISTS user_groups (
  _id        TEXT PRIMARY KEY,
  name       TEXT NOT NULL UNIQUE,
  note       TEXT NOT NULL DEFAULT '',
  bot_ref    TEXT UNIQUE,
  user_ids   JSONB NOT NULL DEFAULT '[]',
  created_by TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- ============================================================
-- 酒店与监控
-- ============================================================
CREATE TABLE IF NOT EXISTS hotels (
  _id        TEXT PRIMARY KEY,
  hotel_id   TEXT NOT NULL UNIQUE,
  name       TEXT NOT NULL,
  brand      TEXT NOT NULL DEFAULT '',
  city       TEXT NOT NULL DEFAULT '',
  address    TEXT NOT NULL DEFAULT '',
  lat        DOUBLE PRECISION,
  lng        DOUBLE PRECISION,
  rating     NUMERIC NOT NULL DEFAULT 0,
  tags       JSONB NOT NULL DEFAULT '[]',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS monitor_lists (
  _id                     TEXT PRIMARY KEY,
  user_id                 TEXT NOT NULL REFERENCES users(_id),
  hotel_id                TEXT NOT NULL,
  role                    TEXT NOT NULL DEFAULT 'own',
  provider_id             TEXT NOT NULL DEFAULT 'jinjiang',
  provider_hotel_id       TEXT NOT NULL DEFAULT '',
  name                    TEXT NOT NULL DEFAULT '',
  brand                   TEXT NOT NULL DEFAULT '',
  brand_code              TEXT NOT NULL DEFAULT '',
  city                    TEXT NOT NULL DEFAULT '',
  city_code               TEXT NOT NULL DEFAULT '',
  address                 TEXT NOT NULL DEFAULT '',
  detail_url              TEXT NOT NULL DEFAULT '',
  lat                     DOUBLE PRECISION,
  lng                     DOUBLE PRECISION,
  is_active               BOOLEAN NOT NULL DEFAULT true,
  candidates              JSONB NOT NULL DEFAULT '[]',
  competitors             JSONB NOT NULL DEFAULT '[]',
  pull_coordinates        JSONB,
  nearby_candidates       JSONB NOT NULL DEFAULT '[]',
  nearby_hotel_ids        JSONB NOT NULL DEFAULT '[]',
  competitor_hotels       JSONB NOT NULL DEFAULT '[]',
  competitor_next_adjust_at TIMESTAMPTZ,
  competitor_updated_at   TIMESTAMPTZ,
  rate_url                TEXT NOT NULL DEFAULT '',
  renovation_time         TEXT NOT NULL DEFAULT '',
  room_count              INTEGER,
  distance                NUMERIC,
  meta_updated_at         TIMESTAMPTZ,
  scrape_consecutive_failures INTEGER NOT NULL DEFAULT 0,
  scrape_next_eligible_at TIMESTAMPTZ,
  added_at                TIMESTAMPTZ DEFAULT now(),
  last_scrape_at          TIMESTAMPTZ,
  created_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at              TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_monitor_user_hotel ON monitor_lists (user_id, hotel_id);
CREATE INDEX IF NOT EXISTS idx_monitor_user_active ON monitor_lists (user_id, is_active);

-- ============================================================
-- 采集记录（数据量最大，预留分区）
-- ============================================================
CREATE TABLE IF NOT EXISTS scrape_records (
  _id               TEXT PRIMARY KEY,
  user_id           TEXT NOT NULL,
  hotel_id          TEXT NOT NULL,
  provider_id       TEXT NOT NULL,
  provider_hotel_id TEXT NOT NULL DEFAULT '',
  hotel_name        TEXT NOT NULL DEFAULT '',
  hotel_meta        JSONB,
  date              TEXT NOT NULL,
  check_in          TEXT,
  check_out         TEXT,
  min_price         INTEGER NOT NULL DEFAULT 0,
  avg_price         INTEGER NOT NULL DEFAULT 0,
  max_price         INTEGER NOT NULL DEFAULT 0,
  sold_out_rate    NUMERIC,
  rooms             JSONB NOT NULL DEFAULT '[]',
  future_prices     JSONB NOT NULL DEFAULT '[]',
  nearby            JSONB NOT NULL DEFAULT '[]',
  point_advice      JSONB,
  raw               JSONB,
  snapshot_source   TEXT,
  total_available_rooms INTEGER,
  status            TEXT NOT NULL DEFAULT 'success',
  scraped_at        TIMESTAMPTZ,
  served_at         TIMESTAMPTZ,
  local_client      JSONB,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_record_user_hotel_date ON scrape_records (user_id, hotel_id, date DESC);
CREATE INDEX IF NOT EXISTS idx_record_hotel_scraped ON scrape_records (hotel_id, scraped_at DESC);
CREATE INDEX IF NOT EXISTS idx_record_provider ON scrape_records (provider_id);
CREATE INDEX IF NOT EXISTS idx_record_local_key ON scrape_records ((local_client->>'idempotencyKey'));
-- 与 Mongo 的 {userId, localClient.idempotencyKey} 唯一索引对齐：
-- 桌面端重复上传必须被数据库层挡住（应用层查询之外的第二道保险）
CREATE UNIQUE INDEX IF NOT EXISTS uq_record_user_idem
  ON scrape_records (user_id, (local_client->>'idempotencyKey'))
  WHERE local_client->>'idempotencyKey' IS NOT NULL
    AND local_client->>'idempotencyKey' <> '';

CREATE TABLE IF NOT EXISTS scrape_jobs (
  _id                   TEXT PRIMARY KEY,
  user_id               TEXT NOT NULL,
  hotel_id              TEXT NOT NULL,
  hotel_name            TEXT NOT NULL DEFAULT '',
  source                TEXT NOT NULL DEFAULT 'manual',
  job_type              TEXT NOT NULL DEFAULT 'main',
  provider_id           TEXT NOT NULL DEFAULT '',
  parent_job_id         TEXT,
  competitor_hotel_ids  JSONB NOT NULL DEFAULT '[]',
  competitor_results    JSONB NOT NULL DEFAULT '[]',
  channel_chain         JSONB NOT NULL DEFAULT '[]',
  channel_used          TEXT NOT NULL DEFAULT '',
  cooldown_hit          BOOLEAN NOT NULL DEFAULT false,
  priority              INTEGER NOT NULL DEFAULT 0,
  retry_count           INTEGER NOT NULL DEFAULT 0,
  check_in              TEXT,
  check_out             TEXT,
  lease_token           TEXT NOT NULL DEFAULT '',
  lease_expires_at       TIMESTAMPTZ,
  active_dedupe_key      TEXT,
  observed_at           TIMESTAMPTZ,
  min_price             INTEGER,
  duration_ms           INTEGER,
  scrape_duration_ms    INTEGER,
  error_layer           TEXT NOT NULL DEFAULT '',
  scrape_record_id      TEXT,
  shared_user_ids       JSONB NOT NULL DEFAULT '[]',
  target_scrape_record_id TEXT,
  target_scrape_record_ids JSONB NOT NULL DEFAULT '[]',
  write_errors          JSONB NOT NULL DEFAULT '[]',
  write_success_count   INTEGER NOT NULL DEFAULT 0,
  write_failure_count   INTEGER NOT NULL DEFAULT 0,
  status                TEXT NOT NULL DEFAULT 'queued',
  attempts              INTEGER NOT NULL DEFAULT 0,
  error_code            TEXT NOT NULL DEFAULT '',
  error_message         TEXT NOT NULL DEFAULT '',
  queued_at             TIMESTAMPTZ,
  started_at            TIMESTAMPTZ,
  finished_at           TIMESTAMPTZ,
  created_at            TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_job_claim ON scrape_jobs (status, provider_id, created_at);
-- 与 Mongo ScrapeJob 的 {parentJobId, jobType} 唯一索引对齐（含 status 条件），
-- 由 syncPgIndexes 在启动时统一创建，避免与 Mongo partialFilterExpression 语义漂移。
CREATE INDEX IF NOT EXISTS idx_job_user ON scrape_jobs (user_id);
-- active_dedupe_key 唯一索引由 migrateAddIndexes / syncPgIndexes 在补列后创建，兼容旧库。

-- ============================================================
-- 告警
-- ============================================================
CREATE TABLE IF NOT EXISTS alert_rules (
  _id                TEXT PRIMARY KEY,
  user_id            TEXT NOT NULL,
  is_system          BOOLEAN NOT NULL DEFAULT false,
  name               TEXT NOT NULL,
  description        TEXT NOT NULL DEFAULT '',
  enabled            BOOLEAN NOT NULL DEFAULT true,
  scope              TEXT NOT NULL DEFAULT 'global',
  hotel_id           TEXT NOT NULL DEFAULT '',
  metric             TEXT NOT NULL,
  operator           TEXT NOT NULL DEFAULT 'gte',
  threshold          NUMERIC NOT NULL DEFAULT 0,
  threshold_max      NUMERIC,
  severity           TEXT NOT NULL DEFAULT 'medium',
  cooldown_minutes   INTEGER NOT NULL DEFAULT 60,
  notify_mode        TEXT NOT NULL DEFAULT 'immediate',
  action_suggestion  TEXT NOT NULL DEFAULT '',
  created_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at         TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_rule_user ON alert_rules (user_id, enabled);

CREATE TABLE IF NOT EXISTS alerts (
  _id                TEXT PRIMARY KEY,
  user_id            TEXT NOT NULL,
  hotel_id           TEXT NOT NULL,
  hotel_name         TEXT NOT NULL DEFAULT '',
  type               TEXT NOT NULL,
  rule_id            TEXT,
  scrape_record_id   TEXT,
  rule_name          TEXT NOT NULL DEFAULT '',
  title              TEXT NOT NULL,
  detail             TEXT NOT NULL DEFAULT '',
  severity           TEXT NOT NULL DEFAULT 'medium',
  status             TEXT NOT NULL DEFAULT 'pending',
  occurrence_count   INTEGER NOT NULL DEFAULT 1,
  first_seen_at      TIMESTAMPTZ,
  last_seen_at       TIMESTAMPTZ,
  basis              JSONB,
  action_suggestion  TEXT NOT NULL DEFAULT '',
  action_url         TEXT NOT NULL DEFAULT '',
  is_read            BOOLEAN NOT NULL DEFAULT false,
  handled_by         TEXT,
  handled_note       TEXT NOT NULL DEFAULT '',
  note_tag           TEXT NOT NULL DEFAULT '',
  is_favorite        BOOLEAN NOT NULL DEFAULT false,
  ignore_reason      TEXT NOT NULL DEFAULT '',
  handled_at         TIMESTAMPTZ,
  push_status        TEXT NOT NULL DEFAULT '',
  push_channels      JSONB NOT NULL DEFAULT '[]',
  push_skipped       TEXT NOT NULL DEFAULT '',
  push_error         TEXT NOT NULL DEFAULT '',
  pushed_at          TIMESTAMPTZ,
  sent_at            TIMESTAMPTZ,
  created_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at         TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_alert_user_status ON alerts (user_id, status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_alert_record ON alerts (scrape_record_id);

-- ============================================================
-- 积分与订单
-- ============================================================
CREATE TABLE IF NOT EXISTS credit_accounts (
  _id                   TEXT PRIMARY KEY,
  user_id               TEXT NOT NULL UNIQUE,
  paid_balance          INTEGER NOT NULL DEFAULT 0,
  bonus_balance         INTEGER NOT NULL DEFAULT 0,
  total_paid_granted    INTEGER NOT NULL DEFAULT 0,
  total_bonus_granted   INTEGER NOT NULL DEFAULT 0,
  total_paid_consumed   INTEGER NOT NULL DEFAULT 0,
  total_bonus_consumed  INTEGER NOT NULL DEFAULT 0,
  created_at            TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at            TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS credit_ledgers (
  _id                 TEXT PRIMARY KEY,
  user_id             TEXT NOT NULL,
  direction           TEXT NOT NULL CHECK (direction IN ('in','out')),
  points              INTEGER NOT NULL CHECK (points >= 1),
  paid_delta          INTEGER NOT NULL DEFAULT 0,
  bonus_delta         INTEGER NOT NULL DEFAULT 0,
  bucket              TEXT NOT NULL DEFAULT 'mixed' CHECK (bucket IN ('paid','bonus','mixed')),
  reason_type         TEXT NOT NULL,
  note                TEXT NOT NULL DEFAULT '',
  operator_id         TEXT,
  operator_role       TEXT NOT NULL DEFAULT '',
  related_type        TEXT NOT NULL DEFAULT '',
  related_id          TEXT NOT NULL DEFAULT '',
  paid_balance_after  INTEGER NOT NULL DEFAULT 0,
  bonus_balance_after INTEGER NOT NULL DEFAULT 0,
  meta                JSONB,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_ledger_user ON credit_ledgers (user_id, created_at DESC);

CREATE TABLE IF NOT EXISTS credit_orders (
  _id                    TEXT PRIMARY KEY,
  order_no               TEXT NOT NULL UNIQUE,
  user_id                TEXT NOT NULL,
  product_type           TEXT NOT NULL DEFAULT 'plan',
  product_code           TEXT NOT NULL,
  months                 INTEGER NOT NULL DEFAULT 1,
  points_cost            INTEGER NOT NULL CHECK (points_cost >= 1),
  paid_used              INTEGER NOT NULL DEFAULT 0,
  bonus_used             INTEGER NOT NULL DEFAULT 0,
  status                 TEXT NOT NULL DEFAULT 'pending',
  activated_at           TIMESTAMPTZ,
  activated_until        TIMESTAMPTZ,
  refunded_at            TIMESTAMPTZ,
  manual_refund_required BOOLEAN NOT NULL DEFAULT true,
  created_by             TEXT NOT NULL DEFAULT 'user',
  operator_id            TEXT,
  note                   TEXT NOT NULL DEFAULT '',
  created_at             TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_credit_order_user ON credit_orders (user_id, status);

CREATE TABLE IF NOT EXISTS credit_recharge_requests (
  _id           TEXT PRIMARY KEY,
  request_no    TEXT NOT NULL UNIQUE,
  user_id       TEXT NOT NULL,
  points        INTEGER NOT NULL CHECK (points >= 1),
  channel       TEXT NOT NULL DEFAULT 'manual',
  status        TEXT NOT NULL DEFAULT 'pending',
  note          TEXT NOT NULL DEFAULT '',
  admin_note    TEXT NOT NULL DEFAULT '',
  operator_id   TEXT,
  operator_role TEXT NOT NULL DEFAULT '',
  processed_at  TIMESTAMPTZ,
  credited_at   TIMESTAMPTZ,
  meta          JSONB,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_recharge_user ON credit_recharge_requests (user_id, status);

CREATE TABLE IF NOT EXISTS orders (
  _id         TEXT PRIMARY KEY,
  user_id     TEXT NOT NULL,
  order_id    TEXT NOT NULL UNIQUE,
  wx_order_id TEXT NOT NULL DEFAULT '',
  plan        TEXT NOT NULL,
  months      INTEGER NOT NULL DEFAULT 1,
  amount      INTEGER NOT NULL,
  status      TEXT NOT NULL DEFAULT 'pending',
  paid_at     TIMESTAMPTZ,
  expiry      TIMESTAMPTZ,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_order_user ON orders (user_id, status);

-- ============================================================
-- 机器人 / 飞书
-- ============================================================
CREATE TABLE IF NOT EXISTS aibot_bots (
  _id               TEXT PRIMARY KEY,
  user_id           TEXT NOT NULL,
  bot_id            TEXT NOT NULL,
  bot_secret        TEXT NOT NULL DEFAULT '',
  label             TEXT NOT NULL,
  share_link        TEXT NOT NULL DEFAULT '',
  shared            BOOLEAN NOT NULL DEFAULT false,
  status            TEXT NOT NULL DEFAULT 'active',
  last_connected_at TIMESTAMPTZ,
  last_error        TEXT NOT NULL DEFAULT '',
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_bot_user ON aibot_bots (user_id, status);

CREATE TABLE IF NOT EXISTS aibot_identities (
  _id                     TEXT PRIMARY KEY,
  user_id                 TEXT NOT NULL,
  platform                TEXT NOT NULL DEFAULT 'wecom',
  bot_ref                 TEXT,
  wecom_userid            TEXT NOT NULL DEFAULT '',
  feishu_app_ref          TEXT,
  feishu_open_id          TEXT NOT NULL DEFAULT '',
  feishu_union_id         TEXT NOT NULL DEFAULT '',
  feishu_tenant_key       TEXT NOT NULL DEFAULT '',
  label                   TEXT NOT NULL DEFAULT '',
  status                  TEXT NOT NULL DEFAULT 'pending',
  identity_code_hash      TEXT NOT NULL DEFAULT '',
  identity_code_expire_at TIMESTAMPTZ,
  bound_at                TIMESTAMPTZ,
  last_msg_at             TIMESTAMPTZ,
  created_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_identity_user ON aibot_identities (user_id, platform, status);
-- 与 Mongo 的两个复合唯一索引对齐（企微身份 / 飞书身份）
CREATE UNIQUE INDEX IF NOT EXISTS uq_identity_wecom
  ON aibot_identities (bot_ref, wecom_userid) WHERE wecom_userid <> '';
CREATE UNIQUE INDEX IF NOT EXISTS uq_identity_feishu
  ON aibot_identities (feishu_app_ref, feishu_open_id) WHERE feishu_open_id <> '';

CREATE TABLE IF NOT EXISTS aibot_bindings (
  _id                    TEXT PRIMARY KEY,
  user_id                TEXT NOT NULL,
  hotel_id               TEXT NOT NULL,
  hotel_name             TEXT NOT NULL DEFAULT '',
  bot_ref                TEXT,
  alert_mode             TEXT,
  chatid                 TEXT NOT NULL DEFAULT '',
  status                 TEXT NOT NULL DEFAULT 'pending',
  chat_selected_at       TIMESTAMPTZ,
  webhook_key            TEXT NOT NULL DEFAULT '',
  binding_code_hash      TEXT NOT NULL DEFAULT '',
  binding_code_expire_at TIMESTAMPTZ,
  activated_at           TIMESTAMPTZ,
  last_msg_at            TIMESTAMPTZ,
  last_error             TEXT NOT NULL DEFAULT '',
  created_at             TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_binding_user_hotel ON aibot_bindings (user_id, hotel_id);

CREATE TABLE IF NOT EXISTS feishu_apps (
  _id               TEXT PRIMARY KEY,
  user_id           TEXT NOT NULL,
  app_id            TEXT NOT NULL,
  app_secret        TEXT NOT NULL DEFAULT '',
  name              TEXT NOT NULL,
  app_type          TEXT NOT NULL DEFAULT 'tenant',
  status            TEXT NOT NULL DEFAULT 'active',
  last_connected_at TIMESTAMPTZ,
  last_error        TEXT NOT NULL DEFAULT '',
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_feishu_user ON feishu_apps (user_id, status);

-- ============================================================
-- 携程会话（桌面版按 userId 隔离）
-- ============================================================
CREATE TABLE IF NOT EXISTS ctrip_sessions (
  _id                   TEXT PRIMARY KEY,
  user_id               TEXT NOT NULL UNIQUE,
  profile_dir           TEXT NOT NULL DEFAULT '',
  source                TEXT NOT NULL DEFAULT 'qr',
  member_hash           TEXT NOT NULL DEFAULT '',
  status                TEXT NOT NULL DEFAULT 'unbound' CHECK (status IN ('unbound','active','expired','rebinding')),
  last_login_at         TIMESTAMPTZ,
  last_login_wall_at    TIMESTAMPTZ,
  last_notify_at        TIMESTAMPTZ,
  last_rebind_at        TIMESTAMPTZ,
  last_login_duration_ms INTEGER NOT NULL DEFAULT 0,
  last_verified_at      TIMESTAMPTZ,
  last_verified_result  TEXT NOT NULL DEFAULT '',
  suspicious_fail_count INTEGER NOT NULL DEFAULT 0,
  created_at            TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at            TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- ============================================================
-- 缓存与配置
-- ============================================================
CREATE TABLE IF NOT EXISTS system_configs (
  _id   TEXT PRIMARY KEY,
  key   TEXT NOT NULL UNIQUE,
  value JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS wechat_configs (
  _id          TEXT PRIMARY KEY,
  key          TEXT NOT NULL UNIQUE,
  value        TEXT NOT NULL DEFAULT '',
  description  TEXT NOT NULL DEFAULT '',
  is_sensitive BOOLEAN NOT NULL DEFAULT false,
  "group"      TEXT NOT NULL DEFAULT 'basic',
  sort_order   INTEGER NOT NULL DEFAULT 0,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS ai_advice_page_caches (
  _id        TEXT PRIMARY KEY,
  cache_key  TEXT NOT NULL UNIQUE,
  scope      TEXT NOT NULL,
  user_id    TEXT NOT NULL,
  hotel_id   TEXT NOT NULL DEFAULT '',
  payload    JSONB NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_aicache_expire ON ai_advice_page_caches (expires_at);

CREATE TABLE IF NOT EXISTS ai_advice_feedbacks (
  _id             TEXT PRIMARY KEY,
  user_id         TEXT NOT NULL,
  hotel_id        TEXT NOT NULL,
  hotel_name      TEXT NOT NULL DEFAULT '',
  scope           TEXT NOT NULL DEFAULT 'future7d',
  feedback        TEXT NOT NULL,
  note            TEXT NOT NULL DEFAULT '',
  plan_code       TEXT NOT NULL DEFAULT 'free',
  confidence      NUMERIC,
  priority_score  NUMERIC,
  headline        TEXT NOT NULL DEFAULT '',
  action_line     TEXT NOT NULL DEFAULT '',
  reason_signals  JSONB NOT NULL DEFAULT '[]',
  pattern_keys    JSONB NOT NULL DEFAULT '[]',
  prompt_version  TEXT NOT NULL DEFAULT '',
  cache_key       TEXT NOT NULL DEFAULT '',
  model           TEXT NOT NULL DEFAULT '',
  source          TEXT NOT NULL DEFAULT 'analytics_detail',
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_feedback_user ON ai_advice_feedbacks (user_id, created_at DESC);
-- 与 Mongo aiAdviceFeedbackSchema.index({userId,hotelId,scope},{unique:true}) 对齐
CREATE UNIQUE INDEX IF NOT EXISTS uq_feedback_user_hotel_scope ON ai_advice_feedbacks (user_id, hotel_id, scope);

CREATE TABLE IF NOT EXISTS range_advice_caches (
  _id            TEXT PRIMARY KEY,
  hotel_id       TEXT NOT NULL,
  scope          TEXT NOT NULL,
  cache_key      TEXT NOT NULL UNIQUE,
  prompt_version TEXT NOT NULL DEFAULT 'v1',
  advice         JSONB NOT NULL,
  expires_at      TIMESTAMPTZ NOT NULL,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS range_advice_logs (
  _id            TEXT PRIMARY KEY,
  hotel_id       TEXT NOT NULL,
  hotel_name     TEXT NOT NULL DEFAULT '',
  scope          TEXT NOT NULL,
  cache_key      TEXT NOT NULL DEFAULT '',
  prompt_version TEXT NOT NULL DEFAULT 'v1',
  cache_hit      BOOLEAN NOT NULL DEFAULT false,
  used_llm       BOOLEAN NOT NULL DEFAULT false,
  status         TEXT NOT NULL DEFAULT 'success',
  duration_ms    INTEGER NOT NULL DEFAULT 0,
  reason         TEXT NOT NULL DEFAULT '',
  model          TEXT NOT NULL DEFAULT '',
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_raglog_hotel ON range_advice_logs (hotel_id, created_at DESC);

CREATE TABLE IF NOT EXISTS geo_hotel_caches (
  _id                TEXT PRIMARY KEY,
  provider_id        TEXT NOT NULL,
  provider_hotel_id  TEXT NOT NULL,
  hotel_id           TEXT NOT NULL DEFAULT '',
  name               TEXT NOT NULL DEFAULT '',
  brand              TEXT NOT NULL DEFAULT '',
  city               TEXT NOT NULL DEFAULT '',
  address            TEXT NOT NULL DEFAULT '',
  lat                DOUBLE PRECISION NOT NULL,
  lng                DOUBLE PRECISION NOT NULL,
  location           JSONB NOT NULL DEFAULT '{}',
  price              NUMERIC,
  source             TEXT NOT NULL DEFAULT 'nearby-query',
  created_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at         TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_geocache_provider ON geo_hotel_caches (provider_id, provider_hotel_id);
CREATE INDEX IF NOT EXISTS idx_geocache_lat_lng ON geo_hotel_caches (lat, lng);

CREATE TABLE IF NOT EXISTS operation_logs (
  _id         TEXT PRIMARY KEY,
  user_id     TEXT,
  openid      TEXT,
  action      TEXT NOT NULL,
  target      TEXT NOT NULL DEFAULT '',
  detail      JSONB NOT NULL DEFAULT '{}',
  ip          TEXT NOT NULL DEFAULT '',
  result      TEXT NOT NULL DEFAULT 'success',
  message     TEXT NOT NULL DEFAULT '',
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_oplog_user ON operation_logs (user_id, created_at DESC);

COMMIT;
