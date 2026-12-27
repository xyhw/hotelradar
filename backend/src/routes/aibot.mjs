// src/routes/aibot.mjs - 智能机器人(集团级凭证) + 群绑定(一店一群)管理
// 机器人凭证覆盖整个账号旗下的酒店;绑定把「一家酒店」对应到「一个企微群」。
// 注意:本进程(backend)不持有长连接(同一机器人只允许一条长连接,归 aibot 守护进程),
//       因此这里只写库,守护进程通过周期性 syncBots 感知并建连。
import { Router } from 'express';
import mongoose from 'mongoose';

import { authenticate } from '../middleware/auth.mjs';
import AibotBot from '../models/AibotBot.mjs';
import AibotBinding from '../models/AibotBinding.mjs';
import MonitorList from '../models/MonitorList.mjs';
import User from '../models/User.mjs';
import UserGroup from '../models/UserGroup.mjs';
import AibotIdentity from '../models/AibotIdentity.mjs';
import { generateBindingCode, hashBindingCode, BINDING_CODE_TTL_MS } from '../aibot/bindingCode.mjs';
import { normalizeWecomBotKey, maskWecomBotKey, sendGroupBindingTestMessage } from '../services/wecomBotService.mjs';
import { getUserEntitlements } from '../services/entitlements.mjs';

const router = Router();

// botId 脱敏:首 4 尾 4,中间省略
export function maskBotId(botId) {
  const s = String(botId || '');
  if (s.length <= 10) return s ? `${s.slice(0, 2)}***` : '';
  return `${s.slice(0, 4)}…${s.slice(-4)}`;
}

// 机器人对外的安全视图(绝不吐 secret);shared/canManage 供前端控制操作可见性;
// groupName 标明该机器人归属的机器人分组(若已分配)
function formatBot(bot, viewer, groupName = '') {
  const shared = Boolean(bot.shared);
  const isOwner = viewer ? String(bot.userId) === String(viewer._id) : true;
  const isAdminUser = viewer ? ['admin', 'super_admin'].includes(String(viewer.role || '')) : false;
  return {
    id: String(bot._id),
    label: bot.label || '',
    botIdMasked: maskBotId(bot.botId),
    shareLink: bot.shareLink || '',
    status: bot.status,
    shared,
    groupName: groupName || '',
    canManage: isOwner || isAdminUser,
    lastConnectedAt: bot.lastConnectedAt || null,
    lastError: bot.lastError || '',
    createdAt: bot.createdAt || null,
  };
}

// 可见机器人查询:自己的 + 全站共享(存量兼容) + 分配给所属组的
async function visibleBotFilter(userId) {
  const myGroups = await UserGroup.find({ userIds: userId }).select('botRef').lean();
  const groupBotIds = myGroups.map((g) => g.botRef).filter(Boolean);
  return {
    $or: [
      { userId },
      { shared: true },
      ...(groupBotIds.length ? [{ _id: { $in: groupBotIds } }] : []),
    ],
  };
}

// 可交互机器人判定（与「可见」区分开）：
//   R1 自有且 active
//   R2 所属组织组（UserGroup.userIds 含该用户）引用的 botRef 且 active
//   R3 shared 且 active —— 仅当 R1/R2 都没有任何可用时兜底
// 返回按 R1 > R2 > R3 排序的 lean 文档数组；全系统（绑定/配对/指令）共用此判定。
// 与 visibleBotFilter 的区别：「可见」只为 UI 展示（含全量 shared），
// 「可交互」决定能否真的用它收发消息，因此必须收紧——shared 不得盖过自有，
// 否则有自有机器人的用户会被诱导绑定到共享机器人（消息串组织）。
export async function interactableBotsFor(user) {
  const userId = user?._id;
  if (!userId) return [];

  // R1：自有 active
  const own = await AibotBot.find({ userId, status: 'active' }).sort({ createdAt: 1 }).lean();

  // R2：所属组织组引用的 botRef（排除自己的，避免与 R1 重复）
  const groups = await UserGroup.find({ userIds: userId }).select('botRef').lean();
  const groupBotIds = groups.map((g) => g.botRef).filter(Boolean);
  const groupBots = groupBotIds.length
    ? await AibotBot.find({ _id: { $in: groupBotIds }, status: 'active', userId: { $ne: userId } })
        .sort({ createdAt: 1 })
        .lean()
    : [];

  // R1 与 R2 是「优先级」关系（R1 排前，自动选机取第一台），不是互斥：
  // 组机器人本就该给组内成员共用。互斥只体现在 R3 —— shared 仅在二者皆空时兜底。
  if (own.length || groupBots.length) return [...own, ...groupBots];

  // R3：仅当自身与组织组都没有可用时，shared 才兜底
  return AibotBot.find({ shared: true, status: 'active' }).sort({ createdAt: 1 }).lean();
}

// 批量为机器人列表附带 groupName
async function attachGroupNames(bots) {
  const botIds = bots.map((b) => b._id);
  const groups = botIds.length ? await UserGroup.find({ botRef: { $in: botIds } }).select('botRef name').lean() : [];
  const map = new Map(groups.map((g) => [String(g.botRef), g.name]));
  return map;
}

// 绑定视图(口令只以哈希入库,这里只给「是否还有有效口令」)
function formatBinding(binding) {
  if (!binding) return null;
  const codeExpireAt = binding.bindingCodeExpireAt || null;
  const codeAlive = Boolean(codeExpireAt) && new Date(codeExpireAt).getTime() > Date.now();
  return {
    id: String(binding._id),
    hotelId: binding.hotelId,
    hotelName: binding.hotelName || '',
    status: binding.status,
    chatid: binding.chatid || '',
    webhookKeyBound: Boolean(binding.webhookKey),
    webhookKeyMasked: maskWecomBotKey(binding.webhookKey),
    alertMode: binding.alertMode || null,
    codeAlive,
    codeExpireAt: codeAlive ? codeExpireAt : null,
    activatedAt: binding.activatedAt || null,
    lastMsgAt: binding.lastMsgAt || null,
    lastError: binding.lastError || '',
  };
}

// 校验酒店归属:必须在该账号的监控列表里
async function assertOwnedHotel(userId, hotelId) {
  const row = await MonitorList.findOne({ userId, hotelId }).lean();
  return row || null;
}

// ---- 机器人凭证 ----

router.get('/bots', authenticate, async (req, res, next) => {
  try {
    // 自己的 + 组织共享的 + 所属组分配的
    const filter = await visibleBotFilter(req.user._id);
    const bots = await AibotBot.find(filter).sort({ shared: 1, createdAt: 1 });
    const groupMap = await attachGroupNames(bots);
    res.json({ bots: bots.map((b) => formatBot(b, req.user, groupMap.get(String(b._id)))) });
  } catch (err) {
    next(err);
  }
});

router.post('/bots', authenticate, async (req, res, next) => {
  try {
    const { botId, botSecret, label, shareLink, shared } = req.body || {};
    const botLabel = String(label || '').trim();
    if (!botLabel) return res.status(400).json({ error: '请填写机器人名称' });
    const id = String(botId || '').trim();
    const secret = String(botSecret || '').trim();
    if (!id) return res.status(400).json({ error: '请填写机器人 BotID' });
    if (!secret) return res.status(400).json({ error: '请填写机器人 Secret' });

    // 组织共享机器人仅超管可建
    const wantShared = Boolean(shared);
    const isAdminUser = ['admin', 'super_admin'].includes(String(req.user.role || ''));
    if (wantShared && !isAdminUser) {
      return res.status(403).json({ error: '仅管理员可创建组织共享机器人' });
    }

    // botId 全局唯一:同一凭证全系统只登记一条(防两账号同凭证双连接互踢)
    const dup = await AibotBot.findOne({ botId: id });
    if (dup) {
      if (String(dup.userId) === String(req.user._id)) {
        return res.status(409).json({ error: '该机器人已添加,勿重复添加' });
      }
      return res.status(409).json({
        error: dup.shared
          ? '该机器人已是组织共享机器人,可直接使用,无需重复添加'
          : '该机器人已被其他账号添加,一个 BotID 只能登记一次',
      });
    }

    // B2 套餐门控：自建机器人数量上限（组织共享机器人不受此限）
    const planDef = await getUserEntitlements(req.user);
    const ownBotCount = await AibotBot.countDocuments({ userId: req.user._id, shared: { $ne: true } });
    if (ownBotCount >= Math.max(0, Number(planDef.wecomBotLimit ?? 0))) {
      return res.status(403).json({ error: '自建机器人数量已达当前套餐上限，可升级套餐或使用组织共享机器人', code: 'wecom_bot_limit_reached' });
    }

    const bot = await AibotBot.create({
      userId: req.user._id,
      botId: id,
      botSecret: secret,
      label: botLabel,
      shareLink: String(shareLink || '').trim(),
      shared: wantShared,
      status: 'active',
    });
    res.status(201).json({ bot: formatBot(bot, req.user) });
  } catch (err) {
    if (err?.code === 11000) return res.status(409).json({ error: '该机器人已被添加(并发登记)' });
    next(err);
  }
});

router.patch('/bots/:id', authenticate, async (req, res, next) => {
  try {
    const bot = await AibotBot.findOne({ _id: req.params.id }).select('+botSecret');
    if (!bot) return res.status(404).json({ error: '机器人不存在' });
    // 权限:自己的机器人;组织共享机器人仅创建者/超管可改
    const isOwner = String(bot.userId) === String(req.user._id);
    const isAdminUser = ['admin', 'super_admin'].includes(String(req.user.role || ''));
    if (!isOwner && !(bot.shared && isAdminUser)) {
      return res.status(403).json({ error: '无权修改该机器人' });
    }
    const { botSecret, label, shareLink, shared } = req.body || {};
    const update = {};
    if (botSecret !== undefined) {
      const secret = String(botSecret || '').trim();
      if (!secret) return res.status(400).json({ error: 'Secret 不能为空' });
      update.botSecret = secret;
      update.status = 'active'; // 换 secret 视为重新启用
      update.lastError = '';
    }
    if (label !== undefined) {
      const botLabel = String(label || '').trim();
      if (!botLabel) return res.status(400).json({ error: '机器人名称不能为空' });
      update.label = botLabel;
    }
    if (shareLink !== undefined) update.shareLink = String(shareLink || '').trim();
    if (shared !== undefined) {
      if (!isAdminUser) return res.status(403).json({ error: '仅管理员可调整共享状态' });
      update.shared = Boolean(shared);
    }
    if (Object.keys(update).length) {
      await AibotBot.updateOne({ _id: bot._id }, { $set: update });
    }
    const fresh = await AibotBot.findById(bot._id);
    res.json({ bot: formatBot(fresh, req.user) });
  } catch (err) {
    next(err);
  }
});

router.delete('/bots/:id', authenticate, async (req, res, next) => {
  try {
    const bot = await AibotBot.findOne({ _id: req.params.id });
    if (!bot) return res.status(404).json({ error: '机器人不存在' });
    const isOwner = String(bot.userId) === String(req.user._id);
    const isAdminUser = ['admin', 'super_admin'].includes(String(req.user.role || ''));
    if (!isOwner && !(bot.shared && isAdminUser)) {
      return res.status(403).json({ error: '无权删除该机器人' });
    }
    // 有群绑定在用时不允删(共享机器人可能服务多账号,全系统计数),避免告警静默丢失
    const used = await AibotBinding.countDocuments({ botRef: bot._id });
    if (used > 0) {
      return res.status(409).json({ error: `还有 ${used} 个酒店通知绑定在使用该机器人,请先解绑` });
    }
    await AibotBot.deleteOne({ _id: bot._id });
    res.json({ ok: true });
  } catch (err) {
    next(err);
  }
});

// ---- 群绑定(一店一群) ----

// 返回「我的酒店 × 绑定状态」合并列表,UI 直接渲染
router.get('/bindings', authenticate, async (req, res, next) => {
  try {
    const hotels = await MonitorList.find({ userId: req.user._id, role: { $ne: 'competitor' } }).sort({ addedAt: 1 }).lean();
    const bindings = await AibotBinding.find({ userId: req.user._id }).select('+webhookKey');
      const bindingBots = await AibotBot.find({ _id: { $in: bindings.map((b) => b.botRef).filter(Boolean) } }).select('_id label').lean();
      const bindingBotLabels = new Map(bindingBots.map((bot) => [String(bot._id), bot.label || '']));
      const byHotel = new Map(bindings.map((b) => [b.hotelId, b]));
      const rows = hotels.map((h) => {
        const binding = byHotel.get(h.hotelId);
        return {
          hotelId: h.hotelId,
          hotelName: h.name || h.hotelId,
          isActive: h.isActive !== false,
          binding: binding ? { ...formatBinding(binding), botLabel: bindingBotLabels.get(String(binding.botRef)) || '' } : null,
        };
      });
    const filter = await visibleBotFilter(req.user._id);
    const bots = await AibotBot.find(filter).sort({ shared: 1, createdAt: 1 });
    const groupMap = await attachGroupNames(bots);
    res.json({
      hotels: rows,
      bots: bots.map((b) => formatBot(b, req.user, groupMap.get(String(b._id)))),
      hasSharedBot: bots.some((b) => (b.shared || groupMap.has(String(b._id))) && b.status === 'active'),
    });
  } catch (err) {
    next(err);
  }
});

// 创建绑定:pending + 生成一次性口令
router.post('/bindings', authenticate, async (req, res, next) => {
  try {
    const { hotelId, webhookKey, botId } = req.body || {};
    const hid = String(hotelId || '').trim();
    if (!hid) return res.status(400).json({ error: '请选择要绑定通知群的酒店' });

    // B2 套餐门控：群消息通知为付费档权益，免费档不可新建群绑定
    const planDef = await getUserEntitlements(req.user);
    if (planDef.wecomGroupNotifyEnabled !== true) {
      return res.status(403).json({ error: '群消息通知为专业版及以上权益，升级后可绑定门店通知群', code: 'group_notify_not_enabled' });
    }

    const hotel = await assertOwnedHotel(req.user._id, hid);
    if (!hotel) return res.status(400).json({ error: '该酒店不在你的监控列表中' });

    const existing = await AibotBinding.findOne({ userId: req.user._id, hotelId: hid });
    if (existing) {
      return res.status(409).json({ error: '该酒店已配置通知群,请先解绑后再绑定' });
    }

    // 选定机器人：统一走可交互判定（R1 自有 > R2 组织组 > R3 shared 兜底）——
    // 显式指定必须落在可交互集合内，自动选机直接用排序后的第一台。
    const allowed = await interactableBotsFor(req.user);
    let bot = null;
    if (botId) {
      bot = allowed.find((b) => String(b._id) === String(botId));
      if (!bot) return res.status(400).json({ error: '指定的机器人不存在或无权交互' });
    } else {
      bot = allowed[0] || null;
    }
    if (!bot) {
      return res.status(400).json({ error: '暂无可用机器人:请先添加机器人,或联系管理员启用组织共享机器人' });
    }

    let normalizedKey = '';
    if (webhookKey !== undefined && String(webhookKey || '').trim()) {
      const { error, key } = normalizeWecomBotKey(webhookKey);
      if (error) return res.status(400).json({ error });
      normalizedKey = key;
    }

    const code = generateBindingCode();
    const binding = await AibotBinding.create({
      userId: req.user._id,
      hotelId: hid,
      hotelName: hotel.name || hid,
      botRef: bot._id,
      status: 'pending',
      webhookKey: normalizedKey,
      bindingCodeHash: hashBindingCode(code),
      bindingCodeExpireAt: new Date(Date.now() + BINDING_CODE_TTL_MS),
    });

      const boundBot = await AibotBot.findById(bot._id).select('_id label').lean();
      const bindingView = formatBinding(await AibotBinding.findById(binding._id).select('+webhookKey'));
      bindingView.botLabel = boundBot?.label || '';
      res.status(201).json({
        binding: bindingView,
        code,
        expireAt: binding.bindingCodeExpireAt,
        guide: `把机器人拉进本店群,在群里发送:@${bindingView.botLabel || '机器人'} 绑定 ${code}`,
      });
  } catch (err) {
    next(err);
  }
});

// 重新生成口令(仅 pending;已激活的群不需要口令)
router.post('/bindings/:id/code', authenticate, async (req, res, next) => {
  try {
    const binding = await AibotBinding.findOne({ _id: req.params.id, userId: req.user._id }).select('+webhookKey');
    if (!binding) return res.status(404).json({ error: '绑定不存在' });
    if (binding.status === 'active') {
      return res.status(400).json({ error: '该群已激活,无需口令;如需换群请先解绑' });
    }
    const code = generateBindingCode();
    await AibotBinding.updateOne(
      { _id: binding._id },
      {
        $set: {
          bindingCodeHash: hashBindingCode(code),
          bindingCodeExpireAt: new Date(Date.now() + BINDING_CODE_TTL_MS),
        },
      },
    );
    const fresh = await AibotBinding.findById(binding._id).select('+webhookKey');
    const bot = binding.botRef ? await AibotBot.findById(binding.botRef).select('label').lean() : null;
    const bindingView = formatBinding(fresh);
    bindingView.botLabel = bot?.label || '';
    res.json({
      binding: bindingView,
      code,
      expireAt: fresh.bindingCodeExpireAt,
      guide: `把机器人拉进本店群,在群里发送:@${bindingView.botLabel || '机器人'} 绑定 ${code}`,
    });
  } catch (err) {
    next(err);
  }
});

// 设置单店告警策略:null 跟随全局,private 仅私聊,both 门店群+私聊。
router.patch('/bindings/:id/alert-mode', authenticate, async (req, res, next) => {
  try {
    const binding = await AibotBinding.findOne({ _id: req.params.id, userId: req.user._id });
    if (!binding) return res.status(404).json({ error: '绑定不存在' });
    const mode = req.body?.mode;
    if (mode !== null && !['private', 'both'].includes(mode)) {
      return res.status(400).json({ error: 'mode 仅支持 private / both 或 null' });
    }
    // B2 套餐门控：免费档不可切换 both（强制私聊）
    if (mode === 'both') {
      const planDef = await getUserEntitlements(req.user);
      if (planDef.wecomGroupNotifyEnabled !== true) {
        return res.status(403).json({ error: '群消息通知为专业版及以上权益', code: 'group_notify_not_enabled' });
      }
    }
    await AibotBinding.updateOne({ _id: binding._id }, { $set: { alertMode: mode } });
    res.json({ ok: true, alertMode: mode });
  } catch (err) {
    next(err);
  }
});

// 设置/清除该绑定的群 webhook key(企微「消息推送」机器人:群通知通道,支持@手机号)
// 传空串=清除。支持贴完整 webhook 地址或只贴 36 位 key。
router.patch('/bindings/:id/webhook', authenticate, async (req, res, next) => {
  try {
    const binding = await AibotBinding.findOne({ _id: req.params.id, userId: req.user._id });
    if (!binding) return res.status(404).json({ error: '绑定不存在' });
    const raw = String(req.body?.webhookKey || '').trim();
    if (!raw) {
      await AibotBinding.updateOne({ _id: binding._id }, { $set: { webhookKey: '' } });
    } else {
      const { error, key } = normalizeWecomBotKey(raw);
      if (error) return res.status(400).json({ error });
      // 换 key 视为通道修复,清掉上次推送失败留下的红字
      await AibotBinding.updateOne({ _id: binding._id }, { $set: { webhookKey: key, lastError: '' } });
    }
    const fresh = await AibotBinding.findById(binding._id).select('+webhookKey');
    res.json({ binding: formatBinding(fresh) });
  } catch (err) {
    next(err);
  }
});

// 连通性自验证:立刻向该绑定群发一条测试消息,群内亲见即说明通道打通。
// 与用户级 /me/wecom-bot/test 同思路,但带门店名方便群里辨识。
router.post('/bindings/:id/webhook/test', authenticate, async (req, res, next) => {
  try {
    const binding = await AibotBinding.findOne({ _id: req.params.id, userId: req.user._id }).select('+webhookKey');
    if (!binding) return res.status(404).json({ error: '绑定不存在' });
    if (!binding.webhookKey) return res.status(400).json({ error: '尚未配置群 Webhook,请先粘贴地址或 Key 并保存' });
    const bot = binding.botRef ? await AibotBot.findById(binding.botRef).select('label').lean() : null;
    const result = await sendGroupBindingTestMessage(binding.webhookKey, {
      hotelName: binding.hotelName || '',
      botLabel: bot?.label || '',
    });
    if (result.success) return res.json({ ok: true, message: '测试消息已发送,请到群里查看' });
    res.status(502).json({
      error: result.errorType === 'invalid_key' ? 'Webhook 已失效,请在群里重新复制「消息推送」地址' : result.error || '发送失败',
      errorType: result.errorType,
    });
  } catch (err) {
    next(err);
  }
});

// 解绑(删除绑定);群内机器人随之失去该店上下文
router.delete('/bindings/:id', authenticate, async (req, res, next) => {
  try {
    const binding = await AibotBinding.findOne({ _id: req.params.id, userId: req.user._id });
    if (!binding) return res.status(404).json({ error: '绑定不存在' });
    await AibotBinding.deleteOne({ _id: binding._id });
    res.json({ ok: true });
  } catch (err) {
    next(err);
  }
});

// 告警通知模式：供 H5 与单聊指令共享的用户级默认设置。
router.get('/alert-mode', authenticate, async (req, res) => {
  res.json({ mode: req.user.alertPushMode === 'both' || req.user.alertPushMode === 'group' ? 'both' : 'private' });
});

router.patch('/alert-mode', authenticate, async (req, res, next) => {
  try {
    const { mode } = req.body || {};
    if (!['private', 'both'].includes(mode)) return res.status(400).json({ error: 'mode 仅支持 private / both' });
    // B2 套餐门控：免费档告警通知锁定私聊
    if (mode === 'both') {
      const planDef = await getUserEntitlements(req.user);
      if (planDef.wecomGroupNotifyEnabled !== true) {
        return res.status(403).json({ error: '群消息通知为专业版及以上权益', code: 'group_notify_not_enabled' });
      }
    }
    await User.updateOne({ _id: req.user._id }, { $set: { alertPushMode: mode } });
    res.json({ ok: true, mode });
  } catch (err) {
    next(err);
  }
});

// 当前用户可交互机器人安全视图（企微机器人 + 飞书对外共享机器人）
router.get('/identity/bots', authenticate, async (req, res, next) => {
  try {
    const allowed = await interactableBotsFor(req.user);
    const wecomBots = allowed.map((bot) => ({
      ...formatBot(bot, req.user),
      platform: 'wecom',
    }));

    // 追加活跃的飞书应用（对外共享机器人）
    const FeishuApp = (await import('../models/FeishuApp.mjs')).default;
    const feishuApps = await FeishuApp.find({ status: 'active' }).select('appId name status createdAt').lean();
    const feishuBots = feishuApps.map((app) => ({
      id: String(app._id),
      botId: app.appId,
      label: app.name,
      platform: 'feishu',
      status: app.status,
      // 官方 Applink 协议：客户端唤起机器人会话
      applink: `https://applink.feishu.cn/client/bot/open?appId=${encodeURIComponent(app.appId)}`,
    }));

    res.json({ bots: [...wecomBots, ...feishuBots] });
  } catch (err) {
    next(err);
  }
});

// 生成配对口令：用户在 H5 生成，在企微或飞书私聊机器人时发送。
router.post('/identity/code', authenticate, async (req, res, next) => {
  try {
    const platform = req.body?.platform === 'feishu' ? 'feishu' : 'wecom';

    let targetRef = null;
    let feishuApp = null;
    let wecomBot = null;

    if (platform === 'feishu') {
      const FeishuApp = (await import('../models/FeishuApp.mjs')).default;
      const requestedId = req.body?.id || req.body?.appId;
      const isObjectId = mongoose.Types.ObjectId.isValid(requestedId);
      feishuApp = requestedId
        ? await FeishuApp.findOne({
            $or: isObjectId ? [{ _id: requestedId }, { appId: requestedId }] : [{ appId: requestedId }],
            status: 'active',
          }).lean()
        : await FeishuApp.findOne({ status: 'active' }).lean();

      if (!feishuApp) {
        return res.status(404).json({ error: '暂无可用的飞书机器人，请先在后台配置飞书应用' });
      }
      targetRef = feishuApp._id;
    } else {
      const allowed = await interactableBotsFor(req.user);
      if (!allowed.length) return res.status(400).json({ error: '暂无可用的企微机器人，请先添加或联系管理员' });

      const requestedId = req.body?.id || req.body?.botId;
      wecomBot = requestedId
        ? allowed.find((item) => String(item._id) === String(requestedId)
            || String(item.botId) === String(requestedId))
        : allowed[0];
      if (!wecomBot) return res.status(404).json({ error: '指定的企微机器人不存在或无权交互' });
      targetRef = wecomBot._id;
    }

    const code = generateBindingCode();
    const hash = hashBindingCode(code);
    const expireAt = new Date(Date.now() + BINDING_CODE_TTL_MS);

    if (platform === 'feishu') {
      const existing = await AibotIdentity.findOne({
        userId: req.user._id,
        platform: 'feishu',
        feishuAppRef: targetRef,
      }).select('+identityCodeHash +identityCodeExpireAt');

      if (existing?.status === 'active') {
        return res.status(409).json({ error: '你的飞书账号已配对，如需更换请先解绑' });
      }
      if (existing) {
        await AibotIdentity.updateOne(
          { _id: existing._id },
          { $set: { identityCodeHash: hash, identityCodeExpireAt: expireAt } },
        );
      } else {
        await AibotIdentity.create({
          userId: req.user._id,
          platform: 'feishu',
          feishuAppRef: targetRef,
          status: 'pending',
          identityCodeHash: hash,
          identityCodeExpireAt: expireAt,
        });
      }
      return res.json({
        code,
        expireAt,
        platform: 'feishu',
        applink: `https://applink.feishu.cn/client/bot/open?appId=${encodeURIComponent(feishuApp.appId)}`,
      });
    }

    // 企微逻辑保持 100% 原始契约
    const existing = await AibotIdentity.findOne({ userId: req.user._id, botRef: targetRef, platform: 'wecom' })
      .select('+identityCodeHash +identityCodeExpireAt');
    if (existing?.status === 'active') {
      return res.status(409).json({ error: '你的企微账号已配对，如需更换请先解绑' });
    }
    if (existing) {
      await AibotIdentity.updateOne(
        { _id: existing._id },
        { $set: { identityCodeHash: hash, identityCodeExpireAt: expireAt } },
      );
    } else {
      await AibotIdentity.create({
        userId: req.user._id,
        platform: 'wecom',
        botRef: targetRef,
        wecomUserid: '',
        status: 'pending',
        identityCodeHash: hash,
        identityCodeExpireAt: expireAt,
      });
    }
    res.json({ code, expireAt, platform: 'wecom' });
  } catch (err) {
    next(err);
  }
});

// 查看本人已配对身份（企微 + 飞书）
router.get('/identities', authenticate, async (req, res, next) => {
  try {
    const list = await AibotIdentity.find({ userId: req.user._id }).sort({ createdAt: -1 });
    res.json({
      identities: list.map((i) => ({
        id: String(i._id),
        platform: i.platform || 'wecom',
        botRef: String(i.botRef || ''),
        feishuAppRef: String(i.feishuAppRef || ''),
        wecomUserid: i.wecomUserid || '',
        feishuOpenId: i.feishuOpenId || '',
        label: i.label || '',
        status: i.status,
        boundAt: i.boundAt,
      })),
    });
  } catch (err) {
    next(err);
  }
});

// 解绑身份
router.delete('/identities/:id', authenticate, async (req, res, next) => {
  try {
    const r = await AibotIdentity.deleteOne({ _id: req.params.id, userId: req.user._id });
    if (!r.deletedCount) return res.status(404).json({ error: '身份不存在' });
    res.json({ ok: true });
  } catch (err) {
    next(err);
  }
});

export default router;
