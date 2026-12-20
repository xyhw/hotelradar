// backend/test/hotelSearchCtripShortCircuit.test.mjs
//
// 守护：云端携程采集已下线。当 CLOUD_CTRIP_ENABLED 未开启时，searchHotels 必须
// 对 ctrip provider 短路，返回明确的 errors 提示，而不是长时间挂起或抛错。
// 纯服务级测试（不连库、不打网络）。
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { readFileSync } from 'node:fs';

import { searchHotels } from '../src/services/hotelSearch.mjs';

test('CLOUD_CTRIP_ENABLED 未开启时：ctrip 被短路并返回明确 errors', async () => {
  const prev = process.env.CLOUD_CTRIP_ENABLED;
  delete process.env.CLOUD_CTRIP_ENABLED;
  try {
    const result = await searchHotels('测试酒店', '上海', { providerId: 'ctrip' });
    assert.ok(Array.isArray(result.errors), '应返回 errors 数组');
    assert.equal(result.errors.length, 1, '恰好一条短路提示');
    assert.match(result.errors[0], /^\[ctrip\]/, '错误需带 [ctrip] 前缀');
    assert.match(result.errors[0], /停用|下线|桌面/, '提示需说明云端采集已停用、改桌面版');
    assert.deepEqual(result.rows, [], '不返回任何行');
  } finally {
    if (prev === undefined) delete process.env.CLOUD_CTRIP_ENABLED;
    else process.env.CLOUD_CTRIP_ENABLED = prev;
  }
});

test('路由 /search 透传 service 的 errors 字段（源码级守护）', () => {
  const src = readFileSync(new URL('../src/routes/hotels.mjs', import.meta.url), 'utf8');
  assert.match(src, /errors:\s*searchErrors\s*\|\|\s*\[\]/, '响应应透传 errors（缺省空数组）');
});
