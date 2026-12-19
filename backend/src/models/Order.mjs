// src/models/Order.mjs
import mongoose from 'mongoose';

const orderSchema = new mongoose.Schema({
  userId:     { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
  orderId:    { type: String, required: true, unique: true },  // 内部订单号
  wxOrderId:  { type: String, default: '' },  // 微信支付订单号
  plan:       { type: String, enum: ['pro', 'enterprise', 'api'], required: true },  // 'api' 仅历史订单兼容（B1 已删 api 档，新购买入口不再产生）
  months:     { type: Number, default: 1 },
  amount:     { type: Number, required: true },  // 分（人民币）
  status:     { type: String, enum: ['pending', 'paid', 'failed', 'refunded'], default: 'pending' },
  paidAt:     { type: Date, default: null },
  expiry:     { type: Date, default: null },
}, { timestamps: true });

// 始终注册 Mongoose 模型（MongoDB 路径保持完全不变）
const mongoModel = mongoose.model('Order', orderSchema);

// 驱动切换：DB_DRIVER=postgres 且配置 PG_URL 时，默认导出改为 PostgreSQL 实现
const usePg =
  String(process.env.DB_DRIVER || 'mongo').toLowerCase() === 'postgres' && !!process.env.PG_URL;

export default usePg
  ? (await import('../db/postgres/models.mjs')).PgOrder
  : mongoModel;