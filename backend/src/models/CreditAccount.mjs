import mongoose from 'mongoose';

const creditAccountSchema = new mongoose.Schema({
  userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, unique: true, index: true },
  paidBalance: { type: Number, default: 0 },
  bonusBalance: { type: Number, default: 0 },
  totalPaidGranted: { type: Number, default: 0 },
  totalBonusGranted: { type: Number, default: 0 },
  totalPaidConsumed: { type: Number, default: 0 },
  totalBonusConsumed: { type: Number, default: 0 },
}, { timestamps: true });

// 始终注册 Mongoose 模型（MongoDB 路径保持完全不变）
const mongoModel = mongoose.model('CreditAccount', creditAccountSchema);

// 驱动切换：DB_DRIVER=postgres 且配置 PG_URL 时，默认导出改为 PostgreSQL 实现
const usePg =
  String(process.env.DB_DRIVER || 'mongo').toLowerCase() === 'postgres' && !!process.env.PG_URL;

export default usePg
  ? (await import('../db/postgres/models.mjs')).PgCreditAccount
  : mongoModel;