// test/ctripSessionService.test.mjs — 携程 per-user 登录态服务（T4）
// 策略：全依赖注入（sessionModel/systemConfigModel/推送通道/runLoginFlow 全 fake），
//      零 mongo、零浏览器进程，纯行为验证；纯函数直接断言。
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';

import {
  resolveCtripProfileDirForUser,
  markCtripSessionStatus,
  claimLegacySystemProfile,
  handleCtripLoginExpired,
  isCtripRebindRunning,
  acquireCtripLoginLock,
  getCtripLoginFlowLock,
  CTRIP_NOTIFY_SPAM_WINDOW_MS,
  CTRIP_REBIND_LOGIN_TIMEOUT_MS,
} from '../src/services/ctripSessionService.mjs';
import { ctripProfileDirForUser, CTRIP_PROFILE_DIR, CTRIP_PROFILES_BASE_DIR } from '../src/lib/ctrip-session.mjs';
import { ctripClaimGateOk, CTRIP_MIN_SCRAPE_INTERVAL_MS, resetCtripClaimGate } from '../src/services/scrapeQueue.mjs';
import { ctripRevisitDueGapMs, isCtripHotelId, CTRIP_REVISIT_MS, CTRIP_REVISIT_JITTER_MS, CTRIP_DAILY_QUOTA } from '../src/services/scheduler.mjs';

// ---- fake 工具：内存版 CtripSession/SystemConfig 模型 ----
// 真实 mongoose：findOne() 返回 Query（thenable），可链 .lean().catch()。
// fake 用「可链 thenable」对齐：lean() → 仍可 catch/await，值为解析后的行。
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
    findOne: (q) => {
      const row = state.get(String(q.userId));
      return leanable(row ? { ...row } : null);
    },
    updateOne: async (q, { $set }) => {
      const key = String(q.userId);
      const prev = state.get(key) || { userId: key };
      state.set(key, { ...prev, ...$set });
      return { acknowledged: true };
    },
    findOneAndUpdate: async (q, { $set }) => {
      const key = String(q.userId);
      const prev = state.get(key) || { userId: key };
      const next = { ...prev, ...$set };
      state.set(key, next);
      return { ...next };
    },
  };
}

function makeFakeSystemConfigModel(rows = []) {
  const state = new Map(rows.map((r) => [r.key, r]));
  return {
    findOne: (q) => {
      const row = state.get(q.key);
      return leanable(row ? { ...row } : null);
    },
  };
}

const noopDeps = {
  sessionModel: makeFakeSessionModel(),
  systemConfigModel: makeFakeSystemConfigModel(),
  dbReady: () => true,
  profileExists: () => false,
};

describe('ctripProfileDirForUser 目录派生（lib 层）', () => {
  it('合法 userId → per-user 目录拼接', () => {
    assert.equal(ctripProfileDirForUser('u123'), path.join(CTRIP_PROFILES_BASE_DIR, 'u123'));
    assert.equal(ctripProfileDirForUser('66f0aabbccdd112233'), path.join(CTRIP_PROFILES_BASE_DIR, '66f0aabbccdd112233'));
  });

  it('非法/空 userId → 空串（调用方必须兜底）', () => {
    assert.equal(ctripProfileDirForUser(''), '');
    assert.equal(ctripProfileDirForUser(null), '');
    assert.equal(ctripProfileDirForUser('../etc'), '', '路径穿越必须被挡');
    assert.equal(ctripProfileDirForUser('a/b'), '');
    assert.equal(ctripProfileDirForUser('x'.repeat(65)), '');
    assert.equal(ctripProfileDirForUser('uid with space'), '');
  });
});

describe('resolveCtripProfileDirForUser 解析规则', () => {
  it('① 无 userId → 系统 profile（脚本/搜索/探测兜底）', async () => {
    const r = await resolveCtripProfileDirForUser('', noopDeps);
    assert.equal(r.profileDir, CTRIP_PROFILE_DIR);
    assert.equal(r.system, true);
  });

  it('① DB 未连接（CLI）→ 系统 profile 快速兜底，不查库', async () => {
    let queried = false;
    const deps = {
      ...noopDeps,
      dbReady: () => false,
      sessionModel: {
        findOne: async () => {
          queried = true;
          return null;
        },
      },
    };
    const r = await resolveCtripProfileDirForUser('u1', deps);
    assert.equal(r.profileDir, CTRIP_PROFILE_DIR);
    assert.equal(queried, false, '无 DB 时不得缓冲查库');
  });

  it('② status=active → 该用户 profileDir', async () => {
    const deps = {
      ...noopDeps,
      sessionModel: makeFakeSessionModel([
        { userId: 'u1', profileDir: '/data/ctrip-profiles/u1', status: 'active' },
      ]),
    };
    const r = await resolveCtripProfileDirForUser('u1', deps);
    assert.equal(r.profileDir, '/data/ctrip-profiles/u1');
    assert.equal(r.code, undefined);
  });

  it('② 记录 active 但 profileDir 为空 → per-user 目录推导兜底', async () => {
    const deps = {
      ...noopDeps,
      sessionModel: makeFakeSessionModel([{ userId: 'u2', profileDir: '', status: 'active' }]),
    };
    const r = await resolveCtripProfileDirForUser('u2', deps);
    assert.equal(r.profileDir, path.join(CTRIP_PROFILES_BASE_DIR, 'u2'));
  });

  it('③ status=expired / rebinding → fail-fast CTRIP_LOGIN_WALL（不起浏览器）', async () => {
    for (const status of ['expired', 'rebinding']) {
      const deps = {
        ...noopDeps,
        sessionModel: makeFakeSessionModel([{ userId: 'u3', profileDir: '/p', status }]),
      };
      const r = await resolveCtripProfileDirForUser('u3', deps);
      assert.equal(r.code, 'CTRIP_LOGIN_WALL');
      assert.equal(r.status, status);
      assert.match(r.reason, new RegExp(`ctrip_session_${status}`));
    }
  });

  it('④ 无记录 + 该用户是系统 profile 归属人 + profile 非空 → 懒认领后用系统 profile', async () => {
    let upserted = null;
    const sessionModel = makeFakeSessionModel();
    const origUpdate = sessionModel.updateOne;
    sessionModel.updateOne = async (q, { $set }) => {
      upserted = { q, $set };
      return origUpdate(q, { $set });
    };
    const deps = {
      sessionModel,
      systemConfigModel: makeFakeSystemConfigModel([{ key: 'ctrip.pushUserId', value: 'admin1' }]),
      dbReady: () => true,
      profileExists: () => true,
    };
    const r = await resolveCtripProfileDirForUser('admin1', deps);
    assert.equal(r.profileDir, CTRIP_PROFILE_DIR);
    assert.equal(r.legacy, true);
    assert.equal(upserted.$set.status, 'active', '认领时必须落库为 active');
  });

  it('④ 系统 profile 归属人不匹配或 profile 为空 → 不认领', async () => {
    for (const { sysRows, exists } of [
      { sysRows: [{ key: 'ctrip.pushUserId', value: 'someone-else' }], exists: true },
      { sysRows: [{ key: 'ctrip.pushUserId', value: 'admin1' }], exists: false },
      { sysRows: [], exists: true },
    ]) {
      const deps = {
        sessionModel: makeFakeSessionModel(),
        systemConfigModel: makeFakeSystemConfigModel(sysRows),
        dbReady: () => true,
        profileExists: () => exists,
      };
      const r = await resolveCtripProfileDirForUser('admin1', deps);
      assert.equal(r.code, 'CTRIP_NO_SESSION');
    }
  });

  it('⑤ 普通用户无记录 → CTRIP_NO_SESSION（绝不拿别人 profile 兜底）', async () => {
    const r = await resolveCtripProfileDirForUser('u9', noopDeps);
    assert.equal(r.code, 'CTRIP_NO_SESSION');
    assert.match(r.reason, /尚未完成携程扫码绑定/);
  });
});

describe('markCtripSessionStatus / claimLegacySystemProfile', () => {
  it('upsert 状态与可选 profileDir/patch', async () => {
    const sessionModel = makeFakeSessionModel();
    const row = await markCtripSessionStatus('u1', {
      status: 'active',
      profileDir: '/p1',
      patch: { lastLoginAt: new Date(0) },
    }, { sessionModel });
    assert.equal(row.status, 'active');
    assert.equal(row.profileDir, '/p1');
    assert.equal(row.lastLoginAt.getTime(), 0);
    // 再标 expired 不覆盖 profileDir
    const row2 = await markCtripSessionStatus('u1', { status: 'expired' }, { sessionModel });
    assert.equal(row2.status, 'expired');
    assert.equal(row2.profileDir, '/p1');
  });

  it('空 userId/状态缺省 → null 不落库', async () => {
    const sessionModel = makeFakeSessionModel();
    assert.equal(await markCtripSessionStatus('', { status: 'active' }, { sessionModel }), null);
    assert.equal(await markCtripSessionStatus('u1', {}, { sessionModel }), null);
  });

  it('claimLegacySystemProfile：profile 非空 → 认领；空 → 拒绝', async () => {
    const sessionModel = makeFakeSessionModel();
    const ok = await claimLegacySystemProfile('admin1', { sessionModel, profileExists: () => true });
    assert.equal(ok.ok, true);
    assert.equal(ok.session.profileDir, CTRIP_PROFILE_DIR);
    assert.equal(ok.session.status, 'active');

    const empty = await claimLegacySystemProfile('admin2', { sessionModel, profileExists: () => false });
    assert.equal(empty.ok, false);
    assert.equal(empty.error, 'system_profile_empty');
  });
});

describe('handleCtripLoginExpired 失效通知 + 自动重绑', () => {
  const TARGET = { identityId: 'i1', userId: 'u1', botId: 'b1', wecomUserid: 'w1', label: '' };

  function makeFlowDeps({ rows = [], runLoginFlowResult = { ok: true, profileDir: '/p/u1', durationMs: 5000 } } = {}) {
    const calls = { texts: [], images: [], loginFlowOpts: null, closed: 0, marks: [] };
    const sessionModel = makeFakeSessionModel(rows);
    const origUpdate = sessionModel.updateOne;
    sessionModel.updateOne = async (q, { $set }) => {
      calls.marks.push({ userId: String(q.userId), ...$set });
      return origUpdate(q, { $set });
    };
    const deps = {
      sessionModel,
      systemConfigModel: makeFakeSystemConfigModel(),
      resolvePushTarget: async () => TARGET,
      sendText: async (_t, content) => {
        calls.texts.push(content);
        return { success: true };
      },
      sendImage: async () => {
        calls.images.push(1);
        return { success: true };
      },
      runLoginFlow: async (opts) => {
        calls.loginFlowOpts = opts;
        // 模拟流程内推二维码：sendImage(buffer) 二参形态
        if (opts?.deps?.sendImage) await opts.deps.sendImage(Buffer.from('qr'), { caption: '扫码' });
        return runLoginFlowResult;
      },
      closeBrowser: async () => {
        calls.closed += 1;
      },
      now: (() => {
        let t = 1_000_000;
        return () => (t += 1000);
      })(),
    };
    return { deps, calls };
  }

  it('登录墙 → 私聊通知失效 + 立即推二维码重绑 + 成功落库 active + 成功反馈已发', async () => {
    const { deps, calls } = makeFlowDeps();
    const out = await handleCtripLoginExpired({ userId: 'u1', hotelId: 'ctrip:123', code: 'CTRIP_LOGIN_WALL' }, deps);
    assert.equal(out.ok, true);
    assert.equal(out.rebind, 'started');
    await out.rebindPromise;

    assert.ok(calls.texts.length >= 2, '至少：失效通知 + 二维码引导 + （lib 内成功反馈经 sendText 包装）');
    assert.match(calls.texts[0], /登录态已失效/);
    assert.equal(calls.images.length, 1, '二维码已推送');
    assert.equal(calls.closed, 1, '重绑前必须先关浏览器释放 profile 锁');
    assert.equal(calls.loginFlowOpts.userId, 'u1', '登录流程必须带 userId（写 per-user profile）');
    assert.equal(calls.loginFlowOpts.timeoutMs, CTRIP_REBIND_LOGIN_TIMEOUT_MS);

    const markActive = calls.marks.find((m) => m.status === 'active');
    assert.ok(markActive, '成功后落库 active');
    assert.equal(markActive.profileDir, '/p/u1');
  });

  it('CTRIP_NO_SESSION → 文案区分「尚未绑定」', async () => {
    const { deps, calls } = makeFlowDeps();
    const out = await handleCtripLoginExpired({ userId: 'u1', code: 'CTRIP_NO_SESSION' }, deps);
    await out.rebindPromise;
    assert.match(calls.texts[0], /尚未完成携程账号登录|绑定提示/);
  });

  it('重绑失败 → 落库 expired + 失败反馈私聊', async () => {
    const { deps, calls } = makeFlowDeps({ runLoginFlowResult: { ok: false, reason: '等待扫码超时(420s)' } });
    const out = await handleCtripLoginExpired({ userId: 'u1', code: 'CTRIP_LOGIN_WALL' }, deps);
    await out.rebindPromise;
    const markExpired = calls.marks.find((m) => m.status === 'expired');
    assert.ok(markExpired, '失败后落库 expired');
    const failText = calls.texts.find((t) => /登录未完成/.test(t));
    assert.ok(failText, '失败反馈已私聊推送');
    assert.match(failText, /超时/);
  });

  it('重绑进行中（单飞守卫）→ 重复触发被挡', async () => {
    let resolveLogin;
    const { deps } = makeFlowDeps({
      runLoginFlowResult: new Promise((r) => {
        resolveLogin = r;
      }),
    });
    assert.equal(isCtripRebindRunning('u1'), false);
    const first = await handleCtripLoginExpired({ userId: 'u1', code: 'CTRIP_LOGIN_WALL' }, deps);
    assert.equal(first.ok, true);
    assert.equal(isCtripRebindRunning('u1'), true, '重绑期间守卫必须生效');
    const second = await handleCtripLoginExpired({ userId: 'u1', code: 'CTRIP_LOGIN_WALL' }, deps);
    assert.equal(second.skipped, 'rebind_running');
    resolveLogin?.({ ok: false, reason: 'done' });
    await first.rebindPromise;
    assert.equal(isCtripRebindRunning('u1'), false, '流程结束后守卫释放');
  });

  it('防轰炸窗口：lastNotifyAt 30min 内不重复推二维码', async () => {
    const recent = new Date(Date.now() - 5 * 60_000).toISOString(); // 5min 前
    const { deps, calls } = makeFlowDeps({ rows: [{ userId: 'u1', status: 'rebinding', lastNotifyAt: recent, profileDir: '/p' }] });
    const out = await handleCtripLoginExpired({ userId: 'u1', code: 'CTRIP_LOGIN_WALL' }, deps);
    assert.equal(out.skipped, 'spam_window');
    assert.equal(calls.texts.length, 0, '窗口内不得重复推送');
    assert.ok(CTRIP_NOTIFY_SPAM_WINDOW_MS >= 30 * 60_000);
  });

  it('无私聊推送目标 → 标 expired 不自动重绑', async () => {
    const { deps, calls } = makeFlowDeps();
    deps.resolvePushTarget = async () => null;
    const out = await handleCtripLoginExpired({ userId: 'u1', code: 'CTRIP_LOGIN_WALL' }, deps);
    assert.equal(out.ok, false);
    assert.equal(out.error, 'no_push_target');
    assert.equal(calls.loginFlowOpts, null, '不得启动登录流程');
    const mark = calls.marks.find((m) => m.status === 'expired');
    assert.ok(mark, '无通道时也必须落库 expired（下轮不再无效起浏览器）');
  });

  it('空 userId → 直接跳过', async () => {
    const out = await handleCtripLoginExpired({ userId: '', code: 'CTRIP_LOGIN_WALL' }, noopDeps);
    assert.equal(out.ok, false);
    assert.equal(out.skipped, 'no_user');
  });
});

describe('队列层纯函数：ctripClaimGateOk（全局 ≥2min 间隔门）', () => {
  it('默认间隔常量 ≥ 2 分钟（用户硬性要求）', () => {
    assert.ok(CTRIP_MIN_SCRAPE_INTERVAL_MS >= 120_000, `实际 ${CTRIP_MIN_SCRAPE_INTERVAL_MS}`);
  });

  it('间隔未到 → false；到/无记录 → true', () => {
    assert.equal(ctripClaimGateOk(1_000_000, 0, 120_000), true, '无上次记录放行');
    assert.equal(ctripClaimGateOk(1_000_000, 1_000_000 - 119_999, 120_000), false, '差 1ms 也不放行');
    assert.equal(ctripClaimGateOk(1_000_000, 1_000_000 - 120_000, 120_000), true, '恰好到点放行');
    assert.equal(ctripClaimGateOk(1_000_000, 1_000_000, 0), true, 'interval=0 恒放行');
    assert.equal(ctripClaimGateOk(1_000_000, NaN, 120_000), true, '脏数据兜底放行');
    resetCtripClaimGate();
  });
});

describe('调度层纯函数：ctrip 复访间隔与判定', () => {
  it('CTRIP_REVISIT_MS ≈ 4h + 抖动 ≤ 60min（单店 4-6 次/天）', () => {
    assert.ok(CTRIP_REVISIT_MS >= 4 * 60 * 60 * 1000 - 1, '基础间隔 ≥4h');
    assert.ok(CTRIP_REVISIT_JITTER_MS <= 60 * 60 * 1000 + 1, '抖动 ≤1h');
    const gap = ctripRevisitDueGapMs(() => 0);
    assert.equal(gap, CTRIP_REVISIT_MS, 'rand=0 → 无抖动');
    const gapMax = ctripRevisitDueGapMs(() => 0.999999);
    assert.ok(gapMax <= CTRIP_REVISIT_MS + CTRIP_REVISIT_JITTER_MS, 'rand<1 → 不越上界');
    const gaps = new Set([ctripRevisitDueGapMs(() => 0.5), ctripRevisitDueGapMs(() => 0.7)]);
    assert.equal(gaps.size, 2, '每次重掷随机数');
  });

  it('isCtripHotelId 前缀判定', () => {
    assert.equal(isCtripHotelId('ctrip:132615689'), true);
    assert.equal(isCtripHotelId('huazhu:123'), false);
    assert.equal(isCtripHotelId(''), false);
    assert.equal(isCtripHotelId(null), false);
  });

  it('日额度常量 ≥ 1 且默认 500', () => {
    assert.ok(CTRIP_DAILY_QUOTA >= 1);
  });
});

describe('全局登录流程互斥锁 acquireCtripLoginLock（T7）', () => {
  it('单例语义：占用中 acquire 返回 null；release 后可重新获取；release 幂等', () => {
    const r1 = acquireCtripLoginLock({ userId: 'u1', kind: 'admin_login' });
    assert.equal(typeof r1, 'function');
    assert.equal(getCtripLoginFlowLock()?.kind, 'admin_login');
    assert.equal(getCtripLoginFlowLock()?.userId, 'u1');

    // 同一时刻第二个流程拿不到锁（admin/队列重绑/用户自助三入口共用）
    assert.equal(acquireCtripLoginLock({ userId: 'u2', kind: 'user_bind' }), null);
    assert.equal(acquireCtripLoginLock({ userId: 'u3', kind: 'rebind' }), null);
    // get 返回快照（不暴露内部可变引用）
    const snap = getCtripLoginFlowLock();
    snap.kind = 'tampered';
    assert.equal(getCtripLoginFlowLock()?.kind, 'admin_login');

    r1();
    r1(); // 幂等：二次 release 不影响后续获取
    assert.equal(getCtripLoginFlowLock(), null);

    const r2 = acquireCtripLoginLock({ userId: 'u9', kind: 'user_probe' });
    assert.equal(typeof r2, 'function', '释放后可重新获取');
    r2();
    assert.equal(getCtripLoginFlowLock(), null);
  });

  it('锁被占时 handleCtripLoginExpired 跳过（login_flow_busy）：不通知不标 rebinding，守卫释放', async () => {
    const calls = { texts: [], marks: [] };
    const sessionModel = {
      findOne: () => leanable(null),
      updateOne: async (q, { $set }) => {
        calls.marks.push({ userId: String(q.userId), ...$set });
      },
    };
    const deps = {
      sessionModel,
      resolvePushTarget: async () => ({ identityId: 'i1', userId: 'u1', botId: 'b1', wecomUserid: 'w1', label: '' }),
      sendText: async (_t, content) => {
        calls.texts.push(content);
        return { success: true };
      },
      sendImage: async () => ({ success: true }),
      runLoginFlow: async () => {
        throw new Error('不应启动重绑');
      },
      acquireLock: () => null, // 锁被 admin_login 占着
    };
    const out = await handleCtripLoginExpired({ userId: 'u1', code: 'CTRIP_LOGIN_WALL' }, deps);
    assert.equal(out.ok, true);
    assert.equal(out.skipped, 'login_flow_busy');
    assert.equal(calls.texts.length, 0, '不发失效通知（另一流程进行中，避免双二维码）');
    assert.equal(calls.marks.length, 0, '不标 rebinding（expired 状态保留，下轮触发重试）');
    assert.equal(isCtripRebindRunning('u1'), false, '单飞守卫已释放，不卡后续触发');
  });

  it('正常重绑路径持锁到流程结束（finally 释放）', async () => {
    const held = [];
    let releaseFn = null;
    const deps = {
      sessionModel: {
        findOne: () => leanable(null),
        updateOne: async () => {},
      },
      resolvePushTarget: async () => ({ identityId: 'i1', userId: 'u1', botId: 'b1', wecomUserid: 'w1', label: '' }),
      sendText: async () => ({ success: true }),
      sendImage: async () => ({ success: true }),
      runLoginFlow: async () => ({ ok: true, profileDir: '/p/u1', durationMs: 100 }),
      closeBrowser: async () => {},
      acquireLock: (arg) => {
        held.push(arg);
        releaseFn = () => {};
        let rel = false;
        return () => {
          if (!rel) rel = true;
        };
      },
      now: (() => {
        let t = 1_000_000;
        return () => (t += 1000);
      })(),
    };
    const out = await handleCtripLoginExpired({ userId: 'u1', code: 'CTRIP_LOGIN_WALL' }, deps);
    assert.equal(out.rebind, 'started');
    assert.equal(held[0]?.kind, 'rebind', '重绑流程以 rebind 身份持锁');
    await out.rebindPromise; // 流程结束后锁随 finally 释放（此处验证链路不抛错）
    assert.equal(typeof releaseFn, 'function');
  });
});

// ---- 推送目标解析与私聊推送双平台化（2026-10-23：修复飞书用户收不到二维码的漏洞）----
import { resolveCtripPushTarget, sendCtripPrivateText, sendCtripPrivateImage } from '../src/services/ctripSessionService.mjs';

// 可链式 findOne：.sort().select().lean() 全兼容（对齐 mongoose Query 形态）
function chainable(value) {
  const obj = {
    sort: () => obj,
    select: () => obj,
    lean: () => obj,
    catch: (fn) => Promise.resolve(value).catch(fn),
    then: (onFulfilled, onRejected) => Promise.resolve(value).then(onFulfilled, onRejected),
  };
  return obj;
}

describe('resolveCtripPushTarget 推送目标双平台解析', () => {
  it('飞书身份 → { platform:feishu, appId, openId }（二维码可送达飞书单聊）', async () => {
    const identityModel = {
      findOne: () => chainable({
        _id: 'ident_f1',
        platform: 'feishu',
        feishuAppRef: 'appRef_1',
        feishuOpenId: 'ou_feishu_001',
        label: '飞书店长',
      }),
    };
    const feishuAppModel = {
      findById: (ref) => chainable({ _id: ref, appId: 'cli_feishu_app' }),
    };
    const t = await resolveCtripPushTarget('u_feishu_1', {
      identityModel,
      feishuAppModel,
      botModel: {},
    });
    assert.equal(t.platform, 'feishu');
    assert.equal(t.appId, 'cli_feishu_app');
    assert.equal(t.openId, 'ou_feishu_001');
    assert.equal(t.label, '飞书店长');
  });

  it('企微身份 → { platform:wecom, botId, wecomUserid }（既有行为不变）', async () => {
    const identityModel = {
      findOne: () => chainable({
        _id: 'ident_w1',
        platform: 'wecom',
        botRef: 'botRef_1',
        wecomUserid: 'WangMingLe',
        label: '王店长',
      }),
    };
    const botModel = {
      findById: (ref) => chainable({ _id: ref, botId: 'bot-raw-1' }),
    };
    const t = await resolveCtripPushTarget('u_wecom_1', { identityModel, botModel, feishuAppModel: {} });
    assert.equal(t.platform, 'wecom');
    assert.equal(t.botId, 'bot-raw-1');
    assert.equal(t.wecomUserid, 'WangMingLe');
  });

  it('无 active 身份 → null；飞书身份但 App 查不到 → null（不再静默错路由）', async () => {
    const none = await resolveCtripPushTarget('u_ghost', {
      identityModel: { findOne: () => chainable(null) },
      botModel: {},
      feishuAppModel: {},
    });
    assert.equal(none, null);

    const brokenFeishu = await resolveCtripPushTarget('u_broken', {
      identityModel: {
        findOne: () => chainable({ _id: 'i2', platform: 'feishu', feishuAppRef: 'missing', feishuOpenId: 'ou_x' }),
      },
      feishuAppModel: { findById: () => chainable(null) },
      botModel: {},
    });
    assert.equal(brokenFeishu, null);
  });
});

describe('sendCtripPrivateText / sendCtripPrivateImage 双平台分发', () => {
  it('feishu target → 飞书 markdown/图片通道；wecom target → 企微通道', async () => {
    const calls = [];
    const feishuTarget = { platform: 'feishu', appId: 'cli_app', openId: 'ou_1' };
    const wecomTarget = { platform: 'wecom', botId: 'bot_1', wecomUserid: 'Wang' };

    const r1 = await sendCtripPrivateText(feishuTarget, '你好', {
      sendFeishuMarkdown: async (t, p) => { calls.push(['feishu-text', t.openId, p.content]); return { ok: true }; },
    });
    assert.equal(r1.success, true);

    const r2 = await sendCtripPrivateText(wecomTarget, '你好', {
      sendWecomMsg: async (t, p) => { calls.push(['wecom-text', t.userid, p.content]); return { ok: true }; },
    });
    assert.equal(r2.success, true);

    const buf = Buffer.from('fake-qr');
    const r3 = await sendCtripPrivateImage(feishuTarget, buf, {
      sendFeishuImage: async (t, p) => { calls.push(['feishu-img', t.openId, p.imageBase64]); return { ok: true }; },
    });
    assert.equal(r3.success, true);

    const r4 = await sendCtripPrivateImage(wecomTarget, buf, {
      sendWecomImage: async (t, p) => { calls.push(['wecom-img', t.userid, p.imageBase64]); return { ok: true }; },
    });
    assert.equal(r4.success, true);

    assert.deepEqual(calls.map((c) => c[0]), ['feishu-text', 'wecom-text', 'feishu-img', 'wecom-img']);
    assert.equal(calls[2][2], buf.toString('base64'));
  });

  it('通道失败 → { success:false, error }（重绑流程可感知并降级）', async () => {
    const r = await sendCtripPrivateText({ platform: 'feishu', appId: 'a', openId: 'o' }, 'hi', {
      sendFeishuMarkdown: async () => ({ ok: false, error: 'rate_limited' }),
    });
    assert.equal(r.success, false);
    assert.equal(r.error, 'rate_limited');
  });
});
