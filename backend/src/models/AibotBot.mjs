// src/models/AibotBot.mjs
// 智能机器人凭证:用户与系统交互的 Agent 入口(群内指令/查询)。
// 机器人只在企微企业内部群可用;跨企微组织必须各自建机器人。
// botId 全局唯一:同一凭证全系统只登记一条,防止两账号同凭证双长连接互踢。
// shared=true 表示组织共享机器人(超管配置一次,组织内全部账号可用)。
import mongoose from 'mongoose';

const botSchema = new mongoose.Schema({
  // 归属:哪个账号登记了这台机器人(shared 机器人管理权归创建者+超管)
  userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
  botId: { type: String, required: true, trim: true },
  botSecret: { type: String, required: true, select: false, default: '' },
  // 机器人名称是群告警互动提示使用的系统内名称，配置必填
  label: { type: String, required: true, trim: true },
  // 机器人分享链接(企微详情页获取,固定不变且不过期):用于前端渲染加机器人二维码
  shareLink: { type: String, default: '' },
  // 组织共享:true 时所有账号可见可用(仅超管可设);消息路由按口令/chatid 归属
  shared: { type: Boolean, default: false, index: true },
  status: { type: String, enum: ['active', 'invalid'], default: 'active', index: true },
  // 运维排障:最近一次连接成功时间与失败原因
  lastConnectedAt: { type: Date, default: null },
  lastError: { type: String, default: '' },
}, { timestamps: true });

// botId 全局唯一(同一凭证全系统一条记录);userId 保留普通索引便于归属查询
botSchema.index({ botId: 1 }, { unique: true });

botSchema.methods.isUsable = function () {
  return this.status === 'active';
};

// 始终注册 Mongoose 模型（MongoDB 路径保持完全不变）
const mongoModel = mongoose.model('AibotBot', botSchema);

// 驱动切换：DB_DRIVER=postgres 且配置 PG_URL 时，默认导出改为 PostgreSQL 实现
const usePg =
  String(process.env.DB_DRIVER || 'mongo').toLowerCase() === 'postgres' && !!process.env.PG_URL;

export default usePg
  ? (await import('../db/postgres/models.mjs')).PgAibotBot
  : mongoModel;