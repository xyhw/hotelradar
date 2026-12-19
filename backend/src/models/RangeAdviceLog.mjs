import mongoose from 'mongoose';

const rangeAdviceLogSchema = new mongoose.Schema({
  hotelId: { type: String, required: true, index: true },
  hotelName: { type: String, default: '' },
  scope: { type: String, required: true, index: true },
  cacheKey: { type: String, default: '', index: true },
  promptVersion: { type: String, default: 'v1' },
  cacheHit: { type: Boolean, default: false },
  usedLlm: { type: Boolean, default: false },
  status: { type: String, enum: ['success', 'fallback', 'error', 'cache_hit'], default: 'success', index: true },
  durationMs: { type: Number, default: 0 },
  reason: { type: String, default: '' },
  model: { type: String, default: '' },
}, { timestamps: true });

rangeAdviceLogSchema.index({ createdAt: -1 });
rangeAdviceLogSchema.index({ hotelId: 1, scope: 1, createdAt: -1 });
// 90 天 TTL（2026-11-08 用户拍板）：建议运行流水只有管理后台读近期数据，
// 超期无读者；实测 856 条/天，不设 TTL 一年 31 万条。建议内容在 ScrapeRecord，不受影响。
rangeAdviceLogSchema.index({ createdAt: 1 }, { expireAfterSeconds: 90 * 86400 });

// 始终注册 Mongoose 模型（MongoDB 路径保持完全不变）
const mongoModel = mongoose.model('RangeAdviceLog', rangeAdviceLogSchema);

// 驱动切换：DB_DRIVER=postgres 且配置 PG_URL 时，默认导出改为 PostgreSQL 实现
const usePg =
  String(process.env.DB_DRIVER || 'mongo').toLowerCase() === 'postgres' && !!process.env.PG_URL;

export default usePg
  ? (await import('../db/postgres/models.mjs')).PgRangeAdviceLog
  : mongoModel;