// 统一采集快照门守护（2026-11-07 用户拍板）
//
// 用户思路：不管主采还是竞采，本质都是「拿该门店的价格快照」。
//   库里已有相近时间点的数据 → 不再重复抓，直接复用。
//   键是 hotelId（不看用户）——数据与用户无关，一份快照服务所有订阅者。
//
// 实测依据（修复前 24h）：
//   竞采抓取 1487 次 → 唯一竞对店仅 27 家（55x 重复，单店最高 294 次/天）
//   主采 348 job / 18 店 = 19.3 次/店/天，多用户店（5 用户）跨轮碰撞
import { describe, it, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';

import mongoose from 'mongoose';
import ScrapeRecord from '../src/models/ScrapeRecord.mjs';
import { connectTestDb, disconnectTestDb, resetTables } from '../test-support/db.mjs';

const oid = () => new mongoose.Types.ObjectId().toString();
const insertRecord = (over = {}) => ScrapeRecord.create({
  userId: oid(),
  hotelId: 'huazhu:9026115',
  providerId: 'huazhu',
  providerHotelId: '9026115',
  date: '2026-11-07',
  ...over,
});

describe('统一采集快照门 findFreshSnapshot', () => {
  beforeEach(async () => {
    await connectTestDb();
    await resetTables(['scrape_records']);
  });
  after(async () => {
    await resetTables(['scrape_records']);
    await disconnectTestDb();
  });

  it('窗口内有任意用户的记录 → 命中复用（跨用户共享）', async () => {
    const { findFreshSnapshot } = await import('../src/services/scrapeFreshnessGate.mjs');
    const now = Date.now();
    await insertRecord({
      minPrice: 289, rooms: [{ name: '大床房', minPrice: 289, stock: 5 }],
      scrapedAt: new Date(now - 10 * 60000), // 10 分钟前，别的用户采的
    });
    const hit = await findFreshSnapshot('huazhu:9026115', { windowMin: 10, now });
    assert.ok(hit, '应命中');
    assert.equal(hit.minPrice, 289);
  });

  it('超出窗口 → 不命中（正常抓取）', async () => {
    const { findFreshSnapshot } = await import('../src/services/scrapeFreshnessGate.mjs');
    const now = Date.now();
    await insertRecord({
      minPrice: 289, scrapedAt: new Date(now - 25 * 60000), // 25 分钟前（>10min 窗口）
    });
    const hit = await findFreshSnapshot('huazhu:9026115', { windowMin: 10, now });
    assert.equal(hit, null, '超窗口不命中');
  });

  it('不同门店互不影响', async () => {
    const { findFreshSnapshot } = await import('../src/services/scrapeFreshnessGate.mjs');
    const now = Date.now();
    await insertRecord({ minPrice: 289, scrapedAt: new Date(now - 60000) });
    const hit = await findFreshSnapshot('huazhu:4670001', { windowMin: 10, now });
    assert.equal(hit, null, 'A 店命中不挡 B 店');
  });

  it('缺 minPrice（无效快照）不命中', async () => {
    const { findFreshSnapshot } = await import('../src/services/scrapeFreshnessGate.mjs');
    const now = Date.now();
    await insertRecord({ minPrice: 0, rooms: [], scrapedAt: new Date(now - 60000) });
    const hit = await findFreshSnapshot('huazhu:9026115', { windowMin: 10, now });
    assert.equal(hit, null, '无价格的空快照不能当作可复用数据');
  });

  it('非法入参安全返回 null', async () => {
    const { findFreshSnapshot } = await import('../src/services/scrapeFreshnessGate.mjs');
    assert.equal(await findFreshSnapshot('', { windowMin: 30 }), null);
    assert.equal(await findFreshSnapshot(null, {}), null);
  });
});

describe('快照 → 采集数据形态转换 recordToScrapeData', () => {
  it('把库记录还原成 persist 可消费的 data 形态', async () => {
    const { recordToScrapeData } = await import('../src/services/scrapeFreshnessGate.mjs');
    const rec = {
      hotelName: '全季测试店', rooms: [{ name: '大床房', minPrice: 289, stock: 5 }],
      minPrice: 289, avgPrice: 289, maxPrice: 289, soldOutRate: 0,
      futurePrices: [{ date: '2026-11-08', minPrice: 289 }],
      nearby: [{ hotelId: 'x', name: '竞对', minPrice: 300 }],
      lat: 34.8, lng: 113.5, scrapedAt: new Date('2026-11-07T08:00:00Z'),
    };
    const data = recordToScrapeData(rec);
    assert.equal(data.hotelName, '全季测试店');
    assert.equal(data.rooms.length, 1);
    assert.equal(data.futurePrices.length, 1);
    assert.equal(data.nearby.length, 1);
    assert.equal(data.lat, 34.8);
    assert.equal(data.source, 'freshness-gate');
    assert.ok(data.reusedFrom, '带来源标记便于观测');
  });

  it('复用数据保留真实抓取时间，并单独记录本次服务时间', async () => {
    const { recordToScrapeData } = await import('../src/services/scrapeFreshnessGate.mjs');
    const capturedAt = new Date('2026-11-07T08:00:00Z');
    const servedAt = new Date('2026-11-07T08:08:00Z');
    const data = recordToScrapeData({
      rooms: [{ name: '大床房', minPrice: 289 }],
      minPrice: 289,
      scrapedAt: capturedAt,
      servedAt,
    });
    assert.equal(data.source, 'freshness-gate');
    // 真实抓取时间不可被复用动作改写，页面据此展示「实际采集时间」
    assert.equal(new Date(data.reusedScrapedAt).toISOString(), capturedAt.toISOString());
    // 本次服务时间用于调度器推进用户间隔，避免用户被反复入队
    assert.equal(new Date(data.reusedServedAt).toISOString(), servedAt.toISOString());
  });
});
describe('快照门 now 上界（防复用未来数据）', () => {
  beforeEach(async () => {
    await connectTestDb();
    await resetTables(['scrape_records']);
  });
  // 末尾必须断开，否则测试进程会挂着连接直到超时（导致全量套件假超时）
  after(async () => {
    await resetTables(['scrape_records']);
    await disconnectTestDb();
  });

  it('未来时间的记录不可复用（now 上界）', async () => {
    const { findFreshSnapshot } = await import('../src/services/scrapeFreshnessGate.mjs');
    const now = Date.now();
    // 一条「未来」记录（比 now 晚 1 小时）
    await insertRecord({
      minPrice: 289,
      scrapedAt: new Date(now + 60 * 60000),
    });
    const hit = await findFreshSnapshot('huazhu:9026115', { windowMin: 10, now });
    assert.equal(hit, null, '未来记录不能被复用（时间旅行会污染窗口判断）');
  });

  it('窗口内过去记录正常命中，未来记录不影响（混合场景）', async () => {
    const { findFreshSnapshot } = await import('../src/services/scrapeFreshnessGate.mjs');
    const now = Date.now();
    await ScrapeRecord.insertMany([
      { userId: oid(), hotelId: 'huazhu:9026115', providerId: 'huazhu', providerHotelId: '9026115', date: '2026-11-07', minPrice: 289, scrapedAt: new Date(now - 5 * 60000) },
      { userId: oid(), hotelId: 'huazhu:9026115', providerId: 'huazhu', providerHotelId: '9026115', date: '2026-11-07', minPrice: 999, scrapedAt: new Date(now + 30 * 60000) },
    ]);
    const hit = await findFreshSnapshot('huazhu:9026115', { windowMin: 10, now });
    assert.ok(hit, '应命中窗口内的过去记录');
    assert.equal(hit.minPrice, 289, '取窗口内最近一条，而非未来那条');
  });

  it('窗口边界：恰好 now 的记录算命中（含等号）', async () => {
    const { findFreshSnapshot } = await import('../src/services/scrapeFreshnessGate.mjs');
    const now = Date.now();
    await insertRecord({ minPrice: 289, scrapedAt: new Date(now) });
    const hit = await findFreshSnapshot('huazhu:9026115', { windowMin: 10, now });
    assert.ok(hit, 'now 时刻的记录应命中');
  });
});
