// B2 收尾行为测试：reportsAdvancedEnabled（周报/月报替换 requirePlan）+ B2.4 通知通道预留
// （注册表 + SystemConfig admin.channels 后台配置 + admin API + canUseChannel 契约）。
// 通道发送逻辑不实装（公众号/飞书接入后经 canUseChannel 检查生效）；企微为唯一实装基础通道。
// 真测试库隔离约定同 aibotRoutes：专属库名，绝不连生产库。
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import http from 'node:http';
import jwt from 'jsonwebtoken';

import reportsRoutes from '../src/routes/reports.mjs';
import monitorRoutes from '../src/routes/monitor.mjs';
import adminRoutes from '../src/routes/admin.mjs';
import User from '../src/models/User.mjs';
import SystemConfig from '../src/models/SystemConfig.mjs';
import MonitorList from '../src/models/MonitorList.mjs';
import OperationLog from '../src/models/OperationLog.mjs';
import {
  NOTIFY_CHANNELS,
  NOTIFY_CHANNEL_CONFIG_KEY,
  getNotifyChannelsConfig,
  saveNotifyChannelConfig,
  isChannelEnabled,
  canUseChannel,
} from '../src/services/notifyChannels.mjs';
import { connectTestDb, disconnectTestDb, resetTables } from '../test-support/db.mjs';

const TABLES = ['users', 'system_configs', 'monitor_lists', 'operation_logs', 'scrape_jobs', 'scrape_records', 'alerts'];

function tokenFor(u) {
  return jwt.sign({ userId: String(u._id) }, process.env.JWT_SECRET || 'dev_secret');
}

let userSeq = 0;
async function createUser(overrides = {}) {
  userSeq += 1;
  return User.create({
    openid: `channels-test-${userSeq}-${Date.now()}`,
    plan: 'free',
    isActive: true,
    ...overrides,
  });
}

let server;
let baseUrl;

async function api(method, path, { token, body } = {}) {
  const res = await fetch(`${baseUrl}${path}`, {
    method,
    headers: {
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(body ? { 'Content-Type': 'application/json' } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  let json = null;
  try { json = await res.json(); } catch {}
  return { status: res.status, body: json };
}

before(async () => {
  await connectTestDb();
  await resetTables(TABLES);

  const app = express();
  app.use(express.json());
  app.use('/api/reports', reportsRoutes);
  app.use('/api/monitor', monitorRoutes);
  app.use('/api/admin', adminRoutes);
  server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}/api`;
});

after(async () => {
  if (server) await new Promise((resolve) => server.close(resolve));
  await resetTables(TABLES);
  await disconnectTestDb();
});

describe('B2.4 通道注册表结构', () => {
  it('4 通道：企微 2 个实装基础通道，公众号/飞书为预留（未实装）', () => {
    assert.equal(NOTIFY_CHANNELS.length, 4);
    const byCode = new Map(NOTIFY_CHANNELS.map((c) => [c.code, c]));
    assert.equal(byCode.get('wecom_webhook').implemented, true);
    assert.equal(byCode.get('wecom_webhook').basic, true);
    assert.equal(byCode.get('wecom_aibot').implemented, true);
    assert.equal(byCode.get('wecom_aibot').basic, true);
    assert.equal(byCode.get('wechat_oa').implemented, false);
    assert.equal(byCode.get('feishu').implemented, false);
    assert.equal(byCode.get('wechat_oa').basic, false);
  });

  it('默认配置（无 SystemConfig）：企微启用、预留关闭', async () => {
    const cfg = await getNotifyChannelsConfig();
    assert.equal(cfg.wecom_webhook.enabled, true);
    assert.equal(cfg.wecom_aibot.enabled, true);
    assert.equal(cfg.wechat_oa.enabled, false);
    assert.equal(cfg.feishu.enabled, false);
  });
});

describe('B2.4 通道配置读写（真 DB）', () => {
  it('saveNotifyChannelConfig 保存预留通道参数并回读', async () => {
    const r = await saveNotifyChannelConfig('wechat_oa', { enabled: true, config: { appId: 'wx-test' } });
    assert.equal(r.ok, true);
    const cfg = await getNotifyChannelsConfig();
    assert.equal(cfg.wechat_oa.enabled, true);
    assert.equal(cfg.wechat_oa.config.appId, 'wx-test');
    assert.equal(await isChannelEnabled('wechat_oa'), true);
  });

  it('部分更新：只改 enabled 不丢 config', async () => {
    await saveNotifyChannelConfig('feishu', { enabled: true, config: { appSecret: 'fs-1' } });
    await saveNotifyChannelConfig('feishu', { enabled: false });
    const cfg = await getNotifyChannelsConfig();
    assert.equal(cfg.feishu.enabled, false);
    assert.equal(cfg.feishu.config.appSecret, 'fs-1');
  });

  it('未知通道拒绝保存', async () => {
    const r = await saveNotifyChannelConfig('sms', { enabled: true });
    assert.equal(r.ok, false);
  });
});

describe('B2.4 canUseChannel 契约（预留通道接入后的发送前检查）', () => {
  it('企微基础通道：free 用户可用（multiChannelEnabled 不约束基础通道）', async () => {
    const r = await canUseChannel(await createUser({ plan: 'free' }), 'wecom_webhook');
    assert.deepEqual(r, { ok: true });
  });

  it('预留通道未实装：即使配置启用也拒绝 channel_not_implemented', async () => {
    await saveNotifyChannelConfig('wechat_oa', { enabled: true });
    const r = await canUseChannel(await createUser({ plan: 'pro', planExpiry: new Date('2099-01-01') }), 'wechat_oa');
    assert.deepEqual(r, { ok: false, code: 'channel_not_implemented' });
  });

  it('已实装通道被后台关闭 → channel_disabled（测后恢复）', async () => {
    await saveNotifyChannelConfig('wecom_webhook', { enabled: false });
    try {
      const r = await canUseChannel(await createUser({ plan: 'free' }), 'wecom_webhook');
      assert.deepEqual(r, { ok: false, code: 'channel_disabled' });
    } finally {
      await saveNotifyChannelConfig('wecom_webhook', { enabled: true });
    }
    // 预留通道（未实装且默认关闭）先命中 not_implemented，不单独报 channel_disabled
    const r2 = await canUseChannel(await createUser({ plan: 'pro', planExpiry: new Date('2099-01-01') }), 'feishu');
    assert.deepEqual(r2, { ok: false, code: 'channel_not_implemented' });
  });

  it('档位开关语义由 multiChannelEnabled 承担（free 即使将来接入预留通道也拒绝 plan_not_allowed）', async () => {
    // 用企微基础通道外的假想已实装通道无法构造（未实装通道先命中 not_implemented），
    // 此处断言 free 的 multiChannelEnabled=false 档位值，配合上面 not_implemented/disabled 顺序覆盖契约。
    const { getUserEntitlements } = await import('../src/services/entitlements.mjs');
    const entFree = await getUserEntitlements(await createUser({ plan: 'free' }));
    const entPro = await getUserEntitlements(await createUser({ plan: 'pro', planExpiry: new Date('2099-01-01') }));
    assert.equal(entFree.multiChannelEnabled, false);
    assert.equal(entPro.multiChannelEnabled, true);
  });

  it('未知通道 → channel_unknown', async () => {
    const r = await canUseChannel(await createUser(), 'sms');
    assert.deepEqual(r, { ok: false, code: 'channel_unknown' });
  });
});

describe('B2.4 admin channels API（路由级）', () => {
  it('GET /api/admin/channels 返回注册表合并视图', async () => {
    const admin = await createUser({ role: 'super_admin' });
    const r = await api('GET', '/admin/channels', { token: tokenFor(admin) });
    assert.equal(r.status, 200);
    assert.equal(r.body.channels.length, 4);
    const wechat = r.body.channels.find((c) => c.code === 'wechat_oa');
    assert.equal(wechat.implemented, false);
    assert.equal(wechat.label.includes('预留'), true);
  });

  it('PUT /api/admin/channels/:code 配置预留通道并持久化', async () => {
    const admin = await createUser({ role: 'super_admin' });
    const r = await api('PUT', '/admin/channels/wechat_oa', {
      token: tokenFor(admin),
      body: { enabled: true, config: { appId: 'wx-admin-1', appSecret: 's1' } },
    });
    assert.equal(r.status, 200);
    assert.equal(r.body.ok, true);
    const row = await SystemConfig.findOne({ key: NOTIFY_CHANNEL_CONFIG_KEY }).lean();
    assert.equal(row.value.wechat_oa.enabled, true);
    assert.equal(row.value.wechat_oa.config.appId, 'wx-admin-1');
  });

  it('PUT 未知通道 404；enabled 非布尔 400', async () => {
    const admin = await createUser({ role: 'super_admin' });
    assert.equal((await api('PUT', '/admin/channels/sms', { token: tokenFor(admin), body: { enabled: true } })).status, 404);
    assert.equal((await api('PUT', '/admin/channels/feishu', { token: tokenFor(admin), body: { enabled: 'yes' } })).status, 400);
  });

  it('普通用户（非管理员）403', async () => {
    const u = await createUser({ role: 'user' });
    const r = await api('GET', '/admin/channels', { token: tokenFor(u) });
    assert.equal(r.status, 403);
  });
});

describe('B2.5 reportsAdvancedEnabled 门控（替换 requirePlan，路由级）', () => {
  it('free GET /reports/weekly → 403 reports_not_enabled 升级提示', async () => {
    const u = await createUser({ plan: 'free' });
    const r = await api('GET', '/reports/weekly/H200', { token: tokenFor(u) });
    assert.equal(r.status, 403);
    assert.equal(r.body.code, 'reports_not_enabled');
    assert.ok(r.body.error.includes('专业版'));
  });

  it('过期 pro 按 free 结算 → 403', async () => {
    const u = await createUser({ plan: 'pro', planExpiry: new Date('2020-01-01') });
    const r = await api('GET', '/reports/weekly/H200', { token: tokenFor(u) });
    assert.equal(r.status, 403);
    assert.equal(r.body.code, 'reports_not_enabled');
  });

  it('有效 pro 过门控 → 进入 handler（无数据 404，证明套餐门已通过）', async () => {
    const u = await createUser({ plan: 'pro', planExpiry: new Date('2099-01-01') });
    const weekly = await api('GET', '/reports/weekly/H200', { token: tokenFor(u) });
    assert.equal(weekly.status, 404);
    assert.ok(weekly.body.error.includes('暂无历史数据'));
    const monthly = await api('GET', '/reports/monthly/H200', { token: tokenFor(u) });
    assert.equal(monthly.status, 404);
    assert.ok(monthly.body.error.includes('暂无本月数据'));
  });

  it('free GET /reports/monthly → 403（月报同样门控）', async () => {
    const u = await createUser({ plan: 'free' });
    const r = await api('GET', '/reports/monthly/H200', { token: tokenFor(u) });
    assert.equal(r.status, 403);
    assert.equal(r.body.code, 'reports_not_enabled');
  });
});

describe('B3 判定统一：POST /monitor/refresh 删 requirePlan，free 5 次/日自然生效', () => {
  it('free 可进入 refresh 入口（无监控店 404，证明套餐中间件已删除）', async () => {
    const u = await createUser({ plan: 'free' });
    const r = await api('POST', '/monitor/refresh', { token: tokenFor(u), body: { hotelId: 'H300' } });
    assert.equal(r.status, 404);
    assert.ok(r.body.error.includes('未找到监控酒店'));
  });

  it('free 日配额 5 次用完后第 6 次 → 429（instantScrapeDailyLimit 真实生效）', async () => {
    const u = await createUser({ plan: 'free' });
    await MonitorList.create({
      userId: u._id,
      hotelId: 'H301',
      name: '配额测试店',
      providerId: 'jj',
      providerHotelId: 'H301',
      isActive: true,
    });
    await OperationLog.insertMany(
      Array.from({ length: 5 }, () => ({
        userId: u._id,
        action: 'scrape.trigger',
        result: 'success',
        createdAt: new Date(),
      }))
    );
    const r = await api('POST', '/monitor/refresh', { token: tokenFor(u), body: { hotelId: 'H301' } });
    assert.equal(r.status, 429);
    // B4：文案带档位日配额与升级引导，响应携带 quota（对齐 llmMeta.quota 口径）
    assert.ok(r.body.error.includes('5 次/日'), '文案含档位日配额');
    assert.ok(r.body.error.includes('升级专业版'), '文案含升级引导');
    assert.equal(r.body.quota.exhausted, true);
    assert.equal(r.body.quota.limit, 5);
    assert.equal(r.body.quota.remaining, 0);
  });

  it('free 首次成功触发 → 响应含当日配额 quota（前端弹窗展示剩余次数）', async () => {
    const u = await createUser({ plan: 'free' });
    await MonitorList.create({
      userId: u._id,
      hotelId: 'H302',
      name: '配额测试店2',
      providerId: 'jj',
      providerHotelId: 'H302',
      isActive: true,
    });
    const r = await api('POST', '/monitor/refresh', { token: tokenFor(u), body: { hotelId: 'H302' } });
    assert.equal(r.status, 200);
    assert.equal(r.body.ok, true);
    assert.equal(r.body.message, '立即采集任务已入队（1 家），结果通常在1-3分钟内更新');
    assert.equal(r.body.jobIds.length, 1);
    assert.equal(r.body.quota.limit, 5);
    assert.equal(r.body.quota.used, 1);
    assert.equal(r.body.quota.remaining, 4);
  });
});
