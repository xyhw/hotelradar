// src/models/FeishuApp.mjs
// 飞书企业自建应用凭证：用于托管客户组织的飞书应用机器人（appId + appSecret）。
// 对应企微 AibotBot 凭证模型：每个客户组织一个应用、一条长连接。
// appId 全局唯一：同一凭证全系统只登记一条，防止同凭证多长连接冲突。
import mongoose from 'mongoose';

const feishuAppSchema = new mongoose.Schema({
  // 归属：哪个管理员登记了这台应用
  userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
  appId: { type: String, required: true, trim: true },
  appSecret: { type: String, required: true, select: false, default: '' },
  // 应用名称：系统内展示用（如「某某酒店飞书助手」）
  name: { type: String, required: true, trim: true },
  // 应用形态：tenant(自建应用，P0 唯一模式)；预留 isv(商店应用)
  appType: { type: String, enum: ['tenant', 'isv'], default: 'tenant', index: true },
  status: { type: String, enum: ['active', 'invalid'], default: 'active', index: true },
  // 运维排障：最近一次连接成功时间与失败原因
  lastConnectedAt: { type: Date, default: null },
  lastError: { type: String, default: '' },
}, { timestamps: true });

feishuAppSchema.index({ appId: 1 }, { unique: true });

feishuAppSchema.methods.isUsable = function () {
  return this.status === 'active';
};

// 始终注册 Mongoose 模型（MongoDB 路径保持完全不变）
const mongoModel = mongoose.model('FeishuApp', feishuAppSchema);

// 驱动切换：DB_DRIVER=postgres 且配置 PG_URL 时，默认导出改为 PostgreSQL 实现
const usePg =
  String(process.env.DB_DRIVER || 'mongo').toLowerCase() === 'postgres' && !!process.env.PG_URL;

export default usePg
  ? (await import('../db/postgres/models.mjs')).PgFeishuApp
  : mongoModel;