// src/db/postgres/syncIndexes.mjs
//
// PostgreSQL 索引同步：把 Mongoose 模型声明的 unique 索引补齐到 PG。
// 背景：PG 模式下索引完全靠 schema.sql 手工建，schema 演进/模型新增的 unique 索引
// 容易漏建（例如 aibot_bots.bot_id 曾缺失，导致同凭证重复登记不被拒 → 双连接互踢）。
// 这与 config/syncIndexes.mjs（Mongo）对应，是 PG 侧的兜底。
//
// 做法：遍历 mongoose.models（PG 切换前均已 mongoose.model 注册），取每个 schema.indexes()
// 里 unique=true 的项，映射成 PG 的 CREATE UNIQUE INDEX IF NOT EXISTS，含 partialFilterExpression
// → WHERE（PG 部分索引）。全程幂等，失败不阻断启动。
import mongoose from 'mongoose';
import { query } from './connection.mjs';

// 模型名 -> PG 表名（与 models.mjs 的 withDefaults 一致）
const TABLE = {
  User: 'users', UserGroup: 'user_groups', Hotel: 'hotels', MonitorList: 'monitor_lists',
  ScrapeRecord: 'scrape_records', ScrapeJob: 'scrape_jobs', Alert: 'alerts', AlertRule: 'alert_rules',
  CreditAccount: 'credit_accounts', CreditLedger: 'credit_ledgers', CreditOrder: 'credit_orders',
  CreditRechargeRequest: 'credit_recharge_requests', Order: 'orders', AibotBot: 'aibot_bots',
  AibotIdentity: 'aibot_identities', AibotBinding: 'aibot_bindings', FeishuApp: 'feishu_apps',
  CtripSession: 'ctrip_sessions', SystemConfig: 'system_configs', WechatConfig: 'wechat_configs',
  AiAdvicePageCache: 'ai_advice_page_caches', AiAdviceFeedback: 'ai_advice_feedbacks',
  RangeAdviceCache: 'range_advice_caches', RangeAdviceLog: 'range_advice_logs',
  GeoHotelCache: 'geo_hotel_caches', OperationLog: 'operation_logs',
};

const snake = (s) => String(s).replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase();

function sqlLiteral(v) {
  if (typeof v === 'number' || typeof v === 'boolean') return String(v);
  return `'${String(v).replace(/'/g, "''")}'`;
}

export function whereFromPartial(expr) {
  if (!expr || typeof expr !== 'object') return '';
  const parts = [];
  for (const [k, v] of Object.entries(expr)) {
    if (v && typeof v === 'object' && '$in' in v) {
      parts.push(`"${snake(k)}" IN (${v.$in.map(sqlLiteral).join(', ')})`);
    } else if (v && typeof v === 'object' && '$ne' in v) {
      parts.push(`"${snake(k)}" <> ${sqlLiteral(v.$ne)}`);
    } else if (v && typeof v === 'object' && v.$type === 'string') {
      // Scalar text columns: Mongo's string-only partial index excludes SQL NULL.
      parts.push(`"${snake(k)}" IS NOT NULL`);
    } else {
      parts.push(`"${snake(k)}" = ${sqlLiteral(v)}`);
    }
  }
  return parts.length ? ` WHERE ${parts.join(' AND ')}` : '';
}

// 把 mongoose 索引键规范化：支持 {a:1,b:-1} 和 {a:1} 的键序
function idxName(table, cols, partial) {
  const base = `uq_${table}_${cols.join('_')}`.replace(/[^a-zA-Z0-9_]/g, '_').slice(0, 60);
  return partial ? `${base}_p` : base;
}

export async function syncPgIndexes() {
  if (String(process.env.PG_SYNC_INDEXES || '').toLowerCase() === 'false') {
    console.log('⏭️  PG 索引同步已禁用 (PG_SYNC_INDEXES=false)');
    return { created: 0, failed: [] };
  }
  // 确保全部模型文件已加载（每个文件在导出切换前都会 mongoose.model 注册原始模型），
  // 避免调用时机早于业务路由 import 导致 mongoose.models 不全。
  for (const name of Object.keys(TABLE)) {
    try { await import(`../../models/${name}.mjs`); } catch {}
  }
  let created = 0;
  const failed = [];
  for (const [name, model] of Object.entries(mongoose.models)) {
    const table = TABLE[name];
    if (!table || !model?.schema) continue;
    let idxs = [];
    try { idxs = model.schema.indexes(); } catch { continue; }
    for (const [keys, opts] of idxs) {
      if (!opts || opts.unique !== true) continue;
      const rawKeys = Object.keys(keys);
      // 跳过含嵌套路径（带点号，如 localClient.idempotencyKey）的索引：嵌套唯一由 schema.sql
      // 的表达式索引（如 (local_client->>'idempotencyKey')）处理，不能建普通列唯一索引。
      if (rawKeys.some((k) => k.includes('.'))) continue;
      const cols = rawKeys.map(snake);
      if (!cols.length) continue;
      const partial = opts.partialFilterExpression || null;
      // Keep Mongo's existing index name unchanged, but converge PG migration and
      // model sync on one canonical parent/type index rather than duplicate indexes.
      const parentJobIndex = name === 'ScrapeJob' && rawKeys.join(',') === 'parentJobId,jobType';
      const iname = parentJobIndex ? 'uq_job_parent_type' : (opts.name || idxName(table, cols, partial));
      const sql = `CREATE UNIQUE INDEX IF NOT EXISTS "${iname}" ON "${table}" (${cols.map((c) => `"${c}"`).join(', ')})${whereFromPartial(partial)}`;
      try {
        await query(sql);
        created++;
      } catch (err) {
        failed.push(`${table}(${cols.join('+')}): ${err.message}`);
      }
    }
  }
  console.log(`🗂️  PG 唯一索引同步完成：确保 ${created} 个，失败 ${failed.length} 个`);
  if (failed.length) console.warn('⚠️  PG 索引同步失败项:', failed.join(' | '));
  return { created, failed };
}

export default { syncPgIndexes };
