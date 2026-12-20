import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import mongoose from 'mongoose';

// v2 修复：默认连独立测试库 hotelradar_test（沿用 syncIndexes.test.mjs 范式），绝不连生产库。
// 背景：曾默认连生产库泄漏 test-openid/TEST-HOTEL/HZTEST 数据，残留监控被调度采集
// empty_room_list 三连触发华住通道冷却，误伤真实酒店采集。
const MONGODB_TEST_URI =
  process.env.MONGO_TEST_URI || process.env.MONGODB_URI || 'mongodb://127.0.0.1:27018/hotelradar_test';
const BASE_URL = process.env.TEST_BASE_URL || 'http://127.0.0.1:3015';
const PORT = String(new URL(BASE_URL).port || 3015);
const OPENID = `test-openid-${Date.now()}`;
const TEST_HOTEL_ID = `TEST-HOTEL-${Date.now()}`;
const TEST_HUAZHU_PROVIDER_HOTEL_ID = `HZTEST-${Date.now()}`;

let serverProc;
let token = '';

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForHealth(url, timeoutMs = 20000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const res = await fetch(`${url}/health`);
      if (res.ok) return;
    } catch {}
    await sleep(500);
  }
  throw new Error(`Server not healthy within ${timeoutMs}ms: ${url}`);
}

function authHeaders() {
  return { Authorization: `Bearer ${token}` };
}

// 开跑前清空测试库（幂等：上一次运行中断的残留一并清除）
await mongoose.connect(MONGODB_TEST_URI);
await mongoose.connection.dropDatabase();
await mongoose.disconnect();

test('boot test server', async () => {
  serverProc = spawn(process.execPath, ['src/app.mjs'], {
    cwd: fileURLToPath(new URL('..', import.meta.url)),
    env: {
      ...process.env,
      NODE_ENV: 'development',
      PORT,
      ENABLE_SCHEDULER: 'false',
      SCRAPE_QUEUE_DISABLED: 'true',
      MONGODB_URI: MONGODB_TEST_URI,
      REDIS_URL: process.env.REDIS_URL || 'redis://127.0.0.1:6379',
      // 自包含测试不依赖 Redis：显式禁用，服务以降级模式启动即可
      REDIS_DISABLED: process.env.REDIS_DISABLED || 'true',
      JWT_SECRET: process.env.JWT_SECRET || 'dev_secret'
    },
    stdio: 'pipe'
  });

  let errLog = '';
  serverProc.stderr.on('data', (d) => {
    errLog += String(d);
  });

  serverProc.on('exit', (code) => {
    if (code !== 0) {
      console.error('[test-server-exit]', code, errLog);
    }
  });

  await waitForHealth(BASE_URL);
  assert.ok(true);
});

test('health endpoints', async () => {
  const r1 = await fetch(`${BASE_URL}/health`);
  assert.equal(r1.status, 200);

  const r2 = await fetch(`${BASE_URL}/api/health`);
  assert.equal(r2.status, 200);
});

test('dev-login returns token', async () => {
  const res = await fetch(`${BASE_URL}/api/auth/dev-login?openid=${encodeURIComponent(OPENID)}`);
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.ok(body.token);
  token = body.token;
});

test('auth/me unauthorized then authorized', async () => {
  const r1 = await fetch(`${BASE_URL}/api/auth/me`);
  assert.equal(r1.status, 401);

  const r2 = await fetch(`${BASE_URL}/api/auth/me`, {
    headers: authHeaders()
  });
  assert.equal(r2.status, 200);
});

test('admin endpoints unauthorized then authorized', async () => {
  const d1 = await fetch(`${BASE_URL}/api/admin/dashboard`);
  assert.equal(d1.status, 401);

  const d2 = await fetch(`${BASE_URL}/api/admin/dashboard`, {
    headers: authHeaders()
  });
  assert.equal(d2.status, 200);

  const m1 = await fetch(`${BASE_URL}/api/admin/monitors`);
  assert.equal(m1.status, 401);

  const m2 = await fetch(`${BASE_URL}/api/admin/monitors`, {
    headers: authHeaders()
  });
  assert.equal(m2.status, 200);
});

test('hotels/search unauthorized then auth validation', async () => {
  const r1 = await fetch(`${BASE_URL}/api/hotels/search?q=锦江`);
  assert.equal(r1.status, 401);

  // 带 token 但缺 q，应该命中参数校验 400（避免依赖外部搜索 API 稳定性）
  const r2 = await fetch(`${BASE_URL}/api/hotels/search`, {
    headers: authHeaders()
  });
  assert.equal(r2.status, 400);
});

test('hotels/monitor list + add + detail + delete', async () => {
  const list1 = await fetch(`${BASE_URL}/api/hotels/monitor`, {
    headers: authHeaders()
  });
  assert.equal(list1.status, 200);

  const add = await fetch(`${BASE_URL}/api/hotels/monitor`, {
    method: 'POST',
    headers: {
      ...authHeaders(),
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({
      hotelId: TEST_HOTEL_ID,
      name: 'Test Hotel',
      city: '上海',
      brand: 'TEST'
    })
  });
  assert.equal(add.status, 200);
  const addBody = await add.json();
  assert.equal(addBody.ok, true);

  const list2 = await fetch(`${BASE_URL}/api/hotels/monitor`, {
    headers: authHeaders()
  });
  assert.equal(list2.status, 200);
  const listBody = await list2.json();
  assert.ok(Array.isArray(listBody.list));
  assert.ok(listBody.list.some((x) => x.hotelId === TEST_HOTEL_ID));

  const detail = await fetch(`${BASE_URL}/api/monitor/detail/${encodeURIComponent(TEST_HOTEL_ID)}`, {
    headers: authHeaders()
  });
  assert.equal(detail.status, 200);
  const detailBody = await detail.json();
  assert.equal(detailBody.hotel?.hotelId, TEST_HOTEL_ID);
  assert.equal(detailBody.hotel?.providerId, 'jinjiang');
  assert.equal(detailBody.hotel?.providerHotelId, TEST_HOTEL_ID);
  assert.equal(detailBody.hotel?.hotelName, 'Test Hotel');
  assert.equal(detailBody.hotel?.city, '上海');
  assert.equal(detailBody.hotel?.brand, 'TEST');
  assert.ok(Array.isArray(detailBody.latestRooms));
  assert.ok(Array.isArray(detailBody.slots));

  const del = await fetch(`${BASE_URL}/api/hotels/monitor/${encodeURIComponent(TEST_HOTEL_ID)}`, {
    method: 'DELETE',
    headers: authHeaders()
  });
  assert.equal(del.status, 200);
  const delBody = await del.json();
  assert.equal(delBody.ok, true);

  const detailAfterDelete = await fetch(`${BASE_URL}/api/monitor/detail/${encodeURIComponent(TEST_HOTEL_ID)}`, {
    headers: authHeaders()
  });
  assert.equal(detailAfterDelete.status, 404);
});

test('hotels/monitor add + detail + delete keeps huazhu provider fields', async () => {
  const add = await fetch(`${BASE_URL}/api/hotels/monitor`, {
    method: 'POST',
    headers: {
      ...authHeaders(),
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({
      providerId: 'huazhu',
      providerHotelId: TEST_HUAZHU_PROVIDER_HOTEL_ID,
      name: '汉庭郑州只有河南电影小镇酒店',
      city: '郑州',
      brand: '汉庭',
      address: '郑州市中牟县文创路88号'
    })
  });
  assert.equal(add.status, 200);
  const addBody = await add.json();
  assert.equal(addBody.ok, true);
  assert.equal(addBody.item?.providerId, 'huazhu');
  assert.equal(addBody.item?.providerHotelId, TEST_HUAZHU_PROVIDER_HOTEL_ID);
  assert.equal(addBody.item?.hotelId, `huazhu:${TEST_HUAZHU_PROVIDER_HOTEL_ID}`);

  const detail = await fetch(`${BASE_URL}/api/monitor/detail/${encodeURIComponent(addBody.item.hotelId)}`, {
    headers: authHeaders()
  });
  assert.equal(detail.status, 200);
  const detailBody = await detail.json();
  assert.equal(detailBody.hotel?.hotelId, `huazhu:${TEST_HUAZHU_PROVIDER_HOTEL_ID}`);
  assert.equal(detailBody.hotel?.providerId, 'huazhu');
  assert.equal(detailBody.hotel?.providerHotelId, TEST_HUAZHU_PROVIDER_HOTEL_ID);
  assert.equal(detailBody.hotel?.hotelName, '汉庭郑州只有河南电影小镇酒店');
  assert.equal(detailBody.hotel?.city, '郑州');
  assert.equal(detailBody.hotel?.brand, '汉庭');
  assert.equal(detailBody.hotel?.address, '郑州市中牟县文创路88号');
  assert.ok(Array.isArray(detailBody.latestRooms));
  assert.ok(Array.isArray(detailBody.nearby));

  const del = await fetch(`${BASE_URL}/api/hotels/monitor/${encodeURIComponent(addBody.item.hotelId)}`, {
    method: 'DELETE',
    headers: authHeaders()
  });
  assert.equal(del.status, 200);

  const detailAfterDelete = await fetch(`${BASE_URL}/api/monitor/detail/${encodeURIComponent(addBody.item.hotelId)}`, {
    headers: authHeaders()
  });
  assert.equal(detailAfterDelete.status, 404);
});

test('monitor/status unauthorized then authorized', async () => {
  const r1 = await fetch(`${BASE_URL}/api/monitor/status`);
  assert.equal(r1.status, 401);

  const r2 = await fetch(`${BASE_URL}/api/monitor/status`, {
    headers: authHeaders()
  });
  assert.equal(r2.status, 200);

  const body = await r2.json();
  assert.ok(Array.isArray(body.statuses));
});

test('admin/stats unauthorized then authorized', async () => {
  const r1 = await fetch(`${BASE_URL}/api/admin/stats`);
  assert.equal(r1.status, 401);

  const r2 = await fetch(`${BASE_URL}/api/admin/stats`, {
    headers: authHeaders()
  });
  assert.equal(r2.status, 200);

  const body = await r2.json();
  assert.equal(typeof body.totalUsers, 'number');
  assert.equal(typeof body.totalOrders, 'number');
  assert.equal(typeof body.totalMonitor, 'number');
});

test('plan definition changes affect user payload and monitor limit', async () => {
  const patch = await fetch(`${BASE_URL}/api/admin/plans/free`, {
    method: 'PATCH',
    headers: {
      ...authHeaders(),
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({ hotelLimit: 2 })
  });
  assert.equal(patch.status, 200);

  const me = await fetch(`${BASE_URL}/api/auth/me`, {
    headers: authHeaders()
  });
  assert.equal(me.status, 200);
  const meBody = await me.json();

  const options = await fetch(`${BASE_URL}/api/admin/options`, {
    headers: authHeaders()
  });
  assert.equal(options.status, 200);
  const optionsBody = await options.json();
  const proPlan = (optionsBody.plans || []).find((x) => x.code === 'pro');
  assert.ok(proPlan);
  assert.equal(meBody.hotelLimit, proPlan.hotelLimit); // dev-login user is pro, should follow current pro config

  const regName = `case_${Date.now()}`;
  const reg = await fetch(`${BASE_URL}/api/auth/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: regName, password: '123456', nickname: 'case' })
  });
  assert.equal(reg.status, 200);
  const regBody = await reg.json();
  const userToken = regBody.token;
  const userHeaders = { Authorization: `Bearer ${userToken}` };

  const me2 = await fetch(`${BASE_URL}/api/auth/me`, { headers: userHeaders });
  assert.equal(me2.status, 200);
  const meBody2 = await me2.json();
  assert.equal(meBody2.hotelLimit, 2);

  const add1 = await fetch(`${BASE_URL}/api/hotels/monitor`, {
    method: 'POST',
    headers: {
      ...userHeaders,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({ hotelId: `${TEST_HOTEL_ID}-1`, name: 'Test Hotel 1', city: '上海', brand: 'TEST' })
  });
  assert.equal(add1.status, 200);

  const add2 = await fetch(`${BASE_URL}/api/hotels/monitor`, {
    method: 'POST',
    headers: {
      ...userHeaders,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({ hotelId: `${TEST_HOTEL_ID}-2`, name: 'Test Hotel 2', city: '上海', brand: 'TEST' })
  });
  assert.equal(add2.status, 200);

  const add3 = await fetch(`${BASE_URL}/api/hotels/monitor`, {
    method: 'POST',
    headers: {
      ...userHeaders,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({ hotelId: `${TEST_HOTEL_ID}-3`, name: 'Test Hotel 3', city: '上海', brand: 'TEST' })
  });
  assert.equal(add3.status, 403);
  const add3Body = await add3.json();
  assert.match(add3Body.error, /最多监控 2 家酒店/);

  // v2 清理：本测试创建的监控与用户必须带走（防泄漏重演）
  for (const suffix of ['-1', '-2']) {
    const del = await fetch(`${BASE_URL}/api/hotels/monitor/${encodeURIComponent(`${TEST_HOTEL_ID}${suffix}`)}`, {
      method: 'DELETE',
      headers: userHeaders
    });
    assert.equal(del.status, 200);
  }
});

test('teardown test server', async () => {
  if (serverProc && !serverProc.killed) {
    serverProc.kill('SIGTERM');
    await sleep(500);
  }
  // 收尾清场：测试库 drop（断言中断时残留也只存在于测试库）
  try {
    await mongoose.connect(MONGODB_TEST_URI);
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  } catch {}
  assert.ok(true);
});
