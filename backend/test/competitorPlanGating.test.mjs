// B2.2 竞争圈套餐门控行为测试：冷却档位化（free 7 天 / pro·连锁不限）、
// 跨品牌门控（competitorCrossBrandEnabled）、超限提交明确报错（修复静默截断 3）、爷爷条款。
// 真测试库隔离约定同 aibotRoutes：专属库名，绝不连生产库。
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import http from 'node:http';
import jwt from 'jsonwebtoken';

import hotelsRoutes from '../src/routes/hotels.mjs';
import User from '../src/models/User.mjs';
import MonitorList from '../src/models/MonitorList.mjs';
import { DEFAULT_PLAN_DEFINITIONS } from '../src/services/entitlements.mjs';
import { normalizeCompetitorRows } from '../src/services/nearbyContext.mjs';
import { connectTestDb, disconnectTestDb, resetTables } from '../test-support/db.mjs';

const TABLES = ['users', 'monitor_lists', 'system_configs'];

let server;
let baseUrl;
let seq = 0;

async function api(method, path, { token, body } = {}) {
  const res = await fetch(`${baseUrl}${path}`, {
    method,
    headers: {
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(body ? { 'Content-Type': 'application/json' } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  let json = null;
  try { json = await res.json(); } catch {}
  return { status: res.status, body: json };
}

function tokenFor(u) {
  return jwt.sign({ userId: String(u._id) }, process.env.JWT_SECRET || 'dev_secret');
}

async function createUser(extra = {}) {
  seq += 1;
  return User.create({
    username: `cpg-${Date.now()}-${seq}`,
    nickname: `竞对门控${seq}`,
    passwordHash: 'x',
    ...extra,
  });
}

async function addHotel(user, hotelId, extra = {}) {
  return MonitorList.create({
    userId: user._id,
    hotelId,
    name: `店${hotelId}`,
    providerId: 'jinjiang',
    providerHotelId: `jj-${hotelId}`,
    city: '郑州',
    cityCode: 'CGQ',
    lat: 34.75,
    lng: 113.62,
    ...extra,
  });
}

const jj = (i) => ({ hotelId: `jj-h${i}`, name: `锦江候选${i}`, providerId: 'jinjiang', distance: i * 100 });
const hz = (i) => ({ hotelId: `huazhu:hz-h${i}`, name: `华住候选${i}`, providerId: 'huazhu', distance: i * 100 });

describe('B2.2 竞争圈套餐门控 · entitlements 字段', () => {
  it('冷却/跨品牌字段三档值符合设计', () => {
    const [free, pro, chain] = ['free', 'pro', 'enterprise'].map((c) => DEFAULT_PLAN_DEFINITIONS.find((p) => p.code === c));
    assert.equal(free.competitorChangeCooldownDays, 7, 'free 7 天冷却');
    assert.equal(pro.competitorChangeCooldownDays, 0, 'pro 不限');
    assert.equal(chain.competitorChangeCooldownDays, 0, '连锁不限');
    assert.equal(free.competitorCrossBrandEnabled, false, 'free 仅本集团');
    assert.equal(pro.competitorCrossBrandEnabled, true);
    assert.equal(chain.competitorCrossBrandEnabled, true);
  });

  it('normalizeCompetitorRows 默认 3 不变；显式 Infinity 不截断（PUT 真实行数守护）', () => {
    const rows = [1, 2, 3, 4, 5].map((i) => ({ hotelId: `H${i}`, name: `酒店${i}`, providerId: 'jinjiang', distance: i }));
    assert.equal(normalizeCompetitorRows(rows).length, 3, '不传参默认 3（旧行为保持）');
    assert.equal(normalizeCompetitorRows(rows, Number.POSITIVE_INFINITY).length, 5, 'Infinity = 不截断');
    assert.equal(normalizeCompetitorRows(rows, 5).length, 5);
  });
});

describe('B2.2 竞争圈套餐门控 · PUT 行为（真测试库）', () => {
  before(async () => {
    await connectTestDb();
    await resetTables(TABLES);
    const app = express();
    app.use(express.json());
    app.use('/api/hotels', hotelsRoutes);
    server = http.createServer(app).listen(0);
    baseUrl = `http://127.0.0.1:${server.address().port}`;
  });

  after(async () => {
    if (server) await new Promise((resolve) => server.close(resolve));
    await resetTables(TABLES);
    await disconnectTestDb();
  });

  it('免费档：首次改圈成功并写入 7 天冷却；冷却期内再改 429', async () => {
    const u = await createUser({ plan: 'free' });
    await addHotel(u, 'H-FREE-CD');
    const path = '/api/hotels/monitor/H-FREE-CD/competitors';
    const first = await api('PUT', path, { token: tokenFor(u), body: { competitors: [jj(1), jj(2), jj(3)] } });
    assert.equal(first.status, 200);
    assert.equal(first.body.competitorHotels.length, 3);
    const days = (new Date(first.body.competitorNextAdjustAt).getTime() - Date.now()) / 86400000;
    assert.ok(days > 6 && days <= 7.05, `冷却应约 7 天，实际 ${days.toFixed(2)} 天`);
    const second = await api('PUT', path, { token: tokenFor(u), body: { competitors: [jj(1)] } });
    assert.equal(second.status, 429);
    assert.equal(second.body.code, 'competitor_cooldown');
  });

  it('专业版：无冷却（连续改两次均成功）且不写冷却标记', async () => {
    const u = await createUser({ plan: 'pro', planExpiry: new Date('2099-01-01') });
    await addHotel(u, 'H-PRO-CD');
    const path = '/api/hotels/monitor/H-PRO-CD/competitors';
    const first = await api('PUT', path, { token: tokenFor(u), body: { competitors: [jj(1)] } });
    assert.equal(first.status, 200);
    assert.equal(first.body.competitorNextAdjustAt, null, 'pro 冷却 0 天 → 标记为 null');
    const second = await api('PUT', path, { token: tokenFor(u), body: { competitors: [jj(2)] } });
    assert.equal(second.status, 200, 'pro 连续改圈不受冷却限制');
  });

  it('专业版：可保存 5 家（修复旧代码静默截断为 3 家）', async () => {
    const u = await createUser({ plan: 'pro', planExpiry: new Date('2099-01-01') });
    await addHotel(u, 'H-PRO-L5');
    const res = await api('PUT', '/api/hotels/monitor/H-PRO-L5/competitors', {
      token: tokenFor(u),
      body: { competitors: [jj(1), jj(2), jj(3), jj(4), jj(5)] },
    });
    assert.equal(res.status, 200);
    assert.equal(res.body.competitorHotels.length, 5, 'pro 上限 5 家必须能存满，不得静默截断');
  });

  it('连锁版：可保存 10 家', async () => {
    const u = await createUser({ plan: 'enterprise', planExpiry: new Date('2099-01-01') });
    await addHotel(u, 'H-CHAIN-L10');
    const res = await api('PUT', '/api/hotels/monitor/H-CHAIN-L10/competitors', {
      token: tokenFor(u),
      body: { competitors: Array.from({ length: 10 }, (_, i) => jj(i + 1)) },
    });
    assert.equal(res.status, 200);
    assert.equal(res.body.competitorHotels.length, 10);
  });

  it('免费档：提交 4 家超上限返回 400 明确报错', async () => {
    const u = await createUser({ plan: 'free' });
    await addHotel(u, 'H-FREE-LIM');
    const res = await api('PUT', '/api/hotels/monitor/H-FREE-LIM/competitors', {
      token: tokenFor(u),
      body: { competitors: [jj(1), jj(2), jj(3), jj(4)] },
    });
    assert.equal(res.status, 400);
    assert.match(res.body.error, /上限/);
  });

  it('免费档：新增跨品牌候选被拒（400 cross_brand_not_allowed）', async () => {
    const u = await createUser({ plan: 'free' });
    await addHotel(u, 'H-FREE-XB');
    const res = await api('PUT', '/api/hotels/monitor/H-FREE-XB/competitors', {
      token: tokenFor(u),
      body: { competitors: [jj(1), hz(1)] },
    });
    assert.equal(res.status, 400);
    assert.equal(res.body.code, 'cross_brand_not_allowed');
  });

  it('免费档：存量跨品牌店爷爷保用（保留已选不新增可保存）', async () => {
    const u = await createUser({ plan: 'free' });
    await addHotel(u, 'H-FREE-GF', {
      competitorHotels: [{ hotelId: 'huazhu:hz-h1', providerId: 'huazhu', providerHotelId: 'hz-h1', name: '华住存量店', distance: 100 }],
      competitorUpdatedAt: new Date(Date.now() - 9 * 86400000),
      competitorNextAdjustAt: null,
    });
    const res = await api('PUT', '/api/hotels/monitor/H-FREE-GF/competitors', {
      token: tokenFor(u),
      body: { competitors: [jj(1), hz(1)] },
    });
    assert.equal(res.status, 200, '存量已选的华住店保用，不得被跨品牌门控误伤');
    assert.equal(res.body.competitorHotels.length, 2);
  });

  it('专业版：跨品牌新增允许', async () => {
    const u = await createUser({ plan: 'pro', planExpiry: new Date('2099-01-01') });
    await addHotel(u, 'H-PRO-XB');
    const res = await api('PUT', '/api/hotels/monitor/H-PRO-XB/competitors', {
      token: tokenFor(u),
      body: { competitors: [jj(1), hz(1)] },
    });
    assert.equal(res.status, 200);
    assert.equal(res.body.competitorHotels.length, 2);
  });
});
