import { Router } from 'express';
import dayjs from 'dayjs';
import os from 'node:os';
import path from 'node:path';
import { promises as fs } from 'node:fs';

import User from '../../models/User.mjs';
import Order from '../../models/Order.mjs';
import CreditOrder from '../../models/CreditOrder.mjs';
import CreditRechargeRequest from '../../models/CreditRechargeRequest.mjs';
import ScrapeJob from '../../models/ScrapeJob.mjs';
import OperationLog from '../../models/OperationLog.mjs';
import SystemConfig from '../../models/SystemConfig.mjs';
import { opLog } from '../../middleware/logger.mjs';
import { requirePermission } from '../../middleware/auth.mjs';
import { grantCredits, normalizeCreditPoints } from '../../services/creditService.mjs';
import { getSchedulerMetrics, runScheduledScrapeOnce } from '../../services/scheduler.mjs';
import { analyzeErrors, getErrorBufferSize } from '../../utils/errorBuffer.mjs';
import { calculateHotelDailyRequestStats, calculateProviderJobTypeStats, calculateScrapeLatencyStats, calculateTopFailingHotels, calculateWindowErrorCodeStats } from '../../services/scrapeStats.mjs';

const PM2_LOG_FILES = {
  backend: {
    out: path.join(os.homedir(), '.pm2', 'logs', 'hotelradar-backend-out.log'),
    err: path.join(os.homedir(), '.pm2', 'logs', 'hotelradar-backend-error.log'),
  },
  h5: {
    out: path.join(os.homedir(), '.pm2', 'logs', 'hotelradar-h5-out.log'),
    err: path.join(os.homedir(), '.pm2', 'logs', 'hotelradar-h5-error.log'),
  },
  admin: {
    out: path.join(os.homedir(), '.pm2', 'logs', 'hotelradar-admin-out.log'),
    err: path.join(os.homedir(), '.pm2', 'logs', 'hotelradar-admin-error.log'),
  },
};

async function tailFile(file, lines = 120) {
  try {
    const text = await fs.readFile(file, 'utf8');
    const arr = text.split(/\r?\n/).filter(Boolean);
    return arr.slice(-Math.max(1, Math.min(1000, Number(lines) || 120)));
  } catch {
    return [];
  }
}

function isTestHotelJob(job = {}) {
  const hotelId = String(job.hotelId || '').trim();
  const hotelName = String(job.hotelName || '').trim();
  return /^TEST-HOTEL-/i.test(hotelId) || /^hr-test-/i.test(hotelId) || /测试酒店|Test Hotel|联调测试/i.test(hotelName);
}

function buildAdminCreditOrderRow(order = {}, user = {}) {
  return {
    id: order._id,
    orderNo: order.orderNo || '',
    userId: order.userId || null,
    username: user?.username || '',
    nickname: user?.nickname || '',
    email: user?.email || '',
    productType: order.productType || 'plan',
    productCode: order.productCode || '',
    months: Number(order.months || 1),
    pointsCost: Number(order.pointsCost || 0),
    paidUsed: Number(order.paidUsed || 0),
    bonusUsed: Number(order.bonusUsed || 0),
    status: order.status || 'pending',
    activatedAt: order.activatedAt || null,
    activatedUntil: order.activatedUntil || null,
    refundedAt: order.refundedAt || null,
    manualRefundRequired: order.manualRefundRequired === true,
    createdBy: order.createdBy || 'user',
    note: order.note || '',
    createdAt: order.createdAt || null,
  };
}

function buildAdminCreditRechargeRow(row = {}, user = {}) {
  return {
    id: row._id,
    requestNo: row.requestNo || '',
    userId: row.userId || null,
    username: user?.username || '',
    nickname: user?.nickname || '',
    email: user?.email || '',
    points: normalizeCreditPoints(row.points || 0) || 0,
    amountYuan: normalizeCreditPoints(row.points || 0) || 0,
    channel: row.channel || 'manual',
    status: row.status || 'pending',
    note: row.note || '',
    adminNote: row.adminNote || '',
    operatorId: row.operatorId || null,
    operatorRole: row.operatorRole || '',
    processedAt: row.processedAt || null,
    creditedAt: row.creditedAt || null,
    createdAt: row.createdAt || null,
  };
}

export function createAdminOperationsRouter() {
  const router = Router();

  router.patch(
    '/orders/:id/status',
    opLog('order.status.change', (req) => ({ target: req.params.id, status: req.body.status })),
    async (req, res, next) => {
      try {
        const { status } = req.body;
        if (!['paid', 'pending', 'refunded'].includes(status)) {
          return res.status(400).json({ error: '无效状态' });
        }
        const order = await Order.findById(req.params.id);
        if (!order) return res.status(404).json({ error: '订单不存在' });
        const update = { status };
        if (status === 'paid' && !order.paidAt) {
          update.paidAt = new Date();
          update.expiry = dayjs().add(order.months, 'month').toDate();
          await User.findByIdAndUpdate(order.userId, {
            plan: order.plan,
            planExpiry: update.expiry,
          });
        }
        await Order.findByIdAndUpdate(req.params.id, update);
        res.json({ ok: true });
      } catch (err) {
        next(err);
      }
    }
  );

  router.get('/credit-orders', async (req, res, next) => {
    try {
      const { page = 1, limit = 20, status = '', q = '' } = req.query;
      const pageNum = Math.max(1, Number(page) || 1);
      const limitNum = Math.min(100, Math.max(1, Number(limit) || 20));
      const query = {};

      if (status) query.status = String(status);
      if (q) {
        const keyword = String(q).trim();
        if (keyword) {
          const users = await User.find({
            $or: [
              { nickname: { $regex: keyword, $options: 'i' } },
              { username: { $regex: keyword, $options: 'i' } },
              { email: { $regex: keyword, $options: 'i' } },
            ],
          }, { _id: 1 }).lean();

          query.$or = [
            { orderNo: { $regex: keyword, $options: 'i' } },
            { productCode: { $regex: keyword, $options: 'i' } },
          ];

          if (users.length) {
            query.$or.push({ userId: { $in: users.map((item) => item._id) } });
          }
        }
      }

      const thisMonth = dayjs().startOf('month').toDate();
      const [total, orders, summaryRows, monthRows, legacyMonthRows] = await Promise.all([
        CreditOrder.countDocuments(query),
        CreditOrder.find(query)
          .sort({ createdAt: -1 })
          .skip((pageNum - 1) * limitNum)
          .limit(limitNum)
          .lean(),
        CreditOrder.aggregate([
          {
            $group: {
              _id: '$status',
              count: { $sum: 1 },
              points: { $sum: '$pointsCost' },
            },
          },
        ]),
        CreditOrder.aggregate([
          { $match: { status: 'paid', createdAt: { $gte: thisMonth } } },
          {
            $group: {
              _id: null,
              count: { $sum: 1 },
              points: { $sum: '$pointsCost' },
            },
          },
        ]),
        Order.aggregate([
          { $match: { status: 'paid', createdAt: { $gte: thisMonth } } },
          {
            $group: {
              _id: null,
              count: { $sum: 1 },
              amount: { $sum: '$amount' },
            },
          },
        ]),
      ]);

      const userIds = [...new Set(orders.map((item) => String(item.userId || '')).filter(Boolean))];
      const users = userIds.length
        ? await User.find({ _id: { $in: userIds } }, { _id: 1, username: 1, nickname: 1, email: 1 }).lean()
        : [];
      const userMap = new Map(users.map((item) => [String(item._id), item]));

      const summaryMap = Object.fromEntries(summaryRows.map((row) => [String(row._id || ''), row]));
      const monthSummary = monthRows[0] || {};
      const legacyMonth = legacyMonthRows[0] || {};

      res.json({
        orders: orders.map((item) => buildAdminCreditOrderRow(item, userMap.get(String(item.userId || '')))),
        total,
        page: pageNum,
        limit: limitNum,
        summary: {
          total: Number(total || 0),
          paid: Number(summaryMap.paid?.count || 0),
          pending: Number(summaryMap.pending?.count || 0),
          refunded: Number(summaryMap.refunded?.count || 0),
          cancelled: Number(summaryMap.cancelled?.count || 0),
          monthPaidCount: Number(monthSummary.count || 0),
          monthPoints: Number(monthSummary.points || 0),
          legacyCashPaidCount: Number(legacyMonth.count || 0),
          legacyCashRevenueYuan: Number(((legacyMonth.amount || 0) / 100).toFixed(2)),
        },
      });
    } catch (err) {
      next(err);
    }
  });

  router.get('/credit-recharges', async (req, res, next) => {
    try {
      const { page = 1, limit = 20, status = '', q = '' } = req.query;
      const pageNum = Math.max(1, Number(page) || 1);
      const limitNum = Math.min(100, Math.max(1, Number(limit) || 20));
      const query = {};

      if (status) query.status = String(status);
      if (q) {
        const keyword = String(q).trim();
        if (keyword) {
          const users = await User.find({
            $or: [
              { nickname: { $regex: keyword, $options: 'i' } },
              { username: { $regex: keyword, $options: 'i' } },
              { email: { $regex: keyword, $options: 'i' } },
            ],
          }, { _id: 1 }).lean();

          query.$or = [
            { requestNo: { $regex: keyword, $options: 'i' } },
            { note: { $regex: keyword, $options: 'i' } },
          ];
          if (users.length) query.$or.push({ userId: { $in: users.map((item) => item._id) } });
        }
      }

      const thisMonth = dayjs().startOf('month').toDate();
      const [total, rows, summaryRows, monthApprovedRows] = await Promise.all([
        CreditRechargeRequest.countDocuments(query),
        CreditRechargeRequest.find(query)
          .sort({ createdAt: -1 })
          .skip((pageNum - 1) * limitNum)
          .limit(limitNum)
          .lean(),
        CreditRechargeRequest.aggregate([
          {
            $group: {
              _id: '$status',
              count: { $sum: 1 },
              points: { $sum: '$points' },
            },
          },
        ]),
        CreditRechargeRequest.aggregate([
          { $match: { status: 'approved', createdAt: { $gte: thisMonth } } },
          {
            $group: {
              _id: null,
              count: { $sum: 1 },
              points: { $sum: '$points' },
            },
          },
        ]),
      ]);

      const userIds = [...new Set(rows.map((item) => String(item.userId || '')).filter(Boolean))];
      const users = userIds.length
        ? await User.find({ _id: { $in: userIds } }, { _id: 1, username: 1, nickname: 1, email: 1 }).lean()
        : [];
      const userMap = new Map(users.map((item) => [String(item._id), item]));
      const summaryMap = Object.fromEntries(summaryRows.map((row) => [String(row._id || ''), row]));
      const monthApproved = monthApprovedRows[0] || {};

      res.json({
        requests: rows.map((row) => buildAdminCreditRechargeRow(row, userMap.get(String(row.userId || '')))),
        total,
        page: pageNum,
        limit: limitNum,
        summary: {
          total: Number(total || 0),
          pending: Number(summaryMap.pending?.count || 0),
          approved: Number(summaryMap.approved?.count || 0),
          rejected: Number(summaryMap.rejected?.count || 0),
          cancelled: Number(summaryMap.cancelled?.count || 0),
          monthApprovedCount: Number(monthApproved.count || 0),
          monthApprovedPoints: Number(monthApproved.points || 0),
        },
      });
    } catch (err) {
      next(err);
    }
  });

  router.post(
    '/credit-recharges/:id/review',
    opLog('credit.recharge.review', (req) => ({ target: req.params.id, action: req.body?.action })),
    async (req, res, next) => {
      try {
        const action = String(req.body?.action || '').trim();
        const adminNote = String(req.body?.adminNote || '').trim();
        if (!['approve', 'reject'].includes(action)) {
          return res.status(400).json({ error: 'action 仅支持 approve / reject' });
        }
        if (action === 'reject' && !adminNote) {
          return res.status(400).json({ error: '拒绝充值申请时必须填写原因' });
        }

        const request = await CreditRechargeRequest.findById(req.params.id).lean();
        if (!request) return res.status(404).json({ error: '充值申请不存在' });
        if (request.status !== 'pending') {
          return res.status(400).json({ error: '该申请已处理，请勿重复操作' });
        }

        const now = new Date();
        if (action === 'approve') {
          await grantCredits({
            userId: request.userId,
            points: request.points,
            bucket: 'paid',
            note: `充值申请到账 ${request.requestNo}${adminNote ? `：${adminNote}` : ''}`,
            operatorId: req.user?._id || null,
            operatorRole: String(req.user?.role || 'admin'),
            reasonType: 'recharge_request_approved',
            relatedType: 'credit_recharge_request',
            relatedId: String(request._id),
            meta: {
              requestNo: request.requestNo,
              channel: request.channel,
            },
          });

          await CreditRechargeRequest.findByIdAndUpdate(request._id, {
            status: 'approved',
            adminNote,
            operatorId: req.user?._id || null,
            operatorRole: String(req.user?.role || 'admin'),
            processedAt: now,
            creditedAt: now,
          });
        } else {
          await CreditRechargeRequest.findByIdAndUpdate(request._id, {
            status: 'rejected',
            adminNote,
            operatorId: req.user?._id || null,
            operatorRole: String(req.user?.role || 'admin'),
            processedAt: now,
          });
        }

        res.json({ ok: true, message: action === 'approve' ? '充值申请已通过并入账' : '充值申请已拒绝' });
      } catch (err) {
        if (err?.message === 'invalid_points') {
          return res.status(400).json({ error: '积分数量无效' });
        }
        next(err);
      }
    }
  );

  router.get('/logs', async (req, res, next) => {
    try {
      const { page = 1, limit = 50, action, result } = req.query;
      const pageNum = Math.max(1, Number(page) || 1);
      const limitNum = Math.min(200, Math.max(1, Number(limit) || 50));

      const query = {};
      if (action) query.action = { $regex: action, $options: 'i' };
      if (result) query.result = result;
      const total = await OperationLog.countDocuments(query);
      const logs = await OperationLog.find(query)
        .sort({ createdAt: -1 })
        .skip((pageNum - 1) * limitNum)
        .limit(limitNum)
        .lean();
      res.json({ logs, total, page: pageNum, limit: limitNum });
    } catch (err) {
      next(err);
    }
  });

  router.get('/config', requirePermission('admin.settings.manage'), async (req, res, next) => {
    try {
      const configs = await SystemConfig.find().lean();
      const result = {};
      configs.forEach((config) => {
        result[config.key] = config.value;
      });
      res.json({ config: result });
    } catch (err) {
      next(err);
    }
  });

  router.post(
    '/config',
    requirePermission('admin.settings.manage'),
    opLog('settings.save', (req) => ({ target: 'system', keys: Object.keys(req.body) })),
    async (req, res, next) => {
      try {
        const entries = Object.entries(req.body);
        await Promise.all(entries.map(([key, value]) => SystemConfig.findOneAndUpdate({ key }, { value }, { upsert: true, new: true })));
        res.json({ ok: true });
      } catch (err) {
        next(err);
      }
    }
  );

  router.get('/future7d-config', requirePermission('admin.settings.manage'), async (req, res, next) => {
    try {
      const rows = await SystemConfig.find({
        key: { $in: ['future7d.enabled', 'future7d.hour', 'future7d.minute'] },
      }).lean();

      const config = {
        enabled: true,
        hour: 15,
        minute: 0,
      };

      for (const row of rows) {
        if (row.key === 'future7d.enabled') config.enabled = row.value;
        if (row.key === 'future7d.hour') config.hour = Number(row.value) || 15;
        if (row.key === 'future7d.minute') config.minute = Number(row.value) || 0;
      }

      res.json(config);
    } catch (err) {
      next(err);
    }
  });

  router.post(
    '/future7d-config',
    requirePermission('admin.settings.manage'),
    opLog('settings.future7d.save', () => ({ target: 'future7d' })),
    async (req, res, next) => {
      try {
        const { enabled, hour, minute } = req.body;

        await Promise.all([
          SystemConfig.findOneAndUpdate({ key: 'future7d.enabled' }, { value: Boolean(enabled) }, { upsert: true, new: true }),
          SystemConfig.findOneAndUpdate({ key: 'future7d.hour' }, { value: Math.max(0, Math.min(23, Number(hour) || 15)) }, { upsert: true, new: true }),
          SystemConfig.findOneAndUpdate({ key: 'future7d.minute' }, { value: Math.max(0, Math.min(59, Number(minute) || 0)) }, { upsert: true, new: true }),
        ]);

        res.json({ ok: true });
      } catch (err) {
        next(err);
      }
    }
  );

  router.get('/scrape-jobs', async (req, res, next) => {
    try {
      const { hotelId, status, errorCode, source, limit = 50, offset = 0 } = req.query;
      const query = {};
      if (hotelId) query.hotelId = hotelId;
      if (status) query.status = status;
      if (errorCode) query.errorCode = errorCode;
      if (source) query.source = source;
      const [total, jobs] = await Promise.all([
        ScrapeJob.countDocuments(query),
        ScrapeJob.find(query)
          .sort({ queuedAt: -1 })
          .skip(Number(offset))
          .limit(Math.min(Number(limit), 200))
          .lean(),
      ]);
      res.json({
        total,
        jobs: jobs.map((job) => ({
          id: job._id,
          userId: job.userId,
          hotelId: job.hotelId,
          hotelName: job.hotelName,
          source: job.source,
          status: job.status,
          queuedAt: job.queuedAt,
          startedAt: job.startedAt,
          finishedAt: job.finishedAt,
          durationMs: job.durationMs,
          errorMessage: job.errorMessage,
          errorCode: job.errorCode,
          errorLayer: job.errorLayer || '',
          channelUsed: job.channelUsed || '',
          channelChain: Array.isArray(job.channelChain) ? job.channelChain : [],
          cooldownHit: job.cooldownHit === true,
          retryCount: Number(job.retryCount || 0),
          scrapeRecordId: job.scrapeRecordId,
        })),
      });
    } catch (err) {
      next(err);
    }
  });

  router.get('/scrape-jobs/stats', async (req, res, next) => {
    try {
      const today = dayjs().startOf('day').toDate();
      const days = Math.max(1, Math.min(30, Number(req.query.days) || 7));
      const windowStart = dayjs().subtract(days, 'day').toDate();
      const [queued, running, success, failed, recentFailedJobs, avgDuration, errorCodeStats, sourceStats, channelStats, cooldownStats, todayJobs, windowJobs] = await Promise.all([
        ScrapeJob.countDocuments({ status: 'queued', queuedAt: { $gte: today } }),
        ScrapeJob.countDocuments({ status: 'running', queuedAt: { $gte: today } }),
        ScrapeJob.countDocuments({ status: 'success', queuedAt: { $gte: today } }),
        ScrapeJob.countDocuments({ status: 'failed', queuedAt: { $gte: today } }),
        ScrapeJob.find({ status: 'failed' }).sort({ queuedAt: -1 }).limit(10).lean(),
        ScrapeJob.aggregate([
          { $match: { status: 'success', queuedAt: { $gte: today }, durationMs: { $ne: null } } },
          { $group: { _id: null, avg: { $avg: '$durationMs' } } },
        ]),
        ScrapeJob.aggregate([
          { $match: { queuedAt: { $gte: today }, errorCode: { $ne: '' } } },
          { $group: { _id: '$errorCode', count: { $sum: 1 } } },
          { $sort: { count: -1 } },
        ]),
        ScrapeJob.aggregate([
          { $match: { queuedAt: { $gte: today } } },
          { $group: { _id: '$source', total: { $sum: 1 }, success: { $sum: { $cond: [{ $eq: ['$status', 'success'] }, 1, 0] } }, failed: { $sum: { $cond: [{ $eq: ['$status', 'failed'] }, 1, 0] } } } },
          { $sort: { total: -1 } },
        ]),
        ScrapeJob.aggregate([
          { $match: { queuedAt: { $gte: today }, channelUsed: { $ne: '' } } },
          { $group: { _id: '$channelUsed', total: { $sum: 1 }, success: { $sum: { $cond: [{ $eq: ['$status', 'success'] }, 1, 0] } }, failed: { $sum: { $cond: [{ $eq: ['$status', 'failed'] }, 1, 0] } } } },
          { $sort: { total: -1 } },
        ]),
        ScrapeJob.aggregate([
          { $match: { queuedAt: { $gte: today }, cooldownHit: true } },
          { $group: { _id: '$channelUsed', count: { $sum: 1 } } },
          { $sort: { count: -1 } },
        ]),
        ScrapeJob.find({ queuedAt: { $gte: today } }, { hotelId: 1, hotelName: 1, status: 1, source: 1 }).lean(),
        ScrapeJob.find({ queuedAt: { $gte: windowStart } }, { hotelId: 1, hotelName: 1, status: 1, queuedAt: 1, durationMs: 1, scrapeDurationMs: 1, providerId: 1, jobType: 1, errorCode: 1 }).sort({ queuedAt: -1 }).limit(5000).lean(),
      ]);
      const total = queued + running + success + failed;
      const testJobs = todayJobs.filter(isTestHotelJob);
      const testFailed = testJobs.filter((item) => item.status === 'failed').length;
      const testRunning = testJobs.filter((item) => item.status === 'running').length;
      const schedulerMetrics = getSchedulerMetrics();
      const latencyStats = calculateScrapeLatencyStats(windowJobs);
      const hotelDailyRequestStats = calculateHotelDailyRequestStats(windowJobs);
      const providerJobTypeStats = calculateProviderJobTypeStats(windowJobs);
      const windowErrorCodeStats = calculateWindowErrorCodeStats(windowJobs);
      const topFailingHotels = calculateTopFailingHotels(windowJobs);
      const knownChannelStats = channelStats.filter((item) => String(item._id || '').trim() && String(item._id || '').toUpperCase() !== 'UNKNOWN');
      const unknownChannelTotal = channelStats
        .filter((item) => !String(item._id || '').trim() || String(item._id || '').toUpperCase() === 'UNKNOWN')
        .reduce((sum, item) => sum + Number(item.total || 0), 0);

      const advice = [];
      const failRate = total > 0 ? (failed / total) * 100 : 0;
      if (failRate >= 20) advice.push(`今日失败率 ${failRate.toFixed(1)}%，先看 Top 错误码与失败链路。`);
      const h5Row = knownChannelStats.find((item) => String(item._id).toUpperCase() === 'H5');
      if (h5Row && h5Row.total >= 5) {
        const h5FailRate = (Number(h5Row.failed || 0) / Math.max(1, Number(h5Row.total || 0))) * 100;
        if (h5FailRate >= 15) advice.push(`H5 通道失败率 ${h5FailRate.toFixed(1)}%，建议上调 H5 间隔或延长 cooldown。`);
      }
      const browserRow = knownChannelStats.find((item) => ['URL_BROWSER', 'BROWSER'].includes(String(item._id).toUpperCase()));
      if (browserRow && browserRow.total >= 3) {
        const browserShare = (Number(browserRow.total || 0) / Math.max(1, total)) * 100;
        if (browserShare >= 20) advice.push(`Browser 触发占比 ${browserShare.toFixed(1)}%，说明主链承压，优先排查 H5 元信息完整度与风控。`);
      }
      const cooldownTotal = cooldownStats.reduce((sum, item) => sum + Number(item.count || 0), 0);
      if (cooldownTotal >= 3) advice.push(`今日 cooldown 命中 ${cooldownTotal} 次，建议收紧 scheduler batch/jitter 参数。`);
      if (unknownChannelTotal > 0) advice.push(`存在 ${unknownChannelTotal} 条历史旧任务缺少 channelUsed，通道统计已自动忽略这些旧样本。`);
      if (Number(schedulerMetrics.savedRequests || 0) > 0) advice.push(`最近一轮 scheduler 去重节省了 ${schedulerMetrics.savedRequests} 次重复采集请求。`);
      if (!advice.length) advice.push('当前主链稳定，可继续观察 H5 成功率与 Browser 触发率。');

      res.json({
        today: { queued, running, success, failed, total },
        observation: {
          days,
          sampleCount: windowJobs.length,
          sampleLimit: 5000,
          latency: latencyStats,
          providerJobTypeStats,
          errorCodeStats: windowErrorCodeStats,
          topFailingHotels,
          hotelDailyRequests: hotelDailyRequestStats,
        },
        pollutionHint: {
          testHotelJobs: testJobs.length,
          testHotelFailed: testFailed,
          testHotelRunning: testRunning,
        },
        dedupeStats: {
          lastRunAt: schedulerMetrics.lastRunAt,
          mergedHotels: schedulerMetrics.mergedHotels,
          mergedSubscribers: schedulerMetrics.mergedSubscribers,
          savedRequests: schedulerMetrics.savedRequests,
          sharedRuns: schedulerMetrics.sharedRuns,
          singleRuns: schedulerMetrics.singleRuns,
        },
        avgDurationMs: Math.round(avgDuration[0]?.avg || 0),
        sourceStats: sourceStats.map((item) => ({
          source: item._id || 'unknown',
          total: item.total,
          success: item.success,
          failed: item.failed,
          successRate: item.total > 0 ? Math.round((item.success / item.total) * 100) : 0,
        })),
        channelStats: knownChannelStats.map((item) => ({
          channel: item._id || 'UNKNOWN',
          total: item.total,
          success: item.success,
          failed: item.failed,
          successRate: item.total > 0 ? Math.round((item.success / item.total) * 100) : 0,
        })),
        unknownChannelTotal,
        cooldownStats: cooldownStats.map((item) => ({ channel: item._id || 'UNKNOWN', count: item.count })),
        advice,
        errorCodeStats: errorCodeStats.map((item) => ({ errorCode: item._id || 'UNKNOWN', count: item.count })),
        recentFailedJobs: recentFailedJobs.map((job) => ({
          id: job._id,
          hotelId: job.hotelId,
          hotelName: job.hotelName,
          source: job.source,
          queuedAt: job.queuedAt,
          errorMessage: job.errorMessage,
          errorCode: job.errorCode,
          errorLayer: job.errorLayer || '',
          channelUsed: job.channelUsed || '',
          channelChain: Array.isArray(job.channelChain) ? job.channelChain : [],
          cooldownHit: job.cooldownHit === true,
        })),
      });
    } catch (err) {
      next(err);
    }
  });

  router.post('/scrape-jobs/run-once', async (req, res, next) => {
    try {
      await runScheduledScrapeOnce();
      res.json({ ok: true, dedupeStats: getSchedulerMetrics() });
    } catch (err) {
      next(err);
    }
  });

  // 错误日志分析：返回进程内错误缓冲的归类摘要（供运维/Codex 快速定位运行错误，无需登录服务器）。
  // 参数：since=ISO时间; source=http|unhandledRejection|...; limit=聚类条数
  router.get('/error-report', async (req, res, next) => {
    try {
      const since = req.query.since ? String(req.query.since) : null;
      const source = req.query.source ? String(req.query.source) : null;
      const limit = Math.min(500, Math.max(1, Number(req.query.limit) || 200));
      const report = analyzeErrors({ since, source, limit });
      res.json({
        ok: true,
        bufferSize: getErrorBufferSize(),
        generatedAt: new Date().toISOString(),
        ...report,
      });
    } catch (err) { next(err); }
  });

  router.get('/service-logs', async (req, res, next) => {
    try {
      const service = String(req.query.service || 'backend');
      const stream = String(req.query.stream || 'err');
      const lines = Number(req.query.lines || 120);

      if (!PM2_LOG_FILES[service]) {
        return res.status(400).json({ error: 'invalid_service' });
      }

      const files = PM2_LOG_FILES[service];
      const outLines = stream === 'err' ? [] : await tailFile(files.out, lines);
      const errLines = stream === 'out' ? [] : await tailFile(files.err, lines);

      res.json({
        service,
        stream,
        lines,
        outLines,
        errLines,
        outFile: files.out,
        errFile: files.err,
        timestamp: new Date().toISOString(),
      });
    } catch (err) {
      next(err);
    }
  });

  return router;
}
