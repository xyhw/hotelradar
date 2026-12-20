// ops/scripts/ctrip-collect-remote.mjs
// 验证「桌面本地携程采集 → 云端连接」全链路（真实云端 PG 落库）：
//   1) 注册测试用户
//   2) 加入一家携程酒店（hotelId = ctrip:<id>）
//   3) POST /api/desktop/ctrip/collect 提交真实结构 roomList（模拟桌面端抓到的房态响应）
//   4) 验证：201、summary(房型数/minPrice/checkIn)、幂等重复、详情可读、未监控酒店 409、登录墙 409、日期/URL 校验 400
// 仅建 1 用户 + 1 酒店，末尾打印清理 SQL。
import { randomBytes } from 'node:crypto';

const BASE = (process.env.BASE_URL || 'http://113.44.133.77:3000').replace(/\/$/, '');
const stamp = Date.now().toString(36) + randomBytes(2).toString('hex');
const USERNAME = `ctrip_${stamp}`;
const PASSWORD = 'ftest_Pass123';

let pass = 0, fail = 0;
const rec = (ok, name, detail = '') => {
  if (ok) { pass++; console.log(`  ✅ ${name}${detail ? ' — ' + detail : ''}`); }
  else { fail++; console.log(`  ❌ ${name}${detail ? ' — ' + detail : ''}`); }
};
async function req(method, path, { token, body } = {}) {
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await res.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = text; }
  return { status: res.status, data };
}

// 构造一份 ctrip getHotelRoomListInland 形态的响应（含价格与库存）
function buildRoomList({ hidePrice = false } = {}) {
  const priceInfo = hidePrice ? {} : { price: 268 };
  return {
    data: {
      hotelBasicInfo: { name: '测试携程酒店', latitude: 31.23, longitude: 121.47 },
      physicRoomMap: {
        p1: { id: 'p1', name: '高级大床房', areaInfo: { title: '25㎡' }, bedInfo: { title: '1.8m大床' }, windowInfo: { title: '有窗' }, floorInfo: { title: '5-9层' } },
        p2: { id: 'p2', name: '豪华双床房', areaInfo: { title: '30㎡' }, bedInfo: { title: '两张1.2m' }, windowInfo: { title: '有窗' }, floorInfo: { title: '6-8层' } },
      },
      saleRoomMap: {
        s1: { physicalRoomId: 'p1', name: '高级大床房', bookingStatusInfo: hidePrice ? { isHidePrice: true } : { remainRoomQuantity: 3 }, priceInfo },
        s2: { physicalRoomId: 'p2', name: '豪华双床房', bookingStatusInfo: { remainRoomQuantity: 2 }, priceInfo: { price: 358 } },
      },
      isLogin: false,
    },
  };
}

function collectBody(hotelId, over = {}) {
  return {
    idempotencyKey: `idem_${stamp}_${Math.random().toString(36).slice(2, 10)}`,
    clientInstanceId: 'cloudtest-win-001',
    clientVersion: '0.1.0',
    parserVersion: 'v1',
    hotelId,
    hotelName: '测试携程酒店',
    detailUrl: `https://hotels.ctrip.com/hotels/${hotelId}.html`,
    checkIn: '2026-12-21',
    checkOut: '2026-12-22',
    scrapedAt: new Date().toISOString(),
    roomList: buildRoomList(),
    ...over,
  };
}

async function main() {
  console.log(`\n=== 本地采集→云端连接 测试 @ ${BASE} ===`);
  const reg = await req('POST', '/api/auth/register', { body: { username: USERNAME, password: PASSWORD } });
  const token = reg.data?.token || '';
  rec(reg.status === 200 && !!token, '注册测试用户', `user=${USERNAME}`);

  const ctripHotelId = `88${stamp.slice(-6).replace(/\D/g, '')}${Date.now().toString().slice(-4)}`; // 纯数字
  // 2) 加携程酒店
  {
    const r = await req('POST', '/api/hotels/monitor', {
      token,
      body: { providerId: 'ctrip', providerHotelId: ctripHotelId, name: '测试携程酒店', city: '上海', brand: '测试', lat: 31.23, lng: 121.47 },
    });
    rec(r.status === 200 && r.data?.ok, '加入携程酒店监控（hotelId=ctrip:<id>）', `status=${r.status} hotelId=${r.data?.item?.hotelId || ''}`);
  }

  // 3) 提交本地采集（真实 roomList）
  let firstRecordId = '';
  {
    const body = collectBody(ctripHotelId);
    const r = await req('POST', '/api/desktop/ctrip/collect', { token, body });
    firstRecordId = r.data?.recordId || '';
    rec(r.status === 201 && r.data?.ok && r.data?.duplicate === false, '本地采集入库(201)', `status=${r.status} rooms=${r.data?.summary?.roomCount} minPrice=${r.data?.summary?.minPrice} checkIn=${r.data?.summary?.checkIn}`);
    rec(r.data?.summary?.roomCount === 2, '房型数正确(2)', `roomCount=${r.data?.summary?.roomCount}`);
    rec(r.data?.summary?.minPrice === 268, '最低价正确(268)', `minPrice=${r.data?.summary?.minPrice}`);
  }

  // 4) 幂等：同一 idempotencyKey 重复提交 → duplicate=true
  {
    const body = collectBody(ctripHotelId, { idempotencyKey: `idem_fixed_${stamp}` });
    const r1 = await req('POST', '/api/desktop/ctrip/collect', { token, body });
    const r2 = await req('POST', '/api/desktop/ctrip/collect', { token, body });
    rec(r1.status === 201 && r2.status === 200 && r2.data?.duplicate === true, '幂等重复提交去重', `first=${r1.status} second=${r2.status} dup=${r2.data?.duplicate}`);
    rec(r1.data?.recordId === r2.data?.recordId, '幂等返回同一条记录', `same=${r1.data?.recordId === r2.data?.recordId}`);
  }

  // 5) 详情可读（云端已落库 → 监控详情/记录能取到）
  {
    const r = await req('GET', `/api/monitor/detail/${encodeURIComponent(`ctrip:${ctripHotelId}`)}`, { token });
    rec([200].includes(r.status), '采集后监控详情可读', `status=${r.status}`);
  }

  // 6) 未监控酒店 → 409 HOTEL_NOT_MONITORED
  {
    const body = collectBody(`99${Date.now().toString().slice(-8)}`);
    const r = await req('POST', '/api/desktop/ctrip/collect', { token, body });
    rec(r.status === 409 && r.data?.code === 'HOTEL_NOT_MONITORED', '未监控酒店被拒(409)', `status=${r.status} code=${r.data?.code}`);
  }

  // 7) 登录墙：isHidePrice → 409 CTRIP_LOGIN_WALL
  {
    const body = collectBody(ctripHotelId, { roomList: buildRoomList({ hidePrice: true }) });
    const r = await req('POST', '/api/desktop/ctrip/collect', { token, body });
    rec(r.status === 409 && r.data?.code === 'CTRIP_LOGIN_WALL', '登录墙识别(409 CTRIP_LOGIN_WALL)', `status=${r.status} code=${r.data?.code}`);
  }

  // 8) 校验：离店<=入住 / detailUrl 与 id 不匹配 → 400
  {
    const bad1 = collectBody(ctripHotelId, { checkIn: '2026-12-22', checkOut: '2026-12-21' });
    const r1 = await req('POST', '/api/desktop/ctrip/collect', { token, body: bad1 });
    rec(r1.status === 400, '离店<=入住被拒(400)', `status=${r1.status}`);
    const bad2 = collectBody(ctripHotelId, { detailUrl: `https://hotels.ctrip.com/hotels/999999.html` });
    const r2 = await req('POST', '/api/desktop/ctrip/collect', { token, body: bad2 });
    rec(r2.status === 400, 'detailUrl 与酒店ID不匹配(400)', `status=${r2.status}`);
  }

  console.log(`\n=== 结果：PASS ${pass} / FAIL ${fail} / 共 ${pass + fail} ===`);
  console.log(`测试用户：${USERNAME}`);
  console.log(`清理：ssh root@113.44.133.77 "docker exec hotelradar-pg-min psql -U hotelradar -d hotelradar -c \\"delete from scrape_records where user_id in (select _id from users where username='${USERNAME}'); delete from monitor_lists where user_id in (select _id from users where username='${USERNAME}'); delete from alert_rules where user_id in (select _id from users where username='${USERNAME}'); delete from users where username='${USERNAME}';\\""`);
  if (fail > 0) process.exitCode = 1;
}
main().catch((e) => { console.error('FATAL', e); process.exitCode = 2; });
