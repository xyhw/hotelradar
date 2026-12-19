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

  it('链式 sort/limit 生效', async () => {
    const sorted = await PgUser.find({}).sort({ username: -1 }).lean();
    assert.ok(sorted[0].username >= sorted[sorted.length - 1].username);
    const limited = await PgUser.find({}).sort({ username: 1 }).limit(1).lean();
    assert.equal(limited.length, 1);
  });

  it('select 包含/排除模式', async () => {
    await PgUser.create({ username: 'sel1', nickname: 'N', passwordHash: 'H' });
    const inc = await PgUser.findOne({ username: 'sel1' }).select('username').lean();
    assert.equal(inc.username, 'sel1');
    assert.equal(inc.nickname, undefined);
    const exc = await PgUser.findOne({ username: 'sel1' }).select('-nickname').lean();
    assert.equal(exc.username, 'sel1');
    assert.equal(exc.nickname, undefined);
  });

  it('findOne().sort() 能取到最新一条', async () => {
    const PgScrapeJob = (await import('../src/db/postgres/models.mjs')).PgScrapeJob;
    await PgScrapeJob.create({ userId: 'u', hotelId: 'h9', providerId: 'ctrip', status: 'queued', createdAt: new Date('2026-01-01') });
    await PgScrapeJob.create({ userId: 'u', hotelId: 'h9', providerId: 'ctrip', status: 'success', createdAt: new Date('2026-06-01') });
    const latest = await PgScrapeJob.findOne({ hotelId: 'h9' }).sort({ createdAt: -1 }).lean();
    assert.equal(latest.status, 'success');
  });

  it('JSONB 嵌套路径查询（等值/$exists/数值比较）', async () => {
    await PgScrapeRecord.create({
      userId: 'u', hotelId: 'nested1', providerId: 'ctrip', providerHotelId: '1',
      date: '2026-12-19',
      pointAdvice: { summary: '建议涨价', confidence: 0.85 },
    });
    assert.equal((await PgScrapeRecord.find({ 'pointAdvice.summary': '建议涨价' })).length, 1);
    assert.equal((await PgScrapeRecord.find({ 'pointAdvice.confidence': { $exists: true } })).length, 1);
    assert.equal((await PgScrapeRecord.find({ 'pointAdvice.confidence': { $gte: 0.8 } })).length, 1);
    assert.equal((await PgScrapeRecord.find({ 'pointAdvice.confidence': { $lt: 0.5 } })).length, 0);
  });

  it('findByIdAndUpdate / findOneAndDelete', async () => {
    const PgScrapeJob = (await import('../src/db/postgres/models.mjs')).PgScrapeJob;
    const j = await PgScrapeJob.create({ userId: 'u', hotelId: 'hj', providerId: 'ctrip', status: 'queued' });
    const upd = await PgScrapeJob.findByIdAndUpdate(j._id, { status: 'running' });
    assert.equal(upd.status, 'running');
    const del = await PgScrapeJob.findOneAndDelete({ _id: j._id });
    assert.equal(del._id, j._id);
    assert.equal(await PgScrapeJob.countDocuments({ _id: j._id }), 0);
  });
});
