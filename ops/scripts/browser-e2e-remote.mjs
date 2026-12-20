// ops/scripts/browser-e2e-remote.mjs
// 浏览器点击级端到端：用本机 Edge（Playwright channel=msedge）真实操作云端 H5。
// 注册 → 首页 → 添加我的酒店(搜真实酒店) → 我的酒店 → 竞争圈 → 决策中心。
// 每一步截图到 ops/scripts/_e2e_shots/，并收集 console 错误/失败请求。
import { chromium } from 'playwright';
import { mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const BASE = process.env.BASE_URL || 'http://113.44.133.77:3000';
const stamp = Date.now().toString(36);
const USER = `bt${stamp}`;
const PASS = 'bt_Pass123';
const shotDir = path.join(path.dirname(fileURLToPath(import.meta.url)), '_e2e_shots');
mkdirSync(shotDir, { recursive: true });

let pass = 0, fail = 0;
const rec = (ok, name, d = '') => { ok ? pass++ : fail++; console.log(`  ${ok ? '✅' : '❌'} ${name}${d ? ' — ' + d : ''}`); };
const errs = [];

async function main() {
  console.log(`\n=== 浏览器点击级 E2E @ ${BASE}  (user=${USER}) ===`);
  const browser = await chromium.launch({ channel: 'msedge', headless: true });
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, locale: 'zh-CN' });
  const page = await ctx.newPage();
  page.on('console', (m) => { if (m.type() === 'error') errs.push('[console] ' + m.text().slice(0, 160)); });
  page.on('requestfailed', (r) => errs.push('[reqfail] ' + r.url().slice(0, 120) + ' ' + (r.failure()?.errorText || '')));
  const shot = (n) => page.screenshot({ path: path.join(shotDir, n + '.png'), fullPage: false });

  // 1) 打开 → 自动跳登录
  await page.goto(BASE + '/', { waitUntil: 'networkidle', timeout: 30000 });
  rec(page.url().includes('/login'), '① 打开应用跳登录页', page.url().replace(BASE, ''));
  await shot('01_login');

  // 2) 切到「注册」tab 并填写
  await page.getByText('注册', { exact: true }).click();
  await page.locator('input[placeholder="3-32位，字母数字下划线"]').fill(USER);
  await page.locator('input[placeholder="可选"]').first().fill('浏览器实测');
  await page.locator('input[placeholder="至少6位"]').fill(PASS);
  await shot('02_register_filled');
  await page.getByRole('button', { name: '注册并登录' }).click();
  // 等待离开登录页
  await page.waitForURL((u) => !u.pathname.includes('/login'), { timeout: 20000 }).catch(() => {});
  rec(!page.url().includes('/login'), '② 注册并登录成功', page.url().replace(BASE, ''));
  await page.waitForTimeout(1200);
  await shot('03_home_after_register');

  // 3) 首页 → 点击「添加我的酒店」进入搜索
  const addBtn = page.getByRole('button', { name: '添加我的酒店' });
  if (await addBtn.count()) { await addBtn.first().click(); } else { await page.goto(BASE + '/search', { waitUntil: 'networkidle' }); }
  await page.waitForTimeout(800);
  rec(page.url().includes('/search'), '③ 进入酒店搜索页', page.url().replace(BASE, ''));
  await shot('04_search_page');

  // 4) 选择 锦江、填城市+关键词、搜索
  await page.getByText('锦江', { exact: true }).click();
  const inputs = page.locator('.card input');
  // 搜索卡里两个输入：城市、关键词
  await page.locator('input[placeholder="城市"]').fill('上海');
  // 关键词是第二个 input（placeholder 依 provider 变化）
  await page.locator('.card').first().locator('input').nth(1).fill('维也纳');
  await page.getByRole('button', { name: '搜索' }).click();
  // 等结果行出现
  await page.locator('.result-row').first().waitFor({ timeout: 20000 }).catch(() => {});
  const rows = await page.locator('.result-row').count();
  rec(rows > 0, '④ 搜索返回结果', `结果行=${rows}`);
  await shot('05_search_results');

  // 5) 点首个「添加为我的酒店」→ 等成功 toast
  const firstHotelName = (await page.locator('.result-row .result-title').first().innerText().catch(() => '')).trim();
  await page.getByRole('button', { name: '添加为我的酒店' }).first().click();
  const toastShown = await page.getByText(/添加成功|成功/).first().waitFor({ timeout: 8000 }).then(() => true).catch(() => false);
  rec(toastShown, '⑤ 添加酒店成功（出现成功提示）', `酒店=${firstHotelName}`);
  await page.waitForTimeout(800);
  await shot('06_after_add');

  // 6) 「我的酒店」tab —— 用整页加载确保拿到最新数据，验证刚加的酒店出现
  await page.goto(BASE + '/hotel', { waitUntil: 'networkidle', timeout: 20000 });
  await page.waitForTimeout(1500);
  rec(page.url().includes('/hotel'), '⑥ 进入「我的酒店」', page.url().replace(BASE, ''));
  await shot('07_my_hotel');
  const bodyText = await page.locator('body').innerText();
  const empty = /还没有添加酒店/.test(bodyText);
  rec(!empty && /维也纳|价格|竞争圈|今日|采集/.test(bodyText), '⑥b 我的酒店页显示已添加酒店', empty ? '仍是空态' : '已显示内容');

  // 7) 竞争圈 tab
  await page.getByText('竞争圈', { exact: true }).click();
  await page.waitForTimeout(1500);
  rec(page.url().includes('/circle'), '⑦ 进入「竞争圈」', page.url().replace(BASE, ''));
  await shot('08_circle');

  // 8) 决策中心 tab
  await page.getByText('决策中心', { exact: true }).click();
  await page.waitForTimeout(1500);
  rec(page.url().includes('/decision'), '⑧ 进入「决策中心」', page.url().replace(BASE, ''));
  await shot('09_decision');

  // 9) 我的 tab
  await page.getByText('我的', { exact: true }).last().click();
  await page.waitForTimeout(1200);
  rec(page.url().includes('/profile') || /profile/.test(page.url()), '⑨ 进入「我的」', page.url().replace(BASE, ''));
  await shot('10_profile');

  // 汇总控制台/请求错误（仅打印，不计入断言；生产噪声多）
  const realErrs = errs.filter((e) => !/favicon/i.test(e)).slice(0, 12);
  console.log(`\n  控制台/请求告警（前 ${realErrs.length} 条，仅供参考）：`);
  realErrs.forEach((e) => console.log('   · ' + e));

  await browser.close();
  console.log(`\n=== 结果：PASS ${pass} / FAIL ${fail} / 共 ${pass + fail} ===`);
  console.log(`测试用户：${USER}`);
  console.log(`截图目录：${shotDir}`);
  if (fail > 0) process.exitCode = 1;
}
main().catch((e) => { console.error('FATAL', e?.message || e); process.exitCode = 2; });
