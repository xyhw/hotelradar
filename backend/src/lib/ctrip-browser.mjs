// src/lib/ctrip-browser.mjs
// 携程采集核心（T2）：CloakBrowser 单例 + 详情页房态接口监听 + 响应解析归一化。
// 设计文档: docs/superpowers/specs/2026-10-08-ctrip-provider-design.md §5
//
// 真机实测结论（2026-10-10，酒店 132615689，复用登录 profile）：
//   - 房态接口: https://m.ctrip.com/restapi/soa2/33278/getHotelRoomListInland
//     （老链路 soa2/15397/json/getHotelRoomList 作兜底匹配）
//   - 响应根: { data: {...}, ResponseStatus: { Ack: 'Success', ... } }
//   - saleRoomMap: 对象（key=saleId，21 项售卖方案）；name 字段为空，
//     房型名必须经 physicalRoomId → physicRoomMap 映射
//   - 价格: priceInfo.price / displayPrice；登录失效时 isHidePrice:true + buttonText「登录看低价」
//   - 库存: bookingStatusInfo.remainRoomQuantity（9999=不限量占位，非真实余量）；
//     售罄看 isFullRoom / buttonText（已订完/订满/满房/售罄）
//
// 安全边界: 复用登录 profile（ctrip-session），不打印 cookie/票据；单浏览器串行采集；
//           频率控制由通道配置（delay）+ 调度层（T4）承担。

import {
  CTRIP_PROFILE_DIR,
  CTRIP_PROFILES_BASE_DIR,
  buildLaunchArgs,
} from './ctrip-session.mjs';

// ---- 常量 ----
export const CTRIP_ROOM_LIST_URL_PATTERN =
  /getHotelRoomListInland|soa2\/15397\/json\/getHotelRoomList/;

const RESULT_WAIT_TIMEOUT_MS = 35_000;
const RESULT_POLL_INTERVAL_MS = 500;
const PAGE_NAV_TIMEOUT_MS = 60_000;

const SOLD_OUT_TEXT_PATTERN = /已订完|订完|订满|满房|售罄/;

// ---- 纯函数判定（供单测） ----

// 库存推导：
//  - 售罄态（isFullRoom / 按钮文案含售罄）→ 0
//  - 平台哨兵值（9999/99999/99990 等“不限量占位”）→ null（未知）——绝不当成真实余量（否则误判“库存充足”）
//  - 正数 → 真实余量；缺失/非法 → 0（无库存信息时保守视为 0）
const STOCK_SENTINEL_VALUES = new Set([9999, 99999, 99990]);
export function deriveRoomStock(bookingStatusInfo = {}) {
  const text = String(bookingStatusInfo?.buttonText || '');
  if (bookingStatusInfo?.isFullRoom === true || SOLD_OUT_TEXT_PATTERN.test(text)) return 0;
  const n = Number(bookingStatusInfo?.remainRoomQuantity);
  if (!Number.isFinite(n) || n <= 0) return 0;
  if (STOCK_SENTINEL_VALUES.has(n)) return null;
  return n;
}

// 价格推导：门禁（isHidePrice/按钮含「登录」）→ price 0 + hidden 标记；正常取 priceInfo.price
export function deriveRoomPrice(bookingStatusInfo = {}, priceInfo = {}) {
  const text = String(bookingStatusInfo?.buttonText || '');
  if (bookingStatusInfo?.isHidePrice === true || text.includes('登录')) {
    return { price: 0, hidden: true };
  }
  const n = Number(priceInfo?.price);
  return { price: Number.isFinite(n) && n > 0 ? n : 0, hidden: false };
}

// 价格方案名：餐食·取消政策（同房型多方案区分用；与 jinjiang rates[].name 语义对齐）
export function deriveRatePlanName(sale = {}) {
  const meal = String(sale?.mealInfo?.title || '').trim();
  const cancel = String(sale?.cancelInfo?.title || '').trim();
  return [meal, cancel].filter(Boolean).join('·') || '标准价';
}

// ---- 响应解析（getHotelRoomListInland → scraper 归一化 rooms 形状） ----
// 输出 rooms 与 lib/scraper.mjs _normalizeRooms 形状对齐：
//   { roomType, area, bedType, window, floor, maxRoom, rates: [{ name, price, quota }] }
// scrapeService.buildRoomsStats 据此计算 minPrice/avgPrice/maxPrice/soldOutRate（零模型改动）。

/** 诊断片段长度上限：足够看出结构问题，又不会把日志灌爆 */
const DIAGNOSE_SNIPPET_MAX = 300;

/**
 * 解析失败的诊断快照（2026-11-02）：
 * 全库 EMPTY_ROOM_LIST 96 次全发生在「查当天」，接口其实返回了响应，
 * 但没有 saleRoomMap —— 不留证据就只能靠猜是风控还是结构变更。
 */
function buildEmptyDiagnose(json, data, reason) {
  let snippet = '';
  try {
    snippet = JSON.stringify(json ?? null).slice(0, DIAGNOSE_SNIPPET_MAX);
  } catch {
    snippet = '[unserializable]';
  }
  return {
    reason,
    dataKeys: Object.keys(data && typeof data === 'object' ? data : {}).slice(0, 20),
    salesCount: 0,
    isRoomListSoldOut: data?.isRoomListSoldOut === true,
    snippet,
  };
}

export function parseRoomListResponse(json) {
  const data = json?.data && typeof json.data === 'object' ? json.data : json;
  const saleRaw = data?.saleRoomMap;
  if (!saleRaw) {
    return { ok: false, code: 'EMPTY_ROOM_LIST', rooms: [], diagnose: buildEmptyDiagnose(json, data, 'saleRoomMap_missing') };
  }
  const sales = Array.isArray(saleRaw) ? saleRaw : Object.values(saleRaw);
  if (!sales.length) {
    return { ok: false, code: 'EMPTY_ROOM_LIST', rooms: [], diagnose: buildEmptyDiagnose(json, data, 'saleRoomMap_empty') };
  }

  const physRaw = data?.physicRoomMap;
  const physList = Array.isArray(physRaw) ? physRaw : Object.values(physRaw || {});
  const physById = new Map(physList.map((p) => [String(p?.id ?? ''), p]));

  let hiddenCount = 0;
  // 房型聚合：按 physicalRoomId（或房型名称）将售卖方案归组，避免同名房型重复刷屏，对齐锦江/华住模型
  const groupedRooms = new Map();

  for (const sale of sales) {
    const bsi = sale?.bookingStatusInfo || {};
    const pi = sale?.priceInfo || {};
    const physId = String(sale?.physicalRoomId ?? '').trim();
    const phys = physById.get(physId) || {};

    const stock = deriveRoomStock(bsi);
    const { price, hidden } = deriveRoomPrice(bsi, pi);
    // 价格隐藏且该房型“有房”（真实余量>0 或余量未知 null）→ 计为登录墙信号。
    // 注意：stock=null 表示平台哨兵值（余量未知），不能因 null 而漏判登录墙。
    if (hidden && (stock == null || stock > 0)) hiddenCount++;

    const roomType = String(phys.name || sale?.name || '').trim() || '未知房型';
    const groupKey = physId || roomType;

    const rate = {
      name: deriveRatePlanName(sale),
      price,
      quota: stock,
    };

    let existing = groupedRooms.get(groupKey);
    if (!existing) {
      existing = {
        roomType,
        area: String(phys.areaInfo?.title || ''),
        bedType: String(phys.bedInfo?.title || ''),
        window: String(phys.windowInfo?.title || ''),
        floor: String(phys.floorInfo?.title || ''),
        maxRoom: stock,
        rates: [],
      };
      groupedRooms.set(groupKey, existing);
    } else {
      // stock 可能为 null（未知哨兵值），避免 Math.max(null) 把“未知”压成 0
      if (stock != null) {
        existing.maxRoom = existing.maxRoom == null ? stock : Math.max(existing.maxRoom, stock);
      }
      if (!existing.area && phys.areaInfo?.title) existing.area = String(phys.areaInfo.title);
      if (!existing.bedType && phys.bedInfo?.title) existing.bedType = String(phys.bedInfo.title);
      if (!existing.window && phys.windowInfo?.title) existing.window = String(phys.windowInfo.title);
      if (!existing.floor && phys.floorInfo?.title) existing.floor = String(phys.floorInfo.title);
    }
    existing.rates.push(rate);
  }

  const rooms = [...groupedRooms.values()];

  // 登录门禁：任一在售方案价格被隐藏（价格层由服务端按登录态下发，属全局门禁）
  const loginWall =
    hiddenCount > 0 || sales.some((s) => s?.bookingStatusInfo?.isHidePrice === true);

  // ②-b 详情坐标提取：真实响应字段名未核实，按 ctrip 常见命名候选式防御扫描；
  // null/undefined 不会被 Number() 误判为 0，查不到 → lat/lng = null（geo 路保持不可用，不误写）。
  let lat = null;
  let lng = null;
  for (const src of [data?.hotelBasicInfo, data?.hotelInfo, data?.baseInfo, data?.detailInfo, data?.position, data?.coordinate, data]) {
    if (!src || typeof src !== 'object') continue;
    const maybeLat = src?.latitude ?? src?.lat;
    const maybeLng = src?.longitude ?? src?.lng ?? src?.lon;
    if (maybeLat == null || maybeLat === '' || maybeLng == null || maybeLng === '') continue;
    const latNum = Number(maybeLat);
    const lngNum = Number(maybeLng);
    if (Number.isFinite(latNum) && Number.isFinite(lngNum)) {
      lat = latNum;
      lng = lngNum;
      break;
    }
  }

  return {
    ok: true,
    loginWall,
    rooms,
    hotelName: String(data?.hotelBasicInfo?.name || '').trim(),
    isLogin: data?.isLogin === true,
    isRoomListSoldOut: data?.isRoomListSoldOut === true,
    lat,
    lng,
  };
}

// ---- 详情页 URL（路径式，实测形态） ----
// https://hotels.ctrip.com/hotels/{id}.html?checkIn=...&checkOut=...&crn=1&adult=2&children=0
export function buildCtripDetailUrl(providerHotelId, checkIn, checkOut) {
  const id = String(providerHotelId || '').replace(/^ctrip:/, '').trim();
  if (!id) return '';
  let url;
  try {
    url = new URL(`https://hotels.ctrip.com/hotels/${encodeURIComponent(id)}.html`);
  } catch {
    return ''; // 构造失败视同无效 hotelId，由调用方按 INVALID_HOTEL_ID 处理
  }
  if (checkIn) url.searchParams.set('checkIn', String(checkIn));
  if (checkOut) url.searchParams.set('checkOut', String(checkOut));
  url.searchParams.set('crn', '1');
  url.searchParams.set('adult', '2');
  url.searchParams.set('children', '0');
  return url.toString();
}

// ---- 搜索（T3.2）：首页搜索框联想候选 ----
// 对标 MetaInFLow/ctrip-hotel-price-collector：www.ctrip.com 首页
//   #_allSearchKeyword 输入 → #search_button_global 点击 → .search_list_hotel 联想候选。
//   候选属性：type(hotel 过滤)/word(名称)/url(详情页)/district(省-市-商圈)。
//   注：直接拼 hotels.ctrip.com/hotels/list?keyword= 不会触发搜索（探针 v1/v2 实证）。
export const CTRIP_HOME_URL = 'https://www.ctrip.com/';
const CTRIP_SEARCH_INPUT = '#_allSearchKeyword';
const CTRIP_SEARCH_BUTTON = '#search_button_global';
const CTRIP_SUGGEST_SELECTOR = '.search_list_hotel';
const SEARCH_WAIT_TIMEOUT_MS = 30_000;

// 详情/联想 URL → providerHotelId（/hotels/{id}.html、/hotel/{id}.html 与 /hotels/detail?hotelId={id} 均兼容）
export function extractCtripHotelId(url) {
  let u;
  try {
    u = new URL(String(url || '').trim());
  } catch {
    return '';
  }
  const m = u.pathname.match(/\/hotels?\/(\d+)/);
  if (m) return m[1];
  if (/^\/hotels?\/detail\/?$/i.test(u.pathname)) {
    const queryId = u.searchParams.get('hotelId') || u.searchParams.get('hotelid') || '';
    return /^\d+$/.test(queryId) ? queryId : '';
  }
  return '';
}

// district「河南-洛阳-洛邑古城/丽景门十字街」→ { province, city, landmark }
// 直辖市/区名变体容错：不足两段时 city 为空，由调用方用搜索词城市兑底
export function parseCtripDistrict(district) {
  const parts = String(district || '').split('-').map((s) => s.trim());
  return {
    province: parts[0] || '',
    city: parts[1] || '',
    landmark: parts.slice(2).join('-'),
  };
}

// 联想候选快照 → 规范化酒店条目（纯函数，供单测）
// 输入元素属性：{ type, word, url, district }；type=hotel 才是酒店（其余为城市/景点/关键词联想）
export function parseSearchCandidates(snapshot, { city = '', limit = 10 } = {}) {
  const seen = new Set();
  const rows = [];
  for (const item of Array.isArray(snapshot) ? snapshot : []) {
    const type = String(item?.type || '').trim().toLowerCase();
    if (type !== 'hotel') continue;
    const name = String(item?.word || '').trim();
    const url = String(item?.url || '').trim();
    const providerHotelId = extractCtripHotelId(url);
    if (!name || !providerHotelId || seen.has(providerHotelId)) continue;
    seen.add(providerHotelId);
    const { city: districtCity, province } = parseCtripDistrict(item?.district);
    let cityId = '';
    try {
      cityId = String(new URL(url).searchParams.get('cityid') || '');
    } catch {
      /* url 已通过 extractCtripHotelId 校验；此处防御 */
    }
    rows.push({
      providerHotelId,
      name,
      city: districtCity,
      province,
      cityId,
      district: String(item?.district || ''),
      detailUrl: url,
    });
  }
  // city 过滤：district 全文包含城市名（兼容直轿市/区名变体），或酒店名包含
  const filtered = city
    ? rows.filter(
        (r) =>
          String(r.district || '').includes(city) || String(r.name || '').includes(city)
      )
    : rows;
  return filtered.slice(0, Math.max(1, Number(limit) > 0 ? Number(limit) : 10));
}

// ---- 浏览器单例（全进程一个实例；free 版限单 session） ----
let _browser = null;
let _browserPromise = null;
// 当前单例绑定的 profile 目录（T4 per-user 切换判据）
let _browserProfileDir = CTRIP_PROFILE_DIR;
// 串行互斥：CloakBrowser 单会话，采集请求队列化（天然实现「全店串行」批次语义）
let _chain = Promise.resolve();

// 获取（或按需切换 profile 后重建）浏览器单例。
// profileDir 传空/缺省 → 系统 profile（搜索/探测/无登录态链路）；
// 与当前实例不一致 → 先关旧实例（free 版单 session + profile 目录锁），再按新目录重启。
// 调用点均在 _chain 串行段内（search/scrape）或登录流程（独立浏览器实例、启动前已 closeCtripBrowser），无并发切档。
export async function getBrowser({ profileDir, launchPersistentContext } = {}) {
  const dir =
    profileDir && String(profileDir).trim() ? String(profileDir).trim() : CTRIP_PROFILE_DIR;
  if (_browser && _browserProfileDir === dir) return _browser;
  if (_browser && _browserProfileDir !== dir) {
    await closeCtripBrowser(); // 释放旧 profile 目录锁 + 单 session 占用
  }
  if (!_browserPromise) {
    _browserPromise = (async () => {
      // 双保险：即使进程启动时环境正常，PM2 --update-env 也可能中途把 TMPDIR 换掉。
      // TMPDIR 失效时 Playwright mkdtemp 报 ENOENT，浏览器根本起不来。
      const { ensureUsableTmpdir } = await import('../util/tmpdir.mjs');
      ensureUsableTmpdir();
      const launchFn =
        launchPersistentContext || (await import('cloakbrowser')).launchPersistentContext;
      // NAS 无显示器 → headless；CloakBrowser 定制指纹 + 登录态已实测 headless 可用（2026-10-10）
      // 反爬加固（2026-10-28）：指纹种子按 profile 归属者派生——
      // per-user profile 目彿名即 userId；系统 profile → 空串（系统固定种子），
      // 保证同一登录态每次启动的设备指纹跨会话恒定。
      const userIdForSeed = dir.startsWith(CTRIP_PROFILES_BASE_DIR)
        ? dir.slice(CTRIP_PROFILES_BASE_DIR.length).replace(/^\/+/, '').split('/')[0]
        : '';
      const browser = await launchFn({
        userDataDir: dir,
        headless: true,
        locale: 'zh-CN',
        timezoneId: 'Asia/Shanghai',
        viewport: { width: 1440, height: 900 },
        args: buildLaunchArgs(userIdForSeed),
      });
      _browser = browser;
      _browserProfileDir = dir;
      return browser;
    })();
  }
  try {
    return await _browserPromise;
  } catch (err) {
    _browserPromise = null; // 启动失败允许下次重试
    throw err;
  }
}

export async function closeCtripBrowser() {
  const browser = _browser;
  _browser = null;
  _browserPromise = null;
  _browserProfileDir = CTRIP_PROFILE_DIR;
  await browser?.close?.().catch(() => {});
}

// 当前单例绑定的 profile 目录（观测/测试用）
export function currentCtripBrowserProfileDir() {
  return _browserProfileDir;
}

// 当前活跃 profile 的归属 userId（ctrip 调度粘性用，2026-10-28）：
// per-user profile 目录名即 userId；系统 profile / 未启动 → 空串。
// scrapeQueue._claimNextJob 用它优先取同用户任务，免浏览器冷启动。
export function getActiveProfileUserId() {
  const dir = String(_browserProfileDir || '');
  if (!dir.startsWith(CTRIP_PROFILES_BASE_DIR)) return '';
  return dir.slice(CTRIP_PROFILES_BASE_DIR.length).replace(/^\/+/, '').split('/')[0] || '';
}

// 测试钩子：直接设置活跃 profileDir（不起浏览器；只影响派生函数，不影响单例判定）
export function _setActiveProfileDirForTest(dir) {
  _browserProfileDir = dir ? String(dir) : CTRIP_PROFILE_DIR;
}

// 进程退出兜底：关闭浏览器防 profile 锁残留（同步尽力而为）
process.on('exit', () => {
  try {
    _browser?.close?.();
  } catch {
    /* 忽略 */
  }
});

// ---- 搜索入口（ctripProvider.searchHotels 调用）----
// 返回 { ok, rows?, code?, error? }；失败码：INVALID_KEYWORD / SEARCH_FAILED / SEARCH_TIMEOUT
export async function searchCtripHotels(
  keyword,
  { city = '', limit = 10, launchPersistentContext } = {}
) {
  const kw = String(keyword || '').trim();
  if (!kw) {
    return { ok: false, code: 'INVALID_KEYWORD', error: 'empty_keyword', rows: [] };
  }
  // 串行互斥：与采集共用 _chain（CloakBrowser 单会话）
  const run = _chain.then(() => _searchOnce(kw, { city, limit, launchPersistentContext }));
  _chain = run.then(
    () => {},
    () => {}
  );
  return run;
}

// 联想候选 DOM 快照提取（可序列化，不回传元素句柄；隐藏项跳过）
async function _extractCandidateSnapshot(page) {
  return page.evaluate((selector) => {
    const nodes = document.querySelectorAll(selector);
    const out = [];
    for (const n of nodes) {
      if (!(n instanceof HTMLElement) || !n.offsetParent) continue;
      out.push({
        type: n.getAttribute('type') || n.querySelector('[type]')?.getAttribute('type') || '',
        word: n.getAttribute('word') || n.querySelector('p')?.textContent?.trim() || '',
        url: n.getAttribute('url') || '',
        district: n.getAttribute('district') || '',
      });
    }
    return out;
  }, CTRIP_SUGGEST_SELECTOR);
}

async function _searchOnce(keyword, { city, limit, launchPersistentContext }) {
  let browser;
  try {
    browser = await getBrowser({ launchPersistentContext });
  } catch (err) {
    return {
      ok: false,
      code: 'SEARCH_FAILED',
      error: `浏览器启动失败: ${err?.message || err}`,
    };
  }

  const page = await browser.newPage();
  // 搜索联想同样是懒加载，后台标签页会被节流 → 候选不出
  try {
    await page.bringToFront?.();
  } catch {
    /* 忽略：测试桩可能无此 API */
  }
  try {
    await page.goto(CTRIP_HOME_URL, {
      waitUntil: 'domcontentloaded',
      timeout: PAGE_NAV_TIMEOUT_MS,
    });
    await page.waitForSelector(CTRIP_SEARCH_INPUT, { timeout: 30_000 });
    await page.fill(CTRIP_SEARCH_INPUT, keyword);
    await page.click(CTRIP_SEARCH_BUTTON, { timeout: 5_000 }).catch(() => {});

    // 轮询等联想候选；点击后下拉可能被关闭 → 重填同一关键词可再打开（对标技能 fallback）
    const deadline = Date.now() + SEARCH_WAIT_TIMEOUT_MS;
    let refilled = false;
    let snapshot = [];
    while (Date.now() < deadline) {
      // 候选可能在原页或点击后新开的页签，跨页找
      for (const p of browser.pages?.() || [page]) {
        snapshot = await _extractCandidateSnapshot(p).catch(() => []);
        if (snapshot.length) break;
      }
      if (snapshot.length) break;
      if (!refilled) {
        refilled = true;
        await page.fill(CTRIP_SEARCH_INPUT, keyword).catch(() => {});
      }
      await new Promise((r) => setTimeout(r, RESULT_POLL_INTERVAL_MS));
    }
    if (!snapshot.length) {
      return {
        ok: false,
        code: 'SEARCH_TIMEOUT',
        error: 'ctrip搜索联想30s内未出候选（可能风控/网络/无匹配）',
      };
    }
    return { ok: true, rows: parseSearchCandidates(snapshot, { city, limit }) };
  } catch (err) {
    return { ok: false, code: 'SEARCH_FAILED', error: err?.message || String(err) };
  } finally {
    await page.close().catch(() => {});
  }
}

// ---- 采集入口（scraper.mjs ctrip 分支调用） ----
// 返回 { ok, rooms?, hotelName?, error?, code?, loginWall? }
// 失败码：INVALID_HOTEL_ID / NOT_FOUND / TIMEOUT / CTRIP_LOGIN_WALL / SCRAPE_FAILED / EMPTY_ROOM_LIST
// profileDir：per-user 登录态目录（T4，由 scraper 解析后传入；缺省系统 profile）
// ②-b 真实坐标源（2026-10-25 真机实测）：
// roomList 响应不含酒店坐标（hotelBasicInfo 仅 isOneRoomHotel/isOneRoomNonStandardHotel 两个布尔字段），
// 本店坐标固定在 PC 详情页内嵌 __NEXT_DATA__.props.pageProps.hotelDetailResponse.hotelPositionInfo。
// 兼容两种入参：完整 nextData（便于单测）或 evaluate 直接返回的 positionInfo。
export function extractHotelPosition(source) {
  const pos = source?.props?.pageProps?.hotelDetailResponse?.hotelPositionInfo ?? source;
  return { lat: toFiniteOrNull(pos?.lat), lng: toFiniteOrNull(pos?.lng) };
}

function toFiniteOrNull(value) {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

export async function scrapeCtripHotel({
  providerHotelId,
  checkIn,
  checkOut,
  profileDir,
  launchPersistentContext,
} = {}) {
  const url = buildCtripDetailUrl(providerHotelId, checkIn, checkOut);
  if (!url) {
    return { ok: false, code: 'INVALID_HOTEL_ID', error: 'missing_provider_hotel_id' };
  }
  // 串行互斥：链式排队，前一个完成（无论成败）才执行下一个
  const run = _chain.then(() => _scrapeOnce(url, { profileDir, launchPersistentContext }));
  _chain = run.then(
    () => {},
    () => {}
  );
  return run;
}

async function _scrapeOnce(url, { profileDir, launchPersistentContext } = {}) {
  let browser;
  try {
    browser = await getBrowser({ profileDir, launchPersistentContext });
  } catch (err) {
    return { ok: false, code: 'SCRAPE_FAILED', error: `浏览器启动失败: ${err?.message || err}` };
  }

  const page = await browser.newPage();
  // 【关键修复 2026-10-28】newPage 创建的页面默认在后台，Chromium 会节流懒加载，
  // 导致携程房态接口 getHotelRoomListInland 永不发出（生产表现为「35s 未返回」）。
  // 实测：不加这行命中 0 次；加上后命中 1 次、返回 426KB。
  try {
    await page.bringToFront?.();
  } catch {
    /* 忽略：测试桩可能无此 API */
  }
  let captured = null;
  // 记录「接口返回了但解析不出房型」的证据，避免把结构问题冒充成「接口未返回」
  let lastParseIssue = null;

  const onRoomList = async (res) => {
    if (captured) return; // 首个成功解析的响应为准（页面可能重复请求同一接口）
    try {
      if (!CTRIP_ROOM_LIST_URL_PATTERN.test(res.url())) return;
      const ct = String(res.headers()['content-type'] || '');
      if (!ct.includes('json')) return;
      const text = await res.text();
      if (!text || text.length < 200) return;
      const parsed = parseRoomListResponse(JSON.parse(text));
      if (parsed.ok) captured = parsed;
      else lastParseIssue = parsed; // 结构不对也留证，不再静默忽略
    } catch {
      /* 非 JSON/解析失败 → 忽略，等下一个响应 */
    }
  };
  page.on('response', onRoomList);

  try {
    const nav = await page.goto(url, { waitUntil: 'domcontentloaded', timeout: PAGE_NAV_TIMEOUT_MS });
    if (nav && typeof nav.status === 'function' && nav.status() >= 400) {
      return {
        ok: false,
        code: 'NOT_FOUND',
        error: `ctrip详情页加载失败 HTTP ${nav.status()}`,
      };
    }

    // 轮询等待房态接口返回（≤35s）
    const deadline = Date.now() + RESULT_WAIT_TIMEOUT_MS;
    while (!captured && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, RESULT_POLL_INTERVAL_MS));
    }
    if (!captured) {
      // 接口其实返回过、只是解析不出房型 → 报 EMPTY_ROOM_LIST 并带诊断，
      // 不能冒充「未返回」（会把排查方向误导到风控/网络）。
      if (lastParseIssue) {
        const d = lastParseIssue.diagnose || {};
        return {
          ok: false,
          code: lastParseIssue.code || 'EMPTY_ROOM_LIST',
          error: `ctrip房态接口已返回但解析不出房型: reason=${d.reason || '-'} keys=[${(d.dataKeys || []).join(',')}] soldOutFlag=${d.isRoomListSoldOut === true} snippet=${String(d.snippet || '').slice(0, 200)}`,
        };
      }
      return {
        ok: false,
        code: 'TIMEOUT',
        error: 'ctrip房态接口35s内未返回（可能风控/网络）',
      };
    }
    // 房态接口响应不含酒店名（实测 hotelBasicInfo 仅两个布尔字段），从 DOM title 兜底提取：
    // 「喜鹊倾城酒店(...)预订价格,...」 → 「喜鹊倾城酒店(...)」
    const pageTitle = await page.title().catch(() => '');
    const nameFromTitle = String(pageTitle).split('预订')[0].trim();

    if (captured.loginWall) {
      return {
        ok: false,
        code: 'CTRIP_LOGIN_WALL',
        error: 'ctrip_login_wall: 登录态失效，价格被服务端门禁隐藏',
        loginWall: true,
        hotelName: captured.hotelName || nameFromTitle,
      };
    }
    // ②-b 坐标：roomList 响应不含酒店坐标（2026-10-25 真机实测），从页面内嵌 __NEXT_DATA__
    // 读本店位置（hotelDetailResponse.hotelPositionInfo）；取不到 → null，不阻断采集。
    const rawPosition = await page
      .evaluate(() => {
        const p = window.__NEXT_DATA__?.props?.pageProps?.hotelDetailResponse?.hotelPositionInfo;
        return p ? { lat: p.lat, lng: p.lng } : null;
      })
      .catch(() => null);
    const pagePosition = extractHotelPosition(rawPosition);

    return {
      ok: true,
      rooms: captured.rooms,
      hotelName: captured.hotelName || nameFromTitle,
      isLogin: captured.isLogin,
      isRoomListSoldOut: captured.isRoomListSoldOut,
      // ②-b 坐标透传：页面 __NEXT_DATA__ 优先，roomList 解析兑底（供 meta 回写 MonitorList.lat/lng）
      lat: pagePosition.lat ?? captured.lat,
      lng: pagePosition.lng ?? captured.lng,
    };
  } catch (err) {
    return { ok: false, code: 'SCRAPE_FAILED', error: err?.message || String(err) };
  } finally {
    try {
      page.off?.('response', onRoomList);
    } catch {
      /* 忽略 */
    }
    await page.close().catch(() => {});
  }
}
