// GeoHotelCache「查询即积累」坐标库守护
//
// 背景（2026-11-04 拍板终局方案的务实落地）：
//   华住 B2B 全量拉取需要企业凭证（暂无），改用查询即积累：
//   每次附近查询召回的华住/锦江行自带官方高德坐标，顺手 upsert 到本地集合；
//   后续查询把本地库命中行与 API 行合并，库越用越全，商圈吸附/截断的影响持续衰减。
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';

import GeoHotelCache from '../src/models/GeoHotelCache.mjs';
import { connectTestDb, disconnectTestDb, resetTables, ensureUniqueIndexes } from '../test-support/db.mjs';

describe('GeoHotelCache 查询即积累', () => {
  before(async () => {
    await connectTestDb();
    await resetTables(['geo_hotel_caches']);
    await ensureUniqueIndexes(['GeoHotelCache']);
  });
  after(async () => {
    await resetTables(['geo_hotel_caches']);
    await disconnectTestDb();
  });

  it('upsert 后按 providerHotelId 去重保留最新坐标', async () => {
    const { upsertGeoHotelRows } = await import('../src/services/geoCacheStore.mjs');
    await upsertGeoHotelRows([
      { providerId: 'huazhu', providerHotelId: '9000001', name: '汉庭A店', brand: '汉庭', city: '郑州', lat: 34.8, lng: 113.5 },
    ]);
    await upsertGeoHotelRows([
      { providerId: 'huazhu', providerHotelId: '9000001', name: '汉庭A店', brand: '汉庭', city: '郑州', lat: 34.80001, lng: 113.50001 },
      { providerId: 'huazhu', providerHotelId: '9000002', name: '全季B店', brand: '全季', city: '郑州', lat: 34.81, lng: 113.52 },
    ]);
    assert.equal(await GeoHotelCache.countDocuments({ providerId: 'huazhu' }), 2);
    const row = await GeoHotelCache.findOne({ providerHotelId: '9000001' }).lean();
    assert.equal(row.lat, 34.80001, '重复 upsert 保留最新坐标');
  });

  it('findGeoRowsNear 按 10km 球面半径过滤并按距离排序', async () => {
    const { upsertGeoHotelRows, findGeoRowsNear } = await import('../src/services/geoCacheStore.mjs');
    await GeoHotelCache.deleteMany({}); // 清掉前一用例残留（同库共享）
    await upsertGeoHotelRows([
      { providerId: 'huazhu', providerHotelId: 'n1', name: '近店', city: '郑州', lat: 34.8047, lng: 113.5330 },
      { providerId: 'huazhu', providerHotelId: 'f1', name: '远店', city: '郑州', lat: 34.95, lng: 113.80 },
      { providerId: 'jinjiang', providerHotelId: 'j1', name: '锦江近店', city: '郑州', lat: 34.81, lng: 113.54 },
    ]);
    const rows = await findGeoRowsNear(34.8047, 113.5330, 10, { providerIds: ['huazhu', 'jinjiang'] });
    assert.equal(rows.length, 2, '10km 内 2 家（远店被剔除）');
    assert.equal(rows[0].name, '近店');
    assert.ok(Number.isFinite(rows[0].distance), '行带计算距离');
  });

  it('非法入参安全退化', async () => {
    const { upsertGeoHotelRows, findGeoRowsNear } = await import('../src/services/geoCacheStore.mjs');
    await upsertGeoHotelRows(null);
    await upsertGeoHotelRows([{ providerId: 'huazhu', providerHotelId: '', name: '无ID', lat: 1, lng: 1 }]);
    assert.equal(await GeoHotelCache.countDocuments({ name: '无ID' }), 0, '缺 providerHotelId 的行不入库');
    assert.deepEqual(await findGeoRowsNear(null, null, 10, {}), []);
  });
});

// ---- 纯逻辑部分（无需 Mongo）：缓存行与 API 行的合并规则 ----

describe('mergeGeoCacheRows 合并规则（纯逻辑）', () => {
  it('缓存行补充 API 缺席的店，按 hotelId 去重且 API 优先', async () => {
    const { mergeGeoCacheRows } = await import('../src/aibot/nearbyHotels.mjs');
    const apiRows = [
      { providerId: 'huazhu', hotelId: 'huazhu:a1', providerHotelId: 'a1', name: 'API店', lat: 34.8, lng: 113.5, distance: 1000 },
    ];
    const cacheRows = [
      { providerId: 'huazhu', hotelId: 'huazhu:a1', providerHotelId: 'a1', name: 'API店', lat: 34.8, lng: 113.5 }, // 与 API 重复 → 不重复进
      { providerId: 'huazhu', hotelId: 'huazhu:c1', providerHotelId: 'c1', name: '缓存补店', lat: 34.79, lng: 113.51 },
    ];
    const merged = mergeGeoCacheRows(apiRows, cacheRows, { lat: 34.8047, lng: 113.5330 }, { radiusKm: 10 });
    assert.equal(merged.length, 2);
    const c1 = merged.find((r) => r.hotelId === 'huazhu:c1');
    assert.ok(c1, '缓存补店进列表');
    assert.equal(c1.source, 'geo-cache', '带 geo-cache 来源标记');
    assert.ok(Number.isFinite(c1.distance), '缓存行距离已按原点重算');
    assert.ok(c1.distance <= 10000);
  });

  it('缓存行超半径被剔除', async () => {
    const { mergeGeoCacheRows } = await import('../src/aibot/nearbyHotels.mjs');
    const merged = mergeGeoCacheRows([], [
      { providerId: 'huazhu', hotelId: 'huazhu:far', providerHotelId: 'far', name: '超远缓存', lat: 35.5, lng: 114.5 },
    ], { lat: 34.8047, lng: 113.5330 }, { radiusKm: 10 });
    assert.equal(merged.length, 0);
  });
});
