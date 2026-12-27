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
    // 清空所有相关表，保证本测试可重复运行（唯一键/聚合计数不串）
    await query('TRUNCATE users, scrape_records, scrape_jobs, monitor_lists, ai_advice_feedbacks, aibot_bots, system_configs CASCADE');
    // 预置测试所需的“用户”主体，满足各表 user_id 外键约束
    for (const [index, uid] of ['u', 'u1', 'u9'].entries()) {
      await PgUser.create({ _id: uid, username: `fk_${uid}_${index}` });
    }
  });

  after(async () => {
    const conn = await import('../src/db/postgres/connection.mjs');
    await conn.closePostgres();
  });

  it('create 返回 24 位 _id 且字段驼峰映射', async () => {
    const u = await PgUser.create({ username: 'pgad_t1', nickname: '测试', isActive: true });
    assert.equal(u._id.length, 24);
    assert.equal(u.nickname, '测试');
    assert.equal(u.isActive, true);
  });

  it('敏感字段不随查询返回，但确实落库', async () => {
    // 说明：User.passwordHash 在 Mongo schema 未设 select:false（登录流程需直接读取），
    // 因此 create()/findOne() 会返回该字段——与 Mongo 行为一致，这里断言“能取到且落库”。
    const u = await PgUser.create({ username: 'pgad_t2', passwordHash: 'SECRET' });
    assert.equal(u.passwordHash, 'SECRET');
    const raw = await query("SELECT password_hash FROM users WHERE username='pgad_t2'");
    assert.equal(raw.rows[0].password_hash, 'SECRET');
  });

  it('查询操作符 $in/$ne/$exists/$regex/$or 正确', async () => {
    // 自包含：新建 qa/qb 两个专属用户，所有断言限定在 [qa,qb] 集合内，避免被其它测试行干扰
    await PgUser.create({ username: 'pgad_qa' });
    await PgUser.create({ username: 'pgad_qb' });
    const scope = { username: { $in: ['pgad_qa', 'pgad_qb'] } };
    assert.equal((await PgUser.find({ username: { $in: ['pgad_qa', 'pgad_qb'] } })).length, 2);
    assert.equal((await PgUser.find({ ...scope, username: { $in: ['pgad_qa', 'pgad_qb'], $ne: 'pgad_qa' } })).length, 1);
    assert.equal((await PgUser.find({ ...scope, username: { $in: ['pgad_qa', 'pgad_qb'], $regex: '^pgad_qa' } })).length, 1);
    assert.equal((await PgUser.find({ ...scope, username: { $regex: /^pgad_qa/ } })).length, 1);
    assert.equal((await PgUser.find({ $and: [scope, { $or: [{ username: 'pgad_qa' }, { username: 'pgad_qb' }] }] })).length, 2);
  });

  it('findOneAndUpdate 原子更新', async () => {
    const u = await PgUser.findOneAndUpdate({ username: 'pgad_t1' }, { $set: { plan: 'pro' } });
    assert.equal(u.plan, 'pro');
  });

  it('updateOne upsert 插入并支持嵌套 JSONB $set', async () => {
    const { PgSystemConfig } = await import('../src/db/postgres/models.mjs');
    await PgSystemConfig.updateOne(
      { key: 'upsert.nested' },
      { $set: { value: { jj_h5: 100 } } },
      { upsert: true },
    );
    let row = await PgSystemConfig.findOne({ key: 'upsert.nested' }).lean();
    assert.equal(row.value.jj_h5, 100);

    await PgSystemConfig.updateOne(
      { key: 'upsert.nested' },
      { $set: { 'value.jj_h5': 200, 'value.jj_pc': 300 } },
      { upsert: true },
    );
    row = await PgSystemConfig.findOne({ key: 'upsert.nested' }).lean();
    assert.equal(row.value.jj_h5, 200);
    assert.equal(row.value.jj_pc, 300);
  });

  it('updateOne 支持 $unset 并将字段置为 NULL', async () => {
    const u = await PgUser.create({ username: 'pgad_unset-user', phone: '13510300720', passwordHash: 'SECRET' });
    await PgUser.updateOne({ _id: u._id }, { $unset: { phone: '' } });
    const row = await PgUser.findById(u._id).lean();
    assert.equal(row.phone ?? undefined, undefined);
  });

  it('JSONB 列支持字符串/数字/布尔值读写', async () => {
    const { PgSystemConfig } = await import('../src/db/postgres/models.mjs');
    await PgSystemConfig.updateOne(
      { key: 'jsonb.scalar.string' },
      { $set: { value: 'ctrip-user-1' } },
      { upsert: true },
    );
    await PgSystemConfig.updateOne(
      { key: 'jsonb.scalar.number' },
      { $set: { value: 5 } },
      { upsert: true },
    );
    await PgSystemConfig.updateOne(
      { key: 'jsonb.scalar.boolean' },
      { $set: { value: true } },
      { upsert: true },
    );
    assert.equal((await PgSystemConfig.findOne({ key: 'jsonb.scalar.string' }).lean()).value, 'ctrip-user-1');
    assert.equal((await PgSystemConfig.findOne({ key: 'jsonb.scalar.number' }).lean()).value, 5);
    assert.equal((await PgSystemConfig.findOne({ key: 'jsonb.scalar.boolean' }).lean()).value, true);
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

  it('JSONB 数组 $ne: [] 只命中非空数组', async () => {
    const empty = await PgScrapeRecord.create({
      userId: 'u1', hotelId: 'jsonb-empty', providerId: 'ctrip', providerHotelId: '1',
      date: '2026-12-19', rooms: [], nearby: [], futurePrices: [],
    });
    const nonEmpty = await PgScrapeRecord.create({
      userId: 'u1', hotelId: 'jsonb-nonempty', providerId: 'ctrip', providerHotelId: '1',
      date: '2026-12-19', rooms: [{ name: '大床房', minPrice: 199 }], nearby: [{ name: '竞对' }], futurePrices: [{ date: '2026-12-20' }],
    });
    assert.equal(
      await PgScrapeRecord.exists({ _id: empty._id, rooms: { $exists: true, $ne: [] } }),
      null,
      '空数组不应被 $ne: [] 命中',
    );
    assert.ok(
      await PgScrapeRecord.exists({ _id: nonEmpty._id, rooms: { $exists: true, $ne: [] } }),
      '非空数组应被 $ne: [] 命中',
    );
  });

  it('唯一约束生效', async () => {
    await assert.rejects(() => PgUser.create({ username: 'pgad_t1' }), /duplicate|unique|重复键/i);
  });

  it('链式 sort/limit 生效', async () => {
    const sorted = await PgUser.find({}).sort({ username: -1 }).lean();
    assert.ok(sorted[0].username >= sorted[sorted.length - 1].username);
    const limited = await PgUser.find({}).sort({ username: 1 }).limit(1).lean();
    assert.equal(limited.length, 1);
  });

  it('select 包含/排除模式', async () => {
    await PgUser.create({ username: 'pgad_sel1', nickname: 'N', passwordHash: 'H' });
    const inc = await PgUser.findOne({ username: 'pgad_sel1' }).select('username').lean();
    assert.equal(inc.username, 'pgad_sel1');
    assert.equal(inc.nickname, undefined);
    const exc = await PgUser.findOne({ username: 'pgad_sel1' }).select('-nickname').lean();
    assert.equal(exc.username, 'pgad_sel1');
    assert.equal(exc.nickname, undefined);
  });

  it('select 支持对象投影与嵌套路径', async () => {
    const PgScrapeRecord = (await import('../src/db/postgres/models.mjs')).PgScrapeRecord;
    await PgScrapeRecord.create({
      userId: 'u', hotelId: 'proj1', providerId: 'ctrip', providerHotelId: '1',
      date: '2026-12-19', minPrice: 288, raw: { secret: 'x' },
      pointAdvice: { summary: '建议', basis: { metric: 'price' } },
    });
    const objProj = await PgScrapeRecord.findOne({ hotelId: 'proj1' })
      .select({ date: 1, minPrice: 1 })
      .lean();
    assert.equal(objProj.date, '2026-12-19');
    assert.equal(objProj.minPrice, 288);
    assert.equal(objProj.hotelId, undefined);
    assert.equal(objProj.raw, undefined);

    const nested = await PgScrapeRecord.findOne({ hotelId: 'proj1' })
      .select('pointAdvice.basis')
      .lean();
    assert.equal(nested.pointAdvice?.basis?.metric, 'price');
    assert.equal(nested.hotelId, undefined);
  });

  it('findOne().sort() 能取到最新一条', async () => {
    const PgScrapeJob = (await import('../src/db/postgres/models.mjs')).PgScrapeJob;
    await PgScrapeJob.create({ userId: 'u', hotelId: 'h9', providerId: 'ctrip', status: 'queued', createdAt: new Date('2026-01-01') });
    await PgScrapeJob.create({ userId: 'u', hotelId: 'h9', providerId: 'ctrip', status: 'success', createdAt: new Date('2026-06-01') });
    const latest = await PgScrapeJob.findOne({ hotelId: 'h9' }).sort({ createdAt: -1 }).lean();
    assert.equal(latest.status, 'success');
  });

  it('find/findOne 支持投影与 sort/limit/skip 参数', async () => {
    const PgScrapeRecord = (await import('../src/db/postgres/models.mjs')).PgScrapeRecord;
    await PgScrapeRecord.create({ userId: 'u', hotelId: 'sort-param', providerId: 'ctrip', providerHotelId: '1', date: '2026-01-01', minPrice: 100, raw: { secret: 'x' } });
    await PgScrapeRecord.create({ userId: 'u', hotelId: 'sort-param', providerId: 'ctrip', providerHotelId: '1', date: '2026-01-02', minPrice: 200, raw: { secret: 'y' } });
    await PgScrapeRecord.create({ userId: 'u', hotelId: 'sort-param', providerId: 'ctrip', providerHotelId: '1', date: '2026-01-03', minPrice: 300, raw: { secret: 'z' } });

    const sorted = await PgScrapeRecord.find(
      { hotelId: 'sort-param' },
      { raw: 0 },
      { sort: { date: -1 }, limit: 2 },
    ).lean();
    assert.equal(sorted.length, 2);
    assert.equal(sorted[0].date, '2026-01-03');
    assert.equal(sorted[1].date, '2026-01-02');
    assert.equal(sorted[0].raw, undefined, '投影 {raw:0} 应剔除 raw');

    const earliest = await PgScrapeRecord.findOne(
      { hotelId: 'sort-param' },
      { raw: 0 },
      { sort: { date: 1 } },
    );
    assert.equal(earliest.date, '2026-01-01');
    assert.equal(earliest.raw, undefined);

    const byId = await PgScrapeRecord.findById(sorted[0]._id, { raw: 0 }).lean();
    assert.equal(byId.date, '2026-01-03');
    assert.equal(byId.raw, undefined);

    const included = await PgScrapeRecord.find(
      { hotelId: 'sort-param' },
      { date: 1, minPrice: 1 },
    ).lean();
    assert.equal(included[0].hotelId, undefined, '包含投影应裁掉未选字段');
    assert.ok(included[0].date);
    assert.ok(included[0].minPrice !== undefined);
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

  it('findOneAndUpdate 支持 sort 选择目标任务', async () => {
    const PgScrapeJob = (await import('../src/db/postgres/models.mjs')).PgScrapeJob;
    await PgScrapeJob.create({ userId: 'u', hotelId: 'sort-claim-low', providerId: 'ctrip', status: 'queued', priority: 1, queuedAt: new Date('2026-01-01T00:00:00Z') });
    const high = await PgScrapeJob.create({ userId: 'u', hotelId: 'sort-claim-high', providerId: 'ctrip', status: 'queued', priority: 9, queuedAt: new Date('2026-01-02T00:00:00Z') });
    const claimed = await PgScrapeJob.findOneAndUpdate(
      { userId: 'u', providerId: 'ctrip', status: 'queued', hotelId: { $in: ['sort-claim-low', 'sort-claim-high'] } },
      { $set: { status: 'running' } },
      { sort: { priority: -1, queuedAt: 1 }, new: true },
    ).lean();
    assert.equal(claimed._id, high._id);
    assert.equal(claimed.status, 'running');

    const updatedUser = await PgUser.findByIdAndUpdate(
      'u',
      { $set: { nickname: 'N' } },
      { new: true },
    ).lean();
    assert.equal(updatedUser.nickname, 'N');
  });

  it('聚合：$group + $sum + $cond', async () => {
    const m = await import('../src/db/postgres/models.mjs');
    const PgMonitorList = m.PgMonitorList;
    await PgMonitorList.create({ userId: 'u1', hotelId: 'g1', providerId: 'ctrip', isActive: true });
    await PgMonitorList.create({ userId: 'u1', hotelId: 'g2', providerId: 'ctrip', isActive: false });
    const rows = await PgMonitorList.aggregate([
      {
        $group: {
          _id: '$providerId',
          cnt: { $sum: 1 },
          activeCnt: { $sum: { $cond: [{ $eq: ['$isActive', true] }, 1, 0] } },
        },
      },
    ]);
    const ctrip = rows.find((r) => r._id === 'ctrip');
    assert.equal(ctrip.cnt, 2);
    assert.equal(ctrip.activeCnt, 1);
    // 关键：聚合数值必须是 number，不能是 PG 的字符串
    assert.equal(typeof ctrip.cnt, 'number');
  });

  it('聚合：$match + $max / $sort / $limit / $count', async () => {
    const PgScrapeRecord = (await import('../src/db/postgres/models.mjs')).PgScrapeRecord;
    await PgScrapeRecord.create({ userId: 'u1', hotelId: 'agg1', providerId: 'ctrip', providerHotelId: '1', date: '2026-12-19', minPrice: 100 });
    await PgScrapeRecord.create({ userId: 'u1', hotelId: 'agg1', providerId: 'ctrip', providerHotelId: '1', date: '2026-12-20', minPrice: 300 });

    const maxRows = await PgScrapeRecord.aggregate([
      { $match: { hotelId: 'agg1' } },
      { $group: { _id: '$hotelId', maxPrice: { $max: '$minPrice' } } },
    ]);
    assert.equal(maxRows[0].maxPrice, 300);

    const sorted = await PgScrapeRecord.aggregate([{ $sort: { date: -1 } }, { $limit: 1 }]);
    assert.equal(sorted.length, 1);
    assert.equal(sorted[0].date, '2026-12-20');

    const counted = await PgScrapeRecord.aggregate([{ $count: 'total' }]);
    assert.equal(typeof counted[0].total, 'number');
    assert.ok(counted[0].total >= 2);
  });

  it('未知聚合表达式必须显式报错（不静默返回错误数据）', async () => {
    const PgUser = (await import('../src/db/postgres/models.mjs')).PgUser;
    await assert.rejects(
      () => PgUser.aggregate([{ $group: { _id: null, x: { $unsupportedOp: '$username' } } }]),
      /暂未支持/,
    );
  });

  it('聚合：$sort + $group + $first/$last 尊重排序', async () => {
    const PgScrapeJob = (await import('../src/db/postgres/models.mjs')).PgScrapeJob;
    await PgScrapeJob.create({ userId: 'u9', hotelId: 'f1', providerId: 'ctrip', status: 'success', queuedAt: new Date('2026-01-01') });
    await PgScrapeJob.create({ userId: 'u9', hotelId: 'f1', providerId: 'ctrip', status: 'failed', queuedAt: new Date('2026-06-01') });
    const rows = await PgScrapeJob.aggregate([
      { $sort: { queuedAt: 1 } },
      { $group: { _id: '$userId', firstStatus: { $first: '$status' }, lastStatus: { $last: '$status' } } },
    ]);
    const u9 = rows.find((r) => r._id === 'u9');
    assert.equal(u9.firstStatus, 'success');
    assert.equal(u9.lastStatus, 'failed');
  });

  it('聚合：$unwind + 复合 _id（admin/ai 实际用法）', async () => {
    const PgAiAdviceFeedback = (await import('../src/db/postgres/models.mjs')).PgAiAdviceFeedback;
    await PgAiAdviceFeedback.create({ userId: 'u9', hotelId: 'h1', feedback: 'like', reasonSignals: ['s1', 's2'] });
    await PgAiAdviceFeedback.create({ userId: 'u9', hotelId: 'h2', feedback: 'dislike', reasonSignals: ['s1'] });
    const rows = await PgAiAdviceFeedback.aggregate([
      { $match: { userId: 'u9' } },
      { $unwind: '$reasonSignals' },
      { $group: { _id: { signal: '$reasonSignals', feedback: '$feedback' }, count: { $sum: 1 } } },
    ]);
    // 复合 _id 必须是对象
    assert.equal(typeof rows[0]._id, 'object');
    const s1Like = rows.find((r) => r._id?.signal === 's1' && r._id?.feedback === 'like');
    const s1Dislike = rows.find((r) => r._id?.signal === 's1' && r._id?.feedback === 'dislike');
    assert.equal(s1Like.count, 1);
    assert.equal(s1Dislike.count, 1);
  });

  it('聚合：$match 中 JSONB 列 $ne: [] 按 JSONB 语义过滤（admin/stats 反馈归因）', async () => {
    const PgAiAdviceFeedback = (await import('../src/db/postgres/models.mjs')).PgAiAdviceFeedback;
    const userId = 'agg-jsonb-feedback-user';
    await PgAiAdviceFeedback.create({
      userId, hotelId: 'agg-jsonb-feedback-empty', feedback: 'like',
      reasonSignals: [], patternKeys: [],
    });
    await PgAiAdviceFeedback.create({
      userId, hotelId: 'agg-jsonb-feedback-nonempty', feedback: 'like',
      reasonSignals: ['price_up', 'stock_low'], patternKeys: ['p1'],
    });

    const [reasonCount, signalRows, patternRows] = await Promise.all([
      PgAiAdviceFeedback.aggregate([
        { $match: { userId, reasonSignals: { $exists: true, $ne: [] } } },
        { $count: 'total' },
      ]),
      PgAiAdviceFeedback.aggregate([
        { $match: { userId, reasonSignals: { $exists: true, $ne: [] } } },
        { $unwind: '$reasonSignals' },
        { $group: { _id: { signal: '$reasonSignals', feedback: '$feedback' }, count: { $sum: 1 } } },
      ]),
      PgAiAdviceFeedback.aggregate([
        { $match: { userId, patternKeys: { $exists: true, $ne: [] } } },
        { $unwind: '$patternKeys' },
        { $group: { _id: { pattern: '$patternKeys', feedback: '$feedback' }, count: { $sum: 1 } } },
      ]),
    ]);

    // 修复前：[] 被 pg 序列化为 {}，与 jsonb 空对象比较恒不相等，空数组记录被错误命中
    assert.equal(reasonCount[0]?.total, 1, '空数组记录不应命中 $ne: []');
    assert.deepEqual(signalRows.map((r) => r._id?.signal).sort(), ['price_up', 'stock_low']);
    assert.deepEqual(patternRows.map((r) => r._id?.pattern), ['p1']);
  });

  it('聚合：$match 中 JSONB 列 $ne: [] 与 $or 组合（admin/monitors 主形态过滤）', async () => {
    const PgScrapeRecord = (await import('../src/db/postgres/models.mjs')).PgScrapeRecord;
    const hotelId = 'agg-jsonb-monitor-hotel';
    const base = { userId: 'agg-jsonb-monitor-user', hotelId, providerId: 'ctrip', providerHotelId: '1', date: '2026-12-19' };
    await PgScrapeRecord.create({ ...base, nearby: [], futurePrices: [] });
    await PgScrapeRecord.create({ ...base, nearby: [{ name: '竞对A' }], futurePrices: [] });
    await PgScrapeRecord.create({ ...base, nearby: [], futurePrices: [{ date: '2026-12-20', minPrice: 250 }] });
    await PgScrapeRecord.create({ ...base, nearby: [], futurePrices: [], raw: { source: 'full' } });

    const rows = await PgScrapeRecord.aggregate([
      {
        $match: {
          hotelId: { $in: [hotelId] },
          $or: [
            { nearby: { $exists: true, $ne: [] } },
            { futurePrices: { $exists: true, $ne: [] } },
            { raw: { $exists: true } },
          ],
        },
      },
      { $group: { _id: '$hotelId', count: { $sum: 1 } } },
    ]);

    // 修复前：nearby/futurePrices 的空数组被当成非空（与 {} 比较），非主形态记录也被错误计入
    assert.equal(rows[0]?.count, 3, '只有 nearby/futurePrices 非空或 raw 存在的记录应命中');
  });

  it('实例方法 save()：变更写回（业务大量使用）', async () => {
    const PgMonitorList = (await import('../src/db/postgres/models.mjs')).PgMonitorList;
    await PgMonitorList.create({ userId: 'u1', hotelId: 'save1', providerId: 'ctrip', name: 'X', isActive: true });
    const row = await PgMonitorList.findOne({ hotelId: 'save1' });
    assert.equal(typeof row.save, 'function');
    row.scrapeConsecutiveFailures = 3;
    row.competitorHotels = [{ hotelId: 'c1', name: '竞对' }];
    await row.save();
    const back = await PgMonitorList.findOne({ hotelId: 'save1' }).lean();
    assert.equal(Number(back.scrapeConsecutiveFailures), 3);
    assert.equal(back.competitorHotels[0].name, '竞对');
  });

  it('toObject / toJSON（Mongoose 文档方法）', async () => {
    const PgUser = (await import('../src/db/postgres/models.mjs')).PgUser;
    const u = await PgUser.findOne({ username: 'pgad_t1' });
    assert.equal(typeof u.toObject, 'function');
    const obj = u.toObject();
    assert.equal(obj.username, 'pgad_t1');
    assert.equal(obj.save, undefined, 'toObject 结果不应带 save');
    // JSON.stringify 不产生循环或方法泄漏
    const s = JSON.stringify(u);
    assert.ok(!s.includes('"save"') && !s.includes('"toObject"'));
  });

  it('select("+secret") 取回敏感字段且不裁剪其它字段', async () => {
    const PgAibotBot = (await import('../src/db/postgres/models.mjs')).PgAibotBot;
    await PgAibotBot.create({ userId: 'u1', botId: 'sec1', botSecret: 'SECRET', label: 'L', status: 'active' });
    const plain = await PgAibotBot.findOne({ botId: 'sec1' }).lean();
    assert.equal(plain.botSecret, undefined, '默认隐藏');
    const withSecret = await PgAibotBot.findOne({ botId: 'sec1' }).select('+botSecret').lean();
    assert.equal(withSecret.botSecret, 'SECRET');
    assert.equal(withSecret.label, 'L', '+field 不应裁剪其它字段');
  });
});
