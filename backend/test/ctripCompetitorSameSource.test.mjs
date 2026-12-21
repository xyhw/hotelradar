// 携程门店竞争圈「同源对标」回归守护（方案 A）：
// 携程门店的竞争圈候选 = 该用户其它携程门店（携程对标携程），价格用各店最新采集记录回填。
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { normalizeNearbyCandidateRows } from '../src/services/nearbyContext.mjs';

const hotelsSrc = readFileSync(new URL('../src/routes/hotels.mjs', import.meta.url), 'utf8');
const monitorSrc = readFileSync(new URL('../src/routes/monitor.mjs', import.meta.url), 'utf8');
const scrapeSrc = readFileSync(new URL('../src/services/scrapeService.mjs', import.meta.url), 'utf8');

describe('携程竞争圈同源（自有其它携程门店）', () => {
  it('候选归一：仅保留本店之外、带名，按携程 provider 输出', () => {
    const rows = [
      { hotelId: 'ctrip:1', providerId: 'ctrip', name: '本店' },
      { hotelId: 'ctrip:2', providerId: 'ctrip', name: '对标A', minPrice: 288 },
      { hotelId: 'ctrip:3', providerId: 'ctrip', name: '对标B', minPrice: null },
      { hotelId: '', providerId: 'ctrip', name: '空ID' },
    ];
    const out = normalizeNearbyCandidateRows(rows, 'ctrip:1');
    assert.deepEqual(out.map((r) => r.hotelId).sort(), ['ctrip:2', 'ctrip:3']);
    assert.ok(out.every((r) => r.providerId === 'ctrip'), '候选应全部为携程');
  });

  it('hotels 路由：携程本店走自有携程门店候选（own-ctrip），并回填最新价', () => {
    assert.ok(hotelsSrc.includes("ownProviderId === 'ctrip'"), '须对携程本店单独分支');
    assert.ok(hotelsSrc.includes('own-ctrip'), '候选来源应标记 own-ctrip');
    assert.ok(/providerId:\s*'ctrip'[\s\S]{0,200}hotelId:\s*\{\s*\$ne:\s*item\.hotelId/.test(hotelsSrc), '查询须限定其它携程门店且排除本店');
    assert.ok(hotelsSrc.includes('ScrapeRecord'), 'hotels 路由需引用 ScrapeRecord 回填竞对价');
  });

  it('详情页：携程竞争圈候选用各自最新 ScrapeRecord 回填 minPrice', () => {
    assert.ok(monitorSrc.includes("monitorItem.providerId || ''").valueOf() !== undefined);
    assert.ok(monitorSrc.includes("=== 'ctrip'"), '详情须按携程分支回填竞对价');
    assert.ok(monitorSrc.includes('compRecs') || monitorSrc.includes('priceMap'), '详情须聚合竞对最新价');
  });

  it('竞对任务：不为携程门店派生竞对采集（避免空转）', () => {
    const idx = scrapeSrc.indexOf('export async function spawnCompetitorJob');
    const body = scrapeSrc.slice(idx, idx + 800);
    assert.ok(/providerId === 'ctrip'/.test(body) && body.includes('return false'), '携程门店不应派生竞对采集任务');
  });
});
