// backend/test-support/db.mjs
//
// 驱动无关的测试数据库辅助：让测试既能在 MongoDB（兜底）也能在 PostgreSQL（主）
// 下运行。通过 DB_DRIVER / PG_URL 自动选择。
//
// 用法（在测试里）：
//   import { connectTestDb, resetTables, isPg } from '../test-support/db.mjs';
//   await connectTestDb();
//   await resetTables(['aibot_bots', 'users']);   // PG: TRUNCATE ; Mongo: drop collection
//   ...
//   await disconnectTestDb();
//
// 注意：模型导入仍用 src/models/*.mjs（随 DB_DRIVER 自动切 PG/Mongo）。
//   - PG 下默认导出是 PgModel（无 .schema）
//   - 需要 schema 形状断言时，用 mongoose.models[name]（两驱动都注册了原始 Mongoose 模型）

import mongooseRef from 'mongoose';

const isPg = String(process.env.DB_DRIVER || '').toLowerCase() === 'postgres' && !!process.env.PG_URL;
let _pgConn = null;

export { isPg };

export const ALL_TABLES = [
  'users', 'user_groups', 'hotels', 'monitor_lists', 'scrape_records', 'scrape_jobs',
  'alert_rules', 'alerts', 'credit_accounts', 'credit_ledgers', 'credit_orders',
  'credit_recharge_requests', 'orders', 'aibot_bots', 'aibot_identities', 'aibot_bindings',
  'feishu_apps', 'ctrip_sessions', 'system_configs', 'wechat_configs',
  'ai_advice_page_caches', 'ai_advice_feedbacks', 'range_advice_caches',
  'range_advice_logs', 'geo_hotel_caches', 'operation_logs',
];

export async function connectTestDb() {
  if (isPg) {
    const conn = await import('../src/db/postgres/connection.mjs');
    await conn.connectPostgres();
    _pgConn = conn;
    return;
  }
  // Mongo：连测试实例（内存 Mongo 或 CI service 由 run-tests 注入 MONGODB_URI/MONGO_TEST_URI）
  const mongoose = (await import('mongoose')).default;
  if (mongoose.connection.readyState === 0) {
    const uri = process.env.MONGO_TEST_URI || process.env.MONGODB_URI || 'mongodb://127.0.0.1:27018/hotelradar_test';
    await mongoose.connect(uri);
  }
}

export async function disconnectTestDb() {
  if (isPg) {
    if (_pgConn) { await _pgConn.closePostgres(); _pgConn = null; }
    return;
  }
  const mongoose = (await import('mongoose')).default;
  if (mongoose.connection.readyState !== 0) await mongoose.disconnect();
}

// 清表：PG 用 TRUNCATE ... CASCADE；Mongo 用 drop collection
export async function resetTables(tables = []) {
  if (isPg) {
    const conn = await import('../src/db/postgres/connection.mjs');
    if (!tables.length) return;
    await conn.query(`TRUNCATE ${tables.map((t) => `"${t}"`).join(', ')} CASCADE`);
    return;
  }
  const mongoose = (await import('mongoose')).default;
  // Mongo：测试运行器已按文件隔离库名，直接 dropDatabase 最干净（避免集合名单复数不一致）。
  // 若显式给了 tables，则优先按模型真实集合名 deleteMany；给不出映射时仍 dropDatabase。
  const mongooseModels = mongoose.models;
  const resolveCollection = (t) => {
    // 尝试用模型名（PascalCase）匹配 mongoose.models，拿到真实 collection 名
    for (const [name, m] of Object.entries(mongooseModels)) {
      if (m.collection?.collectionName === t) return t;
    }
    return null;
  };
  if (tables.length && tables.every((t) => resolveCollection(t))) {
    for (const t of tables) { try { await mongoose.connection.db.collection(t).deleteMany({}); } catch {} }
    return;
  }
  try { if (mongoose.connection.db) await mongoose.connection.dropDatabase(); } catch {}
}

export async function resetAllTables() {
  await resetTables(ALL_TABLES);
}

// 取原始 Mongoose 模型（用于 schema/索引形状断言，驱动无关）。同步版本：
// 调用方须先 import 对应 '../src/models/<Name>.mjs'（触发 mongoose.model 注册）。
export function rawMongooseModel(name) {
  // 复用 connect/reset 用的同一 mongoose 单例
  return mongooseRef.models[name] || null;
}

// 确保唯一索引就绪（PG：syncPgIndexes；Mongo：对指定模型 syncIndexes）。
// 测试在 resetTables/dropDatabase 后调用，保证唯一约束在断言前已建立。
export async function ensureUniqueIndexes(modelNames = []) {
  if (isPg) {
    const { syncPgIndexes } = await import('../src/db/postgres/syncIndexes.mjs');
    await syncPgIndexes();
    return;
  }
  for (const name of modelNames) {
    const m = mongooseRef.models[name];
    if (m && typeof m.syncIndexes === 'function') {
      try { await m.syncIndexes(); } catch {}
    }
  }
}
