// src/models/Alert.mjs
import mongoose from 'mongoose';

const alertSchema = new mongoose.Schema({
  userId:    { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
  hotelId:   { type: String, required: true },
  hotelName: { type: String, default: '' },
  // 兼容旧逻辑：type 仍保留，新增 custom 便于扩展
  type:      { type: String, enum: ['stock_low', 'price_change', 'sold_out', 'weekend_surge', 'competitor_price', 'competitor_opportunity', 'custom'], required: true },
  ruleId:    { type: mongoose.Schema.Types.ObjectId, ref: 'AlertRule', default: null },
  scrapeRecordId: { type: mongoose.Schema.Types.ObjectId, ref: 'ScrapeRecord', default: null, index: true },
  ruleName:  { type: String, default: '' },
  title:     { type: String, required: true },
  detail:    { type: String, default: '' },
  severity:  { type: String, enum: ['low', 'medium', 'high'], default: 'medium' },
  status:    { type: String, enum: ['pending', 'processing', 'resolved', 'ignored', 'expired'], default: 'pending', index: true },
  // 同日同规则去重聚合（P0 治理）：同 userId+hotelId+ruleId+自然日只保留一条
  occurrenceCount: { type: Number, default: 1 },
  firstSeenAt: { type: Date, default: null },
  lastSeenAt:  { type: Date, default: null },
  basis:     { type: mongoose.Schema.Types.Mixed, default: null },
  actionSuggestion: { type: String, default: '' },
  actionUrl: { type: String, default: '' },
  isRead:    { type: Boolean, default: false },
  handledBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
  handledNote: { type: String, default: '' },
  noteTag: { type: String, default: '' },
  ignoreReason: { type: String, default: '' },
  isFavorite: { type: Boolean, default: false, index: true },
  handledAt: { type: Date, default: null },
  sentAt:    { type: Date, default: Date.now },

  // 推送结果（异步 fire-and-forget 完成后回写）
  pushStatus: { type: String, enum: ['pending', 'pushed', 'skipped', 'failed'], default: 'pending', index: true },
  pushSkipped: { type: String, default: '' }, // 跳过原因：no_openid / template_not_configured / no_mapping
  pushError:   { type: String, default: '' }, // 推送异常信息
  pushedAt:    { type: Date, default: null },
  // 实际送达通道（2026-11-07 观测性补全）：pushViaAibot 群腿为 ['group']，
  // pushSingleNotification 私聊腿为送达平台 ['feishu','wecom']；partial=true 时仅含成功部分
  pushChannels: { type: [String], default: [] },
}, { timestamps: true });

alertSchema.index({ userId: 1, sentAt: -1 });
alertSchema.index({ userId: 1, hotelId: 1, ruleId: 1, sentAt: -1 });
// P0 治理：同日去重查重 + 过期归档定时扫描
alertSchema.index({ userId: 1, hotelId: 1, ruleId: 1, status: 1 });
alertSchema.index({ status: 1, sentAt: 1 });

// 始终注册 Mongoose 模型（MongoDB 路径保持完全不变）
const mongoModel = mongoose.model('Alert', alertSchema);

// 驱动切换：DB_DRIVER=postgres 且配置 PG_URL 时，默认导出改为 PostgreSQL 实现
const usePg =
  String(process.env.DB_DRIVER || 'mongo').toLowerCase() === 'postgres' && !!process.env.PG_URL;

export default usePg
  ? (await import('../db/postgres/models.mjs')).PgAlert
  : mongoModel;