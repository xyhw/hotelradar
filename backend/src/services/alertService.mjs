// src/services/alertService.mjs - 预警检测与推送
import Alert from '../models/Alert.mjs';
import AlertRule from '../models/AlertRule.mjs';
import ScrapeRecord from '../models/ScrapeRecord.mjs';
import User from '../models/User.mjs';
import dayjs from 'dayjs';
import * as wecomBot from './wecomBotService.mjs';
import * as notifyChannels from './notifyChannels.mjs';
import { ensureBaselineAlertRules } from './alertRuleDefaults.mjs';
import { getPlanDefinition, getUserEntitlements } from './entitlements.mjs';
import MonitorList from '../models/MonitorList.mjs';
import { buildCompareAlertSignals, buildCompetitorAlertSignals } from './compareService.mjs';
import { scheduleOutboundRetry, shouldRetryResult } from './outboundRetry.mjs';

const ALERT_TYPE_BY_METRIC = {
  price_change_pct: 'price_change',
  min_price: 'price_change',
  sold_out_rate: 'sold_out',
  consecutive_soldout_3d: 'sold_out',
  min_stock: 'stock_low',
  low_stock_count: 'stock_low',
  weekend_surge_pct: 'weekend_surge',
  competitor_price_below_mine: 'competitor_price',
  competitor_soldout_chance: 'competitor_opportunity',
  competitor_price_increase: 'competitor_price',
  competitor_price_decrease: 'competitor_price',
  competitor_stock_release: 'competitor_opportunity',
};

export function buildCompetitorAlertPath(hotelId, competitorHotelId) {
  const mainId = String(hotelId || '').trim();
  const competitorId = String(competitorHotelId || '').trim();
  if (!mainId) return '/circle';
  if (!competitorId) return '/circle?h=' + encodeURIComponent(mainId);
  return '/circle/competitor/' + encodeURIComponent(competitorId) + '?h=' + encodeURIComponent(mainId);
}

function roundAlertValue(n) {
  return Math.round(Number(n) * 100) / 100;
}

// 应用内始终保存告警记录；企微提醒按全局/门店策略发送。
export async function pushAlertNotification(user, rule, value, latest, prev, deps = defaultPushDeps()) {
  const binding = await deps.findActiveBindingByHotel?.(user?._id, latest?.hotelId);
  // B2 套餐门控：群消息通知按套餐限制，免费档强制私聊；
  // deps 未注入权益读取时回退旧逻辑（兼容既有测试桩与降级场景）
  let groupAllowed = true;
  try {
    const planDef = deps.getPlanDefinition ? await deps.getPlanDefinition(user?.plan || 'free') : null;
    if (planDef) groupAllowed = planDef.wecomGroupNotifyEnabled === true;
  } catch { groupAllowed = true; }
  const legacyBoth = groupAllowed && (user?.alertPushMode === 'both' || user?.alertPushMode === 'group');
  const mode = (groupAllowed && binding?.alertMode) || (legacyBoth ? 'both' : 'private');
  if (mode === 'private') {
    const single = await pushSingleNotification(user, rule, value, latest, prev, deps);
    return single || { success: false, skipped: 'no_private_identity' };
  }
  return pushViaAibot(user, rule, value, latest, prev, deps, binding);
}

// aibot 通道依赖注入(守护进程外生产默认实现;测试注入桩)
function defaultPushDeps() {
  return {
    // B2：套餐权益读取（免费档强制私聊等）
    getPlanDefinition: (plan) => getPlanDefinition(plan),
    // 企微通道暂停开关（2026-11-05 拍板）：生产默认实现读 admin.channels 后台配置；
    // 后台停用 wecom_webhook → 群 webhook 跳过、告警退化为纯私聊（可随时恢复）。
    isChannelEnabled: (code) => notifyChannels.isChannelEnabled(code),
    // 找该用户某酒店的群绑定(userId+hotelId 双键,防多用户同店互串),
    // 并解析出该绑定使用的集团机器人
    findActiveBindingByHotel: async (userId, hotelId) => {
      const AibotBinding = (await import('../models/AibotBinding.mjs')).default;
      const AibotBot = (await import('../models/AibotBot.mjs')).default;
      // lean 对象没有 select:false 字段——webhookKey 需显式 select
      const b = await AibotBinding.findOne({ userId, hotelId, status: { $in: ['active', 'pending'] } })
        .select('+webhookKey').lean();
      if (!b) return null;
      const bot = b.botRef
        ? await AibotBot.findOne({ _id: b.botRef }).select('botId label status').lean()
        : null;
      return { ...b, bot };
    },
    findActiveIdentity: async (userId) => {
      const { findActiveUserIdentity } = await import('./userNotificationDispatch.mjs');
      const identity = await findActiveUserIdentity(userId);
      if (!identity) return null;
      // 保持向后兼容：为既有企微单测与断言注入兼容字段
      return identity;
    },
    // 双平台并存：告警向所有已配对平台扇出（H5 承诺「企微和飞书都能收到」）
    findActiveIdentities: async (userId) => {
      const { findAllActiveUserIdentities } = await import('./userNotificationDispatch.mjs');
      return findAllActiveUserIdentities(userId);
    },
    sendAibotUserMsg: async (target, payload) => {
      // 三线统一接线：单源分发器按 target 平台形态自动选卡片/text + 方言降级
      const { sendRichByTarget } = await import('./userNotificationDispatch.mjs');
      return sendRichByTarget(target, payload);
    },
    sendAibotAlertCard: async (bindingCtx, payload) => {
      const { sendAibotAlertCard } = await import('./aibot/outbound.mjs');
      return sendAibotAlertCard(bindingCtx, payload);
    },
    sendWecomBotText: (key, opts) => wecomBot.sendWecomBotText(key, opts),
    // 群 webhook 主通道成败回写绑定,H5 才能看见通道失效红字。失败不抛,不影响推送主流程。
    recordBindingPushError: async (bindingId, message) => {
      if (!bindingId) return;
      const AibotBinding = (await import('../models/AibotBinding.mjs')).default;
      await AibotBinding.updateOne(
        { _id: bindingId },
        { $set: { lastError: String(message || '').slice(0, 200) } },
      ).catch(() => {});
    },
  };
}

// 单聊腿文案 = 群腿同源数据 + 个人化引导:严重度分级解读 + 可执行的下一步。
// text 无 markdown 语法(企微单聊长连接同 text 语义),保持纯文本。
// pushSingleNotification(兑底腿)与 pushSingleSupplement(双推腿)共用。
const SEVERITY_HINT = {
  high: '价格或库存正在出状况，建议马上处理',
  medium: '值得今天看完，不急但别拖',
  low: '小问题，有空再看就行',
};

function buildSingleAlertContent(rule, value, latest, prev, severity) {
  const base = wecomBot.buildWecomAlertContent({
    type: resolveAlertType(rule.metric),
    severity,
    title: rule?.name || '监控告警',
    detail: buildAlertDetailText(rule, value, latest, prev),
    actionUrl: `/hotel/${latest?.hotelId || ''}`,
  });
  const hotelName = latest?.hotelName || latest?.hotelId || '该门店';
  return [
    base,
    '',
    `💡 ${SEVERITY_HINT[severity]}。`,
    // 2026-11-05：告警纯通知化——不再引导回复指令（未来无告警互动），改为 H5 查看引导
    rule?.actionSuggestion
      ? `💡 这么做：${rule.actionSuggestion}`
      : `💡 具体数据与房型明细，到 H5「${hotelName}」详情页查看`,
  ].join('\n');
}

async function pushSingleNotification(user, rule, value, latest, prev, deps) {
  if (typeof deps.sendAibotUserMsg !== 'function') return null;

  // 双平台并存时向「所有」已配对平台扇出（H5 承诺「企微和飞书都能收到」）。
  // 优先用复数接口 findActiveIdentities；旧 deps 只有单条接口时向后兼容。
  let identities;
  if (typeof deps.findActiveIdentities === 'function') {
    identities = (await deps.findActiveIdentities(user?._id)) || [];
  } else if (typeof deps.findActiveIdentity === 'function') {
    const single = await deps.findActiveIdentity(user?._id);
    identities = single ? [single] : [];
  } else {
    return null;
  }
  // 过滤掉未配对/凭证不全的形态
  identities = identities.filter((id) => (id?.botId && id?.wecomUserid) || (id?.appId && id?.openId));
  if (!identities.length) return null;

  const severity = ['low', 'medium', 'high'].includes(rule.severity) ? rule.severity : 'medium';
  const content = buildSingleAlertContent(rule, value, latest, prev, severity);

  // 逐个平台发送：一个平台挂了不能拖垮另一个（部分成功也算送达）
  const results = [];
  for (const identity of identities) {
    const isFeishu = !!(identity.appId && identity.openId);
    const platform = isFeishu ? 'feishu' : 'wecom';
    const target = isFeishu
      ? { appId: identity.appId, openId: identity.openId }
      : { botId: identity.botId, userid: identity.wecomUserid };
    try {
      const r = await deps.sendAibotUserMsg(target, { content });
      results.push({
        platform,
        ok: r?.ok === true || r?.success === true,
        error: r?.error,
        skipped: r?.skipped,
        retryable: shouldRetryResult(r),
      });
    } catch (err) {
      results.push({ platform, ok: false, error: err?.message || '发送异常', retryable: true });
    }
  }

  const delivered = results.filter((r) => r.ok).map((r) => r.platform);
  const failed = results.filter((r) => !r.ok);

  if (delivered.length) {
    if (failed.length) {
      console.warn(
        `[alert] 私聊告警部分平台送达 成功=[${delivered.join(',')}] 失败=[${failed.map((f) => `${f.platform}:${f.error || '未知'}`).join(',')}] 用户=${user?._id || '-'} 门店=${latest?.hotelName || latest?.hotelId || '-'}`,
      );
    }
    return {
      success: true,
      channel: 'single',
      channels: delivered,
      ...(failed.length
        ? { partial: true, failures: failed.map((f) => ({ platform: f.platform, error: f.error })) }
        : {}),
    };
  }

  // ---- 全部平台失败 ----
  const retryableFailed = failed.filter((f) => f.retryable);
  if (retryableFailed.length) {
    // 2026-10-17 可靠性修复：真实发送失败（网络抖动/限流/机器人离线）不再永久丢失，
    // 排入退避重试队列；重试时只重试当时失败的平台，不重复轰炸已送达的。
    const ruleKey = String(rule?._id || rule?.metric || 'rule');
    const hotelKey = String(latest?.hotelId || 'hotel');
    const failedPlatforms = retryableFailed.map((f) => f.platform);
    scheduleOutboundRetry({
      // 同一分钟内同规则同门店告警只排一条：防多链路重复触发把用户埋了
      key: `alert:${user?._id}:${hotelKey}:${ruleKey}:${Math.floor(Date.now() / 60000)}`,
      context: {
        userId: String(user?._id || ''),
        hotelId: hotelKey,
        hotelName: latest?.hotelName || hotelKey,
        ruleName: rule?.name || ruleKey,
        platforms: failedPlatforms,
      },
      // 重试时重新解析身份：用户可能在重试窗口内重新配对了机器人
      send: async () => {
        const fresh = typeof deps.findActiveIdentities === 'function'
          ? ((await deps.findActiveIdentities(user?._id)) || [])
          : [await deps.findActiveIdentity?.(user?._id)].filter(Boolean);
        const targets = fresh.filter((id) => (
          failedPlatforms.includes(id?.appId && id?.openId ? 'feishu' : 'wecom')
          && ((id?.botId && id?.wecomUserid) || (id?.appId && id?.openId))
        ));
        if (!targets.length) return { ok: false, skipped: 'no_private_identity' };
        let anyOk = false;
        let lastError = '';
        for (const id of targets) {
          const t = id.appId && id.openId
            ? { appId: id.appId, openId: id.openId }
            : { botId: id.botId, userid: id.wecomUserid };
          const r = await deps.sendAibotUserMsg(t, { content });
          if (r?.ok === true || r?.success === true) anyOk = true;
          else lastError = r?.error || lastError;
        }
        return { ok: anyOk, error: anyOk ? '' : (lastError || '重试发送失败') };
      },
    });
  } else {
    console.warn(
      `[alert] 私聊告警未发出（非发送失败，重试无意义）用户=${user?._id || '-'} 门店=${latest?.hotelName || latest?.hotelId || '-'} 原因=${failed.map((f) => f.error || '未配对/无身份').join(',')}`,
    );
  }

  return { success: false, failures: failed.map((f) => ({ platform: f.platform, error: f.error })) };
}

async function pushSingleSupplement(user, rule, value, latest, prev, deps) {
  const result = await pushSingleNotification(user, rule, value, latest, prev, deps);
  // 失败已在 pushSingleNotification 内按「可重试/不可重试」分流并带上下文记日志，此处不再重复刷
  return result;
}

// 双通时仅向该门店绑定的群 Webhook 发消息；缺失/失败均由个人单聊兜底。
async function pushViaAibot(user, rule, value, latest, prev, deps, bindingOverride) {
  const binding = bindingOverride ?? await deps.findActiveBindingByHotel(user?._id, latest?.hotelId);
  // 双平台并存：只要有任一已配对平台就继续（具体逐平台发送在 pushSingleNotification）
  let hasIdentity = false;
  if (typeof deps.findActiveIdentities === 'function') {
    const list = (await deps.findActiveIdentities(user?._id)) || [];
    hasIdentity = list.some((id) => (id?.botId && id?.wecomUserid) || (id?.appId && id?.openId));
  } else {
    const identity = await deps.findActiveIdentity?.(user?._id);
    hasIdentity = !!((identity?.botId && identity?.wecomUserid) || (identity?.appId && identity?.openId));
  }
  if (!hasIdentity) return { success: false, skipped: 'no_private_identity' };

  const severity = ['low', 'medium', 'high'].includes(rule.severity) ? rule.severity : 'medium';
  const content = wecomBot.buildWecomAlertContent({
    type: resolveAlertType(rule.metric),
    severity,
    title: rule?.name || '监控告警',
    detail: buildAlertDetailText(rule, value, latest, prev),
    actionUrl: `/hotel/${latest?.hotelId || ''}`,
  });
  // 2026-11-05：告警纯通知化——群文案不再引导 @机器人 互动，只保留 H5 查看入口
  const groupContent = [content, '', '💡 完整数据与房型明细，请到 H5 网页版查看。'].join('\n');

  let groupOk = false;
  let groupError = '';
  // 企微通道暂停开关（2026-11-05 拍板）：后台关闭 wecom_webhook → 群 webhook 跳过，
  // 告警退化为纯私聊（飞书单聊不受影响）；deps 未注入时视为启用（降级兼容）。
  let channelGateOk = true;
  if (typeof deps.isChannelEnabled === 'function') {
    try { channelGateOk = (await deps.isChannelEnabled('wecom_webhook')) === true; } catch { channelGateOk = true; }
  }
  if (binding?.webhookKey && channelGateOk) {
    const sent = await deps.sendWecomBotText(binding.webhookKey, { content: groupContent });
    groupOk = sent?.success === true;
    groupError = groupOk ? '' : sent?.error || 'webhook 发送失败';
    await deps.recordBindingPushError?.(binding._id, groupError);
  } else if (!channelGateOk) {
    groupError = '企微群通道已在后台暂停';
  } else {
    groupError = '该门店未配置群 Webhook';
  }

  const single = await pushSingleSupplement(user, rule, value, latest, prev, deps);
  // 注意：single 可能为 { success:false, failures }（真失败）——不能当 truthy 判成功
  const singleOk = single?.success === true;
  if (groupOk && singleOk) return { success: true, channels: ['group', 'single'] };
  if (groupOk) return { success: true, partial: true, channels: ['group'], error: '私聊保底发送失败' };
  if (singleOk) {
    return {
      success: true,
      partial: true,
      channels: ['single'],
      ...(single?.channels ? { privateChannels: single.channels } : {}),
      ...(single?.failures ? { failures: single.failures } : {}),
      error: groupError,
    };
  }
  return {
    success: false,
    ...(single?.failures ? { failures: single.failures } : {}),
    error: `${groupError}; 私聊保底发送失败`,
  };
}

// 告警详情文案:由规则与新旧值拼出人类可读的一行描述
function formatAlertOperator(rule) {
  const threshold = formatAlertMetricValue(rule.metric, rule.threshold);
  const thresholdMax = formatAlertMetricValue(rule.metric, rule.thresholdMax);
  switch (rule.operator) {
    case 'gt': return `高于 ${threshold}`;
    case 'gte': return `达到或超过 ${threshold}`;
    case 'lt': return `低于 ${threshold}`;
    case 'lte': return `不高于 ${threshold}`;
    case 'eq': return `等于 ${threshold}`;
    case 'between': return `介于 ${threshold} 至 ${thresholdMax}`;
    default: return '符合设定条件';
  }
}

function buildAlertDetailText(rule, value, latest, prev) {
  if (latest?.alertDetailText) {
    return [latest.alertDetailText, rule?.actionSuggestion ? `💡 这么做：${rule.actionSuggestion}` : ''].filter(Boolean).join('\n');
  }
  const hotelName = latest?.hotelName || '';
  const formatted = formatAlertMetricValue(rule.metric, value);
  const metricLabel = ALERT_METRIC_LABELS[rule.metric] || rule.metric || '指标';
  const parts = [hotelName, `${metricLabel} ${formatAlertOperator(rule)}`, `当前值 ${formatted}`];
  const minPrice = Number(latest?.minPrice || 0);
  if (minPrice > 0) parts.push(`最低价 ¥${minPrice}`);
  const prevPrice = Number(prev?.minPrice || 0);
  if (prevPrice > 0) parts.push(`前值 ¥${prevPrice}`);
  return parts.filter(Boolean).join(' / ');
}

const ALERT_METRIC_LABELS = {
  min_price: '最低价',
  price_change_pct: '价格变动幅度',
  weekend_surge_pct: '周末溢价幅度',
  sold_out_rate: '售罄率',
  consecutive_soldout_3d: '连续售罄天数',
  low_stock_count: '紧张房型数',
  min_stock: '最小库存',
  competitor_price_below_mine: '竞对价格低于我方',
  competitor_soldout_chance: '竞对售罄机会',
};

// 旧通道（微信公众号模板消息）已随「告警走企微群」重构下线：
// pushChannel==='app' 直接视为纯应用内展示，外部推送一律跳过。
// wechatMpService 本身仍服务微信登录/授权与 Admin 配置，此处不再引用。

export function resolveAlertType(metric) {
  return ALERT_TYPE_BY_METRIC[String(metric || '')] || 'custom';
}

export function formatAlertMetricValue(metric, value) {
  const num = Number(value);
  if (!Number.isFinite(num)) return '-';
  const rounded = roundAlertValue(num);
  if (/pct|rate/.test(String(metric || ''))) {
    return `${rounded}%`;
  }
  return `${rounded}`;
}

function evaluateRule(rule, value) {
  switch (rule.operator) {
    case 'gt': return value > Number(rule.threshold || 0);
    case 'gte': return value >= Number(rule.threshold || 0);
    case 'lt': return value < Number(rule.threshold || 0);
    case 'lte': return value <= Number(rule.threshold || 0);
    case 'eq': return value === Number(rule.threshold || 0);
    case 'between': {
      const min = Number(rule.threshold || 0);
      const max = Number(rule.thresholdMax ?? Number.MAX_SAFE_INTEGER);
      return value >= min && value <= max;
    }
    default: return false;
  }
}

export function buildMetricValue(metric, ctx) {
  const { latest, prev, recent3 } = ctx;
  switch (metric) {
    case 'min_price':
      return Number(latest?.minPrice || 0);
    case 'price_change_pct': {
      if (!prev?.minPrice || !latest?.minPrice) return null;
      return ((latest.minPrice - prev.minPrice) / prev.minPrice) * 100;
    }
    case 'sold_out_rate':
      return Number(latest?.soldOutRate || 0);
    case 'min_stock': {
      const rooms = latest?.rooms || [];
      const stocks = rooms.map((r) => Number(r.stock || 0)).filter((stock) => stock > 0);
      if (!stocks.length) return null;
      return Math.min(...stocks);
    }
    case 'low_stock_count': {
      const rooms = latest?.rooms || [];
      return rooms.filter(r => Number(r.stock || 0) > 0 && Number(r.stock || 0) <= 2).length;
    }
    case 'consecutive_soldout_3d': {
      // 连续3天售罄：用最新记录(今天)+往前数最多3天。缺天数据不阻断判断，
      // 只要可比的最近几天都高售罄即视为命中，避免昨日记缺失导致永远不触发。
      const scored = [
        latest,
        ...(recent3 || [])
          .filter((r) => String(r?.date) !== String(latest?.date))
          .sort((a, b) => String(b.date || '').localeCompare(String(a.date || ''))),
      ]
        .filter((r) => r && Number.isFinite(Number(r?.soldOutRate)))
        .slice(0, 3);
      if (scored.length < 3) return 0;
      return scored.every((r) => Number(r.soldOutRate || 0) >= 90) ? 1 : 0;
    }
    case 'weekend_surge_pct': {
      const dow = dayjs().day();
      if (!(dow === 4 || dow === 5) || !prev?.minPrice || !latest?.minPrice) return null;
      return ((latest.minPrice - prev.minPrice) / prev.minPrice) * 100;
    }
    default:
      return null;
  }
}


/**
 * 采集完成后检测预警条件
 * @param {ObjectId} userId
 * @param {string} hotelId
 * @param {Object} latest - 最新采集记录
 */
// 对比类预警：竞对补采落库后触发。对比 metric 对所有套餐开放（免费留存钩子）。
// B2 套餐重设计：checkAlerts 已对免费版开放（企微私聊通道），此处同步传入档位定义。
export async function checkCompareAlerts(userId, hotelId, latest) {
  const user = await User.findById(userId);
  if (!user || !user.isPlanActive()) return;

  const planDef = await getUserEntitlements(user);
  await ensureBaselineAlertRules(userId, planDef);

  const monitor = await MonitorList.findOne({ userId, hotelId: String(hotelId) }).lean();
  if (!monitor) return;

  // 竞对列表：主店最新快照的 nearby（与 compare 口径一致）
  const myLatest = await ScrapeRecord.findOne({ userId, hotelId: String(hotelId) })
    .sort({ scrapedAt: -1 }).lean();
  if (!myLatest) return;
  const nearby = Array.isArray(myLatest.nearby) ? myLatest.nearby : [];
  if (!nearby.length) return;

  const previousNearbyRecord = await ScrapeRecord.findOne({
    userId, hotelId: String(hotelId), date: { $lt: myLatest.date },
    nearby: { $exists: true, $ne: [] },
  }).sort({ date: -1, scrapedAt: -1 }).lean();
  const historyStart = dayjs(myLatest.date).subtract(14, 'day').format('YYYY-MM-DD');
  const historyRecords = await ScrapeRecord.find({
    userId, hotelId: String(hotelId), date: { $gte: historyStart, $lt: myLatest.date },
    nearby: { $exists: true, $ne: [] },
  }).select({ date: 1, nearby: 1 }).sort({ date: 1, scrapedAt: 1 }).lean();
  const historyByName = new Map();
  for (const record of historyRecords) {
    for (const item of Array.isArray(record.nearby) ? record.nearby : []) {
      if (!item?.name || !(Number(item.minPrice) > 0)) continue;
      const rows = historyByName.get(item.name) || [];
      rows.push({ date: record.date, price: Number(item.minPrice) });
      historyByName.set(item.name, rows);
    }
  }
  const previousNearby = Array.isArray(previousNearbyRecord?.nearby) ? previousNearbyRecord.nearby : [];
  const currentStockRecords = [];
  const previousStockRecords = [];
  for (const n of nearby) {
    const compId = String(n.hotelId || n.providerHotelId || '');
    if (!compId) continue;
    const [current, previous] = await Promise.all([
      ScrapeRecord.findOne({ userId, hotelId: compId }).sort({ scrapedAt: -1 }).lean(),
      ScrapeRecord.findOne({ userId, hotelId: compId, date: { $lt: myLatest.date } }).sort({ date: -1, scrapedAt: -1 }).lean(),
    ]);
    if (current) currentStockRecords.push({ name: n.name || current.hotelName, hotelId: compId, soldOutRate: current.soldOutRate });
    if (previous) previousStockRecords.push({ name: n.name || previous.hotelName, hotelId: compId, soldOutRate: previous.soldOutRate });
  }
  const marketSignals = buildCompetitorAlertSignals(nearby, previousNearby, currentStockRecords, previousStockRecords);
  const marketRules = await AlertRule.find({
    userId, enabled: true,
    metric: { $in: ['competitor_price_increase', 'competitor_price_decrease', 'competitor_soldout_chance', 'competitor_stock_release'] },
    $or: [{ scope: 'global' }, { scope: 'hotel', hotelId }],
  }).lean();
  for (const rule of marketRules) {
    for (const signal of marketSignals) {
      let value = 0;
      if (rule.metric === 'competitor_price_increase') value = Math.max(0, Number(signal.priceDiff || 0));
      else if (rule.metric === 'competitor_price_decrease') value = Math.max(0, -Number(signal.priceDiff || 0));
      else if (rule.metric === 'competitor_soldout_chance') value = Number(signal.soldOutRate ?? 0);
      else if (rule.metric === 'competitor_stock_release' && signal.stockReleased) value = 1;
      if (!value || !evaluateRule(rule, value)) continue;
      const since = new Date(Date.now() - Math.max(1, Number(rule.cooldownMinutes || 60)) * 60000);
      const exists = await Alert.findOne({
        userId, hotelId, ruleId: rule._id, 'basis.competitorName': signal.name,
        $or: [{ sentAt: { $gte: since } }, { lastSeenAt: { $gte: since } }],
      });
      if (exists) continue;
      const direction = signal.priceDiff > 0 ? '涨价' : '降价';
      let detail;
      if (rule.metric === 'competitor_stock_release') {
        detail = `竞对「${signal.name}」售罄率从 ${signal.previousSoldOutRate}% 降至 ${signal.soldOutRate}%，可能新增可售房量。`;
      } else if (rule.metric === 'competitor_soldout_chance') {
        detail = `竞对「${signal.name}」售罄率已达 ${signal.soldOutRate}%，接近满房。`;
      } else {
        detail = `竞对「${signal.name}」${direction} ¥${Math.abs(signal.priceDiff)}，今日 ¥${signal.currentPrice}，昨日 ¥${signal.previousPrice}。`;
        const history = historyByName.get(signal.name) || [];
        const sevenDayStart = dayjs(myLatest.date).subtract(7, 'day').format('YYYY-MM-DD');
        const lastSevenDays = history.filter((row) => row.date >= sevenDayStart);
        if (lastSevenDays.length) {
          const prices = lastSevenDays.map((row) => row.price);
          const min = Math.min(...prices);
          const max = Math.max(...prices);
          const outOfRange = signal.currentPrice < min || signal.currentPrice > max;
          const rangeLabel = signal.currentPrice < min ? '低于' : '高于';
          detail += `\n${outOfRange ? `⚠️ ${rangeLabel}` : '处于'}近7天价格区间 ¥${min}~¥${max}${outOfRange ? '，属于大动作' : '，属于常规波动'}。`;
        }
        const weekAgo = dayjs(myLatest.date).subtract(7, 'day').format('YYYY-MM-DD');
        const sameDay = history.slice().reverse().find((row) => row.date === weekAgo);
        if (sameDay) detail += `上周同日 ¥${sameDay.price}。`;
      }
      const { alert: created, isNew } = await recordOrAggregateAlert({
        userId, hotelId, hotelName: latest?.hotelName || myLatest.hotelName || '',
        type: resolveAlertType(rule.metric), ruleId: rule._id, scrapeRecordId: myLatest._id || null,
        ruleName: rule.name, title: `${latest?.hotelName || myLatest.hotelName || ''} · ${rule.name}`,
        detail, severity: rule.severity || 'medium',
        basis: {
          metric: rule.metric, value, operator: rule.operator, threshold: rule.threshold,
          competitorHotelId: signal.hotelId, competitorName: signal.name,
          previousPrice: signal.previousPrice, currentPrice: signal.currentPrice,
          priceDiff: signal.priceDiff, previousSoldOutRate: signal.previousSoldOutRate,
          soldOutRate: signal.soldOutRate, eventDate: myLatest.date || null,
          eventSlot: myLatest.scrapedAt || null, eventScope: 'today',
        },
        actionSuggestion: rule.actionSuggestion || '',
        actionUrl: buildCompetitorAlertPath(hotelId, signal.hotelId),
        sentAt: new Date(),
      });
      const pushLatest = { ...latest, alertDetailText: detail };
      if (isNew && rule.notifyMode !== 'silent') {
        Promise.resolve().then(() => pushAlertNotification(user, rule, value, pushLatest, myLatest))
          .then(async (res) => {
            if (res?.success === true) await Alert.findByIdAndUpdate(created._id, { pushStatus: 'pushed', pushedAt: new Date(), pushError: '', pushChannels: Array.isArray(res?.channels) ? res.channels : [] });
            else if (res?.skipped) await Alert.findByIdAndUpdate(created._id, { pushStatus: 'skipped', pushSkipped: res.skipped, pushError: '' });
          }).catch(async (err) => {
            await Alert.findByIdAndUpdate(created._id, { pushStatus: 'failed', pushError: String(err?.message || err).slice(0, 500) }).catch(() => {});
          });
      }
    }
  }

  // 竞对房型数据：各竞对最新独立 ScrapeRecord
  const compRecords = [];
  for (const n of nearby) {
    const compId = String(n.hotelId || n.providerHotelId || '');
    if (!compId) continue;
    const rec = await ScrapeRecord.findOne({ userId, hotelId: compId })
      .sort({ scrapedAt: -1 }).lean();
    if (rec && Array.isArray(rec.rooms) && rec.rooms.length) {
      compRecords.push({
        hotelId: compId,
        hotelName: n.name || rec.hotelName || '',
        minPrice: rec.minPrice ?? n.minPrice ?? null,
        soldOutRate: rec.soldOutRate ?? null,
        rooms: rec.rooms,
      });
    }
  }
  if (!compRecords.length) return;

  const signals = buildCompareAlertSignals(
    { minPrice: myLatest.minPrice, rooms: myLatest.rooms },
    compRecords
  );
  if (!signals.length) return;

  const rules = await AlertRule.find({
    userId,
    enabled: true,
    metric: { $in: ['competitor_price_below_mine'] },
    $or: [{ scope: 'global' }, { scope: 'hotel', hotelId }],
  }).lean();

  for (const rule of rules) {
    for (const sig of signals) {
      // 价格低于我：竞对同类房型价格差额达到绝对金额阈值。
      let value = 0;
      if (rule.metric === 'competitor_price_below_mine' && sig.gapPct < 0) value = Math.max(0, Math.round((sig.myPrice - sig.compPrice) * 10) / 10);
      if (!value || !evaluateRule(rule, Number(value))) continue;

      const cooldown = Math.max(1, Number(rule.cooldownMinutes || 60));
      const since = new Date(Date.now() - cooldown * 60 * 1000);
      const exists = await Alert.findOne({
        userId, hotelId, ruleId: rule._id,
        'basis.competitorHotelId': sig.competitorHotelId,
        $or: [
          { sentAt: { $gte: since } },
          { lastSeenAt: { $gte: since } },
        ],
      });
      if (exists) continue;

      const hotelName = latest?.hotelName || myLatest.hotelName || '';
      const gapYuan = Math.round((sig.myPrice - sig.compPrice) * 10) / 10;
      const detail = `竞对「${sig.competitorName}」${sig.roomName} ¥${sig.compPrice}，比你低 ¥${gapYuan}。`;

      const { alert: created, isNew } = await recordOrAggregateAlert({
        userId,
        hotelId,
        hotelName,
        type: resolveAlertType(rule.metric),
        ruleId: rule._id,
        scrapeRecordId: myLatest?._id || null,
        ruleName: rule.name,
        title: `${hotelName} · ${rule.name}`,
        detail,
        severity: rule.severity || 'medium',
        basis: {
          metric: rule.metric,
          value: Number(value),
          operator: rule.operator,
          threshold: rule.threshold,
          thresholdMax: rule.thresholdMax ?? null,
          competitorHotelId: sig.competitorHotelId,
          competitorName: sig.competitorName,
          roomName: sig.roomName,
          myPrice: sig.myPrice,
          competitorPrice: sig.compPrice,
          gapPct: sig.gapPct,
          soldOutRate: sig.soldOutRate,
          eventDate: myLatest.date || null,
          eventSlot: myLatest.scrapedAt || null,
          eventScope: 'today',
        },
        actionSuggestion: rule.actionSuggestion || '',
        actionUrl: buildCompetitorAlertPath(hotelId, sig.competitorHotelId),
        sentAt: new Date(),
      });

      // 仅新告警触发推送通道（避免同一天重复推送打扰用户）
      if (isNew && rule.notifyMode !== 'silent') {
        const alertId = created._id;
        const pushLatest = { ...latest, alertDetailText: detail };
        Promise.resolve()
          .then(() => pushAlertNotification(user, rule, Number(value), pushLatest, myLatest))
          .then(async (res) => {
            if (res?.success === true) {
              await Alert.findByIdAndUpdate(alertId, { pushStatus: 'pushed', pushedAt: new Date(), pushError: '', pushChannels: Array.isArray(res?.channels) ? res.channels : [] });
            } else if (res?.skipped) {
              await Alert.findByIdAndUpdate(alertId, { pushStatus: 'skipped', pushSkipped: res.skipped, pushError: '' });
            }
          })
          .catch(async (err) => {
            await Alert.findByIdAndUpdate(alertId, { pushStatus: 'failed', pushError: String(err?.message || err).slice(0, 500) }).catch(() => {});
          });
      }

      console.log(`[alert] 对比预警: ${detail}`);
    }
  }
}

export async function checkAlerts(userId, hotelId, latest) {
  const user = await User.findById(userId);
  if (!user || !user.isPlanActive()) return;

  // B2 套餐重设计：免费版解锁告警检测（企微私聊通道全员开放），种子规则按档位预算
  const planDef = await getUserEntitlements(user);
  await ensureBaselineAlertRules(userId, planDef);

  const yesterday = dayjs().subtract(1, 'day').format('YYYY-MM-DD');
  const prev = await ScrapeRecord.findOne(
    { userId, hotelId, date: yesterday },
    { minPrice: 1, soldOutRate: 1 }
  ).sort({ scrapedAt: -1 });

  const since3 = dayjs().subtract(3, 'day').format('YYYY-MM-DD');
  const recent3 = await ScrapeRecord.find(
    { userId, hotelId, date: { $gte: since3 } },
    { soldOutRate: 1 }
  );

  const rules = await AlertRule.find({
    userId,
    enabled: true,
    $or: [
      { scope: 'global' },
      { scope: 'hotel', hotelId },
    ],
  }).lean();

  const ctx = { latest, prev, recent3 };

  for (const rule of rules) {
    const value = buildMetricValue(rule.metric, ctx);
    if (value === null || value === undefined || Number.isNaN(value)) continue;
    if (!evaluateRule(rule, Number(value))) continue;

    const cooldown = Math.max(1, Number(rule.cooldownMinutes || 60));
    const since = dayjs().subtract(cooldown, 'minute').toDate();
    const exists = await Alert.findOne({
      userId,
      hotelId,
      ruleId: rule._id,
      $or: [
        { sentAt: { $gte: since } },
        { lastSeenAt: { $gte: since } },
      ],
    });
    if (exists) continue;

    const metricLabelMap = {
      min_price: '最低价',
      price_change_pct: '价格变动',
      sold_out_rate: '售罄率',
      min_stock: '最小库存',
      low_stock_count: '紧张房型数',
      consecutive_soldout_3d: '连续3天高售罄',
      weekend_surge_pct: '周末涨幅',
    };

    const metricLabel = metricLabelMap[rule.metric] || rule.metric;
    const displayVal = formatAlertMetricValue(rule.metric, value);
    const title = `${latest.hotelName} · ${rule.name}`;
    const detail = `${metricLabel} 当前值 ${displayVal}，${formatAlertOperator(rule)}`;

    const { alert: created, isNew } = await recordOrAggregateAlert({
      userId,
      hotelId,
      hotelName: latest.hotelName,
      type: resolveAlertType(rule.metric),
      ruleId: rule._id,
      scrapeRecordId: latest?._id || null,
      ruleName: rule.name,
      title,
      detail,
      severity: rule.severity || 'medium',
      basis: {
        metric: rule.metric,
        value: Number(value),
        previousValue: rule.metric === 'price_change_pct' ? Number(prev?.minPrice || 0) : null,
        currentValue: rule.metric === 'price_change_pct' ? Number(latest?.minPrice || 0) : null,
        roomName: rule.metric === 'price_change_pct'
          ? ((latest?.rooms || []).filter((r) => Number(r?.minPrice || 0) > 0).sort((a, b) => Number(a.minPrice || 0) - Number(b.minPrice || 0))[0]?.name || '')
          : '',
        operator: rule.operator,
        threshold: rule.threshold,
        thresholdMax: rule.thresholdMax ?? null,
        eventDate: latest?.date || null,
        eventSlot: latest?.scrapedAt || null,
        eventScope: 'today',
      },
      actionSuggestion: rule.actionSuggestion || '',
      actionUrl: `/hotel/${hotelId}`,
      sentAt: new Date(),
    });

    // 仅新告警触发推送通道（避免同一天重复推送打扰用户）
    if (isNew && rule.notifyMode !== 'silent') {
      const alertId = created._id;
      Promise.resolve()
        .then(() => pushAlertNotification(user, rule, Number(value), latest, prev))
        .then(async (res) => {
          if (res?.success === true) {
            await Alert.findByIdAndUpdate(alertId, { pushStatus: 'pushed', pushedAt: new Date(), pushError: '', pushChannels: Array.isArray(res?.channels) ? res.channels : [] });
          } else if (res?.skipped) {
            await Alert.findByIdAndUpdate(alertId, { pushStatus: 'skipped', pushSkipped: res.skipped, pushError: '' });
            console.log(`[alert] 跳过微信推送: ${res.skipped}`);
          } else if (res?.error) {
            await Alert.findByIdAndUpdate(alertId, { pushStatus: 'failed', pushError: String(res.error).slice(0, 500), pushedAt: new Date() });
          }
        })
        .catch(async (err) => {
          await Alert.findByIdAndUpdate(alertId, { pushStatus: 'failed', pushError: String(err?.message || err).slice(0, 500), pushedAt: new Date() }).catch(() => {});
          console.error('[alert] 微信推送异常:', err?.message);
        });
    }

    console.log(`[alert] 🔔 ${title}`);
  }
}

/**
 * 记录新告警或累加聚合当天已存在的同规则告警（P0 治理核心）
 * 去重维度：同一用户 + 酒店 + 规则 + （竞对告警时）竞对酒店，在同一自然日（today）
 * 若已存在 pending 告警，则不再创建新行，而是累加 occurrenceCount 并更新最新状态。
 * 竞对告警必须把 basis.competitorHotelId 纳入去重键：否则竞对 B 的降价
 * 会覆盖竞对 A 当天已存在的告警明细（张冠李戴），且误判 isNew=false 跳过推送。
 */
export async function recordOrAggregateAlert(payload) {
  const {
    userId,
    hotelId,
    ruleId,
    type,
    hotelName = '',
    ruleName = '',
    title,
    detail,
    severity = 'medium',
    basis = null,
    actionSuggestion = '',
    actionUrl = '',
    scrapeRecordId = null,
    sentAt = new Date(),
  } = payload;

  const startOfDay = dayjs(sentAt).startOf('day').toDate();
  const endOfDay = dayjs(sentAt).endOf('day').toDate();

  // 查找当天同 rule 的 pending 告警（竞对告警按竞对酒店细分去重）
  const competitorHotelId = basis?.competitorHotelId || null;
  const matchExisting = {
    userId,
    hotelId,
    ruleId: ruleId || null,
    status: 'pending',
    sentAt: { $gte: startOfDay, $lte: endOfDay },
  };
  if (competitorHotelId) {
    matchExisting['basis.competitorHotelId'] = competitorHotelId;
  } else {
    // 非竞对告警：排除竞对告警行，防止误匹配到同规则的竞对记录
    matchExisting['basis.competitorHotelId'] = null;
  }
  const existing = await Alert.findOne(matchExisting);

  if (existing) {
    // 累加次数，刷新最新明细与时间
    const updated = await Alert.findByIdAndUpdate(
      existing._id,
      {
        $inc: { occurrenceCount: 1 },
        $set: {
          detail,
          title,
          basis,
          actionSuggestion,
          actionUrl,
          scrapeRecordId,
          lastSeenAt: sentAt,
        },
      },
      { new: true }
    );
    return { alert: updated, isNew: false };
  }

  // 首次触发：新建告警行
  const created = await Alert.create({
    userId,
    hotelId,
    hotelName,
    type,
    ruleId: ruleId || null,
    scrapeRecordId,
    ruleName,
    title,
    detail,
    severity,
    status: 'pending',
    basis,
    actionSuggestion,
    actionUrl,
    occurrenceCount: 1,
    firstSeenAt: sentAt,
    lastSeenAt: sentAt,
    sentAt,
  });

  return { alert: created, isNew: true };
}

/**
 * 告警生命周期归档任务（P0-3 止血治理）
 * 将超过指定天数（默认 7 天）仍为 pending 的老告警自动流转为 expired 状态。
 * 防止历史告警无限制膨胀、永久占用用户的待办视线。
 */
export async function archiveExpiredAlerts(options = {}) {
  const { days = 7, userId = null } = options;
  const cutoff = dayjs().subtract(Number(days), 'day').toDate();

  const query = {
    status: { $in: ['pending', 'processing'] },
    // 主口径：已发送过的按 sentAt 判老；防御：sentAt 缺失（从未推送成功）时用 createdAt 兜底，
    // 避免这类告警永远归档不到（积压成永久未读）
    $or: [
      { sentAt: { $lt: cutoff } },
      { sentAt: null, createdAt: { $lt: cutoff } },
      { sentAt: { $exists: false }, createdAt: { $lt: cutoff } },
    ],
  };
  if (userId) query.userId = userId;

  const res = await Alert.updateMany(query, {
    // 2026-11-05 A2：归档时同步标已读（纯通知语义）——
    // 过期告警不该继续占未读红点（存量 3819 未读中 2535 条超 30 天，永不消）。
    $set: { status: 'expired', isRead: true },
  });

  return res.modifiedCount || 0;
}

