// future7d「每天 1 次」收敛守护（2026-11-06 用户拍板）
//
// 设计频率：全门店（华住/锦江/携程）未来 7 天价格每天采集 1 次，时刻 14:30。
// 根因修复：spawnFuture7dJob 每次主采成功都派生（新记录天然无 futurePrices，守卫恒真），
//   实测锦江最高 47 次/店/天、华住 26 次/店/天，全是无效重复（华住远期价=当日基准价）。
// 修复：spawnFuture7dJob 加「当日已采」守卫——同 hotelId 当天已有
//   queued/running/success 的 future7d job → 跳过派生（定时槽 14:30 兜底保留）。
import { describe, it, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';

import mongoose from 'mongoose';
import ScrapeJob from '../src/models/ScrapeJob.mjs';
import { connectTestDb, disconnectTestDb, resetTables } from '../test-support/db.mjs';

const UID = new mongoose.Types.ObjectId().toString();
const oid = () => new mongoose.Types.ObjectId().toString();

describe('future7d 每日 1 次收敛', () => {
  beforeEach(async () => {
    await connectTestDb();
    await resetTables(['scrape_jobs', 'scrape_records']);
  });
  after(async () => {
    await resetTables(['scrape_jobs', 'scrape_records']);
    await disconnectTestDb();
  });

  const mkJob = (over = {}) => ({
    _id: oid(),
    userId: UID,
    hotelId: 'huazhu:9026115',
    hotelName: '全季测试店',
    jobType: 'main',
    status: 'success',
    checkIn: '2026-11-07',
    checkOut: '2026-11-08',
    priority: 0,
    ...over,
  });
  const mkHotel = (over = {}) => ({
    userId: UID,
    hotelId: 'huazhu:9026115',
    providerId: 'huazhu',
    providerHotelId: '9026115',
    name: '全季测试店',
    ...over,
  });
  const mkRecord = (over = {}) => ({
    _id: oid(),
    userId: UID,
    hotelId: 'huazhu:9026115',
    date: '2026-11-07',
    ...over,
  });

  it('当天无 future7d job → 正常派生（首次采集不受影响）', async () => {
    const { spawnFuture7dJob } = await import('../src/services/scrapeService.mjs');
    const job = mkJob();
    const r = await spawnFuture7dJob(job, { _id: UID }, mkHotel(), [mkRecord()]);
    assert.notEqual(r, undefined, '首次派生应正常执行');
    const n = await ScrapeJob.countDocuments({ jobType: 'future7d' });
    assert.equal(n, 1);
  });

  it('当天已有 success 的 future7d job → 第二次派生被跳过（核心守护）', async () => {
    const { spawnFuture7dJob } = await import('../src/services/scrapeService.mjs');
    // 第一次：主采 A 成功 → 派生
    await spawnFuture7dJob(mkJob({ _id: oid() }), { _id: UID }, mkHotel(), [mkRecord()]);
    // 第二次：主采 B（新 parent）成功 → 应被当日守卫跳过
    await spawnFuture7dJob(mkJob({ _id: oid() }), { _id: UID }, mkHotel(), [mkRecord()]);
    const n = await ScrapeJob.countDocuments({ jobType: 'future7d' });
    assert.equal(n, 1, `当日应只有 1 个 future7d job，实际 ${n}`);
  });

  it('昨日有 future7d job、今日无 → 今日仍可派生（跨日放行）', async () => {
    const { spawnFuture7dJob } = await import('../src/services/scrapeService.mjs');
    const yesterday = new Date(Date.now() - 24 * 3600000);
    // 昨天的 success job
    await ScrapeJob.create({
      userId: UID, hotelId: 'huazhu:9026115', source: 'future7d', jobType: 'future7d', status: 'success',
      createdAt: yesterday, startedAt: yesterday, finishedAt: yesterday,
    });
    await spawnFuture7dJob(mkJob(), { _id: UID }, mkHotel(), [mkRecord()]);
    const n = await ScrapeJob.countDocuments({
      jobType: 'future7d',
      createdAt: { $gte: new Date(new Date().setHours(0, 0, 0, 0)) },
    });
    assert.equal(n, 1, '昨日的不挡今日的');
  });

  it('running 状态的当日 job 也挡住新派生（防并发重复）', async () => {
    const { spawnFuture7dJob } = await import('../src/services/scrapeService.mjs');
    await ScrapeJob.create({
      userId: UID, hotelId: 'huazhu:9026115', source: 'future7d', jobType: 'future7d', status: 'running',
      createdAt: new Date(),
    });
    await spawnFuture7dJob(mkJob(), { _id: UID }, mkHotel(), [mkRecord()]);
    const n = await ScrapeJob.countDocuments({ jobType: 'future7d' });
    assert.equal(n, 1, 'running 中不应再派生');
  });

  it('当日 job 失败（failed）→ 允许重新派生（失败兜底）', async () => {
    const { spawnFuture7dJob } = await import('../src/services/scrapeService.mjs');
    await ScrapeJob.create({
      userId: UID, hotelId: 'huazhu:9026115', source: 'future7d', jobType: 'future7d', status: 'failed',
      createdAt: new Date(),
    });
    await spawnFuture7dJob(mkJob(), { _id: UID }, mkHotel(), [mkRecord()]);
    const n = await ScrapeJob.countDocuments({ jobType: 'future7d' });
    assert.equal(n, 2, '失败的今天应允许重派（兜底语义）');
  });

  it('不同门店互不影响（A 店已采不挡 B 店）', async () => {
    const { spawnFuture7dJob } = await import('../src/services/scrapeService.mjs');
    await spawnFuture7dJob(mkJob(), { _id: UID }, mkHotel(), [mkRecord()]);
    // B 店首采
    await spawnFuture7dJob(
      mkJob({ hotelId: 'huazhu:4670001' }),
      { _id: UID },
      mkHotel({ hotelId: 'huazhu:4670001', providerHotelId: '4670001', name: '汉庭测试店' }),
      [mkRecord({ hotelId: 'huazhu:4670001' })],
    );
    const n = await ScrapeJob.countDocuments({ jobType: 'future7d' });
    assert.equal(n, 2, '按门店隔离，A 已采不挡 B');
  });
});
