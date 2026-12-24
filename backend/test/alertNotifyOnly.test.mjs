// 告警纯通知化守护（2026-11-05 用户拍板：未来告警只是通知，不会有告警互动）
//
// A1 文案去互动：私聊/群告警文案不再引导「回复指令」「@机器人」，改为「详见 H5」。
// A2 归档同步已读：archiveExpiredAlerts 把 pending 转 expired 的同时标 isRead:true，
//   堵「红点永不消」的积压（历史 3819 条未读里 2535 条超 30 天）。
import { describe, it, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

// 归一化换行：源码在 Windows 检出为 CRLF，正则里的 \n 需在 LF 文本上匹配，跨平台一致。
const alertSrc = readFileSync(new URL('../src/services/alertService.mjs', import.meta.url), 'utf8').replace(/\r\n/g, '\n');

describe('A1 告警文案去互动（纯通知语义）', () => {
  it('buildSingleAlertContent 默认引导不再含「回复指令」文案，改为 H5 引导', () => {
    const fn = alertSrc.match(/function buildSingleAlertContent[\s\S]*?\n}/)[0];
    assert.ok(fn, 'buildSingleAlertContent 应存在');
    assert.doesNotMatch(fn, /直接回复/, '不得引导回复指令');
    assert.doesNotMatch(fn, /或回「/, '不得引导回复指令');
    assert.match(fn, /H5|网页版|详情/, '应引导去 H5 看详情');
    // 「这么做：${rule.actionSuggestion}」保留——那是规则自带建议（通知内容），非互动引导
  });

  it('pushViaAibot 群文案不再含「需要与系统互动」', () => {
    const fn = alertSrc.match(/async function pushViaAibot[\s\S]*?\n}\n/)[0];
    assert.ok(fn, 'pushViaAibot 应存在');
    assert.doesNotMatch(fn, /需要与系统互动/, '群文案不得引导 @机器人 互动');
    assert.doesNotMatch(fn, /后发送指令/, '群文案不得引导发指令');
  });
});

// ---- A2 归档同步已读（真实测试库）----
import Alert from '../src/models/Alert.mjs';
import { connectTestDb, disconnectTestDb, resetTables } from '../test-support/db.mjs';

describe('A2 归档同步已读', () => {
  beforeEach(async () => {
    await connectTestDb();
    await resetTables(['alerts']);
  });
  after(async () => {
    await resetTables(['alerts']);
    await disconnectTestDb();
  });

  it('archiveExpiredAlerts 归档时同步 isRead:true', async () => {
    const { archiveExpiredAlerts } = await import('../src/services/alertService.mjs');
    const uid = '507f1f77bcf86cd799439011';
    const old = new Date(Date.now() - 8 * 86400000);
    await Alert.insertMany([
      { userId: uid, hotelId: 'h1', type: 'price_change', title: '旧告警1', status: 'pending', isRead: false, sentAt: null, createdAt: old, updatedAt: old },
      { userId: uid, hotelId: 'h2', type: 'price_change', title: '旧告警2', status: 'pending', isRead: false, sentAt: null, createdAt: old, updatedAt: old },
    ]);
    const count = await archiveExpiredAlerts({ days: 7 });
    assert.equal(count, 2);
    const rows = await Alert.find({ userId: uid });
    rows.forEach((r) => {
      assert.equal(r.status, 'expired');
      assert.equal(r.isRead, true, '归档的告警应标已读（红点可消）');
    });
  });

  it('新 pending 告警（<7 天）不受影响', async () => {
    const { archiveExpiredAlerts } = await import('../src/services/alertService.mjs');
    const uid = '507f1f77bcf86cd799439012';
    const fresh = new Date(Date.now() - 1 * 86400000);
    await Alert.create({ userId: uid, hotelId: 'h1', type: 'price_change', title: '新告警', status: 'pending', isRead: false, createdAt: fresh, updatedAt: fresh });
    const count = await archiveExpiredAlerts({ days: 7 });
    assert.equal(count, 0);
    const r = await Alert.findOne({ userId: uid });
    assert.equal(r.status, 'pending');
    assert.equal(r.isRead, false, '未归档的告警保持未读');
  });
});
