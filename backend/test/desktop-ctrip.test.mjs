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

function deps(overrides = {}) {
  return {
    authenticate: (req, _res, next) => { req.user = { _id: 'user1' }; next(); },
    monitorModel: {
      findOne: () => ({ lean: async () => ({ hotelId: 'ctrip:123', providerHotelId: '123', name: '测试酒店' }) }),
      find: () => ({ lean: async () => [] }),
    },
    recordModel: { findOne: () => ({ lean: async () => null }) },
    persist: async ({ payload: value }) => ({ _id: 'record1', rooms: [{ name: '大床房' }], minPrice: 399, checkIn: value.checkIn }),
    spawnCompetitorJob: async () => {},
    spawnFuture7dJob: async () => {},
    jobModel: { findOne: () => ({ lean: async () => null }), updateOne: async () => ({ matchedCount: 1 }) },
    ...overrides,
  };
}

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

test('回写本店坐标：采集带 lat/lng 且本店坐标为空时写入 MonitorList', async () => {
  let updated = null;
  const injected = deps({
    authenticate: (req, _res, next) => { req.user = { _id: '685123456789012345678901' }; next(); },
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

test('shared job completion persists a snapshot for every subscriber', async () => {
  const job = {
    _id: 'job-shared',
    userId: 'primary-user',
    providerId: 'ctrip',
    hotelId: 'ctrip:123',
    source: 'scheduler',
    sharedUserIds: ['685123456789012345678901', '685123456789012345678902'],
  };
  const hotels = [
    { _id: 'primary-hotel', userId: '685123456789012345678901', hotelId: 'ctrip:123', providerHotelId: '123', name: '测试酒店' },
    { _id: 'secondary-hotel', userId: '685123456789012345678902', hotelId: 'ctrip:123', providerHotelId: '123', name: '测试酒店' },
  ];
  const monitorQueries = [];
  const persistedUsers = [];
  const persistedHotels = [];
  const idempotencyKeys = [];
  const competitorUsers = [];
  let futureRecords = null;
  const jobUpdates = [];

  const injected = deps({
    authenticate: (req, _res, next) => { req.user = { _id: '685123456789012345678901' }; next(); },
    monitorModel: {
      findOne: () => ({ lean: async () => hotels[0] }),
      find: (filter) => {
        monitorQueries.push(filter);
        return { lean: async () => hotels };
      },
      updateOne: async () => ({ matchedCount: 1 }),
    },
    recordModel: {
      findOne: () => ({ lean: async () => null }),
    },
    persist: async ({ user, hotel, payload }) => {
      persistedUsers.push(String(user._id));
      persistedHotels.push(hotel._id);
      idempotencyKeys.push(payload.localClient.idempotencyKey);
      return { _id: `record-${user._id}`, rooms: [{ name: '大床房' }], minPrice: 399, checkIn: payload.checkIn };
    },
    spawnCompetitorJob: async (_job, user) => { competitorUsers.push(String(user._id)); },
    spawnFuture7dJob: async (_job, _user, _hotel, records) => { futureRecords = records; },
    jobModel: {
      findOne: () => ({ lean: async () => job }),
      updateOne: async (filter, update) => { jobUpdates.push({ filter, update }); return { matchedCount: 1 }; },
    },
  });

  await withServer(createDesktopCtripRouter({ deps: injected }), async (base) => {
    const response = await fetch(`${base}/api/desktop/ctrip/jobs/job-shared/complete`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ...payload, roomList: null, rooms: [{ roomType: '大床房', rates: [{ name: '页面当前价', price: 399, quota: null }] }] }),
    });
    const body = await response.json();
    assert.equal(response.status, 200, JSON.stringify(body));
  });

  assert.deepEqual(monitorQueries, [{
    userId: { $in: ['685123456789012345678901', '685123456789012345678902'] },
    providerId: 'ctrip',
    providerHotelId: '123',
  }]);
  assert.deepEqual(persistedUsers, ['685123456789012345678901', '685123456789012345678902']);
  assert.deepEqual(persistedHotels, ['primary-hotel', 'secondary-hotel']);
  assert.deepEqual(idempotencyKeys, [
    '685123456789012345678901:test-key-1234567890',
    '685123456789012345678902:test-key-1234567890',
  ]);
  assert.deepEqual(competitorUsers, ['685123456789012345678901']);
  assert.deepEqual(futureRecords.map((record) => record._id), ['record-685123456789012345678901', 'record-685123456789012345678902']);
  assert.equal(jobUpdates[0]?.update.$set.status, 'success');
});
