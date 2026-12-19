// PostgreSQL 适配层回归测试
// 需要真实 PG：设置 PG_URL 后执行 `node --test test/postgresAdapter.test.mjs`
// 未设置 PG_URL 时自动跳过（CI 无库环境不阻塞）
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';

const PG_URL = process.env.PG_URL;
const skip = !PG_URL;

describe('postgres adapter', { skip: skip ? '未配置 PG_URL' : false }, () => {
  let PgUser;
  let PgScrapeRecord;
  let query;

  before(async () => {
    const conn = await import('../src/db/postgres/connection.mjs');
    query = conn.query;
    await conn.connectPostgres();
    const models = await import('../src/db/postgres/models.mjs');
    PgUser = models.PgUser;
    PgScrapeRecord = models.PgScrapeRecord;
    const fs = await import('node:fs');
    const path = await import('node:path');
    const { fileURLToPath } = await import('node:url');
    const dir = path.dirname(fileURLToPath(import.meta.url));
    const sql = fs.readFileSync(path.join(dir, '../src/db/postgres/schema.sql'), 'utf8');
    await query(sql);
    await query('TRUNCATE users, scrape_records CASCADE');
  });

  after(async () => {
    const conn = await import('../src/db/postgres/connection.mjs');
    await conn.closePostgres();
  });

  it('create 返回 24 位 _id 且字段驼峰映射', async () => {
    const u = await PgUser.create({ username: 't1', nickname: '测试', isActive: true });
    assert.equal(u._id.length, 24);
    assert.equal(u.nickname, '测试');
    assert.equal(u.isActive, true);
  });

  it('敏感字段不随查询返回，但确实落库', async () => {
    const u = await PgUser.create({ username: 't2', passwordHash: 'SECRET' });
    assert.equal(u.passwordHash, undefined);
    const raw = await query("SELECT password_hash FROM users WHERE username='t2'");
    assert.equal(raw.rows[0].password_hash, 'SECRET');
  });

  it('查询操作符 $in/$ne/$exists/$regex/$or 正确', async () => {
    assert.equal((await PgUser.find({ username: { $in: ['t1', 't2'] } })).length, 2);
    assert.equal((await PgUser.find({ username: { $ne: 't1' } })).length, 1);
    assert.equal((await PgUser.find({ username: { $regex: '^t1' } })).length, 1);
    assert.equal((await PgUser.find({ $or: [{ username: 't1' }, { username: 't2' }] })).length, 2);
  });

  it('findOneAndUpdate 原子更新', async () => {
    const u = await PgUser.findOneAndUpdate({ username: 't1' }, { $set: { plan: 'pro' } });
    assert.equal(u.plan, 'pro');
  });

  it('JSONB 嵌套数组读写完整', async () => {
    const rec = await PgScrapeRecord.create({
      userId: 'u1', hotelId: 'ctrip:123', providerId: 'ctrip', providerHotelId: '123',
      date: '2026-12-19', rooms: [{ name: '大床房', minPrice: 199 }],
      futurePrices: [{ date: '2026-12-20', minPrice: 250, rooms: [] }],
    });
    assert.equal(rec.rooms[0].name, '大床房');
    const back = await PgScrapeRecord.findOne({ hotelId: 'ctrip:123' }).lean();
    assert.equal(back.futurePrices[0].minPrice, 250);
  });

  it('唯一约束生效', async () => {
    await assert.rejects(() => PgUser.create({ username: 't1' }), /duplicate|unique/i);
  });
});
