// test/syncIndexes.test.mjs
// 验证启动时索引同步逻辑：能补齐 schema 声明但库内缺失的索引（写测试用独立测试库，不影响业务库）。
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import { isPg, connectTestDb, disconnectTestDb, resetTables } from '../test-support/db.mjs';

let ScrapeJob;

before(async () => {
  await connectTestDb();
  await resetTables(['scrape_jobs']);
  ScrapeJob = (await import('../src/models/ScrapeJob.mjs')).default;
});

after(async () => {
  await resetTables(['scrape_jobs']);
  await disconnectTestDb();
});

test('索引同步补齐 schema 中缺失的 future7d 唯一索引', async () => {
  if (isPg) {
    const { syncPgIndexes } = await import('../src/db/postgres/syncIndexes.mjs');
    await syncPgIndexes();
    const { query } = await import('../src/db/postgres/connection.mjs');
    const res = await query(
      `SELECT indexdef FROM pg_indexes WHERE schemaname = 'public' AND tablename = 'scrape_jobs'`,
    );
    const dedup = res.rows.map((r) => r.indexdef).find(
      (d) => /UNIQUE INDEX/i.test(d) && /parent_job_id/.test(d) && /job_type/.test(d) && /future7d/.test(d),
    );
    assert.ok(dedup, '应创建 future7d 去重唯一索引');
    assert.match(dedup, /status.*queued.*running.*success/i, '索引应只约束活跃 future7d');
    return;
  }
  const { syncMongoIndexes } = await import('../src/config/syncIndexes.mjs');
  await syncMongoIndexes();
  const afterIndexes = await ScrapeJob.collection.indexes();
  const names = afterIndexes.map(i => i.name);
  assert.ok(names.includes('parentJobId_1_jobType_1'), '应创建 future7d 去重唯一索引');

  const dedupIndex = afterIndexes.find(i => i.name === 'parentJobId_1_jobType_1');
  assert.equal(dedupIndex.unique, true, '索引应为唯一索引');
  assert.deepEqual(dedupIndex.partialFilterExpression, {
    jobType: 'future7d',
    status: { $in: ['queued', 'running', 'success'] },
  }, '索引应有 partial filter，只约束活跃 future7d');
});

async function makeJob(overrides = {}) {
  return ScrapeJob.create({
    userId: new mongoose.Types.ObjectId().toString(),
    source: 'scheduler',
    hotelId: 'h-x',
    providerId: 'huazhu',
    ...overrides,
  });
}

test('数据库中重复 future7d job 会被唯一索引拒绝（E11000）', async () => {
  const parent = await makeJob({ jobType: 'main', status: 'success', hotelId: 'h1', providerId: 'huazhu' });
  await makeJob({
    jobType: 'future7d', status: 'queued', providerId: 'huazhu',
    parentJobId: parent._id,
  });
  await assert.rejects(
    makeJob({
      jobType: 'future7d', status: 'queued', providerId: 'huazhu',
      parentJobId: parent._id,
    }),
    (err) => err?.code === 11000 || err?.code === '23505',
    '同一父任务下重复的活跃 future7d job 应触发唯一索引冲突'
  );
});

test('非活跃 future7d job（failed）不冲突', async () => {
  const parent = await makeJob({ jobType: 'main', status: 'success', hotelId: 'h2', providerId: 'jinjiang' });
  await makeJob({
    jobType: 'future7d', status: 'failed', providerId: 'jinjiang', parentJobId: parent._id,
  });
  const ok = await makeJob({
    jobType: 'future7d', status: 'queued', providerId: 'jinjiang', parentJobId: parent._id,
  });
  assert.equal(ok.status, 'queued', 'failed 状态的 future7d 不应阻挡新 job');
});
