// PostgreSQL 连接池与基础工具
import pg from 'pg';

const { Pool } = pg;

let pool = null;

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
