// src/routes/monitor.mjs - 采集触发与状态查询
import { Router } from 'express';
import { authenticate } from '../middleware/auth.mjs';
import MonitorList from '../models/MonitorList.mjs';
import ScrapeRecord from '../models/ScrapeRecord.mjs';
import OperationLog from '../models/OperationLog.mjs';
import AiAdviceFeedback from '../models/AiAdviceFeedback.mjs';
import { triggerScrape } from '../services/scrapeService.mjs';
import ScrapeJob from '../models/ScrapeJob.mjs';
import { opLog } from '../middleware/logger.mjs';
import { getAiRuleConfig } from '../services/aiRuleConfig.mjs';
import { applyLlmAdviceIfEnabled, getCachedRangeAdviceOnly } from '../services/aiAdviceLlm.mjs';
import { getFeedbackBundle, normalizeAdviceFeedbackScope, applyFeedbackSignalToAdvice, getFeedbackSignalWeights, extractAdviceReasonSignals, getCandidateSignalsForScope, getDynamicThresholds, buildRulePatternKeys } from '../services/aiAdviceFeedback.mjs';
import { buildRangeAdviceCore, buildAdviceSignalsBundle, pickPointAdviceWithFallback } from '../services/adviceCore.mjs';
import { buildPriceCompareMatrix, buildCompetitorEvents, buildCompetitorSeries, matchCounterpartRoom, aggregateDaily, buildWeekendPremium, buildGapTrend, buildStockCompare, isMainFormRecord } from '../services/compareService.mjs';
import { cacheGet, cacheSet } from '../config/redis.mjs';
import { getUserEntitlements } from '../services/entitlements.mjs';
import { normalizeProviderContext } from '../services/providerCatalog.mjs';
import { buildNearbyDisplayItem, buildNearbyDisplayRows, resolveNearbySourceRows } from '../services/nearbyContext.mjs';
import dayjs from 'dayjs';
import { getScrapeBusinessDayBounds } from '../utils/scheduleHelper.mjs';

const router = Router();


function sanitizeRoomList(rooms, canSeeStock) {
  const arr = Array.isArray(rooms) ? rooms : [];
  return arr.map((r) => {
    const x = { ...r };
    if (!canSeeStock) {
      delete x.stock;
      if (x.status === '售罄' || x.status === '紧张' || x.status === '偏少') {
        x.status = '';
      }
    }
    return x;
  });
}

function sanitizeRecord(record, canSeeStock) {
  if (!record || typeof record !== 'object') return record;
  const x = { ...record };
  if (Array.isArray(x.rooms)) x.rooms = sanitizeRoomList(x.rooms, canSeeStock);
  if (Array.isArray(x.futurePrices)) {
    x.futurePrices = x.futurePrices.map((d) => {
      const y = { ...d };
      if (Array.isArray(y.rooms)) y.rooms = sanitizeRoomList(y.rooms, canSeeStock);
      if (!canSeeStock) {
        delete y.totalAvailableRooms;
        delete y.soldOutRate;
      }
      return y;
    });
  }
  if (!canSeeStock) {
    delete x.soldOutRate;
    delete x.totalAvailableRooms;
  }
  return x;
}

export function buildMonitorStatusItem(hotel = {}, latest = null, today = dayjs().format('YYYY-MM-DD')) {
  const sparkline = Array.isArray(hotel?.sparkline) ? hotel.sparkline : [];
  const provider = normalizeProviderContext(hotel);
  return {
    hotelId: provider.hotelId,
    providerId: provider.providerId,
    providerHotelId: provider.providerHotelId,
    name: hotel.name,
    city: hotel.city || '',
    brand: hotel.brand || '',
    isActive: hotel.isActive !== false,
    lastScrape: latest?.scrapedAt || null,
    lastDate: latest?.date || null,
    hasToday: latest?.date === today,
    sparkline,
  };
}

export function buildMonitorDetailHotel(hotelId, selected = {}, hotelMeta = {}, monitorItem = null) {
  const provider = normalizeProviderContext({
    hotelId,
    providerId: selected?.providerId || monitorItem?.providerId,
    providerHotelId: selected?.providerHotelId || monitorItem?.providerHotelId,
  });
  return {
    hotelId: provider.hotelId,
    providerId: provider.providerId,
    providerHotelId: provider.providerHotelId,
    hotelName: selected?.hotelName || monitorItem?.name || '',
    city: selected?.city || monitorItem?.city || '',
    brand: selected?.brand || monitorItem?.brand || '',
    address: selected?.address || monitorItem?.address || '',
    roomCount: hotelMeta.roomCount ?? monitorItem?.roomCount ?? null,
    renovationTime: hotelMeta.renovationTime || monitorItem?.renovationTime || '',
  };
}

export function buildMonitorNearbyItem(row = {}, selectedScrapedAt = null) {
  return buildNearbyDisplayItem(row, selectedScrapedAt);
}

export function resolveMonitorNearbySourceRows(selected = null, monitorItem = null) {
  return resolveNearbySourceRows(selected, monitorItem);
}
// GET /api/monitor/status
router.get('/status', authenticate, async (req, res, next) => {
  try {
    const { status = 'all', includeTrend = '' } = req.query;
    const query = { userId: req.user._id, role: { $ne: 'competitor' } };
    if (status === 'active') query.isActive = true;
    if (status === 'paused') query.isActive = false;

    const hotels = await MonitorList.find(query).lean();
    const today = dayjs().format('YYYY-MM-DD');
    const shouldIncludeTrend = ['1', 'true', 'yes', 'y', 'on'].includes(String(includeTrend || '').trim().toLowerCase());

    // 避免 N+1：一次聚合取每个 hotelId 最近一条采集记录
    const hotelIds = hotels.map(h => h.hotelId);
    const latestRecords = hotelIds.length
      ? await ScrapeRecord.aggregate([
          { $match: { userId: req.user._id, hotelId: { $in: hotelIds } } },
          { $sort: { scrapedAt: -1 } },
          {
            $group: {
              _id: '$hotelId',
              scrapedAt: { $first: '$scrapedAt' },
              date: { $first: '$date' },
            }
          }
        ])
      : [];

    const latestMap = new Map(latestRecords.map(r => [String(r._id), r]));
    let sparklineMap = new Map();

    if (shouldIncludeTrend && hotelIds.length) {
      const since7d = dayjs().subtract(6, 'day').format('YYYY-MM-DD');
      const sparklineRows = await ScrapeRecord.aggregate([
        { $match: { userId: req.user._id, hotelId: { $in: hotelIds }, date: { $gte: since7d }, minPrice: { $gt: 0 } } },
        { $sort: { hotelId: 1, date: -1, scrapedAt: -1 } },
        {
          $group: {
            _id: '$hotelId',
            prices: { $push: '$minPrice' },
          }
        }
      ]);
      sparklineMap = new Map(
        sparklineRows.map((row) => [
          String(row._id),
          (Array.isArray(row.prices) ? row.prices : [])
            .map((value) => Number(value || 0))
            .filter((value) => Number.isFinite(value) && value > 0)
            .slice(0, 7)
            .reverse(),
        ])
      );
    }

    const statuses = hotels.map((h) => {
      const latest = latestMap.get(String(h.hotelId));
      return buildMonitorStatusItem({ ...h, sparkline: sparklineMap.get(String(h.hotelId)) || [] }, latest, today);
    });

    res.json({ statuses });
  } catch (err) { next(err); }
});

// POST /api/monitor/refresh - 手动触发采集（各档按 instantScrapeDailyLimit 日配额：free 5 / pro 50 / 连锁 200，B3 判定统一后中间件删除、配额自然生效）
router.post('/refresh',
  authenticate,
  opLog('scrape.trigger', (req) => ({ target: req.body.hotelId || 'all', hotelId: req.body.hotelId })),
  async (req, res, next) => {
    try {
      const { hotelId } = req.body;
      const hotels = hotelId
        ? await MonitorList.find({ userId: req.user._id, hotelId, isActive: true })
        : await MonitorList.find({ userId: req.user._id, isActive: true, role: { $ne: 'competitor' } });

      if (hotels.length === 0) return res.status(404).json({ error: '未找到监控酒店' });

      // 套餐档位限制“立即采集”日次数（各档按 instantScrapeDailyLimit 计；enterprise 200/日同样生效）
      const entitlements = await getUserEntitlements(req.user);
      const dailyLimit = Number(entitlements?.instantScrapeDailyLimit ?? 0);
      // B4：响应携带当日配额（对齐 llmMeta.quota 口径），前端弹窗展示剩余次数；超限文案带升级引导
      let quota = null;
      if (Number.isFinite(dailyLimit) && dailyLimit > 0) {
        const { start: dayStart, end: dayEnd } = getScrapeBusinessDayBounds();
        const used = await OperationLog.countDocuments({
          userId: req.user._id,
          action: 'scrape.trigger',
          createdAt: { $gte: dayStart, $lte: dayEnd },
          result: 'success',
        });
        quota = { limit: dailyLimit, used: used + 1, remaining: Math.max(dailyLimit - used - 1, 0), resetAt: dayEnd.toISOString() };
        if (used >= dailyLimit) {
          const upgradeHint = entitlements?.code === 'free' ? '升级专业版可解锁更多次数' : '升级连锁版可解锁更多次数';
          return res.status(429).json({
            error: `今日立即采集次数已用完（${dailyLimit} 次/日），${upgradeHint}`,
            quota: { limit: dailyLimit, used, remaining: 0, exhausted: true, resetAt: dayEnd.toISOString() },
          });
        }
      }

      const jobIds = await triggerScrape(req.user, hotels, { manual: true });
      if (!Array.isArray(jobIds) || jobIds.length !== hotels.length) {
        const queued = Array.isArray(jobIds) ? jobIds.length : 0;
        throw Object.assign(
          new Error(`立即采集任务未完整入队：请求 ${hotels.length} 家，成功入队 ${queued} 家${queued ? '；已入队任务仍会执行，请勿立即重复点击' : ''}`),
          { status: 503 },
        );
      }
      res.json({
        ok: true,
        message: `立即采集任务已入队（${jobIds.length} 家），结果通常在1-3分钟内更新`,
        jobIds,
        quota,
      });
    } catch (err) { next(err); }
  }
);

// GET /api/monitor/history/:hotelId
router.get('/history/:hotelId', authenticate, async (req, res, next) => {
  try {
    const { hotelId } = req.params;
    const { days = 7 } = req.query;
    const since = dayjs().subtract(parseInt(days), 'day').format('YYYY-MM-DD');
    const records = await ScrapeRecord.find(
      { userId: req.user._id, hotelId, date: { $gte: since } },
      { raw: 0 },
      { sort: { date: -1, scrapedAt: -1 } }
    ).lean();

    // B3 判定统一：planDef 改经 getUserEntitlements（过期付费档按 free 结算，原 planMap 直读不做过期判断）
    const planDef = await getUserEntitlements(req.user);
    const canSeeStock = planDef.stockFieldVisible === true;

    res.json({ records: records.map((r) => sanitizeRecord(r, canSeeStock)) });
  } catch (err) { next(err); }
});

// —— 首屏 AI 建议后台预热（2026-10-31）——
// 为什么需要：主引擎为重推理模型时单次生成 60~150 秒。首屏若同步等待必然白屏；
// 若只返回规则版，用户看到的就是「AI 建议变笨」。折中方案：
// 首屏 200ms 返回规则版（绝不等），后台 fire-and-forget 把真 AI 建议算好写进
// RangeAdviceCache（TTL 10 分钟），下次访问即读到真 AI 版本。
// 防并发：同一 (用户,门店,scope) 同时只允许一个预热在跑，避免慢引擎下请求堆积。
const warmInFlight = new Set();

async function warmRangeAdviceCache({
  user, hotelId, scope, hotelName, roomCount, renovationTime,
  recordsOut, rooms, nearby, futurePrices, slot, rangeDynamicThresholds,
}) {
  const key = `${user?._id}:${hotelId}:${scope}`;
  if (warmInFlight.has(key)) return;
  warmInFlight.add(key);
  try {
    const since45d = dayjs().subtract(44, 'day').format('YYYY-MM-DD');
    const history45d = await ScrapeRecord.find(
      { userId: user._id, hotelId, date: { $gte: since45d } },
      { minPrice: 1, soldOutRate: 1, date: 1, scrapedAt: 1, rooms: 1, nearby: 1, futurePrices: 1 },
      { sort: { date: 1, scrapedAt: 1 } }
    ).lean();

    const signals = buildAdviceSignalsBundle({
      records: recordsOut,
      rooms,
      nearby,
      futurePrices,
      history: history45d,
    }) || {};

    const baseAdvice = buildRangeAdviceCore(scope, recordsOut, futurePrices, rangeDynamicThresholds);
    await applyLlmAdviceIfEnabled({
      scope,
      hotel: { hotelId, hotelName, roomCount, renovationTime },
      baseAdvice: { ...baseAdvice, ...signals },
      extra: {
        futurePrices: (futurePrices || []).slice(0, 7),
        rooms,
        slot,
      },
      user,
      // 后台预热无人等待：放宽总时限，让慢引擎也有机会跑完并把结果写进缓存。
      // 2026-10-31 实测 glm-5.3-flash 在网关排队高峰首块正文要 154~222s，240s 不够用。
      deadlineMs: 600000,
    });
  } catch (e) {
    console.error('[advice-warm] 后台预热失败（不影响用户响应）:', e?.message || e);
  } finally {
    warmInFlight.delete(key);
  }
}

// GET /api/monitor/detail/:hotelId?scope=today|yesterday|7d&slot=ISO
// 详情页全部从本地数据库读，不触发实时采集
router.get('/detail/:hotelId', authenticate, async (req, res, next) => {
  try {
    const { hotelId } = req.params;
    const scope = String(req.query.scope || 'today');
    const slot = req.query.slot ? new Date(String(req.query.slot)) : null;
    const recordId = String(req.query.recordId || '').trim();

    const today = dayjs().format('YYYY-MM-DD');
    const yesterday = dayjs().subtract(1, 'day').format('YYYY-MM-DD');
    const since7d = dayjs().subtract(6, 'day').format('YYYY-MM-DD');

    let dateQuery = { $gte: since7d };
    if (scope === 'today') dateQuery = today;
    if (scope === 'yesterday') dateQuery = yesterday;
    if (scope === 'future7d') dateQuery = today;

    const monitorItem = await MonitorList.findOne(
      { userId: req.user._id, hotelId },
      {
        providerId: 1,
        providerHotelId: 1,
        name: 1,
        brand: 1,
        city: 1,
        address: 1,
        roomCount: 1,
        renovationTime: 1,
        competitorHotels: 1,
        nearbyCandidates: 1,
      }
    ).lean();
    if (!monitorItem) {
      return res.status(404).json({ error: '我的酒店不存在' });
    }

    let records = await ScrapeRecord.find(
      { userId: req.user._id, hotelId, date: dateQuery },
      { raw: 0 },
      { sort: { date: -1, scrapedAt: -1 } }
    ).lean();

    // 跨日空窗兜底（2026-11-01）：每天早上今天还没采集时，scope=today 查不到记录，
    // 建议会退化成「暂无可用价格样本」，用户看到空白卡片。
    // 这里回退到最近一条历史记录，并用 dataFallbackFrom 明确标注实际数据日期 —— 不隐瞒。
    let dataFallbackFrom = null;
    if (!records.length && (scope === 'today' || scope === 'future7d')) {
      const latest = await ScrapeRecord.findOne(
        { userId: req.user._id, hotelId },
        { raw: 0 },
        { sort: { date: -1, scrapedAt: -1 } }
      ).lean();
      if (latest) {
        records = [latest];
        dataFallbackFrom = latest.date || null;
      }
    }

    const slots = records
      .map(r => r.scrapedAt)
      .filter(Boolean)
      .map(t => new Date(t).toISOString());

    let selected = records[0] || null;
    if (recordId) {
      selected = records.find(r => String(r._id) === recordId) || selected;
    }
    if ((!selected || !recordId) && slot && !Number.isNaN(slot.getTime())) {
      const slotIso = slot.toISOString();
      selected = records.find(r => new Date(r.scrapedAt).toISOString() === slotIso) || selected;
    }

    // B3 判定统一：planDef 改经 getUserEntitlements（过期付费档按 free 结算，原 planMap 直读不做过期判断）
    const planDef = await getUserEntitlements(req.user);
    const canSeeStock = planDef.stockFieldVisible === true;

    // R1（2026-11-07 空建议修复）：selected 是竞对快照（无建议）时，回退同批最近一条有内容的建议；
    // 价格/房型等数据仍用 selected 最新值，仅建议文案回退（adviceFallbackFrom 标注来源时刻）
    const { advice: pointAdviceResolved, fallbackFrom: adviceFallbackFrom } = pickPointAdviceWithFallback(records, selected);
    const pointAdvice = pointAdviceResolved || { summary: '', trend: '', inventory: '', action: '', generatedAt: null };
    const hotelMeta = {
      roomCount: selected?.hotelMeta?.roomCount ?? monitorItem?.roomCount ?? null,
      renovationTime: selected?.hotelMeta?.renovationTime || monitorItem?.renovationTime || '',
    };

    // 近7天房型价格序列：用于前端折线/K线展示
    const roomTrendsMap = new Map();
    const forTrend = await ScrapeRecord.find(
      { userId: req.user._id, hotelId, date: { $gte: since7d } },
      { rooms: 1, date: 1, scrapedAt: 1 },
      { sort: { date: 1, scrapedAt: 1 } }
    ).lean();

    for (const rec of forTrend) {
      const rooms = Array.isArray(rec.rooms) ? rec.rooms : [];
      for (const room of rooms) {
        const key = room.name || '未命名房型';
        if (!roomTrendsMap.has(key)) roomTrendsMap.set(key, []);
        roomTrendsMap.get(key).push({ date: rec.date, price: room.minPrice ?? null, scrapedAt: rec.scrapedAt });
      }
    }

    const roomTrends = Array.from(roomTrendsMap.entries()).map(([name, points]) => ({ name, points }));

    // 携程店同源竞争圈：候选是“用户自己的其它携程门店”，其价格用各自最新采集记录回填，
    // 这样竞争圈能看到每个对标携程店的真实价（不再依赖竞对快照 nearby）。
    if (String(monitorItem.providerId || '').toLowerCase() === 'ctrip'
      && Array.isArray(monitorItem.competitorHotels) && monitorItem.competitorHotels.length) {
      const compIds = monitorItem.competitorHotels.map((c) => c.hotelId).filter(Boolean);
      if (compIds.length) {
        const compRecs = await ScrapeRecord.aggregate([
          { $match: { userId: req.user._id, hotelId: { $in: compIds } } },
          { $sort: { servedAt: -1, scrapedAt: -1 } },
          { $group: { _id: '$hotelId', minPrice: { $first: '$minPrice' } } },
        ]);
        const priceMap = new Map(compRecs.map((r) => [String(r._id), r.minPrice]));
        monitorItem.competitorHotels = monitorItem.competitorHotels.map((c) => ({
          ...c,
          minPrice: priceMap.get(String(c.hotelId)) ?? c.minPrice ?? null,
        }));
      }
    }

    const nearby = buildNearbyDisplayRows(selected, monitorItem, hotelId, selected?.scrapedAt || null, 3);

    let latestRooms = selected?.rooms || [];
    let futurePrices = selected?.futurePrices || [];

    if (scope === 'future7d') {
      const roomMap = new Map();
      for (const day of futurePrices || []) {
        for (const r of day.rooms || []) {
          const key = r.name || '未命名房型';
          if (!roomMap.has(key)) roomMap.set(key, []);
          const p = Number(r.minPrice || 0);
          if (p > 0) roomMap.get(key).push(p);
        }
      }
      latestRooms = Array.from(roomMap.entries()).map(([name, prices]) => ({
        name,
        minPrice: prices.length ? Math.round(prices.reduce((a, b) => a + b, 0) / prices.length) : 0,
        stock: null,
        status: '',
      }));
    }

    latestRooms = sanitizeRoomList(latestRooms, canSeeStock);
    futurePrices = (futurePrices || []).map((d) => {
      const x = { ...d };
      x.rooms = sanitizeRoomList(x.rooms || [], canSeeStock);
      if (!canSeeStock) {
        delete x.totalAvailableRooms;
        delete x.soldOutRate;
      }
      return x;
    });
    const recordsOut = (records || []).map((r) => sanitizeRecord(r, canSeeStock));

    const feedbackScope = normalizeAdviceFeedbackScope(scope);
    const ruleConfig = await getAiRuleConfig();
    const feedback = await getFeedbackBundle({ userId: req.user._id, hotelId, scope: feedbackScope });
    const pointSignalWeights = await getFeedbackSignalWeights({
      scope: feedbackScope,
      hotelId,
      reasonSignals: getCandidateSignalsForScope(feedbackScope),
      maxDays: 7,
    });
    const pointDynamicThresholdsRaw = getDynamicThresholds(feedbackScope, pointSignalWeights);
    const pointDynamicThresholds = {
      ...pointDynamicThresholdsRaw,
      soldOutHold: ruleConfig?.point?.soldOutHold ?? pointDynamicThresholdsRaw.soldOutHold,
      gapVsNearbyUp: ruleConfig?.point?.gapVsNearbyUp ?? pointDynamicThresholdsRaw.gapVsNearbyUp,
      gapVsNearbyDown: ruleConfig?.point?.gapVsNearbyDown ?? pointDynamicThresholdsRaw.gapVsNearbyDown,
    };
    const pointAdviceDynamic = (scope === 'today' || scope === 'yesterday')
      ? {
          ...pointAdvice,
          action: Number(pointAdvice?.basis?.soldOutAvg || 0) >= pointDynamicThresholds.soldOutHold
            ? '建议收紧折扣，优先保库存。'
            : Number(pointAdvice?.basis?.gapVsNearby || 0) <= pointDynamicThresholds.gapVsNearbyUp
              ? '建议相对竞争圈小步提价 2%~5% 观察转化。'
              : Number(pointAdvice?.basis?.gapVsNearby || 0) >= pointDynamicThresholds.gapVsNearbyDown
                ? '建议按房型分层回调高价房。'
                : pointAdvice?.action,
          dynamicThresholds: pointDynamicThresholds,
        }
      : pointAdvice;
    const pointAdviceOut = applyFeedbackSignalToAdvice({ ...pointAdviceDynamic, sampleCount: 1, scope: feedbackScope }, {
      feedbackSummary: feedback.summary,
      signalWeights: pointSignalWeights,
    });
    const rangeSignalWeightsBase = await getFeedbackSignalWeights({
      scope: feedbackScope,
      hotelId,
      reasonSignals: getCandidateSignalsForScope(feedbackScope),
      maxDays: 7,
    });
    const rangeDynamicThresholdsRaw = getDynamicThresholds(feedbackScope, rangeSignalWeightsBase);
    const rangeDynamicThresholds = {
      ...rangeDynamicThresholdsRaw,
      holdOrUpSoldOutAvg: ruleConfig?.range?.holdOrUpSoldOutAvg ?? rangeDynamicThresholdsRaw.holdOrUpSoldOutAvg,
      holdOrUpTightRate: ruleConfig?.range?.holdOrUpTightRate ?? rangeDynamicThresholdsRaw.holdOrUpTightRate,
      weekendPremiumUp: ruleConfig?.range?.weekendPremiumUp ?? rangeDynamicThresholdsRaw.weekendPremiumUp,
      gapVsNearbyUp: ruleConfig?.range?.gapVsNearbyUp ?? rangeDynamicThresholdsRaw.gapVsNearbyUp,
    };
    const rangeBaseAdvice = buildRangeAdviceCore(scope, recordsOut, futurePrices, rangeDynamicThresholds);
    // 首屏性能保障（2026-10-29）：绝对不现场阻塞触发远程 LLM！
    // 仅读缓存；未命中缓存时毫秒级安全回落到纯规则生成的 rangeBaseAdvice
    const rangeAdviceRaw = await getCachedRangeAdviceOnly({
      scope,
      hotelId,
      baseAdvice: rangeBaseAdvice,
    });
    // 缓存未命中 → 后台预热真 AI 建议（绝不 await，保证首屏仍是 200ms 级）
    if (rangeAdviceRaw?.llmMeta?.reason === 'cache_miss_fast_fallback') {
      warmRangeAdviceCache({
        user: req.user,
        hotelId,
        scope,
        hotelName: selected?.hotelName || monitorItem?.name || '',
        roomCount: hotelMeta.roomCount,
        renovationTime: hotelMeta.renovationTime || '',
        recordsOut,
        rooms: selected?.rooms || [],
        nearby: selected?.nearby || [],
        futurePrices,
        slot: selected?.scrapedAt || null,
        rangeDynamicThresholds,
      });
    }
    const rangeAdvice = applyFeedbackSignalToAdvice({ ...rangeAdviceRaw, scope: feedbackScope, dynamicThresholds: rangeDynamicThresholds }, {
      feedbackSummary: feedback.summary,
      signalWeights: rangeSignalWeightsBase,
    });

    res.json({
      scope,
      slots,
      selectedSlot: selected?.scrapedAt || null,
      selectedRecordId: selected?._id || null,
      // 今日无采集时回退到历史记录，前端据此提示「数据日期」
      dataFallbackFrom,
      dataDate: selected?.date || null,
      // R1：建议文案回退来源（selected 是竞对快照时为上一时点时间，正常时 null）
      adviceFallbackFrom: adviceFallbackFrom || null,
      hotel: buildMonitorDetailHotel(hotelId, selected, hotelMeta, monitorItem),
      latestRooms,
      futurePrices,
      nearby,
      records: recordsOut,
      roomTrends,
      pointAdvice: pointAdviceOut,
      rangeAdvice,
      feedback,
      entitlement: {
        stockFieldVisible: canSeeStock,
      },
    });
  } catch (err) { next(err); }
});

// POST /api/monitor/detail/:hotelId/live-advice - 用户主动按需触发实时大模型大盘建议
// 业务设计（2026-10-29）：将原本阻塞首屏的大模型调用移至此处独立按需触发。
// 前端有明确 loading/缓冲提示；返回精确数据时间戳（dataSlot）与耗时（durationMs）。
router.post('/detail/:hotelId/live-advice', authenticate, async (req, res, next) => {
  const startedAt = Date.now();
  try {
    const { hotelId } = req.params;
    const scope = String(req.body?.scope || req.query?.scope || 'today');

    const today = dayjs().format('YYYY-MM-DD');
    const yesterday = dayjs().subtract(1, 'day').format('YYYY-MM-DD');
    const since7d = dayjs().subtract(6, 'day').format('YYYY-MM-DD');

    let dateQuery = { $gte: since7d };
    if (scope === 'today') dateQuery = today;
    if (scope === 'yesterday') dateQuery = yesterday;
    if (scope === 'future7d') dateQuery = today;

    const monitorItem = await MonitorList.findOne(
      { userId: req.user._id, hotelId },
      { providerId: 1, providerHotelId: 1, name: 1, roomCount: 1, renovationTime: 1 }
    ).lean();
    if (!monitorItem) {
      return res.status(404).json({ error: '我的酒店不存在' });
    }

    const records = await ScrapeRecord.find(
      { userId: req.user._id, hotelId, date: dateQuery },
      { raw: 0 },
      { sort: { date: -1, scrapedAt: -1 } }
    ).lean();

    const selected = records[0] || null;
    const planDef = await getUserEntitlements(req.user);
    const canSeeStock = planDef.stockFieldVisible === true;
    const recordsOut = (records || []).map((r) => sanitizeRecord(r, canSeeStock));
    const futurePrices = selected?.futurePrices || [];

    const feedbackScope = normalizeAdviceFeedbackScope(scope);
    const ruleConfig = await getAiRuleConfig();
    const feedback = await getFeedbackBundle({ userId: req.user._id, hotelId, scope: feedbackScope });
    const rangeSignalWeightsBase = await getFeedbackSignalWeights({
      scope: feedbackScope,
      hotelId,
      reasonSignals: getCandidateSignalsForScope(feedbackScope),
      maxDays: 7,
    });
    const rangeDynamicThresholdsRaw = getDynamicThresholds(feedbackScope, rangeSignalWeightsBase);
    const rangeDynamicThresholds = {
      ...rangeDynamicThresholdsRaw,
      holdOrUpSoldOutAvg: ruleConfig?.range?.holdOrUpSoldOutAvg ?? rangeDynamicThresholdsRaw.holdOrUpSoldOutAvg,
      holdOrUpTightRate: ruleConfig?.range?.holdOrUpTightRate ?? rangeDynamicThresholdsRaw.holdOrUpTightRate,
      weekendPremiumUp: ruleConfig?.range?.weekendPremiumUp ?? rangeDynamicThresholdsRaw.weekendPremiumUp,
      gapVsNearbyUp: ruleConfig?.range?.gapVsNearbyUp ?? rangeDynamicThresholdsRaw.gapVsNearbyUp,
    };

    const rangeBaseAdvice = buildRangeAdviceCore(scope, recordsOut, futurePrices, rangeDynamicThresholds);

    // —— 补齐六步决策所需的全量信号（2026-10-31 修复信号失血）——
    // 不补：priceSignals / historicalPatterns / roomTier / competitorProfiles 全是 null，
    // 提示词里的六步决策法无据可依，AI 只能凭 14 个 basis 字段泛泛而谈。
    let signalBundle = {};
    try {
      const since45d = dayjs().subtract(44, 'day').format('YYYY-MM-DD');
      const history45d = await ScrapeRecord.find(
        { userId: req.user._id, hotelId, date: { $gte: since45d } },
        { minPrice: 1, soldOutRate: 1, date: 1, scrapedAt: 1, rooms: 1, nearby: 1, futurePrices: 1 },
        { sort: { date: 1, scrapedAt: 1 } }
      ).lean();
      signalBundle = buildAdviceSignalsBundle({
        records: recordsOut,
        rooms: selected?.rooms || [],
        nearby: selected?.nearby || [],
        futurePrices,
        history: history45d,
        todayStr: selected?.date || '',
      }) || {};
    } catch (e) {
      console.error('[live-advice] 信号补齐失败，降级为 basis 模式:', e?.message || e);
    }
    const rangeBaseAdviceWithSignals = { ...rangeBaseAdvice, ...signalBundle };

    // 此处为用户明确发起的实时请求，执行完整 LLM 链路（含配额校验、大模型分析与多级兜底）
    const rangeAdviceRaw = await applyLlmAdviceIfEnabled({
      scope,
      hotel: {
        hotelId,
        hotelName: selected?.hotelName || monitorItem?.name || '',
        roomCount: selected?.hotelMeta?.roomCount ?? monitorItem?.roomCount ?? null,
        renovationTime: selected?.hotelMeta?.renovationTime || monitorItem?.renovationTime || '',
      },
      baseAdvice: rangeBaseAdviceWithSignals,
      extra: {
        futurePrices: (futurePrices || []).slice(0, 7),
        rooms: selected?.rooms || [],
        slot: selected?.scrapedAt || null,
      },
      user: req.user,
      // 2026-10-31 用户拍板：超时也要用完后台配置的全部备选模型，绝不提前退规则版。
      // 不传具体数字 → 服务层按「主引擎+全部备选超时之和」计算链级总时限。
      deadlineMs: null,
    });

    const rangeAdvice = applyFeedbackSignalToAdvice({ ...rangeAdviceRaw, scope: feedbackScope, dynamicThresholds: rangeDynamicThresholds }, {
      feedbackSummary: feedback.summary,
      signalWeights: rangeSignalWeightsBase,
    });

    res.json({
      ok: true,
      scope,
      hotelId,
      rangeAdvice,
      meta: {
        isLive: true,
        computedAt: new Date().toISOString(),
        durationMs: Date.now() - startedAt,
        dataSlot: selected?.scrapedAt ? new Date(selected.scrapedAt).toISOString() : null,
        dataSourceText: selected?.scrapedAt ? `基于 ${dayjs(selected.scrapedAt).format('YYYY-MM-DD HH:mm')} 采集数据` : '基于近期综合数据',
      },
    });
  } catch (err) { next(err); }
});

// GET /api/monitor/jobs - 查询当前用户的采集任务状态
router.get('/jobs', authenticate, async (req, res, next) => {
  try {
    const { hotelId, status, limit = 20 } = req.query;
    const query = { userId: req.user._id };
    if (hotelId) query.hotelId = hotelId;
    if (status) query.status = status;
    const jobs = await ScrapeJob.find(query)
      .sort({ queuedAt: -1 })
      .limit(Math.min(Number(limit), 100))
      .lean();
    res.json({
      jobs: jobs.map(j => ({
        id: j._id,
        hotelId: j.hotelId,
        hotelName: j.hotelName,
        source: j.source,
        status: j.status,
        queuedAt: j.queuedAt,
        startedAt: j.startedAt,
        finishedAt: j.finishedAt,
        durationMs: j.durationMs,
        errorMessage: j.errorMessage || '',
        errorCode: j.errorCode || '',
        errorLayer: j.errorLayer || '',
        scrapeRecordId: j.scrapeRecordId || null,
      })),
    });
  } catch (err) { next(err); }
});

// GET /api/monitor/jobs/latest/:hotelId - 查询某酒店最近一次采集状态
router.get('/jobs/latest/:hotelId', authenticate, async (req, res, next) => {
  try {
    const { hotelId } = req.params;
    const job = await ScrapeJob.findOne(
      { userId: req.user._id, hotelId },
      null,
      { sort: { queuedAt: -1 } }
    ).lean();
    if (!job) return res.json({ job: null });
    res.json({
      job: {
        id: job._id,
        hotelId: job.hotelId,
        hotelName: job.hotelName,
        source: job.source,
        status: job.status,
        queuedAt: job.queuedAt,
        startedAt: job.startedAt,
        finishedAt: job.finishedAt,
        durationMs: job.durationMs,
        errorMessage: job.errorMessage || '',
        errorCode: job.errorCode || '',
        errorLayer: job.errorLayer || '',
        scrapeRecordId: job.scrapeRecordId || null,
      },
    });
  } catch (err) { next(err); }
});

router.post('/detail/:hotelId/feedback', authenticate, async (req, res, next) => {
  try {
    const { hotelId } = req.params;
    const scope = normalizeAdviceFeedbackScope(String(req.body?.scope || 'today'));
    const feedback = String(req.body?.feedback || '').trim();
    const note = String(req.body?.note || '').trim().slice(0, 300);
    if (!['like', 'dislike'].includes(feedback)) {
      return res.status(400).json({ error: 'feedback 必须是 like 或 dislike' });
    }

    const today = dayjs().format('YYYY-MM-DD');
    const yesterday = dayjs().subtract(1, 'day').format('YYYY-MM-DD');
    const targetDate = scope === 'yesterday' ? yesterday : today;
    const selected = await ScrapeRecord.findOne(
      { userId: req.user._id, hotelId, date: targetDate },
      { raw: 0 },
      { sort: { scrapedAt: -1 } }
    ).lean();

    if (!selected) return res.status(404).json({ error: '未找到该酒店的监控记录' });

    const pointAdvice = selected?.pointAdvice || {};
    const reasonSignals = extractAdviceReasonSignals(pointAdvice)
    await AiAdviceFeedback.findOneAndUpdate(
      { userId: req.user._id, hotelId, scope },
      {
        userId: req.user._id,
        hotelId,
        hotelName: selected?.hotelName || '',
        scope,
        feedback,
        note,
        planCode: req.user.plan || 'free',
        confidence: null,
        priorityScore: null,
        headline: pointAdvice.summary || '',
        actionLine: pointAdvice.action || '',
        reasonSignals,
        patternKeys: buildRulePatternKeys(reasonSignals, scope),
        promptVersion: pointAdvice?.llmMeta?.promptVersion || '',
        cacheKey: pointAdvice?.llmMeta?.cacheKey || '',
        model: pointAdvice?.llmMeta?.model || '',
        source: 'monitor_detail',
      },
      { upsert: true, new: true }
    );

    const bundle = await getFeedbackBundle({ userId: req.user._id, hotelId, scope });
    res.json({ ok: true, feedback: bundle });
  } catch (err) { next(err); }
});

router.delete('/detail/:hotelId/feedback', authenticate, async (req, res, next) => {
  try {
    const { hotelId } = req.params;
    const scope = normalizeAdviceFeedbackScope(String(req.query.scope || 'today'));
    await AiAdviceFeedback.deleteOne({ userId: req.user._id, hotelId, scope });
    const bundle = await getFeedbackBundle({ userId: req.user._id, hotelId, scope });
    res.json({ ok: true, feedback: bundle });
  } catch (err) { next(err); }
});

// —— compare 装配层：读主店 ScrapeRecord 序列 → 组装矩阵/事件/序列/房型明细 + 溢价/走势/库存（M4） ——
const COMPARE_CACHE_TTL_SEC = 30 * 60; // 采集后主动失效，TTL 兜底
const COMPARE_HISTORY_DAYS = 30; // 走势/溢价窗口：近 30 个采集日（按日聚合）

function makeCompareCacheKey(userId, hotelId) {
  return `compare:${String(userId)}:${String(hotelId)}`;
}

async function buildComparePayload(userId, hotelId, configuredCompetitors = []) {
  // 近 N 个采集日（一天 30+ 条，先在 Mongo 按日聚合再限条数，避免 limit(条) 截断成几天）
  const recentDates = await ScrapeRecord.distinct('date', { userId, hotelId: String(hotelId) });
  const dateWindow = recentDates.filter(Boolean).sort().slice(-COMPARE_HISTORY_DAYS);
  const records = await ScrapeRecord
    .find({ userId, hotelId: String(hotelId), date: { $in: dateWindow } })
    .sort({ scrapedAt: -1 })
    .lean();
  const ordered = records.toReversed(); // 时间升序
  if (!ordered.length) {
    return { matrix: [], events: [], mySeries: [], competitorSeries: {}, competitorRooms: {}, myRooms: [] };
  }
  // v2 M4：双身份记录容错——同一 hotelId 可能既有主采形态又有竞对补采形态
  //（作为另一家店的竞对被同日 upsert，天然无 nearby/futurePrices）。
  // 基座记录必须取主形态最新一条；竞对形态记录打标记跳过（可观测，不静默吞掉）。
  const mainFormRecords = ordered.filter(r => isMainFormRecord(r));
  const competitorFormCount = ordered.length - mainFormRecords.length;
  if (competitorFormCount > 0) {
    console.log(`[compare] ⚠️ ${String(hotelId)} 窗口内发现 ${competitorFormCount} 条 COMPETITOR_FORM 记录（竞对身份落库），已从主店读取中排除`);
  }
  const effectiveOrdered = mainFormRecords.length ? mainFormRecords : ordered; // 全竞对形态时保持旧口径（数据仍在，只是形态不完整）
  const latest = effectiveOrdered[effectiveOrdered.length - 1];
  const myRooms = Array.isArray(latest.rooms)
    ? latest.rooms.map(r => ({ name: r.name, minPrice: r.minPrice, stock: r.stock, status: r.status }))
    : [];
  const my = { minPrice: latest.minPrice || null, rooms: myRooms };

  // 竞对列表：最近一次带竞对快照的主形态记录（最新一条可能当轮竞对采集失败而 nearby 为空，回退避免竞对区整体消失）
  const latestWithNearby = effectiveOrdered.toReversed().find(r => Array.isArray(r.nearby) && r.nearby.length > 0) || latest;
  const nearbyById = new Map((latestWithNearby.nearby || []).map(n => [
    String(n.hotelId || n.providerHotelId || ''),
    {
      hotelId: String(n.hotelId || n.providerHotelId || ''),
      hotelName: n.name || '',
      minPrice: n.minPrice ?? null,
      distance: n.distance ?? null,
    },
  ]).filter(([id]) => id));
  // 已配置的竞对不能因为主采记录缺少 nearby 快照而从比较结果中消失。
  for (const configured of configuredCompetitors || []) {
    const id = String(configured?.hotelId || '');
    if (!id || nearbyById.has(id)) continue;
    nearbyById.set(id, {
      hotelId: id,
      hotelName: configured.name || configured.hotelName || id,
      minPrice: null,
      distance: configured.distance ?? null,
    });
  }
  const latestNearby = [...nearbyById.values()];

  const matrix = buildPriceCompareMatrix(my, latestNearby);
  // v2 M4：事件/序列同样用主形态集合，避免竞对补采价与主采价在同日产生假价格变动事件
  const events = buildCompetitorEvents(effectiveOrdered);
  // v2 M4：序列改日聚合口径（一天 30+ 采集点 → 每天一个均价点，与溢价/价差窗口对齐）
  const seriesMap = buildCompetitorSeries(effectiveOrdered);
  const competitorSeries = {};
  for (const [id, points] of seriesMap) {
    competitorSeries[id] = aggregateDaily(points.map(p => ({ date: p.date, minPrice: p.price }))).map(d => ({ date: d.date, price: d.avgPrice }));
  }
  const mySeries = aggregateDaily(effectiveOrdered.filter(r => Number(r.minPrice) > 0)).map(d => ({ date: d.date, price: d.avgPrice }));

  // 房型明细：竞对独立 ScrapeRecord（competitor 补采落库，hotelId 形如 provider:xxx）
  const competitorRooms = {};
  const competitorRecords = {}; // M4：最新竞对记录引用，供溢价/走势/库存计算
  for (const n of latestNearby) {
    const compId = String(n.hotelId || '');
    if (!compId) continue;
    const compRecord = await ScrapeRecord
      .findOne({ userId, hotelId: compId })
      .sort({ scrapedAt: -1 })
      .lean();
    competitorRooms[compId] = compRecord && Array.isArray(compRecord.rooms)
      ? compRecord.rooms.map(r => ({ name: r.name, minPrice: r.minPrice, stock: r.stock, status: r.status }))
      : [];
    competitorRecords[compId] = compRecord || null;
  }

  // —— M4 预测层：溢价系数 / 价差走势 / 库存对比（无新增采集，仅消费已有序列） ——
  const myDailyAgg = mySeries.map(p => ({ date: p.date, avgPrice: p.price }));
  const myPremium = buildWeekendPremium(myDailyAgg);

  const weekendPremium = { mine: myPremium, competitors: {} };
  const gapTrends = {};
  const compLatestRecords = [];
  for (const n of latestNearby) {
    const compId = String(n.hotelId || '');
    if (!compId) continue;
    const compRec = competitorRecords[compId];
    if (!compRec) continue;
    compLatestRecords.push(compRec);
    // 竞对独立序列（同 dateWindow）→ 日聚合 → 溢价系数
    const compSeriesDocs = await ScrapeRecord
      .find({ userId, hotelId: compId, date: { $in: dateWindow } })
      .sort({ scrapedAt: 1 })
      .lean();
    const compDailyAgg = aggregateDaily(compSeriesDocs);
    const compPremium = buildWeekendPremium(compDailyAgg);
    weekendPremium.competitors[compId] = compPremium;
    // 价差走势：共同采集日对齐（7 日窗口 + 30 日窗口都给）
    const compSeries = competitorSeries[compId] || [];
    const gap7 = buildGapTrend(mySeries, compSeries, { windowDays: 7, weekendPremium: { sufficient: myPremium.sufficient && compPremium.sufficient, myPremiumPct: myPremium.premiumPct, compPremiumPct: compPremium.premiumPct } });
    const gap30 = buildGapTrend(mySeries, compSeries, { windowDays: 30, weekendPremium: { sufficient: myPremium.sufficient && compPremium.sufficient, myPremiumPct: myPremium.premiumPct, compPremiumPct: compPremium.premiumPct } });
    gapTrends[compId] = { days7: gap7, days30: gap30 };
  }

  const stockCompare = buildStockCompare(
    { minPrice: latest.minPrice, soldOutRate: latest.soldOutRate, hotelName: '我的酒店' },
    compLatestRecords.map(c => ({ hotelId: c.hotelId, hotelName: c.hotelName, minPrice: c.minPrice, soldOutRate: c.soldOutRate }))
  );

  return {
    matrix, events, mySeries, competitorSeries, competitorRooms, myRooms,
    weekendPremium, gapTrends, stockCompare,
    updatedAt: latest.scrapedAt,
  };
}

// 门控裁剪：premiumCompareEnabled=false 时响应直接删除高级对比字段（不传数据，防抓包）
function stripPremiumFields(payload) {
  const next = { ...payload };
  delete next.weekendPremium;
  delete next.gapTrends;
  delete next.stockCompare;
  return next;
}

// B4 补漏：stockFieldVisible=false 时竞对/本店房型库存同样不传（对齐 sanitizeRoomList 语义，防抓包）
export function stripStockFields(payload) {
  const next = { ...payload };
  const cleanRooms = (rooms) => (Array.isArray(rooms) ? rooms : []).map(r => {
    const x = { ...r };
    delete x.stock;
    if (x.status === '售罄' || x.status === '紧张' || x.status === '偏少') x.status = '';
    return x;
  });
  const cleanedCompetitorRooms = {};
  for (const [id, list] of Object.entries(next.competitorRooms || {})) {
    cleanedCompetitorRooms[id] = cleanRooms(list);
  }
  next.competitorRooms = cleanedCompetitorRooms;
  next.myRooms = cleanRooms(next.myRooms);
  return next;
}

export async function getComparePayloadWithCache(userId, hotelId, user, configuredCompetitors = [], deps = {}) {
  const readCache = deps.cacheGet || cacheGet;
  const writeCache = deps.cacheSet || cacheSet;
  const recordModel = deps.recordModel || ScrapeRecord;
  const entitlementsFor = deps.getUserEntitlements || getUserEntitlements;
  const cacheKey = makeCompareCacheKey(userId, hotelId);
  let payload = await readCache(cacheKey);
  // 配置中的竞对属于用户私有关系，不能因缓存里旧 payload 缺行而隐藏；合并在响应副本，避免污染共享缓存。
  if (!payload) {
    payload = await buildComparePayload(userId, hotelId, configuredCompetitors);
    await writeCache(cacheKey, payload, COMPARE_CACHE_TTL_SEC);
  }
  const knownIds = new Set((payload.matrix || []).map(row => String(row.hotelId)));
  const configuredRows = (configuredCompetitors || [])
    .filter(row => row?.hotelId && !knownIds.has(String(row.hotelId)))
    .map(row => ({
      hotelId: String(row.hotelId),
      hotelName: row.name || row.hotelName || String(row.hotelId),
      minPrice: null,
      isMine: false,
      gap: null,
    }));
  if (configuredRows.length) payload = { ...payload, matrix: [...(payload.matrix || []), ...configuredRows] };

  // 本地携程采集直接写入竞对自己的 ScrapeRecord，不会触发主店 compare 缓存失效。
  // 每次响应都用这些配置竞对的最新独立记录回填缓存副本，避免旧缓存让已采成功的竞对
  // 继续显示“等待采集”，也确保点击详情能看到本地采集的房型。
  const configuredIds = [...new Set((configuredCompetitors || [])
    .map(row => String(row?.hotelId || '')).filter(id => id.startsWith('ctrip:')))];
  if (configuredIds.length) {
    // 每店只取最新一条，避免每次缓存命中仍把竞对全部历史拉入内存。
    const records = await Promise.all(configuredIds.map(id => recordModel.findOne(
      { userId, hotelId: id },
      { hotelId: 1, hotelName: 1, minPrice: 1, rooms: 1, date: 1, scrapedAt: 1 },
    ).sort({ scrapedAt: -1 }).lean()));
    const latestById = new Map();
    for (const record of records) {
      if (!record) continue;
      const id = String(record.hotelId || '');
      if (id && !latestById.has(id)) latestById.set(id, record);
    }
    const matrix = (payload.matrix || []).map(row => {
      const record = latestById.get(String(row.hotelId));
      if (!record) return row;
      return {
        ...row,
        hotelName: row.hotelName || record.hotelName || row.hotelId,
        minPrice: Number(record.minPrice) > 0 ? Number(record.minPrice) : row.minPrice,
      };
    });
    const competitorRooms = { ...(payload.competitorRooms || {}) };
    const competitorSeries = { ...(payload.competitorSeries || {}) };
    for (const [id, record] of latestById) {
      competitorRooms[id] = Array.isArray(record.rooms)
        ? record.rooms.map(room => ({ name: room.name, minPrice: room.minPrice, stock: room.stock, status: room.status }))
        : [];
      if (Number(record.minPrice) > 0 && record.date) {
        const series = [...(competitorSeries[id] || [])];
        const existingIndex = series.findIndex(point => point.date === record.date);
        const point = { date: record.date, price: Number(record.minPrice) };
        if (existingIndex >= 0) series[existingIndex] = point;
        else series.push(point);
        competitorSeries[id] = series.sort((a, b) => String(a.date).localeCompare(String(b.date))).slice(-COMPARE_HISTORY_DAYS);
      }
    }
    const myRow = matrix.find(row => row.isMine) || { minPrice: null };
    const rankedMatrix = buildPriceCompareMatrix(myRow, matrix.filter(row => !row.isMine));
    payload = { ...payload, matrix: rankedMatrix, competitorRooms, competitorSeries };
  }

  const entitlements = await entitlementsFor(user);
  if (!entitlements?.premiumCompareEnabled) {
    payload = stripPremiumFields(payload);
  }
  if (entitlements?.stockFieldVisible !== true) {
    payload = stripStockFields(payload);
  }
  return payload;
}

router.get('/compare/:hotelId', authenticate, async (req, res, next) => {
  try {
    const { hotelId } = req.params;
    const monitor = await MonitorList.findOne({ userId: req.user._id, hotelId: String(hotelId) }).lean();
    if (!monitor) return res.status(404).json({ error: '未找到该监控酒店' });
    const payload = await getComparePayloadWithCache(req.user._id, hotelId, req.user, monitor.competitorHotels || []);
    res.json(payload);
  } catch (err) { next(err); }
});

router.get('/compare/:hotelId/competitor/:competitorHotelId', authenticate, async (req, res, next) => {
  try {
    const { hotelId, competitorHotelId } = req.params;
    const monitor = await MonitorList.findOne({ userId: req.user._id, hotelId: String(hotelId) }).lean();
    if (!monitor) return res.status(404).json({ error: '未找到该监控酒店' });
    const payload = await getComparePayloadWithCache(req.user._id, hotelId, req.user, monitor.competitorHotels || []);
    const compId = String(competitorHotelId);
    const compMatrixRow = payload.matrix.find(r => String(r.hotelId) === compId) || null;
    const compRooms = payload.competitorRooms[compId] || [];
    // 逐房型对标：我的每个房型 vs 对方匹配房型（同名→包含→最低价兜底）
    const roomCompare = (payload.myRooms || []).map(room => {
      const counterpart = matchCounterpartRoom(payload.myRooms, compRooms, room.name);
      return {
        myRoom: room.name,
        myPrice: room.minPrice ?? null,
        counterpartRoom: counterpart ? counterpart.name : '',
        counterpartPrice: counterpart ? counterpart.minPrice ?? null : null,
        gap: (room.minPrice && counterpart && counterpart.minPrice) ? Math.round(counterpart.minPrice - room.minPrice) : null,
      };
    });
    const entitlements = await getUserEntitlements(req.user);
    const response = {
      competitor: compMatrixRow,
      series: payload.competitorSeries[compId] || [],
      mySeries: payload.mySeries || [],
      rooms: compRooms,
      roomCompare,
    };
    // 高级对比字段仅 PRO+ 可见（free 下钻页显示占位）
    if (entitlements?.premiumCompareEnabled) {
      response.weekendPremium = payload.weekendPremium
        ? { mine: payload.weekendPremium.mine, competitor: payload.weekendPremium.competitors[compId] || null }
        : null;
      response.gapTrend = payload.gapTrends ? (payload.gapTrends[compId] || null) : null;
      response.stockCompare = payload.stockCompare || null;
    }
    res.json(response);
  } catch (err) { next(err); }
});

export default router;
