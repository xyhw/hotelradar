// 数据库驱动选择：DB_DRIVER=mongo（默认）| postgres
// 未设置 PG_URL 时强制回落 mongo，避免配置缺失导致启动失败
import mongoose from 'mongoose';

export const DB_DRIVER =
  String(process.env.DB_DRIVER || 'mongo').toLowerCase() === 'postgres' && process.env.PG_URL
    ? 'postgres'
    : 'mongo';

export const usePostgres = DB_DRIVER === 'postgres';

/** 按需取模型：业务代码统一通过它拿，便于切换 */
export async function getModel(name) {
  if (usePostgres) {
    const { pgModels } = await import('./postgres/models.mjs');
    const model = pgModels[name];
    if (!model) throw new Error(`PostgreSQL 模型未实现: ${name}`);
    return model;
  }
  const mod = await import(`../models/${name}.mjs`);
  return mod.default;
}

/**
 * 按驱动解析模型（异步）。
 * 用于替代 daemon/wsManager 里 `mongoose.models.X || import(...)` 的写法：
 * 那种写法在 Mongoose 已注册时会短路返回 Mongoose 模型，
 * 从而在 DB_DRIVER=postgres 下错误地连回 MongoDB。
 * 注意：这里始终走模型文件的默认导出，多一层缓存避免重复 import。
 */
const modelCache = new Map();
export async function resolveModel(name) {
  if (modelCache.has(name)) return modelCache.get(name);
  const mod = await import(`../models/${name}.mjs`);
  const model = mod.default;
  modelCache.set(name, model);
  return model;
}

export async function connectDatabase() {
  if (usePostgres) {
    const { connectPostgres } = await import('./postgres/connection.mjs');
    await connectPostgres();
    return;
  }
  const { connectDB } = await import('../config/db.mjs');
  await connectDB();
}

export async function ensureSchema() {
  if (!usePostgres) return;
  const { query } = await import('./postgres/connection.mjs');
  const fs = await import('node:fs');
  const path = await import('node:path');
  const { fileURLToPath } = await import('node:url');
  const dir = path.dirname(fileURLToPath(import.meta.url));
  const sql = fs.readFileSync(path.join(dir, 'postgres', 'schema.sql'), 'utf8');
  await query(sql);
  // CREATE TABLE IF NOT EXISTS 不会给已存在的表补列，需显式幂等迁移
  const { migrateAddColumns, migrateAddIndexes } = await import('./postgres/migrate.mjs');
  await migrateAddColumns();
  await migrateAddIndexes();
  console.log('✓ PostgreSQL schema 已就绪');
}
