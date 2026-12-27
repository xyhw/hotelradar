import { Router } from 'express';
import crypto from 'crypto';
import dayjs from 'dayjs';
import { authenticate } from '../middleware/auth.mjs';
import MonitorList from '../models/MonitorList.mjs';
import ScrapeRecord from '../models/ScrapeRecord.mjs';
import AiAdvicePageCache from '../models/AiAdvicePageCache.mjs';
import AiAdviceFeedback from '../models/AiAdviceFeedback.mjs';
import { applyLlmAdviceIfEnabled, sanitizeAdviceText } from '../services/aiAdviceLlm.mjs';
import { getFeedbackBundle, applyFeedbackSignalToAdvice, getFeedbackSignalWeights, extractAdviceReasonSignals, getCandidateSignalsForScope, getDynamicThresholds, buildRulePatternKeys } from '../services/aiAdviceFeedback.mjs';
import { buildRangeAdviceCore, extractSignalsFromCompare } from '../services/adviceCore.mjs';
import { buildAiAdvice } from '../services/scrapeService.mjs';
import { buildPriceCompareMatrix, isMainFormRecord } from '../services/compareService.mjs';
import { getAiRuleConfig } from '../services/aiRuleConfig.mjs';
import { getUserEntitlements } from '../services/entitlements.mjs';
import { buildNearbyDisplayRows } from '../services/nearbyContext.mjs';

const router = Router();
const OVERVIEW_CACHE_TTL_SEC = 120;
const DETAIL_CACHE_TTL_SEC = 180;

// B3 判定统一：planRank 仅保留 UI 徽章用途（'api' 死分支已随档位删除清理）；导出供测试验证
export function planRank(plan) {
  if (plan === 'enterprise') return 2;
  if (plan === 'pro') return 1;
  return 0;
}

// B3 判定统一：permissions 改读 entitlements（原 rank 推导）；过期付费档经 getUserEntitlements 按 free 结算；导出供测试验证
export async function buildPlanPayload(user) {
  const ent = await getUserEntitlements(user);
  const code = String(ent?.code || user?.plan || 'free');
  return {
    code,
    rank: planRank(code),
    label: code === 'enterprise' ? '连锁版' : code === 'pro' ? '专业版' : '免费版',
    permissions: {
      canSwitchHotel: Number(ent?.hotelLimit) > 1,
      canSeeFullDetail: true,
      canSeeAllOverview: true,
      overviewLimit: Number(ent?.hotelLimit) || 1,
    },
  };
}

function makePageCacheKey({ scope, userId, hotelId = '', planCode = 'free', force = false }) {
  const raw = JSON.stringify({ scope, userId: String(userId), hotelId, planCode, force: !!force });
  const digest = crypto.createHash('sha1').update(raw).digest('hex').slice(0, 20);
  return `ai-page:${scope}:${digest}`;
}

async function readPageCache({ scope, userId, hotelId = '', planCode = 'free', force = false }) {
  if (force) return null;
  const cacheKey = makePageCacheKey({ scope, userId, hotelId, planCode, force });
  const row = await AiAdvicePageCache.findOne({ cacheKey, expiresAt: { $gt: new Date() } }).lean();
  return row?.payload || null;
}

async function writePageCache({ scope, userId, hotelId = '', planCode = 'free', ttlSec, payload }) {
  const cacheKey = makePageCacheKey({ scope, userId, hotelId, planCode });
  await AiAdvicePageCache.findOneAndUpdate(
    { cacheKey },
    {
      cacheKey,
      scope,
      userId,
      hotelId,
      payload,
      expiresAt: new Date(Date.now() + ttlSec * 1000),
    },
    { upsert: true, new: true }
  );
}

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
function formatDistance(distance) {
  const n = Number(distance);
  if (!Number.isFinite(n)) return '';
  return n >= 1000 ? `距离 ${(n / 1000).toFixed(1)}km` : `距离 ${Math.round(n)}m`;
}

function countPriceAdjustments(records = []) {
  const values = (records || [])
    .map((x) => Number(x?.minPrice || 0))
    .filter((x) => Number.isFinite(x) && x > 0);
  if (values.length <= 1) return 0;
  let count = 0;
  for (let i = 1; i < values.length; i += 1) {
    if (values[i] !== values[i - 1]) count += 1;
  }
  return count;
}

function summarizePriceTrend(records = []) {
  const values = (records || [])
    .map((x) => Number(x?.minPrice || 0))
    .filter((x) => Number.isFinite(x) && x > 0);
  if (values.length <= 1) return '样本不足';
  const first = values[0];
  const last = values[values.length - 1];
  const delta = Math.round(((last - first) / first) * 100);
  if (delta >= 5) return `近7天涨价 ${delta}%`;
  if (delta <= -5) return `近7天降价 ${Math.abs(delta)}%`;
  return '近7天相对平稳';
}

function summarizeCoverage(records = []) {
  const dates = new Set((records || []).map((x) => String(x?.date || '')).filter(Boolean));
  const count = dates.size;
  if (count >= 5) return `样本较完整（${count}/7天）`;
  if (count >= 3) return `样本一般（${count}/7天）`;
  if (count >= 1) return `样本偏弱（${count}/7天）`;
  return '暂无样本';
}

function getCoverageCount(records = []) {
  return new Set((records || []).map((x) => String(x?.date || '')).filter(Boolean)).size;
}

function buildNearbySummary(nearbyRows = [], { gapVsNearby = null, nearbyAvg = null } = {}) {
  if (!Array.isArray(nearbyRows) || !nearbyRows.length) {
    return '竞争圈样本还不够，先补数据再看。';
  }
  const completeCount = nearbyRows.filter((x) => Number(x.coverageCount || 0) >= 5).length;
  const activeCount = nearbyRows.filter((x) => Number(x.priceAdjustCount || 0) >= 2).length;
  const stockTightCount = nearbyRows.filter((x) => Number.isFinite(Number(x.estimatedStock)) && Number(x.estimatedStock) <= 4).length;

  const parts = [];
  if (gapVsNearby !== null) {
    parts.push(gapVsNearby > 0 ? `主酒店当前价格偏高（约高于竞圈 ${gapVsNearby}%）` : `主酒店当前价格仍有上探空间（约低于竞圈 ${Math.abs(gapVsNearby)}%）`);
  } else if (nearbyAvg) {
    parts.push(`竞争圈均价约 ¥${nearbyAvg}`);
  }
  if (activeCount > 0) parts.push(`竞圈里有 ${activeCount} 家最近调价比较频繁`);
  if (stockTightCount > 0) parts.push(`${stockTightCount} 家竞品库存偏紧`);
  if (completeCount > 0) parts.push(`${completeCount} 家竞品样本相对完整`);
  if (!parts.length) parts.push('竞争圈可以参考，但这轮先别过度依赖');
  return `${parts.join('，')}。`;
}

function riskPush(arr, text) {
  if (text && !arr.includes(text)) arr.push(text);
}

function buildWeights(basis = {}) {
  const weights = [
    { key: 'price_position', label: '价格定位', weight: 0.28, score: basis.gapVsNearby != null ? Math.min(100, Math.abs(Number(basis.gapVsNearby)) * 6) : 40 },
    { key: 'inventory_pressure', label: '库存压力', weight: 0.30, score: basis.futureSoldOutAvg != null ? Math.min(100, Number(basis.futureSoldOutAvg)) : 35 },
    { key: 'weekend_window', label: '周末窗口', weight: 0.16, score: basis.weekendPremium != null ? Math.min(100, Math.abs(Number(basis.weekendPremium)) * 8) : 25 },
    { key: 'volatility', label: '波动率', weight: 0.12, score: basis.volatility != null ? Math.min(100, Number(basis.volatility) * 8) : 20 },
    { key: 'competition', label: '竞争圈信号', weight: 0.14, score: basis.nearbyAvg != null ? 70 : 30 },
  ];
  return weights.map((x) => ({ ...x, weightedScore: Number((x.weight * x.score).toFixed(1)) }));
}

function buildFutureCalendar(futurePrices = []) {
  return (futurePrices || []).slice(0, 7).map((day) => {
    const soldOutRate = Number.isFinite(Number(day.soldOutRate)) ? Number(day.soldOutRate) : null;
    const totalAvailableRooms = Number.isFinite(Number(day.totalAvailableRooms)) ? Number(day.totalAvailableRooms) : null;
    let demandLevel = 'observe';
    let actionHint = '观察';
    let riskLevel = 'low';

    if (soldOutRate !== null && soldOutRate >= 75) {
      demandLevel = 'high';
      actionHint = '控库存 / 保价';
      riskLevel = 'high';
    } else if (soldOutRate !== null && soldOutRate >= 50) {
      demandLevel = 'medium';
      actionHint = '小步提价';
      riskLevel = 'medium';
    } else if (soldOutRate !== null && soldOutRate <= 20) {
      demandLevel = 'low';
      actionHint = '保量 / 观察促转化';
      riskLevel = 'medium';
    }

    return {
      date: day.date,
      minPrice: day.minPrice ?? null,
      avgPrice: day.avgPrice ?? null,
      maxPrice: day.maxPrice ?? null,
      totalAvailableRooms,
      soldOutRate,
      demandLevel,
      actionHint,
      riskLevel,
    };
  });
}

function buildExecutionChecklist({ adjustPercent = 0, futureSoldOutAvg = null, futureStockAvg = null, gapVsNearby = null, weekendPremium = null, volatility = null, statusItem = {}, _futurePrices = [], nearbyRows = [] }) {
  const steps = [];

  const defaultWatch = [];
  if (futureSoldOutAvg !== null) defaultWatch.push(`未来7天售罄率（当前 ${futureSoldOutAvg}%）`);
  if (futureStockAvg !== null) defaultWatch.push(`日均可售房量（当前 ${futureStockAvg} 间）`);
  if (gapVsNearby !== null) defaultWatch.push(`与竞争圈价差（当前 ${gapVsNearby}%）`);
  if (!defaultWatch.length) defaultWatch.push('主力房型价格、转化和库存变化');

  const quickReview = !statusItem?.hasToday ? '补采完成后立即复查' : '调价后 6-12 小时复查';
  const dayReview = !statusItem?.hasToday ? '补采后今日内复查' : '今日晚间复查';
  const nextMorningReview = '明日 10:00 前复查';

  if (!statusItem?.hasToday) {
    steps.push({
      title: '先补最新数据',
      priority: 'high',
      action: '今天先补一次最新采集，再决定是否调价。当前数据不够新，先别凭旧样本直接动价。',
      watch: '确认今日采集已完成、未来7天价格样本已更新、竞争圈样本可读。',
      reviewAt: '采集完成后立即复查',
    });
  }

  if (adjustPercent > 0) {
    steps.push({
      title: '今天先做小步提价',
      priority: futureSoldOutAvg !== null && futureSoldOutAvg >= 60 ? 'high' : 'medium',
      action: `优先调整主力房型，先上调约 ${adjustPercent}% ，不要一次性大幅改价。`,
      watch: `重点看 ${defaultWatch.slice(0, 3).join('、')}，尤其关注提价后 6-12 小时转化是否明显下滑。`,
      reviewAt: quickReview,
    });
  } else if (adjustPercent < 0) {
    steps.push({
      title: '今天先做小步降价',
      priority: 'medium',
      action: `优先下调低需求日或高价房型，先回调约 ${Math.abs(adjustPercent)}% ，避免全房型一起降。`,
      watch: `重点看 ${defaultWatch.slice(0, 3).join('、')}，确认降价后是否带来有效去化。`,
      reviewAt: quickReview,
    });
  } else {
    steps.push({
      title: '今天先稳价观察',
      priority: futureSoldOutAvg !== null && futureSoldOutAvg >= 70 ? 'high' : 'medium',
      action: futureSoldOutAvg !== null && futureSoldOutAvg >= 70
        ? '先稳价并保留高需求日库存，不急着放折扣。'
        : '先维持当前价带，避免在样本一般时频繁来回调价。',
      watch: `重点看 ${defaultWatch.slice(0, 3).join('、')}。`,
      reviewAt: futureSoldOutAvg !== null && futureSoldOutAvg >= 70 ? dayReview : nextMorningReview,
    });
  }

  if (futureSoldOutAvg !== null && futureSoldOutAvg >= 60) {
    steps.push({
      title: '库存优先',
      priority: futureSoldOutAvg >= 75 ? 'high' : 'medium',
      action: '近 2-3 天高需求日期先保库存，再决定是否继续放量，不要在高售罄窗口提前打折。',
      watch: '看近 2-3 天主力房型库存、售罄节奏和是否出现高需求日期断货。',
      reviewAt: dayReview,
    });
  }

  if (futureSoldOutAvg !== null && futureSoldOutAvg <= 25) {
    steps.push({
      title: '保量优先',
      priority: 'medium',
      action: '优先修正低需求日转化，可先动低需求日或高价房型，不建议全周统一硬扛高价。',
      watch: '看低需求日点击/下单转化、最低价房型去化，以及竞圈是否继续压价。',
      reviewAt: nextMorningReview,
    });
  }

  if (weekendPremium !== null && weekendPremium >= 8) {
    steps.push({
      title: '拆开周末和工作日',
      priority: 'medium',
      action: '把周末和工作日拆成不同价带，不要整周一个价带吃掉周末收益窗口。',
      watch: '看周末均价、周末售罄率、工作日转化是否被误伤。',
      reviewAt: '周末前一晚复查',
    });
  }

  if (gapVsNearby !== null) {
    if (gapVsNearby <= -8) {
      steps.push({
        title: '利用低价差窗口抬价',
        priority: 'medium',
        action: '你当前低于竞争圈较多，可以先抬主力房型，不必整店一起抬。',
        watch: '看抬价后是否仍保持合理转化，避免从“明显低价”一下跳到“高于竞圈”。',
        reviewAt: quickReview,
      });
    } else if (gapVsNearby >= 10) {
      steps.push({
        title: '校准与竞圈价差',
        priority: futureSoldOutAvg !== null && futureSoldOutAvg < 50 ? 'high' : 'medium',
        action: '如果库存并不紧，就先把高于竞圈过多的房型回调一点，避免长期脱离市场。',
        watch: '看回调后转化是否改善，同时盯住收益不要掉得太快。',
        reviewAt: nextMorningReview,
      });
    }
  }

  if (volatility !== null && volatility >= 10) {
    steps.push({
      title: '控制调价频率',
      priority: 'medium',
      action: '这轮尽量只做一次清晰动作，别在同一天反复来回跳价。',
      watch: '看单次调价后的转化变化，不要把噪音误判成趋势。',
      reviewAt: nextMorningReview,
    });
  }

  if (!nearbyRows.length) {
    steps.push({
      title: '补竞圈参照',
      priority: 'low',
      action: '当前竞圈样本偏弱，这轮动作先保守做；后面优先补齐 nearby 数据再做更激进策略。',
      watch: '下次采集时确认 nearby 返回是否完整，至少拿到 2 家以上有效竞品。',
      reviewAt: '补齐竞圈样本后复查',
    });
  }

  return steps.slice(0, 4);
}

export function analyzeAdvice(detail, statusItem = {}) {
  const rangeAdvice = detail?.rangeAdvice || {};
  const basis = rangeAdvice?.basis || {};
  const nearbyRows = Array.isArray(detail?.nearby) ? detail.nearby : [];
  const futurePrices = Array.isArray(detail?.futurePrices) ? detail.futurePrices : [];

  const adjustPercent = Number(rangeAdvice?.actionData?.adjustPercent || 0);
  const gapVsNearby = Number.isFinite(Number(basis?.gapVsNearby)) ? Number(basis.gapVsNearby) : null;
  const nearbyAvg = Number.isFinite(Number(basis?.nearbyAvg)) ? Number(basis.nearbyAvg) : null;
  const futureSoldOutAvg = Number.isFinite(Number(basis?.futureSoldOutAvg)) ? Number(basis.futureSoldOutAvg) : null;
  const futureStockAvg = Number.isFinite(Number(basis?.futureStockAvg)) ? Number(basis.futureStockAvg) : null;
  const weekendPremium = Number.isFinite(Number(basis?.weekendPremium)) ? Number(basis.weekendPremium) : null;
  const volatility = Number.isFinite(Number(basis?.volatility)) ? Number(basis.volatility) : null;

  const reasons = [];
  const actions = [];
  const risks = [];

  if (volatility !== null) reasons.push(`近阶段价格波动约 ${volatility}%。`);
  if (weekendPremium !== null) reasons.push(`周末溢价约 ${weekendPremium}%，可作为调价窗口参考。`);
  if (futureStockAvg !== null) reasons.push(`未来7天日均可售约 ${futureStockAvg} 间。`);
  if (futureSoldOutAvg !== null) reasons.push(`未来7天售罄率均值约 ${futureSoldOutAvg}%。`);
  if (gapVsNearby !== null && nearbyAvg) reasons.push(`相对竞争圈价差约 ${gapVsNearby}%。`);
  if (!reasons.length) reasons.push('当前建议主要基于近7天趋势、未来库存和竞争圈均价。');

  if (adjustPercent !== 0) {
    const dir = adjustPercent > 0 ? '提价' : '降价';
    actions.push({
      title: `${dir}动作`,
      desc: `建议幅度 ${adjustPercent}% 。先小步试探，不建议一次性大改。`,
    });
  } else {
    actions.push({
      title: '稳价动作',
      desc: '当前建议先稳价观察，待更多样本进来后再做动作。',
    });
  }

  if (futureSoldOutAvg !== null && futureSoldOutAvg >= 60) {
    actions.push({
      title: '库存动作',
      desc: '未来售罄率偏高，建议重点关注近2-3天房量与价格联动。',
    });
    riskPush(risks, '未来库存偏紧，如果价格未同步上调，可能损失收益。');
  }

  if (futureSoldOutAvg !== null && futureSoldOutAvg <= 25) {
    actions.push({
      title: '保量动作',
      desc: '未来库存去化偏慢，建议优先优化低需求日转化，而不是盲目保高价。',
    });
    riskPush(risks, '未来库存去化偏慢，如果持续高于竞圈，可能压缩入住率。');
  }

  if (weekendPremium !== null && weekendPremium >= 8) {
    actions.push({
      title: '周末收益动作',
      desc: '周末溢价窗口明显，建议按周末/工作日拆价，不要整周一个价带。',
    });
  }

  if (volatility !== null && volatility >= 10) {
    actions.push({
      title: '波动控制',
      desc: '近期价格波动较大，建议控制单次调价幅度，避免频繁来回跳价。',
    });
  }

  if (gapVsNearby !== null) {
    if (gapVsNearby <= -8) {
      actions.push({
        title: '竞争圈动作',
        desc: '你当前明显低于竞争圈，存在一定提价空间。',
      });
    } else if (gapVsNearby >= 10) {
      riskPush(risks, '你当前高于竞争圈较多，要警惕转化流失。');
      actions.push({
        title: '价格校准',
        desc: '建议结合库存情况谨慎校准价格，不要长期脱离竞争圈。',
      });
    }
  }

  if (!statusItem?.hasToday) {
    riskPush(risks, '今天还没有最新采集结果，建议优先关注数据新鲜度。');
  }
  if (futurePrices.length === 0) {
    riskPush(risks, '未来7天样本不足，时间段建议可信度有限。');
  }
  if (!nearbyRows.length) {
    riskPush(risks, '暂无有效竞争圈数据，竞品判断会偏弱。');
  }

  let level = 'primary';
  let levelText = '观察';
  if (Math.abs(adjustPercent) >= 5) {
    level = 'warning';
    levelText = '建议动作';
  }
  if ((futureSoldOutAvg !== null && futureSoldOutAvg >= 75) || (gapVsNearby !== null && gapVsNearby >= 12) || !statusItem?.hasToday) {
    level = 'danger';
    levelText = '重点关注';
  }
  if (gapVsNearby !== null && gapVsNearby <= -10 && futureSoldOutAvg !== null && futureSoldOutAvg >= 40) {
    level = 'success';
    levelText = '存在机会';
  }

  // 置信度（2026-10-19 按新信号体系重算）：数据厚度 + 信号一致性，不再靠条数凑满
  // 旧逻辑只看 futurePrices/nearby 条数，经常无脑顶到 95，虚高不可信。
  let confidence = 40;
  // ① 数据厚度：有历史规律/价格分位说明长历史到位（45 天窗口）
  const hasLongHistory = !!rangeAdvice?.historicalPatterns || basis?.selfPercentile != null;
  const historyDays = Number(rangeAdvice?.sampleCount) > 0 ? Number(rangeAdvice.sampleCount) : 0;
  if (hasLongHistory) confidence += 15;
  if (historyDays >= 21) confidence += 10;
  else if (historyDays >= 7) confidence += 5;
  // ② 信号一致性：多个独立信号指向同一方向 → 更可信
  const reasonSignals = Array.isArray(rangeAdvice?.actionData?.reasonSignals) ? rangeAdvice.actionData.reasonSignals : [];
  const agreementSignals = reasonSignals.length;
  if (agreementSignals >= 3) confidence += 15;
  else if (agreementSignals === 2) confidence += 10;
  else if (agreementSignals === 1) confidence += 5;
  // ③ 竞圈与远期样本（辅助，权重下调）
  if (futurePrices.length >= 5) confidence += 8;
  if (nearbyRows.length >= 2) confidence += 12;
  // ④ 建议回看验证过上次方向 → 可信度提升；上次错了 → 降级
  if (rangeAdvice?.adviceReview?.summaryText) {
    confidence += rangeAdvice.adviceReview.hit === true ? 5 : -8;
  }
  confidence = Math.max(30, Math.min(85, confidence));

  let priorityScore = 50;
  if (!statusItem?.hasToday) priorityScore += 18;
  if (futureSoldOutAvg !== null && futureSoldOutAvg >= 75) priorityScore += 20;
  if (futureSoldOutAvg !== null && futureSoldOutAvg >= 55) priorityScore += 10;
  if (gapVsNearby !== null && gapVsNearby >= 12) priorityScore += 18;
  if (gapVsNearby !== null && gapVsNearby <= -10) priorityScore += 14;
  if (Math.abs(adjustPercent) >= 5) priorityScore += 12;
  if (weekendPremium !== null && weekendPremium >= 8) priorityScore += 8;
  if (futurePrices.length === 0) priorityScore -= 8;
  priorityScore = Math.max(30, Math.min(99, priorityScore));

  const directionText = adjustPercent > 0 ? `建议提价 ${adjustPercent}%` : adjustPercent < 0 ? `建议降价 ${Math.abs(adjustPercent)}%` : '建议稳价观察';
  const inventoryText = futureSoldOutAvg !== null && futureSoldOutAvg >= 60
    ? `库存偏紧 ${futureSoldOutAvg}%`
    : futureStockAvg !== null
      ? `日均可售 ${futureStockAvg} 间`
      : '库存样本一般';
  const nearbyText = gapVsNearby !== null
    ? (gapVsNearby > 0 ? `高于竞圈 ${gapVsNearby}%` : `低于竞圈 ${Math.abs(gapVsNearby)}%`)
    : '竞圈样本不足';

  const weights = buildWeights(basis);
  const futureCalendar = buildFutureCalendar(futurePrices);
  const executionChecklist = buildExecutionChecklist({
    adjustPercent,
    futureSoldOutAvg,
    futureStockAvg,
    gapVsNearby,
    weekendPremium,
    volatility,
    statusItem,
    futurePrices,
    nearbyRows,
  });
  const sections = {
    basis: reasons,
    actions,
    risks,
    weights,
    futureCalendar,
    executionChecklist,
    references: {
      basis,
      llmMeta: rangeAdvice?.llmMeta || null,
      reasonSignals: rangeAdvice?.actionData?.reasonSignals || [],
    },
  };

  return {
    hotelId: detail?.hotel?.hotelId || statusItem?.hotelId || '',
    hotelName: detail?.hotel?.hotelName || statusItem?.name || '',
    headline: sanitizeAdviceText(rangeAdvice?.summary) || '当前样本不足，建议先继续观察。',
    actionLine: sanitizeAdviceText(rangeAdvice?.action) || '先维持当前策略，等待更多样本。',
    priceSignal: sanitizeAdviceText(rangeAdvice?.trend) || '价格趋势样本不足',
    inventorySignal: sanitizeAdviceText(rangeAdvice?.inventory) || '库存样本不足',
    nearbySignal: nearbyAvg ? `竞争圈均价约 ¥${nearbyAvg}` : '暂无竞争圈均价',
    confidenceText: `${confidence}/100`,
    confidence,
    level,
    levelText,
    scopeLabel: '近7天建议',
    generatedAtText: rangeAdvice?.generatedAt ? new Date(rangeAdvice.generatedAt).toLocaleString('zh-CN') : '刚刚生成/暂无时间',
    reasons: reasons.slice(0, 4),
    actions: actions.slice(0, 3),
    risks: risks.slice(0, 4),
    executionChecklist: executionChecklist.slice(0, 4),
    nearbyRows: nearbyRows.map((x) => ({
      ...x,
      distanceText: formatDistance(x.distance),
      compareText: gapVsNearby !== null
        ? (gapVsNearby > 0 ? `主酒店高于竞圈 ${gapVsNearby}%` : `主酒店低于竞圈 ${Math.abs(gapVsNearby)}%`)
        : '暂无稳定价差结论',
    })),
    nearbyConclusion: buildNearbySummary(nearbyRows, { gapVsNearby, nearbyAvg }),
    directionText,
    inventoryText,
    nearbyText,
    priorityScore,
    entitlement: detail?.entitlement || {},
    rangeAdvice,
    sections,
  };
}

async function getStatusList(userId) {
  const hotels = await MonitorList.find({ userId, role: { $ne: 'competitor' } }).lean();
  const today = dayjs().format('YYYY-MM-DD');
  const hotelIds = hotels.map(h => h.hotelId);
  const latestRecords = hotelIds.length
    ? await ScrapeRecord.aggregate([
        { $match: { userId, hotelId: { $in: hotelIds } } },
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
  return hotels.map((h) => {
    const latest = latestMap.get(String(h.hotelId));
    return {
      hotelId: h.hotelId,
      name: h.name,
      city: h.city || '',
      brand: h.brand || '',
      isActive: h.isActive !== false,
      lastScrape: latest?.scrapedAt || null,
      lastDate: latest?.date || null,
      hasToday: latest?.date === today,
    };
  });
}

export async function buildDetailForHotel(user, hotelId, planDef, statusItem = {}) {
  const today = dayjs().format('YYYY-MM-DD');
  const records = await ScrapeRecord.find(
    { userId: user._id, hotelId, date: today },
    { raw: 0 },
    { sort: { date: -1, scrapedAt: -1 } }
  ).lean();

  // v2 M4 双身份容错：当日记录可能混有竞对补采形态（无 nearby/futurePrices，作为另一家店的竞对被 upsert），
  // 且 scrapedAt 通常比主采晚。基座必须选主形态最新一条；全竞对形态时退回 records[0]（保底可用）。
  const mainFormRecords = records.filter(r => isMainFormRecord(r));
  const selected = (mainFormRecords.length ? mainFormRecords[0] : null) || records[0] || null;
  const canSeeStock = planDef.stockFieldVisible === true;
  const hotelMeta = selected?.hotelMeta || { roomCount: null, renovationTime: '' };
  const monitorItem = await MonitorList.findOne(
    { userId: user._id, hotelId },
    { competitorHotels: 1, nearbyCandidates: 1 }
  ).lean();
  let futurePrices = selected?.futurePrices || [];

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

  // H5 引擎统一（2026-10-19）：新价格信号引擎需要长历史（周几规律/价格分位/竞对画像/回看）
  const since7d = dayjs().subtract(6, 'day').format('YYYY-MM-DD');
  const since45d = dayjs().subtract(44, 'day').format('YYYY-MM-DD');
  const historyRows = await ScrapeRecord.find(
    { userId: user._id, hotelId, date: { $gte: since45d } },
    {
      minPrice: 1, soldOutRate: 1, date: 1, scrapedAt: 1,
      'nearby.name': 1, 'nearby.minPrice': 1,
      'futurePrices.date': 1, 'futurePrices.minPrice': 1,
      'rooms.name': 1, 'rooms.minPrice': 1,
      'pointAdvice.action': 1, 'pointAdvice.actionData': 1,
    },
    { sort: { date: 1, scrapedAt: 1 } }
  ).lean();
  // 近 7 天 records（新引擎的 7 天统计语义）：取主形态记录，无则回退全量
  const recent7dMain = historyRows.filter(r => r.date >= since7d && isMainFormRecord(r));
  const recent7d = (recent7dMain.length ? recent7dMain : historyRows.filter(r => r.date >= since7d));
  const nearbyBase = buildNearbyDisplayRows(selected, monitorItem, hotelId, selected?.scrapedAt || null, 3);

  const nearbyHotelIds = nearbyBase.map((x) => x.hotelId).filter(Boolean);
  const nearbyHistoryRows = nearbyHotelIds.length
    ? await ScrapeRecord.find(
        { userId: user._id, hotelId: { $in: nearbyHotelIds }, date: { $gte: dayjs().subtract(6, 'day').format('YYYY-MM-DD') } },
        { hotelId: 1, date: 1, minPrice: 1, futurePrices: 1 },
        { sort: { date: 1, scrapedAt: 1 } }
      ).lean()
    : [];
  const nearbyHistoryMap = new Map();
  for (const row of nearbyHistoryRows) {
    const key = String(row.hotelId || '');
    if (!key) continue;
    const arr = nearbyHistoryMap.get(key) || [];
    arr.push(row);
    nearbyHistoryMap.set(key, arr);
  }

  const nearby = nearbyBase.map((n) => {
    const rows = nearbyHistoryMap.get(String(n.hotelId || '')) || [];
    const latest = rows[rows.length - 1] || null;
    const latestFuture = Array.isArray(latest?.futurePrices) ? latest.futurePrices : [];
    const stockValues = latestFuture
      .map((d) => Number(d?.totalAvailableRooms))
      .filter((v) => Number.isFinite(v));
    const estimatedStock = stockValues.length
      ? Math.round(stockValues.reduce((a, b) => a + b, 0) / stockValues.length)
      : null;
    const priceAdjustCount = countPriceAdjustments(rows);
    const priceTrendText = summarizePriceTrend(rows);
    const coverageCount = getCoverageCount(rows);
    const coverageText = summarizeCoverage(rows);
    const sortScore = (coverageCount * 20)
      + (Number.isFinite(Number(estimatedStock)) ? Math.max(0, 12 - Number(estimatedStock)) : 0)
      + (priceAdjustCount * 6)
      + (Number.isFinite(Number(n.distance)) ? Math.max(0, 8 - Number(n.distance) / 300) : 0);
    return {
      ...n,
      estimatedStock,
      priceAdjustCount,
      priceTrendText,
      coverageCount,
      coverageText,
      sortScore,
    };
  }).sort((a, b) => Number(b.sortScore || 0) - Number(a.sortScore || 0));

  const ruleConfig = await getAiRuleConfig();
  const signalWeights = await getFeedbackSignalWeights({
    scope: 'future7d',
    hotelId,
    reasonSignals: getCandidateSignalsForScope('future7d'),
    maxDays: 7,
  });
  const dynamicThresholdsRaw = getDynamicThresholds('future7d', signalWeights);
  const dynamicThresholds = {
    ...dynamicThresholdsRaw,
    holdOrUpSoldOutAvg: ruleConfig?.range?.holdOrUpSoldOutAvg ?? dynamicThresholdsRaw.holdOrUpSoldOutAvg,
    holdOrUpTightRate: ruleConfig?.range?.holdOrUpTightRate ?? dynamicThresholdsRaw.holdOrUpTightRate,
    weekendPremiumUp: ruleConfig?.range?.weekendPremiumUp ?? dynamicThresholdsRaw.weekendPremiumUp,
    gapVsNearbyUp: ruleConfig?.range?.gapVsNearbyUp ?? dynamicThresholdsRaw.gapVsNearbyUp,
  };
  // v2 M3：注入竞争圈对比信号（房型级对标/集体降价/机会窗口），供 adviceCore 激活竞争配置位
  let compareData = null;
  try {
    const monitor = await MonitorList.findOne({ userId: user._id, hotelId }).lean();
    if (monitor) {
      // v2 M4 双身份容错：基座必须取 main-form（主采完整形态）记录。
      // 裸 findOne sort scrapedAt desc 会命中竞对补采形态（nearby 空 → compare 信号全 0）。
      const recentForForm = await ScrapeRecord.find({ userId: user._id, hotelId }).sort({ scrapedAt: -1 }).limit(5).lean();
      const myLatest = recentForForm.find(r => isMainFormRecord(r)) || recentForForm[0] || null;
      if (myLatest) {
        const latestNearby = (myLatest.nearby || []).map(n => ({
          hotelId: n.hotelId || n.providerHotelId || '',
          hotelName: n.name || '',
          minPrice: n.minPrice ?? null,
        }));
        const competitorRooms = {};
        const competitorSeries = {};
        for (const n of latestNearby) {
          const compId = String(n.hotelId || '');
          if (!compId) continue;
          const compRecs = await ScrapeRecord.find({ userId: user._id, hotelId: compId }).sort({ scrapedAt: -1 }).limit(2).lean();
          if (compRecs.length) {
            competitorRooms[compId] = (compRecs[0].rooms || []).map(r => ({ name: r.name, minPrice: r.minPrice, soldOutRate: r.soldOutRate }));
            competitorSeries[compId] = compRecs.slice().reverse().map(r => ({ date: r.date, price: Number(r.minPrice) > 0 ? Number(r.minPrice) : null }));
          }
        }
        const myRooms = (myLatest.rooms || []).map(r => ({ name: r.name, minPrice: r.minPrice }));
        compareData = {
          matrix: buildPriceCompareMatrix({ minPrice: myLatest.minPrice, rooms: myRooms }, latestNearby),
          competitorRooms,
          competitorSeries,
        };
      }
    }
  } catch (err) {
    console.error('[aiAdvice] 对比信号组装失败:', err?.message || err);
  }
  const compareSignals = compareData ? extractSignalsFromCompare(compareData) : null;
  // v2 M4：competition 配置节传入 adviceCore（Admin 可调：机会数/集体降价家数/超车谨慎开关）
  const competitionConfig = ruleConfig?.competition || undefined;
  // H5 引擎统一（2026-10-19）：主建议改用价格信号引擎（与机器人/采集端同一套决策口径）
  const rangeBaseAdvice = buildAiAdvice(recent7d, {
    rooms: selected?.rooms || [],
    nearby: (selected?.nearby || []).map(n => ({ name: n.name, minPrice: n.minPrice })),
    futurePrices: futurePrices || [],
    history: historyRows,
  });
  // 兼容层：H5 卡片仍展示远期库存（旧引擎计算的字段，新引擎不含）
  const legacyRange = buildRangeAdviceCore('future7d', recordsOut, futurePrices, dynamicThresholds, { compareSignals, competitionConfig });
  const mergedBaseAdvice = {
    ...rangeBaseAdvice,
    scope: 'future7d',
    basis: {
      ...(rangeBaseAdvice.basis || {}),
      ...(legacyRange.basis?.futureSoldOutAvg != null ? { futureSoldOutAvg: legacyRange.basis.futureSoldOutAvg } : {}),
      ...(legacyRange.basis?.futureStockAvg != null ? { futureStockAvg: legacyRange.basis.futureStockAvg } : {}),
      ...(legacyRange.basis?.futureDelta != null && rangeBaseAdvice.basis?.futureDelta == null ? { futureDelta: legacyRange.basis.futureDelta } : {}),
    },
  };
  const rangeAdvice = await applyLlmAdviceIfEnabled({
    scope: 'future7d',
    hotel: {
      hotelId,
      hotelName: selected?.hotelName || statusItem?.name || '',
      roomCount: hotelMeta.roomCount,
      renovationTime: hotelMeta.renovationTime || '',
    },
    baseAdvice: mergedBaseAdvice,
    extra: {
      futurePrices: (futurePrices || []).slice(0, 7),
      slot: selected?.scrapedAt || null,
      compareSignals,
    },
    user,
  });

  return {
    hotel: {
      hotelId,
      hotelName: selected?.hotelName || statusItem?.name || '',
      roomCount: hotelMeta.roomCount,
      renovationTime: hotelMeta.renovationTime || '',
    },
    futurePrices,
    nearby,
    rangeAdvice: {
      ...rangeAdvice,
      dynamicThresholds,
    },
    entitlement: {
      stockFieldVisible: canSeeStock,
    },
  };
}

router.get('/overview', authenticate, async (req, res, next) => {
  try {
    const force = String(req.query.refresh || '').toLowerCase() === '1';
    const cached = await readPageCache({ scope: 'overview', userId: req.user._id, planCode: req.user.plan || 'free', force });
    if (cached) {
      return res.json({ ...cached, cacheMeta: { hit: true, scope: 'overview' } });
    }

    // B3 判定统一：planDef 改经 getUserEntitlements（过期付费档按 free 结算，原 planMap 直读不做过期判断）
    const planDef = await getUserEntitlements(req.user);
    const plan = await buildPlanPayload(req.user);
    const statuses = (await getStatusList(req.user._id)).filter((x) => x.isActive !== false);

    const cards = await Promise.all(statuses.map(async (item) => {
      try {
        const detail = await buildDetailForHotel(req.user, item.hotelId, planDef, item);
        return analyzeAdvice(detail, item);
      } catch {
        return {
          hotelId: item.hotelId,
          hotelName: item.name,
          headline: '该酒店建议暂时生成失败，请稍后重试。',
          actionLine: '建议先检查该酒店采集状态。',
          priceSignal: '样本异常',
          inventorySignal: '样本异常',
          nearbySignal: '竞圈待补齐',
          confidenceText: '35/100',
          confidence: 35,
          level: 'warning',
          levelText: '待重试',
          scopeLabel: '近7天建议',
          generatedAtText: '暂无',
          reasons: ['当前建议生成失败，可能是样本不足或读取异常。'],
          actions: [{ title: '检查数据', desc: '建议先确认采集状态，再刷新 AI 建议。' }],
          risks: ['建议暂时不可用，可能是样本不足或读取失败。'],
          executionChecklist: [{ title: '先补数据', priority: 'high', action: '先检查该酒店采集状态并补齐最新样本，再重新生成 AI 建议。', watch: '确认今日采集、未来7天价格、竞争圈样本都已更新。', reviewAt: '补采完成后立即复查' }],
          nearbyRows: [],
          nearbyConclusion: '当前暂无足够竞争圈数据。',
          directionText: '待生成',
          inventoryText: '样本异常',
          nearbyText: '竞圈待补齐',
          priorityScore: 40,
          sections: { basis: [], actions: [], risks: [], weights: [], futureCalendar: [], references: {} },
        };
      }
    }));

    cards.sort((a, b) => b.priorityScore - a.priorityScore);
    const payload = {
      plan,
      stats: {
        monitorCount: statuses.length,
        urgentCount: cards.filter((x) => x.level === 'danger' || x.priorityScore >= 78).length,
        opportunityCount: cards.filter((x) => x.level === 'success').length,
      },
      cards,
      recommendedHotelId: cards[0]?.hotelId || '',
    };

    await writePageCache({ scope: 'overview', userId: req.user._id, planCode: req.user.plan || 'free', ttlSec: OVERVIEW_CACHE_TTL_SEC, payload });
    res.json({ ...payload, cacheMeta: { hit: false, scope: 'overview' } });
  } catch (err) { next(err); }
});

router.get('/:hotelId', authenticate, async (req, res, next) => {
  try {
    const { hotelId } = req.params;
    const force = String(req.query.refresh || '').toLowerCase() === '1';
    const cached = await readPageCache({ scope: 'detail', userId: req.user._id, hotelId, planCode: req.user.plan || 'free', force });
    if (cached) {
      return res.json({ ...cached, cacheMeta: { hit: true, scope: 'detail' } });
    }

    // B3 判定统一：planDef 改经 getUserEntitlements（过期付费档按 free 结算，原 planMap 直读不做过期判断）
    const planDef = await getUserEntitlements(req.user);
    const plan = await buildPlanPayload(req.user);
    const statuses = await getStatusList(req.user._id);
    const statusItem = statuses.find((x) => String(x.hotelId) === String(hotelId));
    if (!statusItem) return res.status(404).json({ error: '未找到该酒店的监控记录' });

    const detail = await buildDetailForHotel(req.user, hotelId, planDef, statusItem);
    const baseAdvice = analyzeAdvice(detail, statusItem);
    const feedback = await getFeedbackBundle({ userId: req.user._id, hotelId, scope: 'future7d' });
    const signalWeights = await getFeedbackSignalWeights({
      scope: 'future7d',
      hotelId,
      reasonSignals: getCandidateSignalsForScope('future7d'),
      maxDays: 7,
    });
    const advice = applyFeedbackSignalToAdvice({ ...baseAdvice, scope: 'future7d' }, {
      feedbackSummary: feedback.summary,
      signalWeights,
    });
    const payload = { plan, advice, feedback };
    await writePageCache({ scope: 'detail', userId: req.user._id, hotelId, planCode: req.user.plan || 'free', ttlSec: DETAIL_CACHE_TTL_SEC, payload });
    res.json({ ...payload, cacheMeta: { hit: false, scope: 'detail' } });
  } catch (err) { next(err); }
});

router.post('/:hotelId/feedback', authenticate, async (req, res, next) => {
  try {
    const { hotelId } = req.params;
    const feedback = String(req.body?.feedback || '').trim();
    const note = String(req.body?.note || '').trim().slice(0, 300);
    if (!['like', 'dislike'].includes(feedback)) {
      return res.status(400).json({ error: 'feedback 必须是 like 或 dislike' });
    }

    // B3 判定统一：planDef 改经 getUserEntitlements（过期付费档按 free 结算，原 planMap 直读不做过期判断）
    const planDef = await getUserEntitlements(req.user);
    const statuses = await getStatusList(req.user._id);
    const statusItem = statuses.find((x) => String(x.hotelId) === String(hotelId));
    if (!statusItem) return res.status(404).json({ error: '未找到该酒店的监控记录' });

    const detail = await buildDetailForHotel(req.user, hotelId, planDef, statusItem);
    const advice = analyzeAdvice(detail, statusItem);
    const refs = advice?.sections?.references || {};
    const reasonSignals = extractAdviceReasonSignals(advice)

    await AiAdviceFeedback.findOneAndUpdate(
      { userId: req.user._id, hotelId, scope: 'future7d' },
      {
        userId: req.user._id,
        hotelId,
        hotelName: advice.hotelName || statusItem.name || '',
        scope: 'future7d',
        feedback,
        note,
        planCode: req.user.plan || 'free',
        confidence: advice.confidence ?? null,
        priorityScore: advice.priorityScore ?? null,
        headline: advice.headline || '',
        actionLine: advice.actionLine || '',
        reasonSignals,
        patternKeys: buildRulePatternKeys(reasonSignals, 'future7d'),
        promptVersion: refs.llmMeta?.promptVersion || '',
        cacheKey: refs.llmMeta?.cacheKey || '',
        model: refs.llmMeta?.model || '',
        source: 'analytics_detail',
      },
      { upsert: true, new: true }
    );

    await AiAdvicePageCache.deleteMany({ userId: req.user._id, hotelId, scope: 'detail' });

    const bundle = await getFeedbackBundle({ userId: req.user._id, hotelId, scope: 'future7d' });
    res.json({ ok: true, feedback: bundle });
  } catch (err) { next(err); }
});

router.delete('/:hotelId/feedback', authenticate, async (req, res, next) => {
  try {
    const { hotelId } = req.params;
    await AiAdviceFeedback.deleteOne({ userId: req.user._id, hotelId, scope: 'future7d' });
    await AiAdvicePageCache.deleteMany({ userId: req.user._id, hotelId, scope: 'detail' });
    const bundle = await getFeedbackBundle({ userId: req.user._id, hotelId, scope: 'future7d' });
    res.json({ ok: true, feedback: bundle });
  } catch (err) { next(err); }
});

export default router;
