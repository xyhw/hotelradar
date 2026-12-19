import mongoose from 'mongoose';

const creditOrderSchema = new mongoose.Schema({
  orderNo: { type: String, required: true, unique: true, index: true },
  userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
  productType: { type: String, enum: ['plan'], default: 'plan' },
  productCode: { type: String, required: true },
  months: { type: Number, default: 1 },
  pointsCost: { type: Number, required: true, min: 1 },
  paidUsed: { type: Number, default: 0 },
  bonusUsed: { type: Number, default: 0 },
  status: { type: String, enum: ['pending', 'paid', 'refunded', 'cancelled'], default: 'pending', index: true },
  activatedAt: { type: Date, default: null },
  activatedUntil: { type: Date, default: null },
  refundedAt: { type: Date, default: null },
  manualRefundRequired: { type: Boolean, default: true },
  createdBy: { type: String, enum: ['user', 'admin', 'system'], default: 'user' },
  operatorId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
  note: { type: String, default: '' },
}, { timestamps: true });

creditOrderSchema.index({ userId: 1, createdAt: -1 });

// 始终注册 Mongoose 模型（MongoDB 路径保持完全不变）
const mongoModel = mongoose.model('CreditOrder', creditOrderSchema);

// 驱动切换：DB_DRIVER=postgres 且配置 PG_URL 时，默认导出改为 PostgreSQL 实现
const usePg =
  String(process.env.DB_DRIVER || 'mongo').toLowerCase() === 'postgres' && !!process.env.PG_URL;

export default usePg
  ? (await import('../db/postgres/models.mjs')).PgCreditOrder
  : mongoModel;