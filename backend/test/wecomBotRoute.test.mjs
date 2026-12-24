import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import http from 'node:http';
import jwt from 'jsonwebtoken';

import authRoutes from '../src/routes/auth.mjs';
import User from '../src/models/User.mjs';
import { connectTestDb, disconnectTestDb, resetTables } from '../test-support/db.mjs';

let server;
let baseUrl;

async function api(method, path, { token, body } = {}) {
  const res = await fetch(`${baseUrl}${path}`, {
    method,
    headers: {
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(body ? { 'Content-Type': 'application/json' } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  let json = null;
  try { json = await res.json(); } catch {}
  return { status: res.status, body: json };
}

function tokenFor(user) {
  return jwt.sign({ userId: String(user._id) }, process.env.JWT_SECRET || 'dev_secret');
}

async function createTestUser(extra = {}) {
  return User.create({
    username: `notify-user-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    nickname: '通知测试用户',
    passwordHash: 'x',
    ...extra,
  });
}

describe('全局告警通知配置 API', () => {
  before(async () => {
    await connectTestDb();
    await resetTables(['users']);
    const app = express();
    app.use(express.json());
    app.use('/api/auth', authRoutes);
    server = http.createServer(app).listen(0);
    baseUrl = `http://127.0.0.1:${server.address().port}`;
  });

  after(async () => {
    if (server) await new Promise((resolve) => server.close(resolve));
    await resetTables(['users']);
    await disconnectTestDb();
  });

  it('未登录返回 401', async () => {
    assert.equal((await api('GET', '/api/auth/me/notification-config')).status, 401);
  });

  it('GET 返回全局默认私聊和播报频率', async () => {
    const user = await createTestUser();
    const res = await api('GET', '/api/auth/me/notification-config', { token: tokenFor(user) });
    assert.equal(res.status, 200);
    assert.equal(res.body.alertPushMode, 'private');
    assert.equal(res.body.scrapeNotifyMode, 'every');
  });

  it('PATCH 持久化全局告警模式与采集播报频率', async () => {
    const user = await createTestUser();
    const res = await api('PATCH', '/api/auth/me/notification-config', {
      token: tokenFor(user), body: { alertPushMode: 'both', scrapeNotifyMode: 'daily' },
    });
    assert.equal(res.status, 200);
    assert.equal(res.body.alertPushMode, 'both');
    assert.equal(res.body.scrapeNotifyMode, 'daily');
    const stored = await User.findById(user._id);
    assert.equal(stored.alertPushMode, 'both');
  });

  it('拒绝旧 pushChannel 与个人 Webhook 配置字段', async () => {
    const user = await createTestUser();
    const res = await api('PATCH', '/api/auth/me/notification-config', {
      token: tokenFor(user), body: { pushChannel: 'app' },
    });
    assert.equal(res.status, 400);
    assert.match(res.body.error, /个人群 Webhook 已停用/);
  });

  it('拒绝非法告警模式', async () => {
    const user = await createTestUser();
    const res = await api('PATCH', '/api/auth/me/notification-config', {
      token: tokenFor(user), body: { alertPushMode: 'group' },
    });
    assert.equal(res.status, 400);
  });

  it('个人群 Webhook 测试接口明确返回已停用', async () => {
    const user = await createTestUser();
    const res = await api('POST', '/api/auth/me/wecom-bot/test', { token: tokenFor(user) });
    assert.equal(res.status, 410);
    assert.match(res.body.error, /个人群 Webhook 已停用/);
  });
});
