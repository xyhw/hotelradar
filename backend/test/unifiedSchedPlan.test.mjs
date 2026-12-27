// backend/test/unifiedSchedPlan.test.mjs
//
// 守护“采集调度全系统统一套餐口径”：
// 1) 套餐定义含采集窗口字段（三档默认相同）；
// 2) 过期付费档按 free 结算（resolveActivePlan）；
// 3) 调度间隔由 entitlements.monitorIntervalMin 派生（getScrapeIntervalMinAsync 接受 entitlements）；
// 4) scheduler 源码不再用原始 user.plan 直读间隔，也不再单独 4h 复访携程（与另两源一致）。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { DEFAULT_PLAN_DEFINITIONS, resolveActivePlan, mergePlanDefinition } from '../src/services/entitlements.mjs';
import { getScrapeIntervalMinAsync, checkScrapeWindowAsync, getScrapeBusinessHour, getScrapeBusinessDate, getScrapeBusinessDayBounds } from '../src/utils/scheduleHelper.mjs';

const schedulerSrc = readFileSync(new URL('../src/services/scheduler.mjs', import.meta.url), 'utf8').replace(/\r\n/g, '\n');

test('三档套餐都含采集窗口字段（默认相同 2-6 / 8-12）', () => {
  for (const p of DEFAULT_PLAN_DEFINITIONS) {
    assert.equal(typeof p.scrapeWindowStart, 'number', `${p.code} 缺 scrapeWindowStart`);
    assert.equal(p.scrapeWindowStart, 2);
    assert.equal(p.scrapeWindowEnd, 6);
    assert.equal(p.scrapeWindow2Start, 8);
    assert.equal(p.scrapeWindow2End, 12);
  }
});

test('mergePlanDefinition 保留/覆盖窗口字段', () => {
  const base = DEFAULT_PLAN_DEFINITIONS[0];
  const merged = mergePlanDefinition(base, { scrapeWindow2Start: 9, scrapeWindow2End: 11 }, 15);
  assert.equal(merged.scrapeWindow2Start, 9);
  assert.equal(merged.scrapeWindow2End, 11);
  // 未覆盖的沿用默认
  assert.equal(merged.scrapeWindowStart, 2);
});

test('过期付费档按 free 结算（resolveActivePlan）', () => {
  const expired = { plan: 'pro', planExpiry: new Date(Date.now() - 86400000) };
  assert.equal(resolveActivePlan(expired), 'free');
  const active = { plan: 'pro', planExpiry: new Date(Date.now() + 86400000) };
  assert.equal(resolveActivePlan(active), 'pro');
  // 付费档无到期日 = 过期
  assert.equal(resolveActivePlan({ plan: 'enterprise', planExpiry: null }), 'free');
});

test('getScrapeIntervalMinAsync 接受 entitlements 对象（用其 monitorIntervalMin）', async () => {
  assert.equal(await getScrapeIntervalMinAsync({ monitorIntervalMin: 60 }), 60);
  assert.equal(await getScrapeIntervalMinAsync({ monitorIntervalMin: 30 }), 30);
  // 低于最小限制则回退 free 兜底（≥15），不报错
  const low = await getScrapeIntervalMinAsync({ monitorIntervalMin: 1 });
  assert.ok(low >= 15);
});

test('checkScrapeWindowAsync 支持传入 entitlements（按套餐窗口判定）', async () => {
  // start===end 视为禁用窗口 → 永不暂停
  const noWindow = { scrapeWindowStart: 0, scrapeWindowEnd: 0, scrapeWindow2Start: 0, scrapeWindow2End: 0 };
  assert.equal(await checkScrapeWindowAsync(noWindow, 3), true);
  // 全时段暂停（0..23 点全覆盖；end 为开区间，故用 24 确保 23 点也命中）→ 返回 false
  const always = { scrapeWindowStart: 0, scrapeWindowEnd: 24, scrapeWindow2Start: 0, scrapeWindow2End: 0 };
  assert.equal(await checkScrapeWindowAsync(always, 23), false, '23 点也应命中全时段暂停');
  assert.equal(await checkScrapeWindowAsync(always, 0), false);
  // 窗口内/外边界：夜间 2-6、上午 8-12，注入固定小时避免依赖真实时间
  const dayPlan = { scrapeWindowStart: 2, scrapeWindowEnd: 6, scrapeWindow2Start: 8, scrapeWindow2End: 12 };
  assert.equal(await checkScrapeWindowAsync(dayPlan, 3), false, '03:00 在夜间停采窗口');
  assert.equal(await checkScrapeWindowAsync(dayPlan, 13), true, '13:00 不在任一停采窗口');
});

test('采集业务时区固定为 Asia/Shanghai，不受进程 TZ 影响', () => {
  assert.equal(getScrapeBusinessHour(new Date('2026-12-27T04:17:00.000Z')), 12);
  assert.equal(getScrapeBusinessHour(new Date('2026-12-27T18:00:00.000Z')), 2);
  assert.equal(getScrapeBusinessDate(new Date('2026-12-27T16:30:00.000Z')), '2026-12-28');
  const { start, end } = getScrapeBusinessDayBounds(new Date('2026-12-27T16:30:00.000Z'));
  assert.equal(start.toISOString(), '2026-12-27T16:00:00.000Z');
  assert.equal(end.toISOString(), '2026-12-28T15:59:59.999Z');
});

test('scheduler 源码：不再用原始 user.plan 直读间隔，且走 getUserEntitlements', () => {
  assert.ok(schedulerSrc.includes('getUserEntitlements'), '调度应经 getUserEntitlements（统一口径）');
  assert.ok(!/getScrapeIntervalMinAsync\(user\.plan\)/.test(schedulerSrc), '不得再用原始 user.plan 直读间隔');
  assert.ok(!/ctripRevisitDueGapMs\(\)/.test(schedulerSrc), '携程不再单独 4h 复访（与另外两源统一间隔）');
  assert.ok(/checkScrapeWindowAsync\(entitlements\)/.test(schedulerSrc), '窗口应按套餐（传入 entitlements）判定');
});

test('scheduler 源码：不再因云端携程开关而跳过 ctrip 入队（第四源照常入队）', () => {
  // 旧的入队门：if (isCtripHotelId(h.hotelId) && !CLOUD_CTRIP_ENABLED) return false;
  assert.ok(!/isCtripHotelId\(h\.hotelId\)\s*&&\s*!CLOUD_CTRIP_ENABLED/.test(schedulerSrc), '不得再按云端携程开关拦截入队');
});
