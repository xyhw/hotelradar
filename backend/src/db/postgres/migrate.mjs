// PostgreSQL 幂等迁移：给已存在的表补齐新增列。
// 背景：CREATE TABLE IF NOT EXISTS 对已存在的表不会追加新列，
// 因此 schema 演进时需要显式 ALTER TABLE ADD COLUMN IF NOT EXISTS。
import { query, tx } from './connection.mjs';

// 需要确保存在的列（表 -> [列定义]）。ADD COLUMN IF NOT EXISTS 保证幂等。
const COLUMNS = {
  ai_advice_feedbacks: ['updated_at TIMESTAMPTZ NOT NULL DEFAULT now()', 'created_at TIMESTAMPTZ NOT NULL DEFAULT now()'],
  ai_advice_page_caches: ['updated_at TIMESTAMPTZ NOT NULL DEFAULT now()'],
  aibot_bindings: ['updated_at TIMESTAMPTZ NOT NULL DEFAULT now()'],
  aibot_bots: ['updated_at TIMESTAMPTZ NOT NULL DEFAULT now()'],
  aibot_identities: ['updated_at TIMESTAMPTZ NOT NULL DEFAULT now()'],
  credit_ledgers: ['updated_at TIMESTAMPTZ NOT NULL DEFAULT now()'],
  credit_orders: ['updated_at TIMESTAMPTZ NOT NULL DEFAULT now()'],
  credit_recharge_requests: ['updated_at TIMESTAMPTZ NOT NULL DEFAULT now()'],
  feishu_apps: ['updated_at TIMESTAMPTZ NOT NULL DEFAULT now()'],
  operation_logs: ['updated_at TIMESTAMPTZ NOT NULL DEFAULT now()'],
  orders: ['updated_at TIMESTAMPTZ NOT NULL DEFAULT now()'],
  range_advice_caches: ['updated_at TIMESTAMPTZ NOT NULL DEFAULT now()'],
  range_advice_logs: ['updated_at TIMESTAMPTZ NOT NULL DEFAULT now()'],
  system_configs: ['created_at TIMESTAMPTZ NOT NULL DEFAULT now()', 'updated_at TIMESTAMPTZ NOT NULL DEFAULT now()'],
  wechat_configs: ['updated_at TIMESTAMPTZ NOT NULL DEFAULT now()'],
  // 其它历史遗漏
  monitor_lists: ['brand_code TEXT NOT NULL DEFAULT \'\'', "role TEXT NOT NULL DEFAULT 'own'"],
  ctrip_sessions: ["source TEXT NOT NULL DEFAULT 'qr'", "member_hash TEXT NOT NULL DEFAULT ''"],
  users: ['avatar_url TEXT NOT NULL DEFAULT \'\''],
  scrape_records: [
    'updated_at TIMESTAMPTZ NOT NULL DEFAULT now()',
    'raw JSONB', 'snapshot_source TEXT', 'total_available_rooms INTEGER',
  ],
  alerts: [
    'is_favorite BOOLEAN NOT NULL DEFAULT false', 'ignore_reason TEXT NOT NULL DEFAULT \'\'',
    'handled_at TIMESTAMPTZ', 'push_status TEXT NOT NULL DEFAULT \'\'',
    'push_channels JSONB NOT NULL DEFAULT \'[]\'', 'push_skipped TEXT NOT NULL DEFAULT \'\'',
    'push_error TEXT NOT NULL DEFAULT \'\'', 'pushed_at TIMESTAMPTZ', 'sent_at TIMESTAMPTZ',
  ],
  scrape_jobs: [
    'updated_at TIMESTAMPTZ NOT NULL DEFAULT now()',
    'channel_chain JSONB NOT NULL DEFAULT \'[]\'', 'channel_used TEXT NOT NULL DEFAULT \'\'',
    'cooldown_hit BOOLEAN NOT NULL DEFAULT false', 'priority INTEGER NOT NULL DEFAULT 0',
    'retry_count INTEGER NOT NULL DEFAULT 0', 'check_in TEXT', 'check_out TEXT',
    'lease_token TEXT NOT NULL DEFAULT \'\'', 'lease_expires_at TIMESTAMPTZ',
    'active_dedupe_key TEXT',
    'observed_at TIMESTAMPTZ', 'min_price INTEGER', 'duration_ms INTEGER',
    'scrape_duration_ms INTEGER', 'error_layer TEXT NOT NULL DEFAULT \'\'',
    'scrape_record_id TEXT', 'shared_user_ids JSONB NOT NULL DEFAULT \'[]\'',
    'target_scrape_record_id TEXT', 'target_scrape_record_ids JSONB NOT NULL DEFAULT \'[]\'',
    'write_errors JSONB NOT NULL DEFAULT \'[]\'',
    'write_success_count INTEGER NOT NULL DEFAULT 0', 'write_failure_count INTEGER NOT NULL DEFAULT 0',
  ],
  monitor_lists_extra: [],
};

// 合并同表的多批定义
const MERGED = {};
for (const [table, cols] of Object.entries(COLUMNS)) {
  if (!MERGED[table]) MERGED[table] = [];
  MERGED[table].push(...cols);
}

export async function migrateAddColumns() {
  let applied = 0;
  for (const [table, cols] of Object.entries(MERGED)) {
    for (const def of cols) {
      const col = def.split(/\s+/)[0];
      try {
        await query(`ALTER TABLE "${table}" ADD COLUMN IF NOT EXISTS "${col}" ${def.slice(col.length).trim()}`);
        applied += 1;
      } catch (e) {
        // 表不存在时忽略（首次部署 schema.sql 会建表）
        if (!/does not exist/.test(e.message)) throw e;
      }
    }
  }
  console.log(`✓ 列迁移完成（${applied} 条 ALTER 幂等执行）`);
}

// 唯一索引：CREATE TABLE IF NOT EXISTS 对已存在的表不会补索引，
// 这里用 CREATE UNIQUE INDEX IF NOT EXISTS 保证去重约束在任何库上都成立。
const UNIQUE_INDEXES = [
  ['uq_feedback_user_hotel_scope', 'ai_advice_feedbacks', '(user_id, hotel_id, scope)'],
  ['uq_identity_wecom', 'aibot_identities', '(bot_ref, wecom_userid) WHERE wecom_userid <> \'\''],
  ['uq_identity_feishu', 'aibot_identities', '(feishu_app_ref, feishu_open_id) WHERE feishu_open_id <> \'\''],
  ['uq_job_parent_type', 'scrape_jobs', "(parent_job_id, job_type) WHERE parent_job_id IS NOT NULL AND job_type = 'future7d' AND status IN ('queued', 'running', 'success')"],
  ['uq_scrape_job_active_key', 'scrape_jobs', "(active_dedupe_key) WHERE active_dedupe_key IS NOT NULL AND status IN ('queued', 'running')"],
  ['uq_record_user_idem', 'scrape_records',
    '(user_id, (local_client->>\'idempotencyKey\')) WHERE local_client->>\'idempotencyKey\' IS NOT NULL AND local_client->>\'idempotencyKey\' <> \'\''],
];

async function ensureUniqueIndex(name, table, definition) {
  await tx(async (client) => {
    const found = await client.query(
      'SELECT indexdef FROM pg_indexes WHERE schemaname = current_schema() AND indexname = $1',
      [name],
    );
    const existingDef = String(found.rows[0]?.indexdef || '');
    const existingPredicate = existingDef.match(/\bWHERE\b([\s\S]*)$/i)?.[1] || '';
    // PostgreSQL rewrites IN to ANY in pg_indexes; compare the known stale
    // predicate shapes instead of SQL text. A current index must keep its OID.
    const staleParentIndex = name === 'uq_job_parent_type' && existingDef
      && (!/future7d/i.test(existingPredicate) || !/status/i.test(existingPredicate));
    const staleActiveKeyIndex = name === 'uq_scrape_job_active_key' && existingDef && !/status/i.test(existingPredicate);
    if (staleParentIndex || staleActiveKeyIndex) {
      await client.query(`DROP INDEX IF EXISTS "${name}"`);
    }
    await client.query(`CREATE UNIQUE INDEX IF NOT EXISTS "${name}" ON "${table}" ${definition}`);
    if (name === 'uq_job_parent_type') {
      // Older PG sync used this generated name for the equivalent partial index.
      // Remove it only after the canonical constraint is ready. Both DDL steps
      // roll back together if replacement fails; never delete historical jobs.
      await client.query('DROP INDEX IF EXISTS "uq_scrape_jobs_parent_job_id_job_type_p"');
    }
  });
}

export async function migrateAddIndexes() {
  let applied = 0;
  for (const [name, table, definition] of UNIQUE_INDEXES) {
    try {
      await ensureUniqueIndex(name, table, definition);
      applied += 1;
    } catch (e) {
      // 表不存在 / 已存在重复数据时跳过并告警，不阻断启动
      console.warn(`[migrate] 唯一索引 ${name} 未创建: ${e.message}`);
    }
  }
  console.log(`✓ 唯一索引迁移完成（${applied}/${UNIQUE_INDEXES.length}）`);
}
