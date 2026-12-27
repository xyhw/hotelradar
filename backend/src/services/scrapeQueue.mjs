// src/services/scrapeQueue.mjs
// 统一采集队列：所有采集任务（主采/竞争圈/未来7天）都作为 ScrapeJob 入队，由消费者按 provider 并发执行。
// 生产者调用 enqueueScrapeJob 入队；消费者 startScrapeQueueConsumer 启动循环拉取。
// 执行器（_dispatchJob）按 jobType 路由到 scrapeService 的执行函数（动态 import 避免循环依赖）。

import { randomUUID } from 'node:crypto';
import ScrapeJob from '../models/ScrapeJob.mjs';
import { normalizeProviderContext } from './providerCatalog.mjs';
import { recordScrapeFailureBackoff } from './scrapeBackoff.mjs';
import { getActiveProfileUserId } from '../lib/ctrip-browser.mjs';
import { scrapeJobLeaseFilter, updateLeasedScrapeJob } from './scrapeJobLease.mjs';

// 消费者配置
const POLL_MS = Math.max(500, Number(process.env.SCRAPE_QUEUE_POLL_MS || 2000));
const MAX_RETRIES = Math.max(0, Number(process.env.SCRAPE_QUEUE_MAX_RETRIES || process.env.SCHEDULER_RETRY_MAX || 0));
export const SCRAPE_JOB_LEASE_MS = Math.max(60_000, Number(process.env.SCRAPE_JOB_LEASE_MS || 15 * 60_000));
const DEDUPE_ACTIVE_STATUSES = ['queued', 'running'];
const CONCURRENCY = {
  jinjiang: Math.max(1, Number(process.env.SCRAPE_QUEUE_CONCURRENCY_JINJIANG || 1)),
  huazhu: Math.max(1, Number(process.env.SCRAPE_QUEUE_CONCURRENCY_HUAZHU || 1)),
  // ctrip：单浏览器串行（CloakBrowser 单 session），并发固定 1；调度层频率控制见 T4
  ctrip: Math.max(1, Number(process.env.SCRAPE_QUEUE_CONCURRENCY_CTRIP || 1)),
};

// 云端携程采集开关。携程已迁移为桌面端本地采集，云端不再消费 ctrip 队列任务。
// 通过环境变量 CLOUD_CTRIP_ENABLED=true 可临时回滚（仅限需回滚的运维场景）。
// 注意：默认关闭只影响 ctrip，锦江/华住队列消费不受影响。
export const CLOUD_CTRIP_ENABLED =
  String(process.env.CLOUD_CTRIP_ENABLED || 'false').toLowerCase() === 'true';

// 进程内状态
let _consumerRunning = false;
let _consumerTimer = null;
// 每个 provider 当前运行的 job Promise 集合
const _providerActive = new Map();
// job 完成回调（供 waitForJobCompletion 等待）
const _completionWaiters = new Map();

// ---- T4：携程全局采集间隔门（用户硬性要求：至少 2 分钟间隔采集一个酒店） ----
// 按「领取时刻」而非完成时刻：领取前检查，不足则本轮不领，下轮轮询再试。
// 模块态记录上次 ctrip job 领取时刻；单进程（PM2 fork）语义下等价于全局。
let _ctripLastStartedAt = 0;

// 安全计算毫秒差值（用于 durationMs / scrapeDurationMs 等 INTEGER 列）：
// 参数可能是 Date / ISO 字符串 / epoch 数字 / null。任一缺失或非法 → null，
// 且结果夹到 [0, 2^31-1]，避免把绝对时间戳或越界值写进 PG 的 INTEGER 列。
function safeDurationMs(finishedAt, startedLike) {
  if (startedLike == null) return null;
  const end = finishedAt instanceof Date ? finishedAt.getTime() : new Date(finishedAt).getTime();
  const start = startedLike instanceof Date ? startedLike.getTime() : new Date(startedLike).getTime();
  if (!Number.isFinite(end) || !Number.isFinite(start)) return null;
  const diff = end - start;
  if (diff < 0) return 0;
  return Math.min(Math.round(diff), 2147483647);
}
export const CTRIP_MIN_SCRAPE_INTERVAL_MS = Math.max(
  0,
  Number(process.env.SCRAPE_QUEUE_CTRIP_MIN_INTERVAL_MS || process.env.CTRIP_MIN_SCRAPE_INTERVAL_MS || 2 * 60_000),
);

// 纯函数（可测）：现在时刻距上次领取是否满足最小间隔
export function ctripClaimGateOk(now, lastStartedAt, minIntervalMs = CTRIP_MIN_SCRAPE_INTERVAL_MS) {
  const interval = Math.max(0, Number(minIntervalMs) || 0);
  if (interval <= 0) return true;
  const last = Number(lastStartedAt) || 0;
  if (last <= 0) return true;
  return now - last >= interval;
}

// 重置间隔门（测试/运维用）：传 ts 置位，不传清零
export function resetCtripClaimGate(ts = 0) {
  _ctripLastStartedAt = Number(ts) || 0;
}

// ============ 生产者：入队 ============

/**
 * 入队采集任务
 * @param {Object} payload - ScrapeJob 字段（userId/hotelId/source/jobType/providerId 等）
 * @returns {Promise<ScrapeJob>}
 */
// v2 修复：测试形态酒店统一判定（唯一权威定义点，scheduler 从这里引用，保持单向依赖）。
// 背景：api-smoke 泄漏的假华住 ID（huazhu:HZTEST-）曾绕过 scheduler 旧护栏被持续调度，
// empty_room_list 连三触发通道冷却毒化全部真实华住采集。
export const TEST_HOTEL_ID_PATTERN = /^(TEST-HOTEL-|hr-test-|huazhu:HZTEST-)/i;

export function isTestHotel(hotel = {}) {
  const hotelId = String(hotel?.hotelId || hotel || '').trim();
  const name = String(hotel?.name || hotel?.hotelName || '').trim();
  return TEST_HOTEL_ID_PATTERN.test(hotelId) || /测试酒店|Test Hotel|联调测试/i.test(name);
}

// 入队侧护栏（双保险）：scheduler 已过滤，这里兜底 monitor_add 直触发等旁路
function rejectTestHotelPayload(payload = {}) {
  const hotelId = String(payload?.hotelId || payload?.hotel?.hotelId || '').trim();
  return TEST_HOTEL_ID_PATTERN.test(hotelId);
}

export function scrapeJobDedupeKey(payload = {}) {
  const userId = String(payload.userId || '').trim();
  const hotelId = String(payload.hotelId || '').trim();
  const jobType = String(payload.jobType || 'main').trim();
  const checkIn = String(payload.checkIn || '').trim();
  const checkOut = String(payload.checkOut || '').trim();
  if (!userId || !hotelId || !checkIn || !checkOut) return '';
  // Derived jobs write to a specific parent's records; never merge different writeback targets.
  const target = jobType === 'main' ? '' : `|${payload.parentJobId || ''}|${payload.targetScrapeRecordId || ''}`;
  return `${userId}|${hotelId}|${jobType}|${checkIn}|${checkOut}${target}`;
}

export async function enqueueScrapeJob(payload) {
  if (rejectTestHotelPayload(payload)) {
    throw new Error(`test_hotel_rejected:${String(payload?.hotelId || payload?.hotel?.hotelId || '')}`);
  }
  const normalized = {
    status: 'queued',
    jobType: 'main',
    providerId: '',
    priority: 0,
    queuedAt: new Date(),
    ...payload,
  };
  normalized.activeDedupeKey = scrapeJobDedupeKey(normalized) || null;
  const dedupeKey = normalized.activeDedupeKey;
  const dedupeQuery = dedupeKey ? {
    status: { $in: DEDUPE_ACTIVE_STATUSES },
    $or: [
      { activeDedupeKey: dedupeKey },
      {
        userId: normalized.userId,
        hotelId: normalized.hotelId,
        jobType: normalized.jobType,
        checkIn: normalized.checkIn || '',
        checkOut: normalized.checkOut || '',
        ...(normalized.jobType === 'main' ? {} : { parentJobId: normalized.parentJobId || null }),
      },
    ],
  } : null;
  const existing = dedupeQuery
    ? await ScrapeJob.findOne(dedupeQuery).sort({ priority: -1, queuedAt: 1 }).lean()
    : null;
  if (existing) {
    if (!existing.activeDedupeKey) {
      await ScrapeJob.updateOne(
        { _id: existing._id, status: { $in: DEDUPE_ACTIVE_STATUSES } },
        { $set: { activeDedupeKey: dedupeKey } },
      ).catch(() => {});
    }
    return existing;
  }

  let job;
  try {
    job = await ScrapeJob.create(normalized);
  } catch (err) {
    if ((err?.code !== 11000 && err?.code !== '23505') || !dedupeQuery) throw err;
    const winner = await ScrapeJob.findOne(dedupeQuery).sort({ priority: -1, queuedAt: 1 }).lean();
    if (winner) return winner;
    // A stale contender may have won while the prior row became terminal; the new insert is now safe.
    if (await ScrapeJob.exists({ activeDedupeKey: dedupeKey, status: { $in: DEDUPE_ACTIVE_STATUSES } })) throw err;
    job = await ScrapeJob.create(normalized);
  }
  _schedulePoll();
  return job;
}


/**
 * 主采成功后派生竞争圈采集 job（1 个 job 采 3 家）
 */
export async function enqueueCompetitorJob(parentJob, user, hotel, savedRecord, competitorHotelIds) {
  if (!Array.isArray(competitorHotelIds) || !competitorHotelIds.length) return null;
  const hotelCtx = normalizeProviderContext(hotel);
  return enqueueScrapeJob({
    userId: user._id,
    hotelId: hotel.hotelId,
    hotelName: hotel.name || hotel.hotelName || '',
    source: 'competitor',
    jobType: 'competitor',
    providerId: hotelCtx.providerId,
    parentJobId: parentJob._id,
    targetScrapeRecordId: savedRecord._id,
    competitorHotelIds,
    priority: parentJob.priority || 0,
    checkIn: parentJob.checkIn,
    checkOut: parentJob.checkOut,
  });
}

/**
 * 主采成功后派生未来7天采集 job（支持多目标写回 + 去重）
 * @param {Object} parentJob - 主采 ScrapeJob
 * @param {Object} user - 用户（取第一个订阅用户即可）
 * @param {Object} hotel - 酒店信息
 * @param {Object|Array} savedRecords - 单个 ScrapeRecord 或数组
 */
export async function enqueueFuture7dJob(parentJob, user, hotel, savedRecords = []) {
  const records = Array.isArray(savedRecords)
    ? savedRecords.filter(Boolean)
    : [savedRecords].filter(Boolean);
  if (!records.length) return null;

  // 去重检查：同一父任务已有 queued/running/success 的 future7d job 则跳过
  const exists = await ScrapeJob.exists({
    parentJobId: parentJob._id,
    jobType: 'future7d',
    status: { $in: ['queued', 'running', 'success'] },
  });
  if (exists) {
    console.log(`[queue] future7d job 已存在，跳过: parentJob=${parentJob._id}`);
    return null;
  }

  const recordIds = records
    .map(r => r?._id || r)
    .filter(Boolean)
    .map(id => String(id))
    .filter((id, i, arr) => arr.indexOf(id) === i);
  const hotelCtx = normalizeProviderContext(hotel);
  try {
    return await enqueueScrapeJob({
      userId: user._id,
      hotelId: hotel.hotelId,
      hotelName: hotel.name || hotel.hotelName || '',
      source: 'future7d',
      jobType: 'future7d',
      providerId: hotelCtx.providerId,
      parentJobId: parentJob._id,
      targetScrapeRecordId: recordIds[0],
      targetScrapeRecordIds: recordIds,
      priority: parentJob.priority || 0,
      checkIn: parentJob.checkIn,
      checkOut: parentJob.checkOut,
    });
  } catch (err) {
    if (err?.code === 11000) {
      console.log(`[queue] future7d job 已被并发创建，跳过: parentJob=${parentJob._id}`);
      return null;
    }
    throw err;
  }
}

// ============ 消费者：拉取+执行 ============

export function startScrapeQueueConsumer() {
  if (process.env.SCRAPE_QUEUE_DISABLED === 'true') return;
  if (_consumerRunning) return;
  _consumerRunning = true;
  console.log(`✅ 采集队列消费者已启动（轮询 ${POLL_MS}ms，并发 jj:${CONCURRENCY.jinjiang} hz:${CONCURRENCY.huazhu} ct:${CONCURRENCY.ctrip}）`);
  _schedulePoll();
}

export function stopScrapeQueueConsumer() {
  _consumerRunning = false;
  if (_consumerTimer) {
    clearTimeout(_consumerTimer);
    _consumerTimer = null;
  }
}

function _schedulePoll() {
  if (!_consumerRunning) return;
  if (_consumerTimer) return;
  _consumerTimer = setTimeout(async () => {
    _consumerTimer = null;
    try {
      await _pollOnce();
    } catch (err) {
      console.error('[queue] 轮询失败:', err?.message || err);
    }
    _schedulePoll();
  }, POLL_MS);
}

export async function recoverExpiredScrapeJobs(now = new Date()) {
  const legacyExpiry = new Date(now.getTime() - SCRAPE_JOB_LEASE_MS);
  const stale = await ScrapeJob.find({
    status: 'running',
    $or: [
      { leaseExpiresAt: { $lte: now } },
      { leaseExpiresAt: null, startedAt: { $lte: legacyExpiry } },
    ],
  }).limit(200).lean();
  let recovered = 0;
  for (const job of stale) {
    const retryCount = Number(job.retryCount || 0);
    const { isScrapeJobExpired } = await import('./scrapeService.mjs');
    const expired = String(job.errorCode || '').toUpperCase() === 'EXPIRED' || isScrapeJobExpired(job);
    const desktopJob = job.providerId === 'ctrip';
    const nextStatus = !expired && (desktopJob || retryCount < MAX_RETRIES) ? 'queued' : 'failed';
    const errorMessage = expired
      ? (job.errorMessage || '任务已过期')
      : '执行租约超时，任务已回收';
    const updated = await ScrapeJob.findOneAndUpdate(
      { _id: job._id, status: 'running', leaseToken: job.leaseToken || (job.leaseToken == null ? null : ''), $or: [
        { leaseExpiresAt: { $lte: now } },
        { leaseExpiresAt: null, startedAt: { $lte: legacyExpiry } },
      ] },
      { $set: {
        status: nextStatus,
        startedAt: null,
        finishedAt: nextStatus === 'failed' ? now : null,
        leaseToken: '',
        leaseExpiresAt: null,
        activeDedupeKey: nextStatus === 'queued' ? (job.activeDedupeKey || null) : null,
        retryCount: nextStatus === 'queued' ? retryCount + 1 : retryCount,
        errorCode: expired ? (job.errorCode || 'EXPIRED') : 'LEASE_EXPIRED',
        errorLayer: 'QUEUE',
        errorMessage,
      } },
      { new: true },
    );
    if (updated) recovered += 1;
  }
  return recovered;
}

async function _pollOnce() {
  await recoverExpiredScrapeJobs();
  // 兼容历史 queued job：providerId 缺失时按 hotelId 前缀回填后再消费（ctrip: > huazhu: > jinjiang 兔底）
  // 用普通 $set 分三步回填（兼容 PG 适配层；聚合管道更新仅在 Mongo 可用）。
  try {
    await ScrapeJob.updateMany(
      { status: 'queued', providerId: '', hotelId: { $regex: '^ctrip:' } },
      { $set: { providerId: 'ctrip' } },
    );
    await ScrapeJob.updateMany(
      { status: 'queued', providerId: '', hotelId: { $regex: '^huazhu:' } },
      { $set: { providerId: 'huazhu' } },
    );
    await ScrapeJob.updateMany(
      { status: 'queued', providerId: '' },
      { $set: { providerId: 'jinjiang' } },
    );
  } catch {}

  // main/competitor/future7d 全部按 providerId 共用并发池，避免同 provider 过量请求
  for (const providerId of ['jinjiang', 'huazhu', 'ctrip']) {
    // 云端携程已下线：默认不再消费 ctrip 任务（携程改为桌面端本地采集）
    if (providerId === 'ctrip' && !CLOUD_CTRIP_ENABLED) {
      continue;
    }
    const limit = CONCURRENCY[providerId] || 1;
    const active = _activeSet(providerId);
    // T4：携程全局间隔门——距上次领取不足 2min 则本轮不领（下轮轮询再试），
    // 全店硬性限速，不受队列并发/优先级影响
    if (providerId === 'ctrip' && !ctripClaimGateOk(Date.now(), _ctripLastStartedAt)) {
      continue;
    }
    while (active.size < limit) {
      const job = await _claimNextJob(providerId);
      if (!job) break;
      if (providerId === 'ctrip') {
        _ctripLastStartedAt = Date.now(); // 按「领取时刻」记门
      }
      _runJob(providerId, job);
    }
  }
}

function _activeSet(key) {
  let set = _providerActive.get(key);
  if (!set) {
    set = new Set();
    _providerActive.set(key, set);
  }
  return set;
}

/**
 * 原子拉取一个 queued job 置 running（防并发重复消费）。
 * ctrip 粘性聚合（2026-10-28 反爬加固）：单浏览器单 session，profileDir 变化 =
 * 浏览器冷启动（3~6s）+ 频繁启停是风控可见行为。优先取当前活跃 profile 归属
 * 用户的最早任务（免重启连续批处理）；该用户无任务时回落全局排序（多用户自然轮转错峰）。
 */
let _testModel = null; // 测试钩子：注入模型替身（粘性单测用）
export function _setTestModel(m) {
  _testModel = m;
}

export async function _claimNextJob(providerId) {
  const model = _testModel || ScrapeJob;
  const claim = (extraQuery = {}) => {
    const q = model.findOneAndUpdate(
      { status: 'queued', providerId, ...extraQuery },
      {
        $set: {
          status: 'running',
          startedAt: new Date(),
          leaseToken: randomUUID(),
          leaseExpiresAt: new Date(Date.now() + SCRAPE_JOB_LEASE_MS),
          errorMessage: '',
          errorCode: '',
          errorLayer: '',
          channelUsed: '',
          channelChain: [],
          cooldownHit: false,
        },
      },
      { sort: { priority: -1, queuedAt: 1 }, new: true, skipLocked: true },
    );
    // 生产 mongoose 返回 Query（需 exec），测试桩直接返回 Promise
    return typeof q?.exec === 'function' ? q.exec() : q;
  };

  if (providerId === 'ctrip') {
    const activeUserId = getActiveProfileUserId();
    if (activeUserId) {
      const sticky = await claim({ userId: activeUserId });
      if (sticky) return sticky;
    }
  }
  return claim();
}

function _runJob(providerKey, job) {
  const active = _activeSet(providerKey);
  const heartbeatMs = Math.max(15_000, Math.floor(SCRAPE_JOB_LEASE_MS / 3));
  const heartbeat = setInterval(() => {
    if (!job.leaseToken) return;
    const leaseExpiresAt = new Date(Date.now() + SCRAPE_JOB_LEASE_MS);
    ScrapeJob.updateOne(
      scrapeJobLeaseFilter(job),
      { $set: { leaseExpiresAt } },
    ).catch((err) => console.warn(`[queue] job ${job._id} 租约续期失败:`, err?.message || err));
  }, heartbeatMs);
  heartbeat.unref?.();
  const promise = _executeJob(job).catch((err) => {
    console.error(`[queue] job ${job._id} 执行异常:`, err?.message || err);
  }).finally(() => clearInterval(heartbeat));
  active.add(promise);
  promise.finally(() => {
    active.delete(promise);
    if (!active.size) _providerActive.delete(providerKey);
    _schedulePoll();
  }).catch(() => {});
}

/**
 * 执行单个 job，按 jobType 路由
 */
async function _executeJob(job) {
  try {
    // 过期防护：checkIn 超出宽限期的任务执行只会写入误导性历史数据，直接失败不再重试
    const { isScrapeJobExpired } = await import('./scrapeService.mjs');
    if (isScrapeJobExpired(job)) {
      const err = new Error(`expired_queued_job: checkIn=${job.checkIn} 超过宽限期`);
      err.code = 'EXPIRED';
      throw err;
    }
    // 动态 import 避免循环依赖
    const scrapeService = await import('./scrapeService.mjs');
    if (job.jobType === 'main') {
      await scrapeService.executeMainJob(job);
    } else if (job.jobType === 'competitor') {
      await scrapeService.executeCompetitorJob(job);
      await _markDerivedJobSuccess(job);
    } else if (job.jobType === 'future7d') {
      await scrapeService.executeFuture7dJob(job);
      await _markDerivedJobSuccess(job);
    } else {
      throw new Error(`未知 jobType: ${job.jobType}`);
    }
    _notifyCompletion(job._id, { status: 'success' });
  } catch (err) {
    if (err?.code === 'JOB_LEASE_LOST') return;
    // 过期任务不重试（重试也不会变新鲜），直接终态
    if (String(err?.code || '').toUpperCase() === 'EXPIRED' || String(err?.message || '').includes('expired_queued_job')) {
      await _markJobFailed(job, err);
      _notifyCompletion(job._id, { status: 'failed', error: err });
      return;
    }
    // T4：携程会话类错误不重试（重试必然再失败，且会轰炸重绑流程）。
    // 直接终态 + fire-and-forget 触发「私聊通知失效 + 自动重绑」（用户明确要求：
    // 采集失效首先机器人通知用户，立即进入重新绑定流程）。
    const authCode = String(err?.authCode || err?.code || '').toUpperCase();
    if (authCode === 'CTRIP_LOGIN_WALL' || authCode === 'CTRIP_NO_SESSION') {
      await _markJobFailed(job, err);
      _notifyCompletion(job._id, { status: 'failed', error: err });
      if (String(job.userId || '').trim()) {
        import('./ctripSessionService.mjs')
          .then((m) => m.handleCtripLoginExpired({
            userId: job.userId,
            hotelId: job.hotelId,
            code: authCode,
          }))
          .catch((e) => console.error('[queue] 携程失效处理异常:', e?.message || e));
      }
      return;
    }
    // 可疑失败计数（2026-10-28 自动重绑补口）：登录态失效时携程常表现为 TIMEOUT
    // 而非显式登录墙（authCode 空 → 上方分支不触发）。连续达到阈值后由
    // handleCtripSuspiciousFailure 主动探测登录态，确认才重绑（防网络抖动误伤）。
    if (String(job.hotelId || '').startsWith('ctrip:') && String(job.userId || '').trim()) {
      import('./ctripSessionService.mjs')
        .then((m) => m.handleCtripSuspiciousFailure({
          userId: job.userId,
          hotelId: job.hotelId,
          code: String(err?.code || '').toUpperCase(),
        }))
        .catch((e) => console.error('[queue] 可疑失败计数异常:', e?.message || e));
    }
    if (Number(job.retryCount || 0) < MAX_RETRIES) {
      await updateLeasedScrapeJob(ScrapeJob, job, {
        status: 'queued',
        startedAt: null,
        finishedAt: null,
        leaseToken: '',
        leaseExpiresAt: null,
        activeDedupeKey: job.activeDedupeKey || null,
        retryCount: Number(job.retryCount || 0) + 1,
        errorMessage: err?.message || String(err),
      });
      console.warn(`[queue] job ${job._id} (${job.jobType}/${job.hotelName}) 重试 ${Number(job.retryCount || 0) + 1}/${MAX_RETRIES}`);
      return;
    }
    await _markJobFailed(job, err);
    _notifyCompletion(job._id, { status: 'failed', error: err });
  }
}

async function _markDerivedJobSuccess(job) {
  const finishedAt = new Date();
  await updateLeasedScrapeJob(ScrapeJob, job, {
    status: 'success',
    finishedAt,
    leaseToken: '',
    leaseExpiresAt: null,
    activeDedupeKey: null,
    durationMs: safeDurationMs(finishedAt, job.queuedAt),
    scrapeDurationMs: safeDurationMs(finishedAt, job.startedAt),
    errorMessage: '',
    errorCode: '',
    errorLayer: '',
  });
}

async function _markJobFailed(job, err) {
  const { normalizeErrorCode, normalizeErrorLayer } = await import('./scrapeService.mjs');
  const errorCode = normalizeErrorCode(err);
  const errorLayer = normalizeErrorLayer(err);
  const errorMessage = err?.message || String(err);
  const channelUsed = String(err?.channelUsed || '').toUpperCase();
  const channelChain = Array.isArray(err?.channelChain) ? err.channelChain.map((x) => String(x).toUpperCase()) : [];
  const cooldownHit = err?.cooldownHit === true;
  console.error(`[queue] job ${job._id} (${job.jobType}/${job.hotelName}) 失败: ${errorMessage} (code=${errorCode})`);
  await updateLeasedScrapeJob(ScrapeJob, job, {
    status: 'failed',
    finishedAt: new Date(),
    leaseToken: '',
    leaseExpiresAt: null,
    activeDedupeKey: null,
    scrapeDurationMs: safeDurationMs(new Date(), job.startedAt),
    errorMessage,
    errorCode,
    errorLayer,
    channelUsed,
    channelChain,
    cooldownHit,
  });

  // P1-d 失败退避：主采失败且白名单码 → 推后该酒店调度资格（fire-and-forget，不阻塞失败链路）
  if (job.jobType === 'main') {
    recordScrapeFailureBackoff({ userId: job.userId, hotelId: job.hotelId, errorCode })
      .then((r) => { if (r) console.log(`[queue] 退避：${job.hotelId} 连续失败 ${r.failures} 次，${new Date(r.nextEligibleAt).toISOString()} 前不再调度`); })
      .catch((e) => console.error('[queue] 退避更新失败:', e?.message || e));
  }
}

function _notifyCompletion(jobId, result) {
  const waiter = _completionWaiters.get(String(jobId));
  if (waiter) {
    _completionWaiters.delete(String(jobId));
    waiter(result);
  }
}

/**
 * 等待 job 完成（供 manual 触发路径同步等待）
 * @param {string} jobId
 * @param {number} timeoutMs
 * @returns {Promise<{status: 'success'|'failed'|'timeout'}>}
 */
export async function waitForJobCompletion(jobId, timeoutMs = 90_000) {
  const id = String(jobId);
  const terminal = await ScrapeJob.findById(id, { status: 1, errorMessage: 1 }).lean();
  if (terminal?.status === 'success') return { status: 'success' };
  if (terminal?.status === 'failed') return { status: 'failed', error: new Error(terminal.errorMessage || 'job_failed') };

  return new Promise((resolve) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      _completionWaiters.delete(id);
      resolve({ status: 'timeout' });
    }, timeoutMs);

    _completionWaiters.set(id, (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    });
  });
}

/**
 * 查询队列深度（监控用）
 */
export async function getQueueDepth() {
  const [queued, running] = await Promise.all([
    ScrapeJob.countDocuments({ status: 'queued' }),
    ScrapeJob.countDocuments({ status: 'running' }),
  ]);
  return { queued, running };
}
