// src/services/scrapeService.mjs - 采集引擎封装（独立运行，不依赖 jjhotel skill）
import ScrapeRecord from '../models/ScrapeRecord.mjs';
import ScrapeJob from '../models/ScrapeJob.mjs';
import { assertScrapeJobLease, updateLeasedScrapeJob } from './scrapeJobLease.mjs';
import MonitorList from '../models/MonitorList.mjs';
import { checkScrapeWindowAsync, getScrapeBusinessDate } from '../utils/scheduleHelper.mjs';
import { checkAlerts, checkCompareAlerts } from './alertService.mjs';
import { cacheDel } from '../config/redis.mjs';
import { searchNearbyCrossBrand } from './geoHotelSearch.mjs';
import { normalizeProviderContext } from './providerCatalog.mjs';
import { resetScrapeBackoff } from './scrapeBackoff.mjs';
import { recordCtripVerification } from './ctripSessionService.mjs';
import { normalizeProviderDistanceMeters } from './providerDistance.mjs';
import dayjs from 'dayjs';
import { buildHotelDetailUrl } from '../utils/hotel-url.mjs';
import { getUserEntitlements } from './entitlements.mjs';
import User from '../models/User.mjs';
import { extractSignalsFromFuturePrices, extractPriceSignals, extractHistoricalPatterns, reviewPastAdvice, extractCompetitorProfiles, extractRoomTierSignals, extractHolidaySignal } from './adviceCore.mjs';
import { buildAdviceForecast } from './adviceForecast.mjs';

const SCRAPE_TASK_TIMEOUT_MS = Math.max(10_000, Number(process.env.SCRAPE_TASK_TIMEOUT_MS || 90_000));
const SCHEDULER_RETRY_MAX = Math.max(0, Number(process.env.SCHEDULER_RETRY_MAX || 0));
const SCRAPE_QUEUE_DISABLED = process.env.SCRAPE_QUEUE_DISABLED === 'true';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// 安全毫秒差：任一缺失/非法 → null，并夹到 [0, 2^31-1]，
// 避免把绝对时间戳/越界值写入 PG 的 INTEGER 列（durationMs/scrapeDurationMs）。
function safeDurationMs(finishedAt, startedLike) {
  if (startedLike == null) return null;
  const end = finishedAt instanceof Date ? finishedAt.getTime() : new Date(finishedAt).getTime();
  const start = startedLike instanceof Date ? startedLike.getTime() : new Date(startedLike).getTime();
  if (!Number.isFinite(end) || !Number.isFinite(start)) return null;
  const diff = end - start;
  if (diff < 0) return 0;
  return Math.min(Math.round(diff), 2147483647);
}

function withTimeout(promise, timeoutMs, label = 'task_timeout') {
  let timer;
  const timeoutPromise = new Promise((_, reject) => {
    timer = setTimeout(() => {
      const err = new Error(`${label}:${timeoutMs}ms`);
      err.code = 'TIMEOUT';
      reject(err);
    }, timeoutMs);
  });
  return Promise.race([promise, timeoutPromise]).finally(() => clearTimeout(timer));
}

function normalizeErrorCode(err) {
  const msg = String(err?.message || '').toLowerCase();
  const code = String(err?.code || '').toUpperCase();
  if (code === 'TIMEOUT' || msg.includes('timeout')) return 'TIMEOUT';
  if (msg.includes('api_blocked')) return 'API_BLOCKED';
  if (msg.includes('empty_room_list')) return 'EMPTY_ROOM_LIST';
  if (code.includes('ECONN') || code.includes('ENOTFOUND') || code.includes('ETIMEDOUT') || msg.includes('econn') || msg.includes('enotfound')) return 'NETWORK';
  if (msg.includes('429') || msg.includes('rate limit')) return 'RATE_LIMIT';
  if (msg.includes('403') || msg.includes('forbidden')) return 'FORBIDDEN';
  if (msg.includes('404') || msg.includes('not found')) return 'NOT_FOUND';
  if (msg.includes('500') || msg.includes('502') || msg.includes('503') || msg.includes('504')) return 'UPSTREAM_5XX';
  return code || 'SCRAPE_FAILED';
}

function normalizeErrorLayer(err) {
  const msg = String(err?.message || '');
  if (String(err?.code || '').toUpperCase() === 'EXPIRED') return 'QUEUE';
  if (msg.includes('SCRAPE_CHAIN_FAILED')) {
    if (msg.includes('CTRIP_BROWSER:')) return 'CTRIP';
    if (msg.includes('BROWSER:')) return 'BROWSER';
    if (msg.includes('URL_BROWSER:')) return 'URL_BROWSER';
    if (msg.includes('API_PC:')) return 'PC';
    if (msg.includes('API_HUAZHU:')) return 'HUAZHU';
    if (msg.includes('API_H5:')) return 'H5';
    return 'UNKNOWN';
  }
  if (msg.includes('ctrip_login_wall') || msg.includes('empty_room_list:ctrip_browser')) return 'CTRIP';
  if (msg.includes('API_HUAZHU') || msg.includes('HUAZHU')) return 'HUAZHU';
  if (msg.includes('browser_fallback') || msg.includes('data_not_ready') || msg.includes('BROWSER')) return 'BROWSER';
  if (msg.includes('URL_BROWSER')) return 'URL_BROWSER';
  if (msg.includes('API_PC') || msg.includes('PC(')) return 'PC';
  if (msg.includes('API_H5') || msg.includes('H5') || msg.includes('API_BLOCKED') || msg.includes('签名') || msg.includes('房价失败')) return 'H5';
  if (msg.includes('empty_room_list:url') || msg.includes('empty_room_list:browser')) return 'BROWSER';
  if (msg.includes('empty_room_list:h5')) return 'H5';
  if (msg.includes('empty_room_list:pc')) return 'PC';
  if (msg.includes('TIMEOUT')) return 'TIMEOUT';
  return 'UNKNOWN';
}

function isRetryableError(err) {
  const code = normalizeErrorCode(err);
  return ['TIMEOUT', 'NETWORK', 'RATE_LIMIT', 'UPSTREAM_5XX', 'EMPTY_ROOM_LIST', 'API_BLOCKED'].includes(code);
}

// 过期任务宽限期：checkIn 早于 N 天前仍会被执行，写入误导性历史数据（如进程中断多日的
// 僵尸 queued job）。默认 2 天，环境变量可调；0 表示不做过期拦截。
const SCRAPE_JOB_STALE_DAYS = Math.max(0, Number(process.env.SCRAPE_JOB_STALE_DAYS ?? 2));

/**
 * 判断 job 的 checkIn 是否已过期（超出宽限期）。checkIn 为空视为未过期。
 * @param {Object} job - ScrapeJob（checkIn 字符串 YYYY-MM-DD）
 * @returns {boolean}
 */
export function isScrapeJobExpired(job) {
  if (SCRAPE_JOB_STALE_DAYS <= 0) return false;
  const checkIn = String(job?.checkIn || '').trim();
  if (!checkIn) return false;
  const cutoff = dayjs().subtract(SCRAPE_JOB_STALE_DAYS, 'day').format('YYYY-MM-DD');
  return checkIn < cutoff;
}

let _scraper = null;
async function getScraper() {
  if (!_scraper) {
    const { HotelScraper } = await import('../lib/scraper.mjs');
    _scraper = new HotelScraper();
    await _scraper.init();
  }
  return _scraper;
}

// 启动时恢复僵尸采集任务：running 说明进程中断，退回 queued 由消费者重试；
// queued 本身就是合法待消费状态，不应清理。model 参数仅为测试注入。
export async function reapOrphanedScrapeJobs(model = ScrapeJob) {
  try {
    const res = await model.updateMany(
      { status: 'running' },
      {
        $set: {
          status: 'queued',
          startedAt: null,
          finishedAt: null,
          errorMessage: 'resumed_after_restart',
          errorCode: 'RESUMED',
          errorLayer: 'RESTART',
          channelUsed: '',
        },
      }
    );
    if (res?.modified) console.log(`[queue] 恢复 ${res.modified} 个中断任务到队列`);

    // 中断多日的 queued job checkIn 已过期，执行只会写入误导性历史数据，直接标 failed
    if (SCRAPE_JOB_STALE_DAYS > 0) {
      const cutoff = dayjs().subtract(SCRAPE_JOB_STALE_DAYS, 'day').format('YYYY-MM-DD');
      const expired = await model.updateMany(
        {
          status: 'queued',
          checkIn: { $ne: '', $lt: cutoff },
        },
        {
          $set: {
            status: 'failed',
            finishedAt: new Date(),
            errorMessage: `expired_queued_job: checkIn=${cutoff} 之前`,
            errorCode: 'EXPIRED',
            errorLayer: 'QUEUE',
            channelUsed: '',
          },
        }
      );
      if (expired?.modified) console.log(`[queue] 过期僵尸任务清理 ${expired.modified} 个（checkIn 早于 ${cutoff}）`);
      return (res?.modified || 0) + (expired?.modified || 0);
    }

    return res?.modified || 0;
  } catch (err) {
    console.error('[queue] 恢复中断任务失败:', err.message);
    return 0;
  }
}

function buildPointAdviceSections(advice = {}, snapshot = {}) {
  const basis = advice?.basis || {};
  const actionData = advice?.actionData || {};
  const nearby = Array.isArray(snapshot?.nearby) ? snapshot.nearby : [];
  const reasons = [];
  const actions = [];
  const risks = [];

  if (basis.volatility != null) reasons.push(`近 7 天价格上下浮动约 ${basis.volatility}%。`);
  if (basis.roomSpread != null) reasons.push(`同一天里最便宜和最贵的房型差约 ${basis.roomSpread}%。`);
  if (basis.tightRate != null) reasons.push(`${Math.round(basis.tightRate)}% 的房型只剩一两间房。`);
  if (basis.soldOutAvg != null) reasons.push(`这一周平均每天卖掉约 ${basis.soldOutAvg}% 的房。`);
  if (basis.gapPrice != null) {
    reasons.push(basis.gapPrice > 0
      ? `你比周围对手贵 ¥${Math.abs(Math.round(basis.gapPrice))}。`
      : basis.gapPrice < 0
        ? `你比周围对手便宜 ¥${Math.abs(Math.round(basis.gapPrice))}。`
        : '你和周围对手价格持平。');
  } else if (basis.gapVsNearby != null) {
    reasons.push(`和周围对手的价差约 ${basis.gapVsNearby}%。`);
  }
  if (!reasons.length) reasons.push('这条建议主要看的是近 7 天价格、剩房情况和周围对手的价格。');

  if (actionData.direction === 'up') {
    actions.push({ title: '提价动作', desc: `建议小步提价 ${actionData.adjustPercent ?? 0}% 左右，明早看订单有没有掉。` });
  } else if (actionData.direction === 'down') {
    actions.push({ title: '降价动作', desc: `你比周围对手贵，把便宜点的房型降 ${actionData.adjustPercent ?? 0}% 左右引客。` });
  } else {
    actions.push({ title: '稳价动作', desc: '价格先不动，今天盯着卖房速度和周围对手调价。' });
  }

  if (basis.tightRate != null && basis.tightRate >= 50) {
    actions.push({ title: '控库存', desc: '剩房不多，建议优先保价，别急着放低价。' });
    risks.push('剩房不多，如果不保价，可能白白损失收益。');
  }

  if (basis.gapVsNearby != null && basis.gapVsNearby >= 10) {
    risks.push('你比周围对手贵不少，小心客人跑去对手那边订。');
  }
  if (basis.gapVsNearby != null && basis.gapVsNearby <= -8) {
    actions.push({ title: '机会动作', desc: '你比周围对手便宜不少，是提价的好时机。' });
  }

  const weights = [
    { key: 'price_position', label: '价格定位', weight: 0.35, score: basis.gapVsNearby != null ? Math.min(100, Math.abs(Number(basis.gapVsNearby)) * 6) : 40 },
    { key: 'inventory_pressure', label: '库存压力', weight: 0.35, score: basis.tightRate != null ? Math.min(100, Number(basis.tightRate)) : 35 },
    { key: 'volatility', label: '波动率', weight: 0.15, score: basis.volatility != null ? Math.min(100, Number(basis.volatility) * 8) : 25 },
    { key: 'competition', label: '竞争圈信号', weight: 0.15, score: nearby.length ? 70 : 30 },
  ].map((x) => ({ ...x, weightedScore: Number((x.weight * x.score).toFixed(1)) }));

  return {
    basis: reasons,
    actions,
    risks,
    weights,
    references: {
      basis,
      reasonSignals: Array.isArray(actionData.reasonSignals) ? actionData.reasonSignals : [],
      llmMeta: advice?.llmMeta || null,
    },
  };
}

export function buildAiAdvice(records, snapshot = {}) {
  if (!records.length) {
    return {
      summary: '近 7 天还没有采集到价格数据。',
      trend: '数据再攒几天才能看出价格走势。',
      inventory: '暂时看不到卖房情况。',
      action: '先保持当前价格，等数据攒够了再调。',
      generatedAt: new Date(),
    };
  }

  const prices = records.map(r => Number(r.minPrice || 0)).filter(v => v > 0);
  const first = prices[0] || 0;
  const last = prices[prices.length - 1] || 0;
  const avg = prices.length ? Math.round(prices.reduce((a, b) => a + b, 0) / prices.length) : 0;
  const delta = first > 0 ? ((last - first) / first) * 100 : 0;

  const soldOutRates = records.map(r => Number(r.soldOutRate || 0)).filter(v => Number.isFinite(v));
  const soldOutAvg = soldOutRates.length ? Math.round(soldOutRates.reduce((a, b) => a + b, 0) / soldOutRates.length) : 0;

  const roomPrices = (snapshot.rooms || []).map(r => Number(r.minPrice || 0)).filter(v => v > 0);
  const roomMin = roomPrices.length ? Math.min(...roomPrices) : 0;
  const roomMax = roomPrices.length ? Math.max(...roomPrices) : 0;
  const roomSpread = roomMax > 0 && roomMin > 0 ? Math.round(((roomMax - roomMin) / roomMin) * 100) : 0;

  const stockRows = (snapshot.rooms || []).filter(r => Number.isFinite(Number(r.stock)));
  const tightRows = stockRows.filter(r => Number(r.stock) <= 2).length;
  const tightRate = stockRows.length ? Math.round((tightRows / stockRows.length) * 100) : 0;

  const nearbyPrices = (snapshot.nearby || []).map(n => Number(n.minPrice || 0)).filter(v => v > 0);
  const nearbyAvg = nearbyPrices.length ? Math.round(nearbyPrices.reduce((a, b) => a + b, 0) / nearbyPrices.length) : 0;
  const hasNearby = nearbyPrices.length > 0;
  const gapVsNearby = hasNearby && avg > 0 ? Math.round(((avg - nearbyAvg) / nearbyAvg) * 100) : 0;
  // 金额差（用户看得懂的是差多少钱，不是百分比）
  const gapPrice = hasNearby ? avg - nearbyAvg : null;

  const variance = prices.reduce((s, v) => s + Math.pow(v - avg, 2), 0) / prices.length;
  const volatility = avg > 0 ? (Math.sqrt(variance) / avg) * 100 : 0;

  // 未来价格与周末走势感知
  const futureSignals = extractSignalsFromFuturePrices(snapshot.futurePrices || [], records);
  const weekendPremium = futureSignals?.sampleCount > 0 && Number.isFinite(futureSignals?.weekendPremium)
    ? futureSignals.weekendPremium
    : null;
  const futureDelta = futureSignals?.sampleCount > 0 && Number.isFinite(futureSignals?.delta)
    ? futureSignals.delta
    : null;

  // —— 历史规律（本店个性化：周几日历/挂价可信度/尾盘习惯/市场联动）——
  // —— 生产接线修复（2026-10-18）：信号一律吃 45 天 history，7 天 records 只供 7 天统计 ——
  // 调用方（三个采集路径）同时传 records（7 天）+ snapshot.history（45 天含 nearby/rooms/futurePrices/pointAdvice）。
  // 不传 history 时回退 records（向后兼容旧调用）。
  const history = Array.isArray(snapshot.history) && snapshot.history.length
    ? snapshot.history
    : records;

  const hist = extractHistoricalPatterns(history);
  // 竞对个体画像（跟风者/独立者）
  const competitorProfiles = extractCompetitorProfiles(history);
  // 建议回看：上次建议的方向 vs 市场实际走势（有记忆的建议）
  const adviceReview = reviewPastAdvice(history);
  // 房型分层：每个房型在自己 30 天价格分布里的位置（该降谁/该提谁）
  const roomTier = extractRoomTierSignals(history, snapshot.rooms || []);
  // 节假日信号（本地日历，≤30 天才提醒）
  const holidaySignal = extractHolidaySignal(
    records[records.length - 1]?.date || new Date().toISOString().slice(0, 10)
  );
  // 今天/明天是本周的哪一天（用于周几规律提示）
  const todayDow = new Date((records[records.length - 1]?.date || new Date().toISOString().slice(0, 10)) + 'T12:00:00').getDay();
  const tomorrowDow = (todayDow + 1) % 7;
  const todayDowPattern = hist.dowProfile.find(x => x.dow === todayDow);
  const tomorrowDowPattern = hist.dowProfile.find(x => x.dow === tomorrowDow);

  let trend = '';
  // 建议回看（有记忆）：上次建议的方向 vs 实际走势，放在最前面建立信任
  if (adviceReview.summaryText) {
    trend += adviceReview.summaryText + ' ';
  }
  trend += delta >= 5
    ? `这几天价格整体往上走（比 7 天前贵了约 ${delta.toFixed(0)}%）。`
    : delta <= -5
      ? `这几天价格整体往下走（比 7 天前便宜了约 ${Math.abs(delta).toFixed(0)}%）。`
      : '这几天价格很稳，没什么波动。';
  if (weekendPremium != null && weekendPremium >= 20) {
    trend += `未来周末溢价明显（约 +${weekendPremium}%）。`;
  }
  // 节假日临近提示（≤30 天才提醒，景区店刚需：假期是最大需求事件）
  if (holidaySignal && holidaySignal.daysUntil > 0) {
    trend += `提醒：${holidaySignal.daysUntil} 天后就是${holidaySignal.name}假期${holidaySignal.daysUntil <= 10 ? '，这几天的房需求通常最旺，价格日历提前挂起来' : '，日历价提前把假期几天的价提上去'}。`;
  }
  // 本店周几规律（历史 6 周以上才说话）：今天/明天处于本周的旺日或淡日
  if (todayDowPattern && todayDowPattern.devPct >= 15) {
    trend += `今天${todayDowPattern.label}是你店里的旺日（历史均价偏高约 ${todayDowPattern.devPct}%）。`;
  } else if (todayDowPattern && todayDowPattern.devPct <= -15) {
    trend += `今天${todayDowPattern.label}历史上是你店的淡日（均价偏低约 ${Math.abs(todayDowPattern.devPct)}%）。`;
  } else if (tomorrowDowPattern && tomorrowDowPattern.devPct >= 15) {
    trend += `明天${tomorrowDowPattern.label}是你店的旺日（历史均价偏高约 ${tomorrowDowPattern.devPct}%），今晚可以先保住价。`;
  }

  // 剩房状态与卖速分开说：tightRate 只描述剩多少，soldOutAvg 单独描述卖多快
  const tightText = tightRate >= 50
    ? '一半房型只剩一两间'
    : tightRate >= 25
      ? '部分房型只剩一两间'
      : '房量都还充足';
  const soldSpeedText = soldOutAvg >= 50
    ? '卖得很快'
    : soldOutAvg >= 30
      ? '卖得不错'
      : soldOutAvg > 0
        ? '卖得比较慢'
        : '';
  // —— 纯价格信号（2026-10-18 用户拍板：库存可能假，价格真实）——
  // 自身价格历史/竞对逐日均价从 45 天 history 取（生产 records 只有 7 天且 projection 不含 nearby）
  const priceSignals = (() => {
    try {
      const dayLast = new Map();
      for (const r of history) {
        const p = Number(r?.minPrice);
        if (p > 0 && r?.date) dayLast.set(r.date, p);
      }
      const selfHistory = [...dayLast.entries()]
        .sort((a, b) => a[0].localeCompare(b[0]))
        .map(([date, minPrice]) => ({ date, minPrice }));
      // 竞对逐日均价：用每条记录的 nearby 快照按日平均
      const compByDay = new Map();
      for (const r of history) {
        if (!Array.isArray(r?.nearby)) continue;
        const prices = r.nearby.map(n => Number(n?.minPrice)).filter(v => v > 0);
        if (!prices.length) continue;
        const avg = prices.reduce((a, b) => a + b, 0) / prices.length;
        compByDay.set(r.date, avg); // 同日多次采集取最后一次
      }
      const competitorSeries = [...compByDay.entries()]
        .sort((a, b) => a[0].localeCompare(b[0]))
        .slice(-7)
        .map(([date, avgPrice]) => ({ date, avgPrice: Math.round(avgPrice) }));
      const latestRec = records[records.length - 1] || {};
      return extractPriceSignals({
        todayPrice: Number(latestRec.minPrice) || last,
        selfHistory,
        competitors: (snapshot.nearby || []).map(n => ({ name: n.name, minPrice: n.minPrice })),
        competitorSeries,
        futurePrices: (snapshot.futurePrices || []).map(f => ({ date: f.date, minPrice: f.minPrice })),
      });
    } catch {
      return null;
    }
  })();
  const ps = priceSignals || {};

  // 未来挂价叙事（2026-10-19）：你自己的日历透露的需求预期——哪天挂得高就是你预期哪天旺
  if (ps.peakDay && ps.peakDayPrice && last > 0) {
    const peakPremiumPct = Math.round(((ps.peakDayPrice - last) / last) * 100);
    if (peakPremiumPct >= 10) {
      const peakLabel = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'][new Date(ps.peakDay + 'T12:00:00').getDay()];
      trend += `你自己的日历上${peakLabel}（${ps.peakDay.slice(5)}）已经挂到 ¥${ps.peakDayPrice}，比今天贵 ${peakPremiumPct}%——你自己的系统预期那天最旺，在那之前手里的房别贱卖。`;
    } else if (ps.futureLevelPct != null && ps.futureLevelPct <= -10) {
      trend += `你把未来几天整体挂得比今天低（约 ${Math.abs(ps.futureLevelPct)}%）——你自己的系统预期后面需求回落，今天有客就别攥着。`;
    }
  }

  const inventory = stockRows.length
    ? `${tightText}${soldSpeedText ? '，' + soldSpeedText : ''}，这一周平均每天卖掉约 ${soldOutAvg}% 的房（OTA 库存仅供参考）。`
    : soldOutAvg > 0
      ? `这一周平均每天卖掉约 ${soldOutAvg}% 的房${soldSpeedText ? '，' + soldSpeedText : ''}（OTA 库存仅供参考）。`
      : '暂时看不到卖房数据，等今晚采集后补齐。';

  const actionData = (() => {
    // —— 价格信号主导决策（2026-10-18 重构）——
    // 0. 旺日强提价（周几规律升级为分支）：明天/今天是本店旺日 + 价格低位 → 直接提到旺日价位
    if ((tomorrowDowPattern?.devPct >= 15 || todayDowPattern?.devPct >= 15)
      && ps.selfPricePosition === 'low') {
      const target = tomorrowDowPattern?.devPct >= 15 ? tomorrowDowPattern : todayDowPattern;
      return {
        level: 'high',
        direction: 'up',
        adjustPercent: Math.max(5, Math.min(15, target.devPct)),
        inventoryAction: '旺日提价',
        reasonSignals: ['selfLow', 'dowPeak'],
      };
    }
    // 1. 市场价格战：竞对曲线明显下行 + 我不是最便宜 → 别跟，保价观察
    if (ps.marketTemp === 'cooling' && ps.undercutCount > 0 && ps.competitorRank > 1) {
      return {
        level: 'medium',
        direction: 'hold',
        adjustPercent: 0,
        inventoryAction: '防价格战',
        reasonSignals: ['marketCooling', 'undercut'],
      };
    }
    // 2. 历史高位 + 市场升温 → 顶价（顺凤局）
    if (ps.selfPricePosition === 'high' && ps.marketTemp === 'warming') {
      return {
        level: 'high',
        direction: 'hold_or_up',
        adjustPercent: 0,
        inventoryAction: '乘势保价',
        reasonSignals: ['selfHigh', 'marketWarming'],
      };
    }
    // 3. 历史低位 + 市场升温 → 提价窗口
    if (ps.selfPricePosition === 'low' && ps.marketTemp === 'warming') {
      return {
        level: 'medium',
        direction: 'up',
        adjustPercent: 3,
        inventoryAction: '跟上市场',
        reasonSignals: ['selfLow', 'marketWarming'],
      };
    }
    // 4. 远期周末强溢价 → 周末锁高价
    if (weekendPremium != null && weekendPremium >= 20) {
      return {
        level: 'medium',
        direction: 'hold_or_up',
        adjustPercent: 0,
        inventoryAction: '周末保价',
        reasonSignals: ['weekendPremium'],
      };
    }
    // 5. 价格历史高位 + 圈内明显最贵 → 回调风险提示
    if (ps.selfPricePosition === 'high' && ps.gapVsCompetitorAvg != null && ps.gapVsCompetitorAvg > 0 && ps.undercutCount === ps.competitorCount) {
      return {
        level: 'medium',
        direction: 'down',
        adjustPercent: 3,
        inventoryAction: '价格回调',
        reasonSignals: ['selfHigh', 'allUndercut'],
      };
    }
    // 6. 竞对维度兜底（价格信号不完整时仍可用）：比对手便宜很多 → 提价
    if (hasNearby && gapVsNearby <= -8) {
      return {
        level: 'medium',
        direction: 'up',
        adjustPercent: 3,
        inventoryAction: '稳库存',
        reasonSignals: ['gapVsNearby'],
      };
    }
    if (hasNearby && gapVsNearby >= 10) {
      return {
        level: 'medium',
        direction: 'down',
        adjustPercent: 3,
        inventoryAction: '促转化',
        reasonSignals: ['gapVsNearby'],
      };
    }
    // 7. 库存信号降级为辅助：剩得少且卖得快同时成立才提示
    const tightHigh = tightRate >= 50;
    const soldFast = soldOutAvg >= 50;
    if (tightHigh && soldFast) {
      return {
        level: 'high',
        direction: 'hold_or_up',
        adjustPercent: 0,
        inventoryAction: '控库存',
        reasonSignals: [...(tightHigh ? ['tightRate'] : []), ...(soldFast ? ['soldOutAvg'] : [])],
      };
    }
    // 8. 历史低位且市场平稳 → 提价试探机会
    if (ps.selfPricePosition === 'low') {
      return {
        level: 'normal',
        direction: 'up',
        adjustPercent: 3,
        inventoryAction: '低位试探',
        reasonSignals: ['selfLow'],
      };
    }
    return {
      level: 'normal',
      direction: 'hold',
      adjustPercent: 0,
      inventoryAction: '观察',
      reasonSignals: ['volatility', 'roomSpread'],
    };
  })();

  const gapAbs = gapPrice != null ? Math.abs(gapPrice) : 0;
  const action = (() => {
    const sigs = actionData.reasonSignals;
    // 参考价位带（2026-10-19）：老板思维是绝对价格不是百分比——up/down 建议给出具体挂价金额
    const adjPct = Number(actionData.adjustPercent) > 0 ? Number(actionData.adjustPercent) : 0;
    const priceBase = last > 0 ? last : (avg > 0 ? avg : 0);
    const upRef = priceBase > 0 && adjPct > 0 ? Math.round(priceBase * (1 + adjPct / 100)) : null;
    const downRef = priceBase > 0 && adjPct > 0 ? Math.round(priceBase * (1 - adjPct / 100)) : null;
    // —— 历史规律的个性化提示（本店专属，市场通用建议之后追加）——
    const histHints = [];
    // 尾盘习惯：历史上大多数傍晚会降价 → 提醒用户别被尾盘价误导，白天可以保价
    if (hist.eveningDropRate != null && hist.eveningDropRate >= 60) {
      histHints.push(`另外你店里历史上 ${hist.eveningDropRate}% 的傍晚会放低价，白天先把价保住，晚上再看订单情况决定要不要跟。`);
    }
    // 挂价可信度：远期挂价普遍偏低（实际更贵）→ 鼓励别被远期低价吓到提前降价
    if (hist.forecastBias && hist.forecastBias.upRate >= 70 && hist.forecastBias.avgBias >= 15) {
      histHints.push(`你的远期挂价历史上偏保守（临近实际价平均比挂价高 ¥${hist.forecastBias.avgBias}），别因为日历上的远期低价就提前降。`);
    }
    // 盈亏平衡账（只在降价建议时算）：降价 3% 每间少赚多少，得多卖几间才回本
    if (actionData.direction === 'down' && last > 0) {
      const cutPerRoom = Math.round(last * 0.03);
      if (cutPerRoom > 0) {
        histHints.push(`算笔账：降 3% 相当于每间少赚 ¥${cutPerRoom}，得多卖出几间才划得来，别为降而降。`);
      }
    }
    // 市场联动警示：高联动市场的降价会引发全圈跟随，谁都得不到好处
    if (actionData.direction === 'down' && hist.marketSyncPct != null && hist.marketSyncPct >= 65) {
      histHints.push(`注意：你和这个圈子对手的价格历史上 ${hist.marketSyncPct}% 的时间同步变动，你一降他们大概率跟着降，最后谁都多卖不出房。`);
    }
    // 房型分层指引（价格驱动）：降谁/提谁不拍脑袋——动挂在自身高位的房型，保已在自身低位的
    if ((actionData.direction === 'down' || actionData.direction === 'up') && roomTier.tiers.length) {
      const highRooms = roomTier.tiers.filter(t => t.position === 'high');
      const lowRooms = roomTier.tiers.filter(t => t.position === 'low');
      if (actionData.direction === 'down' && highRooms.length) {
        const names = highRooms.slice(0, 2).map(t => `${t.name}（¥${t.price}，挂在自己高位）`).join('、');
        const lowNames = lowRooms.slice(0, 2).map(t => `${t.name}（¥${t.price}，已在低位）`).join('、');
        histHints.push(`具体降哪个房型：优先动${names}${lowRooms.length ? `，${lowNames}就别再降了` : ''}。`);
      } else if (actionData.direction === 'up' && lowRooms.length) {
        const names = lowRooms.slice(0, 2).map(t => `${t.name}（¥${t.price}，还在自己低位）`).join('、');
        histHints.push(`提价从低位房型提：${names}先往上走一档，其他房型跟着市场即可。`);
      }
    }
    const histSuffix = histHints.length ? histHints.join('') : '';

    // 旺日强提价（周几规律升级分支）
    if (sigs.includes('dowPeak')) {
      const target = tomorrowDowPattern?.devPct >= 15 ? tomorrowDowPattern : todayDowPattern;
      const when = tomorrowDowPattern?.devPct >= 15 ? `明天${tomorrowDowPattern.label}` : `今天${todayDowPattern.label}`;
      return `${when}是你店里的旺日，你现在却卖在近一月低位——别贱卖，直接把价提到 ¥${target.avgPrice} 一线（你的历史旺日均价，约 +${target.devPct}%），卖不动明晚再回调。` + histSuffix;
    }

    if (sigs.includes('marketCooling')) {
      return `最近对手在集体降价（${ps.marketTrendPct}%），先别跟着降，保住价格看看谁先扛不住，除非订单明显减少再动。` + histSuffix;
    }
    if (sigs.includes('selfHigh') && sigs.includes('marketWarming')) {
      return `你的价格处于近一月高位，而且对手最近也在涨价——市场在升温，今天价格可以挺住甚至再提一档。` + histSuffix;
    }
    if (sigs.includes('selfLow') && sigs.includes('marketWarming')) {
      return `你的价格处于近一月低位，而对手最近在涨价——现在是提价的好时机，${upRef ? `小步上调到 ¥${upRef} 左右（+${adjPct}%）` : '小步上调 3% 左右'}跟上市场。` + histSuffix;
    }
    if (sigs.includes('weekendPremium')) {
      return `未来周末有约 ${weekendPremium}% 的溢价空间，周五周六房型提前锁定高价，别提前放低价。` + histSuffix;
    }
    if (sigs.includes('selfHigh') && sigs.includes('allUndercut')) {
      return `你的价格处于近一月高位，而且圈内 ${ps.undercutCount} 家对手全部比你便宜——再不回调客人就都去对手那了，${downRef ? `把便宜点的房型降到 ¥${downRef} 左右（-${adjPct}%）` : '把便宜点的房型降 3% 左右'}。` + histSuffix;
    }
    if (actionData.direction === 'up') {
      return `你比周围对手便宜 ¥${gapAbs}，${upRef ? `可以把价提到 ¥${upRef} 左右（+${adjPct}%）` : '可以小步提价 3% 左右'}试试水，明早看订单有没有掉。` + histSuffix;
    }
    if (actionData.direction === 'down') {
      return `你比周围对手贵 ¥${gapAbs}，怕今天空房就${downRef ? `把便宜点的房型降到 ¥${downRef} 左右（-${adjPct}%）` : '把便宜点的房型降价 3% 左右'}引客。` + histSuffix;
    }
    if (sigs.includes('tightRate') && sigs.includes('soldOutAvg')) {
      return '房型剩得不多、这几天卖得快，今天价格顶着卖，控住折扣别放价。' + histSuffix;
    }
    if (sigs.includes('selfLow')) {
      return '你的价格处于近一月低位，可以试着小幅提价看看市场反应，卖不动再调回来。' + histSuffix;
    }
    return '价格和周围对手差不多，维持现价，傍晚看一眼订单再决定要不要动。' + histSuffix;
  })();

  // summary：融入价格位置与市场温度（价格信号优先，竞对快照兜底）
  const positionText = ps.selfPricePosition === 'high'
    ? '价格处于近一月偏高位'
    : ps.selfPricePosition === 'low'
      ? '价格处于近一月偏低位置'
      : ps.selfPricePosition === 'mid'
        ? '价格处于近一月中间水平'
        : '';
  const tempText = ps.marketTemp === 'warming'
    ? '对手最近在涨价'
    : ps.marketTemp === 'cooling'
      ? '对手最近在降价'
      : ps.marketTemp === 'stable'
        ? '对手价格平稳'
        : '';
  const rankText = ps.competitorRank && ps.competitorCount
    ? `圈内 ${ps.competitorCount + 1} 家里排第 ${ps.competitorRank} 贵`
    : '';
  const summaryParts = [
    `今日 ¥${last || avg}`,
    positionText,
    ...(rankText ? [rankText] : []),
    ...(hasNearby && gapPrice != null && gapPrice !== 0
      ? [gapPrice > 0 ? `比对手均价贵 ¥${gapAbs}` : `比对手均价便宜 ¥${gapAbs}`]
      : []),
    ...(tempText ? [tempText] : []),
  ];
  const summary = `近 7 天均价 ¥${avg}。${summaryParts.filter(Boolean).join('，')}。`;

  // 预测层（2026-10-30）：决策参谋不只说「今天怎样」，还要说「接下来会怎样」。
  // 只做有数据支撑的价格预测与竞对反应预测；需求/收益预测缺订单数据，恒为 null。
  const forecastSelfHistory = (() => {
    const dayLast = new Map();
    for (const r of history) {
      const p = Number(r?.minPrice);
      if (p > 0 && r?.date) dayLast.set(r.date, p);
    }
    return [...dayLast.entries()]
      .sort((a, b) => a[0].localeCompare(b[0]))
      .map(([date, minPrice]) => ({ date, minPrice }));
  })();
  // 预测区间用「日级」波动率：上面 volatility 是日内多次采集的波动，
  // 用来定「某一天的价格预测区间」会把日内早晚降价也当成日间不确定，区间失真变宽。
  const dailyVolatility = (() => {
    const vals = forecastSelfHistory.map((x) => x.minPrice).filter((v) => v > 0);
    if (vals.length < 5) return null;
    const mean = vals.reduce((a, b) => a + b, 0) / vals.length;
    if (!(mean > 0)) return null;
    const variance = vals.reduce((s, v) => s + (v - mean) ** 2, 0) / vals.length;
    return (Math.sqrt(variance) / mean) * 100;
  })();
  const forecast = buildAdviceForecast({
    todayPrice: last || avg,
    today: records[records.length - 1]?.date || null,
    horizonDays: 7,
    futurePrices: snapshot.futurePrices || [],
    selfHistory: forecastSelfHistory,
    dowProfile: hist.dowProfile,
    marketTrendPct: ps.marketTrendPct,
    volatility: dailyVolatility ?? volatility,
    direction: actionData.direction,
    competitorProfiles: competitorProfiles.profiles,
  });

  const advice = {
    summary,
    trend,
    inventory,
    action,
    actionData,
    forecast,
    generatedAt: new Date(),
    sampleCount: records.length,
    basis: {
      volatility: Number(volatility.toFixed(1)),
      roomSpread,
      tightRate,
      soldOutAvg,
      nearbyAvg,
      gapVsNearby,
      ...(gapPrice != null ? { gapPrice } : {}),
      ...(weekendPremium != null ? { weekendPremium } : {}),
      ...(futureDelta != null ? { futureDelta } : {}),
      // 纯价格信号（2026-10-18：库存降级，价格主导）
      ...(ps.selfPercentile != null ? { selfPercentile: ps.selfPercentile } : {}),
      ...(ps.selfPricePosition ? { selfPricePosition: ps.selfPricePosition } : {}),
      ...(ps.competitorRank != null ? { competitorRank: ps.competitorRank } : {}),
      ...(ps.undercutCount != null ? { undercutCount: ps.undercutCount } : {}),
      ...(ps.marketTrendPct != null ? { marketTrendPct: ps.marketTrendPct } : {}),
      ...(ps.marketTemp && ps.marketTemp !== 'unknown' ? { marketTemp: ps.marketTemp } : {}),
    },
    ...(priceSignals ? { priceSignals: ps } : {}),
    // 历史规律与建议回看（2026-10-18：供 LLM 全量信号消费 + 事后复盘）
    ...(hist && (hist.dowProfile.length || hist.forecastBias || hist.eveningDropRate != null || hist.marketSyncPct != null)
      ? { historicalPatterns: hist } : {}),
    ...(adviceReview.samples.length ? { adviceReview } : {}),
    // 竞对个体画像（2026-10-18：跟风者/独立者，提价决策参考）
    ...(competitorProfiles.profiles.length ? { competitorProfiles } : {}),
    // 房型分层 + 节假日信号（2026-10-18）
    ...(roomTier.tiers.length ? { roomTier } : {}),
    ...(holidaySignal ? { holidaySignal } : {}),
    ...(futureSignals?.sampleCount > 0 ? { futureSignals } : {}),
  };

  return {
    ...advice,
    sections: buildPointAdviceSections(advice, snapshot),
  };
}

// 供 AI 建议信号用的 45 天全量历史（2026-10-18 生产接线修复）：
// 周几日历/尾盘习惯/竞对画像/回看闭环/房型分层都需要长历史，
// 7 天 records 只供「近 7 天均价」语义。三个采集路径共用此查询。
async function loadAdviceHistory(user, hotelId) {
  const since45d = dayjs().subtract(44, 'day').format('YYYY-MM-DD');
  return ScrapeRecord.find(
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
}

async function collectFuture7d(scraper, hotel, today) {
  const future = [];
  const hotelCtx = normalizeProviderContext(hotel);
  for (let i = 1; i <= 7; i++) {
    const checkIn = dayjs(today).add(i, 'day').format('YYYY-MM-DD');
    const checkOut = dayjs(checkIn).add(1, 'day').format('YYYY-MM-DD');

    try {
      const r = await scraper.fetchWithRetry(
        {
          id: hotel.hotelId,
          hotelId: hotel.hotelId,
          userId: String(hotel.userId || ''), // T4：per-user 登录态采集
          providerId: hotelCtx.providerId,
          providerHotelId: hotelCtx.providerHotelId,
          name: hotel.name,
          city: hotel.city || '',
          cityCode: hotel.cityCode || '',
          brandCode: hotel.brandCode || '',
          address: hotel.address || '',
          lat: hotel.lat ?? null,
          lng: hotel.lng ?? null,
          detailUrl: hotel.detailUrl || buildHotelDetailUrl(hotel.hotelId, { providerId: hotelCtx.providerId, providerHotelId: hotelCtx.providerHotelId }),
          rateUrl: hotel.rateUrl || '',
        },
        checkIn,
        checkOut,
        1
      );
      if (!r?.ok || !r?.data?.rooms) continue;

      const rooms = (r.data.rooms || []).map(x => {
        const rates = x.rates || [];
        const prices = rates.map(rt => Number(rt.price || 0)).filter(v => v > 0);
        const quotaCandidates = [
          Number(x.maxRoom),
          Number(x.stock),
          ...rates.map(rt => Number(rt.quota ?? rt.stock ?? 0)),
        ].filter(v => Number.isFinite(v));
        const stock = quotaCandidates.length ? Math.max(...quotaCandidates) : 0;
        return {
          name: x.roomType || x.roomName || x.name || '未命名房型',
          minPrice: prices.length ? Math.min(...prices) : 0,
          stock,
          status: calcStatus(stock),
        };
      }).filter(x => x.minPrice > 0 || Number.isFinite(x.stock));

      const priceRows = rooms.filter(x => Number(x.minPrice) > 0).map(x => x.minPrice);
      const stockRows = rooms.map(x => Number(x.stock)).filter(v => Number.isFinite(v) && v >= 0);
      const soldOut = rooms.filter(x => x.status === '售罄').length;

      future.push({
        date: checkIn,
        minPrice: priceRows.length ? Math.min(...priceRows) : 0,
        avgPrice: priceRows.length ? Math.round(priceRows.reduce((a, b) => a + b, 0) / priceRows.length) : 0,
        maxPrice: priceRows.length ? Math.max(...priceRows) : 0,
        totalAvailableRooms: stockRows.length ? stockRows.reduce((a, b) => a + b, 0) : null,
        soldOutRate: rooms.length ? Math.round((soldOut / rooms.length) * 100) : null,
        rooms,
      });
    } catch {}
  }
  return future;
}

// 竞争圈价格采集：主采成功后派生为统一队列中的 competitor job。
// 锦江系 API 不返回附近酒店价，竞争圈价由该 job 逐家采集；华住系 snapshot.nearby 有价时由派生逻辑跳过。
// 同一轮调度内同一酒店+竞争圈配置的结果缓存，避免共享主采为多个订阅用户重复请求。
const _competitorPriceCache = new Map();
const COMPETITOR_CACHE_TTL_MS = 10 * 60 * 1000; // 10 分钟，与一轮调度周期对齐

async function collectCompetitorPrices(user, hotel, savedRecord, snapshot, options = {}) {
  try {
    const hotelCtx = normalizeProviderContext(hotel);
    const checkIn = savedRecord?.date || dayjs().format('YYYY-MM-DD');
    const checkOut = dayjs(checkIn).add(1, 'day').format('YYYY-MM-DD');

    const monitorConfig = await MonitorList.findOne({ userId: user._id, hotelId: hotel.hotelId }).lean();
    const entitlements = await getUserEntitlements(user);
    const competitorLimit = Number(entitlements?.competitorLimit) || 3;
    let selectedCompetitors = Array.isArray(monitorConfig?.competitorHotels) ? monitorConfig.competitorHotels.slice(0, competitorLimit) : [];
    const requestedIds = Array.isArray(options.competitorHotelIds)
      ? options.competitorHotelIds.map(String).filter(Boolean)
      : [];
    if (requestedIds.length) {
      selectedCompetitors = requestedIds.map((id) => (
        selectedCompetitors.find((row) => String(row.hotelId || row.providerHotelId) === id)
        || { hotelId: id, providerHotelId: id, providerId: hotelCtx.providerId, name: '' }
      ));
    }

    // snapshot.nearby 已带价（华住系）直接复用，无需补采
    const snapshotNearbyHasPrice = Array.isArray(snapshot?.nearby)
      && snapshot.nearby.some(n => Number(n.minPrice ?? n.lowestPrice ?? n.price ?? 0) > 0);
    if (snapshotNearbyHasPrice && !selectedCompetitors.length) return;

    let nearby = Array.isArray(snapshot?.nearby) ? snapshot.nearby : [];

    if (selectedCompetitors.length) {
      nearby = selectedCompetitors.map((n) => ({
        hotelId: n.hotelId || '',
        providerId: n.providerId || hotelCtx.providerId,
        providerHotelId: n.providerHotelId || '',
        cityCode: n.cityCode || '',
        name: n.name || '',
        minPrice: null,
        distance: normalizeProviderDistanceMeters(n.providerId || hotelCtx.providerId, n.distance),
      }));
    } else if (!nearby.length) {
      const lat = hotel?.lat ?? snapshot?.lat ?? null;
      const lng = hotel?.lng ?? snapshot?.lng ?? null;
      const inferredCity = (hotel.city && String(hotel.city).trim())
        || (String(snapshot?.address || '').match(/([^省市]{1,8}市)/)?.[1] || '')
        || (String(snapshot?.address || '').match(/^(北京|上海|天津|重庆)/)?.[1] || '');
      if (lat != null && lng != null) {
        try {
          const nearbyRows = await searchNearbyCrossBrand({
            // 跨品牌：本店品牌参考店检索 + 其他品牌 geo 检索
            lat,
            lng,
            radiusKm: 3,
            city: inferredCity,
            cityCode: hotel.cityCode || '',
            providerId: hotelCtx.providerId,
            providerHotelId: hotelCtx.providerHotelId,
            hotelId: hotelCtx.hotelId,
          });
          nearby = (nearbyRows || []).map(n => ({
            hotelId: n.hotelId || '',
            providerId: n.providerId || hotelCtx.providerId,
            providerHotelId: n.providerHotelId || '',
            cityCode: n.cityCode || '',
            name: n.name || '',
            minPrice: n.price || n.minPrice || null,
            distance: normalizeProviderDistanceMeters(n.providerId || hotelCtx.providerId, n.distance),
          }));
        } catch {}
      }
    }

    nearby = (nearby || [])
      .filter(n => (n.hotelId || '') !== hotel.hotelId)
      .sort((a, b) => Number(a.distance ?? 999999) - Number(b.distance ?? 999999))
      .slice(0, competitorLimit);

    if (!nearby.length) return;

    // 本轮缓存命中：同酒店同竞争圈配置已采过，直接复用结果写回，不重复 fetchWithRetry
    const cacheKey = `${hotel.hotelId}|${nearby.map(n => n.hotelId).filter(Boolean).sort().join(',')}`;
    const cached = _competitorPriceCache.get(cacheKey);
    if (cached) {
      const cachedPricedCount = cached.filter(n => Number(n.minPrice) > 0).length;
      if (!cachedPricedCount) {
        _competitorPriceCache.delete(cacheKey);
      } else {
        await MonitorList.findOneAndUpdate(
          { userId: user._id, hotelId: hotel.hotelId },
          { nearbyHotelIds: cached.map(n => n.hotelId).filter(Boolean) }
        );
        const since7d = dayjs().subtract(6, 'day').format('YYYY-MM-DD');
        const latest7d = await ScrapeRecord.find(
          { userId: user._id, hotelId: hotel.hotelId, date: { $gte: since7d } },
          { minPrice: 1, soldOutRate: 1, date: 1, scrapedAt: 1 },
          { sort: { date: 1, scrapedAt: 1 } }
        ).lean();
        const adviceHistory = await loadAdviceHistory(user, hotel.hotelId);
        const pointAdvice = buildAiAdvice(latest7d, {
          rooms: savedRecord?.rooms || [],
          nearby: cached,
          futurePrices: savedRecord?.futurePrices || [],
          history: adviceHistory,
        });
        await ScrapeRecord.findByIdAndUpdate(savedRecord._id, { nearby: cached, pointAdvice });
        console.log(`[scrape] ♻️ ${hotel.name} 竞争圈补采命中缓存 nearby:${cached.length}`);

        // v2 M3：缓存命中分支同样触发对比预警（竞对数据本轮已落库或已存在）
        // v2 M4：失效 compare 聚合缓存（竞对数据更新，溢价/走势/库存需重算）
        try {
          await cacheDel(`compare:${String(user._id)}:${String(hotel.hotelId)}`);
        } catch {}
        try {
          await checkCompareAlerts(user._id, hotel.hotelId, savedRecord);
        } catch (err) {
          console.error('[scrape] 对比预警评估失败:', err?.message || err);
        }
        return cached;
      }
    }

    const scraper = await getScraper();
    const competitorResults = [];
    for (const n of nearby) {
      const competitorId = String(n.hotelId || '');
      if (!competitorId) continue;
      const knownPrice = Number(n.minPrice);
      const hasKnownPrice = Number.isFinite(knownPrice) && knownPrice > 0;
      const outcome = {
        hotelId: competitorId,
        hotelName: n.name || '',
        status: hasKnownPrice ? 'success' : 'pending',
        observedAt: hasKnownPrice ? new Date() : null,
        minPrice: hasKnownPrice ? knownPrice : null,
        errorCode: '',
      };
      if (!hasKnownPrice) {
        try {
          // 统一采集快照门（2026-11-07）：竞对店在窗口内已被任何主店/用户采过 → 直接复用。
          // 竞采是重复浪费最大的一层（实测单竞对店 294 次/天、整体 55x 重复）。
          let reusedRooms = null;
          try {
            const gate = await import('./scrapeFreshnessGate.mjs');
            const windowMin = await gate.getFreshnessWindowMin();
            const fresh = await gate.findFreshSnapshot(n.hotelId, { windowMin });
            if (fresh && Array.isArray(fresh.rooms) && fresh.rooms.length) {
              reusedRooms = fresh.rooms;
            }
          } catch { /* 门故障退化正常抓取 */ }

          if (reusedRooms) {
            const rates = reusedRooms.flatMap((r) => (r.rates || []).map((rt) => Number(rt.price || 0))).filter((v) => v > 0);
            const roomPrices = reusedRooms.map((r) => Number(r.minPrice || 0)).filter((v) => v > 0);
            const best = rates.length ? Math.min(...rates) : (roomPrices.length ? Math.min(...roomPrices) : null);
            n.minPrice = best;
            n.rooms = reusedRooms;
            outcome.status = best != null ? 'success' : 'no_price';
            outcome.observedAt = new Date();
            outcome.minPrice = best;
            outcome.reused = true;
          } else {
          const nr = await scraper.fetchWithRetry(
          {
            id: n.hotelId,
            hotelId: n.hotelId,
            userId: String(user._id), // T4：竞对采集也走 per-user 登录态（会话归属 = 任务归属人）
            providerId: n.providerId || hotelCtx.providerId,
            providerHotelId: n.providerHotelId || '',
            name: n.name || '',
            city: hotel.city || '',
            cityCode: n.cityCode || hotel.cityCode || '',
            detailUrl: buildHotelDetailUrl(n.hotelId, { providerId: n.providerId || hotelCtx.providerId, providerHotelId: n.providerHotelId || '' }),
          },
          checkIn,
          checkOut,
          1
        );
          if (nr?.ok && nr?.data?.rooms) {
            const rates = (nr.data.rooms || []).flatMap((r) => (r.rates || []).map(rt => Number(rt.price || 0))).filter(v => v > 0);
            n.minPrice = rates.length ? Math.min(...rates) : null;
            // v2.0：房型明细不再丢弃——与主采同口径归一化，缓存携带完整结果供跨用户复用
            n.rooms = (nr.data.rooms || []);
            outcome.status = rates.length ? 'success' : 'no_price';
            outcome.observedAt = new Date();
            outcome.minPrice = rates.length ? n.minPrice : null;
          } else {
            outcome.status = 'no_price';
            outcome.observedAt = new Date();
          }
          }
        } catch (err) {
          outcome.status = 'failed';
          outcome.errorCode = String(err?.code || err?.message || 'competitor_scrape_failed').slice(0, 120);
        }
      }
      competitorResults.push(outcome);
    }

    if (options.job) await assertScrapeJobLease(ScrapeJob, options.job);
    // v2.0：竞对落库（同日 upsert）——有 rooms 才落库，跨日自然形成走势序列
    for (const n of nearby) {
      const compHotelId = String(n.hotelId || '');
      if (!compHotelId || !Array.isArray(n.rooms) || !n.rooms.length) continue;
      try {
        const stats = buildRoomsStats(n.rooms);
        if (!stats.rooms.length) continue;
        const today = savedRecord?.date || dayjs().format('YYYY-MM-DD');
        await ScrapeRecord.findOneAndUpdate(
          { userId: user._id, hotelId: compHotelId, date: today },
          {
            $set: {
              providerId: n.providerId || hotelCtx.providerId,
              providerHotelId: n.providerHotelId || '',
              hotelName: n.name || '',
              checkIn,
              checkOut,
              minPrice: stats.minPrice,
              avgPrice: stats.avgPrice,
              maxPrice: stats.maxPrice,
              soldOutRate: stats.soldOutRate,
              rooms: stats.rooms,
              scrapedAt: new Date(),
              // 与主采口径统一（2026-11-08）：竞对快照同样记服务时间，
              // 保证 scrapedAt/servedAt 语义在全表一致
              servedAt: new Date(),
            },
            // W1（2026-11-07 空建议修复）：竞对快照新插入时标记来源，
            // 读层遇此标记/空 summary 回退上一时点有内容的建议
            $setOnInsert: { futurePrices: [], snapshotSource: 'competitor-snapshot' },
          },
          { upsert: true }
        );
        console.log(`[scrape] 🏪 ${n.name} 竞对落库 rooms:${stats.rooms.length}`);
      } catch (err) {
        const outcome = competitorResults.find((row) => row.hotelId === compHotelId);
        if (outcome) {
          outcome.status = 'failed';
          outcome.errorCode = `persist:${String(err?.code || err?.message || 'write_failed').slice(0, 110)}`;
        }
        // 失败隔离：单家竞对落库失败不阻断其他家与 nearby 写回
        console.error(`[scrape] 竞对落库失败 ${compHotelId}:`, err?.message || err);
      }
    }

    if (options.job) {
      await updateLeasedScrapeJob(ScrapeJob, options.job, { competitorResults });
    } else if (options.jobId) {
      await ScrapeJob.findByIdAndUpdate(options.jobId, { competitorResults });
    }

    // 写入本轮缓存，供同一酒店的其他订阅用户复用
    _competitorPriceCache.set(cacheKey, nearby);
    setTimeout(() => _competitorPriceCache.delete(cacheKey), COMPETITOR_CACHE_TTL_MS);

    // v2 M3：竞对房型数据已落库，数据最新鲜——触发对比类预警（失败不阻断）
    try {
      await checkCompareAlerts(user._id, hotel.hotelId, savedRecord);
    } catch (err) {
      console.error('[scrape] 对比预警评估失败:', err?.message || err);
    }

    // v2 M3：竞对房型数据已落库，数据最新鲜——触发对比类预警（失败不阻断）
    // v2 M4：失效 compare 聚合缓存
    try {
      await cacheDel(`compare:${String(user._id)}:${String(hotel.hotelId)}`);
    } catch {}
    try {
      await checkCompareAlerts(user._id, hotel.hotelId, savedRecord);
    } catch (err) {
      console.error('[scrape] 对比预警评估失败:', err?.message || err);
    }

    await MonitorList.findOneAndUpdate(
      { userId: user._id, hotelId: hotel.hotelId },
      { nearbyHotelIds: nearby.map(n => n.hotelId).filter(Boolean) }
    );

    const since7d = dayjs().subtract(6, 'day').format('YYYY-MM-DD');
    const latest7d = await ScrapeRecord.find(
      { userId: user._id, hotelId: hotel.hotelId, date: { $gte: since7d } },
      { minPrice: 1, soldOutRate: 1, date: 1, scrapedAt: 1 },
      { sort: { date: 1, scrapedAt: 1 } }
    ).lean();
    const adviceHistory = await loadAdviceHistory(user, hotel.hotelId);

    const pointAdvice = buildAiAdvice(latest7d, {
      rooms: savedRecord?.rooms || [],
      nearby,
      futurePrices: savedRecord?.futurePrices || [],
      history: adviceHistory,
    });

    // 竞对覆盖情况：让规则文案与 AI 都能区分成功/无报价/失败，
    // 缺失的竞对不得当作持平处理（未配置与采失败是两件事）。
    const competitorCoverage = {
      configured: competitorResults.length,
      success: competitorResults.filter((row) => row.status === 'success').length,
      noPrice: competitorResults.filter((row) => row.status === 'no_price').length,
      failed: competitorResults.filter((row) => row.status === 'failed').length,
      missing: competitorResults
        .filter((row) => row.status !== 'success')
        .map((row) => ({ hotelId: row.hotelId, hotelName: row.hotelName, status: row.status })),
      items: competitorResults,
    };
    const pointAdviceWithCoverage = {
      ...pointAdvice,
      basis: { ...(pointAdvice.basis || {}), competitorCoverage },
    };

    // 2026-11-02 修复覆盖竞争：主采路径的 LLM 增强（AI 版）可能在竞对补采之前完成写回，
    // 这里若无条件覆盖，会用规则版把已写回的 AI 版抹掉
    // （实测 11-02 05:30:47 luna success(18s) 被 05:31 竞对补采覆盖，且竞对自身 LLM 恰逢 quota_exhausted）。
    // 策略：已有 AI 版（llmMeta.used）→ 保留四段文案与 llmMeta，
    //       仅更新 nearby 并把竞对覆盖信息合入 basis（signalFlip/复盘仍可消费）；
    //       无 AI 版 → 维持原状写规则版，随后照常异步触发 LLM。
    const existingAdvice = await ScrapeRecord.findById(
      savedRecord._id,
      { 'pointAdvice.llmMeta.used': 1, 'pointAdvice.summary': 1 },
    ).lean();
    const hasAiAdvice = existingAdvice?.pointAdvice?.llmMeta?.used === true;

    if (hasAiAdvice) {
      await ScrapeRecord.updateOne(
        { _id: savedRecord._id },
        {
          $set: {
            nearby,
            'pointAdvice.basis.competitorCoverage': competitorCoverage,
          },
        },
      );
    } else {
      await ScrapeRecord.findByIdAndUpdate(savedRecord._id, { nearby, pointAdvice: pointAdviceWithCoverage });
    }

    // 竞对补采完成 → 生成最终 AI 建议（含本轮逐家竞对快照）。
    // 主采时已生成过一版（当时竞对未到齐），此处用完整数据覆盖，
    // 失败/超时自动保留上面的规则版，不影响采集主流程。
    import('./aiAdviceLlm.mjs')
      .then(m => m.applyLlmAdviceIfEnabled({
        scope: 'point',
        hotel: {
          hotelId: hotel.hotelId,
          hotelName: hotel.name,
          roomCount: hotel.roomCount ?? null,
          renovationTime: hotel.renovationTime || '',
        },
        baseAdvice: pointAdviceWithCoverage,
        extra: {
          competitorCoverage,
          competitorPrices: nearby.map((n) => ({
            name: n.name || n.hotelId,
            minPrice: Number(n.minPrice) > 0 ? Number(n.minPrice) : null,
            rooms: Array.isArray(n.rooms) ? n.rooms.slice(0, 12) : [],
          })),
          rooms: savedRecord?.rooms || [],
          dataSlot: savedRecord?.scrapedAt || null,
        },
        user,
      }))
      .then((enhanced) => {
        if (enhanced?.llmMeta?.used) {
          ScrapeRecord.updateOne(
            { _id: savedRecord._id },
            { $set: { pointAdvice: enhanced } },
          ).catch(() => {});
        }
      })
      .catch(() => {});

    const pricedCount = nearby.filter(n => Number(n.minPrice) > 0).length;
    if (!pricedCount) throw new Error('competitor_prices_empty');
    console.log(`[scrape] 🔄 ${hotel.name} 竞争圈补采完成 nearby:${nearby.length} 有价:${pricedCount} 成功:${competitorCoverage.success}/${competitorCoverage.configured}`);
    return nearby;
  } catch (err) {
    console.error(`[scrape] ⚠️ ${hotel?.name || hotel?.hotelId || 'hotel'} 竞争圈补采失败:`, err?.message || err);
    throw err;
  }
}

async function fetchHotelSnapshot(hotel, { manual, checkIn, checkOut, jobs = [] }) {
  const scraper = await getScraper();
  const hotelCtx = normalizeProviderContext(hotel);
  const maxAttempts = manual ? 1 : Math.max(1, SCHEDULER_RETRY_MAX + 1);
  let fetchRetryUsed = 0;
  let result = null;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      result = await withTimeout(
        scraper.fetchWithRetry(
          {
            id: hotel.hotelId,
            hotelId: hotel.hotelId,
            userId: String(hotel.userId || ''), // T4：per-user 登录态采集（哪个用户绑定，就用谁的登录态）
            providerId: hotelCtx.providerId,
            providerHotelId: hotelCtx.providerHotelId,
            name: hotel.name,
            city: hotel.city,
            cityCode: hotel.cityCode || '',
            brandCode: hotel.brandCode || '',
            address: hotel.address || '',
            lat: hotel.lat ?? null,
            lng: hotel.lng ?? null,
            detailUrl: hotel.detailUrl || buildHotelDetailUrl(hotel.hotelId, { providerId: hotelCtx.providerId, providerHotelId: hotelCtx.providerHotelId }),
            rateUrl: hotel.rateUrl || '',
            roomCount: hotel.roomCount || null,
            renovationTime: hotel.renovationTime || '',
            allowPcFallback: manual === true && hotelCtx.providerId === 'jinjiang',
          },
          checkIn,
          checkOut,
          manual ? 1 : 0
        ),
        SCRAPE_TASK_TIMEOUT_MS,
        'scrape_fetch'
      );

      if (!result?.ok) {
        const scrapeErr = new Error(result?.error || 'SCRAPE_FAILED');
        scrapeErr.code = normalizeErrorCode(scrapeErr);
        if (result?.meta) {
          scrapeErr.channelUsed = result.meta.channelUsed || '';
          scrapeErr.channelChain = Array.isArray(result.meta.channelChain) ? result.meta.channelChain : [];
          scrapeErr.cooldownHit = result.meta.cooldownHit === true;
        }
        // T4：会话类错误码透传（CTRY 携程 fail-fast 预检：CTRIP_LOGIN_WALL/CTRIP_NO_SESSION）
        if (result?.meta?.authCode) {
          scrapeErr.code = result.meta.authCode;
          scrapeErr.authCode = result.meta.authCode;
        }
        throw scrapeErr;
      }

      fetchRetryUsed = attempt - 1;
      break;
    } catch (fetchErr) {
      const code = normalizeErrorCode(fetchErr);
      const canRetry = !manual && attempt < maxAttempts && isRetryableError(fetchErr);

      if (!canRetry) throw fetchErr;

      await Promise.all(jobs.map((job) => updateLeasedScrapeJob(ScrapeJob, job, {
        retryCount: attempt,
        errorCode: code,
        errorMessage: `[retry-${attempt}] ${fetchErr?.message || String(fetchErr)}`,
      }).catch(() => {})));

      await sleep(Math.min(5000, 1200 * attempt));
    }
  }

  return { data: result.data, fetchRetryUsed };
}

// v2.0：房型归一化 + 统计公共口径，主采与竞对落库共用，避免两处漂移
// 同时兼容采集器原始房型（带 rates[]）与已归一化房型（minPrice/stock 平铺）
export async function persistLocalCtripScrape({ user, hotel, payload }) {
  const { rooms, minPrice, avgPrice, maxPrice, soldOutRate } = buildRoomsStats(payload.rooms || []);
  if (!rooms.length) throw new Error('empty_room_list');
  const checkIn = String(payload.checkIn || '').trim();
  const checkOut = String(payload.checkOut || '').trim();
  const date = checkIn || new Date().toISOString().slice(0, 10);
  const raw = { source: 'desktop_local', rooms: payload.rooms, hotelName: payload.hotelName, checkIn, checkOut };
  const saved = await ScrapeRecord.create({
    userId: user._id,
    hotelId: hotel.hotelId,
    providerId: 'ctrip',
    providerHotelId: hotel.providerHotelId,
    hotelName: hotel.name,
    date,
    checkIn,
    checkOut,
    minPrice,
    avgPrice,
    maxPrice,
    soldOutRate,
    rooms,
    raw,
    scrapedAt: payload.scrapedAt ? new Date(payload.scrapedAt) : new Date(),
    servedAt: new Date(),
    snapshotSource: 'desktop-local',
    localClient: payload.localClient,
  });
  checkAlerts(user._id, hotel.hotelId, saved).catch((error) => {
    console.error('[desktop-local] 告警检测失败:', error?.message || error);
  });
  return saved;
}

export function buildRoomsStats(rawRooms) {
  const rooms = (rawRooms || []).map((r) => {
    const hasRates = Array.isArray(r.rates) && r.rates.length > 0;
    const name = r.roomType || r.roomName || r.name || '';
    const area = r.area || '';
    const minPrice = hasRates
      ? (() => { const ps = (r.rates || []).map((rt) => rt.price).filter((p) => p > 0); return ps.length ? Math.min(...ps) : 0; })()
      : Math.max(0, Number(r.minPrice) || 0);
    const stockCandidate = hasRates
      ? (r.maxRoom ?? r.stock ?? r.rates.find((rate) => rate.quota != null || rate.stock != null)?.quota ?? r.rates.find((rate) => rate.stock != null)?.stock)
      : r.stock;
    const stockNumber = stockCandidate == null || stockCandidate === '' ? null : Number(stockCandidate);
    const stock = Number.isFinite(stockNumber) && stockNumber >= 0 ? stockNumber : null;
    return { name, area, minPrice, stock, status: calcStatus(stock) };
  });

  const prices = rooms.map((r) => r.minPrice).filter((p) => p > 0);
  const minPrice = prices.length ? Math.min(...prices) : 0;
  const avgPrice = prices.length ? Math.round(prices.reduce((a, b) => a + b, 0) / prices.length) : 0;
  const maxPrice = prices.length ? Math.max(...prices) : 0;
  const knownStockRooms = rooms.filter((room) => room.stock != null);
  const soldOut = knownStockRooms.filter((room) => room.status === '售罄').length;
  const soldOutRate = knownStockRooms.length
    ? Math.round((soldOut / knownStockRooms.length) * 100)
    : null;
  return { rooms, minPrice, avgPrice, maxPrice, soldOutRate };
}

async function persistSuccessfulScrape({ user, hotel, job, data, fetchRetryUsed, today, checkIn, checkOut, manual: _manual, markJobSuccess = true, spawnChildren = true }) {
  await assertScrapeJobLease(ScrapeJob, job);
  const hotelCtx = normalizeProviderContext(hotel);
  const { rooms, minPrice, avgPrice, maxPrice, soldOutRate } = buildRoomsStats(data.rooms || []);

  const roomCount = Number(data?.roomCount || data?.hotelInfo?.roomCount || data?.base?.roomCount || 0) || null;
  const renovationTime = String(data?.renovationTime || data?.hotelInfo?.renovationTime || data?.base?.renovationTime || '').trim();

  await MonitorList.findOneAndUpdate(
    { userId: user._id, hotelId: hotel.hotelId },
    {
      providerId: hotelCtx.providerId,
      providerHotelId: hotelCtx.providerHotelId,
      ...(roomCount ? { roomCount } : {}),
      ...(renovationTime ? { renovationTime } : {}),
      ...(data?.brandCode ? { brandCode: String(data.brandCode).trim() } : {}),
      ...(data?.address ? { address: String(data.address).trim() } : {}),
      ...(data?.hotelName ? { name: String(data.hotelName).trim() } : {}),
      ...(data?.lat != null ? { lat: Number(data.lat) } : {}),
      ...(data?.lng != null ? { lng: Number(data.lng) } : {}),
      detailUrl: hotel.detailUrl || buildHotelDetailUrl(hotel.hotelId, { providerId: hotelCtx.providerId, providerHotelId: hotelCtx.providerHotelId }),
      metaUpdatedAt: new Date(),
    }
  );

  // 快照 nearby 截断上限：按用户套餐的竞争圈上限
  const nearbyEntitlements = await getUserEntitlements(user);
  const nearbyLimit = Number(nearbyEntitlements?.competitorLimit) || 3;

  // 采集带回坐标且配置圈为空 → 自动补默认竞争圈（与 addMonitorHotel 默认圈同口径）。
  // 场景：携程店添加时无坐标自动圈空，首采回写坐标的当下顺势补圈；
  // 用户已手动设置过（配置圈非空）则永不覆盖。失败不阻断采集落库。
  if (data?.lat != null && data?.lng != null) {
    const current = await MonitorList.findOne({ userId: user._id, hotelId: hotel.hotelId }).lean().catch(() => null);
    if (current && !(current.competitorHotels || []).length) {
      try {
        const { searchNearbyCrossBrand } = await import('../services/geoHotelSearch.mjs');
        const { normalizeNearbyCandidateRows, normalizeCompetitorRows } = await import('../services/nearbyContext.mjs');
        const geoRows = await searchNearbyCrossBrand({
          lat: Number(data.lat),
          lng: Number(data.lng),
          radiusKm: 10,
          city: String(current.city || hotel.city || ''),
          cityCode: String(current.cityCode || ''),
          providerId: hotelCtx.providerId,
          providerHotelId: hotelCtx.providerHotelId,
          hotelId: hotel.hotelId,
        });
        const candidates = normalizeNearbyCandidateRows(geoRows, hotel.hotelId);
        const backfilled = normalizeCompetitorRows(candidates, nearbyLimit);
        if (backfilled.length) {
          await MonitorList.updateOne(
            { userId: user._id, hotelId: hotel.hotelId },
            {
              competitorHotels: backfilled,
              nearbyHotelIds: backfilled.map((x) => x.hotelId).filter(Boolean),
              ...(candidates.length ? { nearbyCandidates: candidates } : {}),
            }
          );
          console.log(`[competitor-auto-backfill] ${hotel.name}(${hotel.hotelId}) 首采带回坐标自动补圈 ${backfilled.length} 家`);
        }
      } catch (e) {
        console.error('[competitor-auto-backfill] failed:', e?.message || e);
      }
    }
  }
  const nearby = Array.isArray(data?.nearby)
    ? (data.nearby || [])
        .filter(n => (n.hotelId || n.id || '') !== hotel.hotelId)
        .slice(0, nearbyLimit)
        .map((n) => ({
          hotelId: n.hotelId || n.id || '',
          providerId: n.providerId || hotelCtx.providerId,
          providerHotelId: n.providerHotelId || '',
          cityCode: n.cityCode || '',
          name: n.name || n.hotelName || '',
          minPrice: n.minPrice ?? n.lowestPrice ?? n.price ?? null,
          distance: normalizeProviderDistanceMeters(n.providerId || hotelCtx.providerId, n.distance ?? n.dis ?? null),
        }))
    : [];

  const saved = await ScrapeRecord.create({
    userId: user._id,
    hotelId: hotel.hotelId,
    providerId: hotelCtx.providerId,
    providerHotelId: hotelCtx.providerHotelId,
    hotelName: hotel.name,
    hotelMeta: {
      roomCount: roomCount ?? hotel.roomCount ?? null,
      renovationTime: renovationTime || hotel.renovationTime || '',
    },
    date: today,
    checkIn,
    checkOut,
    minPrice,
    avgPrice,
    maxPrice,
    soldOutRate,
    rooms,
    futurePrices: [],
    nearby,
    raw: data,
    // 时间语义拆分（2026-11-07）：
    //  scrapedAt = 供应商真实抓取时间。复用快照时保留源快照时间，页面展示「实际采集时间」；
    //  servedAt  = 这次数据交付给该用户的时间。调度器用它推进用户间隔，
    //             避免同一份快照让用户被反复入队（复用不算一次新抓取，但算一次服务）。
    scrapedAt: data?.reusedScrapedAt ? new Date(data.reusedScrapedAt) : new Date(),
    servedAt: data?.reusedServedAt ? new Date(data.reusedServedAt) : new Date(),
    snapshotSource: data?.source === 'freshness-gate' ? 'freshness-reuse' : null,
  });

  // AI 建议主路径生成（2026-10-17 修复：不再只依赖竞争圈补采路径）。
  // 没配竞争圈的店（如喜鹊倾城）也能拿到基于自身 7 天价格 + 房态的建议。
  try {
    const since7d = dayjs().subtract(6, 'day').format('YYYY-MM-DD');
    const latest7d = await ScrapeRecord.find(
      { userId: user._id, hotelId: hotel.hotelId, date: { $gte: since7d } },
      { minPrice: 1, soldOutRate: 1, date: 1, scrapedAt: 1 },
      { sort: { date: 1, scrapedAt: 1 } }
    ).lean();
    const adviceHistory = await loadAdviceHistory(user, hotel.hotelId);
    const pointAdviceBase = buildAiAdvice(latest7d, {
      rooms: saved.rooms || rooms,
      nearby,
      futurePrices: data?.futurePrices || saved.futurePrices || [],
      history: adviceHistory,
    });
    await ScrapeRecord.findByIdAndUpdate(saved._id, { pointAdvice: pointAdviceBase });

    // LLM 增强：已配置引擎时用真 AI 重写四段文案；失败/超时/配额尽自动回退模板（模板版已落库）。
    // fire-and-forget：不阻塞采集主流程；回填只写自己这条（scrapedAt 匹配，防与下一轮采集交叉）。
    import('./aiAdviceLlm.mjs')
      .then(m => m.applyLlmAdviceIfEnabled({
        scope: 'point',
        hotel: {
          hotelId: hotel.hotelId,
          hotelName: hotel.name,
          roomCount: roomCount ?? hotel.roomCount ?? null,
          renovationTime: renovationTime || hotel.renovationTime || '',
        },
        baseAdvice: pointAdviceBase,
        user,
      }))
      .then((enhanced) => {
        if (enhanced?.llmMeta?.used) {
          ScrapeRecord.updateOne(
            { _id: saved._id, scrapedAt: saved.scrapedAt },
            { $set: { pointAdvice: enhanced } },
          ).catch(() => {});
        }
      })
      .catch(() => {});
  } catch (e) {
    console.error('[scrape] pointAdvice 生成失败:', e?.message);
  }

  if (markJobSuccess) {
    const finishedAt = new Date();
    await updateLeasedScrapeJob(ScrapeJob, job, {
      status: 'success',
      finishedAt,
      leaseToken: '',
      leaseExpiresAt: null,
      activeDedupeKey: null,
      durationMs: safeDurationMs(finishedAt, job.queuedAt),
      scrapeDurationMs: safeDurationMs(finishedAt, job.startedAt),
      scrapeRecordId: saved._id,
      retryCount: fetchRetryUsed,
      errorMessage: '',
      errorCode: '',
      errorLayer: '',
      channelUsed: String(data?._channelUsed || data?.source || '').toUpperCase() || 'UNKNOWN',
      channelChain: Array.isArray(data?._channelChain) ? data._channelChain : (data?.source ? [String(data.source).toUpperCase()] : []),
      cooldownHit: data?._cooldownHit === true,
    });

    // P1-d 失败退避：主采成功 → 清零退避（fire-and-forget）
    resetScrapeBackoff({ userId: job.userId, hotelId: job.hotelId })
      .catch((e) => console.error('[scrape] 退避清零失败:', e?.message || e));

    // P1-e 真实校验：携程主采成功 → 会话验证 ok（fire-and-forget）
    if (normalizeProviderContext(job).providerId === 'ctrip') {
      recordCtripVerification(job.userId, 'ok')
        .catch((e) => console.error('[scrape] 校验落库失败:', e?.message || e));
    }
  }

  console.log(`[scrape] ✅ ${hotel.name} 主采完成 最低价:${minPrice}`);

  if (spawnChildren) {
    const hasCompetitorJob = await spawnCompetitorJob(job, user, hotel, saved, data);
    await spawnFuture7dJob(job, user, hotel, [saved]);
    // 无竞对配置时主采即终态，此处直接触发采集播报；
    // 有竞对配置时由 executeCompetitorJob 补采完成后统一播报（含竞对比较）
    if (!hasCompetitorJob) {
      import('./scrapeReportService.mjs')
        .then(m => m.fireScrapeReport(user._id, hotel.hotelId, undefined, saved._id))
        .catch(e => console.error('[scrapeReport]', e.message));
    }
  }

  // AI 日报：每次主采后调用一次，服务内部自行门控
  // （北京时间 14:00 后 + 当天该店未推过），无需调用方判断。
  import('./aiDailyReportService.mjs')
    .then(m => m.generateDailyReport(user._id, hotel.hotelId))
    .catch(e => console.error('[dailyReport]', e.message));

  checkAlerts(user._id, hotel.hotelId, {
    _id: saved._id,
    hotelName: hotel.name,
    minPrice,
    avgPrice,
    maxPrice,
    soldOutRate,
    rooms,
    nearby,
    date: today,
    scrapedAt: saved.scrapedAt,
  }).catch(e => console.error('[alert]', e.message));

  // 信号翻转主动推送（2026-10-19）：市场温度/自身价格位置发生翻转时主动喊一声。
  // 内部自行门控（通知模式/首次采集/冷却期），失败不抛错。
  // pointAdvice 是异步写入的，这里等一小会儿再读，否则拿到的是上一次的快照。
  (async () => {
    try {
      const fresh = await ScrapeRecord.findById(saved._id, { 'pointAdvice.basis': 1 }).lean();
      const basis = fresh?.pointAdvice?.basis;
      if (!basis) return;
      const { maybePushSignalFlip } = await import('./signalFlipService.mjs');
      await maybePushSignalFlip(
        { userId: user._id, hotelId: hotel.hotelId, hotelName: hotel.name, current: basis },
        { excludeRecordId: saved._id },
      );
    } catch (e) {
      console.error('[signalFlip]', e?.message);
    }
  })();

  return { saved, minPrice };
}

/**
 * 触发指定用户+酒店列表的采集
 * 改为入队统一队列，由消费者按 provider 并发执行。
 * manual 触发时返回 jobIds，调用方可通过 waitForJobCompletion 等待。
 * @param {Object} user
 * @param {Array} hotels
 * @param {Object} options
 * @param {boolean} options.manual 手动触发（true 时 priority=1 插队）
 * @returns {Promise<Array<string>>} jobIds（manual 时供调用方等待）
 */
export async function triggerScrape(user, hotels, options = {}) {
  const { manual = false } = options;
  // 定时任务遵守停采窗口；用户明确点击“立即采集”时不得被定时窗口拦截。
  const isWindowOpen = options.isWindowOpen || checkScrapeWindowAsync;
  if (!manual && !(await isWindowOpen())) {
    console.log('[scrape] 当前在暂停窗口（按 SystemConfig 配置），跳过');
    return [];
  }
  if (SCRAPE_QUEUE_DISABLED) {
    if (manual) throw Object.assign(new Error('采集队列当前已禁用，任务未入队'), { status: 503 });
    return [];
  }
  const enqueue = options.enqueueScrapeJob || (await import('./scrapeQueue.mjs')).enqueueScrapeJob;
  const today = getScrapeBusinessDate();
  const checkOut = dayjs(today).add(1, 'day').format('YYYY-MM-DD');

  const jobIds = [];
  for (const hotel of hotels) {
    const hotelCtx = normalizeProviderContext(hotel);
    const job = await enqueue({
      userId: user._id,
      hotelId: hotel.hotelId,
      hotelName: hotel.name || hotel.hotelName || '',
      source: options.source || (manual ? 'manual' : 'scheduler'),
      jobType: 'main',
      providerId: hotelCtx.providerId,
      priority: manual ? 1 : 0,
      checkIn: today,
      checkOut,
    });
    jobIds.push(String(job._id));
  }
  return jobIds;
}

/**
 * 对同一家酒店创建一个共享主采 job，消费者只向供应商请求一次，结果分发给所有订阅用户。
 */
export async function triggerSharedScrape(subscribers, sharedHotel, options = {}) {
  const { manual = false } = options;
  if (!Array.isArray(subscribers) || !subscribers.length) return { jobIds: [], subscriberKeys: [] };

  const { enqueueScrapeJob } = await import('./scrapeQueue.mjs');
  const today = getScrapeBusinessDate();
  const checkOut = dayjs(today).add(1, 'day').format('YYYY-MM-DD');
  const seedHotel = sharedHotel || subscribers[0].hotel;
  const hotelCtx = normalizeProviderContext(seedHotel);
  const primary = subscribers[0];
  const sharedUserIds = subscribers.map(s => s.user?._id).filter(Boolean);

  const job = await enqueueScrapeJob({
    userId: primary.user._id,
    hotelId: seedHotel.hotelId,
    hotelName: seedHotel.name || seedHotel.hotelName || '',
    source: options.source || (manual ? 'manual' : 'scheduler'),
    jobType: 'main',
    providerId: hotelCtx.providerId,
    sharedUserIds,
    priority: manual ? 1 : 0,
    checkIn: today,
    checkOut,
  });

  return {
    jobIds: [String(job._id)],
    subscriberKeys: subscribers.map(s => `${s.user._id}_${s.hotel.hotelId}`),
  };
}

// 平台占位值：OTA 不提供真实余量时常回 9999 / 99999 / 99990 这类哨兵值。
// 当成「充足」会直接误导决策（2026-10-31 实测：全店房型 stock=9999 → AI 判「库存充足」→ 一律 hold）。
const STOCK_PLACEHOLDER_MIN = 999;

export function calcStatus(stock) {
  if (stock == null || !Number.isFinite(Number(stock))) return '未知';
  // 占位值 = 平台未提供真实余量，必须诚实标为未知，不得冒充库存信号
  if (Number(stock) >= STOCK_PLACEHOLDER_MIN) return '未知';
  if (Number(stock) === 0) return '售罄';
  if (Number(stock) <= 2) return '紧张';
  if (Number(stock) <= 5) return '偏少';
  return '充足';
}

// ============ 队列消费者执行器（由 scrapeQueue.mjs 的 _executeJob 调用） ============

export { normalizeErrorCode, normalizeErrorLayer };

/**
 * 执行主采 job：拉取酒店价格快照 + 持久化 + 派生竞争圈/未来7天 job
 * job 已由消费者标记为 running，此处执行业务逻辑，成功/失败由消费者置终态
 */
export async function executeMainJob(job) {
  const subscriberIds = Array.isArray(job.sharedUserIds) && job.sharedUserIds.length
    ? job.sharedUserIds
    : [job.userId];

  const monitorRows = await MonitorList.find({
    userId: { $in: subscriberIds },
    hotelId: job.hotelId,
    isActive: true,
  }).lean();
  if (!monitorRows.length) throw new Error(`monitor_not_found: ${job.hotelId}`);

  const seedHotel = monitorRows[0];
  const today = job.checkIn || dayjs().format('YYYY-MM-DD');
  const checkOut = job.checkOut || dayjs(today).add(1, 'day').format('YYYY-MM-DD');
  const manual = job.source === 'manual' || job.source === 'monitor_add';

  // 统一采集快照门（2026-11-07 用户拍板）：库里已有相近时间点的该店数据 → 直接复用，不再抓。
  // 键是 hotelId（不看用户）；manual/monitor_add 手动触发必须真采，永久绕过此门。
  let data = null;
  let fetchRetryUsed = 0;
  if (!manual) {
    try {
      const gate = await import('./scrapeFreshnessGate.mjs');
      const windowMin = await gate.getFreshnessWindowMin();
      const fresh = await gate.findFreshSnapshot(job.hotelId, { windowMin });
      if (fresh) {
        data = gate.recordToScrapeData(fresh);
        console.log(`[scrape] ♻️ ${seedHotel.name || job.hotelId} 命中快照门（${windowMin}min 内已有数据），复用不抓取`);
      }
    } catch { /* 门故障退化为正常抓取，不阻断 */ }
  }
  if (!data) {
    ({ data, fetchRetryUsed } = await fetchHotelSnapshot(
      { ...seedHotel, hotelId: seedHotel.hotelId },
      { manual, checkIn: today, checkOut, jobs: [job] },
    ));
  }

  const persisted = [];
  for (const hotel of monitorRows) {
    // 2026-11-02 修复：此前只塞 _id，getUserEntitlements 会回退 free 档（配额 5/月），
    // 导致企业档用户被误判、AI 增强被配额拒绝。必须从 DB 加载完整用户。
    const user = await User.findById(hotel.userId).lean() || { _id: hotel.userId };
    const result = await persistSuccessfulScrape({
      user,
      hotel: { ...hotel, hotelId: hotel.hotelId },
      job,
      data,
      fetchRetryUsed,
      today,
      checkIn: today,
      checkOut,
      manual,
      markJobSuccess: false,
      spawnChildren: false,
    });
    persisted.push({ user, hotel, saved: result.saved });
  }

  // 共享主采只生成一条主 job；记录第一条 ScrapeRecord 作为摘要
  const finishedAt = new Date();
  await updateLeasedScrapeJob(ScrapeJob, job, {
    status: 'success',
    finishedAt,
    leaseToken: '',
    leaseExpiresAt: null,
    activeDedupeKey: null,
    durationMs: safeDurationMs(finishedAt, job.queuedAt),
    scrapeRecordId: persisted[0]?.saved?._id || null,
    retryCount: fetchRetryUsed,
    errorMessage: '',
    errorCode: '',
    errorLayer: '',
    channelUsed: String(data?._channelUsed || data?.source || '').toUpperCase() || 'UNKNOWN',
    channelChain: Array.isArray(data?._channelChain) ? data._channelChain : (data?.source ? [String(data.source).toUpperCase()] : []),
    cooldownHit: data?._cooldownHit === true,
  });

  // 每个订阅用户可能有自己的竞争圈配置，分别派生子 job；供应商主采请求仍只执行一次
  for (const row of persisted) {
    await spawnCompetitorJob(job, row.user, row.hotel, row.saved, data);
  }

  // future7d 只派生一次，绑定所有订阅用户的 ScrapeRecord
  const allRecords = persisted.map(r => r.saved).filter(Boolean);
  if (allRecords.length) {
    await spawnFuture7dJob(job, persisted[0].user, persisted[0].hotel, allRecords);
  }
}

/**
 * 执行竞争圈 job：按 parentJobId 找到主采 ScrapeRecord，采集 3 家竞争酒店价格写回 nearby
 */
export async function executeCompetitorJob(job) {
  // 2026-11-02 修复（同上）：残缺 user → 判 free 档 → 竞对补采的 AI 增强必然 quota_exhausted，
  // 主店建议因此永远拿不到「竞品博弈」维度的分析。
  const user = await User.findById(job.userId).lean() || { _id: job.userId };
  const hotel = await MonitorList.findOne({ userId: job.userId, hotelId: job.hotelId }).lean();
  if (!hotel) throw new Error(`monitor_not_found: ${job.hotelId}`);

  // 找主采 ScrapeRecord（parentJobId 关联的主采 job 的 scrapeRecordId）
  const parentJob = await ScrapeJob.findById(job.parentJobId).lean();
  let savedRecord = job.targetScrapeRecordId
    ? await ScrapeRecord.findById(job.targetScrapeRecordId).lean()
    : null;
  if (!savedRecord && parentJob?.scrapeRecordId) {
    savedRecord = await ScrapeRecord.findById(parentJob.scrapeRecordId).lean();
  }
  // 兼容旧 job：找当天最新一条
  if (!savedRecord) {
    savedRecord = await ScrapeRecord.findOne({ userId: job.userId, hotelId: job.hotelId, date: job.checkIn })
      .sort({ scrapedAt: -1 }).lean();
  }
  if (!savedRecord) throw new Error('parent_scrape_record_not_found');

  await collectCompetitorPrices(
    user,
    { ...hotel, hotelId: hotel.hotelId },
    savedRecord,
    {},
    { competitorHotelIds: job.competitorHotelIds || [], jobId: job._id, job },
  );

  // 竞对补采完成 → 统一触发采集播报（此时 nearby 已回填实时价，播报含竞对比较）
  import('./scrapeReportService.mjs')
    .then(m => m.fireScrapeReport(job.userId, job.hotelId, undefined, savedRecord._id))
    .catch(e => console.error('[scrapeReport]', e.message));
}

/**
 * 执行未来7天 job：采集一次，结果写回所有目标 ScrapeRecord
 */
export async function executeFuture7dJob(job) {
  const hotel = await MonitorList.findOne({ userId: job.userId, hotelId: job.hotelId }).lean();
  if (!hotel) throw new Error(`monitor_not_found: ${job.hotelId}`);

  const today = job.checkIn || dayjs().format('YYYY-MM-DD');
  const scraper = await getScraper();
  const futurePrices = await collectFuture7d(scraper, { ...hotel, hotelId: hotel.hotelId }, today);
  await assertScrapeJobLease(ScrapeJob, job);

  // 归一化目标集合：targetScrapeRecordIds → targetScrapeRecordId → parentJob.scrapeRecordId
  const parentJob = job.parentJobId ? await ScrapeJob.findById(job.parentJobId).lean() : null;
  const rawIds = Array.isArray(job.targetScrapeRecordIds) && job.targetScrapeRecordIds.length
    ? job.targetScrapeRecordIds
    : (job.targetScrapeRecordId ? [job.targetScrapeRecordId] : []);
  const targetIds = (rawIds.length ? rawIds : (parentJob?.scrapeRecordId ? [parentJob.scrapeRecordId] : []))
    .map(id => String(id))
    .filter((id, i, arr) => arr.indexOf(id) === i);

  if (!targetIds.length) throw new Error('no_target_scrape_record');

  // 逐条写回，单独捕获异常
  let successCount = 0, failureCount = 0;
  const errors = [];
  for (const rid of targetIds) {
    try {
      const updated = await ScrapeRecord.findByIdAndUpdate(rid, { futurePrices });
      if (!updated) throw new Error('scrape_record_not_found');
      successCount++;
    } catch (e) {
      failureCount++;
      if (errors.length < 10) errors.push({ recordId: rid, message: e.message });
    }
  }

  // 保存统计字段
  await updateLeasedScrapeJob(ScrapeJob, job, {
    writeSuccessCount: successCount,
    writeFailureCount: failureCount,
    writeErrors: errors,
  });

  console.log(`[queue] 📅 ${hotel.name} 未来7天采完 future:${futurePrices.length} targets:${targetIds.length} success:${successCount} failed:${failureCount}`);

  // 全部写回失败：抛异常让 job 失败并重试
  if (successCount === 0) {
    throw new Error(`future7d_all_writeback_failed: ${failureCount} targets`);
  }
}

/**
 * 主采成功后派生竞争圈 job（按每用户配置分别派生）
 */
export async function spawnCompetitorJob(job, user, hotel, savedRecord) {
  const { enqueueCompetitorJob } = await import('./scrapeQueue.mjs');
  const monitorConfig = await MonitorList.findOne({ userId: user._id, hotelId: hotel.hotelId }).lean();
  const competitorHotels = Array.isArray(monitorConfig?.competitorHotels) ? monitorConfig.competitorHotels : [];
  const competitorHotelIds = competitorHotels.map(c => c.hotelId).filter(Boolean);

  // 携程门店同源竞争圈：竞对也是携程店，但它们本身已被主采（各自是主店），
  // 云端也已下线携程队列消费，这里不再派生携程竞对采集任务，避免空转/堆积。
  // 竞对价直接取各店最新 ScrapeRecord（见 hotels.mjs GET competitors 与 monitor detail 回填）。
  if (normalizeProviderContext(hotel).providerId === 'ctrip') {
    return false;
  }

  // v2.0：取消 snapshot.nearby 自带价的短路——华住系 nearby 快照只用于回填 nearby 实时价，
  // 竞对房型明细仍必须独立采集并落库（下钻页/走势依赖它）。
  if (competitorHotelIds.length) {
    await enqueueCompetitorJob(job, user, hotel, savedRecord, competitorHotelIds);
    return true;
  }
  return false;
}

/**
 * 主采成功后派生 future7d job（只创建一个，绑定所有订阅用户记录）
 */
export async function spawnFuture7dJob(job, user, hotel, savedRecords) {
  const { enqueueFuture7dJob } = await import('./scrapeQueue.mjs');

  // 2026-11-06：future7d 收敛为「每店每天 1 次」（用户拍板，时刻 14:30）。
  // 原守卫（检查本次新记录是否已带 futurePrices）恒真——每轮主采都新建无 futurePrices 的记录，
  // 导致每店 26~47 job/天全是无效重复（华住远期价=当日基准价，99% 实证）。
  // 新守卫：同店当天已有 queued/running/success 的 future7d → 跳过；failed 允许重派（兜底）。
  const startOfToday = new Date();
  startOfToday.setHours(0, 0, 0, 0);
  const alreadyToday = await ScrapeJob.exists({
    hotelId: job.hotelId,
    jobType: 'future7d',
    status: { $in: ['queued', 'running', 'success'] },
    createdAt: { $gte: startOfToday },
  });
  if (alreadyToday) {
    console.log(`[scrape] future7d 当日已采集，跳过派生: ${hotel?.name || job.hotelId}`);
    return;
  }

  // 保留原守卫：记录已带 futurePrices 时无需重采（定时槽兜底语义依赖）
  const needCollect = await Promise.all(
    savedRecords.map(r =>
      ScrapeRecord.exists({
        _id: r._id,
        futurePrices: { $exists: true, $ne: [] },
      })
    )
  );
  const allHaveFuture = needCollect.every(Boolean);
  if (allHaveFuture) return;

  return enqueueFuture7dJob(job, user, hotel, savedRecords);
}
