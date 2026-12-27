import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import http from 'node:http';
import jwt from 'jsonwebtoken';

import hotelsRoutes from '../src/routes/hotels.mjs';
import MonitorList from '../src/models/MonitorList.mjs';
import User from '../src/models/User.mjs';
import { connectTestDb, disconnectTestDb, resetTables } from '../test-support/db.mjs';
import ScrapeJob from '../src/models/ScrapeJob.mjs';

const TABLES = ['users', 'monitor_lists', 'system_configs', 'operation_logs', 'scrape_jobs'];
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

function tokenFor(user) {
  return jwt.sign({ userId: String(user._id) }, process.env.JWT_SECRET || 'dev_secret');
}

async function createUser(plan = 'pro') {
  seq += 1;
  return User.create({
    username: `ctrip-competitor-${Date.now()}-${seq}`,
    nickname: `携程竞对${seq}`,
    passwordHash: 'x',
    plan,
  });
}

async function addMainHotel(user, hotelId = 'ctrip:111') {
  const providerHotelId = String(hotelId).replace(/^ctrip:/, '');
  return MonitorList.create({
    userId: user._id,
    hotelId,
    role: 'own',
    providerId: 'ctrip',
    providerHotelId,
    name: '我的携程酒店',
    city: '郑州',
  });
}

function competitorBody(id, name = `竞对酒店${id}`) {
  return {
    providerId: 'ctrip',
    providerHotelId: String(id),
    name,
    city: '郑州',
    address: '测试地址',
    detailUrl: `https://hotels.ctrip.com/hotels/${id}.html`,
  };
}

describe('携程竞争圈手动添加', () => {
  before(async () => {
    await connectTestDb();
    await resetTables(TABLES);
    const app = express();
    app.use(express.json());
    app.use('/api/monitor', (await import('../src/routes/monitor.mjs')).default);
    app.use('/api/hotels', hotelsRoutes);
    server = http.createServer(app).listen(0);
    baseUrl = `http://127.0.0.1:${server.address().port}`;
  });

  after(async () => {
    if (server) await new Promise((resolve) => server.close(resolve));
    await resetTables(TABLES);
    await disconnectTestDb();
  });

  it('只写入竞争圈和隐藏采集目标，新增时进入统一桌面执行队列', async () => {
    const user = await createUser();
    await addMainHotel(user);
    const token = tokenFor(user);
    const path = '/api/hotels/monitor/ctrip:111/competitors/from-ctrip';

    const added = await api('POST', path, { token, body: competitorBody(222) });
    assert.equal(added.status, 200);
    assert.equal(added.body.ok, true);
    assert.equal(added.body.competitorHotels.length, 1);
    assert.equal(added.body.competitorHotels[0].hotelId, 'ctrip:222');
    assert.equal(added.body.jobIds.length, 1);
    const job = await ScrapeJob.findById(added.body.jobIds[0]).lean();
    assert.equal(job.hotelId, 'ctrip:222');
    assert.equal(job.providerId, 'ctrip');
    assert.equal(job.source, 'competitor_add');

    const hidden = await MonitorList.findOne({ userId: user._id, hotelId: 'ctrip:222' }).lean();
    assert.equal(hidden.role, 'competitor');
    assert.equal(hidden.isActive, true);

    const mine = await api('GET', '/api/hotels/monitor', { token });
    assert.equal(mine.status, 200);
    assert.deepEqual(mine.body.list.map((row) => row.hotelId), ['ctrip:111']);

    const again = await api('POST', path, { token, body: competitorBody(222) });
    assert.equal(again.status, 200);
    assert.equal(again.body.already, true);
    const count = await MonitorList.countDocuments({ userId: user._id, hotelId: 'ctrip:222' });
    assert.equal(count, 1);
    assert.equal(await ScrapeJob.countDocuments({ userId: user._id, hotelId: 'ctrip:222' }), 1);
  });

  it('手动刷新允许将竞对 hotelId 直接加入队列', async () => {
    const user = await createUser();
    await addMainHotel(user);
    const competitor = await MonitorList.create({
      userId: user._id, hotelId: 'ctrip:777', role: 'competitor', providerId: 'ctrip',
      providerHotelId: '777', name: '已配置竞对', isActive: true,
    });
    const response = await api('POST', '/api/monitor/refresh', {
      token: tokenFor(user), body: { hotelId: competitor.hotelId },
    });
    assert.equal(response.status, 200);
    assert.equal(response.body.jobIds.length, 1);
    const job = await ScrapeJob.findById(response.body.jobIds[0]).lean();
    assert.equal(job.hotelId, competitor.hotelId);
    assert.equal(job.providerId, 'ctrip');
  });

  it('只允许向携程主店添加携程竞对', async () => {
    const user = await createUser();
    const main = await MonitorList.create({
      userId: user._id,
      hotelId: 'huazhu:111',
      role: 'own',
      providerId: 'huazhu',
      providerHotelId: '111',
      name: '我的华住酒店',
    });
    const res = await api('POST', `/api/hotels/monitor/${main.hotelId}/competitors/from-ctrip`, {
      token: tokenFor(user),
      body: competitorBody(222),
    });
    assert.equal(res.status, 400);
    assert.equal(res.body.code, 'CTRIP_MAIN_REQUIRED');
  });

  it('拒绝把自己的酒店加为竞对', async () => {
    const user = await createUser();
    await addMainHotel(user);
    await MonitorList.create({
      userId: user._id,
      hotelId: 'ctrip:333',
      role: 'own',
      providerId: 'ctrip',
      providerHotelId: '333',
      name: '我的另一家店',
    });
    const res = await api('POST', '/api/hotels/monitor/ctrip:111/competitors/from-ctrip', {
      token: tokenFor(user),
      body: competitorBody(333),
    });
    assert.equal(res.status, 409);
    assert.equal(res.body.code, 'OWN_HOTEL');
  });

  it('按套餐限制竞对数量', async () => {
    const user = await createUser('free');
    await addMainHotel(user);
    const token = tokenFor(user);
    const path = '/api/hotels/monitor/ctrip:111/competitors/from-ctrip';
    // 免费版冷却期间仍可按名额逐家添加携程竞对。
    const main = await MonitorList.findOne({ userId: user._id, hotelId: 'ctrip:111' });
    const nextAdjustAt = new Date(Date.now() + 6 * 86400000);
    main.competitorNextAdjustAt = nextAdjustAt;
    await main.save();
    for (const id of [401, 402, 403]) {
      const res = await api('POST', path, { token, body: competitorBody(id) });
      assert.equal(res.status, 200);
      assert.equal(res.body.competitorLimit, 3);
    }
    const fourth = await api('POST', path, { token, body: competitorBody(404) });
    assert.equal(fourth.status, 403);
    assert.equal(fourth.body.code, 'competitor_limit');
    const duplicate = await api('POST', path, { token, body: competitorBody(402) });
    assert.equal(duplicate.status, 200);
    assert.equal(duplicate.body.already, true);
    const edit = await api('PUT', '/api/hotels/monitor/ctrip:111/competitors', {
      token, body: { competitors: [] },
    });
    assert.equal(edit.status, 429);
    assert.equal(edit.body.code, 'competitor_cooldown');
    const saved = await MonitorList.findOne({ userId: user._id, hotelId: 'ctrip:111' }).lean();
    assert.equal(new Date(saved.competitorNextAdjustAt).getTime(), nextAdjustAt.getTime());
    assert.deepEqual(saved.competitorHotels.map((row) => row.hotelId), ['ctrip:401', 'ctrip:402', 'ctrip:403']);
  });
});
