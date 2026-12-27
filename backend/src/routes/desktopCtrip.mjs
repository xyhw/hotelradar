import { randomUUID } from 'node:crypto';
import { Router } from 'express';
import Joi from 'joi';
import { authenticate } from '../middleware/auth.mjs';
import MonitorList from '../models/MonitorList.mjs';
import ScrapeRecord from '../models/ScrapeRecord.mjs';
import ScrapeJob from '../models/ScrapeJob.mjs';
import { persistLocalCtripScrape, spawnFuture7dJob, spawnCompetitorJob } from '../services/scrapeService.mjs';
import { normalizeProviderContext } from '../services/providerCatalog.mjs';
import { extractCtripHotelId, parseRoomListResponse } from '../lib/ctrip-browser.mjs';
import { markCtripSessionStatus } from '../services/ctripSessionService.mjs';
import { SCRAPE_JOB_LEASE_MS } from '../services/scrapeQueue.mjs';
import { scrapeJobLeaseFilter } from '../services/scrapeJobLease.mjs';

// 采集成功时回写本店坐标（供竞争圈 geo 候选生成）：仅在当前为空且本次采集有效时写入，避免覆盖已有正确坐标。
async function backfillHotelCoords(model, hotel, lat, lng) {
  if (!hotel) return;
  const hasLat = lat !== null && lat !== undefined && Number.isFinite(Number(lat));
  const hasLng = lng !== null && lng !== undefined && Number.isFinite(Number(lng));
  if (!hasLat || !hasLng) return;
  // 已有有效坐标则不覆盖（注意 null → Number(null)=0 会误判，必须显式判空）
  const existingLat = hotel.lat !== null && hotel.lat !== undefined && Number.isFinite(Number(hotel.lat));
  const existingLng = hotel.lng !== null && hotel.lng !== undefined && Number.isFinite(Number(hotel.lng));
  if (existingLat && existingLng) return;
  const id = hotel._id || hotel.id;
  if (!id) return;
  try {
    await model.updateOne({ _id: id }, { $set: { lat: Number(lat), lng: Number(lng) } });
  } catch {}
}

const payloadSchema = Joi.object({
  idempotencyKey: Joi.string().pattern(/^[A-Za-z0-9_-]{16,128}$/).required(),
  clientInstanceId: Joi.string().pattern(/^[A-Za-z0-9_-]{8,128}$/).required(),
  clientVersion: Joi.string().max(40).required(),
  parserVersion: Joi.string().max(40).required(),
  hotelId: Joi.string().pattern(/^\d+$/).required(),
  hotelName: Joi.string().trim().min(1).max(200).required(),
  detailUrl: Joi.string().uri({ scheme: ['https'] }).max(2000).required(),
  checkIn: Joi.string().pattern(/^\d{4}-\d{2}-\d{2}$/).required(),
  checkOut: Joi.string().pattern(/^\d{4}-\d{2}-\d{2}$/).required(),
  lat: Joi.number().min(-90).max(90).allow(null),
  lng: Joi.number().min(-180).max(180).allow(null),
  scrapedAt: Joi.date().iso().required(),
  rooms: Joi.array().items(Joi.object({
    roomType: Joi.string().trim().min(2).max(80).required(),
    area: Joi.string().allow('').max(100),
    bedType: Joi.string().allow('').max(100),
    window: Joi.string().allow('').max(100),
    floor: Joi.string().allow('').max(100),
    maxRoom: Joi.valid(null),
    rates: Joi.array().length(1).items(Joi.object({
      name: Joi.valid('页面当前价').required(),
      price: Joi.number().positive().max(1000000).required(),
      quota: Joi.valid(null),
    })).required(),
  })).min(1).max(100).allow(null),
  roomList: Joi.object().unknown(true).max(500).allow(null),
  leaseToken: Joi.string().max(200).allow(''),
});

const sessionStatusSchema = Joi.object({
  status: Joi.string().valid('unbound', 'bound_unverified', 'active', 'expired').required(),
  memberHash: Joi.string().max(128).allow('').default(''),
  checkedAt: Joi.date().iso().allow(null),
});

export function createDesktopCtripRouter({ deps = {} } = {}) {
  const router = Router();
  const monitorModel = deps.monitorModel || MonitorList;
  const recordModel = deps.recordModel || ScrapeRecord;
  const jobModel = deps.jobModel || ScrapeJob;
  const leaseMs = deps.leaseMs || SCRAPE_JOB_LEASE_MS;
  const persist = deps.persist || persistLocalCtripScrape;
  const auth = deps.authenticate || authenticate;
  const markSession = deps.markSessionStatus || markCtripSessionStatus;

  router.post('/session/status', auth, async (req, res, next) => {
    try {
      const { error, value } = sessionStatusSchema.validate(req.body, { abortEarly: false, stripUnknown: true });
      if (error) return res.status(400).json({ error: '登录态格式无效', details: error.details.map((item) => item.message) });
      const now = value.checkedAt ? new Date(value.checkedAt) : new Date();
      // Desktop's explicit login confirmation is enough to allow local collection; it is not
      // an actual verification, so keep lastVerified* untouched until a scrape succeeds/fails.
      const storedStatus = value.status === 'bound_unverified' ? 'active' : value.status;
      const patch = { source: 'desktop' };
      if (value.status === 'active') {
        patch.lastVerifiedResult = 'ok';
        patch.lastVerifiedAt = now;
      } else if (value.status === 'expired') {
        patch.lastVerifiedResult = 'login_wall';
        patch.lastVerifiedAt = now;
        patch.lastLoginWallAt = now;
      } else if (value.status === 'unbound') {
        patch.lastVerifiedResult = 'no_session';
        patch.lastVerifiedAt = now;
      }
      if (value.memberHash) patch.memberHash = value.memberHash;
      await markSession(req.user._id, { status: storedStatus, patch });
      res.json({ ok: true, status: value.status, storedStatus });
    } catch (err) { next(err); }
  });

  router.post('/collect', auth, async (req, res, next) => {
    try {
      const { error, value: payload } = payloadSchema.validate(req.body, { abortEarly: false, stripUnknown: true });
      if (error) return res.status(400).json({ error: '本地采集数据格式无效', details: error.details.map((item) => item.message) });
      if (payload.checkOut <= payload.checkIn) return res.status(400).json({ error: '离店日期必须晚于入住日期' });
      const detail = new URL(payload.detailUrl);
      if (detail.hostname !== 'hotels.ctrip.com' || extractCtripHotelId(payload.detailUrl) !== payload.hotelId) {
        return res.status(400).json({ error: '携程酒店详情地址与酒店 ID 不匹配' });
      }
      if (payload.roomList) {
        const parsed = parseRoomListResponse(payload.roomList);
        if (!parsed.ok || !parsed.rooms.length) return res.status(400).json({ error: '未读取到有效房态，请刷新酒店详情页' });
        if (parsed.loginWall) return res.status(409).json({ error: '携程价格需要登录，请在携程浏览器登录后重试', code: 'CTRIP_LOGIN_WALL' });
        payload.rooms = parsed.rooms;
      } else if (!payload.rooms?.length) {
        return res.status(400).json({ error: '未识别到有效房型价格' });
      }
      // 兜底：所有房型价格都 <=0（未登录/价格被隐藏）→ 视为登录墙，拒绝落库 0 价记录。
      const anyPositive = (payload.rooms || []).some((r) => (r.rates || []).some((rt) => Number(rt.price) > 0));
      if (!anyPositive) {
        return res.status(409).json({ error: '携程价格需要登录，请在携程浏览器登录后重试', code: 'CTRIP_LOGIN_WALL' });
      }
      const hotel = await monitorModel.findOne({ userId: req.user._id, providerId: 'ctrip', providerHotelId: payload.hotelId }).lean();
      if (!hotel) return res.status(409).json({ error: '请先将当前携程酒店加入我的酒店', code: 'HOTEL_NOT_MONITORED' });
      const idempotencyKey = `${req.user._id}:${payload.idempotencyKey}`;
      const existing = await recordModel.findOne({ userId: req.user._id, 'localClient.idempotencyKey': idempotencyKey }).lean();
      if (existing) return res.json({ ok: true, duplicate: true, recordId: existing._id, summary: { roomCount: existing.rooms?.length || 0, minPrice: existing.minPrice, checkIn: existing.checkIn } });
      await backfillHotelCoords(monitorModel, hotel, payload.lat, payload.lng);
      const saved = await persist({
        user: req.user,
        hotel,
        payload: {
          ...payload,
          localClient: { idempotencyKey, clientInstanceId: payload.clientInstanceId, clientVersion: payload.clientVersion, parserVersion: payload.parserVersion },
        },
      });
      res.status(201).json({ ok: true, duplicate: false, recordId: saved._id, summary: { roomCount: saved.rooms.length, minPrice: saved.minPrice, checkIn: saved.checkIn } });
    } catch (err) { next(err); }
  });

  // ---------------------------------------------------------------------------
  // 桌面端认领/回写（ctrip 作为“第四采集源”：云端调度入队，云端消费者跳过，本地执行）
  // ---------------------------------------------------------------------------

  // POST /api/desktop/ctrip/jobs/claim —— 原子认领该用户一条 queued 的 ctrip job → running
  router.post('/jobs/claim', auth, async (req, res, next) => {
    try {
      const job = await jobModel.findOneAndUpdate(
        { userId: req.user._id, providerId: 'ctrip', status: 'queued' },
        { $set: {
          status: 'running',
          startedAt: new Date(),
          leaseToken: randomUUID(),
          leaseExpiresAt: new Date(Date.now() + leaseMs),
          errorMessage: '', errorCode: '', errorLayer: '',
        } },
        { sort: { priority: -1, queuedAt: 1 }, new: true, skipLocked: true },
      );
      const j = typeof job?.then === 'function' ? await job : job;
      if (!j) return res.json({ ok: true, job: null });
      const ctx = normalizeProviderContext(j);
      res.json({
        ok: true,
        job: {
          jobId: j._id,
          hotelId: j.hotelId,
          providerHotelId: ctx.providerHotelId,
          hotelName: j.hotelName,
          checkIn: j.checkIn,
          checkOut: j.checkOut,
          source: j.source,
          leaseToken: j.leaseToken,
          leaseExpiresAt: j.leaseExpiresAt,
        },
      });
    } catch (err) { next(err); }
  });

  // POST /api/desktop/ctrip/jobs/:id/complete —— 回写采集结果，落库 + 置 success + 派生（与云端主采一致）
  router.post('/jobs/:id/complete', auth, async (req, res, next) => {
    try {
      const job = await jobModel.findOne({ _id: req.params.id, userId: req.user._id, providerId: 'ctrip' }).lean();
      if (!job) return res.status(404).json({ error: '任务不存在', code: 'JOB_NOT_FOUND' });
      if (job.status !== 'running' || !req.body?.leaseToken || req.body.leaseToken !== job.leaseToken ||
          !job.leaseExpiresAt || new Date(job.leaseExpiresAt) <= new Date()) {
        return res.status(409).json({ error: '任务租约已失效，请勿回写旧任务结果', code: 'JOB_LEASE_LOST' });
      }
      const { error, value: payload } = payloadSchema.validate(req.body, { abortEarly: false, stripUnknown: true });
      if (error) return res.status(400).json({ error: '本地采集数据格式无效', details: error.details.map((item) => item.message) });
      if (payload.checkOut <= payload.checkIn) return res.status(400).json({ error: '离店日期必须晚于入住日期' });
      const detail = new URL(payload.detailUrl);
      if (detail.hostname !== 'hotels.ctrip.com' || extractCtripHotelId(payload.detailUrl) !== payload.hotelId ||
          normalizeProviderContext(job).providerHotelId !== payload.hotelId ||
          (job.checkIn && job.checkIn !== payload.checkIn) || (job.checkOut && job.checkOut !== payload.checkOut)) {
        return res.status(400).json({ error: '采集酒店或日期与任务不匹配', code: 'JOB_PAYLOAD_MISMATCH' });
      }
      if (payload.roomList) {
        const parsed = parseRoomListResponse(payload.roomList);
        if (!parsed.ok || !parsed.rooms.length) return res.status(400).json({ error: '未读取到有效房态，请刷新酒店详情页' });
        if (parsed.loginWall) {
          await jobModel.updateOne(scrapeJobLeaseFilter(job), { $set: { status: 'failed', finishedAt: new Date(), leaseToken: '', leaseExpiresAt: null, activeDedupeKey: null, errorCode: 'CTRIP_LOGIN_WALL', errorLayer: 'CTRIP', errorMessage: '携程价格需要登录' } });
          return res.status(409).json({ error: '携程价格需要登录，请重新登录携程', code: 'CTRIP_LOGIN_WALL' });
        }
        payload.rooms = parsed.rooms;
      } else if (!payload.rooms?.length) {
        return res.status(400).json({ error: '未识别到有效房型价格' });
      }
      const hotel = await monitorModel.findOne({ userId: req.user._id, providerId: 'ctrip', providerHotelId: payload.hotelId }).lean();
      if (!hotel) {
        await jobModel.updateOne(scrapeJobLeaseFilter(job), { $set: { status: 'failed', finishedAt: new Date(), leaseToken: '', leaseExpiresAt: null, activeDedupeKey: null, errorCode: 'HOTEL_NOT_MONITORED', errorMessage: '酒店未加入监控' } });
        return res.status(409).json({ error: '请先将当前携程酒店加入我的酒店', code: 'HOTEL_NOT_MONITORED' });
      }
      const idempotencyKey = `${req.user._id}:${payload.idempotencyKey}`;
      const existing = await recordModel.findOne({ userId: req.user._id, 'localClient.idempotencyKey': idempotencyKey }).lean();
      if (job.leaseExpiresAt && new Date(job.leaseExpiresAt) <= new Date()) {
        return res.status(409).json({ error: '任务租约已过期，请等待队列重新调度', code: 'JOB_LEASE_LOST' });
      }
      await backfillHotelCoords(monitorModel, hotel, payload.lat, payload.lng);
      const saved = existing || await persist({
        user: req.user,
        hotel,
        payload: {
          ...payload,
          localClient: { idempotencyKey, clientInstanceId: payload.clientInstanceId, clientVersion: payload.clientVersion, parserVersion: payload.parserVersion },
        },
      });
      const finishedAt = new Date();
      const finalized = await jobModel.updateOne({
        _id: job._id,
        status: 'running',
        leaseToken: payload.leaseToken,
        leaseExpiresAt: { $gt: finishedAt },
      }, {
        $set: {
          status: 'success',
          finishedAt,
          leaseToken: '',
          leaseExpiresAt: null,
          activeDedupeKey: null,
          scrapeRecordId: saved._id,
          channelUsed: 'DESKTOP_LOCAL',
          channelChain: ['DESKTOP_LOCAL'],
          errorMessage: '', errorCode: '', errorLayer: '',
        },
      });
      const finalizedCount = finalized?.modifiedCount ?? finalized?.matchedCount ?? 0;
      if (!finalizedCount) {
        return res.status(409).json({ error: '任务租约已失效，结果已保存但未关联当前任务', code: 'JOB_LEASE_LOST', recordId: saved._id });
      }
      // 派生：竞争圈补采 + 未来7天（与云端主采成功后一致，保证三源同构）
      try {
        await spawnCompetitorJob(job, req.user, hotel, saved);
        await spawnFuture7dJob(job, req.user, hotel, [saved]);
      } catch (e) {
        console.error('[desktop-ctrip] 派生任务失败:', e?.message || e);
      }
      res.json({ ok: true, duplicate: !!existing, recordId: saved._id, summary: { roomCount: saved.rooms?.length || 0, minPrice: saved.minPrice, checkIn: saved.checkIn } });
    } catch (err) { next(err); }
  });

  // POST /api/desktop/ctrip/jobs/:id/fail —— 采集失败回写
  router.post('/jobs/:id/fail', auth, async (req, res, next) => {
    try {
      const { errorCode = 'SCRAPE_FAILED', errorLayer = 'DESKTOP', errorMessage = '', leaseToken = '' } = req.body || {};
      const job = await jobModel.findOne({ _id: req.params.id, userId: req.user._id, providerId: 'ctrip' }).lean();
      if (!job) return res.status(404).json({ error: '任务不存在', code: 'JOB_NOT_FOUND' });
      if (job.status !== 'running' || !leaseToken || leaseToken !== job.leaseToken ||
          !job.leaseExpiresAt || new Date(job.leaseExpiresAt) <= new Date()) {
        return res.status(409).json({ error: '任务租约已失效，请勿回写旧任务状态', code: 'JOB_LEASE_LOST' });
      }
      const failedAt = new Date();
      const markedFailed = await jobModel.updateOne({ _id: job._id, status: 'running', leaseToken, leaseExpiresAt: { $gt: failedAt } }, {
        $set: {
          status: 'failed', finishedAt: failedAt, leaseToken: '', leaseExpiresAt: null, activeDedupeKey: null,
          errorCode: String(errorCode).slice(0, 40),
          errorLayer: String(errorLayer).slice(0, 20),
          errorMessage: String(errorMessage).slice(0, 500),
        },
      });
      const markedFailedCount = markedFailed?.modifiedCount ?? markedFailed?.matchedCount ?? markedFailed?.rowCount ?? markedFailed?.nModified ?? markedFailed?.n;
      if (!markedFailedCount) return res.status(409).json({ error: '任务租约已失效，失败状态未写入', code: 'JOB_LEASE_LOST' });
      res.json({ ok: true });
    } catch (err) { next(err); }
  });

  return router;
}

export default createDesktopCtripRouter();
