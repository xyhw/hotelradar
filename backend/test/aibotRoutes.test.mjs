import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import http from 'node:http';
import jwt from 'jsonwebtoken';

import aibotRoutes from '../src/routes/aibot.mjs';
import authRoutes from '../src/routes/auth.mjs';
import User from '../src/models/User.mjs';
import AibotBot from '../src/models/AibotBot.mjs';
import AibotBinding from '../src/models/AibotBinding.mjs';
import MonitorList from '../src/models/MonitorList.mjs';
import UserGroup from '../src/models/UserGroup.mjs';
import AibotIdentity from '../src/models/AibotIdentity.mjs';
import { hashBindingCode } from '../src/aibot/bindingCode.mjs';
import { setWecomBotFetchForTest, resetWecomBotRateStateForTest } from '../src/services/wecomBotService.mjs';
import { connectTestDb, disconnectTestDb, resetTables, ensureUniqueIndexes } from '../test-support/db.mjs';

const TABLES = ['users', 'aibot_bots', 'aibot_bindings', 'aibot_identities', 'monitor_lists', 'user_groups', 'feishu_apps', 'system_configs'];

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

function tokenFor(u) {
  return jwt.sign({ userId: String(u._id) }, process.env.JWT_SECRET || 'dev_secret');
}

let seq = 0;
async function createTestUser(extra = {}) {
  seq += 1;
  return User.create({
    username: `abuser-${Date.now()}-${seq}`,
    nickname: '机器人路由测试',
    passwordHash: 'x',
    // B2 后机器人/群绑定为付费档能力，默认 pro 有效户；免费档行为见专项负向用例
    plan: 'pro',
    planExpiry: new Date('2099-01-01'),
    ...extra,
  });
}

async function addHotel(user, hotelId, name) {
  return MonitorList.create({ userId: user._id, hotelId, name });
}

const SECRET = 'SECRET-SHOULD-NEVER-LEAK-123456';

describe('智能机器人与群绑定 API /api/aibot', () => {
  before(async () => {
    await connectTestDb();
    await resetTables(TABLES);
    await ensureUniqueIndexes(['AibotBot', 'AibotBinding', 'AibotIdentity']);
    const app = express();
    app.use(express.json());
    app.use('/api/aibot', aibotRoutes);
    app.use('/api/auth', authRoutes);
    server = http.createServer(app).listen(0);
    baseUrl = `http://127.0.0.1:${server.address().port}`;
  });

  after(async () => {
    if (server) await new Promise((resolve) => server.close(resolve));
    await resetTables(TABLES);
    await disconnectTestDb();
  });

  it('未登录访问返回 401', async () => {
    const res = await api('GET', '/api/aibot/bots');
    assert.equal(res.status, 401);
  });

  it('添加机器人:成功入库,响应脱敏不吐 Secret', async () => {
    const u = await createTestUser();
    const res = await api('POST', '/api/aibot/bots', {
      token: tokenFor(u),
      body: { botId: 'aab1cdefghijklmnop03c', botSecret: SECRET, label: '通知测试机器人', shareLink: 'https://work.weixin.qq.com/robot/xxx' },
    });
    assert.equal(res.status, 201);
    assert.ok(!JSON.stringify(res.body).includes(SECRET), '响应不得包含 Secret');
    assert.equal(res.body.bot.status, 'active');
    assert.equal(res.body.bot.shareLink, 'https://work.weixin.qq.com/robot/xxx');
    const dbBot = await AibotBot.findOne({ userId: u._id }).select('+botSecret');
    assert.equal(dbBot.botSecret, SECRET, 'Secret 必须入库(用于守护进程建连)');
  });

  it('create bot 需要提供机器人名称 label', async () => {
    const u = await createTestUser();
    const res = await api('POST', '/api/aibot/bots', {
      token: tokenFor(u),
      body: { botId: `named-${Date.now()}`, botSecret: SECRET },
    });
    assert.equal(res.status, 400);
    assert.match(res.body.error, /名称/);
  });

  it('create bot 保存必填名称并返回安全视图', async () => {
    const u = await createTestUser();
    const res = await api('POST', '/api/aibot/bots', {
      token: tokenFor(u),
      body: { botId: `named-ok-${Date.now()}`, botSecret: SECRET, label: '郑州门店助手' },
    });
    assert.equal(res.status, 201);
    assert.equal(res.body.bot.label, '郑州门店助手');
  });

  it('机器人名称不可改为空', async () => {
    const u = await createTestUser();
    const bot = await AibotBot.create({ userId: u._id, botId: `named-patch-${Date.now()}`, botSecret: SECRET, label: '门店助手' });
    const res = await api('PATCH', `/api/aibot/bots/${bot._id}`, { token: tokenFor(u), body: { label: '   ' } });
    assert.equal(res.status, 400);
    assert.match(res.body.error, /名称/);
  });

  it('每店告警模式可设置为 private 或 both，null 表示跟随全局', async () => {
    const u = await createTestUser();
    await addHotel(u, 'HOTEL-PREF', '偏好店');
    const binding = await AibotBinding.create({ userId: u._id, hotelId: 'HOTEL-PREF', hotelName: '偏好店' });
    const patch = await api('PATCH', `/api/aibot/bindings/${binding._id}/alert-mode`, { token: tokenFor(u), body: { mode: 'both' } });
    assert.equal(patch.status, 200);
    assert.equal(patch.body.alertMode, 'both');
    const invalid = await api('PATCH', `/api/aibot/bindings/${binding._id}/alert-mode`, { token: tokenFor(u), body: { mode: 'group' } });
    assert.equal(invalid.status, 400);
    const reset = await api('PATCH', `/api/aibot/bindings/${binding._id}/alert-mode`, { token: tokenFor(u), body: { mode: null } });
    assert.equal(reset.status, 200);
    assert.equal(reset.body.alertMode, null);
  });


  it('同账号重复添加同一机器人返回 409', async () => {
    const u = await createTestUser();
    await api('POST', '/api/aibot/bots', { token: tokenFor(u), body: { botId: 'bot-dup-x', botSecret: SECRET, label: '重复测试机器人' } });
    const res = await api('POST', '/api/aibot/bots', { token: tokenFor(u), body: { botId: 'bot-dup-x', botSecret: SECRET, label: '重复测试机器人' } });
    assert.equal(res.status, 409);
  });

  it('B2 套餐门控：免费档不可自建机器人(403 wecom_bot_limit_reached)', async () => {
    const u = await createTestUser({ plan: 'free', planExpiry: null });
    const res = await api('POST', '/api/aibot/bots', {
      token: tokenFor(u),
      body: { botId: `free-bot-${Date.now()}`, botSecret: SECRET, label: '免费档机器人' },
    });
    assert.equal(res.status, 403);
    assert.equal(res.body.code, 'wecom_bot_limit_reached');
  });

  it('B2 套餐门控：免费档不可新建群绑定(403 group_notify_not_enabled)', async () => {
    const u = await createTestUser({ plan: 'free', planExpiry: null });
    const res = await api('POST', '/api/aibot/bindings', { token: tokenFor(u), body: { hotelId: 'HOTEL-FREE-GATE' } });
    assert.equal(res.status, 403);
    assert.equal(res.body.code, 'group_notify_not_enabled');
  });

  it('B2 套餐门控：免费档告警模式锁定私聊,切换 both 被拒(403)', async () => {
    const u = await createTestUser({ plan: 'free', planExpiry: null });
    const res = await api('PATCH', '/api/aibot/alert-mode', { token: tokenFor(u), body: { mode: 'both' } });
    assert.equal(res.status, 403);
    assert.equal(res.body.code, 'group_notify_not_enabled');
  });

  it('B2 套餐门控：过期 pro 按免费档结算,不可新建群绑定(403)', async () => {
    const u = await createTestUser({ plan: 'pro', planExpiry: new Date('2020-01-01') });
    const res = await api('POST', '/api/aibot/bindings', { token: tokenFor(u), body: { hotelId: 'HOTEL-EXPIRED-GATE' } });
    assert.equal(res.status, 403);
    assert.equal(res.body.code, 'group_notify_not_enabled');
  });

  it('绑定列表暴露逐店策略和机器人名称', async () => {
    const u = await createTestUser();
    await addHotel(u, 'HOTEL-NAMED', '具名门店');
    const bot = await AibotBot.create({ userId: u._id, botId: `bound-name-${Date.now()}`, botSecret: SECRET, label: '门店助手' });
    await AibotBinding.create({ userId: u._id, hotelId: 'HOTEL-NAMED', hotelName: '具名门店', botRef: bot._id, alertMode: 'both' });
    const res = await api('GET', '/api/aibot/bindings', { token: tokenFor(u) });
    const row = res.body.hotels.find((hotel) => hotel.hotelId === 'HOTEL-NAMED');
    assert.equal(row.binding.alertMode, 'both');
    assert.equal(row.binding.botLabel, '门店助手');
  });

  it('GET /bindings:返回「我的酒店 × 绑定状态」合并列表', async () => {
    const u = await createTestUser();
    await addHotel(u, 'HOTEL-A1', '汉庭·甲店');
    await addHotel(u, 'HOTEL-A2', '汉庭·乙店');
    const res = await api('GET', '/api/aibot/bindings', { token: tokenFor(u) });
    assert.equal(res.status, 200);
    assert.equal(res.body.hotels.length, 2);
    assert.deepEqual(res.body.hotels.map((h) => h.hotelName), ['汉庭·甲店', '汉庭·乙店']);
    assert.equal(res.body.hotels[0].binding, null);
    assert.equal(res.body.bots.length, 0);
  });

  it('创建绑定:无自己机器人且无共享机器人时 400(暂无可用机器人)', async () => {
    const u = await createTestUser();
    await addHotel(u, 'HOTEL-NOBOT', '无机器人店');
    const res = await api('POST', '/api/aibot/bindings', { token: tokenFor(u), body: { hotelId: 'HOTEL-NOBOT' } });
    assert.equal(res.status, 400);
    assert.match(res.body.error, /暂无可用机器人/);
  });

  it('创建绑定:成功返回一次性口令 + pending 状态 + 引导话术', async () => {
    const u = await createTestUser();
    await addHotel(u, 'HOTEL-B1', '汉庭·绑定店');
    await api('POST', '/api/aibot/bots', { token: tokenFor(u), body: { botId: 'bot-bind-1', botSecret: SECRET, label: '绑定测试机器人' } });
    const res = await api('POST', '/api/aibot/bindings', { token: tokenFor(u), body: { hotelId: 'HOTEL-B1' } });
    assert.equal(res.status, 201);
    assert.match(res.body.code, /^HR-[A-Z0-9]{6}$/);
    assert.match(res.body.guide, /@绑定测试机器人 绑定 HR-/);
    assert.equal(res.body.binding.status, 'pending');
    assert.equal(res.body.binding.botLabel, '绑定测试机器人');
    assert.equal(res.body.binding.hotelName, '汉庭·绑定店');
    assert.equal(res.body.binding.codeAlive, true);
    // 口令只以哈希入库,明文不外泄
    const dbB = await AibotBinding.findOne({ hotelId: 'HOTEL-B1' }).select('+bindingCodeHash');
    assert.ok(dbB.bindingCodeHash);
    assert.notEqual(dbB.bindingCodeHash, res.body.code);
    assert.equal(dbB.bindingCodeHash, hashBindingCode(res.body.code));
    // 列表接口不再回显明文口令
    const list = await api('GET', '/api/aibot/bindings', { token: tokenFor(u) });
    assert.ok(!JSON.stringify(list.body).includes(res.body.code), '列表不得回显口令明文');
  });

  it('创建绑定:酒店不在我的监控列表 → 400', async () => {
    const u = await createTestUser();
    await api('POST', '/api/aibot/bots', { token: tokenFor(u), body: { botId: 'bot-b2', botSecret: SECRET, label: '归属测试机器人' } });
    const res = await api('POST', '/api/aibot/bindings', { token: tokenFor(u), body: { hotelId: 'NOT-MINE' } });
    assert.equal(res.status, 400);
    assert.match(res.body.error, /监控列表/);
  });

  it('一店一绑定:同店重复创建 → 409', async () => {
    const u = await createTestUser();
    await addHotel(u, 'HOTEL-B3', '汉庭·重复店');
    await api('POST', '/api/aibot/bots', { token: tokenFor(u), body: { botId: 'bot-b3', botSecret: SECRET, label: '重复绑定测试机器人' } });
    await api('POST', '/api/aibot/bindings', { token: tokenFor(u), body: { hotelId: 'HOTEL-B3' } });
    const res = await api('POST', '/api/aibot/bindings', { token: tokenFor(u), body: { hotelId: 'HOTEL-B3' } });
    assert.equal(res.status, 409);
  });

  it('重新生成口令:旧口令失效、新口令可用(仅 pending)', async () => {
    const u = await createTestUser();
    await addHotel(u, 'HOTEL-C1', '汉庭·换口令店');
    await api('POST', '/api/aibot/bots', { token: tokenFor(u), body: { botId: 'bot-c1', botSecret: SECRET, label: '换口令测试机器人' } });
    const created = await api('POST', '/api/aibot/bindings', { token: tokenFor(u), body: { hotelId: 'HOTEL-C1' } });
    const oldCode = created.body.code;
    const regen = await api('POST', `/api/aibot/bindings/${created.body.binding.id}/code`, { token: tokenFor(u) });
    assert.equal(regen.status, 200);
    assert.match(regen.body.code, /^HR-[A-Z0-9]{6}$/);
    assert.match(regen.body.guide, /@换口令测试机器人 绑定 HR-/);
    assert.notEqual(regen.body.code, oldCode, '必须换新口令');
    const dbB = await AibotBinding.findOne({ hotelId: 'HOTEL-C1' }).select('+bindingCodeHash');
    assert.equal(dbB.bindingCodeHash, hashBindingCode(regen.body.code));
    assert.notEqual(dbB.bindingCodeHash, hashBindingCode(oldCode), '旧口令必须失效');
  });

  it('群已激活(active)时不允许重新生成口令 → 400', async () => {
    const u = await createTestUser();
    await addHotel(u, 'HOTEL-C2', '汉庭·已激活店');
    await api('POST', '/api/aibot/bots', { token: tokenFor(u), body: { botId: 'bot-c2', botSecret: SECRET, label: '激活测试机器人' } });
    const created = await api('POST', '/api/aibot/bindings', { token: tokenFor(u), body: { hotelId: 'HOTEL-C2' } });
    await AibotBinding.updateOne(
      { _id: created.body.binding.id },
      { $set: { status: 'active', chatid: 'CHAT-C2', activatedAt: new Date() } },
    );
    const res = await api('POST', `/api/aibot/bindings/${created.body.binding.id}/code`, { token: tokenFor(u) });
    assert.equal(res.status, 400);
  });

  it('解绑:删除绑定记录', async () => {
    const u = await createTestUser();
    await addHotel(u, 'HOTEL-D1', '汉庭·解绑店');
    await api('POST', '/api/aibot/bots', { token: tokenFor(u), body: { botId: 'bot-d1', botSecret: SECRET, label: '解绑测试机器人' } });
    const created = await api('POST', '/api/aibot/bindings', { token: tokenFor(u), body: { hotelId: 'HOTEL-D1' } });
    const res = await api('DELETE', `/api/aibot/bindings/${created.body.binding.id}`, { token: tokenFor(u) });
    assert.equal(res.status, 200);
    assert.equal(await AibotBinding.countDocuments({ hotelId: 'HOTEL-D1' }), 0);
  });

  it('删除机器人:仍被绑定使用时 409;解绑后可以删', async () => {
    const u = await createTestUser();
    await addHotel(u, 'HOTEL-D2', '汉庭·删机器人店');
    const botRes = await api('POST', '/api/aibot/bots', { token: tokenFor(u), body: { botId: 'bot-d2', botSecret: SECRET, label: '删除测试机器人' } });
    const created = await api('POST', '/api/aibot/bindings', { token: tokenFor(u), body: { hotelId: 'HOTEL-D2' } });
    const blocked = await api('DELETE', `/api/aibot/bots/${botRes.body.bot.id}`, { token: tokenFor(u) });
    assert.equal(blocked.status, 409);
    await api('DELETE', `/api/aibot/bindings/${created.body.binding.id}`, { token: tokenFor(u) });
    const ok = await api('DELETE', `/api/aibot/bots/${botRes.body.bot.id}`, { token: tokenFor(u) });
    assert.equal(ok.status, 200);
  });

  it('跨账号隔离:看不到也动不了别人的机器人与绑定', async () => {
    const a = await createTestUser();
    const b = await createTestUser();
    await addHotel(a, 'HOTEL-ISO-A', 'A 的店');
    const botA = await api('POST', '/api/aibot/bots', { token: tokenFor(a), body: { botId: 'bot-iso-a', botSecret: SECRET, label: '隔离测试机器人' } });
    const bindA = await api('POST', '/api/aibot/bindings', { token: tokenFor(a), body: { hotelId: 'HOTEL-ISO-A' } });

    // B 的列表里没有 A 的任何东西
    const listB = await api('GET', '/api/aibot/bindings', { token: tokenFor(b) });
    assert.equal(listB.status, 200);
    assert.equal(listB.body.hotels.length, 0);
    assert.equal(listB.body.bots.length, 0);

    // B 不能删 A 的绑定/机器人(绑定按 userId 查不到 → 404;机器人全局可查但无权 → 403)
    assert.equal((await api('DELETE', `/api/aibot/bindings/${bindA.body.binding.id}`, { token: tokenFor(b) })).status, 404);
    assert.equal((await api('DELETE', `/api/aibot/bots/${botA.body.bot.id}`, { token: tokenFor(b) })).status, 403);
    assert.equal(
      (await api('POST', `/api/aibot/bindings/${bindA.body.binding.id}/code`, { token: tokenFor(b) })).status,
      404,
    );
  });

  it('机器人配置接口拒绝旧 pushChannel 字段', async () => {
    const u = await createTestUser();
    const res = await api('PATCH', '/api/auth/me/notification-config', {
      token: tokenFor(u), body: { pushChannel: 'telegram' },
    });
    assert.equal(res.status, 400);
  });

  it('webhook 设置:支持完整地址/裸 key;非法格式 400', async () => {
    const u = await createTestUser();
    await addHotel(u, 'HOTEL-WH', '汉庭·webhook店');
    await api('POST', '/api/aibot/bots', { token: tokenFor(u), body: { botId: 'bot-wh', botSecret: SECRET, label: 'Webhook测试机器人' } });
    const created = await api('POST', '/api/aibot/bindings', { token: tokenFor(u), body: { hotelId: 'HOTEL-WH' } });
    const id = created.body.binding.id;

    // 完整地址(归一化后只存 key)
    const byUrl = await api('PATCH', `/api/aibot/bindings/${id}/webhook`, {
      token: tokenFor(u),
      body: { webhookKey: 'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=693a91f6-1111-2222-3333-444455556666' },
    });
    assert.equal(byUrl.status, 200);
    assert.equal(byUrl.body.binding.webhookKeyBound, true);
    assert.match(byUrl.body.binding.webhookKeyMasked, /\*\*/);
    const dbByUrl = await AibotBinding.findById(id).select('+webhookKey');
    assert.equal(dbByUrl.webhookKey, '693a91f6-1111-2222-3333-444455556666', '完整地址应归一化存 key');

    // 裸 key 更新
    const byKey = await api('PATCH', `/api/aibot/bindings/${id}/webhook`, {
      token: tokenFor(u), body: { webhookKey: '693a91f6-9999-8888-7777-666655554444' },
    });
    assert.equal(byKey.status, 200);
    const dbByKey = await AibotBinding.findById(id).select('+webhookKey');
    assert.equal(dbByKey.webhookKey, '693a91f6-9999-8888-7777-666655554444');

    // 非法格式 → 400,原值不变
    const bad = await api('PATCH', `/api/aibot/bindings/${id}/webhook`, {
      token: tokenFor(u), body: { webhookKey: 'not-a-valid-key' },
    });
    assert.equal(bad.status, 400);
    const dbAfterBad = await AibotBinding.findById(id).select('+webhookKey');
    assert.equal(dbAfterBad.webhookKey, '693a91f6-9999-8888-7777-666655554444', '非法输入不得破坏原值');
  });

  it('保存群 webhook 不影响已废弃的用户级通道字段', async () => {
    const u = await createTestUser();
    await addHotel(u, 'HOTEL-KEEP', '汉庭·保持通道店');
    await api('POST', '/api/aibot/bots', { token: tokenFor(u), body: { botId: 'bot-keep', botSecret: SECRET, label: '通道测试机器人' } });
    const created = await api('POST', '/api/aibot/bindings', { token: tokenFor(u), body: { hotelId: 'HOTEL-KEEP' } });
    const res = await api('PATCH', `/api/aibot/bindings/${created.body.binding.id}/webhook`, {
      token: tokenFor(u), body: { webhookKey: '693a91f6-1111-2222-3333-444455556666' },
    });
    assert.equal(res.status, 200);
    const owner = await User.findById(u._id);
    assert.equal(owner.pushChannel, undefined, '新通道不应依赖已废弃字段');
  });

  it('webhook 连通性测试:已配置发给该群;未配置 400;失效 502', async () => {
    const u = await createTestUser();
    await addHotel(u, 'HOTEL-WHT', '汉庭·测试发送店');
    await api('POST', '/api/aibot/bots', { token: tokenFor(u), body: { botId: 'bot-wht', botSecret: SECRET, label: '发送测试机器人' } });
    const created = await api('POST', '/api/aibot/bindings', { token: tokenFor(u), body: { hotelId: 'HOTEL-WHT' } });
    const id = created.body.binding.id;

    // 未配置 webhook → 400
    const none = await api('POST', `/api/aibot/bindings/${id}/webhook/test`, { token: tokenFor(u) });
    assert.equal(none.status, 400);
    assert.match(none.body.error, /尚未配置群 Webhook/);

    // 配好后点测试:验证真的向该群发了一条带门店名的测试消息
    resetWecomBotRateStateForTest();
    const sent = [];
    setWecomBotFetchForTest(async (url, init) => {
      sent.push({ url, body: JSON.parse(init.body) });
      return { ok: true, status: 200, json: async () => ({ errcode: 0, errmsg: 'ok' }) };
    });
    try {
      await api('PATCH', `/api/aibot/bindings/${id}/webhook`, {
        token: tokenFor(u), body: { webhookKey: '693a91f6-1111-2222-3333-444455556666' },
      });
      const ok = await api('POST', `/api/aibot/bindings/${id}/webhook/test`, { token: tokenFor(u) });
      assert.equal(ok.status, 200);
      assert.equal(ok.body.ok, true);
      assert.equal(sent.length, 1, '应真的发出一条测试消息');
      assert.ok(String(sent[0].url).includes('693a91f6-1111'), '必须发给该绑定群的 key');
      assert.match(sent[0].body.text.content, /汉庭·测试发送店/, '测试消息应带门店名,便于群里辨识');
      assert.match(sent[0].body.text.content, /@「发送测试机器人」/, '测试消息应提示该绑定机器人的准确名称');

      // key 失效(errcode 9499) → 502 + 针对性文案
      setWecomBotFetchForTest(async () => ({
        ok: true, status: 200, json: async () => ({ errcode: 9499, errmsg: 'invalid webhook url' }),
      }));
      const invalid = await api('POST', `/api/aibot/bindings/${id}/webhook/test`, { token: tokenFor(u) });
      assert.equal(invalid.status, 502);
      assert.match(invalid.body.error, /失效/);
    } finally {
      setWecomBotFetchForTest(null);
    }

    // 别人的绑定不能测(防串扰)
    const other = await createTestUser();
    assert.equal((await api('POST', `/api/aibot/bindings/${id}/webhook/test`, { token: tokenFor(other) })).status, 404);
  });

  it('跨账号重复添加同一 botId → 409(全局唯一,防双连接互踢)', async () => {
    const a = await createTestUser();
    const b = await createTestUser();
    await api('POST', '/api/aibot/bots', { token: tokenFor(a), body: { botId: 'bot-global-1', botSecret: SECRET, label: '全局测试机器人' } });
    const res = await api('POST', '/api/aibot/bots', { token: tokenFor(b), body: { botId: 'bot-global-1', botSecret: SECRET, label: '全局测试机器人' } });
    assert.equal(res.status, 409);
    assert.match(res.body.error, /已被其他账号添加/);
    assert.equal(await AibotBot.countDocuments({ botId: 'bot-global-1' }), 1);
  });

  it('共享机器人:仅超管可建;普通用户建 → 403', async () => {
    const normal = await createTestUser();
    const res = await api('POST', '/api/aibot/bots', {
      token: tokenFor(normal), body: { botId: 'bot-shared-forbidden', botSecret: SECRET, label: '共享权限测试机器人', shared: true },
    });
    assert.equal(res.status, 403);
    assert.match(res.body.error, /仅管理员/);
    assert.equal(await AibotBot.countDocuments({ botId: 'bot-shared-forbidden' }), 0);
  });

  it('共享机器人:超管建成后全员可见可用,管理权仅限超管/创建者', async () => {
    const admin = await createTestUser({ role: 'super_admin' });
    const member = await createTestUser();
    const created = await api('POST', '/api/aibot/bots', {
      token: tokenFor(admin), body: { botId: 'bot-shared-org', botSecret: SECRET, label: '组织共享机器人', shared: true },
    });
    assert.equal(created.status, 201);
    assert.equal(created.body.bot.shared, true);
    assert.equal(created.body.bot.canManage, true, '创建者可管理');

    // 成员视角:GET /bots 可见(共享区块),不可管理
    const botsOfMember = await api('GET', '/api/aibot/bots', { token: tokenFor(member) });
    const sharedInView = botsOfMember.body.bots.find((b) => b.id === created.body.bot.id);
    assert.ok(sharedInView, '共享机器人对成员可见');
    assert.equal(sharedInView.shared, true);
    assert.equal(sharedInView.canManage, false, '普通成员不可管理共享机器人');

    // 成员视角:GET /bindings 返回 hasSharedBot=true
    await addHotel(member, 'HOTEL-SHARED-M', '汉庭·共享验证店');
    const listRes = await api('GET', '/api/aibot/bindings', { token: tokenFor(member) });
    assert.equal(listRes.body.hasSharedBot, true);
    assert.ok(listRes.body.bots.some((b) => b.id === created.body.bot.id));

    // 成员无自己的机器人也能创建绑定:botRef 回退到共享机器人
    const bindRes = await api('POST', '/api/aibot/bindings', { token: tokenFor(member), body: { hotelId: 'HOTEL-SHARED-M' } });
    assert.equal(bindRes.status, 201, '有共享机器人时,无自己的机器人也应可建绑定');
    const dbBind = await AibotBinding.findOne({ hotelId: 'HOTEL-SHARED-M' });
    assert.equal(String(dbBind.botRef), String(created.body.bot.id), 'botRef 应回退到共享机器人');

    // 成员不可改/删共享机器人 → 403;超管可改
    assert.equal((await api('PATCH', `/api/aibot/bots/${created.body.bot.id}`, {
      token: tokenFor(member), body: { label: '改你的' },
    })).status, 403);
    assert.equal((await api('DELETE', `/api/aibot/bots/${created.body.bot.id}`, { token: tokenFor(member) })).status, 403);
    const adminPatch = await api('PATCH', `/api/aibot/bots/${created.body.bot.id}`, {
      token: tokenFor(admin), body: { label: '组织共享机器人改名' },
    });
    assert.equal(adminPatch.status, 200);
    assert.equal(adminPatch.body.bot.label, '组织共享机器人改名');

    // 删除拦截:有绑定在用(成员的绑定) → 409;解绑后可删
    const blocked = await api('DELETE', `/api/aibot/bots/${created.body.bot.id}`, { token: tokenFor(admin) });
    assert.equal(blocked.status, 409, '共享机器人有绑定在用不得删');
    await api('DELETE', `/api/aibot/bindings/${bindRes.body.binding.id}`, { token: tokenFor(member) });
    assert.equal((await api('DELETE', `/api/aibot/bots/${created.body.bot.id}`, { token: tokenFor(admin) })).status, 200);
  });

  it('GET /api/aibot/alert-mode 默认 private，兼容旧 group 为 both', async () => {
    const u = await createTestUser();
    assert.equal((await api('GET', '/api/aibot/alert-mode', { token: tokenFor(u) })).body.mode, 'private');
    await User.updateOne({ _id: u._id }, { $set: { alertPushMode: 'group' } });
    assert.equal((await api('GET', '/api/aibot/alert-mode', { token: tokenFor(u) })).body.mode, 'both');
  });

  it('告警默认模式 PATCH 只接受 private 或 both', async () => {
    const user = await createTestUser();
    const get = await api('GET', '/api/aibot/alert-mode', { token: tokenFor(user) });
    assert.equal(get.status, 200);
    assert.equal(get.body.mode, 'private');
    const patch = await api('PATCH', '/api/aibot/alert-mode', { token: tokenFor(user), body: { mode: 'both' } });
    assert.equal(patch.status, 200);
    assert.equal((await api('GET', '/api/aibot/alert-mode', { token: tokenFor(user) })).body.mode, 'both');
    assert.equal((await api('PATCH', '/api/aibot/alert-mode', { token: tokenFor(user), body: { mode: 'single' } })).status, 400);
  });

  describe('POST /bindings 可交互选机（R1 own > R2 组织组 > R3 shared）', () => {
    it('R1+R2 并存：自有排在组机器人前，但组机器人仍可交互（优先级≠排斥）', async () => {
      const user = await createTestUser();
      await addHotel(user, 'H-R1', '选机测试·R1');
      const ownBot = await AibotBot.create({ botId: 'own-r1', botSecret: SECRET, userId: user._id, status: 'active', label: 'R1自有' });
      const owner = await createTestUser();
      const groupBot = await AibotBot.create({ botId: 'grp-r1', botSecret: SECRET, userId: owner._id, status: 'active', label: 'R1组内' });
      await UserGroup.create({ name: '组织R1', botRef: groupBot._id, userIds: [user._id], createdBy: user._id });

      // 显式指定组机器人：落在可交互集合内 → 允许（组机器人本就是给组内成员共用的）
      const res = await api('POST', '/api/aibot/bindings', {
        token: tokenFor(user), body: { hotelId: 'H-R1', botId: String(groupBot._id) },
      });
      assert.equal(res.status, 201, 'R2 组机器人对组内成员始终可交互');
      const b = await AibotBinding.findOne({ userId: user._id, hotelId: 'H-R1' }).lean();
      assert.equal(String(b.botRef), String(groupBot._id), '显式指定应被采用（不因有自有机器人而拒绝）');
      assert.notEqual(String(b.botRef), String(ownBot._id));
    });

    it('R2：无自有、在组织组内 → 组机器人可显式指定', async () => {
      const user = await createTestUser();
      await addHotel(user, 'H-R2', '选机测试·R2');
      const owner = await createTestUser();
      const groupBot = await AibotBot.create({ botId: 'grp-r2', botSecret: SECRET, userId: owner._id, status: 'active', label: 'R2组内' });
      await UserGroup.create({ name: '组织R2', botRef: groupBot._id, userIds: [user._id], createdBy: user._id });

      const res = await api('POST', '/api/aibot/bindings', {
        token: tokenFor(user), body: { hotelId: 'H-R2', botId: String(groupBot._id), chatid: 'chat-r2' },
      });
      assert.equal(res.status, 201);
      const b = await AibotBinding.findOne({ userId: user._id, hotelId: 'H-R2' }).lean();
      assert.equal(String(b.botRef), String(groupBot._id));
    });

    it('R3：无自有、不在任何组 → 仅 shared 可用，他人非共享机器人 → 400', async () => {
      const user = await createTestUser();
      await addHotel(user, 'H-R3', '选机测试·R3');
      const owner = await createTestUser();
      const sharedBot = await AibotBot.create({ botId: 'shr-r3', botSecret: SECRET, userId: owner._id, shared: true, status: 'active', label: 'R3共享' });
      const otherBot = await AibotBot.create({ botId: 'oth-r3', botSecret: SECRET, userId: owner._id, status: 'active', label: 'R3其他' });

      const bad = await api('POST', '/api/aibot/bindings', {
        token: tokenFor(user), body: { hotelId: 'H-R3', botId: String(otherBot._id) },
      });
      assert.equal(bad.status, 400, '他人非共享机器人不可交互');

      const ok = await api('POST', '/api/aibot/bindings', {
        token: tokenFor(user), body: { hotelId: 'H-R3', botId: String(sharedBot._id) },
      });
      assert.equal(ok.status, 201, 'shared 兜底可用');
    });

    it('R3 边界：有自有机器人时，shared 不再兜底（指定 shared → 400）', async () => {
      const user = await createTestUser();
      await addHotel(user, 'H-R3B', '选机测试·R3边界');
      const owner = await createTestUser();
      const sharedBot = await AibotBot.create({ botId: 'shr-r3b', botSecret: SECRET, userId: owner._id, shared: true, status: 'active', label: 'R3边界共享' });
      await AibotBot.create({ botId: 'own-r3b', botSecret: SECRET, userId: user._id, status: 'active', label: 'R3边界自有' });

      const res = await api('POST', '/api/aibot/bindings', {
        token: tokenFor(user), body: { hotelId: 'H-R3B', botId: String(sharedBot._id) },
      });
      assert.equal(res.status, 400, 'R1 存在时 shared 不参与交互集合');
    });

    it('自动选机：own > group > shared（不传 botId 时选 own）', async () => {
      const user = await createTestUser();
      await addHotel(user, 'H-AUTO', '选机测试·自动');
      const owner = await createTestUser();
      const sharedBot = await AibotBot.create({ botId: 'shr-auto', botSecret: SECRET, userId: owner._id, shared: true, status: 'active', label: '自动共享' });
      const groupBot = await AibotBot.create({ botId: 'grp-auto', botSecret: SECRET, userId: owner._id, status: 'active', label: '自动组内' });
      await UserGroup.create({ name: '组织AUTO', botRef: groupBot._id, userIds: [user._id], createdBy: user._id });
      const ownBot = await AibotBot.create({ botId: 'own-auto', botSecret: SECRET, userId: user._id, status: 'active', label: '自动自有' });

      const res = await api('POST', '/api/aibot/bindings', {
        token: tokenFor(user), body: { hotelId: 'H-AUTO', chatid: 'c-auto' },
      });
      assert.equal(res.status, 201);
      const binding = await AibotBinding.findOne({ userId: user._id, hotelId: 'H-AUTO' }).lean();
      assert.equal(String(binding.botRef), String(ownBot._id), '自动选机应选自有机器人');
      assert.notEqual(String(binding.botRef), String(sharedBot._id));
      assert.notEqual(String(binding.botRef), String(groupBot._id));
    });
  });

  describe('GET /identity/bots + POST /identity/code 安全视图', () => {
    it('identity/bots 仅返回可交互机器人的安全视图，不泄漏原始凭证', async () => {
      const user = await createTestUser();
      const bot = await AibotBot.create({ botId: 'raw-identity-secret', botSecret: SECRET, userId: user._id, status: 'active', label: '身份测试机器人' });
      const res = await api('GET', '/api/aibot/identity/bots', { token: tokenFor(user) });
      assert.equal(res.status, 200);
      assert.ok(Array.isArray(res.body.bots));
      const row = res.body.bots.find((b) => b.id === String(bot._id));
      assert.ok(row, '应包含自有机器人');
      assert.equal(row.botId, undefined, '不得返回原始 botId');
      assert.equal(row.botSecret, undefined, '不得返回 botSecret');
      assert.ok(row.botIdMasked, '安全视图应提供脱敏 botId');
    });

    it('identity/code 使用可交互机器人的 Mongo _id 生成口令', async () => {
      const user = await createTestUser();
      const bot = await AibotBot.create({ botId: 'raw-identity-code', botSecret: SECRET, userId: user._id, status: 'active', label: '身份口令机器人' });
      const res = await api('POST', '/api/aibot/identity/code', {
        token: tokenFor(user), body: { id: String(bot._id) },
      });
      assert.equal(res.status, 200);
      assert.ok(res.body.code);
      assert.ok(res.body.expireAt);
      const identity = await AibotIdentity.findOne({ userId: user._id, botRef: bot._id })
        .select('+identityCodeHash +identityCodeExpireAt');
      assert.ok(identity, '应创建 pending identity');
      assert.equal(identity.status, 'pending');
      assert.notEqual(identity.identityCodeHash, res.body.code, '数据库只存口令哈希');
    });

    it('identity/code 不传 id 时自动选第一台可交互机器人', async () => {
      const user = await createTestUser();
      const bot = await AibotBot.create({ botId: 'raw-identity-auto', botSecret: SECRET, userId: user._id, status: 'active', label: '自动配对机器人' });
      const res = await api('POST', '/api/aibot/identity/code', { token: tokenFor(user), body: {} });
      assert.equal(res.status, 200);
      const identity = await AibotIdentity.findOne({ userId: user._id, botRef: bot._id });
      assert.ok(identity);
    });

    it('identity/code 拒绝用户不可交互的他人机器人', async () => {
      const user = await createTestUser();
      const owner = await createTestUser();
      const bot = await AibotBot.create({ botId: 'raw-identity-other', botSecret: SECRET, userId: owner._id, status: 'active', label: '外部身份机器人' });
      const res = await api('POST', '/api/aibot/identity/code', {
        token: tokenFor(user), body: { id: String(bot._id) },
      });
      assert.equal(res.status, 404);
      assert.equal(await AibotIdentity.countDocuments({ userId: user._id }), 0);
    });

    it('identity/code 无可交互机器人返回 400', async () => {
      const user = await createTestUser();
      // 前置路由用例已创建 shared 机器人；本用例临时停用测试库中的 shared 候选以构造空集合。
      await AibotBot.updateMany({ shared: true, status: 'active' }, { $set: { status: 'invalid' } });
      const res = await api('POST', '/api/aibot/identity/code', { token: tokenFor(user), body: {} });
      assert.equal(res.status, 400);
    });

    it('identity/code 保持 active 身份防重配对的 409 语义', async () => {
      const user = await createTestUser();
      const bot = await AibotBot.create({ botId: 'raw-identity-active', botSecret: SECRET, userId: user._id, status: 'active', label: '已配对机器人' });
      await AibotIdentity.create({ userId: user._id, botRef: bot._id, wecomUserid: 'wx-user', status: 'active' });
      const res = await api('POST', '/api/aibot/identity/code', {
        token: tokenFor(user), body: { id: String(bot._id) },
      });
      assert.equal(res.status, 409);
    });

    it('identity/code 支持 platform: feishu 生成口令并返回 applink 唤起链接', async () => {
      const user = await createTestUser();
      const FeishuApp = (await import('../src/models/FeishuApp.mjs')).default;
      const app = await FeishuApp.create({
        userId: user._id,
        appId: 'cli_fs_route_test',
        appSecret: 'sec_route_test',
        name: '飞书助手测试',
        status: 'active',
      });

      const res = await api('POST', '/api/aibot/identity/code', {
        token: tokenFor(user),
        body: { platform: 'feishu', appId: app.appId },
      });

      assert.equal(res.status, 200);
      assert.ok(res.body.code);
      assert.equal(res.body.platform, 'feishu');
      assert.match(res.body.applink, /applink\.feishu\.cn/);
      assert.match(res.body.applink, /cli_fs_route_test/);

      // 再次为同一用户生成飞书口令：更新哈希而非 409 冲突
      const resDup = await api('POST', '/api/aibot/identity/code', {
        token: tokenFor(user),
        body: { platform: 'feishu' },
      });
      assert.equal(resDup.status, 200);
      assert.ok(resDup.body.code);

      // 验证 DB 记录
      const ident = await AibotIdentity.findOne({ userId: user._id, platform: 'feishu' });
      assert.ok(ident);
      assert.equal(ident.status, 'pending');

      // 清理
      await FeishuApp.deleteOne({ _id: app._id });
      await AibotIdentity.deleteMany({ userId: user._id, platform: 'feishu' });
    });
  });
});
