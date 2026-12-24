// B2.3 AI 研判配额（aiAdviceMonthlyLimit）+ AI 日报门控（aiDailyReportEnabled）行为测试。
// 配额语义：仅真实 LLM 调用计数（缓存命中 / LLM 未启用路径不查不记）；
// 月窗口按北京时间自然月；同 (user, hotel, 自然日) 去重；超额回退规则版建议（页面不报错）。
// 真测试库隔离约定同 aibotRoutes：专属库名，绝不连生产库。
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  applyLlmAdviceIfEnabled,
  makeCacheKey,
  shanghaiMonthStart,
  shanghaiDayStart,
} from '../src/services/aiAdviceLlm.mjs';
import OperationLog from '../src/models/OperationLog.mjs';
import RangeAdviceCache from '../src/models/RangeAdviceCache.mjs';
import SystemConfig from '../src/models/SystemConfig.mjs';
import User from '../src/models/User.mjs';
import { generateDailyReport } from '../src/services/aiDailyReportService.mjs';
import { getUserEntitlements, DEFAULT_PLAN_DEFINITIONS } from '../src/services/entitlements.mjs';
import { connectTestDb, disconnectTestDb, resetTables } from '../test-support/db.mjs';

const TABLES = ['users', 'system_configs', 'operation_logs', 'range_advice_caches'];

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const readSrc = (rel) => fs.readFileSync(path.resolve(__dirname, rel), 'utf8');

const baseAdvice = { summary: '规则版建议', sampleCount: 3, action: '保持当前价格。' };

function makeUser(overrides = {}) {
  return {
    _id: new mongoose.Types.ObjectId().toString(),
    plan: 'free',
    isActive: true,
    ...overrides,
  };
}

async function setLlmConfig(value) {
  await SystemConfig.findOneAndUpdate(
    { key: 'aiAdvice.config' },
    { key: 'aiAdvice.config', value },
    { upsert: true, new: true }
  );
}

async function seedMonthLogs(user, n) {
  await OperationLog.insertMany(
    Array.from({ length: n }, (_, i) => ({
      userId: user._id,
      action: 'ai.advice.generate',
      target: `酒店${i}`,
      detail: { hotelId: `H${i}`, scope: 'future7d' },
      result: 'success',
      createdAt: new Date(),
    }))
  );
}

let userSeq = 0;
async function createUser(overrides = {}) {
  userSeq += 1;
  return User.create({
    openid: `quota-test-${userSeq}-${Date.now()}`,
    plan: 'free',
    isActive: true,
    ...overrides,
  });
}

before(async () => {
  await connectTestDb();
  await resetTables(TABLES);
});

after(async () => {
  await resetTables(TABLES);
  await disconnectTestDb();
});

describe('B2.3 纯函数：北京时间窗口边界', () => {
  it('shanghaiMonthStart 按北京自然月（UTC 16:00 = 北京次月 1 日 0 点）', () => {
    // 2026-10-08T02:00Z = 北京 10-08 10:00 → 本月初 = 北京 10-01 00:00 = 2026-09-30T16:00Z
    assert.equal(shanghaiMonthStart(new Date('2026-10-08T02:00:00Z')).toISOString(), '2026-09-30T16:00:00.000Z');
    // 2026-10-31T20:00Z = 北京 11-01 04:00 → 本月已是 11 月 → 2026-10-31T16:00Z
    assert.equal(shanghaiMonthStart(new Date('2026-10-31T20:00:00Z')).toISOString(), '2026-10-31T16:00:00.000Z');
  });

  it('shanghaiMonthStart offsetMonths 12 月 +1 溢出到次年 1 月', () => {
    // 2026-12-15T00:00Z（北京 12-15 08:00）+1 月 → 北京 2027-01-01 00:00 = 2026-12-31T16:00Z
    assert.equal(shanghaiMonthStart(new Date('2026-12-15T00:00:00Z'), 1).toISOString(), '2026-12-31T16:00:00.000Z');
  });

  it('shanghaiDayStart 按北京自然日', () => {
    // 2026-10-08T17:30Z = 北京 10-09 01:30 → 日初 = 北京 10-09 00:00 = 2026-10-08T16:00Z
    assert.equal(shanghaiDayStart(new Date('2026-10-08T17:30:00Z')).toISOString(), '2026-10-08T16:00:00.000Z');
  });
});

describe('B2.3 entitlements 值断言', () => {
  it('默认档位：aiAdviceMonthlyLimit 5/150/900，aiDailyReportEnabled false/true/true', () => {
    const byCode = new Map(DEFAULT_PLAN_DEFINITIONS.map((p) => [p.code, p]));
    assert.equal(byCode.get('free').aiAdviceMonthlyLimit, 5);
    assert.equal(byCode.get('pro').aiAdviceMonthlyLimit, 150);
    assert.equal(byCode.get('enterprise').aiAdviceMonthlyLimit, 900);
    assert.equal(byCode.get('free').aiDailyReportEnabled, false);
    assert.equal(byCode.get('pro').aiDailyReportEnabled, true);
    assert.equal(byCode.get('enterprise').aiDailyReportEnabled, true);
  });

  it('getUserEntitlements（空 SystemConfig 走默认）含配额与日报字段', async () => {
    // 付费档必须带未来到期日（与 User.isPlanActive 同语义：无到期日 = 过期 → free 结算）
    const ent = await getUserEntitlements(makeUser({ plan: 'pro', planExpiry: new Date('2099-01-01') }));
    assert.equal(ent.aiAdviceMonthlyLimit, 150);
    assert.equal(ent.aiDailyReportEnabled, true);
  });

  it('付费档无到期日按 free 结算：与 model isPlanActive 口径一致', async () => {
    const ent = await getUserEntitlements(makeUser({ plan: 'pro', planExpiry: null }));
    assert.equal(ent.aiAdviceMonthlyLimit, 5);
    assert.equal(ent.aiDailyReportEnabled, false);
  });

  it('过期 pro 按 free 结算：无 AI 日报、配额 5', async () => {
    const ent = await getUserEntitlements(makeUser({ plan: 'pro', planExpiry: new Date('2020-01-01') }));
    assert.equal(ent.aiAdviceMonthlyLimit, 5);
    assert.equal(ent.aiDailyReportEnabled, false);
  });
});

describe('B2.3 源码断言（防回归）', () => {
  it('aiAdviceLlm.mjs：配额检查 + 同日去重记账 + 缓存命中不计', () => {
    const src = readSrc('../src/services/aiAdviceLlm.mjs');
    assert.match(src, /quota_exhausted/);
    assert.match(src, /resolveAiQuota/);
    assert.match(src, /action: 'ai\.advice\.generate'/);
    assert.match(src, /'detail\.hotelId': hotelId/); // 同 (user, hotel, 日) 去重
    assert.match(src, /status: 'fallback', reason: 'quota_exhausted'/);
  });

  it('两个 LLM 调用点均传 user（aiAdvice buildDetailForHotel / monitor detail）', () => {
    const aiAdviceSrc = readSrc('../src/routes/aiAdvice.mjs');
    const monitorSrc = readSrc('../src/routes/monitor.mjs');
    // buildDetailForHotel 内（经日报链路共用，签名已有 user）
    assert.match(aiAdviceSrc, /compareSignals,\s*\n\s*},\s*\n\s*user,/);
    assert.match(monitorSrc, /user: req\.user,\s*[\s\S]{0,220}?\}\);/);
  });

  it('日报入口 aiDailyReportEnabled 短路（getUserEntitlements 统一入口）', () => {
    const src = readSrc('../src/services/aiDailyReportService.mjs');
    assert.match(src, /skipped: 'plan_disabled'/);
    assert.match(src, /planDef\?\.aiDailyReportEnabled !== true/);
    assert.match(src, /getUserEntitlements\(user\)/);
  });
});

describe('B2.3 applyLlmAdviceIfEnabled 配额行为（真 DB）', () => {
  const llmCfg = {
    enabled: true,
    provider: 'openai-compatible',
    baseUrl: 'http://127.0.0.1:1', // 端口 1 保留地址，连接立即失败，测试不触真网络
    apiKey: 'test-key',
    model: 'test-model',
    fallbackToRules: true,
    rangeAdvice: { enabled: true, promptVersion: 'v1', cacheTtlSec: 600 },
  };

  before(async () => {
    await setLlmConfig(llmCfg);
  });

  it('满配额（free 5 条已用）→ 跳过 LLM，返回规则版建议 + quota_exhausted 元信息，不新增计数', async () => {
    const u = await createUser();
    await seedMonthLogs(u, 5);
    const before = await OperationLog.countDocuments({ userId: u._id });

    const res = await applyLlmAdviceIfEnabled({
      scope: 'future7d',
      hotel: { hotelId: 'HQ1', hotelName: '配额酒店', roomCount: null, renovationTime: '' },
      baseAdvice,
      user: u,
    });

    assert.equal(res.llmMeta.used, false);
    assert.equal(res.llmMeta.reason, 'quota_exhausted');
    assert.equal(res.llmMeta.quota.limit, 5);
    assert.ok(res.llmMeta.quota.used >= 5);
    assert.ok(res.llmMeta.quota.message.includes('升级专业版'));
    assert.ok(res.llmMeta.quota.resetAt);
    assert.equal(res.summary, baseAdvice.summary); // 规则版建议保留，页面不报错
    const after = await OperationLog.countDocuments({ userId: u._id });
    assert.equal(after, before); // 拒绝路径不计数
  });

  it('缓存命中绕过配额：满配额用户命中缓存仍返回缓存结果，不计数', async () => {
    const u = await createUser();
    await seedMonthLogs(u, 5);
    const cacheAdvice = { summary: '缓存建议', sampleCount: 3 };
    const cacheKey = makeCacheKey({ hotelId: 'HQ2', scope: 'future7d', promptVersion: 'v1', baseAdvice: cacheAdvice });
    await RangeAdviceCache.findOneAndUpdate(
      { cacheKey },
      {
        cacheKey,
        hotelId: 'HQ2',
        scope: 'future7d',
        promptVersion: 'v1',
        advice: cacheAdvice,
        expiresAt: new Date(Date.now() + 300 * 1000),
      },
      { upsert: true, new: true }
    );

    const before = await OperationLog.countDocuments({ userId: u._id });
    const res = await applyLlmAdviceIfEnabled({
      scope: 'future7d',
      hotel: { hotelId: 'HQ2', hotelName: '缓存酒店' },
      baseAdvice: cacheAdvice,
      user: u,
    });

    assert.equal(res.llmMeta.cacheHit, true);
    assert.equal(res.summary, '缓存建议');
    const after = await OperationLog.countDocuments({ userId: u._id });
    assert.equal(after, before); // 缓存命中不查不记
  });

  it('未超额且 LLM 调用失败 → 回退规则版建议，失败不记账', async () => {
    const u = await createUser(); // free limit 5，日志 0
    const res = await applyLlmAdviceIfEnabled({
      scope: 'future7d',
      hotel: { hotelId: 'HQ3', hotelName: '失败酒店' },
      baseAdvice,
      user: u,
    });

    assert.equal(res.llmMeta.used, false);
    assert.notEqual(res.llmMeta.reason, 'quota_exhausted'); // 是 LLM 网络错误而非配额拒绝
    assert.equal(res.summary, baseAdvice.summary);
    const count = await OperationLog.countDocuments({ userId: u._id, action: 'ai.advice.generate' });
    assert.equal(count, 0); // LLM 失败不烧配额
  });

  it('LLM 未启用时满配额用户也正常回退（启用检查先于配额）', async () => {
    await setLlmConfig({ ...llmCfg, enabled: false });
    try {
      const u = await createUser();
      await seedMonthLogs(u, 5);
      const res = await applyLlmAdviceIfEnabled({
        scope: 'future7d',
        hotel: { hotelId: 'HQ4', hotelName: '未启用酒店' },
        baseAdvice,
        user: u,
      });
      assert.equal(res.llmMeta.reason, 'disabled_or_missing_config');
      assert.equal(res.summary, baseAdvice.summary);
    } finally {
      await setLlmConfig(llmCfg);
    }
  });

  it('user 缺省不限不记（防御内部调用点）', async () => {
    const res = await applyLlmAdviceIfEnabled({
      scope: 'future7d',
      hotel: { hotelId: 'HQ5', hotelName: '无用户酒店' },
      baseAdvice,
      user: null,
    });
    assert.notEqual(res.llmMeta.reason, 'quota_exhausted');
    assert.equal(res.summary, baseAdvice.summary);
  });
});

describe('B2.3 generateDailyReport 套餐门控（aiDailyReportEnabled）', () => {
  it('free 用户 → skipped: plan_disabled（不推 AI 定价日报）', async () => {
    const u = await createUser({ plan: 'free' });
    const deps = {
      findUser: async () => u,
      getEntitlements: async (user) => getUserEntitlements(user),
    };
    const r = await generateDailyReport(String(u._id), 'H100', deps);
    assert.equal(r.skipped, 'plan_disabled');
  });

  it('过期 pro 按 free 结算 → skipped: plan_disabled', async () => {
    const u = await createUser({ plan: 'pro', planExpiry: new Date('2020-01-01') });
    const deps = {
      findUser: async () => u,
      getEntitlements: async (user) => getUserEntitlements(user),
    };
    const r = await generateDailyReport(String(u._id), 'H101', deps);
    assert.equal(r.skipped, 'plan_disabled');
  });

  it('有效 pro 通过套餐门后落入时间门（证明 aiDailyReportEnabled 未拦截）', async () => {
    const u = await createUser({ plan: 'pro', planExpiry: new Date('2099-01-01') });
    // 北京时间 07:00（<08:00）→ 套餐门通过后应返回 before_8
    const deps = {
      findUser: async () => u,
      getEntitlements: async (user) => getUserEntitlements(user),
      now: () => new Date('2026-10-07T23:00:00Z'),
    };
    const r = await generateDailyReport(String(u._id), 'H102', deps);
    assert.equal(r.skipped, 'before_8');
  });
});
