// B3 判定统一与过渡字段清理行为测试：
// 1) competitorManageEnabled 从 entitlements/profile/hotels 响应彻底移除（三档全 true 零区分度死代码）
// 2) buildPlanPayload 改读 entitlements（overviewLimit=hotelLimit；过期付费档按 free 结算；planRank 仅 UI 徽章）
// 3) requirePlan 中间件删除后 free 可进竞争圈 PUT（真约束只剩冷却/超限/跨品牌）
// 4) 'api' 档死分支与 planMap 直读（无过期结算）模式全库清零
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import http from 'node:http';
import jwt from 'jsonwebtoken';

import User from '../src/models/User.mjs';
import { getUserEntitlements } from '../src/services/entitlements.mjs';
import { buildPlanPayload, planRank } from '../src/routes/aiAdvice.mjs';
import hotelsRoutes from '../src/routes/hotels.mjs';
import authRoutes from '../src/routes/auth.mjs';
import creditsRoutes from '../src/routes/credits.mjs';
import { stripStockFields } from '../src/routes/monitor.mjs';
import { connectTestDb, disconnectTestDb, resetTables } from '../test-support/db.mjs';

const TABLES = ['users', 'monitor_lists', 'system_configs', 'credit_accounts', 'credit_ledgers'];

// 17 字段清单（B4 前端门控数据源契约：/auth/me 与 /credits/plans 下发）
const ENTITLEMENT_KEYS = [
  'hotelLimit', 'monitorIntervalMin',
  'competitorLimit', 'competitorCrossBrandEnabled', 'competitorChangeCooldownDays',
  'instantScrapeDailyLimit',
  'stockFieldVisible', 'premiumCompareEnabled',
  'alertActiveRuleLimit', 'alertCustomRuleEnabled',
  'aiAdviceMonthlyLimit', 'aiDailyReportEnabled',
  'wecomBotLimit', 'wecomGroupNotifyEnabled', 'multiChannelEnabled',
  'reportsAdvancedEnabled',
];

// 跨平台根目录：本文件位于 <repo>/backend/test，故 backend 根 = ..，仓库根 = backend/..
const BACKEND_ROOT = fileURLToPath(new URL('..', import.meta.url));
const ROOT = path.resolve(BACKEND_ROOT, '..');

// 跨平台源码检索：替代 grep，避免依赖 shell / 平台。
function walkFiles(dir, ext, acc = []) {
  for (const name of readdirSync(dir)) {
    if (name === 'node_modules' || name === '.git') continue;
    const full = path.join(dir, name);
    const st = statSync(full);
    if (st.isDirectory()) walkFiles(full, ext, acc);
    else if (!ext || full.endsWith(ext)) acc.push(full);
  }
  return acc;
}

function grepLines(needle, dir, ext = '.mjs') {
  const out = [];
  for (const file of walkFiles(dir, ext)) {
    const text = readFileSync(file, 'utf8');
    text.split(/\r?\n/).forEach((line, i) => {
      if (line.includes(needle)) out.push(`${path.relative(dir, file)}:${i + 1}:${line.trim()}`);
    });
  }
  return out;
}

let server, baseUrl;

function tokenFor(user) {
  return jwt.sign({ userId: String(user._id) }, process.env.JWT_SECRET || 'dev_secret');
}

function api(method, url, { token, body } = {}) {
  return fetch(`${baseUrl}${url}`, {
    method,
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
}

async function createUser({ plan = 'free', planExpiry = null } = {}) {
  return User.create({
    username: `u_b3_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
    passwordHash: 'x',
    plan,
    // 付费档无 planExpiry 会被 resolveActivePlan 判为过期按 free 结算；默认给未来 30 天
    planExpiry: planExpiry ?? (plan !== 'free' ? new Date(Date.now() + 30 * 86400000) : planExpiry),
  });
}

describe('B3 判定统一与过渡字段清理', () => {
  before(async () => {
    process.env.JWT_SECRET ||= 'dev_secret';
    await connectTestDb();
    await resetTables(TABLES);

    const app = express();
    app.use(express.json());
    app.use('/api/hotels', hotelsRoutes);
    app.use('/api/auth', authRoutes);
    app.use('/api/credits', creditsRoutes);
    server = await new Promise((resolve) => {
      const srv = http.createServer(app);
      srv.listen(0, '127.0.0.1', () => resolve(srv));
    });
    baseUrl = `http://127.0.0.1:${server.address().port}`;
  });

  after(async () => {
    if (server) await new Promise((resolve) => server.close(resolve));
    await resetTables(TABLES);
    await disconnectTestDb();
  });

  // ---- 1) entitlements 三档无 competitorManageEnabled 键 ----
  test('entitlements：三档结果均不含 competitorManageEnabled（过渡字段已删）', async () => {
    for (const plan of ['free', 'pro', 'enterprise']) {
      const u = await createUser({ plan });
      const ent = await getUserEntitlements(u);
      assert.equal(ent.code, plan);
      assert.ok(!('competitorManageEnabled' in ent), `${plan} 档不应再含 competitorManageEnabled`);
    }
  });

  // ---- 2) buildPlanPayload：entitlements 语义 ----
  test('buildPlanPayload free：overviewLimit=hotelLimit=1、canSwitchHotel=false、深度字段恒 true', async () => {
    const u = await createUser({ plan: 'free' });
    const plan = await buildPlanPayload(u);
    assert.equal(plan.code, 'free');
    assert.equal(plan.rank, 0);
    assert.equal(plan.label, '免费版');
    assert.equal(plan.permissions.overviewLimit, 1);
    assert.equal(plan.permissions.canSwitchHotel, false);
    assert.equal(plan.permissions.canSeeFullDetail, true);
    assert.equal(plan.permissions.canSeeAllOverview, true);
  });

  test('buildPlanPayload pro：overviewLimit=3、rank=1、canSwitchHotel=true', async () => {
    const u = await createUser({ plan: 'pro' });
    const plan = await buildPlanPayload(u);
    assert.equal(plan.code, 'pro');
    assert.equal(plan.rank, 1);
    assert.equal(plan.label, '专业版');
    assert.equal(plan.permissions.overviewLimit, 3);
    assert.equal(plan.permissions.canSwitchHotel, true);
  });

  test('buildPlanPayload 连锁：overviewLimit=20、rank=2、label=连锁版', async () => {
    const u = await createUser({ plan: 'enterprise' });
    const plan = await buildPlanPayload(u);
    assert.equal(plan.code, 'enterprise');
    assert.equal(plan.rank, 2);
    assert.equal(plan.label, '连锁版');
    assert.equal(plan.permissions.overviewLimit, 20);
  });

  test('buildPlanPayload 过期 pro：按 free 结算（code=free、overviewLimit=1、rank=0）', async () => {
    const u = await createUser({ plan: 'pro', planExpiry: new Date(Date.now() - 86400000) });
    const plan = await buildPlanPayload(u);
    assert.equal(plan.code, 'free');
    assert.equal(plan.rank, 0);
    assert.equal(plan.label, '免费版');
    assert.equal(plan.permissions.overviewLimit, 1);
    assert.equal(plan.permissions.canSwitchHotel, false);
  });

  test('planRank：free=0/pro=1/enterprise=2，api 回落 free 语义', async () => {
    assert.equal(planRank('free'), 0);
    assert.equal(planRank('pro'), 1);
    assert.equal(planRank('enterprise'), 2);
    assert.equal(planRank('api'), 0); // api 档已删除，无专用分支
  });

  // ---- 3) PUT 竞争圈：free 过门（无监控店 404，证明旧 403 门控已删） ----
  test('free PUT 竞争圈无店 → 404（进入 handler，不再被 competitorManageEnabled 403 拦截）', async () => {
    const u = await createUser({ plan: 'free' });
    const r = await api('PUT', '/api/hotels/monitor/H-b3-404/competitors', {
      token: tokenFor(u),
      body: { competitors: [] },
    });
    assert.equal(r.status, 404);
    const body = await r.json();
    assert.ok(body.error.includes('我的酒店不存在'));
  });

  // ---- 4) 源码断言：死代码/孤儿模式清零 ----
  test('源码：后端全库无 competitorManageEnabled 引用', async () => {
    const out = grepLines('competitorManageEnabled', path.join(BACKEND_ROOT, 'src'), '.mjs').join('\n');
    assert.equal(out.trim(), '');
  });

  test('源码：requirePlan 实现已删除、src 无调用', async () => {
    const mw = readFileSync(path.join(BACKEND_ROOT, 'src/middleware/auth.mjs'), 'utf8');
    assert.ok(!mw.includes('requirePlan'), 'middleware/auth.mjs 应无 requirePlan 残留');
    const out = grepLines('requirePlan(', path.join(BACKEND_ROOT, 'src'), '.mjs').join('\n');
    assert.equal(out.trim(), '', 'src 不应有 requirePlan 调用/定义');
  });

  test('源码：aiAdvice/monitor 无 planMap 直读模式（过期结算统一走 getUserEntitlements）', async () => {
    for (const f of ['src/routes/aiAdvice.mjs', 'src/routes/monitor.mjs']) {
      const src = readFileSync(path.join(BACKEND_ROOT, f), 'utf8');
      assert.ok(!src.includes('planMap.get('), `${f} 不应再有 planMap.get 直读（无过期结算的权益泄漏模式）`);
      assert.ok(!src.includes('PLAN_DEFAULTS'), `${f} 不应再有 PLAN_DEFAULTS 兜底`);
      assert.ok(src.includes('getUserEntitlements'), `${f} 应经 getUserEntitlements 取 planDef`);
    }
  });

  test("源码：aiAdvice 无 'api' 档死分支（planRank/label）", async () => {
    const src = readFileSync(path.join(BACKEND_ROOT, 'src/routes/aiAdvice.mjs'), 'utf8');
    assert.ok(!src.includes("=== 'api'"), "aiAdvice.mjs 不应再有 'api' 档字面量比较");
    assert.ok(!src.includes('API版'));
  });

  test('源码：前端 Competitors.vue/hotels.ts/profile.ts 无 competitorManageEnabled', async () => {
    const out = grepLines('competitorManageEnabled', path.join(ROOT, 'frontend-h5', 'src'), null).join('\n');
    assert.equal(out.trim(), '');
  });

  // ---- 5) B4 门控数据源：/auth/me 与 /credits/plans 下发 entitlements 全量 ----
  test('GET /auth/me：返回 entitlements 全量（17 字段契约键齐备）', async () => {
    const u = await createUser({ plan: 'pro' });
    const r = await api('GET', '/api/auth/me', { token: tokenFor(u) });
    assert.equal(r.status, 200);
    const body = await r.json();
    assert.ok(body.entitlements && typeof body.entitlements === 'object', '/auth/me 应含 entitlements 对象');
    assert.equal(body.entitlements.code, 'pro');
    for (const key of ENTITLEMENT_KEYS) {
      assert.ok(key in body.entitlements, `entitlements 应含 ${key}`);
    }
  });

  test('GET /auth/me 过期 pro：entitlements 按 free 结算（与后端门控同源）', async () => {
    const u = await createUser({ plan: 'pro', planExpiry: new Date(Date.now() - 86400000) });
    const r = await api('GET', '/api/auth/me', { token: tokenFor(u) });
    const body = await r.json();
    assert.equal(body.entitlements.code, 'free');
    assert.equal(body.entitlements.wecomBotLimit, 0);
    assert.equal(body.entitlements.aiDailyReportEnabled, false);
  });

  test('GET /credits/plans：三档 17 字段定义全量下发（套餐对比页数据源）', async () => {
    const u = await createUser({ plan: 'free' });
    const r = await api('GET', '/api/credits/plans', { token: tokenFor(u) });
    assert.equal(r.status, 200);
    const body = await r.json();
    assert.ok(Array.isArray(body.plans));
    assert.deepEqual(body.plans.map((p) => p.code), ['free', 'pro', 'enterprise']);
    for (const p of body.plans) {
      for (const key of ENTITLEMENT_KEYS) {
        assert.ok(key in p, `${p.code} 档应含 ${key}`);
      }
    }
    const free = body.plans.find((p) => p.code === 'free');
    const pro = body.plans.find((p) => p.code === 'pro');
    assert.equal(free.wecomBotLimit, 0);
    assert.equal(pro.wecomBotLimit, 1);
    assert.equal(free.aiDailyReportEnabled, false);
    assert.equal(pro.aiDailyReportEnabled, true);
  });
});

// B4 补漏：stockFieldVisible=false 时 compare 竞对/本店房型库存不透传（防抓包，对齐 sanitizeRoomList 语义）
describe('stripStockFields：免费版 compare 房型库存裁剪', () => {
  test('competitorRooms/myRooms 的 stock 删除、紧张类 status 清空、其他 status 保留', () => {
    const payload = {
      competitorRooms: {
        C1: [
          { name: '标间', minPrice: 120, stock: 5, status: '有房' },
          { name: '大床房', minPrice: 150, stock: 0, status: '售罄' },
        ],
      },
      myRooms: [{ name: '标间', minPrice: 100, stock: 3, status: '紧张' }],
      matrix: [{ hotelId: 'C1', minPrice: 120 }],
      stockCompare: { rows: [] },
    };
    const out = stripStockFields(payload);
    assert.equal('stock' in out.competitorRooms.C1[0], false);
    assert.equal(out.competitorRooms.C1[0].status, '有房');
    assert.equal('stock' in out.competitorRooms.C1[1], false);
    assert.equal(out.competitorRooms.C1[1].status, '');
    assert.equal('stock' in out.myRooms[0], false);
    assert.equal(out.myRooms[0].status, '');
    // 不越界：premium 字段归 stripPremiumFields 管，此处原样透传
    assert.deepEqual(out.stockCompare, { rows: [] });
    // 原对象不被篡改（裁剪基于拷贝，缓存 payload 安全）
    assert.equal(payload.competitorRooms.C1[0].stock, 5);
    assert.equal(payload.myRooms[0].stock, 3);
  });
});
