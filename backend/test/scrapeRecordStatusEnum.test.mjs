// backend/test/scrapeRecordStatusEnum.test.mjs
// 回归守卫（2026-11-02）：
//
// 背景事故：修「库存缺失不再误判售罄」时，让 calcStatus 返回 '未知'，
// 但 ScrapeRecord 的 status 是枚举，不含 '未知' → Mongoose 校验失败
// → 整条采集记录保存失败 → 主采任务被判 failed，失败率从 0% 飙到 90~100%。
//
// 根因是测试盲区：只验证了 buildRoomsStats 的返回值，没验证结果能否落库。
// 本测试把「采集产物必须能通过模型校验」钉死，防止同类事故再次发生。
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import '../src/models/ScrapeRecord.mjs';
import { rawMongooseModel } from '../test-support/db.mjs';
import { buildRoomsStats } from '../src/services/scrapeService.mjs';

const ScrapeRecord = rawMongooseModel('ScrapeRecord');
const USER_ID = '507f1f77bcf86cd799439011';

function makeRecord(rooms, futureRooms = null) {
  const doc = new ScrapeRecord({
    userId: USER_ID,
    hotelId: 'ctrip:1',
    providerId: 'ctrip',
    providerHotelId: '1',
    date: '2026-11-02',
    minPrice: 200,
    rooms,
    ...(futureRooms
      ? { futurePrices: [{ date: '2026-11-03', minPrice: 210, rooms: futureRooms }] }
      : {}),
  });
  return doc;
}

describe('采集产物必须能通过 ScrapeRecord 模型校验（防落库失败）', () => {
  it('roomSchema 的 status 枚举必须包含「未知」', () => {
    const enumValues = ScrapeRecord.schema.path('rooms').schema.path('status').enumValues;
    assert.ok(enumValues.includes('未知'), `枚举缺少「未知」，实际为 ${JSON.stringify(enumValues)}`);
  });

  it('未来价格里的房型 status 枚举同样包含「未知」', () => {
    const enumValues = ScrapeRecord.schema
      .path('futurePrices')
      .schema.path('rooms').schema.path('status').enumValues;
    assert.ok(enumValues.includes('未知'), `枚举缺少「未知」，实际为 ${JSON.stringify(enumValues)}`);
  });

  it('库存缺失的房型（status=未知）可以正常落库，不触发校验错误', () => {
    const stats = buildRoomsStats([{ roomType: '标准大床房', rates: [{ name: '默认价', price: 280 }] }]);
    assert.equal(stats.rooms[0].status, '未知', '前置：库存缺失应判为未知');

    const doc = makeRecord(stats.rooms);
    const err = doc.validateSync();
    assert.equal(err, undefined, `实际校验错误：${err?.message || ''}`);
  });

  it('明确零库存的房型（status=售罄）依然可以正常落库', () => {
    const stats = buildRoomsStats([
      { roomType: '标准大床房', maxRoom: 0, rates: [{ name: '默认价', price: 280, quota: 0 }] },
    ]);
    assert.equal(stats.rooms[0].status, '售罄', '前置：明确零库存应判为售罄');

    const doc = makeRecord(stats.rooms);
    assert.equal(doc.validateSync(), undefined);
  });

  it('混合状态（未知 + 售罄 + 充足）整条记录可以落库', () => {
    const stats = buildRoomsStats([
      { roomType: '缺库存房型', rates: [{ name: '默认价', price: 280 }] },
      { roomType: '售罄房型', maxRoom: 0, rates: [{ name: '默认价', price: 300, quota: 0 }] },
      { roomType: '充足房型', maxRoom: 9, rates: [{ name: '默认价', price: 320, quota: 9 }] },
    ]);
    const doc = makeRecord(stats.rooms, stats.rooms);
    const err = doc.validateSync();
    assert.equal(err, undefined, `实际校验错误：${err?.message || ''}`);
  });

  it('未知状态不计入售罄率（无库存证据时售罄率为 null）', () => {
    const stats = buildRoomsStats([{ roomType: '缺库存房型', rates: [{ name: '默认价', price: 280 }] }]);
    assert.equal(stats.soldOutRate, null, '无任何库存证据时不得报 0% 或 100%');
  });
});
