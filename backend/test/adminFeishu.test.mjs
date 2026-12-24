// Admin 飞书应用凭证管理 API 测试：真实 HTTP server + fetch（对齐项目既有测试范式）。
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import express from 'express';
import http from 'node:http';

import adminFeishuRouter from '../src/routes/admin/feishu.mjs';
import FeishuApp from '../src/models/FeishuApp.mjs';
import User from '../src/models/User.mjs';
import { setMockWsClientFactoryForTest } from '../src/feishu/wsManager.mjs';
import { connectTestDb, disconnectTestDb, resetTables } from '../test-support/db.mjs';

let server;
let baseUrl;
let adminUser;
const TABLES = ['users', 'feishu_apps'];

async function api(method, path, body) {
  const res = await fetch(`${baseUrl}${path}`, {
    method,
    headers: body ? { 'Content-Type': 'application/json' } : {},
    body: body ? JSON.stringify(body) : undefined,
  });
  let json = null;
  try { json = await res.json(); } catch { /* 空响应体 */ }
  return { status: res.status, body: json };
}

describe('Admin 飞书应用凭证管理 API /api/admin/feishu', () => {
  before(async () => {
    await connectTestDb();
    await resetTables(TABLES);

    // 长连接打桩：不真正连飞书网关
    setMockWsClientFactoryForTest(() => ({
      start: async () => {},
      close: async () => {},
    }));

    adminUser = await User.create({
      username: `fsadmin-${Date.now()}`,
      nickname: '飞书配置管理员',
      passwordHash: 'x',
      role: 'admin',
      isAdmin: true,
    });

    const app = express();
    app.use(express.json());
    // 桩鉴权：直接注入 req.user（真实环境由 authenticate + requireAdmin 提供）
    app.use((req, _res, next) => {
      req.user = adminUser;
      next();
    });
    app.use('/api/admin/feishu', adminFeishuRouter);

    server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    baseUrl = `http://127.0.0.1:${server.address().port}`;
  });

  after(async () => {
    await new Promise((resolve) => server.close(resolve));
    await resetTables(TABLES);
    await disconnectTestDb();
  });

  it('添加应用凭证：成功入库，响应脱敏不吐 appSecret', async () => {
    const res = await api('POST', '/api/admin/feishu/apps', {
      appId: 'cli_fs_admin_1',
      appSecret: 'sec_fs_secret_1',
      name: 'HotelRadar 官方飞书助手',
    });

    assert.equal(res.status, 201);
    assert.equal(res.body.app.appId, 'cli_fs_admin_1');
    assert.equal(res.body.app.name, 'HotelRadar 官方飞书助手');
    assert.equal(res.body.app.appSecret, undefined, '绝不泄露 secret');
    assert.match(res.body.app.applink, /cli_fs_admin_1/);

    const inDb = await FeishuApp.findOne({ appId: 'cli_fs_admin_1' }).select('+appSecret').lean();
    assert.equal(inDb.appSecret, 'sec_fs_secret_1');
    assert.equal(inDb.status, 'active');
    assert.equal(inDb.appType, 'tenant');
  });

  it('缺少必填项返回 400', async () => {
    const res = await api('POST', '/api/admin/feishu/apps', { appId: 'cli_incomplete' });
    assert.equal(res.status, 400);
    assert.match(res.body.error, /必填/);
  });

  it('重复 appId 返回 409', async () => {
    const res = await api('POST', '/api/admin/feishu/apps', {
      appId: 'cli_fs_admin_1',
      appSecret: 'another_sec',
      name: '重名应用',
    });
    assert.equal(res.status, 409);
    assert.match(res.body.error, /已存在/);
  });

  it('列表：返回应用安全视图与连接状态', async () => {
    const res = await api('GET', '/api/admin/feishu/apps');
    assert.equal(res.status, 200);
    const item = res.body.apps.find((a) => a.appId === 'cli_fs_admin_1');
    assert.ok(item);
    assert.equal(item.name, 'HotelRadar 官方飞书助手');
    assert.ok(item.connectionStatus, '必须暴露连接状态供运维排障');
  });

  it('修改应用：可改名称与状态', async () => {
    const app = await FeishuApp.findOne({ appId: 'cli_fs_admin_1' });
    const res = await api('PUT', `/api/admin/feishu/apps/${app._id}`, {
      name: '改名后的飞书助手',
      status: 'invalid',
    });

    assert.equal(res.status, 200);
    assert.equal(res.body.app.name, '改名后的飞书助手');
    assert.equal(res.body.app.status, 'invalid');

    const inDb = await FeishuApp.findById(app._id).lean();
    assert.equal(inDb.name, '改名后的飞书助手');
    assert.equal(inDb.status, 'invalid');
  });

  it('修改不存在的应用返回 404', async () => {
    const res = await api('PUT', `/api/admin/feishu/apps/${new mongoose.Types.ObjectId().toString()}`, { name: 'x' });
    assert.equal(res.status, 404);
  });

  it('reconnect：重新建连返回成功', async () => {
    // 新建一条 active 应用用于重连测试
    const created = await api('POST', '/api/admin/feishu/apps', {
      appId: 'cli_fs_admin_2',
      appSecret: 'sec_fs_secret_2',
      name: '重连测试助手',
    });
    assert.equal(created.status, 201);
    const appId = created.body.app.id;

    const res = await api('POST', `/api/admin/feishu/apps/${appId}/reconnect`);
    assert.equal(res.status, 200);
    assert.equal(res.body.ok, true);
  });

  it('删除应用：断开连接并移除记录', async () => {
    const app = await FeishuApp.findOne({ appId: 'cli_fs_admin_2' });
    const res = await api('DELETE', `/api/admin/feishu/apps/${app._id}`);

    assert.equal(res.status, 200);
    assert.equal(res.body.ok, true);
    assert.equal(await FeishuApp.countDocuments({ appId: 'cli_fs_admin_2' }), 0);
  });

  it('删除不存在的应用返回 404', async () => {
    const res = await api('DELETE', `/api/admin/feishu/apps/${new mongoose.Types.ObjectId()}`);
    assert.equal(res.status, 404);
  });
});
