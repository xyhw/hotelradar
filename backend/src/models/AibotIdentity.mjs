// src/models/AibotIdentity.mjs
// 单聊身份映射：成员标识 ↔ 系统账号（双通道支持：企微 / 飞书）。
// 与 AibotBinding 的区别：Binding 是「人 × 店 × 群」（hotelId 必填），
// Identity 是「人 × 机器人身份」（无酒店、无群），支撑单聊的「人视角」。
// 生命周期：用户 H5 生成口令 → pending → 私聊发送口令 → 校验写 openId/wecomUserid → active
import mongoose from 'mongoose';

const identitySchema = new mongoose.Schema({
  // 归属系统账号（数据隔离铁律：所有单聊查询按此 userId 限定）
  userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
  // 平台：wecom（企微）/ feishu（飞书）
  platform: { type: String, enum: ['wecom', 'feishu'], default: 'wecom', index: true },

  // ---- 企微腿字段 ----
  // 哪台企微机器人（同一机器人下一个人只有一条 active 身份）
  botRef: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'AibotBot',
    required: function () {
      return this.platform === 'wecom';
    },
  },
  // 企微成员 userid（单聊时由帧的 body.from.userid 提供）
  wecomUserid: { type: String, default: '', trim: true },

  // ---- 飞书腿字段 ----
  // 哪台飞书应用（同一应用下一个飞书成员只有一条 active 身份）
  feishuAppRef: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'FeishuApp',
    default: null,
    required: function () {
      return this.platform === 'feishu';
    },
  },
  // 飞书用户 open_id（app 内用户唯一标识，用于单聊推送与识别）
  feishuOpenId: { type: String, default: '', trim: true },
  // 飞书 union_id（同一开发商下全局唯一）
  feishuUnionId: { type: String, default: '', trim: true },
  // 飞书租户 key（用于多租户场景换取 tenant_access_token）
  feishuTenantKey: { type: String, default: '', trim: true },

  // 展示用备注（昵称/用户自填），便于 H5 上区分多台机器人下的身份
  label: { type: String, default: '' },
  status: { type: String, enum: ['pending', 'active'], default: 'pending', index: true },
  // 配对令牌：pending 态有效；哈希存储，15 分钟过期（复用 bindingCode 模式）
  // select:false 为秘密字段；配对查询必须显式 .select('+identityCodeHash +identityCodeExpireAt')
  identityCodeHash: { type: String, default: '', select: false },
  identityCodeExpireAt: { type: Date, default: null, select: false },
  boundAt: { type: Date, default: null },
  lastMsgAt: { type: Date, default: null },
}, { timestamps: true });

// 企微唯一索引：同一企微机器人下一个成员只配一个 active 账号
identitySchema.index(
  { botRef: 1, wecomUserid: 1 },
  { unique: true, partialFilterExpression: { status: 'active', platform: 'wecom' } },
);

// 飞书唯一索引：同一飞书应用下一个成员只配一个 active 账号
identitySchema.index(
  { feishuAppRef: 1, feishuOpenId: 1 },
  { unique: true, partialFilterExpression: { status: 'active', platform: 'feishu' } },
);

identitySchema.methods.isActive = function () {
  return this.status === 'active';
};

// 始终注册 Mongoose 模型（MongoDB 路径保持完全不变）
const mongoModel = mongoose.model('AibotIdentity', identitySchema);

// 驱动切换：DB_DRIVER=postgres 且配置 PG_URL 时，默认导出改为 PostgreSQL 实现
const usePg =
  String(process.env.DB_DRIVER || 'mongo').toLowerCase() === 'postgres' && !!process.env.PG_URL;

export default usePg
  ? (await import('../db/postgres/models.mjs')).PgAibotIdentity
  : mongoModel;