// ops/scripts/func-test-remote.mjs
//
// 云端功能测试（黑盒 HTTP），面向已部署环境（默认 http://113.44.133.77:3000）。
// 覆盖：注册/登录、鉴权边界、套餐门控、竞争圈对比、告警与 AI 接口、用户隔离。
// 设计要点：
//   - 只创建 1 个带时间戳的测试用户，只做只读查询 + 一次加监控（空 body 校验，不触发真实抓取）；
//   - 不传 lat/lng，避免触发竞对地理检索与真实抓取；
//   - 结尾打印测试用户名，便于清理；不自动删库。
//
// 用法：
//   BASE_URL=http://113.44.133.77:3000 node ops/scripts/func-test-remote.mjs
import { randomBytes } from 'node:crypto';

const BASE = (process.env.BASE_URL || 'http://113.44.133.77:3000').replace(/\/$/, '');
const stamp = Date.now().toString(36) + randomBytes(2).toString('hex');
const USERNAME = `ftest_${stamp}`;
const PASSWORD = 'ftest_Pass123';

let pass = 0, fail = 0;
const results = [];
function rec(ok, name, detail = '') {
  results.push({ ok, name, detail });
  if (ok) { pass++; console.log(`  ✅ ${name}${detail ? ' — ' + detail : ''}`); }
  else { fail++; console.log(`  ❌ ${name}${detail ? ' — ' + detail : ''}`); }
}

async function req(method, path, { token, body } = {}) {
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  let data = null;
  const text = await res.text();
  try { data = text ? JSON.parse(text) : null; } catch { data = text; }
  return { status: res.status, data };
}

async function main() {
  console.log(`\n=== 云端功能测试 @ ${BASE} ===`);

  // 0) 健康
  {
    const r = await req('GET', '/api/health');
    rec(r.status === 200 && r.data?.status === 'ok', '健康检查 /api/health', `status=${r.status} env=${r.data?.env}`);
  }

  // 1) 注册
  let token = '', userId = '';
  {
    const r = await req('POST', '/api/auth/register', { body: { username: USERNAME, password: PASSWORD, nickname: 'FT' } });
    rec(r.status === 200 && !!r.data?.token, '注册新用户', `status=${r.status} user=${r.data?.user?.username || ''}`);
    token = r.data?.token || '';
    userId = r.data?.user?._id || r.data?.user?.id || '';
  }

  // 2) 鉴权/权限边界
  {
    const r = await req('GET', '/api/auth/me');
    rec(r.status === 401, '未登录访问 /auth/me → 401', `status=${r.status}`);
  }
  {
    const r = await req('GET', '/api/auth/me', { token });
    rec(r.status === 200 && (r.data?.user?.username === USERNAME || r.data?.username === USERNAME), '登录态 /auth/me → 200', `status=${r.status}`);
    rec(!!(r.data?.entitlements), 'entitlements 下发', r.data?.entitlements ? `code=${r.data.entitlements.code} hotelLimit=${r.data.entitlements.hotelLimit} competitorLimit=${r.data.entitlements.competitorLimit} alertActiveRuleLimit=${r.data.entitlements.alertActiveRuleLimit}` : '');
  }
  {
    const r = await req('GET', '/api/admin/stats', { token });
    rec(r.status === 403 || r.status === 401, '普通用户访问 /admin → 403/401', `status=${r.status}`);
  }
  {
    // 生产应禁用 dev-login
    const r = await req('GET', '/api/auth/dev-login');
    rec(r.status === 403 || r.status === 404, 'dev-login 生产禁用', `status=${r.status}`);
  }

  // 3) 只读查询类
  {
    const r = await req('GET', '/api/hotels/monitor?status=all', { token });
    const list = r.data?.list ?? r.data;
    rec(r.status === 200 && Array.isArray(list), '我的酒店列表可读', `status=${r.status} count=${Array.isArray(list) ? list.length : 'n/a'}`);
  }
  {
    const r = await req('GET', '/api/alerts/summary', { token });
    rec(r.status === 200, '告警汇总可读', `status=${r.status}`);
  }
  {
    const r = await req('GET', '/api/alerts?status=pending', { token });
    rec(r.status === 200, '告警列表可读', `status=${r.status}`);
  }
  {
    const r = await req('GET', '/api/alerts/rules', { token });
    rec(r.status === 200, '告警规则可读', `status=${r.status}`);
  }
  {
    const r = await req('GET', '/api/monitor/status', { token });
    rec(r.status === 200 || r.status === 404, '监控状态可读', `status=${r.status}`);
  }
  {
    const r = await req('GET', '/api/credits/plans', { token });
    rec(r.status === 200 && Array.isArray(r.data?.plans), '套餐定义可读', `status=${r.status} plans=${Array.isArray(r.data?.plans) ? r.data.plans.map(p => p.code).join(',') : 'n/a'}`);
  }

  // 4a) 【PG 适配层修复验证】省略 brand（undefned 序列化）不应 500，应 200 且 brand 落空串
  //   先加这一家（此时 count=0），验完删掉腾出名额
  let nbHotels = [];
  {
    const r = await req('POST', '/api/hotels/monitor', { token, body: { providerHotelId: `FTNB-${stamp}`, name: '无品牌酒店', city: '上海', providerId: 'jinjiang' } });
    const ok = r.status === 200 && r.data?.ok;
    rec(ok, '【PG修复】省略 brand 加酒店应成功(不再 500)', `status=${r.status} brand=${r.data?.item?.brand ?? '(缺)'}`);
    if (ok && r.data?.item?.hotelId) nbHotels.push(r.data.item.hotelId);
    // 清理该条，腾出免费名额
    if (ok && r.data?.item?.hotelId) await req('DELETE', `/api/hotels/monitor/${encodeURIComponent(r.data.item.hotelId)}`, { token });
  }
  // 4b) 套餐门控：免费档第 1 家成功、第 2 家 403
  {
    const b1 = await req('POST', '/api/hotels/monitor', { token, body: { providerHotelId: `FT1-${stamp}`, name: 'FT测试酒店1', city: '上海', providerId: 'jinjiang', brand: '锦江', brandCode: '' } });
    rec(b1.status === 200 && b1.data?.ok, '免费档加第 1 家酒店成功', `status=${b1.status}`);
    const b2 = await req('POST', '/api/hotels/monitor', { token, body: { providerHotelId: `FT2-${stamp}`, name: 'FT测试酒店2', city: '上海', providerId: 'jinjiang' } });
    rec(b2.status === 403, '免费档加第 2 家 → 403(hotelLimit)', `status=${b2.status} err=${b2.data?.error || ''}`);
  }
  // 4b) 加酒店缺字段 → 400
  {
    const r = await req('POST', '/api/hotels/monitor', { token, body: { name: '缺providerId' } });
    rec(r.status === 400, '加酒店缺必填 → 400', `status=${r.status}`);
  }
  // 4d) 加完后列表应能看到
  {
    const r = await req('GET', '/api/hotels/monitor?status=all', { token });
    const list = r.data?.list ?? r.data ?? [];
    const hit = Array.isArray(list) && list.some((x) => String(x.hotelId || '').includes('FT1-'));
    rec(r.status === 200 && hit, '加酒店后列表可见（往返一致）', `count=${Array.isArray(list) ? list.length : 'n/a'}`);
  }
  // 4e) 搜索接口可用（锦江 provider）
  {
    const r = await req('GET', '/api/hotels/search?q=' + encodeURIComponent('上海') + '&city=' + encodeURIComponent('上海') + '&providerId=jinjiang', { token });
    const okShape = r.data && (Array.isArray(r.data.results) || Array.isArray(r.data.errors));
    rec(r.status === 200 && okShape, '酒店搜索接口可返回', `status=${r.status}`);
  }

  // 5) 竞争圈对比（对第 1 家酒店）；无数据时应优雅返回
  {
    const r = await req('GET', `/api/monitor/compare/${encodeURIComponent(`jinjiang_FT1-${stamp}`)}`, { token });
    rec([200, 404].includes(r.status), '竞争圈对比接口不报 500', `status=${r.status}`);
  }
  // 5b) AI 建议（对第 1 家）；新用户无数据应优雅
  {
    const r = await req('GET', `/api/ai-advice/${encodeURIComponent(`jinjiang_FT1-${stamp}`)}`, { token });
    rec([200, 404].includes(r.status), 'AI 建议接口不报 500', `status=${r.status}`);
  }

  // 6) 用户隔离：换一个用户看不到他人数据（这里验证匿名访问他人资源 401）
  {
    const r = await req('GET', '/api/hotels/monitor?status=all');
    rec(r.status === 401, '匿名访问他人酒店 → 401', `status=${r.status}`);
  }
  // 7) 清理：删除本测试加的酒店（保留用户，便于统一 SSH 清理）
  {
    const r = await req('DELETE', `/api/hotels/monitor/${encodeURIComponent(`FT1-${stamp}`)}`, { token });
    rec([200, 404].includes(r.status), '删除测试酒店（清理）', `status=${r.status}`);
  }

  console.log(`\n=== 结果：PASS ${pass} / FAIL ${fail} / 共 ${pass + fail} ===`);
  console.log(`测试用户：${USERNAME}  (id=${userId || 'n/a'})`);
  console.log(`清理建议：ssh root@113.44.133.77 "docker exec hotelradar-pg-min psql -U hotelradar -d hotelradar -c \\"delete from monitor_lists where user_id in (select id from users where username='${USERNAME}'); delete from alert_rules where user_id in (select id from users where username='${USERNAME}'); delete from users where username='${USERNAME}';\\""`);
  if (fail > 0) process.exitCode = 1;
}

main().catch((e) => { console.error('FATAL', e); process.exitCode = 2; });
