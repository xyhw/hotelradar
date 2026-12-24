// 数据隔离与取数形态契约(生产 bug 修复的回归测试):
//   1) 群内查询必须限定在绑定归属账号(userId)的数据 — 同一 hotelId 被多账号
//      采集时,绝不能把别人的采集/告警/建议当成自己的回给群里。
//   2) 「后台有价格、机器人说没有」:取数不能只看最新一条的「主形态」标签 —
//      竞对补采形态(无 nearby/futurePrices/raw)同样带完整 rooms 价格,
//      价格/库存类指令按所需字段取最新可用记录,而不是形态一刀切。
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';

import mongoose from 'mongoose';

import { buildDbDepsFromModels } from '../src/aibot/daemon.mjs';
import AibotBinding from '../src/models/AibotBinding.mjs';
import AibotBot from '../src/models/AibotBot.mjs';
import ScrapeRecord from '../src/models/ScrapeRecord.mjs';
import Alert from '../src/models/Alert.mjs';
import MonitorList from '../src/models/MonitorList.mjs';
import { handleAibotCommand } from '../src/aibot/commandRouter.mjs';
import { connectTestDb, disconnectTestDb, resetTables } from '../test-support/db.mjs';

const OWNER = new mongoose.Types.ObjectId().toString();
const OTHER = new mongoose.Types.ObjectId().toString();
const HOTEL = 'WYN-ISO-1';

function groupFrame(chatid, content) {
  return {
    botId: 'bot-iso',
    event: 'message.text',
    frame: {
      body: {
        chatid,
        chattype: 'group',
        from: { userid: 'member-1' },
        msgtype: 'text',
        text: { content },
      },
    },
  };
}

describe('数据隔离与取数形态', () => {
  let deps;

  beforeEach(async () => {
    await connectTestDb();
    await resetTables(['aibot_bindings', 'aibot_bots', 'scrape_records', 'alerts', 'monitor_lists']);
    const bot = await AibotBot.create({ userId: OWNER, botId: 'bot-iso', botSecret: 's', label: '隔离测试机器人', status: 'active' });
    await AibotBinding.create({
      userId: OWNER,
      hotelId: HOTEL,
      hotelName: '隔离测试店',
      botRef: bot._id,
      chatid: 'CHAT-ISO',
      status: 'active',
      chatSelectedAt: new Date(),
    });
    deps = buildDbDepsFromModels({ Alert, ScrapeRecord, MonitorList, AibotBot, AibotBinding });
  });

  afterEach(async () => {
    await resetTables(['aibot_bindings', 'aibot_bots', 'scrape_records', 'alerts', 'monitor_lists']);
    await disconnectTestDb();
  });

  it('getTodayPrice:同店多账号时,只回绑定归属账号的数据', async () => {
    // 别人的账号先插入、时间更新 — 如果实现漏了 userId,就会拿到这条
    await ScrapeRecord.create({
      userId: OTHER, hotelId: HOTEL, hotelName: '别人的店', providerId: 'huazhu', providerHotelId: 'WYN-ISO-1', date: '2026-10-01',
      scrapedAt: new Date('2026-10-01T10:00:00Z'), minPrice: 999, rooms: [{ name: '别人的房', minPrice: 999, stock: 1 }],
    });
    await ScrapeRecord.create({
      userId: OWNER, hotelId: HOTEL, hotelName: '隔离测试店', providerId: 'huazhu', providerHotelId: 'WYN-ISO-1', date: '2026-10-01',
      scrapedAt: new Date('2026-10-01T09:00:00Z'), minPrice: 352, rooms: [{ name: '大床房', minPrice: 352, stock: 4 }],
    });
    const p = await deps.getTodayPrice(OWNER, HOTEL);
    assert.ok(p, '本人账号有数据时必须返回');
    assert.equal(p.minPrice, 352, '必须是绑定归属账号的价格,绝不能串到别人的 999');
    assert.match(p.rooms[0].name, /大床房/);
  });

  it('getTodayPrice:竞对补采形态(无 nearby/future/raw)同样回价格与房型', async () => {
    // 复现生产 bug:最新一条是竞对补采形态,前台后台都能看到价格,
    // 旧实现按「主形态」一刀切导致机器人回「暂无数据」
    await ScrapeRecord.create({
      userId: OWNER, hotelId: HOTEL, hotelName: '隔离测试店', providerId: 'huazhu', providerHotelId: 'WYN-ISO-1', date: '2026-10-01',
      scrapedAt: new Date('2026-10-01T10:00:00Z'), minPrice: 436,
      rooms: [{ name: '大床房', minPrice: 436, stock: 2, status: '偏少' }],
      // 故意不带 nearby/futurePrices/raw:竞对补采形态
    });
    const p = await deps.getTodayPrice(OWNER, HOTEL);
    assert.ok(p, '竞对补采形态带完整 rooms,价格指令必须能回答');
    assert.equal(p.minPrice, 436);
    assert.equal(p.rooms.length, 1);
  });

  it('getOverview:告警也必须限定本人账号,不混入别人的', async () => {
    await ScrapeRecord.create({
      userId: OWNER, hotelId: HOTEL, hotelName: '隔离测试店', providerId: 'huazhu', providerHotelId: 'WYN-ISO-1', date: '2026-10-01',
      scrapedAt: new Date('2026-10-01T10:00:00Z'), minPrice: 436, rooms: [{ name: '大床房', minPrice: 436 }],
    });
    // 两个账号今天都有告警:别人的不该出现在我的概览里
    const today = new Date();
    await Alert.create([
      { userId: OTHER, hotelId: HOTEL, title: '别人的告警', detail: 'x', severity: 'high', type: 'price_change', sentAt: today },
      { userId: OWNER, hotelId: HOTEL, title: '我的告警', detail: 'y', severity: 'medium', type: 'price_change', sentAt: today },
    ]);
    const o = await deps.getOverview(OWNER, HOTEL);
    assert.equal(o.alertCount, 1, '概览的今日告警数只算本人账号的');
  });

  it('getRecentAlerts:指令回的告警必须只含本人账号', async () => {
    const t = new Date();
    await Alert.create([
      { userId: OTHER, hotelId: HOTEL, title: '别人的告警', detail: 'x', severity: 'high', type: 'price_change', sentAt: t },
      { userId: OWNER, hotelId: HOTEL, title: '我的告警', detail: 'y', severity: 'low', type: 'price_change', sentAt: t },
    ]);
    const alerts = await deps.getRecentAlerts(OWNER, HOTEL, 5);
    assert.equal(alerts.length, 1);
    assert.match(alerts[0].title, /我的告警/);
  });

  it('getFuturePrices:只取本人账号且带 futurePrices 的记录', async () => {
    // 别人账号的最新记录带 futurePrices;本人账号的带 — 必须取本人的
    await ScrapeRecord.create({
      userId: OTHER, hotelId: HOTEL, hotelName: '别人的店', providerId: 'huazhu', providerHotelId: 'WYN-ISO-1', date: '2026-10-01',
      scrapedAt: new Date('2026-10-01T10:00:00Z'), minPrice: 999,
      futurePrices: [{ date: '2026-10-02', minPrice: 999 }],
    });
    await ScrapeRecord.create({
      userId: OWNER, hotelId: HOTEL, hotelName: '隔离测试店', providerId: 'huazhu', providerHotelId: 'WYN-ISO-1', date: '2026-10-01',
      scrapedAt: new Date('2026-10-01T09:00:00Z'), minPrice: 352,
      futurePrices: [{ date: '2026-10-02', minPrice: 352 }, { date: '2026-10-03', minPrice: 380 }],
    });
    const f = await deps.getFuturePrices(OWNER, HOTEL, 7);
    assert.equal(f.days.length, 2);
    assert.equal(f.days[0].minPrice, 352);
  });

  it('getCompetitorCompare:本人账号无 nearby 记录时回 null,不用别人的 nearby', async () => {
    await ScrapeRecord.create({
      userId: OTHER, hotelId: HOTEL, hotelName: '别人的店', providerId: 'huazhu', providerHotelId: 'WYN-ISO-1', date: '2026-10-01',
      scrapedAt: new Date('2026-10-01T10:00:00Z'), minPrice: 999,
      nearby: [{ hotelId: 'X1', name: '别人的竞对', minPrice: 300 }],
    });
    const c = await deps.getCompetitorCompare(OWNER, HOTEL);
    assert.equal(c, null, '本人无 nearby 数据时宁可回暂无,绝不串别人的竞对');
  });

  it('getAdvice:只回本人账号生成的 AI 建议', async () => {
    await ScrapeRecord.create({
      userId: OTHER, hotelId: HOTEL, hotelName: '别人的店', providerId: 'huazhu', providerHotelId: 'WYN-ISO-1', date: '2026-10-01',
      scrapedAt: new Date('2026-10-01T10:00:00Z'), minPrice: 999,
      pointAdvice: { summary: '别人的建议' },
    });
    await ScrapeRecord.create({
      userId: OWNER, hotelId: HOTEL, hotelName: '隔离测试店', providerId: 'huazhu', providerHotelId: 'WYN-ISO-1', date: '2026-10-01',
      scrapedAt: new Date('2026-10-01T09:00:00Z'), minPrice: 352,
      pointAdvice: { summary: '我的建议' },
    });
    const a = await deps.getAdvice(OWNER, HOTEL);
    assert.ok(a);
    assert.match(a.summary, /我的建议/);
  });

  it('端到端:群里「价格」指令回本人账号的价格,不串别人', async () => {
    await ScrapeRecord.create({
      userId: OTHER, hotelId: HOTEL, hotelName: '别人的店', providerId: 'huazhu', providerHotelId: 'WYN-ISO-1', date: '2026-10-01',
      scrapedAt: new Date('2026-10-01T10:00:00Z'), minPrice: 999, rooms: [{ name: '别人的房', minPrice: 999 }],
    });
    await ScrapeRecord.create({
      userId: OWNER, hotelId: HOTEL, hotelName: '隔离测试店', providerId: 'huazhu', providerHotelId: 'WYN-ISO-1', date: '2026-10-01',
      scrapedAt: new Date('2026-10-01T09:00:00Z'), minPrice: 352, rooms: [{ name: '大床房', minPrice: 352, stock: 4 }],
    });
    const out = await handleAibotCommand(groupFrame('CHAT-ISO', '@酒店助手 价格'), deps);
    assert.equal(out.kind, 'reply');
    assert.match(out.content, /¥352/);
    assert.doesNotMatch(out.content, /999/, '群里绝不能出现别人账号的价格');
  });

  it('端到端:竞对补采形态在最新位时,「价格」指令必须答出价格', async () => {
    // 生产 bug 直接复现:主形态记录之后来了一条竞对补采,旧实现答「暂无数据」
    await ScrapeRecord.create({
      userId: OWNER, hotelId: HOTEL, hotelName: '隔离测试店', providerId: 'huazhu', providerHotelId: 'WYN-ISO-1', date: '2026-10-01',
      scrapedAt: new Date('2026-10-01T08:00:00Z'), minPrice: 436, rooms: [{ name: '大床房', minPrice: 436 }],
      nearby: [{ hotelId: 'N1', name: '竞对A', minPrice: 400 }], futurePrices: [{ date: '2026-10-02', minPrice: 440 }],
    });
    await ScrapeRecord.create({
      userId: OWNER, hotelId: HOTEL, hotelName: '隔离测试店', providerId: 'huazhu', providerHotelId: 'WYN-ISO-1', date: '2026-10-01',
      scrapedAt: new Date('2026-10-01T10:00:00Z'), minPrice: 438, rooms: [{ name: '大床房', minPrice: 438, stock: 2, status: '偏少' }],
      // 竞对补采形态:无 nearby/futurePrices/raw
    });
    const out = await handleAibotCommand(groupFrame('CHAT-ISO', '@酒店助手 价格'), deps);
    assert.equal(out.kind, 'reply');
    assert.match(out.content, /¥438/, '最新可用 rooms 记录(补采形态)的价格必须能答出');
    assert.doesNotMatch(out.content, /暂无/);
  });
});
