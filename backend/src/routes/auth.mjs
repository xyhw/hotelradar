// src/routes/auth.mjs - 认证 / 账号体系
import { Router } from 'express';
import jwt from 'jsonwebtoken';
import bcrypt from 'bcryptjs';
import crypto from 'node:crypto';
import User from '../models/User.mjs';
import AibotBot from '../models/AibotBot.mjs';
import AibotBinding from '../models/AibotBinding.mjs';
import UserGroup from '../models/UserGroup.mjs';
import { authLimiter } from '../middleware/rateLimiter.mjs';
import { getCreditAccountSummary } from '../services/creditService.mjs';
import { getUserEntitlements } from '../services/entitlements.mjs';
import { ensureBaselineAlertRules } from '../services/alertRuleDefaults.mjs';
import { buildEmailVerifyUrl, buildPasswordResetUrl, sendEmailVerifyMail, sendPasswordResetMail } from '../services/authMail.mjs';
import { normalizePhone, isValidPhone } from '../util/phone.mjs';
import { authenticate } from '../middleware/auth.mjs';
const router = Router();
const JWT_SECRET = (() => {
  if (process.env.JWT_SECRET) return process.env.JWT_SECRET;
  if (process.env.NODE_ENV === 'production') {
    throw new Error('JWT_SECRET 未配置，生产环境禁止启动');
  }
  return 'dev_secret';
})();
const JWT_EXPIRES = process.env.JWT_EXPIRES || '30d';

function normalizeEmail(value) {
  const v = String(value || '').trim().toLowerCase();
  return v || undefined;
}

function isValidEmail(value) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(value || ''));
}

function hashToken(token) {
  return crypto.createHash('sha256').update(String(token || '')).digest('hex');
}

function deriveAuthProviders(user) {
  const set = new Set(Array.isArray(user?.authProviders) ? user.authProviders : []);
  if (user?.passwordHash) set.add('password');
  if (user?.wechatOpenId || user?.openid) set.add('wechat');
  return Array.from(set);
}

async function toUserPayload(user) {
  const [entitlements, creditSummary] = await Promise.all([
    getUserEntitlements(user),
    getCreditAccountSummary(user._id),
  ]);
  return {
    id: user._id,
    username: user.username || '',
    email: user.email || '',
    phone: user.phone || '',
    emailVerified: user.emailVerified === true,
    nickname: user.nickname,
    avatarUrl: user.avatarUrl || '',
    plan: user.plan,
    planExpiry: user.planExpiry,
    hotelLimit: entitlements.hotelLimit,
    // B1 验收补齐：17 字段 entitlements 全量下发（过期付费档按 free 结算），前端 B4 门控/套餐页统一数据源
    entitlements,
    creditSummary,
    role: user.role,
    authProviders: deriveAuthProviders(user),
    wechatBound: Boolean(user.wechatOpenId || user.openid),
  };
}

async function markLoginSuccess(user) {
  await User.findByIdAndUpdate(user._id, {
    lastLoginAt: new Date(),
    authProviders: deriveAuthProviders(user),
  });
}

function signToken(user) {
  return jwt.sign(
    { userId: user._id, username: user.username || '', openid: user.openid || user.wechatOpenId || '' },
    JWT_SECRET,
    { expiresIn: JWT_EXPIRES }
  );
}

function respondWechatAuthDisabled(res, action = '微信登录') {
  return res.status(410).json({ error: `${action}功能已下线，请使用账号密码登录` });
}

async function issueEmailVerify(user) {
  if (!user?.email) return { ok: false, message: '未绑定邮箱' };
  const rawToken = crypto.randomBytes(24).toString('hex');
  const tokenHash = hashToken(rawToken);
  const expireAt = new Date(Date.now() + 60 * 60 * 1000);
  await User.findByIdAndUpdate(user._id, {
    emailVerifyTokenHash: tokenHash,
    emailVerifyExpireAt: expireAt,
    emailVerified: false,
    emailVerifiedAt: null,
  });
  const verifyUrl = await buildEmailVerifyUrl({ token: rawToken, email: user.email });
  const delivery = await sendEmailVerifyMail({ email: user.email, nickname: user.nickname || user.username, verifyUrl });
  return {
    ok: true,
    message: '验证邮件已发送',
    devVerifyUrl: process.env.NODE_ENV === 'production' ? undefined : delivery?.verifyUrl || verifyUrl,
  };
}

async function issuePasswordReset(user) {
  if (!user?.email) return { ok: true, message: '如果邮箱存在，我们已发送重置邮件' };
  const rawToken = crypto.randomBytes(24).toString('hex');
  const tokenHash = hashToken(rawToken);
  const expireAt = new Date(Date.now() + 30 * 60 * 1000);
  await User.findByIdAndUpdate(user._id, {
    passwordResetTokenHash: tokenHash,
    passwordResetExpireAt: expireAt,
  });
  const resetUrl = await buildPasswordResetUrl({ token: rawToken, email: user.email });
  const delivery = await sendPasswordResetMail({ email: user.email, nickname: user.nickname || user.username, resetUrl });
  return {
    ok: true,
    message: '如果邮箱存在，我们已发送重置邮件',
    devResetUrl: process.env.NODE_ENV === 'production' ? undefined : delivery?.resetUrl || resetUrl,
  };
}

// POST /api/auth/register
router.post('/register', authLimiter, async (req, res, next) => {
  try {
    const username = String(req.body?.username || '').trim().toLowerCase();
    const password = String(req.body?.password || '');
    const nickname = String(req.body?.nickname || '').trim();
    const email = normalizeEmail(req.body?.email);
    const phone = normalizePhone(req.body?.phone);

    if (!username || username.length < 3 || username.length > 32) {
      return res.status(400).json({ error: '用户名长度需在 3~32 之间' });
    }
    if (!/^[a-zA-Z0-9_]+$/.test(username)) {
      return res.status(400).json({ error: '用户名仅支持字母/数字/下划线' });
    }
    if (!password || password.length < 6 || password.length > 72) {
      return res.status(400).json({ error: '密码长度需在 6~72 之间' });
    }
    if (email && !isValidEmail(email)) {
      return res.status(400).json({ error: '邮箱格式不正确' });
    }
    if (phone && !isValidPhone(phone)) {
      return res.status(400).json({ error: '手机号格式不正确' });
    }

    const [existsUsername, existsEmail, existsPhone] = await Promise.all([
      User.findOne({ username }),
      email ? User.findOne({ email }) : null,
      phone ? User.findOne({ phone }) : null,
    ]);
    if (existsUsername) return res.status(409).json({ error: '用户名已存在' });
    if (existsEmail) return res.status(409).json({ error: '邮箱已存在' });
    if (existsPhone) return res.status(409).json({ error: '手机号已被绑定' });

    const passwordHash = await bcrypt.hash(password, 10);
    const user = await User.create({
      username,
      email,
      emailVerified: false,
      phone: phone || undefined,
      passwordHash,
      nickname: nickname || username,
      role: 'user',
      plan: 'free',
      isActive: true,
      authProviders: ['password'],
      lastLoginAt: new Date(),
    });

    await ensureBaselineAlertRules(user._id);
    const token = signToken(user);
    res.json({ token, user: await toUserPayload(user) });
  } catch (err) {
    next(err);
  }
});

// POST /api/auth/login
router.post('/login', authLimiter, async (req, res, next) => {
  try {
    const account = String(req.body?.username || req.body?.account || '').trim().toLowerCase();
    const password = String(req.body?.password || '');
    if (!account || !password) return res.status(400).json({ error: '缺少用户名/邮箱或密码' });

    const user = await User.findOne({ $or: [{ username: account }, { email: account }] });
    if (!user || !user.passwordHash) return res.status(401).json({ error: '用户名或密码错误' });
    if (!user.isActive) return res.status(403).json({ error: '账户已禁用' });

    const ok = await bcrypt.compare(password, user.passwordHash);
    if (!ok) return res.status(401).json({ error: '用户名或密码错误' });

    await ensureBaselineAlertRules(user._id);
    await markLoginSuccess(user);
    const token = signToken(user);
    res.json({ token, user: await toUserPayload(user) });
  } catch (err) {
    next(err);
  }
});

// POST /api/auth/wx-login
router.post('/wx-login', authLimiter, async (_req, res) => {
  respondWechatAuthDisabled(res, '微信登录');
});

router.get('/wechat/h5-authorize-url', authLimiter, async (_req, res) => {
  respondWechatAuthDisabled(res, '微信登录');
});

router.get('/me', authenticate, async (req, res) => {
  const u = req.user;
  const [entitlements, creditSummary] = await Promise.all([
    getUserEntitlements(u),
    getCreditAccountSummary(u._id),
  ]);
  res.json({
    id: u._id,
    username: u.username || '',
    email: u.email || '',
    emailVerified: u.emailVerified === true,
    nickname: u.nickname,
    avatarUrl: u.avatarUrl,
    role: u.role,
    plan: u.plan,
    planExpiry: u.planExpiry,
    planActive: u.isPlanActive(),
    hotelLimit: entitlements.hotelLimit,
    // B1 验收补齐：17 字段 entitlements 全量下发（过期付费档按 free 结算），前端 B4 门控统一数据源
    entitlements,
    creditSummary,
    authProviders: deriveAuthProviders(u),
    wechatBound: Boolean(u.wechatOpenId || u.openid),
  });
});

// 群通知(aibot)可用性:可用机器人(自己的 + 组织共享的 + 所属组的) + 通知就绪群数
async function countAibotAvailability(userId) {
  const myGroups = await UserGroup.find({ userIds: userId }).select('botRef').lean();
  const groupBotIds = myGroups.map((g) => g.botRef).filter(Boolean);
  const aibotBotCount = await AibotBot.countDocuments({
    $or: [
      { userId },
      { shared: true },
      ...(groupBotIds.length ? [{ _id: { $in: groupBotIds } }] : []),
    ],
    status: 'active',
  });
  const aibotActiveCount = await AibotBinding.countDocuments({
    userId,
    $or: [{ webhookKey: { $ne: '' } }, { status: 'active' }],
  });
  return { aibotBotCount, aibotActiveCount };
}

// 全局告警策略与采集播报配置；个人群 Webhook 不再作为告警通道配置。
router.get('/me/notification-config', authenticate, async (req, res) => {
  const u = await User.findById(req.user._id);
  if (!u) return res.status(401).json({ error: '用户不存在' });
  const { aibotBotCount, aibotActiveCount } = await countAibotAvailability(u._id);
  res.json({
    alertPushMode: u.alertPushMode === 'both' || u.alertPushMode === 'group' ? 'both' : 'private',
    scrapeNotifyMode: u.scrapeNotifyMode || 'every',
    aibotBotCount,
    aibotActiveCount,
  });
});

// 更新全局告警策略与采集播报频率。
router.patch('/me/notification-config', authenticate, async (req, res, next) => {
  try {
    const { alertPushMode, scrapeNotifyMode } = req.body || {};
    const u = await User.findById(req.user._id);
    if (!u) return res.status(401).json({ error: '用户不存在' });

    if (['pushChannel', 'wecomBotKey', 'wecomMentionMobile'].some((key) => req.body?.[key] !== undefined)) {
      return res.status(400).json({ error: '告警通道改由全局/门店告警策略配置，个人群 Webhook 已停用' });
    }

    const update = {};

    if (alertPushMode !== undefined) {
      if (!['private', 'both'].includes(alertPushMode)) {
        return res.status(400).json({ error: 'alertPushMode 仅支持 private / both' });
      }
      update.alertPushMode = alertPushMode;
    }

    if (scrapeNotifyMode !== undefined) {
      if (!['every', 'daily', 'alerts_only'].includes(scrapeNotifyMode)) {
        return res.status(400).json({ error: 'scrapeNotifyMode 仅支持 every / daily / alerts_only' });
      }
      update.scrapeNotifyMode = scrapeNotifyMode;
    }

    if (Object.keys(update).length) {
      await User.findByIdAndUpdate(u._id, { $set: update });
    }
    const fresh = await User.findById(u._id);
    const { aibotBotCount, aibotActiveCount } = await countAibotAvailability(fresh._id);
    res.json({
      ok: true,
      alertPushMode: fresh.alertPushMode === 'both' || fresh.alertPushMode === 'group' ? 'both' : 'private',
      scrapeNotifyMode: fresh.scrapeNotifyMode || 'every',
      aibotBotCount,
      aibotActiveCount,
    });
  } catch (err) {
    next(err);
  }
});

// 绑定自验证:立刻向企微群发一条测试消息,群内亲见才算绑定成功
router.post('/me/wecom-bot/test', authenticate, async (_req, res) => {
  res.status(410).json({ error: '个人群 Webhook 已停用，请在门店群绑定中配置群通知' });
});

router.patch('/profile', authenticate, async (req, res, next) => {
  try {
    const { nickname, avatarUrl } = req.body;
    const set = {};
    const unset = {};
    if (nickname !== undefined) set.nickname = nickname;
    if (avatarUrl !== undefined) set.avatarUrl = avatarUrl;
    // 手机号（非必填，2026-10-26）：老用户后补绑定，用于飞书机器人自动匹配；传空串/null 清除绑定。
    if (req.body?.phone !== undefined) {
      const phone = normalizePhone(req.body?.phone);
      if (phone && !isValidPhone(phone)) {
        return res.status(400).json({ error: '手机号格式不正确' });
      }
      if (phone) {
        const exists = await User.findOne({ phone, _id: { $ne: req.user._id } });
        if (exists) return res.status(409).json({ error: '手机号已被绑定' });
        set.phone = phone;
      } else {
        unset.phone = '';
      }
    }
    const update = {};
    if (Object.keys(set).length) update.$set = set;
    if (Object.keys(unset).length) update.$unset = unset;
    if (Object.keys(update).length) await User.findByIdAndUpdate(req.user._id, update);
    res.json({ ok: true });
  } catch (err) {
    next(err);
  }
});

router.patch('/email', authenticate, async (req, res, next) => {
  try {
    const email = normalizeEmail(req.body?.email);
    if (!email || !isValidEmail(email)) {
      return res.status(400).json({ error: '邮箱格式不正确' });
    }
    const exists = await User.findOne({ email, _id: { $ne: req.user._id } });
    if (exists) return res.status(409).json({ error: '邮箱已被占用' });

    await User.findByIdAndUpdate(req.user._id, {
      email,
      emailVerified: false,
      emailVerifiedAt: null,
      emailVerifyTokenHash: undefined,
      emailVerifyExpireAt: null,
    });
    res.json({ ok: true, email, emailVerified: false, message: '邮箱已更新，请发送验证邮件完成校验' });
  } catch (err) {
    next(err);
  }
});

router.post('/send-email-verification', authenticate, async (req, res, next) => {
  try {
    const user = await User.findById(req.user._id).lean();
    if (!user?.email) return res.status(400).json({ error: '当前账号未绑定邮箱' });
    const result = await issueEmailVerify(user);
    res.json(result);
  } catch (err) {
    next(err);
  }
});

router.post('/verify-email', authLimiter, async (req, res, next) => {
  try {
    const token = String(req.body?.token || '');
    if (!token) return res.status(400).json({ error: '缺少验证 token' });
    const tokenHash = hashToken(token);
    const user = await User.findOne({
      emailVerifyTokenHash: tokenHash,
      emailVerifyExpireAt: { $gt: new Date() },
      isActive: true,
    });
    if (!user) return res.status(400).json({ error: '验证链接无效或已过期' });

    await User.findByIdAndUpdate(user._id, {
      emailVerified: true,
      emailVerifiedAt: new Date(),
      emailVerifyTokenHash: undefined,
      emailVerifyExpireAt: null,
    });
    res.json({ ok: true, message: '邮箱验证成功' });
  } catch (err) {
    next(err);
  }
});

router.patch('/password', authenticate, async (req, res, next) => {
  try {
    const hasPassword = Boolean(req.user.passwordHash);
    const currentPassword = String(req.body?.currentPassword || '');
    const newPassword = String(req.body?.newPassword || '');
    if (!newPassword) return res.status(400).json({ error: hasPassword ? '缺少当前密码或新密码' : '缺少新密码' });
    if (hasPassword && !currentPassword) return res.status(400).json({ error: '缺少当前密码或新密码' });
    if (newPassword.length < 6 || newPassword.length > 72) return res.status(400).json({ error: '新密码长度需在 6~72 之间' });

    if (hasPassword) {
      const ok = await bcrypt.compare(currentPassword, req.user.passwordHash);
      if (!ok) return res.status(401).json({ error: '当前密码错误' });
    }

    const passwordHash = await bcrypt.hash(newPassword, 10);
    await User.findByIdAndUpdate(req.user._id, {
      passwordHash,
      authProviders: deriveAuthProviders({ ...req.user.toObject?.(), ...req.user, passwordHash }),
    });
    res.json({ ok: true, message: hasPassword ? '密码已更新' : '密码已设置' });
  } catch (err) {
    next(err);
  }
});

router.post('/forgot-password', authLimiter, async (req, res, next) => {
  try {
    const email = normalizeEmail(req.body?.email);
    if (!email || !isValidEmail(email)) {
      return res.status(400).json({ error: '邮箱格式不正确' });
    }

    const user = await User.findOne({ email, isActive: true });
    if (!user) {
      return res.json({ ok: true, message: '如果邮箱存在，我们已发送重置邮件' });
    }

    const result = await issuePasswordReset(user);
    res.json(result);
  } catch (err) {
    next(err);
  }
});

router.post('/reset-password', authLimiter, async (req, res, next) => {
  try {
    const token = String(req.body?.token || '');
    const newPassword = String(req.body?.newPassword || '');
    if (!token || !newPassword) return res.status(400).json({ error: '缺少 token 或新密码' });
    if (newPassword.length < 6 || newPassword.length > 72) return res.status(400).json({ error: '新密码长度需在 6~72 之间' });

    const tokenHash = hashToken(token);
    const user = await User.findOne({
      passwordResetTokenHash: tokenHash,
      passwordResetExpireAt: { $gt: new Date() },
      isActive: true,
    });
    if (!user) return res.status(400).json({ error: '重置链接无效或已过期' });

    const passwordHash = await bcrypt.hash(newPassword, 10);
    await User.findByIdAndUpdate(user._id, {
      passwordHash,
      passwordResetTokenHash: undefined,
      passwordResetExpireAt: null,
      authProviders: deriveAuthProviders({ ...user.toObject?.(), ...user, passwordHash }),
    });

    res.json({ ok: true, message: '密码已重置，请重新登录' });
  } catch (err) {
    next(err);
  }
});

// 飞书专属安全免密登录（2026-10-27 升级）：
// 1. 严格阻断非飞书客户端访问（防止外部浏览器恶意换票）
// 2. 支持专属 HMAC 签名凭证（userId + openId + 有效期），支持在有效期内多次无感复用
// 3. 同时向下兼容原一次性 magicLoginTokenHash 凭证
router.post('/magic-login', authLimiter, async (req, res, next) => {
  try {
    const token = String(req.body?.token || '').trim();
    if (!token || token.length > 256) return res.status(400).json({ error: '链接无效' });

    // 第一道防线：飞书环境锁（生产环境非飞书 UA 严格阻断）
    const ua = req.headers['user-agent'] || '';
    const { isFeishuClient, verifyFeishuMagicToken } = await import('../services/magicAuthService.mjs');
    const isFeishu = isFeishuClient(ua);
    if (!isFeishu && process.env.NODE_ENV === 'production') {
      return res.status(403).json({ error: '安全提醒：该免密链接仅限在飞书客户端内打开' });
    }

    // 第二道防线：优先尝试专属 HMAC 签名凭证（可复用、防转发、防伪造）
    if (token.includes('.')) {
      const verified = verifyFeishuMagicToken(token);
      if (!verified.ok) {
        return res.status(401).json({ error: verified.error || '凭证无效，请在飞书中重新获取' });
      }

      const user = await User.findById(verified.userId);
      if (!user || !user.isActive) {
        return res.status(401).json({ error: '用户不存在或已被禁用' });
      }

      // 动态签发新 JWT（用户完全无感）
      const jwt = signToken(user);
      return res.json({ token: jwt, user: await toUserPayload(user) });
    }

    // 兼容原一次性 hash 凭证
    const user = await User.findOne({
      magicLoginTokenHash: hashToken(token),
      magicLoginExpireAt: { $gt: new Date() },
      isActive: true,
    });
    if (!user) return res.status(401).json({ error: '链接已失效，请回飞书重新发送「登录」获取新链接' });

    // 用后即焚：兑换成功立即作废
    await User.findByIdAndUpdate(user._id, {
      magicLoginTokenHash: undefined,
      magicLoginExpireAt: null,
    });

    const jwt = signToken(user);
    res.json({ token: jwt, user: await toUserPayload(user) });
  } catch (err) {
    next(err);
  }
});

router.post('/wechat/bind', authenticate, async (_req, res) => {
  respondWechatAuthDisabled(res, '微信绑定');
});

// 飞书网页应用 JSSDK 免登（2026-10-27）：
// 固定入口（工作台应用/固定 URL）在飞书客户端内打开时，页面用 requestAccess/
// requestAuthCode 拿预授权码 code 交给本端点，换 open_id 后匹配已有身份签 JWT。
// 不经过 accounts.feishu.cn 授权页，因此不受外部组织用户 20010 限制。
router.post('/feishu-sso', authLimiter, async (req, res, next) => {
  try {
    const code = String(req.body?.code || '').trim();
    if (!code || code.length > 512) return res.status(400).json({ error: '授权码无效' });

    const { exchangeFeishuSsoCode } = await import('../services/feishuSsoService.mjs');
    const FeishuApp = (await import('../models/FeishuApp.mjs')).default;
    const AibotIdentity = (await import('../models/AibotIdentity.mjs')).default;

    // 应用凭证（appSecret 是 select:false 秘密字段，必须显式取出）
    const app = await FeishuApp.findOne({ status: 'active' })
      .select('+appSecret')
      .sort({ updatedAt: -1 })
      .lean();
    if (!app?.appSecret) return res.status(503).json({ error: '飞书应用未配置，请联系管理员' });

    const out = await exchangeFeishuSsoCode({ code, appId: app.appId, appSecret: app.appSecret });
    if (!out.ok) {
      // 排障可见性：code 换身份失败时记录阶段与飞书原始错误（不含敏感凭证）
      console.warn(`[feishu-sso] ❌ 换身份失败 appId=${app.appId} code=${code.slice(0, 8)}… err=${out.error}`);
      return res.status(401).json({ error: out.error || '免登失败，请重试' });
    }
    console.log(`[feishu-sso] ✅ 换身份成功 openId=${out.openId} name=${out.name || '-'}`);

    // 按 open_id 匹配已绑定身份（同一应用下一人一条 active）
    const identity = await AibotIdentity.findOne({
      platform: 'feishu',
      feishuOpenId: out.openId,
      status: 'active',
    }).lean();
    if (!identity) {
      console.warn(`[feishu-sso] ⚠️ openId=${out.openId} 未绑定任何系统账号`);
      return res.status(404).json({
        error: '尚未绑定系统账号：请先在飞书里给机器人发送任意消息完成建号，再回来打开网页版',
      });
    }

    const user = await User.findById(identity.userId);
    if (!user || !user.isActive) return res.status(401).json({ error: '账号不存在或已被禁用' });

    await markLoginSuccess(user);
    const jwt = signToken(user);
    res.json({ token: jwt, user: await toUserPayload(user) });
  } catch (err) {
    next(err);
  }
});

router.post('/wechat/unbind', authenticate, async (_req, res) => {
  respondWechatAuthDisabled(res, '微信绑定');
});

async function devLoginHandler(req, res, next) {
  try {
    if (process.env.NODE_ENV === 'production') {
      return res.status(403).json({ error: '生产环境禁止 dev-login' });
    }

    const openid = req.query?.openid || req.body?.openid || process.env.MOCK_OPENID;
    if (!openid) {
      return res.status(400).json({ error: '缺少 openid（可通过 query/body 传入，或配置 MOCK_OPENID）' });
    }

    let user = await User.findOne({ $or: [{ openid }, { wechatOpenId: openid }] });
    if (!user) {
      user = await User.create({
        openid,
        wechatOpenId: openid,
        nickname: 'Dev User',
        role: 'admin',
        plan: 'pro',
        authProviders: ['wechat'],
        lastLoginAt: new Date(),
        planExpiry: new Date(Date.now() + 365 * 86400000)
      });
    } else {
      const updates = {
        openid,
        wechatOpenId: openid,
        lastLoginAt: new Date(),
      };
      if (user.role !== 'admin') updates.role = 'admin';
      if (user.plan === 'free') updates.plan = 'pro';
      if (!user.planExpiry || user.planExpiry < new Date()) {
        updates.planExpiry = new Date(Date.now() + 365 * 86400000);
      }
      updates.authProviders = deriveAuthProviders({ ...user.toObject?.(), ...user, wechatOpenId: openid });
      await User.findByIdAndUpdate(user._id, updates);
      user = await User.findById(user._id);
    }

    await ensureBaselineAlertRules(user._id);
    const token = signToken(user);
    res.json({ token, user: await toUserPayload(user) });
  } catch (err) {
    next(err);
  }
}

router.get('/dev-login', devLoginHandler);
router.post('/dev-login', devLoginHandler);

// ===== _tmp 临时验证路由（飞书免登前置验证，用后即删，勿提交）=====
// 经正式域名出测试页：https://hotelclaw.zhuojing.cc/api/auth/feishu-login-test
// 避开 5173 裸 IP 无法进重定向白名单的问题。
router.get('/feishu-login-test', (_req, res) => {
  // 临时验证页：放宽 CSP 允许内联脚本（全局 helmet 禁 inline，会导致页面空白无按钮）
  res.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:");
  const REDIRECT_URI = 'https://hotelclaw.zhuojing.cc/api/auth/feishu-login-test';
  const APP_ID = 'cli_aa5af0cc89f81ccf';
  const html = `<!doctype html>
<html lang="zh-CN"><head><meta charset="UTF-8"/>
<meta name="viewport" content="width=device-width, initial-scale=1.0"/>
<title>飞书免登验证</title>
<style>body{font-family:-apple-system,sans-serif;padding:20px;background:#f7f8fa}.card{background:#fff;border-radius:10px;padding:14px;font-size:14px;word-break:break-all}code{background:#f0f1f3;padding:2px 6px;border-radius:4px;font-size:12px}button{width:100%;padding:12px;font-size:15px;border:none;border-radius:8px;background:#3370ff;color:#fff;margin-top:8px}.ok{color:#0a8}.err{color:#e54}.line{margin:3px 0}.tip{color:#666;font-size:12px}</style></head>
<body><h3>🔑 飞书免登验证（授权码）</h3><div class="card" id="box"></div>
<script>
const APP_ID = ${JSON.stringify(APP_ID)};
const REDIRECT_URI = ${JSON.stringify(REDIRECT_URI)};
const q = new URLSearchParams(location.search);
const box = document.getElementById('box');
function line(text, cls) {
  const d = document.createElement('div');
  d.className = 'line' + (cls ? ' ' + cls : '');
  d.textContent = text;
  box.appendChild(d);
}
const code = q.get('code');
const error = q.get('error') || q.get('error_description');
if (code) {
  line('✅ 授权成功，正在自动验证…', 'ok');
  fetch('/api/auth/feishu-login-test/exchange', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ code }),
  }).then((r) => r.json()).then((d) => {
    box.textContent = '';
    if (d.ok) {
      line('🎉 验证成功！免登链路全通', 'ok');
      line('open_id: ' + d.open_id, 'ok');
      if (d.name) line('飞书名: ' + d.name);
      line('结果已自动记录，无需其他操作，可关闭本页', 'tip');
    } else {
      line('❌ 换码失败：' + (d.error || 'unknown'), 'err');
      line('结果已自动记录，管理员会查看', 'tip');
    }
  }).catch((e) => line('网络错误: ' + e.message, 'err'));
} else if (error) {
  line('❌ 授权失败：', 'err');
  line('error = ' + error, 'err');
  const d = q.get('error_description') || '';
  if (d) line('说明 = ' + d, 'err');
  line('把以上内容截图发给管理员', 'tip');
} else {
  const url = 'https://accounts.feishu.cn/open-apis/authen/v1/authorize?'
    + new URLSearchParams({ app_id: APP_ID, redirect_uri: REDIRECT_URI, state: 'probe' }).toString();
  line('正在跳转飞书授权…（未自动跳请点按钮）', 'tip');
  const b = document.createElement('button');
  b.textContent = '手动发起授权';
  // 跳转目标仅限飞书官方授权端点（白名单校验，防任意重定向）；a.click 标准导航
  const gotoAuth = () => {
    if (typeof url !== 'string' || !url.startsWith('https://accounts.feishu.cn/open-apis/authen/v1/authorize')) return;
    const a = document.createElement('a');
    a.href = url;
    document.body.appendChild(a);
    a.click();
    a.remove();
  };
  b.onclick = gotoAuth;
  box.appendChild(b);
  setTimeout(gotoAuth, 600);
}
</script></body></html>`;
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.send(html);
});

// _tmp 自动换码端点：页面拿到授权码后自动 POST 到这里，结果落日志
router.post('/feishu-login-test/exchange', async (req, res) => {
  const code = String(req.body?.code || '');
  const out = { ok: false };
  try {
    // 走模型层以支持双驱动（原写法直连 mongoose.connection.db，PG 模式下会崩）
    const FeishuAppModel = (await import('../models/FeishuApp.mjs')).default;
    const app = await FeishuAppModel.findOne({ appId: 'cli_aa5af0cc89f81ccf' }).select('+appSecret').lean();
    if (!app?.appSecret) { out.error = 'no_app_secret'; return res.json(out); }
    const REDIRECT_URI = 'https://hotelclaw.zhuojing.cc/api/auth/feishu-login-test';
    let uat = null;
    for (const [endpoint, ver] of [
      ['https://accounts.feishu.cn/oauth/v3/token', 'v3'],
      ['https://open.feishu.cn/open-apis/authen/v2/oauth/token', 'v2'],
    ]) {
      const r = await fetch(endpoint, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          client_id: 'cli_aa5af0cc89f81ccf', client_secret: app.appSecret,
          grant_type: 'authorization_code', code, redirect_uri: REDIRECT_URI,
        }),
      });
      const body = await r.json().catch(() => ({}));
      console.log(`[feishu-login-probe] ${ver} HTTP ${r.status}`, JSON.stringify(body).slice(0, 400));
      if (body?.access_token) { uat = body; break; }
      if (r.status === 400 || body?.error === 'invalid_grant') break;
    }
    if (!uat) { out.error = 'exchange_failed'; return res.json(out); }
    const ui = await fetch('https://open.feishu.cn/open-apis/authen/v1/user_info', {
      headers: { Authorization: `Bearer ${uat.access_token}` },
    }).then((r) => r.json());
    console.log('[feishu-login-probe] user_info', JSON.stringify(ui?.data || { code: ui.code, msg: ui.msg }).slice(0, 400));
    out.ok = true;
    out.open_id = ui?.data?.open_id;
    out.name = ui?.data?.name;
    out.user_id = ui?.data?.user_id;
    return res.json(out);
  } catch (e) {
    console.log('[feishu-login-probe] error', e?.message);
    out.error = e?.message || 'unknown';
    return res.json(out);
  }
});

export default router;
