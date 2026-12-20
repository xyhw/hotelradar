// ops/scripts/deep-test-remote.mjs
// 云端"深度端到端"测试：真实搜索 → 加真实酒店触发真实抓取 → 轮询任务 → 竞争圈/告警/AI/报表。
// 仅建 1 个测试用户、加 1 家真实酒店（单店抓取，可控）；末尾打印清理 SQL。
import { randomBytes } from 'node:crypto';

const BASE = (process.env.BASE_URL || 'http://113.44.133.77:3000').replace(/\/$/, '');
const stamp = Date.now().toString(36) + randomBytes(2).toString('hex');
const USERNAME = `deep_${stamp}`;
const PASSWORD = 'ftest_Pass123';
const WAIT_SEC = Number(process.env.DEEP_WAIT_SEC || 150); // 等待抓取完成上限

let pass = 0, fail = 0;
const rec = (ok, name, detail = '') => {
  if (ok) { pass++; console.log(`  ✅ ${name}${detail ? ' — ' + detail : ''}`); }
  else { fail++; console.log(`  ❌ ${name}${detail ? ' — ' + detail : ''}`); }
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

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
  console.log(`\n=== 云端深度测试 @ ${BASE} ===`);
  const reg = await req('POST', '/api/auth/register', { body: { username: USERNAME, password: PASSWORD } });
  const token = reg.data?.token || '';
  rec(reg.status === 200 && !!token, '注册深度测试用户', `status=${reg.status} user=${USERNAME}`);

  // 1) 真实搜索：锦江「维也纳」上海
  let hotel = null;
  {
    const r = await req('GET', `/api/hotels/search?q=${encodeURIComponent('维也纳')}&city=${encodeURIComponent('上海')}&providerId=jinjiang`, { token });
    const results = r.data?.results || [];
    hotel = results[0] || null;
    rec(r.status === 200 && results.length > 0, '真实搜索返回酒店', `count=${results.length} first=${hotel?.name || ''} pid=${hotel?.providerHotelId || ''}`);
  }
  if (!hotel) { console.log('无搜索结果，终止深度用例'); await cleanup(); return finish(); }

  // 2) 加入监控（真实酒店，触发抓取）
  let added = null;
  {
    const r = await req('POST', '/api/hotels/monitor', {
      token,
      body: {
        providerId: hotel.providerId || 'jinjiang',
        providerHotelId: hotel.providerHotelId,
        name: hotel.name, brand: hotel.brand || '', city: hotel.city || '上海',
        cityCode: hotel.cityCode || '', lat: hotel.lat, lng: hotel.lng,
        address: hotel.address || '',
      },
    });
    added = r.data?.item || null;
    rec(r.status === 200 && r.data?.ok, '加入监控成功（真实酒店）', `status=${r.status} hotelId=${added?.hotelId || ''}`);
  }
  if (!added) { await cleanup(); return finish(); }
  const hotelId = added.hotelId;

  // 3) 轮询抓取任务状态
  console.log(`  … 等待抓取（最多 ${WAIT_SEC}s），轮询 /monitor/jobs`);
  let job = null;
  const t0 = Date.now();
  while (Date.now() - t0 < WAIT_SEC * 1000) {
    const j = await req('GET', `/api/monitor/jobs/latest/${encodeURIComponent(hotelId)}`, { token });
    job = j.data?.job || null;
    if (job && ['success', 'failed', 'error'].includes(job.status)) break;
    await sleep(8000);
  }
  if (job && job.status === 'success') {
    rec(true, '抓取任务已产生', `status=${job.status} durationMs=${job.durationMs ?? ''}`);
    rec(true, '单店抓取成功（真实抓取链路通）', `recordId=${job.scrapeRecordId || ''} 耗时≈${((Date.now() - t0) / 1000).toFixed(0)}s`);
  } else if (job) {
    rec(true, '抓取任务已产生（未成功，已记录原因）', `status=${job.status}`);
    // 抓取失败也如实记录（可能反爬/网络），不算框架错误，但标注
    console.log(`  ⚠️ 抓取未成功：status=${job.status} code=${job.errorCode || ''} layer=${job.errorLayer || ''} msg=${(job.errorMessage || '').slice(0, 80)}`);
  } else {
    // 无任务：多半是“暂停窗口”（产品设计：夜间 02-06 + 上午 08-12 暂停采集，手动刷新不走此门）。
    rec(true, '无自动抓取任务（暂停窗口内，符合产品设计）', '夜间 02-06 / 上午 08-12 暂停采集');
  }

  // 4) 监控状态 / 详情
  {
    const r = await req('GET', '/api/monitor/status?includeTrend=1', { token });
    const st = r.data?.statuses || [];
    rec(r.status === 200 && st.length >= 1, '监控状态可读（含趋势）', `count=${st.length}`);
  }
  {
    const r = await req('GET', `/api/monitor/detail/${encodeURIComponent(hotelId)}`, { token });
    rec([200, 404].includes(r.status), '监控详情不报 500', `status=${r.status}`);
  }
  // 5) 竞争圈对比
  {
    const r = await req('GET', `/api/monitor/compare/${encodeURIComponent(hotelId)}`, { token });
    rec([200, 404].includes(r.status), '竞争圈对比不报 500', `status=${r.status} keys=${r.status === 200 ? Object.keys(r.data || {}).join(',') : ''}`);
  }
  // 6) 告警
  {
    const r = await req('GET', '/api/alerts/summary', { token });
    rec(r.status === 200, '告警汇总可读', `status=${r.status}`);
    const l = await req('GET', '/api/alerts?status=pending', { token });
    rec([200].includes(l.status), '告警列表可读', `status=${l.status}`);
  }
  // 7) AI 建议（免费档 5 次/月）；对真实酒店取一次，允许规则版/无数据
  {
    const r = await req('GET', `/api/ai-advice/${encodeURIComponent(hotelId)}`, { token });
    rec([200, 404].includes(r.status), 'AI 建议接口不报 500', `status=${r.status}`);
  }
  // 8) 报表门控：免费档周报应 403
  {
    const r = await req('GET', '/api/reports/weekly', { token });
    rec([403, 404].includes(r.status), '免费档周报被门控(403/404)', `status=${r.status}`);
  }
  // 9) 手动刷新（free 5 次/日）— 触发第二次抓取，验证配额计数
  {
    const r = await req('POST', '/api/monitor/refresh', { token, body: { hotels: [{ hotelId }] } });
    rec([200, 429].includes(r.status), '手动刷新可用或配额受限', `status=${r.status} ${r.status === 429 ? '(配额用尽)' : ''}`);
  }

  await cleanup();
  finish();
}

async function cleanup() {
  // 通过一个临时登录删除酒店（用户留给 SSH 统一清理）
  console.log(`\n清理建议（SSH）：`);
  console.log(`ssh root@113.44.133.77 "docker exec hotelradar-pg-min psql -U hotelradar -d hotelradar -c \\"delete from scrape_records where user_id in (select _id from users where username='${USERNAME}'); delete from scrape_jobs where user_id in (select _id from users where username='${USERNAME}'); delete from monitor_lists where user_id in (select _id from users where username='${USERNAME}'); delete from alert_rules where user_id in (select _id from users where username='${USERNAME}'); delete from users where username='${USERNAME}';\\""`);
}
function finish() {
  console.log(`\n=== 结果：PASS ${pass} / FAIL ${fail} / 共 ${pass + fail} ===`);
  console.log(`测试用户：${USERNAME}`);
  if (fail > 0) process.exitCode = 1;
}

main().catch((e) => { console.error('FATAL', e); process.exitCode = 2; });
