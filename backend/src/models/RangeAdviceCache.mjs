import mongoose from 'mongoose';

const rangeAdviceCacheSchema = new mongoose.Schema({
  hotelId: { type: String, required: true, index: true },
  scope: { type: String, required: true, index: true },
  cacheKey: { type: String, required: true, unique: true },
  promptVersion: { type: String, default: 'v1' },
  advice: { type: mongoose.Schema.Types.Mixed, required: true },
  expiresAt: { type: Date, required: true },
}, { timestamps: true });

rangeAdviceCacheSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });
rangeAdviceCacheSchema.index({ hotelId: 1, scope: 1, updatedAt: -1 });

// 始终注册 Mongoose 模型（MongoDB 路径保持完全不变）
const mongoModel = mongoose.model('RangeAdviceCache', rangeAdviceCacheSchema);

// 驱动切换：DB_DRIVER=postgres 且配置 PG_URL 时，默认导出改为 PostgreSQL 实现
const usePg =
  String(process.env.DB_DRIVER || 'mongo').toLowerCase() === 'postgres' && !!process.env.PG_URL;

export default usePg
  ? (await import('../db/postgres/models.mjs')).PgRangeAdviceCache
  : mongoModel;