import { describe, it, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import http from 'node:http';
import jwt from 'jsonwebtoken';

import adminRoutes from '../src/routes/admin.mjs';
import aibotRoutes from '../src/routes/aibot.mjs';
import authRoutes from '../src/routes/auth.mjs';
import User from '../src/models/User.mjs';
import AibotBot from '../src/models/AibotBot.mjs';
import AibotBinding from '../src/models/AibotBinding.mjs';
import UserGroup from '../src/models/UserGroup.mjs';
import MonitorList from '../src/models/MonitorList.mjs';
import { connectTestDb, disconnectTestDb, resetTables } from '../test-support/db.mjs';

let server;
let baseUrl;
const TABLES = ['users', 'aibot_bots', 'aibot_bindings', 'user_groups', 'monitor_lists', 'system_configs'];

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

function tokenFor(u) {
  return jwt.sign({ userId: String(u._id) }, process.env.JWT_SECRET || 'dev_secret');
}

let seq = 0;
async function createUser(extra = {}) {
  seq += 1;
  return User.create({
    username: `rgu-${Date.now()}-${seq}`,
    nickname: `测试用户${seq}`,
    passwordHash: 'x',
    role: 'user',
    // B2 后群绑定/机器人操作为付费档能力，默认 pro 有效户
    plan: 'pro',
    planExpiry: new Date('2099-01-01'),
    ...extra,
  });
}

async function createAdmin() {
  return createUser({ role: 'admin' });
}

describe('机器人分组 API 与组织隔离', () => {
  let admin;
  let userA; // 属于 A 组(如维也纳)
  let userB; // 属于 B 组(如另一企微公司)
  let userC; // 无分组普通用户

  before(async () => {
    process.env.JWT_SECRET = 'test_secret_for_robot_groups';
    await connectTestDb();
    await resetTables(TABLES);

    const app = express();
    app.use(express.json());
    app.use('/api/admin', adminRoutes);
    app.use('/api/aibot', aibotRoutes);
    app.use('/api/auth', authRoutes);

    server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, resolve));
    const port = server.address().port;
    baseUrl = `http://127.0.0.1:${port}`;

    admin = await createAdmin();
    userA = await createUser();
    userB = await createUser();
    userC = await createUser();
  });

  after(async () => {
    if (server) await new Promise((r) => server.close(r));
    await resetTables(TABLES);
    await disconnectTestDb();
  });

  it('非管理员访问 admin 接口返回 403', async () => {
    const res = await api('GET', '/api/admin/robot-groups', { token: tokenFor(userA) });
    assert.equal(res.status, 403);
  });

  it('空列表:初始化返回空数组与空未分配列表', async () => {
    const res = await api('GET', '/api/admin/robot-groups', { token: tokenFor(admin) });
    assert.equal(res.status, 200);
    assert.deepEqual(res.body.groups, []);
    assert.deepEqual(res.body.unassignedBots, []);
  });

  it('创建分组:校验必填、组名唯一', async () => {
    // 缺组名 400
    const noName = await api('POST', '/api/admin/robot-groups', {
      token: tokenFor(admin),
      body: { name: '  ' },
    });
    assert.equal(noName.status, 400);

    // 正常建组
    const ok = await api('POST', '/api/admin/robot-groups', {
      token: tokenFor(admin),
      body: { name: '维也纳郑州店', note: '企微组织A' },
    });
    assert.equal(ok.status, 201);
    assert.equal(ok.body.group.name, '维也纳郑州店');

    // 重名 409
    const dup = await api('POST', '/api/admin/robot-groups', {
      token: tokenFor(admin),
      body: { name: '维也纳郑州店' },
    });
    assert.equal(dup.status, 409);
  });

  it('分配机器人:一机器人只归一组(第二组占用返回 409)', async () => {
    // 准备两台机器人
    const bot1 = await AibotBot.create({
      userId: admin._id,
      botId: 'bot-corp-a',
      botSecret: 'sec-1',
      label: '维也纳专用机',
      status: 'active',
      shared: false,
    });
    const bot2 = await AibotBot.create({
      userId: admin._id,
      botId: 'bot-corp-b',
      botSecret: 'sec-2',
      label: 'B公司专用机',
      status: 'active',
      shared: false,
    });

    // 查未分配列表:应看到两台
    const listBefore = await api('GET', '/api/admin/robot-groups', { token: tokenFor(admin) });
    assert.equal(listBefore.body.unassignedBots.length, 2);

    // 把 bot1 分配给组 A,并拉入 userA
    const groupA = await UserGroup.findOne({ name: '维也纳郑州店' });
    const patchA = await api('PATCH', `/api/admin/robot-groups/${groupA._id}`, {
      token: tokenFor(admin),
      body: { botId: String(bot1._id), userIds: [String(userA._id)] },
    });
    assert.equal(patchA.status, 200);

    // 再建组 B:试图也分配 bot1 → 409 拦截
    const conflict = await api('POST', '/api/admin/robot-groups', {
      token: tokenFor(admin),
      body: { name: 'B酒店管理公司', note: '企微组织B', botId: String(bot1._id) },
    });
    assert.equal(conflict.status, 409);
    assert.match(conflict.body.error, /占用/);

    // 建组 B 配 bot2,拉入 userB → 成功
    const okB = await api('POST', '/api/admin/robot-groups', {
      token: tokenFor(admin),
      body: { name: 'B酒店管理公司', note: '企微组织B', botId: String(bot2._id), userIds: [String(userB._id)] },
    });
    assert.equal(okB.status, 201);

    // 此时两台机器人都已被分配,未分配列表应为空
    const listAfter = await api('GET', '/api/admin/robot-groups', { token: tokenFor(admin) });
    assert.equal(listAfter.body.unassignedBots.length, 0);
    assert.equal(listAfter.body.groups.length, 2);
    const g1 = listAfter.body.groups.find((g) => g.name === '维也纳郑州店');
    assert.equal(g1.bot.label, '维也纳专用机');
    assert.equal(g1.memberCount, 1);
    assert.equal(g1.members[0].id, String(userA._id));
  });

  it('组织隔离:userA 只见 A 组机器人,userB 只见 B 组机器人,userC 均不见', async () => {
    // userA 查机器人列表:只能看到「维也纳专用机」,带 groupName=维也纳郑州店
    const resA = await api('GET', '/api/aibot/bots', { token: tokenFor(userA) });
    assert.equal(resA.status, 200);
    assert.equal(resA.body.bots.length, 1);
    assert.equal(resA.body.bots[0].label, '维也纳专用机');
    assert.equal(resA.body.bots[0].groupName, '维也纳郑州店');

    // userB 查机器人列表:只能看到「B公司专用机」
    const resB = await api('GET', '/api/aibot/bots', { token: tokenFor(userB) });
    assert.equal(resB.status, 200);
    assert.equal(resB.body.bots.length, 1);
    assert.equal(resB.body.bots[0].label, 'B公司专用机');
    assert.equal(resB.body.bots[0].groupName, 'B酒店管理公司');

    // userC 无分组:列表为空
    const resC = await api('GET', '/api/aibot/bots', { token: tokenFor(userC) });
    assert.equal(resC.status, 200);
    assert.equal(resC.body.bots.length, 0);
  });

  it('通知可用性计数 (/me/notification-config) 同步反映组机器人', async () => {
    const resA = await api('GET', '/api/auth/me/notification-config', { token: tokenFor(userA) });
    assert.equal(resA.body.aibotBotCount, 1);

    const resC = await api('GET', '/api/auth/me/notification-config', { token: tokenFor(userC) });
    assert.equal(resC.body.aibotBotCount, 0);
  });

  it('绑定创建:组成员可显式绑定组机器人,非组成员指定该机器返回 400', async () => {
    const bot1 = await AibotBot.findOne({ botId: 'bot-corp-a' });
    await MonitorList.create({ userId: userA._id, hotelId: 'H-A', name: '店A' });
    await MonitorList.create({ userId: userB._id, hotelId: 'H-B', name: '店B' });

    // userB 试图跨组织指定 bot1(A组的) → 400
    const cross = await api('POST', '/api/aibot/bindings', {
      token: tokenFor(userB),
      body: { hotelId: 'H-B', botId: String(bot1._id) },
    });
    assert.equal(cross.status, 400);
    assert.match(cross.body.error, /不存在或无权/);

    // userA 指定本组 bot1 → 成功
    const ok = await api('POST', '/api/aibot/bindings', {
      token: tokenFor(userA),
      body: { hotelId: 'H-A', botId: String(bot1._id) },
    });
    assert.equal(ok.status, 201);
    assert.equal(ok.body.binding.hotelName, '店A');
  });

  it('删除分组:仅解除分配,不删机器人实体', async () => {
    const groupA = await UserGroup.findOne({ name: '维也纳郑州店' });
    const del = await api('DELETE', `/api/admin/robot-groups/${groupA._id}`, { token: tokenFor(admin) });
    assert.equal(del.status, 200);

    // 组已删除
    assert.equal(await UserGroup.findById(groupA._id), null);

    // 机器人实体仍完好
    const bot1 = await AibotBot.findOne({ botId: 'bot-corp-a' });
    assert.ok(bot1 != null);

    // 未分配列表重新出现该机器人
    const list = await api('GET', '/api/admin/robot-groups', { token: tokenFor(admin) });
    assert.ok(list.body.unassignedBots.some((b) => b.label === '维也纳专用机'));
  });
});
