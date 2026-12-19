// src/services/scheduler.mjs - 定时采集调度器
import cron from 'node-cron';
import User from '../models/User.mjs';
import MonitorList from '../models/MonitorList.mjs';
import ScrapeRecord from '../models/ScrapeRecord.mjs';
import { triggerScrape, triggerSharedScrape } from './scrapeService.mjs';
import { checkScrapeWindowAsync, getScrapeIntervalMinAsync } from '../utils/scheduleHelper.mjs';
import dayjs from 'dayjs';
import SystemConfig from '../models/SystemConfig.mjs';
import ScrapeJob from '../models/ScrapeJob.mjs';
import { enqueueFuture7dJob, isTestHotel, CLOUD_CTRIP_ENABLED } from './scrapeQueue.mjs';
import { isBackedOff } from './scrapeBackoff.mjs';
import CtripSession from '../models/CtripSession.mjs';
import { isCtripSessionActive } from './ctripSessionService.mjs';

// 记录上次采集时间 Map<userId_hotelId, timestamp>
const lastScrapeMap = new Map();
let schedulerRunning = false;
const DEFAULT_SCHEDULER_CONFIG = {
  batchLimit: Math.max(1, Number(process.env.SCHEDULER_BATCH_LIMIT || 3)),
  jitterMinMs: Math.max(0, Number(process.env.SCHEDULER_JITTER_MIN_MS || 5000)),
  jitterMaxMs: Math.max(0, Number(process.env.SCHEDULER_JITTER_MAX_MS || 25000)),
  minRevisitMs: Math.max(5 * 60 * 1000, Number(process.env.SCHEDULER_MIN_REVISIT_MS || 30 * 60 * 1000)),
};

// ---- T4：携程调度频率约束（设计文档 §3：4-6 次/天 + 日额度） ----
// 每店复访间隔：4h + 0~60min 随机抖动。每次调度检查重掷随机数，等效把到期点摊到 [4h,5h]，
// 单店自然落在 4-6 次/天；且与队列层「全局 ≥2min 领取间隔」双重限速。
export const CTRIP_REVISIT_MS = Math.max(
  60 * 60 * 1000,
  Number(process.env.CTRIP_REVISIT_MS || 4 * 60 * 60 * 1000),
);
export const CTRIP_REVISIT_JITTER_MS = Math.max(
  0,
  Number(process.env.CTRIP_REVISIT_JITTER_MS || 60 * 60 * 1000),
);
// 每日入队额度：全局上限（默认 500，超出即停转人工，绝不轰炸对端）
export const CTRIP_DAILY_QUOTA = Math.max(1, Number(process.env.CTRIP_DAILY_QUOTA || 500));

// 纯函数（可测）：携程酒店本轮复访间隔是否已到（4h+每次重掷 0~60min 抖动）
export function ctripRevisitDueGapMs(rand = Math.random) {
  const r = Math.max(0, Math.min(1, Number(rand()) || 0));
  return CTRIP_REVISIT_MS + Math.floor(r * CTRIP_REVISIT_JITTER_MS);
}

// 携程酒店判定（hotelId 前缀 ctrip:；与 scrapeQueue/providerCatalog 同口径）
export function isCtripHotelId(hotelId) {
  return String(hotelId || '').startsWith('ctrip:');
}

// P1-e 纯函数：调度入队会话门——携程酒店仅在该用户会话 active 时入队（其他 provider 恒放行）
export function ctripScheduleGateOk(hotelId, ctripSessionActive) {
  if (!isCtripHotelId(hotelId)) return true;
  return ctripSessionActive === true;
}

// 携程失效超期提醒（2026-11-05 方案 A：堵死「调度门静默黑洞」）
// 背景：P1-e 调度门挡住入队后，失效通知的触发源（采集探出登录墙）也一并消失，
//   expired 状态成永久黑洞——用户只在首次失效时收到过一次通知。
// 修复：距上次失效通知超过 CTRIP_REMIND_INTERVAL_MS → 重新提醒（handleCtripLoginExpired
//   内部 30min 防轰炸窗口仍有效，不会重复打扰；rebinding/active 不提醒）。
export const CTRIP_REMIND_INTERVAL_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * 判定该用户的携程失效会话是否应重新提醒。
 * @param {object|null} sessionRow CtripSession lean 记录
 * @param {number} now 当前时间戳 ms
 * @returns {boolean}
 */
export function shouldRemindCtripExpired(sessionRow, now = Date.now()) {
  const row = sessionRow;
  if (!row) return false;
  const status = String(row.status || '').trim();
  if (status !== 'expired') return false; // rebinding 进行中/active 正常：不提醒
  // 上次通知时间缺失时回退 updatedAt（会话创建/更新时间）
  const lastTs = row.lastNotifyAt
    ? new Date(row.lastNotifyAt).getTime()
    : (row.updatedAt ? new Date(row.updatedAt).getTime() : 0);
  if (!Number.isFinite(lastTs) || lastTs <= 0) return true; // 永远没通知过 → 提醒
  return now - lastTs >= CTRIP_REMIND_INTERVAL_MS;
}

let cachedSchedulerConfig = null;
let cachedSchedulerConfigAt = 0;
const SCHEDULER_CONFIG_CACHE_MS = 30_000;
const schedulerMetrics = {
  lastRunAt: null,
  mergedHotels: 0,
  mergedSubscribers: 0,
  savedRequests: 0,
  sharedRuns: 0,
  singleRuns: 0,
};

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function randBetween(min, max) {
  if (max <= min) return min;
  return min + Math.floor(Math.random() * (max - min + 1));
}

async function getSchedulerConfig() {
  const now = Date.now();
  if (cachedSchedulerConfig && now - cachedSchedulerConfigAt < SCHEDULER_CONFIG_CACHE_MS) {
    return cachedSchedulerConfig;
  }

  try {
    const rows = await SystemConfig.find({
      key: {
        $in: [
          'scraper.scheduler.batchLimit',
          'scraper.scheduler.jitterMinMs',
          'scraper.scheduler.jitterMaxMs',
          'scraper.scheduler.minRevisitMs',
        ],
      },
    }).lean();
    const map = Object.fromEntries(rows.map((x) => [String(x.key), x.value]));
    cachedSchedulerConfig = {
      batchLimit: Math.max(1, Number(map['scraper.scheduler.batchLimit'] || DEFAULT_SCHEDULER_CONFIG.batchLimit)),
      jitterMinMs: Math.max(0, Number(map['scraper.scheduler.jitterMinMs'] || DEFAULT_SCHEDULER_CONFIG.jitterMinMs)),
      jitterMaxMs: Math.max(0, Number(map['scraper.scheduler.jitterMaxMs'] || DEFAULT_SCHEDULER_CONFIG.jitterMaxMs)),
      minRevisitMs: Math.max(5 * 60 * 1000, Number(map['scraper.scheduler.minRevisitMs'] || DEFAULT_SCHEDULER_CONFIG.minRevisitMs)),
    };
    cachedSchedulerConfig.jitterMaxMs = Math.max(cachedSchedulerConfig.jitterMinMs, cachedSchedulerConfig.jitterMaxMs);
  } catch {
    cachedSchedulerConfig = { ...DEFAULT_SCHEDULER_CONFIG };
  }

  cachedSchedulerConfigAt = now;
  return cachedSchedulerConfig;
}

// v2 修复：测试形态判定统一由 scrapeQueue 提供（单向依赖：scheduler → scrapeQueue），
// 补 huazhu:HZTEST- 模式——api-smoke 泄漏的假华住 ID 曾绕过旧护栏被持续调度。

export function getSchedulerMetrics() {
  return { ...schedulerMetrics };
}

export function startScheduler() {
  // 每10分钟检查一次，由套餐配置决定是否真正触发
  cron.schedule('*/10 * * * *', async () => {
    if (schedulerRunning) {
      console.warn('[scheduler] 上一轮尚未结束，跳过本轮');
      return;
    }

    schedulerRunning = true;
    try {
      if (!await checkScrapeWindowAsync()) {
        console.log('[scheduler] 暂停窗口（按后台配置），跳过');
        return;
      }
      await runScheduledScrapeOnce();
    } catch (err) {
      console.error('[scheduler] 调度执行失败:', err.message);
    } finally {
      schedulerRunning = false;
    }
  });

  console.log('✅ 采集调度器已启动（每10分钟检查一次）');
  // 启动未来7天采集调度器
  startFuture7dScheduler();

  // P0-3：告警生命周期归档任务（每天凌晨 03:30 自动归档超 7 天的 pending 告警）
  cron.schedule('30 3 * * *', async () => {
    try {
      const { archiveExpiredAlerts } = await import('./alertService.mjs');
      const count = await archiveExpiredAlerts({ days: 7 });
      if (count > 0) {
        console.log(`[scheduler] 🗄️ 自动归档超7天过期告警: ${count} 条`);
      }
    } catch (err) {
      console.error('[scheduler] 告警归档任务失败:', err.message);
    }
  });

  // 每日 07:31 日报前专项采集轮：为「08:00 门店日报」保障数据新鲜度。
  // 语义（用户拍板）：发日报前先采集 → 加工 → 8 点整发报；此轮是系统服务行为，
  // 不占用户「立即采集」日配额（manual:false 不走 refresh 路径），不计入套餐采集间隔调度。
  // 与常规轮去重：07:30 常规轮刚采/刚入队的店（lastScrapeMap 10 分钟内）跳过，
  // 其余全量强制刷新一轮（含免费店——区级 digest 免费档也推，数据同样要新鲜）。
  // 采集完成 fire 的日报链路被 before_8 门控拦住，不会提前发报。
  // 队列消费约 5 分钟内完成，08:00 日报正点轮读到的是本轮新数据；
  // 本轮失败的店 08:00 用最新一条记录兑底（明确语义：最后一次成功采集的数据）。
  let reportPreScrapeRunning = false;
  cron.schedule('31 7 * * *', async () => {
    if (reportPreScrapeRunning) {
      console.warn('[scheduler] 日报前采集轮上一轮尚未结束，跳过');
      return;
    }
    reportPreScrapeRunning = true;
    const RECENT_MS = 10 * 60 * 1000; // 刚采过/刚入队的店跳过（数据已够新鲜）
    try {
      const users = await User.find({ isActive: true }).lean();
      let enqueued = 0;
      let skippedRecent = 0;
      for (const user of users) {
        const hotels = await MonitorList.find({ userId: user._id, isActive: true }).lean();
        const prodHotels = hotels.filter((h) => !isTestHotel(h));
        const needScrape = [];
        for (const hotel of prodHotels) {
          const last = lastScrapeMap.get(`${user._id}_${hotel.hotelId}`) || 0;
          if (Date.now() - last < RECENT_MS) { skippedRecent += 1; continue; }
          needScrape.push(hotel);
        }
        if (!needScrape.length) continue;
        try {
          await triggerScrape(user, needScrape, { manual: false, source: 'report-pre-scrape' });
          for (const hotel of needScrape) {
            lastScrapeMap.set(`${user._id}_${hotel.hotelId}`, Date.now());
          }
          enqueued += needScrape.length;
        } catch (e) {
          console.error('[scheduler] 日报前保障采集失败:', user._id, e.message);
        }
      }
      console.log(`[scheduler] 🌅 07:31 日报前保障采集完成：入队 ${enqueued} 家、跳过近期已采 ${skippedRecent} 家`);
    } catch (err) {
      console.error('[scheduler] 日报前采集轮失败:', err.message);
    } finally {
      reportPreScrapeRunning = false;
    }
  });

  // 每日 08:00 门店日报正点轮：专项采集（07:31）→ 加工 → 8 点整发报。
  // 数据源 = findLatestRecord 最新采集记录（此时是 07:31 轮新数据）；
  // 区级汇总 digest（纯数据渲染，免费档也推）+ 单店 AI 定价日报（内部门控：
  // 套餐 aiDailyReportEnabled/通道/当日一次，免费档静默跳过）。
  // 采集后触发链路（主采 fire）在 8 点后仅作兑底补发，哨兵（ai_daily_report.push 当日一次）防重。
  let dailyReportRunning = false;
  cron.schedule('0 8 * * *', async () => {
    if (dailyReportRunning) {
      console.warn('[scheduler] 日报任务上一轮尚未结束，跳过本轮');
      return;
    }
    dailyReportRunning = true;
    try {
      const { generateDailyReport, generateUserDigest } = await import('./aiDailyReportService.mjs');
      const users = await User.find({ isActive: true }).lean();
      let digestOk = 0;
      let reportOk = 0;
      for (const user of users) {
        // 区级汇总（纯数据渲染，免费档也推；内部门控：alerts_only/身份/当日一次）
        try {
          const d = await generateUserDigest(user._id);
          if (d?.success) digestOk += 1;
        } catch (e) {
          console.error('[scheduler] digest 失败:', user._id, e.message);
        }
        // 单店 AI 定价日报（内部门控：套餐 aiDailyReportEnabled/通道/当日一次，免费档静默跳过）
        const hotels = await MonitorList.find({ userId: user._id, isActive: true }).lean();
        const prodHotels = hotels.filter((h) => !isTestHotel(h));
        for (const hotel of prodHotels) {
          try {
            const r = await generateDailyReport(user._id, hotel.hotelId);
            if (r?.success) reportOk += 1;
          } catch (e) {
            console.error('[scheduler] 日报失败:', user._id, hotel.hotelId, e.message);
          }
        }
      }
      console.log(`[scheduler] 📅 08:00 日报正点轮完成：汇总 ${digestOk} 人次、单店 ${reportOk} 家次`);
    } catch (err) {
      console.error('[scheduler] 日报定时任务失败:', err.message);
    } finally {
      dailyReportRunning = false;
    }
  });

}

export async function runScheduledScrapeOnce() {
  const now = Date.now();
  const schedulerCfg = await getSchedulerConfig();
  console.log(`[scheduler] ${dayjs().format('HH:mm')} 开始调度检查...`);

  const users = await User.find({ isActive: true }).lean();
  const globalDueMap = new Map();

  for (const user of users) {
    const intervalMs = (await getScrapeIntervalMinAsync(user.plan)) * 60 * 1000;
    const hotels = await MonitorList.find({ userId: user._id, isActive: true }).lean();
    const prodHotels = hotels.filter((h) => !isTestHotel(h));
    const skippedTestHotels = hotels.length - prodHotels.length;
    if (skippedTestHotels > 0) {
      console.log(`[scheduler] 用户 ${user._id} 跳过测试酒店 ${skippedTestHotels} 家`);
    }
    if (!prodHotels.length) continue;

    // P1-e 入队会话门：携程酒店仅在该用户会话 active 时入队（expired/rebinding 跳过 = 暂停语义，
    // 重绑成功后自动恢复；manual/monitor_add 不走此判定，用户显式操作照常）
    let ctripSessionActive = true;
    if (prodHotels.some((h) => isCtripHotelId(h.hotelId))) {
      const sessionRow = await CtripSession.findOne({ userId: user._id }).lean().catch(() => null);
      ctripSessionActive = isCtripSessionActive(sessionRow);
      if (!ctripSessionActive) {
        console.log(`[scheduler] 用户 ${user._id} 携程会话非 active，本轮跳过携程酒店入队`);
        // 超期提醒（2026-11-05 方案 A）：距上次失效通知超过 7 天 → 重新触发登录检查，
        // 避免调度门把「探出失效→通知」链路挡死后用户永远不知道要重新扫码。
        const firstCtripHotel = prodHotels.find((h) => isCtripHotelId(h.hotelId));
        if (firstCtripHotel && shouldRemindCtripExpired(sessionRow, now)) {
          console.log(`[scheduler] 用户 ${user._id} 携程失效超期，重新触发登录提醒`);
          import('./ctripSessionService.mjs')
            .then((m) => m.handleCtripLoginExpired({
              userId: String(user._id),
              hotelId: firstCtripHotel.hotelId,
              code: 'CTRIP_LOGIN_WALL',
            }))
            .then((r) => {
              if (r?.ok) console.log(`[scheduler] 携程失效提醒已发送 用户=${user._id} action=${r.rebind || r.skipped || 'ok'}`);
              else console.warn(`[scheduler] 携程失效提醒未发出 用户=${user._id}: ${r?.error || r?.skipped || 'unknown'}`);
            })
            .catch((e) => console.error('[scheduler] 携程失效提醒异常:', e?.message || e));
        }
      }
    }

    const hotelIds = prodHotels.map(h => h.hotelId);
    // 间隔推进基准用 servedAt（本次数据交付给该用户的时间），不是 scrapedAt（供应商真实抓取时间）。
    // 否则复用他人快照时「真实采集时间」仍是旧的，用户会被判定为一直未被服务而反复入队
    //（2026-11-07：用户要求展示真实采集时间，同时按用户间隔推进，误差≤10 分钟）。
    // 兼容历史记录：servedAt 缺失时回退 scrapedAt。
    const latestRecords = await ScrapeRecord.aggregate([
      { $match: { userId: user._id, hotelId: { $in: hotelIds } } },
      { $sort: { servedAt: -1, scrapedAt: -1 } },
      {
        $group: {
          _id: '$hotelId',
          servedAt: { $first: '$servedAt' },
          scrapedAt: { $first: '$scrapedAt' },
        }
      }
    ]);
    const persistedLastMap = new Map(
      latestRecords.map(r => [
        String(r._id),
        new Date(r.servedAt || r.scrapedAt).getTime(),
      ])
    );

    let backedOffCount = 0;
    const due = prodHotels.filter(h => {
      // P1-d 失败退避门：退避期内不再入队（仅 scheduler 源；manual/monitor_add 不走此判定）
      if (isBackedOff(h, now)) { backedOffCount += 1; return false; }
      // 云端携程采集已下线（改为桌面端本地采集）：默认不再为携程酒店入队。
      // 设置 CLOUD_CTRIP_ENABLED=true 可回滚；锦江/华住不受影响。
      if (isCtripHotelId(h.hotelId) && !CLOUD_CTRIP_ENABLED) return false;
      // P1-e 入队会话门：携程酒店会话非 active → 跳过（暂停语义，重绑后自动恢复）
      if (!ctripScheduleGateOk(h.hotelId, ctripSessionActive)) return false;
      const key = `${user._id}_${h.hotelId}`;
      const memoryLast = lastScrapeMap.get(key) || 0;
      const persistedLast = persistedLastMap.get(String(h.hotelId)) || 0;
      const last = Math.max(memoryLast, persistedLast);
      // T4：携程酒店独立复访间隔（4h+0~60min 抖动，单店 4-6 次/天）
      if (isCtripHotelId(h.hotelId)) {
        return now - last >= ctripRevisitDueGapMs();
      }
      const safeInterval = Math.max(intervalMs, schedulerCfg.minRevisitMs);
      return now - last >= safeInterval;
    });
    if (backedOffCount > 0) {
      console.log(`[scheduler] 用户 ${user._id} 跳过退避中酒店 ${backedOffCount} 家`);
    }

    if (!due.length) continue;

    due.sort((a, b) => {
      const aLast = Math.max(lastScrapeMap.get(`${user._id}_${a.hotelId}`) || 0, persistedLastMap.get(String(a.hotelId)) || 0);
      const bLast = Math.max(lastScrapeMap.get(`${user._id}_${b.hotelId}`) || 0, persistedLastMap.get(String(b.hotelId)) || 0);
      return aLast - bLast;
    });

    const batch = due.slice(0, schedulerCfg.batchLimit);
    console.log(`[scheduler] 用户 ${user._id}（${user.plan}）本轮待触发 ${batch.length}/${due.length} 家酒店采集`);

    for (const hotel of batch) {
      const dedupeKey = `${hotel.hotelId}__${dayjs().format('YYYY-MM-DD')}`;
      const existing = globalDueMap.get(dedupeKey);
      const subscriber = {
        user,
        hotel,
        userHotelKey: `${user._id}_${hotel.hotelId}`,
        dueAt: Math.max(lastScrapeMap.get(`${user._id}_${hotel.hotelId}`) || 0, persistedLastMap.get(String(hotel.hotelId)) || 0),
      };

      if (existing) {
        existing.subscribers.push(subscriber);
      } else {
        globalDueMap.set(dedupeKey, {
          dedupeKey,
          hotelId: hotel.hotelId,
          hotel,
          subscribers: [subscriber],
          dueAt: subscriber.dueAt,
        });
      }
    }
  }

  const mergedTasks = [...globalDueMap.values()]
    .sort((a, b) => a.dueAt - b.dueAt)
    .slice(0, schedulerCfg.batchLimit);

  const mergedSubscribers = mergedTasks.reduce((sum, task) => sum + task.subscribers.length, 0);
  const savedRequests = mergedTasks.reduce((sum, task) => sum + Math.max(0, task.subscribers.length - 1), 0);
  schedulerMetrics.lastRunAt = new Date();
  schedulerMetrics.mergedHotels = mergedTasks.length;
  schedulerMetrics.mergedSubscribers = mergedSubscribers;
  schedulerMetrics.savedRequests = savedRequests;
  schedulerMetrics.sharedRuns = mergedTasks.filter((task) => task.subscribers.length > 1).length;
  schedulerMetrics.singleRuns = mergedTasks.filter((task) => task.subscribers.length === 1).length;

  console.log(`[scheduler] 本轮合并后触发 ${mergedTasks.length} 家唯一酒店采集，关联订阅 ${mergedSubscribers}，节省重复请求 ${savedRequests}`);

  // T4：携程日额度——今日已入队 ctrip job 数超过额度则本轮全部跳过（转人工检查登录态/风控）
  const ctripTasks = mergedTasks.filter(t => isCtripHotelId(t.hotelId));
  let ctripAllowedTasks = ctripTasks;
  if (ctripTasks.length) {
    const dayStart = new Date();
    dayStart.setHours(0, 0, 0, 0);
    let usedToday = 0;
    try {
      usedToday = await ScrapeJob.countDocuments({
        providerId: 'ctrip',
        queuedAt: { $gte: dayStart },
      });
    } catch (err) {
      console.error('[scheduler] 携程日额度统计失败，本轮保守跳过携程采集:', err?.message || err);
      usedToday = CTRIP_DAILY_QUOTA; // 统计失败按已超限处理，绝不轰炸对端
    }
    const remaining = Math.max(0, CTRIP_DAILY_QUOTA - usedToday);
    ctripAllowedTasks = ctripTasks.slice(0, remaining);
    const skippedQuota = ctripTasks.length - ctripAllowedTasks.length;
    if (skippedQuota > 0) {
      console.warn(`[scheduler] ⚠️ 携程日额度 ${CTRIP_DAILY_QUOTA} 已用 ${usedToday}，本轮跳过 ${skippedQuota} 家携程酒店（下轮重试或检查登录态）`);
    }
  }
  const allowedTaskIds = new Set(ctripAllowedTasks.map(t => t.dedupeKey));

  for (const task of mergedTasks) {
    // 超额携程任务不入队（下轮调度自然重估额度；日志已汇总）
    if (isCtripHotelId(task.hotelId) && !allowedTaskIds.has(task.dedupeKey)) continue;

    const jitter = randBetween(schedulerCfg.jitterMinMs, schedulerCfg.jitterMaxMs);
    if (jitter > 0) {
      console.log(`[scheduler] ${task.hotelId} 等待抖动 ${jitter}ms 后采集（订阅用户 ${task.subscribers.length}）`);
      await sleep(jitter);
    }

    try {
      if (task.subscribers.length === 1) {
        const subscriber = task.subscribers[0];
        await triggerScrape(subscriber.user, [subscriber.hotel], { manual: false, source: 'scheduler' });
      } else {
        await triggerSharedScrape(task.subscribers, task.hotel, { manual: false, source: 'scheduler' });
      }
      // 入队成功即更新内存时间，避免下轮重复入队；持久化 scrapedAt 由消费者执行成功后更新
      for (const subscriber of task.subscribers) {
        lastScrapeMap.set(subscriber.userHotelKey, Date.now());
      }
    } catch (err) {
      console.error(`[scheduler] 合并采集 ${task.hotelId} 失败:`, err.message);
    }
  }
}

// 未来 7 天采集定时任务
let future7dSchedulerRunning = false;
const lastFuture7dRuns = new Set(); // 记录 "YYYY-MM-DD HH:MM"，确保每个时刻每天只运行一次

async function getFuture7dConfig() {
  const defaults = { enabled: true, times: '08:00,16:00' };
  try {
    const rows = await SystemConfig.find({
      key: { $in: ['future7d.enabled', 'future7d.hour', 'future7d.minute', 'future7d.times'] }
    }).lean();

    const config = { ...defaults };
    const legacyHour = { hour: null, minute: null };

    for (const row of rows) {
      if (row.key === 'future7d.enabled') config.enabled = row.value;
      if (row.key === 'future7d.hour') legacyHour.hour = Math.max(0, Math.min(23, Number(row.value) || 0));
      if (row.key === 'future7d.minute') legacyHour.minute = Math.max(0, Math.min(59, Number(row.value) || 0));
      if (row.key === 'future7d.times') config.times = String(row.value || '').trim();
    }

    // 兼容旧配置：单独配过 hour/minute 时并入 times（且优先级最高，表示用户明确调整过）
    if (legacyHour.hour != null || legacyHour.minute != null) {
      const legacyTime = `${String(legacyHour.hour ?? 15).padStart(2, '0')}:${String(legacyHour.minute ?? 0).padStart(2, '0')}`;
      const parsed = parseFuture7dTimes(config.times);
      if (!parsed.includes(legacyTime)) {
        config.times = [...parsed, legacyTime].sort().join(',');
      }
    }

    return { enabled: config.enabled, times: config.times, parsedTimes: parseFuture7dTimes(config.times) };
  } catch (err) {
    console.error('[scheduler] 获取未来7天配置失败:', err.message);
    return { ...defaults, parsedTimes: parseFuture7dTimes(defaults.times) };
  }
}

// 解析 "HH:MM,HH:MM" → ["HH:MM"]，过滤非法时刻并排序去重
function parseFuture7dTimes(raw) {
  return String(raw || '')
    .split(',')
    .map((s) => String(s || '').trim())
    .filter((s) => /^([01]\d|2[0-3]):[0-5]\d$/.test(s))
    .sort()
    .filter((v, i, arr) => arr.indexOf(v) === i);
}

async function runFuture7dScrapeOnce(slotKey) {
  // v2.0：按 "日期+时刻" 去重，同一时刻今天已跑过则跳过
  if (lastFuture7dRuns.has(slotKey)) {
    console.log(`[scheduler] 未来7天采集 ${slotKey} 已运行，跳过`);
    return;
  }
  
  console.log(`[scheduler] 开始未来7天采集...`);
  
  const users = await User.find({ isActive: true }).lean();
  let successCount = 0;
  let failCount = 0;
  const groupedByParent = new Map();

  for (const user of users) {
    try {
      const monitors = await MonitorList.find({ userId: user._id, isActive: true }).lean();
      if (!monitors.length) continue;

      // 每天兜底：收集尚无 futurePrices 的最新主采记录
      for (const hotel of monitors) {
        const latestRecord = await ScrapeRecord.findOne({ userId: user._id, hotelId: hotel.hotelId })
          .sort({ scrapedAt: -1 }).lean();
        if (!latestRecord || (Array.isArray(latestRecord.futurePrices) && latestRecord.futurePrices.length)) continue;
        const parentJob = await ScrapeJob.findOne({
          $or: [
            { userId: user._id },
            { sharedUserIds: user._id },
          ],
          hotelId: hotel.hotelId,
          jobType: 'main',
          status: 'success',
          checkIn: latestRecord.checkIn || latestRecord.date,
        }).sort({ finishedAt: -1 }).lean();
        if (!parentJob) continue;
        const key = String(parentJob._id);
        if (!groupedByParent.has(key)) {
          groupedByParent.set(key, { parentJob, user, hotel, records: [] });
        }
        groupedByParent.get(key).records.push(latestRecord);
      }
    } catch (err) {
      console.error(`[scheduler] 用户 ${user._id} 未来7天采集失败:`, err.message);
      failCount++;
    }
  }

  // 同一共享父任务的多个订阅记录合并为一个 future7d job
  for (const { parentJob, user, hotel, records } of groupedByParent.values()) {
    try {
      const job = await enqueueFuture7dJob(parentJob, user, hotel, records);
      if (job) successCount++;
    } catch (err) {
      console.error(`[scheduler] 父任务 ${parentJob._id} 未来7天采集失败:`, err.message);
      failCount++;
    }
  }
  
  // 更新该时刻运行记录
  lastFuture7dRuns.add(slotKey);
  // 防止集合无限增长：只保留最近 2 天的键
  if (lastFuture7dRuns.size > 96) {
    const cutoff = dayjs().subtract(2, 'day').format('YYYY-MM-DD');
    for (const k of [...lastFuture7dRuns]) {
      if (k.slice(0, 10) < cutoff) lastFuture7dRuns.delete(k);
    }
  }
  console.log(`[scheduler] 未来7天采集完成（${slotKey}）：成功 ${successCount}，失败 ${failCount}`);
}

function startFuture7dScheduler() {
  // 每分钟检查一次，看是否到达配置的采集时间
  cron.schedule('* * * * *', async () => {
    if (future7dSchedulerRunning) {
      return;
    }
    
    const config = await getFuture7dConfig();
    if (!config.enabled) {
      return;
    }
    
    const now = dayjs();
    const currentTime = now.format('HH:mm');
    const today = now.format('YYYY-MM-DD');

    // v2.0：检查是否到达配置的任一采集时刻（times 支持多个 "HH:MM"）
    const targetTimes = config.parsedTimes || [];
    if (!targetTimes.includes(currentTime)) return;

    const slotKey = `${today} ${currentTime}`;
    future7dSchedulerRunning = true;
    try {
      await runFuture7dScrapeOnce(slotKey);
    } catch (err) {
      console.error('[scheduler] 未来7天采集执行失败:', err.message);
    } finally {
      future7dSchedulerRunning = false;
    }
  });
  
  console.log('✅ 未来7天采集调度器已启动');
}
