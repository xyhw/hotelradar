// src/models/User.mjs
import mongoose from 'mongoose';

const AUTH_PROVIDER_OPTIONS = ['password', 'wechat'];

const userSchema = new mongoose.Schema({
  // 历史微信登录字段：迁移期间保留，允许为空
  openid: { type: String, index: true, sparse: true, default: undefined },
  // 新版账号体系字段
  wechatOpenId: { type: String, index: true, sparse: true, default: undefined },
  wechatUnionId: { type: String, index: true, sparse: true, default: undefined },

  // 账号密码登录字段
  username: { type: String, unique: true, index: true, sparse: true, trim: true, default: undefined },
  email: { type: String, unique: true, index: true, sparse: true, trim: true, lowercase: true, default: undefined },
  // 手机号（非必填，2026-10-26）：用于飞书机器人自动匹配已有 App 账号（免口令配对）。
  // 存裸 11 位；sparse 唯一：未填写互不冲突，已绑定不可重复。
  phone: { type: String, unique: true, index: true, sparse: true, trim: true, default: undefined },
  emailVerified: { type: Boolean, default: false },
  emailVerifiedAt: { type: Date, default: null },
  emailVerifyTokenHash: { type: String, default: undefined },
  emailVerifyExpireAt: { type: Date, default: null },
  passwordHash: { type: String, default: undefined },
  passwordResetTokenHash: { type: String, default: undefined },
  // 飞书免密登录（2026-10-26）：一次性 magic token（哈希存库，10 分钟，用后即焚）；链接不含 JWT
  magicLoginTokenHash: { type: String, default: undefined },
  magicLoginExpireAt: { type: Date, default: null },
  passwordResetExpireAt: { type: Date, default: null },

  authProviders: {
    type: [String],
    enum: AUTH_PROVIDER_OPTIONS,
    default: [],
  },

  // ---- 告警推送通道配置 ----
  // 企微私聊身份  // 采集播报频率:'every'=每次采集后播报(默认), 'daily'=仅每天生成 AI 日报,
  // 'alerts_only'=不播报常规采集,只保留告警通知
  scrapeNotifyMode: { type: String, enum: ['every', 'daily', 'alerts_only'], default: 'every' },
  // 告警策略:private 仅私聊,both 群优先并同时私聊;群失败时私聊兜底
  alertPushMode: { type: String, enum: ['private', 'both'], default: 'private' },

  nickname: { type: String, default: '' },
  avatarUrl: { type: String, default: '' },
  role: { type: String, enum: ['super_admin', 'admin', 'user'], default: 'user' },
  plan: { type: String, enum: ['free', 'pro', 'enterprise'], default: 'free' },
  planExpiry: { type: Date, default: null },
  isActive: { type: Boolean, default: true },
  lastLoginAt: { type: Date, default: null },
}, { timestamps: true });

userSchema.methods.isPlanActive = function () {
  if (this.plan === 'free') return true;
  return this.planExpiry && this.planExpiry > new Date();
};

// 始终注册 Mongoose 模型（MongoDB 路径保持完全不变）
const mongoModel = mongoose.model('User', userSchema);

// 驱动切换：DB_DRIVER=postgres 且配置 PG_URL 时，默认导出改为 PostgreSQL 实现
const usePg =
  String(process.env.DB_DRIVER || 'mongo').toLowerCase() === 'postgres' && !!process.env.PG_URL;

export default usePg
  ? (await import('../db/postgres/models.mjs')).PgUser
  : mongoModel;