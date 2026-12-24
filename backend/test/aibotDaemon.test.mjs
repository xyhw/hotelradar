import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';

import mongoose from 'mongoose';

// 守护进程接线契约:帧 → 路由 → 回复指令 → WSClient 调用;机器人连接 → 连接池接入。
// 全假连接,不真连企微。
import { createDaemon } from '../src/aibot/daemon.mjs';
import { AibotConnectionPool, createFakeWsClientForTest } from '../src/aibot/connectionPool.mjs';
import AibotBinding from '../src/models/AibotBinding.mjs';
import AibotBot from '../src/models/AibotBot.mjs';
import User from '../src/models/User.mjs';
import { connectTestDb, disconnectTestDb, resetTables } from '../test-support/db.mjs';

function makeFakeClientFactory() {
  const clients = [];
  return {
    clients,
    factory(opts) {
      const c = createFakeWsClientForTest(opts);
      c.replyStreamCalls = [];
      c.replyCalls = [];
      c.replyWelcomeCalls = [];
      c.reply = async (frame, body) => { c.replyCalls.push({ frame, body }); return { errcode: 0 }; };
      c.replyStream = async (frame, streamId, content, finish) => { c.replyStreamCalls.push({ frame, streamId, content, finish }); return { errcode: 0 }; };
      c.replyWelcome = async (frame, body) => { c.replyWelcomeCalls.push({ frame, body }); return { errcode: 0 }; };
      c.sentMessages = [];
      c.sendMessage = async (chatid, body) => { c.sentMessages.push({ chatid, body }); return { errcode: 0, errmsg: 'ok' }; };
      clients.push(c);
      return c;
    },
  };
}

// 等待异步帧处理完成:轮询断言条件成立,避免全量并发时固定 sleep 不足导致 flaky
async function waitFor(pred, { timeoutMs = 3000, intervalMs = 25, what = 'condition' } = {}) {
  const deadline = Date.now() + timeoutMs;
  let lastErr = null;
  while (Date.now() < deadline) {
    try {
      if (await pred()) return;
    } catch (err) { lastErr = err; }
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  if (lastErr) throw lastErr;
  throw new Error(`waitFor 超时(${timeoutMs}ms): ${what}`);
}

function groupFrame(chatid, content, reqId) {
  return {
    body: {
      chatid,
      chattype: 'group',
      from: { userid: 'u1' },
      msgtype: 'text',
      text: { content },
    },
    headers: { req_id: reqId },
  };
}

describe('aibot daemon 接线契约', () => {
  let pool;
  let fx;
  let daemon;
  let userId;

  beforeEach(async () => {
    await connectTestDb();
    await resetTables(['users', 'aibot_bindings', 'aibot_bots', 'scrape_records', 'monitor_lists']);
    userId = new mongoose.Types.ObjectId().toString();
    await User.create({
      _id: userId,
      username: `daemon-user-${Date.now()}`,
      nickname: '守护进程测试用户',
      passwordHash: 'x',
    });
    fx = makeFakeClientFactory();
    pool = new AibotConnectionPool({ clientFactory: fx.factory });
    daemon = createDaemon({ pool });
    await daemon.start();
  });

  afterEach(async () => {
    await daemon?.stop();
    await resetTables(['users', 'aibot_bindings', 'aibot_bots', 'scrape_records', 'monitor_lists']);
    await disconnectTestDb();
  });

  async function createBot(botId, over = {}) {
    return AibotBot.create({ userId, botId, botSecret: 'secret-1', label: over.label || `测试机器人-${botId}`, status: 'active', ...over });
  }

  it('start 时为所有 active 机器人建立连接(与是否已有绑定无关)', async () => {
    await createBot('bot-live');
    await daemon.syncBots();
    assert.equal(pool.has('bot-live'), true);
  });

  it('被踢后能自愈:client 触发 disconnected → alive=false → 下轮 syncBots 重建', async () => {
    await createBot('bot-kicked');
    await daemon.syncBots();
    const first = pool.get('bot-kicked');
    assert.equal(pool.has('bot-kicked'), true);
    // 模拟被踢:SDK 发出 disconnected 事件(存活标记变死)
    first.emitFrame('disconnected');
    // 同密钥但已死:ensure 不得复用,必须重建
    await daemon.syncBots();
    const second = pool.get('bot-kicked');
    assert.notEqual(second, first, '被踢后应重建新连接而不是复用旧 client');
    assert.equal(pool.has('bot-kicked'), true);
    // 重建后新连接 authenticated → 活
    second.emitFrame('authenticated');
    await daemon.syncBots();
    assert.equal(pool.get('bot-kicked'), second, '连接存活时同密钥应复用');
  });

  it('断线事件帧(disconnected_event)回写 lastError 并池移除', async () => {
    await createBot('bot-drop');
    await daemon.syncBots();
    const client = pool.get('bot-drop');
    // 池归一化后事件名为不带前缀的 disconnected_event
    client.emitFrame('event.disconnected_event', { body: { msgtype: 'event' } });
    // 断言必须在同一个轮询条件里:lastError 与池移除是同一次帧处理中的两步,
    // 只等 lastError 会在两者之间抢跑(全量串行时因事件循环负载偶发失败)。
    await waitFor(async () => {
      const b = await AibotBot.findOne({ botId: 'bot-drop' }).lean();
      return String(b?.lastError || '').includes('连接断开') && pool.has('bot-drop') === false;
    }, { what: 'lastError 回写 且 池已移除' });
    const botDoc = await AibotBot.findOne({ botId: 'bot-drop' }).lean();
    assert.match(String(botDoc?.lastError), /连接断开/, '断线应回写 lastError 便于排障');
    assert.equal(pool.has('bot-drop'), false, '断线后应主动从池移除,让下轮 syncBots 立即重建');
  });

  it('进群欢迎:enter_chat 事件走 replyWelcome 而非 replyStream', async () => {
    await createBot('bot-welcome');
    await daemon.syncBots();
    const client = pool.get('bot-welcome');
    client.emitFrame('event.enter_chat', groupFrame('chat-w', ''));
    await waitFor(() => client.replyWelcomeCalls?.length > 0 || client.replyCalls.length > 0, { what: '欢迎回复' });
    // enter_chat 必须走 replyWelcome(企微要求进会话欢迎语接口,普通流式回复会被丢弃)
    assert.equal(client.replyWelcomeCalls?.length, 1, 'enter_chat 应走 replyWelcome');
    assert.equal(client.replyStreamCalls?.length, 0, 'enter_chat 不应走 replyStream');
  });

  it('单聊 enter_chat → 个人版简短引导(不发群指令表)', async () => {
    await createBot('bot-welcome-single');
    await daemon.syncBots();
    const client = pool.get('bot-welcome-single');
    const singleFrame = {
      body: {
        chatid: 'single-w',
        chattype: 'single',
        from: { userid: 'u1' },
        msgtype: 'text',
        text: { content: '' },
      },
      headers: { req_id: 'r-single-w' },
    };
    client.emitFrame('event.enter_chat', singleFrame);
    await waitFor(() => (client.replyWelcomeCalls?.length || 0) > 0, { what: '单聊欢迎语' });
    const text = client.replyWelcomeCalls[0].body?.text?.content || '';
    assert.match(text, /个人版/, '单聊欢迎语带个人版标识');
    assert.match(text, /帮助/, '引导发送「帮助」');
    assert.ok(!/绑定|口令/.test(text), '单聊欢迎语不含群绑定指令(群指令对单聊用户是噪音)');
  });

  it('pending 绑定所在机器人同样建连接(否则群里的绑定指令永远收不到)', async () => {
    const bot = await createBot('bot-pending');
    await AibotBinding.create({
      userId,
      hotelId: 'WYN-PENDING',
      botRef: bot._id,
      status: 'pending',
    });
    await daemon.syncBots();
    assert.equal(pool.has('bot-pending'), true, 'pending 阶段必须已连上,才能收到绑定口令指令');
  });

  it('机器人删除后连接被清理', async () => {
    const bot = await createBot('bot-remove');
    await daemon.syncBots();
    assert.equal(pool.has('bot-remove'), true);
    await AibotBot.deleteOne({ _id: bot._id });
    await daemon.syncBots();
    assert.equal(pool.has('bot-remove'), false, '机器人删除后必须断开连接');
  });

  it('invalid 机器人不建连接;单台连接失败不阻断其它机器人', async () => {
    await createBot('bot-off', { status: 'invalid' });
    const bad = await createBot('bot-bad');
    await createBot('bot-good');
    // 注入单台连接失败(握手失败):应被逐条容错吞掉并写 lastError
    const origEnsure = pool.ensure.bind(pool);
    pool.ensure = async (opts) => {
      if (opts.botId === 'bot-bad') throw new Error('WS handshake failed');
      return origEnsure(opts);
    };
    const r = await daemon.syncBots();
    assert.equal(pool.has('bot-off'), false, 'invalid 机器人绝不建连');
    assert.equal(pool.has('bot-good'), true, '单台失败不得影响其它机器人');
    assert.ok(r.connected >= 1);
    const badDoc = await AibotBot.findById(bad._id);
    assert.match(String(badDoc.lastError), /连接失败/);
  });

  it('收到群消息帧 → 路由 → replyStream 回复(markdown)', async () => {
    const bot = await createBot('bot-2');
    await AibotBinding.create({
      userId,
      hotelId: 'WYN-DAEMON-2',
      botRef: bot._id,
      chatid: 'CHAT-2',
      status: 'active',
    });
    await daemon.syncBots();
    const client = pool.get('bot-2');
    client.emitFrame('message.text', groupFrame('CHAT-2', '@HotelRadar 帮助', 'r1'));
    await waitFor(() => client.replyStreamCalls.length >= 1, { what: '帮助指令回复' });
    const call = client.replyStreamCalls[0];
    // 帮助菜单应列出可用指令(断言菜单结构而非固定词,避免文案微调就破)
    assert.match(call.content, /HotelRadar 机器人/);
    assert.match(call.content, /价格/);
    assert.equal(call.finish, true);
  });

  it('绑定指令:口令校验通过 → 激活 + 回复确认(口令单次消费)', async () => {
    const { hashBindingCode } = await import('../src/aibot/bindingCode.mjs');
    const bot = await createBot('bot-3');
    await AibotBinding.create({
      userId,
      hotelId: 'WYN-DAEMON-3',
      hotelName: '汉庭·守护进程测试店',
      botRef: bot._id,
      status: 'pending',
      chatid: '',
      bindingCodeHash: hashBindingCode('HR-AB12CD'),
      bindingCodeExpireAt: new Date(Date.now() + 15 * 60_000),
    });
    await daemon.syncBots();
    const client = pool.get('bot-3');
    assert.ok(client, 'pending 绑定的机器人必须已连上');
    client.emitFrame('message.text', groupFrame('CHAT-NEW', '@HotelRadar 绑定 HR-AB12CD', 'r2'));
    await waitFor(async () => {
      const b = await AibotBinding.findOne({ hotelId: 'WYN-DAEMON-3' }).select('+bindingCodeHash');
      return b?.status === 'active';
    }, { what: '绑定激活落库' });
    const b = await AibotBinding.findOne({ hotelId: 'WYN-DAEMON-3' }).select('+bindingCodeHash');
    assert.equal(b.chatid, 'CHAT-NEW');
    assert.equal(b.bindingCodeHash, '', '激活后口令必须单次消费清空');
    await waitFor(() => client.replyStreamCalls.length >= 1, { what: '绑定确认回复' });
    assert.match(client.replyStreamCalls[0].content, /汉庭·守护进程测试店/);
  });

  it('口令归属校验:别人的机器人用该口令绑定被拒绝(防串台)', async () => {
    const { hashBindingCode } = await import('../src/aibot/bindingCode.mjs');
    // 口令的绑定挂在账号 A 的机器人 bot-ownera 上;但群里 @ 的是账号 B 的机器人
    const userA = new mongoose.Types.ObjectId().toString();
    const botA = await createBot('bot-ownera', { userId: userA });
    await AibotBinding.create({
      userId: userA,
      hotelId: 'WYN-OWNER-A',
      hotelName: '账号A的店',
      botRef: botA._id,
      status: 'pending',
      bindingCodeHash: hashBindingCode('HR-OWNER1'),
      bindingCodeExpireAt: new Date(Date.now() + 15 * 60_000),
    });
    await createBot('bot-ownerb'); // createBot 用本测试的 userId(账号 B)
    await daemon.syncBots();
    const client = pool.get('bot-ownerb');
    client.emitFrame('message.text', groupFrame('CHAT-B', '@HotelRadar 绑定 HR-OWNER1', 'r-owner'));
    await waitFor(() => client.replyStreamCalls.length >= 1, { what: '归属校验回复' });
    assert.match(client.replyStreamCalls[0].content, /不匹配/);
    const b = await AibotBinding.findOne({ hotelId: 'WYN-OWNER-A' });
    assert.equal(b.status, 'pending', '归属不匹配不得激活');
    assert.equal(b.chatid, '', '归属不匹配不得写入 chatid');
    // 用对了机器人(bot-ownera)则正常激活
    const clientA = pool.get('bot-ownera');
    clientA.emitFrame('message.text', groupFrame('CHAT-A2', '@HotelRadar 绑定 HR-OWNER1', 'r-owner-2'));
    await waitFor(async () => {
      const bb = await AibotBinding.findOne({ hotelId: 'WYN-OWNER-A' });
      return bb?.status === 'active';
    }, { what: '正确机器人激活' });
  });

  it('共享机器人:别的账号的口令在自己机器人上也能激活(多账号共用一台)', async () => {
    const { hashBindingCode } = await import('../src/aibot/bindingCode.mjs');
    // 场景:超管建了一台 shared 机器人;账号 A 的口令绑定 botRef 指向这台 shared 机器人
    const adminId = new mongoose.Types.ObjectId().toString();
    const userA = new mongoose.Types.ObjectId().toString();
    const sharedBot = await createBot('bot-shared', { userId: adminId, shared: true });
    await AibotBinding.create({
      userId: userA,
      hotelId: 'WYN-SHARED-A',
      hotelName: '账号A的店(共享机器人)',
      botRef: sharedBot._id,
      status: 'pending',
      bindingCodeHash: hashBindingCode('HR-SHARED'),
      bindingCodeExpireAt: new Date(Date.now() + 15 * 60_000),
    });
    await daemon.syncBots();
    const client = pool.get('bot-shared');
    assert.ok(client, 'shared 机器人必须建连');
    client.emitFrame('message.text', groupFrame('CHAT-SHARED', '@HotelRadar 绑定 HR-SHARED', 'r-shared'));
    await waitFor(async () => {
      const b = await AibotBinding.findOne({ hotelId: 'WYN-SHARED-A' });
      return b?.status === 'active';
    }, { what: '共享机器人激活落库' });
    const b = await AibotBinding.findOne({ hotelId: 'WYN-SHARED-A' });
    assert.equal(b.chatid, 'CHAT-SHARED');
    assert.equal(String(b.userId), String(userA), '激活不得改写绑定归属');
  });

  it('价格指令:查 ScrapeRecord 返回真实价格', async () => {
    const ScrapeRecord = (await import('../src/models/ScrapeRecord.mjs')).default;
    const bot = await createBot('bot-4');
    await AibotBinding.create({
      userId,
      hotelId: 'WYN-DAEMON-4',
      botRef: bot._id,
      chatid: 'CHAT-4',
      status: 'active',
    });
    await ScrapeRecord.create({
      userId,
      hotelId: 'WYN-DAEMON-4',
      providerId: 'jj',
      providerHotelId: 'DAEMON4',
      hotelName: '汉庭·价格测试店',
      date: new Date().toISOString().slice(0, 10),
      minPrice: 399,
      rooms: [{ name: '大床房', minPrice: 399, stock: 5 }],
      raw: { provider: 'jj', note: '主采记录' },
      scrapedAt: new Date(),
    });
    await daemon.syncBots();
    const client = pool.get('bot-4');
    client.emitFrame('message.text', groupFrame('CHAT-4', '@HotelRadar 价格', 'r3'));
    await waitFor(() => client.replyStreamCalls.length >= 1, { what: '价格指令回复' });
    assert.match(client.replyStreamCalls[0].content, /汉庭·价格测试店/);
    assert.match(client.replyStreamCalls[0].content, /399/);
    await ScrapeRecord.deleteMany({ hotelId: 'WYN-DAEMON-4' });
  });

  it('我的酒店指令:列出该账号全部监控酒店(机器人是全系统入口)', async () => {
    const MonitorList = (await import('../src/models/MonitorList.mjs')).default;
    const bot = await createBot('bot-5');
    await AibotBinding.create({
      userId,
      hotelId: 'WYN-DAEMON-5A',
      botRef: bot._id,
      chatid: 'CHAT-5',
      status: 'active',
    });
    await MonitorList.create({ userId, hotelId: 'WYN-DAEMON-5A', name: '汉庭·五号A店' });
    await MonitorList.create({ userId, hotelId: 'WYN-DAEMON-5B', name: '汉庭·五号B店' });
    await daemon.syncBots();
    const client = pool.get('bot-5');
    client.emitFrame('message.text', groupFrame('CHAT-5', '@HotelRadar 我的酒店', 'r5'));
    await waitFor(() => client.replyStreamCalls.length >= 1, { what: '我的酒店回复' });
    const content = client.replyStreamCalls[0].content;
    assert.match(content, /汉庭·五号A店/);
    assert.match(content, /汉庭·五号B店/);
    await MonitorList.deleteMany({ userId });
  });
});
