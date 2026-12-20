// ops/scripts/user-journey-remote.mjs
// 以「真实用户」视角走完整流程（云端 http://113.44.133.77:3000）：
//   注册 → 登录 → 首页(监控状态) → 搜索真实酒店 → 加入我的酒店 → 设置竞争圈 →
//   监控详情 → 竞争圈对比 → 预警中心 → AI 建议 → 套餐/积分 → 我的 → 免费档门控
// 只建 1 个测试用户 + 1 家真实酒店；末尾打印清理 SQL。
import { randomBytes } from 'node:crypto';

const BASE = (process.env.BASE_URL || 'http://113.44.133.77:3000').replace(/\/$/, '');
const stamp = Date.now().toString(36) + randomBytes(2).toString('hex');
const USERNAME = `journey_${stamp}`;
const PASSWORD = 'journey_Pass123';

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

async function main() {
  console.log(`\n=== 用户全流程实测 @ ${BASE} ===`);
  const t = (s) => `[${s}]`;

  // 1) 打开 App → 健康
  {
    const r = await req('GET', '/api/health');
    rec(r.status === 200 && r.data?.status === 'ok', '① 打开应用/健康', `env=${r.data?.env}`);
  }
  // 2) 注册
  const reg = await req('POST', '/api/auth/register', { body: { username: USERNAME, password: PASSWORD, nickname: '实测用户' } });
  rec(reg.status === 200 && !!reg.data?.token, '② 注册新账号', `status=${reg.status} user=${USERNAME}`);
  let token = reg.data?.token || '';
  // 3) 登录（用密码再登一次，验证登录链路）
  {
    const r = await req('POST', '/api/auth/login', { body: { username: USERNAME, password: PASSWORD } });
    rec(r.status === 200 && !!r.data?.token, '③ 退出后重新登录', `status=${r.status}`);
    if (r.data?.token) token = r.data.token;
  }
  // 4) 登录态 → 我的信息
  {
    const r = await req('GET', '/api/auth/me', { token });
    rec(r.status === 200 && (r.data?.user?.username === USERNAME || r.data?.username === USERNAME), '④ 我的信息 /auth/me', `plan=${r.data?.entitlements?.code}`);
  }
  // 5) 首页：我的酒店监控状态（驾驶舱数据源）
  {
    const r = await req('GET', '/api/monitor/status?status=all&includeTrend=1', { token });
    rec(r.status === 200 && Array.isArray(r.data?.statuses), '⑤ 首页驾驶舱（监控状态）', `statuses=${r.data?.statuses?.length ?? 0}`);
  }
  // 6) 搜索真实酒店
  let hotel = null;
  {
    const r = await req('GET', `/api/hotels/search?q=${encodeURIComponent('维也纳')}&city=${encodeURIComponent('上海')}&providerId=jinjiang`, { token });
    const list = r.data?.results || [];
    hotel = list[0] || null;
    rec(r.status === 200 && list.length > 0, '⑥ 搜索酒店（真实数据）', `命中=${list.length} 首家=${hotel?.name || ''}`);
  }
  if (!hotel) { return finish(); }

  // 7) 加入「我的酒店」
  let storedHotelId = '';
  {
    const r = await req('POST', '/api/hotels/monitor', {
      token,
      body: {
        providerId: hotel.providerId || 'jinjiang', providerHotelId: hotel.providerHotelId,
        name: hotel.name, brand: hotel.brand || '', city: hotel.city || '上海',
        cityCode: hotel.cityCode || '', lat: hotel.lat, lng: hotel.lng, address: hotel.address || '',
      },
    });
    storedHotelId = r.data?.item?.hotelId || '';
    rec(r.status === 200 && r.data?.ok, '⑦ 加入我的酒店', `hotelId=${storedHotelId}`);
  }
  // 8) 设竞争圈：取附近候选里 2 家竞对
  {
    const near = await req('GET', `/api/hotels/nearby?lat=${hotel.lat}&lng=${hotel.lng}&radius=3`, { token });
    const cand = (near.data?.results || near.data?.rows || near.data?.candidates || []).slice(0, 2);
    // 若附近无候选，用搜索到同城的其它两家兜底
    let competitors = cand.map((c) => ({ hotelId: c.hotelId, providerId: c.providerId, providerHotelId: c.providerHotelId, name: c.name, brand: c.brand, city: c.city, cityCode: c.cityCode, distance: c.distance }));
    if (competitors.length < 2) {
      const s2 = await req('GET', `/api/hotels/search?q=${encodeURIComponent('酒店')}&city=${encodeURIComponent('上海')}&providerId=jinjiang`, { token });
      const others = (s2.data?.results || []).filter((x) => x.providerHotelId !== hotel.providerHotelId).slice(0, 2);
      competitors = others.map((c) => ({ hotelId: c.hotelId, providerId: c.providerId || 'jinjiang', providerHotelId: c.providerHotelId, name: c.name, brand: c.brand, city: c.city, cityCode: c.cityCode }));
    }
    const r = await req('PUT', `/api/hotels/monitor/${encodeURIComponent(storedHotelId)}/competitors`, { token, body: { competitors } });
    rec(r.status === 200 && r.data?.ok, '⑧ 设置竞争圈（本集团 2 家）', `status=${r.status} rows=${r.data?.competitorHotels?.length ?? 0}`);
    // 8b) 读回竞争圈
    const g = await req('GET', `/api/hotels/monitor/${encodeURIComponent(storedHotelId)}/competitors`, { token });
    rec(g.status === 200, '⑧b 读取竞争圈', `count=${(g.data?.competitorHotels || []).length}`);
  }
  // 9) 监控详情
  {
    const r = await req('GET', `/api/monitor/detail/${encodeURIComponent(storedHotelId)}`, { token });
    const hasRooms = Array.isArray(r.data?.latestRooms);
    rec(r.status === 200, '⑨ 监控详情页', `status=${r.status} 有房型=${hasRooms} dataDate=${r.data?.dataDate || ''}`);
  }
  // 10) 竞争圈对比
  {
    const r = await req('GET', `/api/monitor/compare/${encodeURIComponent(storedHotelId)}`, { token });
    rec(r.status === 200 && Array.isArray(r.data?.matrix), '⑩ 竞争圈对比页', `keys=${r.data ? Object.keys(r.data).length : 0}`);
  }
  // 11) 预警中心
  {
    const s = await req('GET', '/api/alerts/summary', { token });
    const l = await req('GET', '/api/alerts?status=pending', { token });
    rec(s.status === 200 && l.status === 200, '⑪ 决策中心·预警列表/汇总', `summary=${s.status} list=${l.status}`);
    const rules = await req('GET', '/api/alerts/rules', { token });
    rec(rules.status === 200, '⑪b 预警规则列表', `status=${rules.status}`);
  }
  // 12) AI 建议
  {
    const r = await req('GET', `/api/ai-advice/${encodeURIComponent(storedHotelId)}`, { token });
    rec([200, 404].includes(r.status) && r.status !== 500, '⑫ 决策中心·AI 建议', `status=${r.status}`);
  }
  // 13) 套餐 / 积分
  {
    const plans = await req('GET', '/api/credits/plans', { token });
    const ov = await req('GET', '/api/credits/overview', { token });
    rec(plans.status === 200 && Array.isArray(plans.data?.plans), '⑬ 套餐定义', `plans=${(plans.data?.plans || []).map(p => p.code).join(',')}`);
    rec(ov.status === 200, '⑬b 我的积分概览', `status=${ov.status}`);
  }
  // 14) 我的（个人中心）
  {
    const r = await req('GET', '/api/auth/me', { token });
    rec(r.status === 200 && r.data?.entitlements, '⑭ 我的·权益/套餐展示', `code=${r.data?.entitlements?.code} hotelLimit=${r.data?.entitlements?.hotelLimit}`);
  }
  // 15) 免费档门控（升级钩子）
  {
    const w = await req('GET', `/api/reports/weekly/${encodeURIComponent(storedHotelId)}`, { token });
    rec([403, 404].includes(w.status), '⑮ 免费档周报被门控（升级钩子）', `status=${w.status}`);
  }
  // 16) 免费档第二家酒店应被拦（限额）
  {
    const s2 = await req('GET', `/api/hotels/search?q=${encodeURIComponent('酒店')}&city=${encodeURIComponent('上海')}&providerId=jinjiang`, { token });
    const other = (s2.data?.results || []).find((x) => x.providerHotelId !== hotel.providerHotelId);
    const r = await req('POST', '/api/hotels/monitor', { token, body: { providerId: other?.providerId || 'jinjiang', providerHotelId: other?.providerHotelId || 'X', name: other?.name || '第二家', brand: other?.brand || '', city: '上海', cityCode: other?.cityCode || '' } });
    rec(r.status === 403, '⑯ 免费档加第 2 家→403（限额）', `status=${r.status}`);
  }

  finish();
}

function finish() {
  console.log(`\n=== 结果：PASS ${pass} / FAIL ${fail} / 共 ${pass + fail} ===`);
  console.log(`测试用户：${USERNAME}`);
  console.log(`清理：ssh root@113.44.133.77 "docker exec hotelradar-pg-min psql -U hotelradar -d hotelradar -c \\"delete from scrape_records where user_id in (select _id from users where username='${USERNAME}'); delete from monitor_lists where user_id in (select _id from users where username='${USERNAME}'); delete from alert_rules where user_id in (select _id from users where username='${USERNAME}'); delete from users where username='${USERNAME}';\\""`);
  if (fail > 0) process.exitCode = 1;
}
main().catch((e) => { console.error('FATAL', e); process.exitCode = 2; });
