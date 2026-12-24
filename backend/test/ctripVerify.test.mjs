// test/ctripVerify.test.mjs — P1-e：CtripSession 真实校验时间戳 + 调度入队会话门
// 策略：纯函数直接断言；服务函数全依赖注入 fake sessionModel（零 mongo）
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import CtripSession from '../src/models/CtripSession.mjs';
import { rawMongooseModel } from '../test-support/db.mjs';
import {
  isCtripSessionActive,
  recordCtripVerification,
  handleCtripLoginExpired,
} from '../src/services/ctripSessionService.mjs';
import { ctripScheduleGateOk, isCtripHotelId } from '../src/services/scheduler.mjs';

// 可链 thenable，对齐 mongoose Query 的 .lean().catch() 用法
function leanable(value) {
  const promise = Promise.resolve(value);
  const obj = {
    lean: () => obj,
    catch: (fn) => promise.catch(fn),
    then: (onFulfilled, onRejected) => promise.then(onFulfilled, onRejected),
  };
  return obj;
}

function makeSessionModel(rows = []) {
  const state = new Map(rows.map((r) => [String(r.userId), { ...r }]));
  const calls = { findOneAndUpdate: [], updateOne: [] };
  return {
    calls,
    state,
    findOne: (q) => leanable(state.get(String(q.userId)) ? { ...state.get(String(q.userId)) } : null),
    findOneAndUpdate: async (q, { $set }, opts) => {
      calls.findOneAndUpdate.push({ userId: String(q.userId), $set });
      const key = String(q.userId);
      const prev = state.get(key);
      if (!prev && !opts?.upsert) return null; // 对齐 mongoose：无 upsert 时不造行
      const next = { ...(prev || { userId: key }), ...$set };
      state.set(key, next);
      return { ...next };
    },
    updateOne: async (q, { $set }) => {
      calls.updateOne.push({ userId: String(q.userId), $set });
      const key = String(q.userId);
      state.set(key, { ...(state.get(key) || { userId: key }), ...$set });
      return { acknowledged: true };
    },
  };
}

describe('P1-e CtripSession 真实校验时间戳', () => {
  it('stores verification fields on the model contract', () => {
    const row = new (rawMongooseModel('CtripSession'))({ userId: '507f1f77bcf86cd799439011' });
    assert.equal(row.lastVerifiedAt, null);
    assert.equal(row.lastVerifiedResult, '');
  });

  it('treats only status=active as collectable', () => {
    assert.ok(isCtripSessionActive({ status: 'active' }));
    assert.ok(!isCtripSessionActive({ status: 'expired' }));
    assert.ok(!isCtripSessionActive({ status: 'rebinding' }));
    assert.ok(!isCtripSessionActive(null));
    assert.ok(!isCtripSessionActive({}));
  });

  it('records verification on an existing session row', async () => {
    const model = makeSessionModel([{ userId: 'u1', status: 'active', profileDir: '/p/u1' }]);
    const now = 1_700_000_000_000;
    const row = await recordCtripVerification('u1', 'ok', { sessionModel: model, now: () => now });

    assert.equal(model.state.get('u1').lastVerifiedResult, 'ok');
    assert.equal(new Date(model.state.get('u1').lastVerifiedAt).getTime(), now);
    assert.equal(row.lastVerifiedResult, 'ok');
  });

  it('does not create a session row for an unbound user', async () => {
    const model = makeSessionModel([]);
    assert.equal(await recordCtripVerification('ghost', 'no_session', { sessionModel: model }), null);
    assert.equal(model.calls.findOneAndUpdate.length, 1, '确实尝试过更新');
    assert.equal(model.state.size, 0, '未凭空造行（无行=未绑定，语义等价）');
  });

  it('ignores unknown verification results and empty user', async () => {
    const model = makeSessionModel([{ userId: 'u1', status: 'active' }]);
    assert.equal(await recordCtripVerification('u1', 'bogus', { sessionModel: model }), null);
    assert.equal(await recordCtripVerification('', 'ok', { sessionModel: model }), null);
    assert.equal(model.calls.findOneAndUpdate.length, 0);
  });

  it('swallows model errors', async () => {
    const model = {
      findOneAndUpdate: async () => { throw new Error('db down'); },
    };
    assert.equal(await recordCtripVerification('u1', 'ok', { sessionModel: model }), null);
  });

  it('marks login_wall / no_session when the scrape hits the wall', async () => {
    const sessionModel = makeSessionModel([{ userId: 'u1', status: 'active', profileDir: '/p/u1' }]);
    const deps = {
      sessionModel,
      resolvePushTarget: async () => null, // 无私聊目标 → 只标失效，不启动重绑
      now: () => 1_700_000_000_000,
    };

    const wall = await handleCtripLoginExpired({ userId: 'u1', hotelId: 'ctrip:1', code: 'CTRIP_LOGIN_WALL' }, deps);
    assert.equal(wall.ok, false);
    assert.equal(sessionModel.state.get('u1').lastVerifiedResult, 'login_wall');

    const noSession = await handleCtripLoginExpired({ userId: 'u1', hotelId: 'ctrip:1', code: 'CTRIP_NO_SESSION' }, deps);
    assert.equal(noSession.ok, false);
    assert.equal(sessionModel.state.get('u1').lastVerifiedResult, 'no_session');
  });
});

describe('P1-e 调度入队会话门', () => {
  it('lets ctrip hotels through only when the session is active', () => {
    assert.ok(isCtripHotelId('ctrip:123'));
    assert.ok(ctripScheduleGateOk('ctrip:123', true));
    assert.ok(!ctripScheduleGateOk('ctrip:123', false));
    assert.ok(!ctripScheduleGateOk('ctrip:123', undefined));
  });

  it('never blocks non-ctrip providers on session state', () => {
    assert.ok(ctripScheduleGateOk('WYN4500008', false));
    assert.ok(ctripScheduleGateOk('huazhu:9011845', false));
    assert.ok(ctripScheduleGateOk('WYN4500008', true));
  });
});
