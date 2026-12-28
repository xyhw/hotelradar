// src/models/ScrapeJob.mjs
// 采集任务状态追踪：每次触发采集都创建一条记录
import mongoose from 'mongoose';

const ScrapeJobSchema = new mongoose.Schema({
  // 关联
  userId:    { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
  hotelId:   { type: String, required: true, index: true },
  hotelName: { type: String, default: '' },

  // 触发来源：monitor_add=加入监控时立即采集 | manual=用户手动 | scheduler=定时调度 | future7d=未来7天定时任务 | competitor=主采成功后派生的竞争圈采集 | competitor_add=用户在携程手动添加竞对后立即采集 | report-pre-scrape=日报前保障采集
  source: {
    type: String,
    enum: ['monitor_add', 'manual', 'scheduler', 'future7d', 'competitor', 'competitor_add', 'report-pre-scrape'],
    required: true,
    index: true,
  },

  // 任务类型：main=主采 | competitor=竞争圈补采 | future7d=未来7天价格
  jobType: {
    type: String,
    enum: ['main', 'competitor', 'future7d'],
    default: 'main',
    index: true,
  },

  // 供应商通道：消费者按此分流并发控制（jinjiang/huazhu）
  providerId: {
    type: String,
    default: '',
    index: true,
  },

  // 父 job：竞争圈/future7d job 关联的主采 job
  parentJobId: { type: mongoose.Schema.Types.ObjectId, ref: 'ScrapeJob', default: null },

  // 竞争圈 job 采的竞争酒店 hotelId 列表（一个 job 采多家）
  competitorHotelIds: { type: [String], default: [] },
  // 竞对逐家结果：整体 job status 不能代替每家采集状态
  competitorResults: [{
    hotelId: { type: String, required: true },
    hotelName: { type: String, default: '' },
    status: {
      type: String,
      enum: ['pending', 'success', 'no_price', 'failed', 'stale'],
      required: true,
    },
    observedAt: { type: Date, default: null },
    minPrice: { type: Number, default: null },
    errorCode: { type: String, default: '' },
  }],

  // 共享主采时，子任务写回对应订阅用户自己的 ScrapeRecord
  targetScrapeRecordId: { type: mongoose.Schema.Types.ObjectId, ref: 'ScrapeRecord', default: null },

  // future7d job 的多目标写回列表（同一父主采任务的所有订阅用户 ScrapeRecord）
  targetScrapeRecordIds: [{ type: mongoose.Schema.Types.ObjectId, ref: 'ScrapeRecord' }],

  // future7d 多目标写回统计
  writeSuccessCount: { type: Number, default: 0 },
  writeFailureCount: { type: Number, default: 0 },
  writeErrors: [{
    recordId: mongoose.Schema.Types.ObjectId,
    message: String,
  }],

  // 共享主采 job 的订阅用户列表；实际供应商请求只执行一次，再为每个用户持久化结果
  sharedUserIds: { type: [mongoose.Schema.Types.ObjectId], default: [] },

  // 优先级：0=普通(scheduler)，1=高(manual/monitor_add)，越大越优先
  priority: { type: Number, default: 0 },

  // 任务状态
  status: {
    type: String,
    enum: ['queued', 'running', 'success', 'failed'],
    default: 'queued',
    index: true,
  },

  // 时间线
  queuedAt:   { type: Date, default: Date.now },
  startedAt:  { type: Date, default: null },
  finishedAt: { type: Date, default: null },

  // 结果摘要
  durationMs:    { type: Number, default: null },   // 入队到结束耗时（兼容历史统计）
  scrapeDurationMs: { type: Number, default: null }, // 开始采集到结束耗时
  scrapeRecordId: { type: mongoose.Schema.Types.ObjectId, ref: 'ScrapeRecord', default: null },

  // 失败原因
  errorMessage: { type: String, default: '' },
  errorCode:    { type: String, default: '' },
  errorLayer:   { type: String, default: '' },
  channelUsed:  { type: String, default: '' },
  channelChain: { type: [String], default: [] },
  cooldownHit:  { type: Boolean, default: false },

  // 元数据
  checkIn:  { type: String, default: '' },
  checkOut: { type: String, default: '' },
  retryCount: { type: Number, default: 0 },
  // 执行租约：防止 worker/桌面端崩溃后任务永久停在 running。
  leaseToken: { type: String, default: '' },
  leaseExpiresAt: { type: Date, default: null, index: true },
  activeDedupeKey: { type: String, default: null },
}, {
  timestamps: true,
});

// 自动清理：保留最近 90 天
ScrapeJobSchema.index({ createdAt: 1 }, { expireAfterSeconds: 90 * 24 * 3600 });

// 常用查询索引
ScrapeJobSchema.index({ userId: 1, hotelId: 1, queuedAt: -1 });
ScrapeJobSchema.index({ status: 1, queuedAt: -1 });
// 消费者拉取索引：按状态+供应商+优先级+入队时间
ScrapeJobSchema.index({ status: 1, providerId: 1, priority: -1, queuedAt: 1 });
// 活跃任务去重：同一用户/酒店/类型/日期，只允许一条 queued 或 running。
ScrapeJobSchema.index(
  { activeDedupeKey: 1 },
  {
    name: 'uq_scrape_job_active_key',
    unique: true,
    partialFilterExpression: { activeDedupeKey: { $type: 'string' }, status: { $in: ['queued', 'running'] } },
  },
);

// 数据库级去重：同一父任务最多一个 queued/running/success future7d job；failed 历史允许保留。
ScrapeJobSchema.index(
  { parentJobId: 1, jobType: 1 },
  {
    unique: true,
    partialFilterExpression: {
      jobType: 'future7d',
      status: { $in: ['queued', 'running', 'success'] },
    },
  }
);

// 始终注册 Mongoose 模型（MongoDB 路径保持完全不变）
const mongoModel = mongoose.model('ScrapeJob', ScrapeJobSchema);

// 驱动切换：DB_DRIVER=postgres 且配置 PG_URL 时，默认导出改为 PostgreSQL 实现
const usePg =
  String(process.env.DB_DRIVER || 'mongo').toLowerCase() === 'postgres' && !!process.env.PG_URL;

export default usePg
  ? (await import('../db/postgres/models.mjs')).PgScrapeJob
  : mongoModel;
