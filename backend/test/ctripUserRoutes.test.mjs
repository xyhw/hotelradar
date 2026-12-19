// test/ctripUserRoutes.test.mjs — 用户端「我的-携程账号绑定」路由（T7）
// 策略：createUserCtripRouter 全依赖注入（sessionModel/推送目标/登录流程/探测/全局锁全 fake），
//      零 mongo、零浏览器进程，纯行为验证。当前用户固定 u1（authenticate 由生产中间件保障，此处打桩）。
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import http from 'node:http';

import { createUserCtripRouter } from '../src/routes/ctrip.mjs';

const TARGET = { identityId: 'i1', userId: 'u1', botId: 'bot-1', wecomUserid: 'WangMingLe', label: '' };

// 内存版 CtripSession（对齐 mongoose 链式 .lean().catch() 形态）
function leanable(value) {
  const promise = Promise.resolve(value);
  const obj = {
    lean: () => obj,
    catch: (fn) => promise.catch(fn),
    then: (onFulfilled, onRejected) => promise.then(onFulfilled, onRejected),
  };
  return obj;
}

function makeFakeSessionModel(rows = []) {
  const state = new Map(rows.map((r) => [String(r.userId), { ...r }]));
  return {
    findOne: (q) => leanable(state.get(String(q.userId)) ? { ...state.get(String(q.userId)) } : null),
  };
}

// 单实例语义的全局锁 fake（与 acquireCtripLoginLock 行为一致）
function makeFakeLock() {
  let held = null;
  return {
    acquire: ({ userId = '', kind = 'login' } = {}) => {
      if (held) return null;
      held = { userId: String(userId), kind: String(kind), at: Date.now() };
      let released = false;
      return () => {
        if (released) return;
        released = true;
        held = null;
      };
    },
    get: () => (held ? { ...held } : null),
  };
}

function buildApp({ deps = {} } = {}) {
  // 鉴权桩：注入固定当前用户 u1（生产由真实 authenticate 从 JWT 解出 req.user）
  const deps2 = {
    ...deps,
    authenticate: (req, _res, next) => {
      req.user = { _id: 'u1', role: 'user' };
      next();
    },
  };
  const router = createUserCtripRouter({ deps: deps2 });
  const app = express();
  app.use(express.json());
  app.use(router);
  const server = http.createServer(app);
  return new Promise((resolve) => {
    server.listen(0, () => {
      resolve({ server, baseUrl: `http://127.0.0.1:${server.address().port}` });
    });
  });
}

async function api(baseUrl, method, path, { body } = {}) {
  const res = await fetch(`${baseUrl}${path}`, {
    method,
    headers: body ? { 'Content-Type': 'application/json' } : {},
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  let json = null;
  try {
    json = await res.json();
  } catch {}
  return { status: res.status, body: json };
}

const tick = () => new Promise((r) => setImmediate(r));

describe('user ctrip routes', () => {
  describe('GET /session', () => {
    it('unbound：无会话无身份 → status=unbound + hasPushTarget=false', async () => {
      const fx = await buildApp({
        deps: {
          sessionModel: makeFakeSessionModel(),
          resolvePushTarget: async () => null,
        },
      });
      try {
        const { status, body } = await api(fx.baseUrl, 'GET', '/session');
        assert.equal(status, 200);
        assert.equal(body.status, 'unbound');
        assert.equal(body.hasPushTarget, false);
        assert.equal(body.loginFlowBusy, false);
        assert.deepEqual(body.binding, { state: 'idle', startedAt: null, finishedAt: null, reason: '' });
      } finally {
        fx.server.close();
      }
    });

    it('active 会话 + 有身份 → 状态与时间透传（含 P1-e 真实校验时间）', async () => {
      const lastLoginAt = new Date('2026-10-11T00:00:00Z');
      const lastVerifiedAt = new Date('2026-10-22T08:00:00Z');
      const fx = await buildApp({
        deps: {
          sessionModel: makeFakeSessionModel([
            { userId: 'u1', profileDir: '/p/u1', status: 'active', lastLoginAt, lastNotifyAt: null, lastVerifiedAt, lastVerifiedResult: 'ok' },
          ]),
          resolvePushTarget: async () => TARGET,
        },
      });
      try {
        const { status, body } = await api(fx.baseUrl, 'GET', '/session');
        assert.equal(status, 200);
        assert.equal(body.status, 'active');
        assert.equal(body.hasPushTarget, true);
        assert.equal(new Date(body.lastLoginAt).getTime(), lastLoginAt.getTime());
        assert.equal(new Date(body.lastVerifiedAt).getTime(), lastVerifiedAt.getTime());
        assert.equal(body.lastVerifiedResult, 'ok');
      } finally {
        fx.server.close();
      }
    });
  });

  describe('POST /bind', () => {
    it('云端携程已下线：默认返回 410，且不启动服务器浏览器流程', async () => {
      let flowCalled = false;
      const fx = await buildApp({
        deps: {
          sessionModel: makeFakeSessionModel(),
          resolvePushTarget: async () => TARGET,
          cloudCtripEnabled: false,
          runLoginFlow: async () => { flowCalled = true; return { ok: true }; },
        },
      });
      try {
        const { status, body } = await api(fx.baseUrl, 'POST', '/bind', { body: {} });
        assert.equal(status, 410);
        assert.match(body.error, /已停用|已下线/);
        assert.equal(flowCalled, false, '停用后不得启动登录流程');
      } finally {
        fx.server.close();
      }
    });

    it('无私聊身份 → 400 引导先去私聊机器人', async () => {
      const fx = await buildApp({
        deps: {
          cloudCtripEnabled: true,
          sessionModel: makeFakeSessionModel(),
          resolvePushTarget: async () => null,
        },
      });
      try {
        const { status, body } = await api(fx.baseUrl, 'POST', '/bind', { body: {} });
        assert.equal(status, 400);
        assert.match(body.error, /企微机器人私聊身份/);
      } finally {
        fx.server.close();
      }
    });

    it('全局锁被占（他人在登录/检测）→ 409', async () => {
      const fx = await buildApp({
        deps: {
          cloudCtripEnabled: true,
          sessionModel: makeFakeSessionModel(),
          resolvePushTarget: async () => TARGET,
          acquireLock: () => null,
          getLock: () => ({ userId: 'u2', kind: 'admin_login', at: 1 }),
        },
      });
      try {
        const { status, body } = await api(fx.baseUrl, 'POST', '/bind', { body: {} });
        assert.equal(status, 409);
        assert.match(body.error, /进行中/);
      } finally {
        fx.server.close();
      }
    });

    it('自助绑定：202 + 标 rebinding + 登录流程带 userId + 成功落 active + 锁释放', async () => {
      const marks = [];
      const lock = makeFakeLock();
      let flowOpts = null;
      let resolveFlow = null;
      const fx = await buildApp({
        deps: {
          cloudCtripEnabled: true,
          sessionModel: makeFakeSessionModel(),
          resolvePushTarget: async () => TARGET,
          acquireLock: lock.acquire,
          getLock: lock.get,
          sendImage: async () => ({ success: true }),
          sendText: async () => ({ success: true }),
          markSessionStatus: async (uidArg, patch) => {
            marks.push({ uid: uidArg, ...patch });
            return { userId: uidArg };
          },
          runLoginFlow: async (opts) => {
            flowOpts = opts;
            // 登录流程必须带 userId（写 per-user profile）+ 接线成功反馈 sendText
            assert.equal(opts.userId, 'u1');
            assert.equal(typeof opts.deps.sendText, 'function');
            // 验证 wrapper（sendImage 包装）可用，但不 await：避免 wrapper 内部异步
            // 影响本 fake 的 Promise 构造时刻（resolveFlow 必须同步赋值）
            void opts.deps.sendImage(Buffer.from('qr'), { caption: '扫码' }).catch(() => {});
            return new Promise((r) => {
              resolveFlow = r;
            });
          },
        },
      });
      try {
        const res = await api(fx.baseUrl, 'POST', '/bind', { body: {} });
        assert.equal(res.status, 202);
        assert.equal(res.body.status, 'rebinding');
        assert.equal(lock.get()?.kind, 'user_bind', '流程进行中锁被占');
        assert.equal(marks[0].status, 'rebinding', '发起时标 rebinding（采集 fail-fast）');

        resolveFlow({ ok: true, profileDir: '/data/ctrip-profiles/u1', durationMs: 8000 });
        await tick();
        await tick();

        const activeMark = marks.find((m) => m.status === 'active');
        assert.ok(activeMark, '成功后落库 active');
        assert.equal(activeMark.profileDir, '/data/ctrip-profiles/u1');
        assert.equal(lock.get(), null, '完成后锁释放');
        assert.equal(flowOpts.timeoutMs >= 420_000, true, '扫码窗口 ≥7 分钟');
      } finally {
        fx.server.close();
      }
    });

    it('扫码超时 → 落 expired + 私聊失败反馈 + 锁释放', async () => {
      const marks = [];
      const texts = [];
      const lock = makeFakeLock();
      const fx = await buildApp({
        deps: {
          cloudCtripEnabled: true,
          sessionModel: makeFakeSessionModel(),
          resolvePushTarget: async () => TARGET,
          acquireLock: lock.acquire,
          getLock: lock.get,
          markSessionStatus: async (uidArg, patch) => {
            marks.push({ uid: uidArg, ...patch });
            return { userId: uidArg };
          },
          sendText: async (_t, content) => {
            texts.push(content);
            return { success: true };
          },
          runLoginFlow: async () => ({ ok: false, reason: '等待扫码超时(420s)' }),
        },
      });
      try {
        const res = await api(fx.baseUrl, 'POST', '/bind', { body: {} });
        assert.equal(res.status, 202);
        await tick();
        await tick();
        const expiredMark = marks.find((m) => m.status === 'expired');
        assert.ok(expiredMark, '失败后落库 expired');
        assert.ok(texts.some((c) => /登录未完成/.test(c)), '失败反馈经私聊送达');
        assert.equal(lock.get(), null, '锁释放');
      } finally {
        fx.server.close();
      }
    });
  });

  describe('POST /probe', () => {
    it('响应式查询状态：无会话记录返回未绑定', async () => {
      const fx = await buildApp({
        deps: {
          sessionModel: makeFakeSessionModel(),
        },
      });
      try {
        const { status, body } = await api(fx.baseUrl, 'POST', '/probe', { body: {} });
        assert.equal(status, 200);
        assert.equal(body.ok, false);
        assert.equal(body.state, 'unbound');
        assert.equal(body.lastVerifiedAt, null);
        assert.equal(body.lastVerifiedResult, '');
      } finally {
        fx.server.close();
      }
    });

    it('响应式查询状态：active 会话返回 logged_in（附真实校验时间）', async () => {
      const lastVerifiedAt = new Date('2026-10-22T08:00:00Z');
      const fakeModel = makeFakeSessionModel([
        {
          userId: 'u1',
          status: 'active',
          lastLoginAt: new Date(),
          lastVerifiedAt,
          lastVerifiedResult: 'ok',
        },
      ]);
      const fx = await buildApp({
        deps: {
          sessionModel: fakeModel,
        },
      });
      try {
        const { status, body } = await api(fx.baseUrl, 'POST', '/probe', { body: {} });
        assert.equal(status, 200);
        assert.equal(body.ok, true);
        assert.equal(body.state, 'logged_in');
        assert.equal(body.reason, '登录态有效');
        assert.equal(new Date(body.lastVerifiedAt).getTime(), lastVerifiedAt.getTime());
        assert.equal(body.lastVerifiedResult, 'ok');
      } finally {
        fx.server.close();
      }
    });

    it('响应式查询状态：expired 会话返回 login_wall 且 ok:false', async () => {
      const fakeModel = makeFakeSessionModel([
        {
          userId: 'u1',
          status: 'expired',
        },
      ]);
      const fx = await buildApp({
        deps: {
          sessionModel: fakeModel,
        },
      });
      try {
        const { status, body } = await api(fx.baseUrl, 'POST', '/probe', { body: {} });
        assert.equal(status, 200);
        assert.equal(body.ok, false);
        assert.equal(body.state, 'login_wall');
      } finally {
        fx.server.close();
      }
    });
  });
});

describe('user ctrip module shape', () => {
  it('exports factory', () => {
    assert.equal(typeof createUserCtripRouter, 'function');
  });
});
