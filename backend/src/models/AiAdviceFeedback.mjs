import mongoose from 'mongoose';

const aiAdviceFeedbackSchema = new mongoose.Schema({
  userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
  hotelId: { type: String, required: true, index: true },
  hotelName: { type: String, default: '' },
  scope: { type: String, default: 'future7d', index: true },
  feedback: { type: String, enum: ['like', 'dislike'], required: true, index: true },
  note: { type: String, default: '', maxlength: 300 },
  planCode: { type: String, default: 'free' },
  confidence: { type: Number, default: null },
  priorityScore: { type: Number, default: null },
  headline: { type: String, default: '' },
  actionLine: { type: String, default: '' },
  reasonSignals: [{ type: String }],
  patternKeys: [{ type: String }],
  promptVersion: { type: String, default: '' },
  cacheKey: { type: String, default: '' },
  model: { type: String, default: '' },
  source: { type: String, default: 'analytics_detail' },
}, { timestamps: true });

aiAdviceFeedbackSchema.index({ userId: 1, hotelId: 1, scope: 1 }, { unique: true });
aiAdviceFeedbackSchema.index({ hotelId: 1, scope: 1, updatedAt: -1 });
aiAdviceFeedbackSchema.index({ feedback: 1, updatedAt: -1 });

// 始终注册 Mongoose 模型（MongoDB 路径保持完全不变）
const mongoModel = mongoose.model('AiAdviceFeedback', aiAdviceFeedbackSchema);

// 驱动切换：DB_DRIVER=postgres 且配置 PG_URL 时，默认导出改为 PostgreSQL 实现
const usePg =
  String(process.env.DB_DRIVER || 'mongo').toLowerCase() === 'postgres' && !!process.env.PG_URL;

export default usePg
  ? (await import('../db/postgres/models.mjs')).PgAiAdviceFeedback
  : mongoModel;