// src/services/ctripSessionService.mjs — 携程 per-user 登录态服务（T4）
// 设计文档: docs/superpowers/specs/2026-10-08-ctrip-provider-design.md §6/§9-T4
//
// 采集原则（用户明确）：哪个用户扫码登录，就用哪个用户的 cookie 采集 TA 绑定的酒店。
//   - resolveCtripProfileDirForUser：采集前解析「该用户该用哪个 profile」，绝不拿别人的 profile 兜底；
//   - handleCtripLoginExpired：采集探出登录墙/无会话 → 机器人私聊通知失效 → 立即自动进入重绑流程
//     （推新二维码 → 扫码成功机器人反馈 ✅ → 登录态落库 active）；
//   - 防轰炸：同一用户 30min 窗口内不重复推二维码（lastNotifyAt）；
//   - 单飞：同一用户同一时刻最多一个重绑流程（_rebindGuard 同步占位，await 间隙也挡得住）。
//
// 分层约束：本文件是 lib（无 DB）与 models 之间唯一的粘合层；scraper.mjs 动态 import 本模块，
// CLI 脚本（无 mongoose 连接）由 dbReady 兜底走系统 profile，不缓冲。
import fs from 'node:fs';
import mongoose from 'mongoose';

import CtripSession from '../models/CtripSession.mjs';
import SystemConfig from '../models/SystemConfig.mjs';
import AibotIdentity from '../models/AibotIdentity.mjs';
import AibotBot from '../models/AibotBot.mjs';
import FeishuApp from '../models/FeishuApp.mjs';
import { sendAibotUserMsg, sendAibotUserImageMsg } from '../aibot/outbound.mjs';
import { sendFeishuUserMarkdown, sendFeishuUserImage } from '../feishu/outbound.mjs';
import {
  CTRIP_PROFILE_DIR,
  ctripProfileDirForUser,
  runCtripLoginFlow,
} from '../lib/ctrip-session.mjs';
import { closeCtripBrowser } from '../lib/ctrip-browser.mjs';

// ---- 常量 ----
// 防二维码轰炸窗口：失效通知+二维码推送后，30min 内同用户不重复推
export const CTRIP_NOTIFY_SPAM_WINDOW_MS = 30 * 60_000;
// 自动重绑的扫码等待窗口（与后台一键登录入口一致：7 分钟）
export const CTRIP_REBIND_LOGIN_TIMEOUT_MS = 420_000;

// 同步占位守卫：uid → true。handleCtripLoginExpired 入口同步 set，
// 重绑流程真正结束后才 release → await 间隙里的重复触发一律挡在入口。
const _rebindGuard = new Set();

export function isCtripRebindRunning(userId) {
  return _rebindGuard.has(String(userId ?? ''));
}

// ---- 工具 ----
// 系统 profile 目录是否有内容（T1 遗留登录态存在的判据）
function systemProfileDirHasContent(dir = CTRIP_PROFILE_DIR) {
  try {
    return fs.readdirSync(dir).length > 0;
  } catch {
    return false;
  }
}

// 生产默认私聊目标解析（与 routes/admin/ctrip.mjs 的 resolvePushTarget 镜像）。
// 2026-10-23 双平台化：按最新 active 身份分发——飞书身份（feishuAppRef+feishuOpenId）→
// { platform:'feishu', appId, openId }；企微身份（botRef+wecomUserid）→ { platform:'wecom', botId, wecomUserid }。
// 修复漏洞：此前只认企微字段，飞书用户携程登录失效时二维码/通知全部静默丢失。
export async function resolveCtripPushTarget(userId, deps = {}) {
  if (!userId) return null;
  const identityModel = deps.identityModel || AibotIdentity;
  const botModel = deps.botModel || AibotBot;
  const feishuAppModel = deps.feishuAppModel || FeishuApp;
  const ident = await identityModel.findOne({ userId, status: 'active' })
    .sort({ boundAt: -1 })
    .select('platform botRef wecomUserid label feishuAppRef feishuOpenId')
    .lean();
  if (!ident) return null;

  if (ident.platform === 'feishu') {
    const app = await feishuAppModel.findById(ident.feishuAppRef).select('appId').lean().catch(() => null);
    if (!app?.appId || !ident.feishuOpenId) return null;
    return {
      identityId: String(ident._id),
      userId: String(userId),
      platform: 'feishu',
      appId: app.appId,
      openId: ident.feishuOpenId,
      label: ident.label || '',
    };
  }

  const bot = await botModel.findById(ident.botRef).select('botId').lean().catch(() => null);
  if (!bot?.botId) return null;
  return {
    identityId: String(ident._id),
    userId: String(userId),
    platform: 'wecom',
    botId: bot.botId, // 内部字段，绝不打日志/回显明文
    wecomUserid: ident.wecomUserid || '',
    label: ident.label || '',
  };
}

// 生产默认私聊文本推送（按 target.platform 分发；outbound 返回 {ok,error} → 统一转 {success,error}）
// 供重绑流程与用户自助绑定路由复用（T7）
export async function sendCtripPrivateText(target, content, deps = {}) {
  let r;
  if (target?.platform === 'feishu') {
    const send = deps.sendFeishuMarkdown || sendFeishuUserMarkdown;
    r = await send({ appId: target.appId, openId: target.openId }, { content });
  } else {
    const send = deps.sendWecomMsg || sendAibotUserMsg;
    r = await send(
      { botId: target.botId, userid: target.wecomUserid },
      { content },
    );
  }
  return r.ok ? { success: true } : { success: false, error: r.error };
}

// 生产默认私聊图片推送（同上约定；二维码经飞书 im/v1/images 上传后发送）
export async function sendCtripPrivateImage(target, buffer, deps = {}) {
  let r;
  if (target?.platform === 'feishu') {
    const send = deps.sendFeishuImage || sendFeishuUserImage;
    r = await send(
      { appId: target.appId, openId: target.openId },
      { imageBase64: buffer.toString('base64') },
    );
  } else {
    const send = deps.sendWecomImage || sendAibotUserImageMsg;
    r = await send(
      { botId: target.botId, userid: target.wecomUserid },
      { imageBase64: buffer.toString('base64') },
    );
  }
  return r.ok ? { success: true } : { success: false, error: r.error };
}

// ---- 全局登录流程互斥锁（T7） ----
// CloakBrowser free 版限单 session：全进程同一时刻只能有一个「登录/探测」浏览器实例。
// 三个入口共用：队列自动重绑（rebind）、管理后台登录（admin_login）、用户自助绑定/检测（user_bind/user_probe）。
// 模块态单例；PM2 fork 单进程语义下等价于全局。获取失败返回 null（调用方 409/skip）。
let _loginFlowLock = null;

export function getCtripLoginFlowLock() {
  return _loginFlowLock ? { ..._loginFlowLock } : null;
}

// 返回 release() 或 null（锁被占）；release 幂等
export function acquireCtripLoginLock({ userId = '', kind = 'login' } = {}) {
  if (_loginFlowLock) return null;
  _loginFlowLock = {
    userId: String(userId || ''),
    kind: String(kind || 'login'),
    at: Date.now(),
  };
  let released = false;
  return () => {
    if (released) return;
    released = true;
    _loginFlowLock = null;
  };
}

// ---- profile 解析（采集前门禁） ----
// 返回三态：
//   { profileDir }                        → 可采集，用该 profile
//   { code: 'CTRIP_LOGIN_WALL', reason }  → 会话存在但不可用（expired/rebinding），fail-fast 不起浏览器
//   { code: 'CTRIP_NO_SESSION', reason }  → 该用户从未绑定过，fail-fast
// 规则（按序）：
//   ① 无 userId（脚本/搜索/探测）或 DB 未连接（CLI 单机）→ 系统 profile 兜底
//   ② CtripSession 记录 status='active' → record.profileDir（空则 per-user 目录推导）
//   ③ 记录 status='expired'/'rebinding' → fail-fast（绝不拿别人 profile 兜底）
//   ④ 无记录但该用户是 SystemConfig ctrip.pushUserId（系统 profile 归属人）且系统 profile 非空
//     → 懒 upsert 认领记录后用系统 profile（T1 兼容：系统 profile 本就是该管理员扫码所得）
//   ⑤ 其余 → CTRIP_NO_SESSION
export async function resolveCtripProfileDirForUser(userId, deps = {}) {
  const sessionModel = deps.sessionModel || CtripSession;
  const systemConfigModel = deps.systemConfigModel || SystemConfig;
  // PG 模式下 mongoose.connection 恒为 0，需按驱动判断可用性
  const dbReady = deps.dbReady || (() => {
    const usePg = String(process.env.DB_DRIVER || 'mongo').toLowerCase() === 'postgres' && !!process.env.PG_URL;
    return usePg ? true : mongoose.connection?.readyState === 1;
  });
  const profileExists = deps.profileExists || systemProfileDirHasContent;

  const uid = String(userId ?? '').trim();
  // ① 无用户上下文 / 无 DB（CLI）→ 系统 profile（搜索/探测/CLI 兜底）
  if (!uid || !dbReady()) {
    return { profileDir: CTRIP_PROFILE_DIR, system: true };
  }

  // ②/③ 已有会话记录：active 用之；expired/rebinding fail-fast
  const record = await sessionModel.findOne({ userId: uid }).lean().catch(() => null);
  if (record) {
    if (record.status === 'active') {
      const dir = String(record.profileDir || '').trim();
      return { profileDir: dir || ctripProfileDirForUser(uid) || CTRIP_PROFILE_DIR };
    }
    return {
      code: 'CTRIP_LOGIN_WALL',
      reason: `ctrip_session_${record.status}（${
        record.status === 'rebinding' ? '重绑流程进行中，请完成扫码' : '登录态已失效，等待重新扫码绑定'
      }）`,
      status: record.status,
    };
  }

  // ④ T1 遗留兼容：系统 profile 的归属人懒认领（profile 本就是 TA 扫码所得，属诚实迁移）
  const pushRow = await systemConfigModel
    .findOne({ key: 'ctrip.pushUserId' })
    .lean()
    .catch(() => null);
  if (String(pushRow?.value ?? '').trim() === uid && profileExists(CTRIP_PROFILE_DIR)) {
    await sessionModel
      .updateOne(
        { userId: uid },
        { $set: { profileDir: CTRIP_PROFILE_DIR, status: 'active', lastLoginAt: new Date() } },
        { upsert: true },
      )
      .catch(() => {}); // 认领失败不影响本次解析结果
    return { profileDir: CTRIP_PROFILE_DIR, legacy: true };
  }

  // ⑤ 未绑定
  return { code: 'CTRIP_NO_SESSION', reason: 'ctrip_no_session（该用户尚未完成携程扫码绑定）' };
}

// ---- P1-e：真实校验结果（调度入队会话门判据 + probe 权威判定展示） ----
// status=active 是扫码时的乐观值；lastVerified* 记录运行时采集实际探得的结果与时间。

// 会话是否可采集（调度入队门判据）
export function isCtripSessionActive(record) {
  return String(record?.status || '') === 'active';
}

// 记录一次真实采集校验结果（不 upsert：无会话行 = 未绑定，probe 按 unbound 展示，语义等价；
// 未绑定用户的 no_session 结果由 handleCtripLoginExpired 的 upsert 分支补写）
export async function recordCtripVerification(userId, result, deps = {}) {
  const sessionModel = deps.sessionModel || CtripSession;
  const uid = String(userId ?? '').trim();
  const normalized = ['ok', 'login_wall', 'no_session'].includes(result) ? result : '';
  if (!uid || !normalized) return null;
  const now = deps.now ? new Date(deps.now()) : new Date();
  const $set = { lastVerifiedAt: now, lastVerifiedResult: normalized };
  // 采集成功 → 可疑失败计数清零（网络抖动误报自愈）
  if (normalized === 'ok') $set.suspiciousFailCount = 0;
  try {
    return await sessionModel.findOneAndUpdate(
      { userId: uid },
      { $set },
      { new: true },
    );
  } catch (err) {
    console.error(`[ctrip-session] 校验结果落库失败(userId=${uid}):`, err?.message || err);
    return null;
  }
}

// ---- 会话状态落库 ----
// 给 admin 路由/重绑流程用的状态机写入口；返回写后的记录（失败返回 null，不抛）
export async function markCtripSessionStatus(userId, { status, profileDir, patch = {} } = {}, deps = {}) {
  const sessionModel = deps.sessionModel || CtripSession;
  const uid = String(userId ?? '').trim();
  if (!uid || !status) return null;
  const $set = { status, ...patch };
  if (profileDir) $set.profileDir = String(profileDir);
  try {
    return await sessionModel.findOneAndUpdate({ userId: uid }, { $set }, { upsert: true, new: true });
  } catch (err) {
    console.error(`[ctrip-session] 状态落库失败(userId=${uid}, status=${status}):`, err?.message || err);
    return null;
  }
}

// ---- 系统 profile 显式认领（T1→T4 一次性迁移 / E2E 用） ----
// 把既有系统 profile 归属到指定用户名下（诚实迁移：系统 profile 本就是该管理员扫码所得）
export async function claimLegacySystemProfile(userId, deps = {}) {
  const sessionModel = deps.sessionModel || CtripSession;
  const profileExists = deps.profileExists || systemProfileDirHasContent;
  const uid = String(userId ?? '').trim();
  if (!uid) return { ok: false, error: 'missing_user_id' };
  if (!profileExists(CTRIP_PROFILE_DIR)) {
    return { ok: false, error: 'system_profile_empty' };
  }
  try {
    const row = await sessionModel.findOneAndUpdate(
      { userId: uid },
      { $set: { profileDir: CTRIP_PROFILE_DIR, status: 'active', lastLoginAt: new Date() } },
      { upsert: true, new: true },
    );
    return { ok: true, session: { userId: uid, profileDir: row.profileDir, status: row.status } };
  } catch (err) {
    return { ok: false, error: err?.message || String(err) };
  }
}

// ---- 可疑失败计数 → 主动探测 → 确认才自动重绑（2026-10-28）----
// 背景：登录态失效时携程常表现为「房态接口 35s 不返回」（TIMEOUT）而非显式登录墙，
// authCode 为空 → 下方 handleCtripLoginExpired 永不触发（历史日志零触发实锤）。
// 策略：连续可疑失败达到阈值（默认 3）→ checkCtripLoginState 主动探测一次：
//   login_wall → 走 handleCtripLoginExpired（复用防轰炸/单飞/全局锁）；
//   logged_in → 计数清零（网络抖动不误伤）；采集成功（recordCtripVerification 'ok'）也清零。
// 阈值前的失败只计数，零额外成本；探测异常则保留计数下次重试。
export async function handleCtripSuspiciousFailure({ userId, hotelId, code: _code } = {}, deps = {}) {
  const uid = String(userId ?? '').trim();
  if (!uid) return { ok: false, skipped: 'no_user' };
  const sessionModel = deps.sessionModel || CtripSession;
  const threshold = Number(deps.suspiciousThreshold ?? 3);
  const probeLoginState = deps.probeLoginState; // 生产默认懒加载 checkCtripLoginState
  const handleLoginExpired = deps.handleLoginExpired; // 生产默认懒加载本模块 handleCtripLoginExpired

  try {
    // 会话状态为 rebinding/expired 时不再计数（重绑中/已标失效，解析器 fail-fast）。
    // 兼容写法：生产 mongoose 返回 query（有 .lean），测试桩可能直接返回对象/null。
    let record = null;
    try {
      const q = sessionModel.findOne({ userId: uid });
      record = await (typeof q?.lean === 'function' ? q.lean() : q);
    } catch {
      record = null;
    }
    if (record && record.status !== 'active') {
      return { ok: true, action: 'skipped_not_active' };
    }

    const updated = await sessionModel.findOneAndUpdate(
      { userId: uid },
      { $inc: { suspiciousFailCount: 1 } },
      { new: true, upsert: true },
    );
    const count = Number(updated?.suspiciousFailCount || 1);

    if (count < threshold) {
      return { ok: true, action: 'counted', count };
    }

    // 达阈值：主动探测登录态（真实起浏览器看门禁，不是猜）
    const probe = probeLoginState
      ? await probeLoginState({ userId: uid }).catch(() => null)
      : await (async () => {
          const { checkCtripLoginState } = await import('../lib/ctrip-session.mjs');
          return checkCtripLoginState({ userId: uid }).catch(() => null);
        })();

    if (!probe || probe.state !== 'login_wall') {
      if (probe && probe.state === 'logged_in') {
        // 登录态正常：网络抖动误报，清零
        await sessionModel
          .findOneAndUpdate({ userId: uid }, { $set: { suspiciousFailCount: 0 } }, { new: true })
          .catch(() => {});
        return { ok: true, action: 'probe_ok_reset' };
      }
      // 探测失败/状态不明：保留计数，下轮可疑失败再试
      console.warn(`[ctrip-session] 用户 ${uid} 连续 ${count} 次可疑失败，探测未确认登录墙（${probe?.state || 'probe_failed'}），计数保留`);
      return { ok: true, action: 'probe_error', count };
    }

    // 探测确认登录墙 → 记录权威结果并触发自动重绑（复用完整防护链）
    await recordCtripVerification(uid, 'login_wall', { sessionModel }).catch(() => {});
    const expired = handleLoginExpired
      ? await handleLoginExpired({ userId: uid, hotelId, code: 'CTRIP_LOGIN_WALL' })
      : await handleCtripLoginExpired({ userId: uid, hotelId, code: 'CTRIP_LOGIN_WALL' });
    return { ok: true, action: 'rebind_started', expired };
  } catch (err) {
    console.error(`[ctrip-session] 可疑失败处理异常(userId=${uid}):`, err?.message || err);
    return { ok: false, error: err?.message || String(err) };
  }
}

// ---- 失效处理入口（scrapeQueue 采集失败 hook，fire-and-forget 调用） ----
// 触发条件：采集探出 CTRIP_LOGIN_WALL（登录墙/会话失效）或 CTRIP_NO_SESSION（未绑定）
// 行为：① 私聊通知失效 → ② 立即自动进入重绑（推新二维码） → ③ 扫码成功机器人反馈 + 落库 active
// 防护：30min 防轰炸窗口 + 单飞守卫（同步占位）
// 返回 { ok, skipped?, rebind?, rebindPromise? }；rebindPromise 可 await（测试/观察用）
export async function handleCtripLoginExpired({ userId, hotelId, code } = {}, deps = {}) {
  const uid = String(userId ?? '').trim();
  if (!uid) return { ok: false, skipped: 'no_user' };
  if (_rebindGuard.has(uid)) return { ok: true, skipped: 'rebind_running' };
  _rebindGuard.add(uid); // 同步占位：await 间隙里的重复触发一律挡在入口
  const release = () => _rebindGuard.delete(uid);

  try {
    const sessionModel = deps.sessionModel || CtripSession;
    const now = deps.now || (() => Date.now());
    // P1-e：采集真实探出登录墙/无会话 → 记录权威校验结果（先于防轰炸窗口判定：本轮采集确实命中）
    const verifiedResult = String(code || '').toUpperCase() === 'CTRIP_NO_SESSION' ? 'no_session' : 'login_wall';
    await recordCtripVerification(uid, verifiedResult, { sessionModel, now }).catch(() => {});
    const spamWindowMs = Number(deps.spamWindowMs ?? CTRIP_NOTIFY_SPAM_WINDOW_MS);
    const resolvePushTarget = deps.resolvePushTarget || resolveCtripPushTarget;
    const acquireLock = deps.acquireLock || acquireCtripLoginLock;

    // 防轰炸窗口：上次失效通知后 30min 内不重复推二维码（状态已标 expired/rebinding，解析器会 fail-fast）
    const record = await sessionModel.findOne({ userId: uid }).lean().catch(() => null);
    const lastNotifyAt = record?.lastNotifyAt ? new Date(record.lastNotifyAt).getTime() : 0;
    if (lastNotifyAt && now() - lastNotifyAt < spamWindowMs) {
      release();
      return { ok: true, skipped: 'spam_window' };
    }

    // 私聊推送目标（无 active 身份 → 只标失效不自动重绑，等管理员后台/CLI 兜底）
    const target = await resolvePushTarget(uid).catch(() => null);
    if (!target) {
      await sessionModel
        .updateOne(
          { userId: uid },
          { $set: { status: 'expired', lastLoginWallAt: new Date(now()), lastVerifiedAt: new Date(now()), lastVerifiedResult: verifiedResult } },
          { upsert: true },
        )
        .catch(() => {});
      console.warn(
        `[ctrip-session] 用户 ${uid} 携程登录态失效（${code || 'CTRIP_LOGIN_WALL'}），但无私聊推送目标，未自动重绑（可在管理后台发起登录）`,
      );
      release();
      return { ok: false, error: 'no_push_target' };
    }

    // 全局登录流程互斥（T7）：管理后台登录/用户自助绑定/他人重绑进行中 → 本次跳过，
    // 不发通知不标 rebinding（expired 状态保留，下轮采集触发时会重试）
    const releaseLoginLock = acquireLock({ userId: uid, kind: 'rebind' });
    if (!releaseLoginLock) {
      release();
      return { ok: true, skipped: 'login_flow_busy' };
    }

    const sendText = deps.sendText || sendCtripPrivateText;
    const sendImage = deps.sendImage || sendCtripPrivateImage;

    // 标记 rebinding：解析器对 rebinding fail-fast（本轮内其余采集任务不再无效起浏览器抢 profile 锁）
    const nowDate = new Date(now());
    await sessionModel
      .updateOne(
        { userId: uid },
        {
          $set: {
            status: 'rebinding',
            lastLoginWallAt: nowDate,
            lastNotifyAt: nowDate, // 防轰炸窗口从此刻起算
            lastRebindAt: nowDate,
            lastVerifiedAt: nowDate,
            lastVerifiedResult: verifiedResult,
          },
        },
        { upsert: true },
      )
      .catch(() => {});

    // ① 机器人私聊通知失效（文案区分「已绑定但失效」与「绑了酒店但从未登录」）
    const content =
      code === 'CTRIP_NO_SESSION'
        ? [
            '🔑 携程账号绑定提示',
            '',
            `你监控列表中有携程酒店${hotelId ? `（${hotelId}）` : ''}，但尚未完成携程账号登录。`,
            '新的登录二维码将通过本私聊推送，请在 7 分钟内用手机扫码完成绑定。',
          ].join('\n')
        : [
            '🔑 携程登录态已失效',
            '',
            `你名下携程酒店${hotelId ? `（${hotelId}）` : ''}的采集已暂停（价格需登录态解锁）。`,
            '新的登录二维码将通过本私聊推送，请在 7 分钟内扫码重新绑定。',
          ].join('\n');
    await sendText(target, content).catch(() => {}); // 通知失败不阻断重绑流程（二维码本身就是最强触达）

    // ② 立即自动进入重绑流程（不阻塞队列调用方；守卫/全局锁所有权移交 rebindPromise 的 finally）
    const rebindPromise = _startRebind(uid, target, { sendText, sendImage, deps, release, releaseLoginLock });
    return { ok: true, rebind: 'started', rebindPromise };
  } catch (err) {
    release();
    return { ok: false, error: err?.message || String(err) };
  }
}

// ---- 自动重绑流程（单飞，包在守卫内） ----
// closeCtripBrowser（释放 free 版单 session/profile 锁）→ runCtripLoginFlow（推二维码、等扫码）
// → 成功：落库 active（runLoginFlow 内部已 sendText ✅ 成功反馈）→ 失败：落库 expired + 私聊告知
function _startRebind(uid, target, { sendText, sendImage, deps, release, releaseLoginLock }) {
  const sessionModel = deps.sessionModel || CtripSession;
  const runLoginFlow = deps.runLoginFlow || runCtripLoginFlow;
  const closeBrowser = deps.closeBrowser || closeCtripBrowser;

  const promise = (async () => {
    try {
      // 释放采集单例对该 profile 的占用（CloakBrowser free 版单 session；
      // 若当前实例绑的是其他用户 profile，关掉也无妨——下次 getBrowser 按需重启）
      await closeBrowser();

      const result = await runLoginFlow({
        userId: uid,
        headless: true,
        timeoutMs: CTRIP_REBIND_LOGIN_TIMEOUT_MS,
        deps: {
          // lib 约定：sendImage(buffer, {caption})，返回 {success:false,error} 判失败
          sendImage: async (buffer, opts = {}) => {
            const sent = await sendImage(target, buffer);
            if (sent?.success) {
              await sendText(
                target,
                `${opts.caption || '携程登录二维码'}\n> 7 分钟内未扫码二维码会过期；过期后下一轮采集会自动重新推送。`,
              ).catch(() => {});
            }
            return sent;
          },
          // lib 约定：sendText(content)——扫码成功反馈「✅ 携程登录成功」由 lib 内部触发
          sendText: async (content) => sendText(target, content),
        },
      });

      if (result?.ok) {
        await sessionModel
          .updateOne(
            { userId: uid },
            {
              $set: {
                status: 'active',
                profileDir: result.profileDir,
                lastLoginAt: new Date(),
                lastLoginDurationMs: Number(result.durationMs) || 0,
              },
            },
            { upsert: true },
          )
          .catch(() => {});
        console.log(`[ctrip-session] 用户 ${uid} 携程自动重绑成功`);
      } else {
        await sessionModel
          .updateOne({ userId: uid }, { $set: { status: 'expired' } }, { upsert: true })
          .catch(() => {});
        await sendText(
          target,
          [
            '❌ 携程登录未完成',
            result?.reason || '等待扫码超时',
            '',
            '下一轮采集触发时会自动重新推送二维码（30 分钟防轰炸窗口），也可到管理后台重新发起登录。',
          ].join('\n'),
        ).catch(() => {});
      }
    } catch (err) {
      await sessionModel
        .updateOne({ userId: uid }, { $set: { status: 'expired' } }, { upsert: true })
        .catch(() => {});
      console.error(`[ctrip-session] 用户 ${uid} 携程自动重绑异常:`, err?.message || err);
    } finally {
      releaseLoginLock?.();
      release();
    }
  })();
  promise.catch(() => {}); // 异常已内部消化，防 unhandledRejection
  return promise;
}
