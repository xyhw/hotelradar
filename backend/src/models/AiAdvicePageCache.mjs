import mongoose from 'mongoose';

const aiAdvicePageCacheSchema = new mongoose.Schema({
  cacheKey: { type: String, required: true, unique: true },
  scope: { type: String, enum: ['overview', 'detail'], required: true, index: true },
  userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
  hotelId: { type: String, default: '', index: true },
  payload: { type: mongoose.Schema.Types.Mixed, required: true },
  expiresAt: { type: Date, required: true },
}, { timestamps: true });

aiAdvicePageCacheSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });
aiAdvicePageCacheSchema.index({ userId: 1, scope: 1, hotelId: 1, updatedAt: -1 });

// 始终注册 Mongoose 模型（MongoDB 路径保持完全不变）
const mongoModel = mongoose.model('AiAdvicePageCache', aiAdvicePageCacheSchema);

// 驱动切换：DB_DRIVER=postgres 且配置 PG_URL 时，默认导出改为 PostgreSQL 实现
const usePg =
  String(process.env.DB_DRIVER || 'mongo').toLowerCase() === 'postgres' && !!process.env.PG_URL;

export default usePg
  ? (await import('../db/postgres/models.mjs')).PgAiAdvicePageCache
  : mongoModel;