// 采集播报与 AI 日报:契约测试
// 重点守护:频率三档语义、通道优先级、内容构建、日报门控(14:00 + 当天一次)
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  SCRAPE_NOTIFY_MODES,
  shanghaiHour,
  shanghaiDayStart,
  buildScrapeReportContent,
  resolveReportChannel,
  fireScrapeReport,
} from '../src/services/scrapeReportService.mjs';
import { buildDailyReportContent, generateDailyReport } from '../src/services/aiDailyReportService.mjs';
import '../src/models/User.mjs';
import { rawMongooseModel } from '../test-support/db.mjs';

const User = rawMongooseModel('User');

describe('采集播报:频率档位', () => {
  it('三档枚举与 User 模型一致', () => {
    assert.deepEqual(SCRAPE_NOTIFY_MODES, ['every', 'daily', 'alerts_only']);
    const path = User.schema.path('scrapeNotifyMode');
    assert.ok(path, 'User 模型缺少 scrapeNotifyMode 字段');
    assert.deepEqual(path.enumValues, ['every', 'daily', 'alerts_only']);
    assert.equal(path.defaultValue, 'every');
  });

  it('alerts_only 档：群腿不再被开关拦下（行为变化点）', async () => {
    const sent = [];
    const deps = {
      findUser: async () => ({ _id: 'u1', scrapeNotifyMode: 'alerts_only', isActive: true }),
      findActiveBindingByHotel: async () => ({ chatid: 'wr-g1', hotelName: '某店', bot: { _id: 'b1', botId: 'raw-b1' } }),
      findRecord: async () => ({ _id: 'r1', hotelName: '某店', scrapedAt: new Date(), minPrice: 300, avgPrice: 350, maxPrice: 400, soldOutRate: 0.1, rooms: [], nearby: [] }),
      findPrevRecord: async () => null,
      findMonitor: async () => null,
      findActiveIdentity: async () => null,
      sendViaAibot: async (botId, chatid, content) => { sent.push({ botId, chatid, content }); return { ok: true }; },
      logOp: async () => {},
      now: () => new Date(),
    };
    const r = await fireScrapeReport('u1', 'h1', deps, 'r1');
    assert.equal(r.skipped, undefined, '不应被开关拦下');
    assert.equal(sent.length, 1, 'alerts_only 下群腿仍应推送');
  });

  it('daily 档：群腿推、单聊腿不推', async () => {
    const aibot = [];
    const userMsg = [];
    const deps = {
      findUser: async () => ({ _id: 'u1', scrapeNotifyMode: 'daily', isActive: true }),
      findActiveBindingByHotel: async () => ({ chatid: 'wr-g2', hotelName: '某店', bot: { _id: 'b1', botId: 'raw-b1' } }),
      findRecord: async () => ({ _id: 'r2', hotelName: '某店', scrapedAt: new Date(), minPrice: 300, avgPrice: 350, maxPrice: 400, soldOutRate: 0.1, rooms: [], nearby: [] }),
      findPrevRecord: async () => null,
      findMonitor: async () => null,
      findActiveIdentity: async () => ({ botId: 'raw-b1', wecomUserid: 'wecom-1' }),
      sendViaAibot: async (botId, chatid) => { aibot.push({ botId, chatid }); return { ok: true }; },
      sendAibotUserMsg: async (t) => { userMsg.push(t); return { ok: true }; },
      logOp: async () => {},
      now: () => new Date(),
    };
    const r = await fireScrapeReport('u1', 'h1', deps, 'r2');
    assert.equal(aibot.length, 1, 'daily 群腿仍推');
    assert.equal(userMsg.length, 0, 'daily 模式单聊不推');
    assert.equal(r.success, true);
  });

  it('every 档：群腿 + 单聊腿都推', async () => {
    const aibot = [];
    const userMsg = [];
    const deps = {
      findUser: async () => ({ _id: 'u1', scrapeNotifyMode: 'every', isActive: true }),
      findActiveBindingByHotel: async () => ({ chatid: 'wr-g3', hotelName: '某店', bot: { _id: 'b1', botId: 'raw-b1' } }),
      findRecord: async () => ({ _id: 'r3', hotelName: '某店', scrapedAt: new Date(), minPrice: 300, avgPrice: 350, maxPrice: 400, soldOutRate: 0.1, rooms: [], nearby: [] }),
      findPrevRecord: async () => null,
      findMonitor: async () => null,
      findActiveIdentity: async () => ({ botId: 'raw-b1', wecomUserid: 'wecom-1' }),
      sendViaAibot: async (botId, chatid) => { aibot.push({ botId, chatid }); return { ok: true }; },
      sendAibotUserMsg: async (t, p) => { userMsg.push({ t, p }); return { ok: true }; },
      logOp: async () => {},
      now: () => new Date(),
    };
    const r = await fireScrapeReport('u1', 'h1', deps, 'r3');
    assert.equal(aibot.length, 1);
    assert.equal(userMsg.length, 1);
    assert.equal(userMsg[0].t.userid, 'wecom-1');
    assert.equal(r.success, true);
  });

  it('every 档 + 无群通道 + 有身份 → 单聊腿推（channelKind=single_only）', async () => {
    const userMsg = [];
    const deps = {
      findUser: async () => ({ _id: 'u1', scrapeNotifyMode: 'every', isActive: true }),
      findActiveBindingByHotel: async () => null,
      findRecord: async () => ({ _id: 'r4', hotelName: '某店', scrapedAt: new Date(), minPrice: 300, avgPrice: 350, maxPrice: 400, soldOutRate: 0.1, rooms: [], nearby: [] }),
      findPrevRecord: async () => null,
      findMonitor: async () => null,
      findActiveIdentity: async () => ({ botId: 'raw-b1', wecomUserid: 'wecom-1' }),
      sendAibotUserMsg: async (t, p) => { userMsg.push({ t, p }); return { ok: true }; },
      logOp: async () => {},
      now: () => new Date(),
    };
    const r = await fireScrapeReport('u1', 'h1', deps, 'r4');
    assert.equal(r.success, true);
    assert.equal(r.channelKind, 'single_only');
    assert.equal(userMsg.length, 1);
  });

  it('无群通道 + 无身份 → skipped no_channel', async () => {
    const deps = {
      findUser: async () => ({ _id: 'u1', scrapeNotifyMode: 'every', isActive: true }),
      findActiveBindingByHotel: async () => null,
      findActiveIdentity: async () => null,
    };
    const r = await fireScrapeReport('u1', 'h1', deps);
    assert.equal(r.skipped, 'no_channel');
  });
});

describe('采集播报:通道优先级', () => {
  it('优先取长连接(aibot)绑定:有 chatid 即走 aibot 通道', async () => {
    const user = { _id: 'u1' };
    const deps = {
      findActiveBindingByHotel: async () => ({
        chatid: 'wr-chat-1',
        webhookKey: 'binding-key',
        hotelName: '某店',
        bot: { _id: 'botdoc1', botId: 'raw-bot-1', name: 'B' },
      }),
    };
    const ch = await resolveReportChannel(user, 'h1', deps);
    assert.equal(ch.kind, 'aibot');
    assert.equal(ch.chatid, 'wr-chat-1');
    // G3：连接键必须是原始 botId（企微凭证），不是 Mongo _id
    assert.equal(ch.botId, 'raw-bot-1');
  });

  it('长连接绑定无 chatid 时回落 webhook', async () => {
    const user = { _id: 'u1' };
    const deps = {
      findActiveBindingByHotel: async () => ({ webhookKey: 'binding-key', hotelName: '某店', bot: { name: 'B' } }),
    };
    const ch = await resolveReportChannel(user, 'h1', deps);
    assert.equal(ch.kind, 'binding');
    assert.equal(ch.key, 'binding-key');
  });

  it('回归守护：存量脏数据 user.wecomBotKey 不再产生通道（用户级群机器人已下线）', async () => {
    // 旧 schema 的 wecomBotKey/wecomMentionMobile 已删除，此处模拟历史文档残留数据，
    // 必须被忽略（不再回落到用户级群机器人），群通知一律走门店绑定 webhook。
    const user = { _id: 'u1', wecomBotKey: 'legacy-key', wecomMentionMobile: '13800000000' };
    const deps = { findActiveBindingByHotel: async () => null };
    const ch = await resolveReportChannel(user, 'h1', deps);
    assert.equal(ch, null);
  });

  it('两者都无返回 null', async () => {
    const user = { _id: 'u1' };
    const deps = { findActiveBindingByHotel: async () => null };
    assert.equal(await resolveReportChannel(user, 'h1', deps), null);
  });

  it('deps 允许部分注入：只传部分依赖不报错（其余由默认兑底）', async () => {
    const user = { _id: 'u1' };
    // 复现原缺陷场景：aiDailyReportService 只传自己的 deps（无 now/genDailyReport 等），
    // 之前 resolveReportChannel 直接取 deps.findActiveBindingByHotel → TypeError 刷屏；
    // 现在合并 defaultDeps 后部分注入安全，且不会真连库。
    const ch = await resolveReportChannel(user, 'h1', { findActiveBindingByHotel: async () => null });
    assert.equal(ch, null);
  });

  it('G3 守护：bot 未 populate 时由 botRef 反查原始 botId（不得把 Mongo _id 当连接键）', async () => {
    const user = { _id: 'u1' };
    const asked = [];
    const deps = {
      // 真实数据形状：binding.botRef 存的是 AibotBot 的 Mongo _id，不是企微原始 botId
      findActiveBindingByHotel: async () => ({ chatid: 'wr-chat-9', hotelName: '某店', botRef: 'mongo-id-9' }),
      resolveRawBotId: async (binding) => { asked.push(binding.botRef); return 'raw-bot-9'; },
    };
    const ch = await resolveReportChannel(user, 'h1', deps);
    assert.equal(ch.kind, 'aibot');
    assert.equal(ch.botId, 'raw-bot-9', '必须是原始 botId');
    assert.notEqual(ch.botId, 'mongo-id-9', '绝不能把 botRef(_id) 当连接键');
    assert.deepEqual(asked, ['mongo-id-9'], '应由 botRef 反查');
  });

  it('G3 守护：botRef 存在但反查不到（机器人已删）→ botId 为 null，不冒充 _id', async () => {
    const user = { _id: 'u1' };
    const deps = {
      findActiveBindingByHotel: async () => ({ chatid: 'wr-chat-8', hotelName: '某店', botRef: 'mongo-id-8' }),
      resolveRawBotId: async () => null,
    };
    const ch = await resolveReportChannel(user, 'h1', deps);
    assert.equal(ch.kind, 'aibot');
    assert.equal(ch.botId, null);
  });
});

describe('采集播报:长连接发送与错误落库', () => {
  it('aibot 通道发送成功且记录 OperationLog', async () => {
    const sent = [];
    const ops = [];
    const deps = {
      findUser: async () => ({ _id: 'u1', scrapeNotifyMode: 'every', isActive: true }),
      findActiveBindingByHotel: async () => ({
        chatid: 'wr-chat-2', hotelName: '某店', bot: { _id: 'botdoc1', botId: 'raw-bot-1', name: 'B' },
      }),
      findRecord: async () => ({ _id: 'r1', hotelName: '某店', scrapedAt: new Date(), minPrice: 300, avgPrice: 350, maxPrice: 400, soldOutRate: 0.1, rooms: [], nearby: [] }),
      findPrevRecord: async () => null,
      findMonitor: async () => null,
      sendViaAibot: async (botId, chatid, content) => { sent.push({ botId, chatid, content }); return { ok: true }; },
      logOp: async (doc) => ops.push(doc),
      now: () => new Date('2026-10-02T10:00:00Z'),
    };
    const r = await fireScrapeReport('u1', 'h1', deps, 'r1');
    assert.equal(r.success, true);
    assert.equal(r.channelKind, 'aibot');
    assert.equal(sent.length, 1);
    assert.equal(sent[0].chatid, 'wr-chat-2');
    assert.ok(sent[0].content.includes('直接回复「建议」'), 'aibot 通道文案应引导直接回复');
    assert.equal(ops.length, 1);
    assert.equal(ops[0].result, 'success');
  });

  it('aibot 通道失败时回落 webhook，且失败原因落 OperationLog.detail', async () => {
    const aibotCalls = [];
    const webhookCalls = [];
    const ops = [];
    const deps = {
      findUser: async () => ({ _id: 'u1', scrapeNotifyMode: 'every', isActive: true }),
      findActiveBindingByHotel: async () => ({
        chatid: 'wr-chat-3', webhookKey: 'wb-key-3', hotelName: '某店', bot: { _id: 'botdoc1', botId: 'raw-bot-1', name: 'B' },
      }),
      findRecord: async () => ({ _id: 'r2', hotelName: '某店', scrapedAt: new Date(), minPrice: 300, avgPrice: 350, maxPrice: 400, soldOutRate: 0.1, rooms: [], nearby: [] }),
      findPrevRecord: async () => null,
      findMonitor: async () => null,
      sendViaAibot: async (botId, chatid, _content) => { aibotCalls.push({ botId, chatid }); return { ok: false, error: '机器人 botdoc1 连接已失效(等待守护进程自动重建)' }; },
      findBindingWebhookKey: async () => 'wb-key-3',
      sendMarkdown: async (key, content) => { webhookCalls.push({ key, content }); return { success: true }; },
      logOp: async (doc) => ops.push(doc),
      now: () => new Date('2026-10-02T10:00:00Z'),
    };
    const r = await fireScrapeReport('u1', 'h1', deps, 'r2');
    assert.equal(r.success, true, 'aibot 失败后应由 webhook 兑底成功');
    assert.equal(aibotCalls.length, 1);
    assert.equal(webhookCalls.length, 1);
    assert.ok(webhookCalls[0].content.includes('@机器人'), 'webhook 回落文案应引导 @机器人');
    // 可观测性:失败原因必须落库(此前丢弃 error 导致无法诊断)
    assert.ok(ops[0].detail.error, '失败原因应落 OperationLog.detail.error');
    assert.ok(ops[0].detail.error.includes('连接已失效'));
  });

  it('recordId 优先于全局最新记录（避免同秒并发取错）', async () => {
    const queried = [];
    const deps = {
      findUser: async () => ({ _id: 'u1', scrapeNotifyMode: 'every', isActive: true }),
      findActiveBindingByHotel: async () => ({ chatid: 'wr-chat-4', hotelName: '某店', bot: { _id: 'b1', botId: 'raw-b1' } }),
      findRecord: async (id) => { queried.push(id); return { _id: id, hotelName: '某店', scrapedAt: new Date(), minPrice: 1, rooms: [], nearby: [] }; },
      findPrevRecord: async () => null,
      findMonitor: async () => null,
      sendViaAibot: async () => ({ ok: true }),
      logOp: async () => {},
      now: () => new Date(),
    };
    await fireScrapeReport('u1', 'h1', deps, 'record-xyz');
    assert.deepEqual(queried, ['record-xyz'], '应只查调用方传入的 recordId');
  });
});

describe('采集播报:内容构建', () => {
  const SAMPLE = {
    hotelName: '测试酒店',
    date: '2026-10-02 14:30',
    record: {
      minPrice: 300,
      avgPrice: 350,
      maxPrice: 480,
      soldOutRate: 25,
      rooms: [{ name: '大床房', status: '紧张', stock: 2 }],
      nearby: [
        { name: '竞对A', minPrice: 280 },
        { name: '竞对B', minPrice: 330 },
      ],
    },
    prevRecord: { minPrice: 280, soldOutRate: 20 },
    monitor: { competitorHotels: [{ hotelId: 'c1' }] },
  };

  it('包含本店房价、涨跌标记与竞对比较', () => {
    const content = buildScrapeReportContent(SAMPLE);
    assert.match(content, /测试酒店/);
    assert.match(content, /最低 ¥300/);
    assert.match(content, /↑/); // 300 vs 280 上涨
    assert.match(content, /竞对比较/);
    assert.match(content, /竞对A/);
    assert.match(content, /紧张房型/);
    assert.match(content, /需要 AI 定价建议/); // 尾附推荐
  });

  it('日报链接存在时替换尾附文案', () => {
    const content = buildScrapeReportContent({
      hotelName: 'H',
      date: 'd',
      record: { minPrice: 100 },
      dailyAdviceLine: '今日建议：小幅上调',
    });
    assert.match(content, /今日建议：小幅上调/);
    assert.doesNotMatch(content, /需要 AI 定价建议/);
  });
});

describe('采集播报:按通道分方言排版', () => {
  const SAMPLE = {
    hotelName: '测试酒店',
    date: '2026-10-02 14:30',
    record: {
      minPrice: 300,
      avgPrice: 350,
      maxPrice: 480,
      soldOutRate: 25,
      rooms: [{ name: '大床房', status: '紧张', stock: 2 }],
      nearby: [{ name: '竞对A', minPrice: 280 }],
    },
    prevRecord: { minPrice: 280, soldOutRate: 20 },
    monitor: { competitorHotels: [{ hotelId: 'c1' }] },
  };

  it('webhook 方言:保留 markdown(**加粗 + --- 分割线)', () => {
    const content = buildScrapeReportContent({ ...SAMPLE, viaChannel: 'webhook' });
    assert.match(content, /\*\*【本店房价】\*\*/, 'webhook 小节标题应用 **加粗**');
    assert.match(content, /\*\*📊 测试酒店 采集播报\*\*/, 'webhook 大标题应加粗');
    assert.match(content, /\n---\n/, 'webhook 分割线用 ---');
    assert.match(content, /@机器人/, 'webhook 引导语应引导 @机器人');
  });

  it('aibot 方言:无 ** 加粗、无 --- 分割线(长连接渲染弱,防错乱)', () => {
    const content = buildScrapeReportContent({ ...SAMPLE, viaChannel: 'aibot' });
    assert.doesNotMatch(content, /\*\*/, 'aibot 不应有成对星号加粗');
    assert.doesNotMatch(content, /\n---\n/, 'aibot 分割线应改用全角破折号');
    assert.match(content, /—————————/, 'aibot 分割线用全角破折号');
    assert.match(content, /📊 本店房价/, 'aibot 小节标题用 emoji 前缀');
    assert.match(content, /直接回复「建议」/, 'aibot 引导语应引导直接回复');
    assert.doesNotMatch(content, /@机器人/, 'aibot 无需 @机器人');
  });
});

describe('AI 日报:门控', () => {
  it('08:00 前不生成', async () => {
    const deps = {
      findUser: async () => ({ _id: 'u1', isActive: true, plan: 'pro' }),
      getEntitlements: async () => ({ aiDailyReportEnabled: true }),
      now: () => new Date('2026-10-01T23:00:00.000Z'), // 北京 10-02 07:00
    };
    const r = await generateDailyReport('u1', 'h1', deps);
    assert.equal(r.skipped, 'before_8');
  });

  it('当天已推过则跳过', async () => {
    const deps = {
      findUser: async () => ({ _id: 'u1', isActive: true, plan: 'pro' }),
      getEntitlements: async () => ({ aiDailyReportEnabled: true }),
      now: () => new Date('2026-10-02T07:00:00.000Z'), // 北京 15:00
      countTodayPush: async () => 1,
    };
    const r = await generateDailyReport('u1', 'h1', deps);
    assert.equal(r.skipped, 'already_pushed_today');
  });

  it('无通道时跳过(不白跑 LLM)', async () => {
    const deps = {
      findUser: async () => ({ _id: 'u1', isActive: true, plan: 'pro' }),
      getEntitlements: async () => ({ aiDailyReportEnabled: true }),
      now: () => new Date('2026-10-02T07:00:00.000Z'),
      countTodayPush: async () => 0,
      findActiveBindingByHotel: async () => null,
    };
    const r = await generateDailyReport('u1', 'h1', deps);
    assert.equal(r.skipped, 'no_channel');
  });
});

describe('AI 日报:内容构建', () => {
  it('包含大盘与建议动作', () => {
    const content = buildDailyReportContent({
      hotelName: '测试酒店',
      date: '2026-10-02 14:30',
      detail: { today: { minPrice: 300, avgPrice: 350, maxPrice: 480, soldOutRate: 25 } },
      advice: { core: { verdict: '建议小幅上调', actions: ['大床房 +20', '标间维持'], reason: '周边竞对已涨价' } },
    });
    assert.match(content, /AI 定价日报/);
    assert.match(content, /建议小幅上调/);
    assert.match(content, /大床房 \+20/);
    assert.match(content, /周边竞对已涨价/);
  });

  it('aibot 方言:无 ** 加粗、无 --- 分割线(长连接渲染弱,防错乱)', () => {
    const content = buildDailyReportContent({
      hotelName: '测试酒店',
      date: '2026-10-02 14:30',
      detail: { today: { minPrice: 300, avgPrice: 350, maxPrice: 480, soldOutRate: 25 } },
      advice: { core: { verdict: '建议小幅上调', actions: ['大床房 +20'], reason: '周边竞对已涨价' } },
      viaChannel: 'aibot',
    });
    assert.doesNotMatch(content, /\*\*/, 'aibot 不应有成对星号加粗');
    assert.doesNotMatch(content, /\n---\n/, 'aibot 分割线应改用全角破折号');
    assert.match(content, /—————————/, 'aibot 分割线用全角破折号');
    assert.match(content, /📊 今日大盘/, 'aibot 小节标题用 emoji 前缀');
  });

  it('webhook 方言:保留 markdown(**加粗 + --- 分割线)', () => {
    const content = buildDailyReportContent({
      hotelName: '测试酒店',
      date: '2026-10-02 14:30',
      detail: { today: { minPrice: 300, avgPrice: 350, maxPrice: 480, soldOutRate: 25 } },
      advice: { core: { verdict: '建议小幅上调', actions: ['大床房 +20'], reason: '周边竞对已涨价' } },
      viaChannel: 'webhook',
    });
    assert.match(content, /\*\*【今日大盘】\*\*/, 'webhook 小节标题应用 **加粗**');
    assert.match(content, /\n---\n/, 'webhook 分割线用 ---');
  });
});

describe('时区工具', () => {
  it('shanghaiHour 正确换算 UTC+8', () => {
    assert.equal(shanghaiHour(new Date('2026-10-02T06:00:00.000Z')), 14);
    assert.equal(shanghaiHour(new Date('2026-10-02T01:00:00.000Z')), 9);
  });

  it('shanghaiDayStart 返回当天北京 0 点', () => {
    const d = shanghaiDayStart(new Date('2026-10-02T06:00:00.000Z'));
    assert.equal(d.toISOString(), '2026-10-01T16:00:00.000Z');
  });
});
