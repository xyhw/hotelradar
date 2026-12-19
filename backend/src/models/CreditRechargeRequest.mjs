import mongoose from 'mongoose';

const creditRechargeRequestSchema = new mongoose.Schema({
  requestNo: { type: String, required: true, unique: true, index: true },
  userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
  points: { type: Number, required: true, min: 1 },
  channel: { type: String, enum: ['manual', 'wechat', 'alipay'], default: 'manual' },
  status: { type: String, enum: ['pending', 'approved', 'rejected', 'cancelled'], default: 'pending', index: true },
  note: { type: String, default: '' },
  adminNote: { type: String, default: '' },
  operatorId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
  operatorRole: { type: String, default: '' },
  processedAt: { type: Date, default: null },
  creditedAt: { type: Date, default: null },
  meta: { type: mongoose.Schema.Types.Mixed, default: null },
}, { timestamps: true });

creditRechargeRequestSchema.index({ userId: 1, createdAt: -1 });
creditRechargeRequestSchema.index({ status: 1, createdAt: -1 });

// 始终注册 Mongoose 模型（MongoDB 路径保持完全不变）
const mongoModel = mongoose.model('CreditRechargeRequest', creditRechargeRequestSchema);

// 驱动切换：DB_DRIVER=postgres 且配置 PG_URL 时，默认导出改为 PostgreSQL 实现
const usePg =
  String(process.env.DB_DRIVER || 'mongo').toLowerCase() === 'postgres' && !!process.env.PG_URL;

export default usePg
  ? (await import('../db/postgres/models.mjs')).PgCreditRechargeRequest
  : mongoModel;