// src/routes/ctrip.mjs — 用户端「我的-携程账号绑定」接口（T7）
// 能力：查我会话状态 / 给「我自己」发起绑定（二维码经企微机器人私聊送达）/ 检测我的登录态。
// 鉴权：每路由挂 authenticate（与 monitor 等用户路由同层）。
// 原则（T4 采集原则延续）：哪个用户登录，就用哪个用户的 cookie 采集 TA 绑定的酒店；
//   本路由只允许操作「当前登录用户自己」的会话，绝不接受替他人绑定/探测。
// 互斥：acquireCtripLoginLock 全局锁（admin_login ↔ 队列 rebind ↔ 用户 bind/probe 三入口共用，
//   CloakBrowser free 版单 session，全进程同一时刻只允许一个登录/探测浏览器实例）。
import { Router } from 'express';
import { authenticate } from '../middleware/auth.mjs';
import CtripSession from '../models/CtripSession.mjs';
import { runCtripLoginFlow, checkCtripLoginState } from '../lib/ctrip-session.mjs';
import { closeCtripBrowser } from '../lib/ctrip-browser.mjs';
import {
  markCtripSessionStatus,
  acquireCtripLoginLock,
  getCtripLoginFlowLock,
  resolveCtripPushTarget,
  sendCtripPrivateText,
  sendCtripPrivateImage,
  CTRIP_REBIND_LOGIN_TIMEOUT_MS,
} from '../services/ctripSessionService.mjs';

// 云端携程采集已下线，携程登录改在桌面端本地完成。
// 置 CLOUD_CTRIP_ENABLED=true 可临时回滚；默认关闭「服务器浏览器扫码绑定」入口。
const CLOUD_CTRIP_ENABLED =
  String(process.env.CLOUD_CTRIP_ENABLED || 'false').toLowerCase() === 'true';

export function createUserCtripRouter({ deps = {} } = {}) {
  const router = Router();
  const sessionModel = deps.sessionModel || CtripSession;
  const runLoginFlow = deps.runLoginFlow || runCtripLoginFlow;
  const _probeLoginState = deps.probeLoginState || checkCtripLoginState;
  const markSessionStatus = deps.markSessionStatus || markCtripSessionStatus;
  const acquireLock = deps.acquireLock || acquireCtripLoginLock;
  const getLock = deps.getLock || getCtripLoginFlowLock;
  const resolvePushTarget = deps.resolvePushTarget || resolveCtripPushTarget;
  const sendText = deps.sendText || sendCtripPrivateText;
  const sendImage = deps.sendImage || sendCtripPrivateImage;
  const closeBrowser = deps.closeBrowser || closeCtripBrowser;
  const now = deps.now || (() => Date.now());
  // 云端携程开关可被 deps 覆盖（便于测试两条路径），默认读环境变量
  const cloudCtripEnabled = deps.cloudCtripEnabled !== undefined ? deps.cloudCtripEnabled : CLOUD_CTRIP_ENABLED;
  // 鉴权中间件 DI：生产用真实 authenticate；测试注入桩（只信任当前登录用户，绝不接受替他人操作）
  const auth = deps.authenticate || authenticate;

  const uid = (req) => String(req.user?._id || '').trim();

  // 本进程绑定向导状态（观测用；持久权威态在 CtripSession.status）
  const binding = { state: 'idle', startedAt: null, finishedAt: null, reason: '' };

  // GET /api/ctrip/session — 我的携程会话状态（H5 绑定页初始数据）
  router.get('/session', auth, async (req, res, next) => {
    try {
      const me = uid(req);
      const row = await sessionModel.findOne({ userId: me }).lean().catch(() => null);
      const target = await resolvePushTarget(me).catch(() => null);
      const lock = getLock();
      res.json({
        status: row?.status || 'unbound', // unbound | active | expired | rebinding
        lastLoginAt: row?.lastLoginAt || null,
        lastNotifyAt: row?.lastNotifyAt || null,
        // P1-e 真实校验时间：采集实际探得的结果与时间（status=active 是乐观值）
        lastVerifiedAt: row?.lastVerifiedAt || null,
        lastVerifiedResult: row?.lastVerifiedResult || '',
        hasPushTarget: Boolean(target), // 无私聊身份 → 二维码无处送达，须先私聊机器人
        loginFlowBusy: Boolean(lock), // 全局登录/检测流程互斥中（可能是他人的流程）
        binding,
      });
    } catch (err) {
      next(err);
    }
  });

  // POST /api/ctrip/bind — 给「我自己」发起绑定/重新绑定
  // 行为：标 rebinding（采集端 fail-fast 不抢锁）→ 二维码经企微机器人私聊推送 → 前端轮询 session 等扫码结果。
  // 登录成功机器人私聊反馈「✅ 携程登录成功」（lib 层触发，经本路由 sendText 接线）。
  router.post('/bind', auth, async (req, res, next) => {
    let releaseLoginLock = null;
    try {
      // 云端携程已下线：不再在服务器上启动浏览器扫码。
      if (!cloudCtripEnabled) {
        return res.status(410).json({
          error: '云端携程采集已停用，请使用桌面版在「本地携程采集」中直接登录携程。',
          code: 'CTRIP_CLOUD_RETIRED',
        });
      }
      const me = uid(req);
      if (!me) return res.status(401).json({ error: '未登录' });

      // 1. 私聊推送目标：必须是「我自己」的 active 企微身份
      const target = await resolvePushTarget(me).catch(() => null);
      if (!target) {
        return res.status(400).json({
          error: '未找到你的企微机器人私聊身份：请先在企微里私聊智能机器人发送任意消息完成身份绑定，再回来发起',
        });
      }

      // 2. 全局登录流程互斥（CloakBrowser free 单 session）
      releaseLoginLock = acquireLock({ userId: me, kind: 'user_bind' });
      if (!releaseLoginLock) {
        const held = getLock();
        return res.status(409).json({
          error: `另一个携程登录/检测流程进行中（${held?.kind || 'login'}），请稍后再试`,
        });
      }

      // 释放常驻采集浏览器实例与 profile 目录锁，避免与登录流程打架
      await closeBrowser();

      // 3. 标 rebinding：本用户名下采集立即 fail-fast，不与登录流程抢 profile 锁
      const startedAt = new Date(now());
      await markSessionStatus(me, {
        status: 'rebinding',
        patch: { lastRebindAt: startedAt, lastNotifyAt: startedAt },
      });
      binding.state = 'running';
      binding.startedAt = startedAt;
      binding.finishedAt = null;
      binding.reason = '';

      // 4. 异步启动登录流程（不阻塞响应）；二维码 + 成功/失败反馈均经私聊送达
      runLoginFlow({
        userId: me,
        headless: true,
        timeoutMs: CTRIP_REBIND_LOGIN_TIMEOUT_MS,
        deps: {
          sendImage: async (buffer, opts = {}) => {
            const sent = await sendImage(target, buffer);
            if (sent?.success) {
              await sendText(
                target,
                `${opts.caption || '携程登录二维码'}\n> 7 分钟内扫码有效；二维码过期会自动重推新码。`,
              ).catch(() => {});
            }
            return sent;
          },
          // 登录成功「✅ 携程登录成功」反馈（lib 内部触发）
          sendText: async (content) => sendText(target, content),
        },
      })
        .then(async (result) => {
          binding.state = result?.ok ? 'ok' : 'failed';
          binding.reason = result?.reason || '';
          binding.finishedAt = new Date(now());
          releaseLoginLock?.(); // 先释放锁，再落库（不拖住下一个流程）
          try {
            if (result?.ok) {
              await markSessionStatus(me, {
                status: 'active',
                profileDir: result.profileDir || '',
                patch: {
                  lastLoginAt: new Date(),
                  lastLoginDurationMs: Number(result.durationMs) || 0,
                },
              });
              console.log(`[ctrip-user] 用户 ${me} 自助绑定成功`);
            } else {
              await markSessionStatus(me, {
                status: 'expired',
                patch: { lastLoginWallAt: new Date() },
              });
              // T7：失败也要私聊反馈（扫码超时/流程异常），不玩消失
              await sendText(
                target,
                [
                  '❌ 携程登录未完成',
                  result?.reason || '等待扫码超时',
                  '',
                  '可回到「我的-携程账号绑定」重新发起。',
                ].join('\n'),
              ).catch(() => {});
            }
          } catch {}
        })
        .catch(async (err) => {
          binding.state = 'failed';
          binding.reason = `登录流程异常: ${err?.message || err}`;
          binding.finishedAt = new Date(now());
          releaseLoginLock?.();
          try {
            await markSessionStatus(me, { status: 'expired', patch: { lastLoginWallAt: new Date() } });
          } catch {}
        });

      return res.status(202).json({ ok: true, status: 'rebinding', binding });
    } catch (err) {
      // 启动段异常：释放锁 + 复位向导态，避免永久卡互斥
      releaseLoginLock?.();
      binding.state = 'failed';
      binding.reason = err?.message || String(err);
      binding.finishedAt = new Date(now());
      next(err);
    }
  });

  // POST /api/ctrip/probe — 查询我的登录态状态（响应式架构：纯读数据库权威状态，不再开启无头浏览器）
  router.post('/probe', auth, async (req, res, next) => {
    try {
      const me = uid(req);
      const row = await sessionModel.findOne({ userId: me }).lean().catch(() => null);
      const status = row?.status || 'unbound';
      const isOk = status === 'active';
      return res.json({
        ok: isOk,
        state: isOk ? 'logged_in' : (status === 'expired' ? 'login_wall' : status),
        reason: isOk ? '登录态有效' : (status === 'expired' ? '登录态已失效，需重新扫码绑定' : '未绑定携程账号'),
        // P1-e 真实校验时间：采集实际探得的结果与时间，替代乐观 active 的权威判定
        lastVerifiedAt: row?.lastVerifiedAt || null,
        lastVerifiedResult: row?.lastVerifiedResult || '',
      });
    } catch (err) {
      next(err);
    }
  });

  return router;
}

// 与 monitor/admin 等路由模块同约定：默认导出生产配置实例（app.mjs 直接挂载）；
// 测试用 createUserCtripRouter({deps}) 注入 fakes。
export default createUserCtripRouter();
