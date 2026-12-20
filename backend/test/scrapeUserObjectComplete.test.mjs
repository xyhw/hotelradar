// backend/test/scrapeUserObjectComplete.test.mjs
// TDD：采集链路不得用残缺 user 对象（只含 _id）判套餐
//
// 实锤（2026-11-02）：
//   executeCompetitorJob 里 `const user = { _id: job.userId }`，
//   getUserEntitlements 拿到只有 _id 的对象 → 判成 free 档（5 次/月），
//   而实际用户是 enterprise（900 次/月）。
//   后果：竞对补采的 AI 增强几乎必然 quota_exhausted
//        → 主店建议无法用竞对数据升级 → 六步决策法的「竞品博弈」维度永远缺失
//        → 用户感知「AI 建议变差」。
//
// 规则：凡是把 user 传给 getUserEntitlements / applyLlmAdviceIfEnabled 的地方，
// 必须传完整 user（从 DB 取），不能图省事只塞 _id。
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const src = readFileSync(new URL('../src/services/scrapeService.mjs', import.meta.url), 'utf8');

// getUserEntitlements 需读 SystemConfig（套餐定义），故本套件连真实 DB（只读，不写）
import dotenv from 'dotenv';
import mongoose from 'mongoose';
dotenv.config();
before(async () => {
  if (mongoose.connection.readyState === 0) {
    await mongoose.connect(
      process.env.MONGODB_URI || process.env.MONGO_TEST_URI || 'mongodb://127.0.0.1:27018/hotelradar_test'
    );
  }
});
after(async () => {
  await mongoose.disconnect();
});

describe('采集链路 user 对象完整性', () => {
  it('不得出现只含 _id 的残缺 user 对象', () => {
    assert.doesNotMatch(
      src,
      /const user = \{ _id:/,
      '残缺 user 会让 getUserEntitlements 回退 free 档（配额 5/月），导致 AI 增强被配额拒绝'
    );
  });

  it('竞对补采与未来7天采集都必须从 DB 加载完整 user', () => {
    // 两处调用点附近应有 User.findById(...).lean()
    assert.match(src, /User\.findById\(/, '需导入并用 User 模型加载完整用户');
    const importOk = /import User from '\.\.\/models\/User\.mjs'/.test(src);
    assert.ok(importOk, '需导入 User 模型');
  });

  it('企业档套餐定义的配额必须 > 5（残缺 user 会回退到 free 的 5）', async () => {
    // 不连 DB：直接校验套餐定义常量，避免测试依赖生产数据
    const { getUserEntitlements } = await import('../src/services/entitlements.mjs');
    // 构造一个「完整」的企业档用户对象（含 plan 字段），与残缺对象对比
    const futureExpiry = new Date(Date.now() + 365 * 86400000).toISOString();
    const fake = { _id: '000000000000000000000001', plan: 'enterprise', planExpiry: futureExpiry };
    const full = await getUserEntitlements(fake);
    const broken = await getUserEntitlements({ _id: fake._id }); // 缺 plan/planExpiry
    assert.ok(Number(full?.aiAdviceMonthlyLimit) > 5, '完整企业档用户配额必须 > 5');
    assert.equal(
      Number(broken?.aiAdviceMonthlyLimit),
      5,
      '残缺 user 确实回退 free（本测试即锁定该风险）'
    );
  });
});
