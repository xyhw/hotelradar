// src/models/CtripSession.mjs
// 携程登录态会话记录（T4）：per-user 登录态生命周期。
// 设计文档: docs/superpowers/specs/2026-10-08-ctrip-provider-design.md §6/§9-T4
//
// 采集原则（用户明确）：哪个用户扫码登录，就用哪个用户的 cookie 采集 TA 绑定的酒店。
//   - 每个用户一个独立 CloakBrowser profile（data/ctrip-profiles/{userId}），互不串号；
//   - 该记录是「用户 ↔ profileDir ↔ 登录态」的唯一权威映射；
//   - status=expired/rebinding 时采集端 fail-fast（不打无效请求），并驱动自动重绑流程。
// 防二维码轰炸：lastNotifyAt + 30min 窗口（ctripSessionService）内不重复推送。
import mongoose from 'mongoose';

const ctripSessionSchema = new mongoose.Schema({
  // 归属系统账号（一人一条记录，unique）
  userId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User',
    required: true,
    unique: true,
  },
  // 该用户登录态所在的 CloakBrowser profile 目录（绝对路径；目录本身已 gitignore）
  profileDir: { type: String, default: '', trim: true },
  // active=登录态有效（可采集）；expired=已失效（等重绑）；rebinding=重绑流程进行中（二维码已推送）
  status: {
    type: String,
    enum: ['active', 'expired', 'rebinding'],
    default: 'rebinding',
    index: true,
  },
  // qr=云端扫码绑定；desktop=Windows 本地携程浏览器登录态
  source: { type: String, enum: ['qr', 'desktop'], default: 'qr', index: true },
  // 桌面端携程会员身份哈希（不上传原始 cookie / 会员号）
  memberHash: { type: String, default: '' },
  // 最近一次扫码登录成功时间
  lastLoginAt: { type: Date, default: null },
  // 最近一次采集探出登录墙的时间（fail-fast 与运维定位用）
  lastLoginWallAt: { type: Date, default: null },
  // 最近一次失效通知/二维码推送时间（防轰炸窗口判据）
  lastNotifyAt: { type: Date, default: null },
  // 最近一次自动重绑流程启动时间
  lastRebindAt: { type: Date, default: null },
  // 最近一次登录成功的耗时（ms，运维观测用）
  lastLoginDurationMs: { type: Number, default: 0 },
  // P1-e 真实校验时间戳：最近一次采集实际探得的结果（status=active 是扫码时的乐观值，此为运行时权威判定）
  lastVerifiedAt: { type: Date, default: null },
  // P1-e 校验结果：ok=采集成功验证；login_wall=采集探出登录墙；no_session=未绑定
  lastVerifiedResult: {
    type: String,
    enum: ['', 'ok', 'login_wall', 'no_session'],
    default: '',
  },
  // 连续可疑失败计数（2026-10-28 自动重绑触发依据）：
  // 登录态失效时携程常表现为「房态接口 35s 不返回」（TIMEOUT）而非显式登录墙，
  // authCode 为空 → 原钩子永不触发。此计数达到阈值后主动探测登录态，确认才重绑。
  // 采集成功（recordCtripVerification 'ok'）或探测正常 → 清零。
  suspiciousFailCount: { type: Number, default: 0, min: 0 },
}, { timestamps: true });

// 查询高频路径：按状态扫全量活跃/待重绑会话（运维面板用）
ctripSessionSchema.index({ status: 1, updatedAt: -1 });

// 始终注册 Mongoose 模型（MongoDB 路径保持完全不变）
const mongoModel = mongoose.model('CtripSession', ctripSessionSchema);

// 驱动切换：DB_DRIVER=postgres 且配置 PG_URL 时，默认导出改为 PostgreSQL 实现
const usePg =
  String(process.env.DB_DRIVER || 'mongo').toLowerCase() === 'postgres' && !!process.env.PG_URL;

export default usePg
  ? (await import('../db/postgres/models.mjs')).PgCtripSession
  : mongoModel;
