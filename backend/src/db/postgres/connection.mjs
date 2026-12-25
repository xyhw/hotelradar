// PostgreSQL 连接池与基础工具
import pg from 'pg';

const { Pool } = pg;

let pool = null;

// 缓存每张表里类型为 jsonb 的列名。首次使用时从 PG 元数据读取，
// 避免在代码里硬编码列名导致遗漏（曾因漏掉某列报 invalid input syntax for type json）。
const jsonbColumnsCache = new Map();
const tableColumnsCache = new Map();

export async function getJsonbColumns(table) {
  if (jsonbColumnsCache.has(table)) return jsonbColumnsCache.get(table);
  const res = await query(
    `SELECT column_name FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = $1 AND data_type = 'jsonb'`,
    [table],
  );
  const set = new Set(res.rows.map((r) => r.column_name));
  jsonbColumnsCache.set(table, set);
  return set;
}

/** 返回表的真实列名集合（缓存）；用于对齐 Mongoose 严格模式，忽略表里不存在的字段 */
export async function getTableColumns(table) {
  if (tableColumnsCache.has(table)) return tableColumnsCache.get(table);
  const res = await query(
    `SELECT column_name FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = $1`,
    [table],
  );
  const set = new Set(res.rows.map((r) => r.column_name));
  tableColumnsCache.set(table, set);
  return set;
}

/** 把值转成 pg 能接受的 JSONB 参数（依据真实表结构判断，不靠硬编码） */
export function castJsonb(column, value, jsonbSet) {
  if (value === undefined || value === null) return value;
  if (!jsonbSet || !jsonbSet.has(column)) return value;
  // 统一按 JSON 值序列化：普通字符串必须带引号（如 SystemConfig.value='ctrip.pushUserId'），
  // 否则 PG 会报 invalid input syntax for type json。
  return JSON.stringify(value);
}

export function getPool() {
  if (pool) return pool;
  const connectionString = process.env.PG_URL;
  if (!connectionString) throw new Error('未配置 PG_URL，无法使用 PostgreSQL 驱动');
  pool = new Pool({
    connectionString,
    max: Number(process.env.PG_POOL_MAX || 10),
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 10_000,
  });
  pool.on('error', (err) => console.error('[pg] 连接池错误:', err.message));
  return pool;
}

export async function connectPostgres() {
  const p = getPool();
  const client = await p.connect();
  try {
    await client.query('SELECT 1');
    console.log('✓ PostgreSQL 连接成功');
  } finally {
    client.release();
  }
}

export async function closePostgres() {
  if (pool) {
    await pool.end();
    pool = null;
  }
}

export async function query(text, params) {
  return getPool().query(text, params);
}

// 事务包装：tx(fn) 内所有查询共用同一连接
export async function tx(fn) {
  const client = await getPool().connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

// 生成 24 位 ObjectId 形态的十六进制字符串，保持与 Mongo _id 兼容
export function newObjectId() {
  const ts = Math.floor(Date.now() / 1000).toString(16).padStart(8, '0');
  const rand = Array.from({ length: 16 }, () => Math.floor(Math.random() * 16).toString(16)).join('');
  return ts + rand;
}
