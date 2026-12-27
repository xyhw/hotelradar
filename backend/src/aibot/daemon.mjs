// src/aibot/daemon.mjs
// 智能机器人守护进程:常驻连接池 + 群消息命令路由 + 告警出站接线。
// 生命周期:start() 按 AibotBot(集团级凭证)建连接 → 池事件 → handleAibotCommand → WSClient 回复。
// 连接归属:同一机器人只允许一条长连接,连接只在本进程建立;backend 写库后由周期同步感知。
// 部署形态:PM2 第四应用(hotelradar-aibot),与 backend 同库不同进程。

import mongoose from 'mongoose';
import { handleAibotCommand, HANDLER_NO_REPLY, helpText, singleChatWelcome } from './commandRouter.mjs';
import { isBindingCodeValid, hashBindingCode } from './bindingCode.mjs';
import { normalizePhone } from '../util/phone.mjs';
import { shanghaiDayStart } from '../services/scrapeReportService.mjs';
import { validateCompetitorChange } from '../services/competitorGuard.mjs';
import { buildAdviceScorecard } from '../services/adviceCore.mjs';
import { startBridge } from './bridge.mjs';
import { isWecomAibotPaused } from './channelGate.mjs';
import { assertDepsContract } from './depsContract.mjs';
import { shouldProcessMessage } from '../util/messageDedup.mjs';

// 取数形态说明:同一 hotelId 的 ScrapeRecord 有两种落库形态 —
//   主采形态(nearby/futurePrices/raw 存在)与竞对补采形态(仅 rooms 价格)。
// 旧实现取最新一条后用 isMainFormRecord 一刀切,补采形态在最新位时价格/库存
// 指令误答「暂无数据」(后台明明有价格)。正确姿势:每类指令按自己需要的
// 字段取「最新一条有该字段的记录」,同时严格限定 userId(数据隔离)。
// 字段判据与 isMainFormRecord 一致:空数组不算有(首采部分失败会留空)。
function recordHasRooms(rec) {
  return Array.isArray(rec?.rooms) && rec.rooms.length > 0;
}
function recordHasFuture(rec) {
  return Array.isArray(rec?.futurePrices) && rec.futurePrices.length > 0;
}
function recordHasNearby(rec) {
  return Array.isArray(rec?.nearby) && rec.nearby.length > 0;
}

// 机器人连接同步周期:创建/删除机器人后最迟一个周期生效(口令 15 分钟 TTL,延迟无感)
export const BOT_SYNC_INTERVAL_MS = 15 * 1000;
// ---- AI 建议数据穿透(v3) ----
// 现场拉历史算四组对比,全部金额口径,缺数据的维度直接不返回:
//   vsYesterday  昨日末采 vs 今日最新(主形态)
//   vsLastWeek   7 天前同日末采 vs 今日最新
//   weekRange    近 7 天每日末采的 min~max
//   weekPosition 今天处在 7 天区间的位置(贵/便宜/中间,白话由文案层拼)
//   competitorMoves 同名对手:本条 nearby vs 昨日末采 nearby 的金额差
// 查询量:最多 5 次 findOne,对单店查询量级可忽略。
async function buildAdviceInsights(userId, hotelId, todayRec) {
  // 必须走模型文件的默认导出：它会按 DB_DRIVER 切换 Mongo/Postgres。
  // 原写法 `mongoose.models.X || ...` 在 Mongoose 已注册时短路，
  // 导致 PG 模式仍连回 MongoDB。
  const ScrapeRecordModel = (await import('../models/ScrapeRecord.mjs')).default;
  const out = {};

  // 上海时区日界(与播报/日报口径一致)
  const dayStart = shanghaiDayStart();
  const lastWeekStart = new Date(dayStart.getTime() - 7 * 24 * 3600 * 1000);

  // 昨日末采 / 上周同日末采(主形态:带 rooms)
  const [yRec, wRec] = await Promise.all([
    ScrapeRecordModel.findOne({ userId, hotelId, scrapedAt: { $lt: dayStart }, rooms: { $ne: [] } })
      .sort({ scrapedAt: -1 }).lean(),
    ScrapeRecordModel.findOne({
      userId, hotelId,
      scrapedAt: { $gte: lastWeekStart, $lt: new Date(lastWeekStart.getTime() + 24 * 3600 * 1000) },
      rooms: { $ne: [] },
    }).sort({ scrapedAt: -1 }).lean(),
  ]);
  const todayMin = todayRec?.minPrice ?? null;
  if (todayMin != null && yRec?.minPrice != null) out.vsYesterday = Math.round(todayMin) - Math.round(yRec.minPrice);
  if (todayMin != null && wRec?.minPrice != null) out.vsLastWeek = Math.round(todayMin) - Math.round(wRec.minPrice);

  // 近 7 天区间:每日末采的 minPrice(有数的日才计入;不足 3 天不算区间)
  const weekRecs = await ScrapeRecordModel.find({ userId, hotelId, scrapedAt: { $gte: new Date(dayStart.getTime() - 6 * 24 * 3600 * 1000) }, minPrice: { $gt: 0 } })
    .select({ minPrice: 1, scrapedAt: 1 }).sort({ scrapedAt: 1 }).lean();
  const byDay = new Map();
  for (const r of weekRecs) {
    const key = new Date(r.scrapedAt).toLocaleDateString('zh-CN', { timeZone: 'Asia/Shanghai' });
    byDay.set(key, Math.round(r.minPrice)); // 升序遍历,同日后者覆盖 = 当日末采
  }
  const dayVals = [...byDay.values()];
  if (dayVals.length >= 3 && todayMin != null) {
    const min = Math.min(...dayVals);
    const max = Math.max(...dayVals);
    const mid = (min + max) / 2;
    out.weekRange = [min, max];
    out.weekPosition = todayMin > mid ? '偏贵' : todayMin < mid ? '偏便宜' : '居中';
  }

  // 对手动静:本条 nearby vs 昨日及以前最近一次非空 nearby 快照(按 name 配对,仅价差非零者)。
  // 注意:主形态记录可能 nearby 为空(补采形态才带 nearby),须单独按 nearby 非空查询,
  // 不能复用 yRec(它按 rooms 非空取,主形态,nearby 常为 [])。
  const curNearby = Array.isArray(todayRec?.nearby) ? todayRec.nearby : [];
  let prevNearby = [];
  if (curNearby.length) {
    const prevNearbyRec = await ScrapeRecordModel.findOne({ userId, hotelId, scrapedAt: { $lt: dayStart }, nearby: { $exists: true, $ne: [] } })
      .sort({ scrapedAt: -1 }).lean();
    prevNearby = Array.isArray(prevNearbyRec?.nearby) ? prevNearbyRec.nearby : [];
  }
  if (curNearby.length && prevNearby.length) {
    const prevMap = new Map(prevNearby.filter((n) => n.name && n.minPrice > 0).map((n) => [n.name, n.minPrice]));
    const moves = [];
    for (const n of curNearby) {
      if (!n.name || !(n.minPrice > 0)) continue;
      const prevPrice = prevMap.get(n.name);
      if (prevPrice == null) continue;
      const diff = Math.round(n.minPrice - prevPrice);
      if (diff !== 0) moves.push({ name: n.name, diff });
    }
    if (moves.length) out.competitorMoves = moves;
  }
  return out;
}


// 数据库依赖实现(注入 commandRouter 的 deps 契约)。
// 动态 import 惰性解析:daemon 可独立于 backend 主进程启动(单独进程注册模型)。
async function loadModels() {
  // 同 buildAdviceInsights：不能用 mongoose.models.X 短路，否则绕过驱动切换
  const Alert = (await import('../models/Alert.mjs')).default;
  const ScrapeRecord = (await import('../models/ScrapeRecord.mjs')).default;
  const MonitorList = (await import('../models/MonitorList.mjs')).default;
  const AibotBot = (await import('../models/AibotBot.mjs')).default;
  const AibotBinding = (await import('../models/AibotBinding.mjs')).default;
  const AibotIdentity = (await import('../models/AibotIdentity.mjs')).default;
  const User = (await import('../models/User.mjs')).default;
  const OperationLog = (await import('../models/OperationLog.mjs')).default;
  return { Alert, ScrapeRecord, MonitorList, AibotBot, AibotBinding, AibotIdentity, User, OperationLog };
}

// export 供渠道层复用（企微 daemon 与飞书 wsManager 同源注入——内容生产层单源，渠道只做渲染投递）
export async function buildDbDeps() {
  const models = await loadModels();
  return buildDbDepsFromModels(models);
}

// 由模型集合构建 commandRouter 依赖契约(生产与测试共用同一实现,测试注入已连接模型)
// 数据作用域铁律:所有查询必须带 userId —— 群内查询的数据归属 = 绑定归属账号。
// 生产上同一 hotelId 常被多账号同时监控(各账号独立采集),不带 userId 会随机
// 拿到别人的采集/告警/建议(数据串号)。
// extras（可选注入，测试用）：{ resolveCityCode }（②-a 城市码兜底）、{ getUserEntitlements }；
// 生产走默认实现（utils/city-codes 查表 / services/entitlements），测试注入桩避免真实 DB/网络。
export function buildDbDepsFromModels(
  { Alert, ScrapeRecord, MonitorList, AibotBot, AibotBinding, AibotIdentity, User, OperationLog },
  extras = {},
) {
  return {
    // 按口令找 pending 绑定:口令哈希是查询键
    findPendingByCode: async (code) => {
      const hash = hashBindingCode(code);
      return AibotBinding.findOne({ status: 'pending', bindingCodeHash: hash })
        .select('+bindingCodeHash +bindingCodeExpireAt');
    },
    // 一群多店:取本群全部 active 绑定(群内按 chatSelectedAt 定「当前门店」)
    listActiveByChatid: async (chatid) => AibotBinding.find({ chatid, status: 'active' }),
    // 兼容保留:单店语义的取一条(旧调用方与测试仍可能用)
    findActiveByChatid: async (chatid) => AibotBinding.findOne({ chatid, status: 'active' }),
    activateBinding: async (binding, chatid) => {
      await AibotBinding.updateOne(
        { _id: binding._id },
        {
          $set: {
            chatid,
            status: 'active',
            activatedAt: new Date(),
            // 新绑定的门店自动成为本群「当前门店」
            chatSelectedAt: new Date(),
            bindingCodeHash: '',
            bindingCodeExpireAt: null,
          },
        },
      );
    },
    // 切换本群当前门店:只动 chatSelectedAt,不动 status/chatid
    switchChatHotel: async (chatid, binding) => {
      await AibotBinding.updateOne(
        { _id: binding._id, chatid, status: 'active' },
        { $set: { chatSelectedAt: new Date() } },
      );
    },
    deactivateBinding: async (binding) => {
      await AibotBinding.updateOne(
        { _id: binding._id },
        {
          $set: {
            chatid: '',
            status: 'pending',
            // 解绑后清掉选择时间:否则重绑时会残留旧时间,干扰「当前门店」判定
            chatSelectedAt: null,
            bindingCodeHash: '',
            bindingCodeExpireAt: null,
          },
        },
      );
    },
    // 口令归属校验支撑:口令对应绑定的 botRef → 那台机器人的 botId。
    // (共享机器人服务多账号,路由按「绑定的机器人」而非「机器人 owner」校验)
    getBindingBotId: async (binding) => {
      if (!binding?.botRef) return null;
      const bot = await AibotBot.findById(binding.botRef).select('botId').lean();
      return bot?.botId || null;
    },
    // 今日价格/房态:取最新一条带 rooms 的记录。
    // 不用 isMainFormRecord 一刀切 —— 竞对补采形态同样带完整 rooms 价格,
    // 后台能看到价格,机器人就必须能答(修复「说今天没有价格」)。
    // 注:rooms 必须带上 stock/status —— 「库存」指令依赖这两个字段。
    getTodayPrice: async (userId, hotelId) => {
      const rec = await ScrapeRecord.findOne({ userId, hotelId, rooms: { $exists: true, $ne: [] } })
        .sort({ scrapedAt: -1 }).lean();
      if (!rec || !recordHasRooms(rec)) return null;
      // 昨日参照:今日 0 点前最近一条,供价格点评对比(缺数据则不点评涨跌)
      const dayStart = new Date();
      dayStart.setHours(0, 0, 0, 0);
      const prev = await ScrapeRecord.findOne({ userId, hotelId, scrapedAt: { $lt: dayStart } })
        .sort({ scrapedAt: -1 }).lean();
      return {
        hotelName: rec.hotelName || hotelId,
        minPrice: rec.minPrice,
        avgPrice: rec.avgPrice ?? null,
        soldOutRate: rec.soldOutRate ?? null,
        prevMinPrice: prev?.minPrice ?? null,
        rooms: (rec.rooms || []).map((r) => ({ name: r.name, minPrice: r.minPrice, stock: r.stock, status: r.status })),
      };
    },
    // 今日概览:价格/房型 + 今日告警一次聚合(群内一屏看完)
    getOverview: async (userId, hotelId) => {
      const rec = await ScrapeRecord.findOne({ userId, hotelId, rooms: { $exists: true, $ne: [] } })
        .sort({ scrapedAt: -1 }).lean();
      if (!rec || !recordHasRooms(rec)) return null;
      const rooms = rec.rooms || [];
      // 今日告警:以自然日为界(与 P0 同日去重的口径一致);只算本人账号的
      const dayStart = new Date();
      dayStart.setHours(0, 0, 0, 0);
      const alerts = await Alert.find({ userId, hotelId, sentAt: { $gte: dayStart } })
        .sort({ sentAt: -1 }).limit(20).lean();
      // 严重度排序:库里的字母序不等于业务优先级,必须在内存里按权重挑
      const rank = { high: 3, medium: 2, low: 1 };
      const top = alerts.slice().sort((a, b) => (rank[b.severity] || 0) - (rank[a.severity] || 0))[0] || null;
      // 价格动势参照:今日最新 vs 昨日末采(供概览点评)
      const prevRec = await ScrapeRecord.findOne({ userId, hotelId, scrapedAt: { $lt: dayStart } })
        .sort({ scrapedAt: -1 }).lean();
      return {
        hotelName: rec.hotelName || hotelId,
        minPrice: rec.minPrice,
        avgPrice: rec.avgPrice ?? null,
        soldOutRate: rec.soldOutRate ?? null,
        prevMinPrice: prevRec?.minPrice ?? null,
        roomCount: rooms.length,
        tightCount: rooms.filter((r) => r.status === '紧张' || r.status === '偏少').length,
        soldOutCount: rooms.filter((r) => r.status === '售罄').length,
        alertCount: alerts.length,
        topAlert: top ? { title: top.title, severity: top.severity } : null,
      };
    },
    // 未来走势:最新一条带 futurePrices 的记录(补采形态天然没有,自然跳过)
    getFuturePrices: async (userId, hotelId, days = 7) => {
      const rec = await ScrapeRecord.findOne({ userId, hotelId, futurePrices: { $exists: true, $ne: [] } })
        .sort({ scrapedAt: -1 }).lean();
      if (!rec || !recordHasFuture(rec)) return null;
      const list = (rec.futurePrices || []).filter((d) => d && d.date).slice(0, days);
      return {
        hotelName: rec.hotelName || hotelId,
        days: list.map((d) => ({ date: d.date, minPrice: d.minPrice, soldOutRate: d.soldOutRate ?? null })),
      };
    },
    // AI 建议:取最近一条「已生成建议」的记录。
    // 不直接用最新记录 —— 最新一条可能尚未生成建议,那样会误报「暂无建议」。
    getAdvice: async (userId, hotelId) => {
      const rec = await ScrapeRecord.findOne({ userId, hotelId, 'pointAdvice.summary': { $nin: ['', null] } })
        .sort({ scrapedAt: -1 }).lean();
      if (!rec) return null;
      const pa = rec.pointAdvice || {};
      // v3 数据穿透:机器人现场拉历史算对比(环比/上周比/7天区间/对手动静),全部金额口径。
      // 缺数据的维度直接不返回,文案层按缺省处理 —— 不编数。
      const insights = await buildAdviceInsights(userId, hotelId, rec);
      return {
        hotelName: rec.hotelName || hotelId,
        summary: pa.summary || '',
        trend: pa.trend || '',
        inventory: pa.inventory || '',
        action: pa.action || '',
        generatedAt: pa.generatedAt || null,
        basis: pa.basis || null,
        reasonSignals: Array.isArray(pa.actionData?.reasonSignals) ? pa.actionData.reasonSignals : [],
        insights,
      };
    },
    // 建议复盘:过去 30 天所有建议的方向命中率统计(每天只取当日最后一条,≥3 天龄才回看)
    getAdviceScorecard: async (userId, hotelId) => {
      const since45d = new Date(Date.now() - 45 * 86400000).toISOString().slice(0, 10);
      const records = await ScrapeRecord.find(
        { userId, hotelId, date: { $gte: since45d } },
        { minPrice: 1, date: 1, scrapedAt: 1, hotelName: 1, 'pointAdvice.actionData': 1 },
        { sort: { date: 1, scrapedAt: 1 } }
      ).lean();
      if (!records.length) return null;
      const sc = buildAdviceScorecard(records);
      return {
        hotelName: records[records.length - 1]?.hotelName || hotelId,
        ...sc,
      };
    },
    // 竞对比价:最新一条带 nearby 的记录(补采形态天然没有,自然跳过)
    getCompetitorCompare: async (userId, hotelId) => {
      const rec = await ScrapeRecord.findOne({ userId, hotelId, nearby: { $exists: true, $ne: [] } })
        .sort({ scrapedAt: -1 }).lean();
      if (!rec || !recordHasNearby(rec)) return null;
      // 对手上一次价格:昨日末采的同名 nearby,配对上才带(文案层标 ↑↓)
      const dayStart = shanghaiDayStart();
      const prevRec = await ScrapeRecord.findOne({ userId, hotelId, scrapedAt: { $lt: dayStart }, nearby: { $ne: [] } })
        .sort({ scrapedAt: -1 }).lean();
      const prevMap = new Map(
        ((prevRec?.nearby) || []).filter((n) => n.name && n.minPrice > 0).map((n) => [n.name, n.minPrice]),
      );
      const nearby = (rec.nearby || []).filter((n) => n.minPrice > 0).slice(0, 6);
      return {
        rows: nearby.map((n) => ({
          name: n.name,
          minPrice: n.minPrice,
          mine: rec.minPrice,
          distance: n.distance ?? null,
          prevMinPrice: prevMap.get(n.name) ?? null,
        })),
      };
    },
    getRecentAlerts: async (userId, hotelId, limit) => Alert.find({ userId, hotelId })
      .sort({ sentAt: -1 }).limit(limit).lean(),
    // 设置采集播报频率(全部门店生效)。用户级设置，不绑定具体群/店。
    setUserNotifyMode: async (userId, mode) => {
      const { default: User } = await import('../models/User.mjs');
      await User.findByIdAndUpdate(userId, { $set: { scrapeNotifyMode: mode } });
      return true;
    },
    // 「我的酒店」指令:该账号监控中的全部酒店 + 最新价
    listUserHotels: async (userId) => {
      const { isMainFormRecord } = await import('../services/compareService.mjs');
      const hotels = await MonitorList.find({ userId, isActive: true, role: { $ne: 'competitor' } }).sort({ addedAt: 1 }).lean();
      const rows = [];
      for (const h of hotels) {
        const rec = await ScrapeRecord.findOne({ hotelId: h.hotelId }).sort({ scrapedAt: -1 }).lean();
        rows.push({
          hotelId: h.hotelId,
          hotelName: h.name || h.hotelId,
          minPrice: rec && isMainFormRecord(rec) ? rec.minPrice : null,
        });
      }
      return rows;
    },
    // ---- 单聊身份（人视角）----
    getAlertPushMode: async (userId) => {
      const user = await User.findById(userId).select('alertPushMode').lean();
      return user?.alertPushMode === 'both' || user?.alertPushMode === 'group' ? 'both' : 'private';
    },
    setAlertPushMode: async (userId, mode) => {
      await User.updateOne({ _id: userId }, { $set: { alertPushMode: mode } });
    },
    // 群消息记录(二期任务闭环管道):userId 可空,仅落 chatid + 发言者 + intent
    logGroupMsg: async (chatid, fromUserid, intent) => {
      const { default: OperationLog } = await import('../models/OperationLog.mjs');
      await OperationLog.create({
        userId: null,
        action: 'aibot.group_msg',
        target: chatid || '',
        result: 'success',
        detail: { fromUserid, intent },
      });
    },
    // 按机器人 + 企微成员 userid 查身份映射。
    // 数据隔离:单聊所有查询最终都用 identity.userId 限定。
    findIdentity: async (botId, wecomUserid) => {
      // botId 是企微侧 id,需先解析成 AibotBot._id 再比 botRef
      const bot = botId ? await AibotBot.findOne({ botId }).select('_id').lean() : null;
      if (!bot) return null;
      return AibotIdentity.findOne({ botRef: bot._id, wecomUserid }).lean();
    },
    // 配对成功:写入 wecomUserid 并置 active(口令单次消费,清空哈希)
    activateIdentity: async (identityId, wecomUserid) => {
      await AibotIdentity.updateOne(
        { _id: identityId },
        {
          $set: {
            wecomUserid,
            status: 'active',
            boundAt: new Date(),
            identityCodeHash: '',
            identityCodeExpireAt: null,
          },
        },
      );
      return true;
    },
    // 单聊「全部门店概览」:该账号全部监控店 + 最新价 + 今日告警数。
    // 排序:告警数降序,其次保持添加时间升序(稳定排序)。
    listAllHotelsOverview: async (userId) => {
      const hotels = await MonitorList.find({ userId, isActive: true, role: { $ne: 'competitor' } }).sort({ addedAt: 1 }).lean();
      // 「今日」按北京时间(Asia/Shanghai)算,与日报/采集播报口径一致
      const dayStart = shanghaiDayStart();
      const rows = [];
      for (const h of hotels) {
        const rec = await ScrapeRecord.findOne({ userId, hotelId: h.hotelId, rooms: { $exists: true, $ne: [] } })
          .sort({ scrapedAt: -1 }).lean();
        const alertCount = await Alert.countDocuments({ userId, hotelId: h.hotelId, sentAt: { $gte: dayStart } });
        rows.push({
          hotelId: h.hotelId,
          hotelName: h.name || h.hotelId,
          minPrice: rec?.minPrice ?? null,
          soldOutRate: rec?.soldOutRate ?? null,
          alertCount,
          addedAt: h.addedAt,
        });
      }
      // 告警降序;同值时按 addedAt 升序(显式比较,不依赖 sort 稳定性)
      return rows.slice().sort((a, b) => b.alertCount - a.alertCount || a.addedAt - b.addedAt);
    },
    // 身份最近活跃时间回写(尽力而为,失败不影响主流程)
    touchIdentity: async (identityId) => {
      await AibotIdentity.updateOne({ _id: identityId }, { $set: { lastMsgAt: new Date() } }).catch(() => {});
    },
    // 按口令哈希找待配对身份(先解析 botId → botRef)
    findPendingIdentityByCode: async (botId, codeHash) => {
      const bot = botId ? await AibotBot.findOne({ botId }).select('_id').lean() : null;
      if (!bot) return null;
      return AibotIdentity.findOne({
        botRef: bot._id,
        status: 'pending',
        identityCodeHash: codeHash,
      }).select('+identityCodeHash +identityCodeExpireAt').lean();
    },
    // 企微二期 P0:我的套餐/配额查询(纯读)。
    // 套餐结算与 H5 同源(动态 import entitlements.getUserEntitlements),
    // 计数口径与路由侧一致:立采 scrape.trigger 当日 success、AI 建议 ai.advice.generate 当月。
    getMyPlan: async (userId) => {
      if (!OperationLog || !User) return null;
      const user = await User.findById(userId).lean();
      if (!user) return null;
      const { getUserEntitlements } = await import('../services/entitlements.mjs');
      const ent = await getUserEntitlements(user);
      const dayStart = shanghaiDayStart();
      const scrapeUsed = await OperationLog.countDocuments({
        userId,
        action: 'scrape.trigger',
        createdAt: { $gte: dayStart },
        result: 'success',
      }).catch(() => 0);
      const { shanghaiMonthStart } = await import('../services/aiAdviceLlm.mjs');
      const monthStart = shanghaiMonthStart();
      const aiUsed = await OperationLog.countDocuments({
        userId,
        action: 'ai.advice.generate',
        createdAt: { $gte: monthStart },
      }).catch(() => 0);
      const hotelCount = await MonitorList.countDocuments({ userId, isActive: true }).catch(() => 0);
      return {
        planName: ent?.name || '免费版',
        planCode: ent?.code || 'free',
        planExpiry: user.planExpiry || null,
        hotelLimit: Number(ent?.hotelLimit) || 0,
        hotelCount,
        instantScrapeDailyLimit: Number(ent?.instantScrapeDailyLimit) || 0,
        instantScrapeUsed: scrapeUsed,
        aiAdviceMonthlyLimit: Number(ent?.aiAdviceMonthlyLimit) || 0,
        aiAdviceUsed: aiUsed,
        competitorLimit: Number(ent?.competitorLimit) || 0,
      };
    },
    // 企微二期 P0:立即采集(计配额)。配额口径与 refresh 路由完全一致:
    // 当日 scrape.trigger success 计数 >= instantScrapeDailyLimit 则拒。
    // 关键:路由侧的 scrape.trigger 日志是 opLog 中间件写的,daemon 不经路由
    // 必须自记同口径日志,否则企微立采会绕过 free 5 次/日防呆。
    triggerScrapeNow: async (userId, hotelId) => {
      if (!OperationLog || !User) return null;
      const user = await User.findById(userId);
      if (!user) return { ok: false, error: 'user_not_found' };
      const hotel = await MonitorList.findOne({ userId, hotelId, isActive: true }).lean();
      if (!hotel) return { ok: false, error: 'hotel_not_found' };
      const { getUserEntitlements } = await import('../services/entitlements.mjs');
      const ent = await getUserEntitlements(user);
      const dailyLimit = Number(ent?.instantScrapeDailyLimit ?? 0);
      let used = 0;
      if (Number.isFinite(dailyLimit) && dailyLimit > 0) {
        const dayStart = shanghaiDayStart();
        used = await OperationLog.countDocuments({
          userId,
          action: 'scrape.trigger',
          createdAt: { $gte: dayStart },
          result: 'success',
        });
        if (used >= dailyLimit) {
          return { ok: false, error: 'quota_exhausted', planCode: ent?.code || 'free', limit: dailyLimit, used };
        }
      }
      const { triggerScrape } = await import('../services/scrapeService.mjs');
      triggerScrape(user, [hotel], { manual: true, source: 'aibot' })
        .catch((e) => console.error('[aibot] triggerScrape failed:', e.message));
      // 自记同口径日志(字段与 opLog 中间件一致,detail.channel 标记企微来源)
      await OperationLog.create({
        userId,
        openid: user.openid,
        action: 'scrape.trigger',
        target: hotelId,
        detail: { target: hotelId, hotelId, channel: 'aibot' },
        ip: '',
        result: 'success',
        message: '',
      }).catch(() => {});
      const remaining = dailyLimit > 0 ? Math.max(dailyLimit - used - 1, 0) : null;
      return { ok: true, hotelName: hotel.name || hotel.hotelName || hotelId, remaining, limit: dailyLimit };
    },
    // 企微二期 P0-3:搜索酒店(添加多轮第①步)。跨全部 active provider 扫,过滤测试形态,取 top5。
    // 架构隔离：API 集团（锦江/华住）本地执行毫秒级返回；若指定搜「携程」则走 backend HTTP，
    // 确保整个系统只有 backend 主进程持有 Chromium 浏览器单例，彻底杜绝跨进程锁冲突。
    // city 优先级: 指定 city -> cityHint 店的 city → 用户名下第一家店的 city → 默认上海。
    // providerId: 可显式指定华住(huazhu)、锦江(jinjiang)或携程(ctrip)，为空时按常规逻辑。
    searchHotelRows: async (userId, keyword, cityOrHintHotelId, explicitProviderId) => {
      if (!User) return null;
      const rawKw = String(keyword || '').trim();
      if (!rawKw) return { ok: false, error: 'missing_keyword' };

      const isCtripSpecific = explicitProviderId === 'ctrip'
        || /^(携程|ctrip)[\s:：]|[\s(（]携程[)）]?$/i.test(rawKw) || rawKw.startsWith('携程');
      const kw = rawKw.replace(/^(携程|ctrip)[\s:：]?/i, '').replace(/[\s(（]携程[)）]?$/i, '').trim() || rawKw;

      let city = '';
      if (cityOrHintHotelId && typeof cityOrHintHotelId === 'string' && !cityOrHintHotelId.includes(':')) {
        // 如果直接传入了真实城市名（不包含冒号等 hotelId 形态）
        city = cityOrHintHotelId.replace(/(市|省)$/, '').trim();
      } else if (cityOrHintHotelId) {
        const hintHotel = await MonitorList.findOne({ userId, hotelId: cityOrHintHotelId }).lean().catch(() => null);
        if (hintHotel?.city) city = hintHotel.city;
      }
      if (!city) {
        const first = await MonitorList.findOne({ userId, isActive: true, role: { $ne: 'competitor' } }).lean().catch(() => null);
        if (first?.city) city = first.city;
      }
      const targetCity = city || '上海';

      let rows = [];
      if (isCtripSpecific) {
        // 用户明确指定搜携程：通过 backend:3000 内部 HTTP 统一调度，aibot 进程绝不起浏览器
        try {
          const fetchRes = await fetch(`http://127.0.0.1:3000/api/hotels/search?q=${encodeURIComponent(kw)}&city=${encodeURIComponent(targetCity)}&providerId=ctrip`, {
            headers: {
              'Content-Type': 'application/json',
              'Host': '127.0.0.1:3000',
              'X-Internal-Caller': 'aibot',
            },
            signal: AbortSignal.timeout(35000),
          });
          if (fetchRes.ok) {
            const data = await fetchRes.json();
            rows = Array.isArray(data?.results) ? data.results : [];
          }
        } catch (e) {
          console.warn('[aibot] 转发 backend 携程搜索失败:', e?.message || e);
        }
      } else {
        // 常规搜索：仅扫轻量 API 集团（锦江、华住），~200ms 返回，绝不触发无头浏览器
        const { searchHotels } = await import('../services/hotelSearch.mjs');
        const providerIds = explicitProviderId ? [explicitProviderId] : ['jinjiang', 'huazhu'];
        const searchRes = await searchHotels(kw, targetCity, { providerIds });
        rows = searchRes.rows || [];
      }

      const { isTestHotel } = await import('../services/scrapeQueue.mjs');
      const filtered = (rows || []).filter((r) => r.hotelId && r.name && !isTestHotel(r)).slice(0, 5);
      if (!filtered.length) return { ok: false, error: 'no_result', keyword: kw, city: targetCity };
      return { ok: true, rows: filtered, city: targetCity };
    },
    // 企微/飞书原生极速注册：未配对用户即时建号与身份激活。
    // username 留空 = 自动模式：用户名从平台身份 ID 派生（飞书 fs_<openId> / 企微 wx_<userid>），
    // 与平台身份强绑定、天然唯一，用户无需再起“张店长”式昵称（称呼随时可「改名」）。
    registerUserByBot: async ({ username, platform, openId, unionId, botId, phone: phoneRaw, displayName: displayRaw }) => {
      if (!User || !AibotIdentity) return { ok: false, error: 'deps_unavailable' };
      const trimmed = String(username || '').trim();
      // 手机号（非必填，2026-10-26）：飞书机器人自动匹配已有 App 账号的键。
      const phone = normalizePhone(phoneRaw);
      // 飞书名同步（2026-10-26 用户拍板「系统用户名跟飞书身份字段同步，不会乱」）：
      // 内部用户 contact API name / 外部用户 p2p 会话名，清洗后作 username/nickname。
      const displayName = String(displayRaw || '').replace(/[\s\r\n]+/g, '').slice(0, 20);

      // 幂等护栏：同平台同身份 ID 已有激活身份时直接返回既有账号，
      // 避免 findIdentity 瞬时失败（如 App 状态切换）触发重复建号。
      if (openId) {
        const dupFilter = platform === 'feishu'
          ? { platform: 'feishu', feishuOpenId: openId, status: 'active' }
          : { platform: 'wecom', wecomUserid: openId, status: 'active' };
        const dupIdentity = await AibotIdentity.findOne(dupFilter).lean();
        if (dupIdentity) {
          const dupUser = await User.findById(dupIdentity.userId).lean();
          return { ok: true, user: dupUser, identity: dupIdentity, existing: true };
        }
      }

      // 手机号自动匹配：phone 命中已有 App 账号 → 直接关联该账号（免口令配对）。
      // matchedByPhone=true 让路由层给出「已自动关联」回执（区别于新建号）。
      if (phone) {
        const phoneUser = await User.findOne({ phone }).lean();
        if (phoneUser) {
          let identity = null;
          if (platform === 'feishu') {
            const FeishuApp = (await import('../models/FeishuApp.mjs')).default;
            const app = await FeishuApp.findOne({ appId: botId }).select('_id').lean();
            identity = await AibotIdentity.create({
              userId: phoneUser._id,
              platform: 'feishu',
              feishuAppRef: app?._id || null,
              feishuOpenId: openId,
              feishuUnionId: unionId || '',
              label: phoneUser.nickname || phoneUser.username,
              status: 'active',
              boundAt: new Date(),
              lastMsgAt: new Date(),
            });
          } else {
            const AibotBot = (await import('../models/AibotBot.mjs')).default;
            const bot = await AibotBot.findOne({ botId }).select('_id').lean();
            identity = await AibotIdentity.create({
              userId: phoneUser._id,
              platform: 'wecom',
              botRef: bot?._id || null,
              wecomUserid: openId,
              label: phoneUser.nickname || phoneUser.username,
              status: 'active',
              boundAt: new Date(),
              lastMsgAt: new Date(),
            });
          }
          return { ok: true, user: phoneUser, identity, existing: true, matchedByPhone: true };
        }
      }

      let finalUsername = trimmed;
      if (!finalUsername) {
        // 自动派生模式优先级：飞书名+openId尾（同 id 唯一，重名根治）> 手机号（fs_138xxxx）> 平台 ID
        if (displayName && displayName.length >= 2) {
          // 2026-10-26 用户拍板：用户名同步飞书名字和 id——名字可读，id 兊底唯一
          const idTail = String(openId || '').replace(/^ou_/, '').slice(-6) || Date.now().toString(36).slice(-6);
          finalUsername = `${displayName}_${idTail}`;
        } else if (phone) {
          finalUsername = platform === 'feishu' ? `fs_${phone}` : `wx_${phone}`;
        } else {
          const rawId = String(openId || '').replace(/^ou_/, '').trim();
          if (!rawId) return { ok: false, error: 'invalid_username' };
          finalUsername = platform === 'feishu' ? `fs_${rawId.slice(0, 20)}` : `wx_${rawId.slice(0, 20)}`;
        }
        // 同名/截断碰撞：追加时间戳后缀保证唯一
        if (await User.findOne({ username: finalUsername }).lean()) {
          finalUsername = `${finalUsername}_${Date.now().toString(36).slice(-4)}`;
        }
      } else {
        // 显式称呼模式：查重，保持既有语义
        if (await User.findOne({ username: finalUsername }).lean()) {
          return { ok: false, error: 'duplicate_username' };
        }
      }
      const nickname = trimmed || displayName || (platform === 'feishu' ? '飞书用户' : '企微用户');

      // 创建新用户
      const newUser = await User.create({
        username: finalUsername,
        nickname,
        phone: phone || undefined,
        role: 'user',
        plan: 'free',
        authProviders: [],
      });

      // 创建并激活 AibotIdentity
      let identity = null;
      if (platform === 'feishu') {
        const FeishuApp = (await import('../models/FeishuApp.mjs')).default;
        const app = await FeishuApp.findOne({ appId: botId }).select('_id').lean();
        identity = await AibotIdentity.create({
          userId: newUser._id,
          platform: 'feishu',
          feishuAppRef: app?._id || null,
          feishuOpenId: openId,
          feishuUnionId: unionId || '',
          label: nickname,
          status: 'active',
          boundAt: new Date(),
          lastMsgAt: new Date(),
        });
      } else {
        const AibotBot = (await import('../models/AibotBot.mjs')).default;
        const bot = await AibotBot.findOne({ botId }).select('_id').lean();
        identity = await AibotIdentity.create({
          userId: newUser._id,
          platform: 'wecom',
          botRef: bot?._id || null,
          wecomUserid: openId,
          label: nickname,
          status: 'active',
          boundAt: new Date(),
          lastMsgAt: new Date(),
        });
      }

      return { ok: true, user: newUser, identity };
    },
    // 飞书专属免密登录（2026-10-27 升级）：
    // 签发带有 userId + feishuOpenId 的 HMAC 防篡改凭证，支持 24 小时内多次无感复用
    createMagicLoginToken: async (userId, options = {}) => {
      try {
        if (!User) return { ok: false, error: 'deps_unavailable' };
        const openId = options?.openId || '';
        const { createFeishuMagicToken, DEFAULT_EXPIRES_IN_MS } = await import('../services/magicAuthService.mjs');
        const token = createFeishuMagicToken({ userId: String(userId), openId, expiresInMs: DEFAULT_EXPIRES_IN_MS });

        const { buildMagicLoginUrl } = await import('../services/authMail.mjs');
        const url = await buildMagicLoginUrl(token);
        return { ok: true, url, expiresInMin: Math.round(DEFAULT_EXPIRES_IN_MS / 60000) };
      } catch (err) {
        return { ok: false, error: err?.message || 'unknown' };
      }
    },
    // 飞书身份档案（2026-10-26）：openId(+chatId) → name/mobile。
    // 第一层 contact API：应用可见范围内用户（内部），返回 name + mobile；
    // 外部组织用户报 41050 no user authority → 第二层 p2p 会话信息
    // GET /im/v1/chats/:chat_id 的 name 即对方名字（机器人是会话成员，权限已具备）。
    // 两个名字源都拿不到 → { ok:false }，路由层兑底 fs_<openId> 派生。
    getFeishuUserProfile: async (botId, openId, chatId) => {
      try {
        if (!botId || !openId) return { ok: false, error: 'missing_args' };
        const FeishuApp = (await import('../models/FeishuApp.mjs')).default;
        const app = await FeishuApp.findOne({ appId: botId, status: 'active' }).select('appId appSecret').lean();
        if (!app?.appSecret) return { ok: false, error: 'app_secret_missing' };
        const { getTenantAccessToken } = await import('../services/feishuTokenService.mjs');
        const tok = await getTenantAccessToken(app.appId, app.appSecret);
        if (!tok.ok) return { ok: false, error: tok.error || 'token_failed' };
        const headers = { Authorization: `Bearer ${tok.token}` };
        let name = '';
        let mobile = '';
        // 第一层：contact API（可见范围内用户）
        try {
          const res = await fetch(`https://open.feishu.cn/open-apis/contact/v3/users/${encodeURIComponent(openId)}?user_id_type=open_id`, {
            headers,
            signal: AbortSignal.timeout(8000),
          });
          const json = await res.json().catch(() => null);
          if (!json || json.code === 0 || json.code === undefined) {
            name = json?.data?.user?.name || '';
            mobile = json?.data?.user?.mobile || '';
          }
        } catch { /* 落会话信息兑底 */ }
        // 第二层：p2p 会话信息（外部组织用户唯一可靠的名字源）
        if (!name && chatId) {
          try {
            const res2 = await fetch(`https://open.feishu.cn/open-apis/im/v1/chats/${encodeURIComponent(chatId)}?user_id_type=open_id`, {
              headers,
              signal: AbortSignal.timeout(8000),
            });
            const json2 = await res2.json().catch(() => null);
            if (!json2 || json2.code === 0 || json2.code === undefined) {
              name = json2?.data?.name || '';
            }
          } catch { /* 名字兑底失败 → 空 */ }
        }
        if (!name && !mobile) return { ok: false, error: 'no_profile' };
        return { ok: true, name, mobile };
      } catch (err) {
        return { ok: false, error: err?.message || 'unknown' };
      }
    },
    // 单聊「改名」指令：更新展示称呼（User.nickname + 身份 label），登录名 username 不动
    updateUserNickname: async (userId, nickname) => {
      if (!User || !AibotIdentity) return { ok: false, error: 'deps_unavailable' };
      const trimmed = String(nickname || '').replace(/[\s\r\n]+/g, '');
      if (!trimmed || trimmed.length < 2 || trimmed.length > 20) {
        return { ok: false, error: 'invalid_nickname' };
      }
      const user = await User.findByIdAndUpdate(userId, { $set: { nickname: trimmed } }, { new: true }).lean();
      if (!user) return { ok: false, error: 'user_not_found' };
      // 身份 label 同步，便于管理端区分同名用户
      await AibotIdentity.updateMany({ userId }, { $set: { label: trimmed } });
      return { ok: true, nickname: trimmed, username: user.username };
    },
    // 单聊回执用：查询用户携程登录态（纯 DB 读，轻量；null=从未绑定，status 非 active 即不可采集）
    getCtripSessionStatus: async (userId) => {
      if (!User) return null;
      try {
        const CtripSession = (await import('../models/CtripSession.mjs')).default;
        const row = await CtripSession.findOne({ userId: String(userId) }).lean();
        return row ? { status: row.status, lastLoginAt: row.lastLoginAt } : null;
      } catch {
        return null;
      }
    },
    // 企微二期 P0-3:添加监控酒店(口径复刻 POST /hotels/monitor):
    // 测试形态拦截 → normalizeProviderContext → hotelLimit 门 → 查重 →
    // 默认竞对圈(有坐标时 searchNearbyCrossBrand) → upsert → 首采 + 自记 monitor.add 日志。
    addMonitorHotel: async (userId, row) => {
      if (!MonitorList || !User || !OperationLog) return null;
      const { isTestHotel } = await import('../services/scrapeQueue.mjs');
      if (isTestHotel(row || {})) return { ok: false, error: 'test_hotel' };
      const user = await User.findById(userId);
      if (!user) return { ok: false, error: 'user_not_found' };
      const { normalizeProviderContext } = await import('../services/providerCatalog.mjs');
      const ctx = normalizeProviderContext(row || {});
      if (!ctx.providerHotelId || !row?.name) return { ok: false, error: 'missing_info' };
      const count = await MonitorList.countDocuments({ userId, isActive: true });
      const getUserEntitlements = extras?.getUserEntitlements
        || (await import('../services/entitlements.mjs')).getUserEntitlements;
      const ent = await getUserEntitlements(user);
      const hotelLimit = Number(ent?.hotelLimit ?? 1);
      if (count >= hotelLimit) {
        return { ok: false, error: 'limit', hotelLimit, planCode: ent?.code || 'free' };
      }
      const dup = await MonitorList.findOne({ userId, hotelId: ctx.hotelId }).lean().catch(() => null);
      if (dup) return { ok: false, error: 'duplicate', hotelName: dup.name };
      // ②-a 锦江城市码兜底：行未带 cityCode（如携程联想行）时按城市名查表补齐，
      // 供竞争圈 geo 路的锦江城市级候选使用；查不到/查表失败 → 空串，不阻断加监控
      const resolveCityCode = extras?.resolveCityCode
        || (async (city) => (await import('../utils/city-codes.mjs')).resolveCityCodeSafe(city));
      const resolvedCityCode = String(row.cityCode || '').trim()
        || String((await resolveCityCode(String(row.city || '').trim())) || '').trim();
      let nearbyCandidates = [];
      let defaultCompetitors = [];
      if (row.lat != null && row.lng != null) {
        const { searchNearbyCrossBrand } = await import('../services/geoHotelSearch.mjs');
        const { normalizeNearbyCandidateRows, normalizeCompetitorRows } = await import('../services/nearbyContext.mjs');
        const nearbyRows = await searchNearbyCrossBrand({
          lat: row.lat,
          lng: row.lng,
          radiusKm: 10,
          city: String(row.city || ''),
          cityCode: resolvedCityCode,
          providerId: ctx.providerId,
          providerHotelId: ctx.providerHotelId,
          hotelId: ctx.hotelId,
        }).catch(() => []);
        nearbyCandidates = normalizeNearbyCandidateRows(nearbyRows, ctx.hotelId);
        defaultCompetitors = normalizeCompetitorRows(nearbyCandidates, Number(ent?.competitorLimit) || 3);
      }
      const { buildHotelDetailUrl } = await import('../utils/hotel-url.mjs');
      const resolvedDetailUrl = String(row.detailUrl || row.rateUrl || '').trim()
        || buildHotelDetailUrl(ctx.hotelId, { providerId: ctx.providerId, providerHotelId: ctx.providerHotelId });
      const item = await MonitorList.findOneAndUpdate(
        { userId, hotelId: ctx.hotelId },
        {
          hotelId: ctx.hotelId,
          providerId: ctx.providerId,
          providerHotelId: ctx.providerHotelId,
          name: row.name,
          brand: row.brand,
          brandCode: String(row.brandCode || '').trim(),
          city: row.city,
          cityCode: resolvedCityCode,
          lat: row.lat,
          lng: row.lng,
          address: String(row.address || '').trim(),
          detailUrl: resolvedDetailUrl,
          rateUrl: String(row.rateUrl || '').trim(),
          metaUpdatedAt: new Date(),
          isActive: true,
          addedAt: new Date(),
          nearbyCandidates,
          competitorHotels: defaultCompetitors,
          nearbyHotelIds: defaultCompetitors.map((x) => x.hotelId).filter(Boolean),
        },
        { upsert: true, new: true }
      );
      const { triggerScrape } = await import('../services/scrapeService.mjs');
      triggerScrape(user, [item], { manual: true, source: 'monitor_add' })
        .catch((e) => console.error('[aibot] monitor.add immediate scrape failed:', e?.message || e));
      // 携程渠道感知：登录态不可用时立即自动推绑定二维码（不等采集失败再通知），
      // 让用户在「添加成功」的当下就拿到扫码引导；30min 防轰炸与单飞守卫在服务层兑底，
      // 与采集失败钩子（scrapeQueue → handleCtripLoginExpired）互不重复。
      if (ctx.providerId === 'ctrip') {
        import('../services/ctripSessionService.mjs')
          .then(async (m) => {
            const st = await m.resolveCtripProfileDirForUser(String(user._id)).catch(() => ({}));
            if (st?.code === 'CTRIP_LOGIN_WALL' || st?.code === 'CTRIP_NO_SESSION') {
              m.handleCtripLoginExpired({ userId: String(user._id), hotelId: ctx.hotelId, code: st.code })
                .catch((e) => console.error('[aibot] 携程登录态引导推送失败:', e?.message || e));
            }
          })
          .catch((e) => console.error('[aibot] 携程会话预检失败:', e?.message || e));
      }
      await OperationLog.create({
        userId,
        openid: user.openid,
        action: 'monitor.add',
        target: row.name || ctx.hotelId,
        detail: { target: row.name || ctx.hotelId, hotelId: ctx.hotelId, channel: 'aibot' },
        ip: '',
        result: 'success',
        message: '',
      }).catch(() => {});
      return { ok: true, hotelName: item.name, hotelId: item.hotelId, providerId: ctx.providerId, competitorCount: defaultCompetitors.length };
    },
    // 企微二期 P0-3:移除监控酒店(口径复刻 DELETE /hotels/monitor/:hotelId,
    // action 对齐路由侧 monitor.remove;群绑定不自动清理,与 H5 删除行为一致)
    removeMonitorHotel: async (userId, hotelId) => {
      if (!MonitorList || !User || !OperationLog) return null;
      const user = await User.findById(userId);
      if (!user) return { ok: false, error: 'user_not_found' };
      const removed = await MonitorList.findOneAndDelete({ userId, hotelId });
      if (!removed) return { ok: false, error: 'not_found' };
      await OperationLog.create({
        userId,
        openid: user.openid,
        action: 'monitor.remove',
        target: hotelId,
        detail: { target: hotelId, hotelId, channel: 'aibot' },
        ip: '',
        result: 'success',
        message: '',
      }).catch(() => {});
      return { ok: true, hotelName: removed.name, hadCompetitors: (removed.competitorHotels || []).length };
    },
    // 企微二期 P0-4:竞争圈列表+冷却状态(纯读,增删流程的数据源。
    // 注意操作对象是 MonitorList.competitorHotels 配置圈,与「竞对」比价视图渲染的
    // nearby 采集快照是两回事——快照无 hotelId 无法下钻,配置圈才可增删)
    // 候选挑选流数据源（2026-10-25）：有坐标 → 现场跨品牌 geo 检索（同 addMonitorHotel/补圈口径）；
    // 无坐标回落 nearbyCandidates 快照（首采前添加时的唯一来源）。rows 为空与 hasGeo 分开表达，
    // 供命令层区分「待首采」与「真无候选」两种空态。
    getCompetitorCandidates: async (userId, hotelId) => {
      if (!MonitorList || !User) return null;
      const user = await User.findById(userId);
      if (!user) return { ok: false, error: 'user_not_found' };
      const item = await MonitorList.findOne({ userId, hotelId }).lean().catch(() => null);
      if (!item) return { ok: false, error: 'not_found' };
      const { normalizeNearbyCandidateRows } = await import('../services/nearbyContext.mjs');
      const hasGeo = item.lat != null && item.lng != null;
      if (hasGeo) {
        try {
          const { searchNearbyCrossBrand } = await import('../services/geoHotelSearch.mjs');
          const geoRows = await searchNearbyCrossBrand({
            lat: item.lat,
            lng: item.lng,
            radiusKm: 10,
            city: String(item.city || ''),
            cityCode: String(item.cityCode || ''),
            providerId: item.providerId,
            providerHotelId: item.providerHotelId,
            hotelId: item.hotelId,
          }).catch(() => []);
          const rows = normalizeNearbyCandidateRows(geoRows, item.hotelId);
          if (rows.length) return { ok: true, rows, hasGeo: true };
          // geo 现场检索为空时也回落快照（快照可能已有补圈候选）
          const snapshotRows = normalizeNearbyCandidateRows(Array.isArray(item.nearbyCandidates) ? item.nearbyCandidates : [], item.hotelId);
          return { ok: true, rows: snapshotRows, hasGeo: true };
        } catch (e) {
          console.error('[aibot] getCompetitorCandidates geo 检索失败:', e?.message || e);
        }
      }
      const snapshotRows = normalizeNearbyCandidateRows(Array.isArray(item.nearbyCandidates) ? item.nearbyCandidates : [], item.hotelId);
      return { ok: true, rows: snapshotRows, hasGeo };
    },
    // 附近门店（2026-11-03 方案 A）：飞书位置消息 → 华住/锦江各最多 10 家，合并后按距离排序。
    // 城市由 geoCityResolver 坐标反查兜底（华住 geo 搜索强依赖城市名），
    // 仅取近 N 家：给 provider 传 limit 减少无谓分页（锦江内部固定 slice 20）。
    searchNearbyHotels: async (lat, lng, options = {}) => {
      const { searchGeoHotels } = await import('../services/geoHotelSearch.mjs');
      const { pickTopPerProvider, mergeOwnCoordinateRows, mergeGeoCacheRows } = await import('./nearbyHotels.mjs');
      const radiusKm = Number(options.radiusKm) > 0 ? Number(options.radiusKm) : 10;
      const res = await searchGeoHotels(lat, lng, '', {
        radiusKm,
        providerIds: ['huazhu', 'jinjiang'],
        limit: 20,
        pageSize: 20,
      });
      // 华住 Poi 搜索是「坐标→吸附最近商圈→商圈前 10 家」，无商圈覆盖区（如绿博大道方特）
      // 自家 0 米的店也会缺席 → 用平台自有坐标库（MonitorList 带坐标的华住/锦江店）兑底合并。
      const ownGeoRows = MonitorList
        ? await MonitorList.find({
            isActive: true,
            providerId: { $in: ['huazhu', 'jinjiang'] },
            lat: { $ne: null },
            lng: { $ne: null },
          }).select('hotelId providerId name brand city lat lng').lean().catch(() => [])
        : [];
      const apiRows = Array.isArray(res?.results) ? res.results : [];
      // 「查询即积累」召回层：GeoHotelCache 本地命中行补充 API 缺席的店
      //（库随每次查询持续变全，商圈吸附/截断的影响衰减；终局可接 B2B 全量灌入）
      let cachedRows = [];
      try {
        const { findGeoRowsNear, upsertGeoHotelRows } = await import('../services/geoCacheStore.mjs');
        cachedRows = await findGeoRowsNear(lat, lng, radiusKm, { providerIds: ['huazhu', 'jinjiang'] });
        // 召回的同时积累：把本次 API 召回行（带官方坐标）写回缓存（异步不 await，不阻塞回执）
        void upsertGeoHotelRows(apiRows.map((r) => ({ ...r, source: 'nearby-query' })));
      } catch { /* 缓存层任何故障都不影响主流程 */ }
      const merged = mergeGeoCacheRows(
        mergeOwnCoordinateRows(
          apiRows,
          ownGeoRows,
          { lat, lng },
          { radiusKm },
        ),
        cachedRows,
        { lat, lng },
        { radiusKm },
      );
      const rows = pickTopPerProvider(merged);
      return {
        ok: true,
        city: String(res?.location?.city || ''),
        rows,
        counts: { total: rows.length },
        errors: res?.errors || [],
      };
    },
    // 「附近 <店名>」锚点：华住店名搜索拿官方坐标做原点（2026-11-04 拍板）。
    // 城市名取自用户监控店（有则用于缩小搜索词域），无监控店时退化用锚点全文搜索。
    resolveNearbyAnchor: async (anchorWord) => {
      const { resolveHuazhuAnchorKeyword } = await import('./nearbyHotels.mjs');
      let cityName = '';
      if (MonitorList) {
        const own = await MonitorList.findOne({ isActive: true, providerId: 'huazhu' }).select('city').lean().catch(() => null);
        cityName = String(own?.city || '').trim();
      }
      return resolveHuazhuAnchorKeyword(anchorWord, { cityName });
    },
    getMonitorCompetitors: async (userId, hotelId) => {
      if (!MonitorList || !User) return null;
      const user = await User.findById(userId);
      if (!user) return { ok: false, error: 'user_not_found' };
      const item = await MonitorList.findOne({ userId, hotelId }).lean();
      if (!item) return { ok: false, error: 'not_found' };
      const { getUserEntitlements } = await import('../services/entitlements.mjs');
      const ent = await getUserEntitlements(user);
      const competitorLimit = Number(ent?.competitorLimit) || 3;
      const cooldownDays = Math.max(0, Number(ent?.competitorChangeCooldownDays) || 0);
      const nextAt = item.competitorNextAdjustAt ? new Date(item.competitorNextAdjustAt).getTime() : 0;
      const rows = (item.competitorHotels || []).map((r, i) => ({
        idx: i + 1,
        hotelId: r.hotelId,
        providerId: r.providerId,
        providerHotelId: r.providerHotelId || '',
        name: r.name,
        brand: r.brand || '',
        distance: r.distance ?? null,
      }));
      return {
        ok: true,
        hotelName: item.name || hotelId,
        rows,
        competitorLimit,
        cooldownDays,
        canAdjustNow: !nextAt || nextAt <= Date.now(),
        nextAdjustAt: nextAt || null,
      };
    },
    // 企微二期 P0-4:竞争圈整体写入(口径复刻 PUT /hotels/monitor/:hotelId/competitors,
    // 四道门走共享 competitorGuard;action 用 monitor.competitors 供 admin 审计)
    updateCompetitors: async (userId, hotelId, incomingRows) => {
      if (!MonitorList || !User || !OperationLog) return null;
      const user = await User.findById(userId);
      if (!user) return { ok: false, error: 'user_not_found' };
      const item = await MonitorList.findOne({ userId, hotelId });
      if (!item) return { ok: false, error: 'not_found' };
      const { getUserEntitlements } = await import('../services/entitlements.mjs');
      const ent = await getUserEntitlements(user);
      const verdict = validateCompetitorChange({ entitlements: ent, item, incomingRows });
      if (!verdict.ok) {
        return {
          ok: false,
          error: verdict.error,
          code: verdict.code,
          remainDays: verdict.remainDays ?? null,
          competitorLimit: verdict.competitorLimit,
        };
      }
      item.competitorHotels = verdict.rows;
      item.nearbyHotelIds = verdict.rows.map((x) => x.hotelId).filter(Boolean);
      item.competitorUpdatedAt = new Date();
      item.competitorNextAdjustAt = verdict.competitorNextAdjustAt;
      await item.save();
      await OperationLog.create({
        userId,
        openid: user.openid,
        action: 'monitor.competitors',
        target: item.name || hotelId,
        detail: { hotelId, target: item.name || hotelId, count: verdict.rows.length, channel: 'aibot' },
        ip: '',
        result: 'success',
        message: '',
      }).catch(() => {});
      return {
        ok: true,
        hotelName: item.name || hotelId,
        rows: verdict.rows.map((r) => ({ hotelId: r.hotelId, name: r.name })),
        competitorLimit: verdict.competitorLimit,
        cooldownDays: verdict.cooldownDays,
        nextAdjustAt: verdict.competitorNextAdjustAt,
      };
    },
    isBindingCodeValid,
  };
}

export function createDaemon({ pool, models } = {}) {
  let started = false;
  let unhook = null;
  let syncTimer = null;
  let bridgeServer = null; // 推送桥 HTTP 服务（daemon 内唯一持有长连接，故由它提供）

  // deps 惰性解析:daemon 独立进程启动时 mongoose.models.* 尚未注册,
  // 首次用到时动态 import 模型并构建 deps;解析后缓存复用。
  // 2026-10-17 护栏：解析后立即校验契约——缺依赖宁可抛错，也不允许多指令静默降级。
  let depsPromise = null;
  function getDeps() {
    if (!depsPromise) {
      depsPromise = (models
        ? Promise.resolve(buildDbDepsFromModels(models))
        : buildDbDeps()).then((deps) => assertDepsContract(deps, { label: 'aibot-daemon', requireIdentity: true }));
    }
    return depsPromise;
  }

  // 连接同步:按 Bot 表(active)建连;逐条容错,单台失败不断整轮。
  async function syncBots() {
    const { AibotBot } = await loadModels();
    let bots = [];
    try {
      bots = await AibotBot.find({ status: 'active' }).select('+botSecret');
    } catch (err) {
      console.error('[aibot] 同步机器人列表失败:', err.message);
      return { connected: 0, error: err.message };
    }
    for (const bot of bots) {
      try {
        const r = await pool.ensure({ botId: bot.botId, secret: bot.botSecret });
        if (!r.reused) {
          // 新建连接(或 secret 变更重建):记录连接时间并清空旧错误
          await AibotBot.updateOne(
            { _id: bot._id },
            { $set: { lastConnectedAt: new Date(), lastError: '' } },
          );
        }
      } catch (err) {
        await AibotBot.updateOne(
          { _id: bot._id },
          { $set: { lastError: `连接失败: ${err.message}` } },
        ).catch(() => {});
        console.error('[aibot] 机器人连接失败:', bot.botId, err.message);
      }
    }
    // 清理:已失效/被删机器人的连接
    const activeIds = new Set(bots.map((b) => b.botId));
    for (const botId of [...pool.clients.keys()]) {
      if (!activeIds.has(botId)) await pool.remove(botId);
    }
    return { connected: activeIds.size };
  }

  // 帧处理:群消息 → 路由 → 回复
  async function onFrame(frameInfo) {
    const client = pool.get(frameInfo.botId);
    if (!client) return;

    // 连接断开事件:记排障信息,不进命令路由;
    // 主动池移除,让下一轮 syncBots(≤15s)立即重建——SDK 对被踢下线不自动重连。
    if (frameInfo.event === 'disconnected_event') {
      try {
        const { AibotBot } = await loadModels();
        await AibotBot.updateOne(
          { botId: frameInfo.botId },
          { $set: { lastError: '连接断开(被新连接踢掉或凭证失效),等待下轮同步' } },
        );
      } catch { /* 统计失败不影响主流程 */ }
      try { await pool.remove(frameInfo.botId); } catch { /* 池移除失败不影响主流程 */ }
      return;
    }

    // 企微通道出站总闸（2026-11-08）：暂停时聊天回复/欢迎语一并静默（通道级暂停语义，
    // 配置恢复即恢复发送；闸带 60s 记忆，故障时放行不扩大）。
    if (await isWecomAibotPaused()) {
      console.log('[aibot] 企微通道暂停中，回复已跳过');
      return;
    }

    // 进会话欢迎不依赖命令路由:真实 enter_chat 事件帧无 text 内容,走 handleAibotCommand 会返回 NO_REPLY,
    // 欢迎语永远发不出。这里直接用欢迎语接口(企微要求进会话必须用 replyWelcome)。
    // 按 chattype 分流:单聊发个人版简短引导(群指令对单聊用户是噪音),群聊发群版指令表。
    if (frameInfo.event === 'enter_chat') {
      try {
        if (typeof client.replyWelcome === 'function') {
          const content = frameInfo.frame?.body?.chattype === 'single'
            ? singleChatWelcome() : helpText();
          await client.replyWelcome(frameInfo.frame, { msgtype: 'text', text: { content } });
        }
      } catch (err) {
        console.error('[aibot] 欢迎语发送失败:', err.message);
      }
      return;
    }

    const deps = await getDeps();

    // 幂等护栏：平台重投递（ACK 超时/网络抖动）会重复推送同一条消息，
    // 不去重会导致用户收到重复回复，群绑定口令甚至被二次消费。
    const msgKey = frameInfo.frame?.body?.msgid || frameInfo.frame?.headers?.req_id;
    if (msgKey && !shouldProcessMessage(`wecom:${frameInfo.botId}:${msgKey}`)) {
      console.log(`[aibot] 重复消息已丢弃 botId=${frameInfo.botId} msgkey=${msgKey}`);
      return;
    }

    // template_card_event(卡片按钮点击):方案 D 卡片交互已回退(企微事件帧回应仅
    // 支持 update_template_card、推送通道渲染方言与流式不一致,2026-10-11 用户拍板
    // 回归纯关键词)。历史卡片残留点击静默忽略,不报错不回复。
    if (frameInfo.event === 'template_card_event') return;

    const out = await handleAibotCommand(frameInfo, deps);
    if (out === HANDLER_NO_REPLY) return;
    const frame = frameInfo.frame;
    try {
      if (frameInfo.event === 'enter_chat' && typeof client.replyWelcome === 'function') {
        // 进入会话只能用欢迎语接口(replyWelcome),普通流式回复会被企微丢弃
        await client.replyWelcome(frame, { msgtype: 'text', text: { content: out.content } });
      } else {
        // 单帧完成式回复(finish=true):命令查询是短事务,不开长流
        const streamId = `stream-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
        await client.replyStream(frame, streamId, out.content, true);
      }
    } catch (err) {
      console.error('[aibot] 回复失败:', err?.message || JSON.stringify(err));
    }
    // 活跃度维护(尽力而为)
    try {
      const { AibotBinding } = await loadModels();
      const chatid = frame?.body?.chatid;
      if (chatid) await AibotBinding.updateOne({ chatid, status: 'active' }, { $set: { lastMsgAt: new Date() } });
    } catch { /* 统计失败不影响主流程 */ }
  }

  return {
    async start() {
      if (started) return;
      started = true;
      unhook = pool.onMessage(onFrame);
      await syncBots();
      syncTimer = setInterval(() => {
        syncBots().catch(() => {});
      }, BOT_SYNC_INTERVAL_MS);
      console.log('[aibot] 守护进程已启动(机器人同步周期 15s)');
      // 推送桥：backend 经 127.0.0.1 HTTP 委托本进程长连接推送（群/单聊）。
      // 启动失败不影响长连接与收消息主功能，仅记错误。
      try {
        bridgeServer = await startBridge({ pool });
      } catch (err) {
        console.error('[aibot] 推送桥启动失败（长连接与收消息不受影响）:', err.message);
      }
    },
    async stop() {
      started = false;
      if (syncTimer) { clearInterval(syncTimer); syncTimer = null; }
      unhook?.();
      await pool.stop();
      if (bridgeServer) {
        await new Promise((r) => bridgeServer.close(r));
        bridgeServer = null;
      }
    },
    syncBots, // 创建/删除机器人后可手动触发(跨进程场景主要靠周期同步)
    onFrame, // 测试直接注入帧
  };
}
