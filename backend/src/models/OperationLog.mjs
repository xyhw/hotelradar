// src/models/OperationLog.mjs - 操作日志
import mongoose from 'mongoose';

const operationLogSchema = new mongoose.Schema({
  userId:    { type: mongoose.Schema.Types.ObjectId, ref: 'User', index: true },
  openid:    { type: String },
  action:    { type: String, required: true },
  target:    { type: String, default: '' },
  detail:    { type: mongoose.Schema.Types.Mixed, default: {} },
  ip:        { type: String, default: '' },
  result:    { type: String, enum: ['success', 'fail'], default: 'success' },
  message:   { type: String, default: '' },
}, { timestamps: true });

operationLogSchema.index({ createdAt: -1 });
operationLogSchema.index({ action: 1, createdAt: -1 });
// B2.3 月度 AI 配额计数查询路径（userId + action + 月窗口 countDocuments）
operationLogSchema.index({ userId: 1, action: 1, createdAt: -1 });
// 90 天 TTL（2026-11-08 用户拍板）：本表有三个功能读者——日报防重发（当日）、
// LLM 月度配额（当月）、提醒冷却（最近几十小时），最长窗口 = 当月 < 90 天，
// 删 90 天前数据不误伤；体量 1,283 条/周，不设则一年 6.7 万条。
operationLogSchema.index({ createdAt: 1 }, { expireAfterSeconds: 90 * 86400 });

// 始终注册 Mongoose 模型（MongoDB 路径保持完全不变）
const mongoModel = mongoose.model('OperationLog', operationLogSchema);

// 驱动切换：DB_DRIVER=postgres 且配置 PG_URL 时，默认导出改为 PostgreSQL 实现
const usePg =
  String(process.env.DB_DRIVER || 'mongo').toLowerCase() === 'postgres' && !!process.env.PG_URL;

export default usePg
  ? (await import('../db/postgres/models.mjs')).PgOperationLog
  : mongoModel;