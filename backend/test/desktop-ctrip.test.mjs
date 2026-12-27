import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import test from 'node:test';
import { createDesktopCtripRouter } from '../src/routes/desktopCtrip.mjs';

async function withServer(router, callback) {
  const { default: express } = await import('express');
  const app = express();
  app.use(express.json());
  app.use('/api/desktop/ctrip', router);
  const server = createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try { await callback(base); } finally { await new Promise((resolve) => server.close(resolve)); }
}

const roomList = { data: { saleRoomMap: { sale: { physicalRoomId: 'r1', bookingStatusInfo: { remainRoomQuantity: 3 }, priceInfo: { price: 399 } } }, physicRoomMap: { r1: { id: 'r1', name: '大床房' } } } };
const payload = { idempotencyKey: 'test-key-1234567890', clientInstanceId: 'windows-test', clientVersion: '0.1.0', parserVersion: 'v1', hotelId: '123', hotelName: '测试酒店', detailUrl: 'https://hotels.ctrip.com/hotels/123.html', checkIn: '2026-12-15', checkOut: '2026-12-16', scrapedAt: '2026-12-13T08:00:00.000Z', roomList };
const queuedJob = { _id: 'job-1', userId: 'user1', providerId: 'ctrip', hotelId: 'ctrip:123', hotelName: '测试酒店', source: 'competitor_add', status: 'queued', leaseToken: '', leaseExpiresAt: null };
function queryResult(value) { return { lean: async () => value, sort() { return this; } }; }

function deps(overrides = {}) {
  return {
    authenticate: (req, _res, next) => { req.user = { _id: 'user1' }; next(); },
    monitorModel: { findOne: () => ({ lean: async () => ({ hotelId: 'ctrip:123', providerHotelId: '123', name: '测试酒店' }) }) },
    recordModel: { findOne: () => ({ lean: async () => null }) },
    persist: async ({ payload: value }) => ({ _id: 'record1', rooms: [{ name: '大床房' }], minPrice: 399, checkIn: value.checkIn }),
    ...overrides,
  };
}

test('claims Ctrip job with lease and orders by priority', async () => {
  let claim = null
  const injected = deps({
    leaseMs: 120000,
    jobModel: {
      findOneAndUpdate: (filter, update, options) => {
        claim = { filter, update, options }
        return Promise.resolve({ ...queuedJob, status: 'running', leaseToken: update.$set.leaseToken, leaseExpiresAt: update.$set.leaseExpiresAt })
      },
    },
  })
  await withServer(createDesktopCtripRouter({ deps: injected }), async (base) => {
    const response = await fetch(`${base}/api/desktop/ctrip/jobs/claim`, { method: 'POST' })
    const body = await response.json()
    assert.equal(response.status, 200)
    assert.equal(body.job.jobId, 'job-1')
    assert.ok(body.job.leaseToken)
    assert.ok(body.job.leaseExpiresAt)
  })
  assert.deepEqual(claim.filter, { userId: 'user1', providerId: 'ctrip', status: 'queued' })
  assert.deepEqual(claim.options.sort, { priority: -1, queuedAt: 1 })
  assert.equal(claim.update.$set.status, 'running')
  assert.ok(claim.update.$set.leaseExpiresAt > new Date())
})

test('rejects Ctrip job completion when lease token is missing or stale', async () => {
  const runningJob = { ...queuedJob, status: 'running', leaseToken: 'current-token', leaseExpiresAt: new Date(Date.now() + 60000) }
  const injected = deps({
    jobModel: { findOne: () => queryResult(runningJob) },
  })
  await withServer(createDesktopCtripRouter({ deps: injected }), async (base) => {
    const response = await fetch(`${base}/api/desktop/ctrip/jobs/job-1/complete`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload),
    })
    assert.equal(response.status, 409)
    assert.equal((await response.json()).code, 'JOB_LEASE_LOST')
  })
})

test('accepts local room response and persists normalized snapshot', async () => {
  await withServer(createDesktopCtripRouter({ deps: deps() }), async (base) => {
    const response = await fetch(`${base}/api/desktop/ctrip/collect`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload) });
    assert.equal(response.status, 201);
    const body = await response.json();
    assert.equal(body.ok, true);
    assert.equal(body.summary.minPrice, 399);
  });
});

test('accepts new /hotels/detail?hotelId= detail URLs and rejects mismatched ids', async () => {
  await withServer(createDesktopCtripRouter({ deps: deps() }), async (base) => {
    const ok = await fetch(`${base}/api/desktop/ctrip/collect`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        ...payload,
        detailUrl: 'https://hotels.ctrip.com/hotels/detail?hotelId=123&checkIn=2026-12-15&checkOut=2026-12-16',
      }),
    });
    assert.equal(ok.status, 201);
    for (const detailUrl of [
      'https://hotels.ctrip.com/hotels/detail?hotelId=456&checkIn=2026-12-15&checkOut=2026-12-16',
      'https://hotels.ctrip.com/hotels/detail?checkIn=2026-12-15&checkOut=2026-12-16',
      'https://hotels.ctrip.com/hotels/list?hotelId=123',
    ]) {
      const response = await fetch(`${base}/api/desktop/ctrip/collect`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ ...payload, detailUrl }),
      });
      assert.equal(response.status, 400, detailUrl);
    }
  });
});

test('accepts Ctrip nearby-hotel SEO detail URLs when the embedded hotel ID matches', async () => {
  await withServer(createDesktopCtripRouter({ deps: deps() }), async (base) => {
    const accepted = await fetch(`${base}/api/desktop/ctrip/collect`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        ...payload,
        detailUrl: 'https://hotels.ctrip.com/hotels/Zhongmu-hotel-detail-123/Vienna-Hotel',
      }),
    });
    assert.equal(accepted.status, 201);

    const rejected = await fetch(`${base}/api/desktop/ctrip/collect`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        ...payload,
        detailUrl: 'https://hotels.ctrip.com/hotels/Zhongmu-hotel-detail-456/Vienna-Hotel',
      }),
    });
    assert.equal(rejected.status, 400);
  });
});

test('stores desktop login status and maps it for the scheduler', async () => {
  const calls = [];
  const injected = deps({
    markSessionStatus: async (userId, payload) => { calls.push({ userId, ...payload }); return {}; },
  });
  await withServer(createDesktopCtripRouter({ deps: injected }), async (base) => {
    const active = await fetch(`${base}/api/desktop/ctrip/session/status`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ status: 'active', checkedAt: '2026-12-26T01:00:00.000Z' }),
    });
    assert.equal(active.status, 200);
    const expired = await fetch(`${base}/api/desktop/ctrip/session/status`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ status: 'expired' }),
    });
    assert.equal(expired.status, 200);
  });
  assert.equal(calls.length, 2);
  assert.equal(calls[0].status, 'active');
  assert.equal(calls[0].patch.source, 'desktop');
  assert.equal(calls[0].patch.lastVerifiedResult, 'ok');
  assert.equal(calls[1].status, 'expired');
  assert.equal(calls[1].patch.lastVerifiedResult, 'login_wall');
  assert.ok(calls[1].patch.lastVerifiedAt instanceof Date);
});

test('manual desktop login confirmation marks the session as unverified without fabricating a verification result', async () => {
  let stored = null;
  const injected = deps({ markSessionStatus: async (userId, payload) => { stored = { userId, ...payload }; return {}; } });
  await withServer(createDesktopCtripRouter({ deps: injected }), async (base) => {
    const response = await fetch(`${base}/api/desktop/ctrip/session/status`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ status: 'bound_unverified', checkedAt: '2026-12-26T01:00:00.000Z' }),
    });
    assert.equal(response.status, 200);
  });
  assert.equal(stored.status, 'active');
  assert.equal(stored.patch.source, 'desktop');
  assert.equal(stored.patch.lastVerifiedResult, undefined);
  assert.equal(stored.patch.lastVerifiedAt, undefined);
});

test('回写本店坐标：采集带 lat/lng 且本店坐标为空时写入 MonitorList', async () => {
  let updated = null;
  const injected = deps({
    monitorModel: {
      findOne: () => ({ lean: async () => ({ _id: 'hotel-doc-1', hotelId: 'ctrip:123', providerHotelId: '123', name: '测试酒店', lat: null, lng: null }) }),
      updateOne: async (filter, update) => { updated = { filter, update }; return { ok: 1 }; },
    },
  });
  await withServer(createDesktopCtripRouter({ deps: injected }), async (base) => {
    const response = await fetch(`${base}/api/desktop/ctrip/collect`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ...payload, lat: 31.23, lng: 121.47 }) });
    assert.equal(response.status, 201);
  });
  assert.ok(updated, '应触发坐标回写 updateOne');
  assert.equal(updated.update.$set.lat, 31.23);
  assert.equal(updated.update.$set.lng, 121.47);
});

test('已有坐标时不覆盖：本店 lat/lng 已存在则跳过回写', async () => {
  let called = false;
  const injected = deps({
    monitorModel: {
      findOne: () => ({ lean: async () => ({ _id: 'hotel-doc-1', hotelId: 'ctrip:123', providerHotelId: '123', name: '测试酒店', lat: 30.1, lng: 120.2 }) }),
      updateOne: async () => { called = true; return { ok: 1 }; },
    },
  });
  await withServer(createDesktopCtripRouter({ deps: injected }), async (base) => {
    const response = await fetch(`${base}/api/desktop/ctrip/collect`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ...payload, lat: 31.23, lng: 121.47 }) });
    assert.equal(response.status, 201);
  });
  assert.equal(called, false, '已有坐标时不应更新');
});

test('rejects a hotel that does not belong to the current user', async () => {
  const injected = deps({ monitorModel: { findOne: () => ({ lean: async () => null }) } });
  await withServer(createDesktopCtripRouter({ deps: injected }), async (base) => {
    const response = await fetch(`${base}/api/desktop/ctrip/collect`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload) });
    assert.equal(response.status, 409);
    assert.equal((await response.json()).code, 'HOTEL_NOT_MONITORED');
  });
});

test('deduplicates repeated local submissions', async () => {
  const injected = deps({ recordModel: { findOne: () => ({ lean: async () => ({ _id: 'existing', rooms: [], minPrice: 399, checkIn: '2026-12-15' }) }) } });
  await withServer(createDesktopCtripRouter({ deps: injected }), async (base) => {
    const response = await fetch(`${base}/api/desktop/ctrip/collect`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload) });
    assert.equal(response.status, 200);
    assert.equal((await response.json()).duplicate, true);
  });
});

test('rejects missing stay dates and mismatched detail URL', async () => {
  await withServer(createDesktopCtripRouter({ deps: deps() }), async (base) => {
    for (const invalid of [
      { ...payload, checkIn: '' },
      { ...payload, checkOut: payload.checkIn },
      { ...payload, detailUrl: 'https://hotels.ctrip.com/hotel/456.html' },
    ]) {
      const response = await fetch(`${base}/api/desktop/ctrip/collect`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(invalid) });
      assert.equal(response.status, 400);
    }
  });
});

test('accepts constrained visible room prices without an API response', async () => {
  const visibleRooms = [{ roomType: '高级景观大床房', area: '', bedType: '', window: '', floor: '', maxRoom: null,
    rates: [{ name: '页面当前价', price: 202, quota: null }] }];
  let persisted = null;
  const injected = deps({ persist: async (args) => {
    persisted = args.payload;
    return { _id: 'visible-record', rooms: visibleRooms, minPrice: 202, checkIn: args.payload.checkIn };
  } });
  await withServer(createDesktopCtripRouter({ deps: injected }), async (base) => {
    const response = await fetch(`${base}/api/desktop/ctrip/collect`, { method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ...payload, roomList: null, rooms: visibleRooms }) });
    assert.equal(response.status, 201);
    assert.equal(persisted.rooms[0].rates[0].price, 202);
  });
});
