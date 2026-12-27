// src/utils/scheduleHelper.mjs - 调度辅助工具
import SystemConfig from '../models/SystemConfig.mjs';
import { getPlanDefinition } from '../services/entitlements.mjs';
import { isInScrapePause } from './scrapeWindows.mjs';

// 默认值（SystemConfig 读不到时兜底）
const DEFAULTS = {
  scrape_window_start: 2,   // 夜间暂停开始（小时）
  scrape_window_end:   6,   // 夜间暂停结束（小时）
  scrape_window2_start: 8,  // 上午暂停开始（小时；2026-11-08 新增，房态退房后才更新）
  scrape_window2_end:   12, // 上午暂停结束（小时；start === end 禁用）
  interval_free:       120, // 免费版间隔（分钟）
  interval_pro:        30,
  interval_enterprise: 30,
  interval_api:        30,
};

// 从 SystemConfig 读取单个数字配置，读不到返回默认值
async function getCfg(key) {
  try {
    const doc = await SystemConfig.findOne({ key }).lean();
    if (doc && doc.value !== undefined && doc.value !== '') return Number(doc.value);
  } catch {}
  return DEFAULTS[key];
}

// 暂停窗口检查。
// - 传入 entitlements（套餐权益）时：窗口取自该用户套餐定义（单一源，支持按档差异化）。
// - 未传入时：回退全局 SystemConfig（兼容旧调用点/脚本）。
export const SCRAPE_BUSINESS_TIME_ZONE = 'Asia/Shanghai';

export function getScrapeBusinessHour(now = new Date()) {
  const hour = new Intl.DateTimeFormat('en-US', {
    timeZone: SCRAPE_BUSINESS_TIME_ZONE,
    hour: 'numeric',
    hourCycle: 'h23',
  }).format(now);
  return Number(hour);
}

// 酒店业务日期与日配额边界同样固定为北京时间，避免 UTC 容器在凌晨使用前一天。
export function getScrapeBusinessDate(now = new Date()) {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: SCRAPE_BUSINESS_TIME_ZONE, year: 'numeric', month: '2-digit', day: '2-digit',
  }).format(now);
}

export function getScrapeBusinessDayBounds(now = new Date()) {
  const start = new Date(`${getScrapeBusinessDate(now)}T00:00:00+08:00`);
  return { start, end: new Date(start.getTime() + 86400000 - 1) };
}

export async function checkScrapeWindowAsync(entitlements = null, nowHour = undefined) {
  // nowHour 可显式注入，便于测试；生产固定按酒店业务时区计算，不依赖容器 TZ。
  const hour = Number.isInteger(nowHour) ? nowHour : getScrapeBusinessHour();
  if (entitlements) {
    const windows = [
      { start: Number(entitlements.scrapeWindowStart), end: Number(entitlements.scrapeWindowEnd) },
      { start: Number(entitlements.scrapeWindow2Start), end: Number(entitlements.scrapeWindow2End) },
    ];
    return !isInScrapePause(hour, windows);
  }
  // 双停采窗口（2026-11-08）：夜间 02-06 + 上午 08-12（酒店下午退房、房态退房后才更新，
  // 上午采集性价比低——实测 19% 采集量仅换 4% 价格 + 8% 房态信息）。
  // start === end 或配置缺失时该窗口禁用；手动采集不走此门。
  const cfgs = await Promise.all([
    getCfg('scrape_window_start'), getCfg('scrape_window_end'),
    getCfg('scrape_window2_start'), getCfg('scrape_window2_end'),
  ]);
  const windows = [
    { start: cfgs[0], end: cfgs[1] },
    { start: cfgs[2], end: cfgs[3] },
  ];
  return !isInScrapePause(hour, windows);
}

// 同步版本（兜底用默认值，scheduler 首次加载时用）
export function checkScrapeWindow(nowHour = undefined) {
  const hour = Number.isInteger(nowHour) ? nowHour : getScrapeBusinessHour();
  return !isInScrapePause(hour, [
    { start: DEFAULTS.scrape_window_start, end: DEFAULTS.scrape_window_end },
    { start: DEFAULTS.scrape_window2_start, end: DEFAULTS.scrape_window2_end },
  ]);
}

// 根据套餐权益获取采集间隔（分钟）。
// 传入 entitlements（getUserEntitlements 产物）时直接用其 monitorIntervalMin（推荐：已做过期结算）；
// 只传 plan 字符串时退化用 getPlanDefinition（注意：调用方应先 resolveActivePlan）。
export async function getScrapeIntervalMinAsync(planOrEntitlements) {
  const minLimit = await getMonitorIntervalMinLimit();
  if (planOrEntitlements && typeof planOrEntitlements === 'object') {
    const n = Number(planOrEntitlements.monitorIntervalMin);
    if (Number.isFinite(n) && n >= minLimit) return Math.floor(n);
    return Math.max(minLimit, Number(DEFAULTS.interval_free));
  }
  const plan = planOrEntitlements;
  try {
    const entitlements = await getPlanDefinition(plan || 'free');
    const n = Number(entitlements?.monitorIntervalMin);
    if (Number.isFinite(n) && n >= minLimit) return Math.floor(n);
  } catch {}

  const key = `interval_${plan}`;
  const fallback = await getCfg(key in DEFAULTS ? key : 'interval_free');
  return Math.max(minLimit, Number(fallback || DEFAULTS.interval_free));
}

async function getMonitorIntervalMinLimit() {
  try {
    const minCfg = await SystemConfig.findOne({ key: 'monitor_interval_min_limit' }).lean();
    const x = Number(minCfg?.value);
    if (Number.isFinite(x) && x >= 1) return Math.floor(x);
  } catch {}
  return 15;
}

// 同步版本（兜底）
export function getScrapeIntervalMin(plan) {
  const intervals = {
    free:       DEFAULTS.interval_free,
    pro:        DEFAULTS.interval_pro,
    enterprise: DEFAULTS.interval_enterprise,
    api:        DEFAULTS.interval_api,
  };
  return intervals[plan] ?? DEFAULTS.interval_free;
}
