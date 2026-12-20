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

// ---- A2 归档同步已读（需真实 Mongo，项目范式）----
import mongoose from 'mongoose';
const MONGODB_TEST_URI = process.env.MONGO_TEST_URI_ALERT_READ
  || 'mongodb://127.0.0.1:27018/hotelradar_test_alert_read';

describe('A2 归档同步已读', () => {
  beforeEach(async () => {
    if (mongoose.connection.readyState !== 1) await mongoose.connect(MONGODB_TEST_URI);
    await mongoose.connection.collection('alerts').deleteMany({});
  });
  // 断开连接：否则 node --test 进程因连接池挂住超时（54s 假红）
  after(async () => {
    await mongoose.disconnect().catch(() => {});
  });

  it('archiveExpiredAlerts 归档时同步 isRead:true', async () => {
    const { archiveExpiredAlerts } = await import('../src/services/alertService.mjs');
    const c = mongoose.connection.collection('alerts');
    const uid = new (await import('mongodb')).ObjectId();
    const old = new Date(Date.now() - 8 * 86400000);
    await c.insertMany([
      { userId: uid, hotelId: 'h1', status: 'pending', isRead: false, createdAt: old, updatedAt: old },
      { userId: uid, hotelId: 'h2', status: 'pending', isRead: false, createdAt: old, updatedAt: old },
    ]);
    const count = await archiveExpiredAlerts({ days: 7 });
    assert.equal(count, 2);
    const rows = await c.find({ userId: uid }).toArray();
    rows.forEach((r) => {
      assert.equal(r.status, 'expired');
      assert.equal(r.isRead, true, '归档的告警应标已读（红点可消）');
    });
  });

  it('新 pending 告警（<7 天）不受影响', async () => {
    const { archiveExpiredAlerts } = await import('../src/services/alertService.mjs');
    const c = mongoose.connection.collection('alerts');
    const uid = new (await import('mongodb')).ObjectId();
    const fresh = new Date(Date.now() - 1 * 86400000);
    await c.insertOne({ userId: uid, hotelId: 'h1', status: 'pending', isRead: false, createdAt: fresh, updatedAt: fresh });
    const count = await archiveExpiredAlerts({ days: 7 });
    assert.equal(count, 0);
    const r = await c.findOne({ userId: uid });
    assert.equal(r.status, 'pending');
    assert.equal(r.isRead, false, '未归档的告警保持未读');
  });
});
