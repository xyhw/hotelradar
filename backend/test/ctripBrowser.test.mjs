// test/ctripBrowser.test.mjs
// ctrip-browser 纯函数单测：响应解析/库存与价格推导/URL 构造。
// fixture 结构按 2026-10-10 真机 132615689 实测响应（getHotelRoomListInland）手工精简。
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import {
  parseRoomListResponse,
  buildCtripDetailUrl,
  deriveRoomStock,
  deriveRoomPrice,
  deriveRatePlanName,
  extractCtripHotelId,
  parseCtripDistrict,
  parseSearchCandidates,
  extractHotelPosition,
} from '../src/lib/ctrip-browser.mjs';

describe('extractCtripHotelId', () => {
  it('supports IDs and all supported Ctrip hotel-detail URL formats', () => {
    assert.equal(extractCtripHotelId('123'), '123');
    assert.equal(extractCtripHotelId('https://hotels.ctrip.com/hotels/123.html'), '123');
    assert.equal(extractCtripHotelId('https://hotels.ctrip.com/hotels/detail?hotelId=123'), '123');
    assert.equal(
      extractCtripHotelId('https://hotels.ctrip.com/hotels/Zhongmu-hotel-detail-48562599/Vienna-Hotel'),
      '48562599',
    );
  });

  it('rejects URLs outside hotel detail routes and domains', () => {
    assert.equal(extractCtripHotelId('https://hotels.ctrip.com/hotels/list?hotelId=123'), '');
    assert.equal(extractCtripHotelId('https://hotels.ctrip.com/search/hotel-detail-123/Vienna'), '');
    assert.equal(extractCtripHotelId('https://hotels.ctrip.com.evil.example/hotels/123.html'), '');
  });
});

// —— fixture 构造器（还原真机字段形态）——
function phys(id, name, extra = {}) {
  return {
    id,
    name,
    areaInfo: { title: '26–35平方米' },
    bedInfo: { title: '1张1.8米大床' },
    windowInfo: { title: '窗户位于走廊或过道' },
    floorInfo: { title: '2-3层' },
    ...extra,
  };
}

function sale(id, physicalRoomId, overrides = {}) {
  return {
    id,
    physicalRoomId,
    name: '',
    bookingStatusInfo: {
      isBooking: true,
      isFullRoom: false,
      buttonText: '领券订',
      remainRoomQuantity: 9999,
      isHidePrice: false,
      buttonType: 1,
    },
    mealInfo: { mealFlag: 0, mealType: 0, title: '无早餐', hover: [] },
    cancelInfo: { type: 1, title: '1小时内免费取消', hover: [] },
    priceInfo: { price: 199, displayPrice: '¥199', deletePrice: '¥347', currency: 'CNY' },
    ...overrides,
  };
}

function roomListPayload({ sales, phys, extraData = {} } = {}) {
  return {
    data: {
      saleRoomMap: Object.fromEntries(sales.map((s) => [String(s.id), s])),
      physicRoomMap: Object.fromEntries((phys || []).map((p) => [String(p.id), p])),
      isRoomListSoldOut: false,
      isLogin: true,
      hotelBasicInfo: { name: '喜鹊倾城酒店(洛阳应天门南广场洛邑古城景区店)' },
      ...extraData,
    },
    ResponseStatus: { Ack: 'Success', Errors: [] },
  };
}

describe('parseRoomListResponse 正常解析', () => {
  it('saleRoomMap 映射到 rooms（按 physicRoomMap 聚合房型，多个售卖方案归入 rates）', () => {
    const json = roomListPayload({
      sales: [
        sale(101, 547018058),
        sale(102, 547018058, { priceInfo: { price: 232, displayPrice: '¥232' } }),
        sale(103, 547018059, { priceInfo: { price: 0, displayPrice: '' }, bookingStatusInfo: { buttonText: '预订', remainRoomQuantity: 9999, isHidePrice: false } }),
      ],
      phys: [phys(547018058, '尚美中式大床房（新风系统+深睡床品+零压床垫）'), phys(547018059, '雅美豪华大床房')],
    });

    const parsed = parseRoomListResponse(json);
    assert.equal(parsed.ok, true);
    assert.equal(parsed.loginWall, false);
    assert.equal(parsed.isLogin, true);
    assert.equal(parsed.hotelName, '喜鹊倾城酒店(洛阳应天门南广场洛邑古城景区店)');
    assert.equal(parsed.rooms.length, 2);

    const [r1, r2] = parsed.rooms;
    assert.equal(r1.roomType, '尚美中式大床房（新风系统+深睡床品+零压床垫）');
    assert.equal(r1.area, '26–35平方米');
    assert.equal(r1.bedType, '1张1.8米大床');
    assert.equal(r1.maxRoom, null); // 9999 为平台哨兵值 → 未知(null)，不再透出
    // 同一物理房型的两个售卖方案聚合成 rates 数组
    assert.equal(r1.rates.length, 2);
    assert.equal(r1.rates[0].price, 199);
    assert.equal(r1.rates[1].price, 232);

    assert.equal(r2.roomType, '雅美豪华大床房');
    assert.equal(r2.rates.length, 1);
    assert.equal(r2.rates[0].price, 0);
  });

  it('saleRoomMap 为数组形态时同样解析（兼容链路变体）', () => {
    const sales = [sale(201, 1)];
    const json = {
      data: {
        saleRoomMap: sales,
        physicRoomMap: [phys(1, '数组形态房型')],
      },
    };
    const parsed = parseRoomListResponse(json);
    assert.equal(parsed.ok, true);
    assert.equal(parsed.rooms[0].roomType, '数组形态房型');
  });

  it('无 data 包装（直接传 data 层）也可解析', () => {
    const json = {
      saleRoomMap: { '1': sale(1, 9) },
      physicRoomMap: { '9': phys(9, '裸 data 房型') },
    };
    const parsed = parseRoomListResponse(json);
    assert.equal(parsed.ok, true);
    assert.equal(parsed.rooms[0].roomType, '裸 data 房型');
  });
});

describe('parseRoomListResponse 登录门禁与售罄', () => {
  it('全部方案 isHidePrice → loginWall=true（rooms 仍返回，供降级信息）', () => {
    const json = roomListPayload({
      sales: [
        sale(1, 10, { bookingStatusInfo: { buttonText: '登录看低价', remainRoomQuantity: 9999, isHidePrice: true } }),
        sale(2, 10, { bookingStatusInfo: { buttonText: '登录后查看', remainRoomQuantity: 9999, isHidePrice: true } }),
      ],
      phys: [phys(10, '门禁房型')],
    });
    const parsed = parseRoomListResponse(json);
    assert.equal(parsed.ok, true);
    assert.equal(parsed.loginWall, true);
    assert.equal(parsed.rooms[0].rates[0].price, 0);
  });

  it('任一方案价格被隐藏即视为门禁（部分隐藏）', () => {
    const json = roomListPayload({
      sales: [
        sale(1, 10),
        sale(2, 10, { bookingStatusInfo: { buttonText: '领券订', remainRoomQuantity: 9999, isHidePrice: true } }),
      ],
      phys: [phys(10, '混合门禁房型')],
    });
    assert.equal(parseRoomListResponse(json).loginWall, true);
  });

  it('buttonText 含「登录」也判门禁（isHidePrice 缺失时兜底）', () => {
    const json = roomListPayload({
      sales: [sale(1, 10, { bookingStatusInfo: { buttonText: '登录看低价', remainRoomQuantity: 9999 } })],
      phys: [phys(10, '兜底房型')],
    });
    assert.equal(parseRoomListResponse(json).loginWall, true);
  });

  it('isFullRoom/售罄文案 → 库存 0（正常价格不受门禁误判）', () => {
    const json = roomListPayload({
      sales: [
        sale(1, 10, { bookingStatusInfo: { isFullRoom: true, buttonText: '已订完', remainRoomQuantity: 0, isHidePrice: false } }),
        sale(2, 11, { bookingStatusInfo: { isFullRoom: false, buttonText: '满房', remainRoomQuantity: 3, isHidePrice: false }, priceInfo: { price: 258, displayPrice: '¥258' } }),
      ],
      phys: [phys(10, '售罄房型1'), phys(11, '售罄房型2')],
    });
    const parsed = parseRoomListResponse(json);
    assert.equal(parsed.loginWall, false); // 售罄不算门禁
    assert.equal(parsed.rooms[0].maxRoom, 0);
    assert.equal(parsed.rooms[1].maxRoom, 0); // 「满房」文案同样判售罄
    assert.equal(parsed.rooms[1].rates[0].price, 258);
  });

  it('空 saleRoomMap / 缺失 → EMPTY_ROOM_LIST', () => {
    assert.equal(parseRoomListResponse({ data: {} }).code, 'EMPTY_ROOM_LIST');
    assert.equal(parseRoomListResponse({ data: { saleRoomMap: {} } }).code, 'EMPTY_ROOM_LIST');
    assert.equal(parseRoomListResponse({}).code, 'EMPTY_ROOM_LIST');
  });
});

describe('deriveRoomStock / deriveRoomPrice / deriveRatePlanName', () => {
  it('库存：售罄→0，平台哨兵值(9999等)→未知(null)，真实余量透出，缺失→0', () => {
    assert.equal(deriveRoomStock({ isFullRoom: true, remainRoomQuantity: 9999 }), 0);
    assert.equal(deriveRoomStock({ buttonText: '已订完', remainRoomQuantity: 5 }), 0);
    // 平台“不限量占位”哨兵值 → 未知(null)，不得当成真实库存（否则误判“库存充足”）
    assert.equal(deriveRoomStock({ remainRoomQuantity: 9999 }), null);
    assert.equal(deriveRoomStock({ remainRoomQuantity: 99999 }), null);
    assert.equal(deriveRoomStock({ remainRoomQuantity: 99990 }), null);
    assert.equal(deriveRoomStock({ remainRoomQuantity: 3 }), 3);
    assert.equal(deriveRoomStock({}), 0);
  });

  it('价格：门禁→0+hidden，正常取 price，非法→0', () => {
    assert.deepEqual(deriveRoomPrice({ isHidePrice: true }, { price: 199 }), { price: 0, hidden: true });
    assert.deepEqual(deriveRoomPrice({ buttonText: '登录看低价' }, {}), { price: 0, hidden: true });
    assert.deepEqual(deriveRoomPrice({}, { price: 199 }), { price: 199, hidden: false });
    assert.deepEqual(deriveRoomPrice({}, { price: 'abc' }), { price: 0, hidden: false });
  });

  it('方案名：餐食·取消政策拼接，全缺→标准价', () => {
    assert.equal(deriveRatePlanName({ mealInfo: { title: '无早餐' }, cancelInfo: { title: '1小时内免费取消' } }), '无早餐·1小时内免费取消');
    assert.equal(deriveRatePlanName({ mealInfo: { title: '含双早' } }), '含双早');
    assert.equal(deriveRatePlanName({}), '标准价');
  });
});

describe('buildCtripDetailUrl', () => {
  it('路径式 URL + 日期 + 固定入住参数（实测形态）', () => {
    const url = buildCtripDetailUrl('132615689', '2026-10-10', '2026-10-11');
    assert.equal(
      url,
      'https://hotels.ctrip.com/hotels/132615689.html?checkIn=2026-10-10&checkOut=2026-10-11&crn=1&adult=2&children=0'
    );
  });

  it('剥离 ctrip: 存储前缀；缺日期时省略日期参数', () => {
    const url = buildCtripDetailUrl('ctrip:132615689');
    assert.ok(url.includes('/hotels/132615689.html'));
    assert.ok(!url.includes('checkIn='));
    assert.ok(url.endsWith('crn=1&adult=2&children=0'));
  });

  it('无效输入返回空串', () => {
    assert.equal(buildCtripDetailUrl(''), '');
    assert.equal(buildCtripDetailUrl(undefined), '');
    assert.equal(buildCtripDetailUrl('ctrip:'), '');
  });
});

describe('extractCtripHotelId', () => {
  it('候选/详情 URL（/hotels/{id}.html 与 /hotel/{id}.html）均提取 id，含 query 不影响', () => {
    assert.equal(extractCtripHotelId('http://hotels.ctrip.com/hotel/132615689.html?cityid=350'), '132615689');
    assert.equal(extractCtripHotelId('https://hotels.ctrip.com/hotels/132615689.html?checkIn=2026-10-10'), '132615689');
  });

  it('新版 /hotels/detail?hotelId= 详情页也提取 id，缺省或非数字返回空串', () => {
    assert.equal(extractCtripHotelId('https://hotels.ctrip.com/hotels/detail?hotelId=132615689&checkIn=2026-10-10'), '132615689');
    assert.equal(extractCtripHotelId('https://hotels.ctrip.com/hotels/detail/?hotelid=132615689'), '132615689');
    assert.equal(extractCtripHotelId('https://hotels.ctrip.com/hotels/detail?hotelId=abc'), '');
    assert.equal(extractCtripHotelId('https://hotels.ctrip.com/hotels/detail?checkIn=2026-10-10'), '');
    assert.equal(extractCtripHotelId('https://hotels.ctrip.com/hotels/list?hotelId=132615689'), '');
  });

  it('非酒店路径/非法 URL 返回空串', () => {
    assert.equal(extractCtripHotelId('https://hotels.ctrip.com/hotels/list?keyword=x'), '');
    assert.equal(extractCtripHotelId('not a url'), '');
    assert.equal(extractCtripHotelId(''), '');
    assert.equal(extractCtripHotelId(null), '');
  });
});

describe('parseCtripDistrict', () => {
  it('省-市-商圈结构解析（探针实测形态）', () => {
    const d = parseCtripDistrict('河南-洛阳-洛邑古城/丽景门十字街');
    assert.deepEqual(d, { province: '河南', city: '洛阳', landmark: '洛邑古城/丽景门十字街' });
  });

  it('段数不足/空输入容错', () => {
    assert.deepEqual(parseCtripDistrict('上海-虹桥'), { province: '上海', city: '虹桥', landmark: '' });
    assert.deepEqual(parseCtripDistrict(''), { province: '', city: '', landmark: '' });
    assert.deepEqual(parseCtripDistrict(null), { province: '', city: '', landmark: '' });
  });
});

describe('parseSearchCandidates（T3.2 联想候选解析）', () => {
  const fixture = [
    { type: 'hotel', word: '喜鹊倾城酒店(洛阳应天门南广场洛邑古城景区店)', url: 'http://hotels.ctrip.com/hotel/132615689.html?cityid=350', district: '河南-洛阳-洛邑古城/丽景门十字街' },
    { type: 'hotel', word: '喜鹊倾城酒店(广州店)', url: 'https://hotels.ctrip.com/hotels/99001.html?cityid=32', district: '广东-广州-天河城' },
    { type: 'scenic', word: '洛邑古城', url: 'https://you.ctrip.com/sight/luoyang123/4567.html', district: '河南-洛阳' },
    { type: 'hotel', word: '重复项应去重', url: 'http://hotels.ctrip.com/hotel/132615689.html', district: '河南-洛阳' },
    { type: 'hotel', word: '无 URL 丢弃', url: '', district: '河南-洛阳' },
    null,
  ];

  it('type=hotel 过滤 + hotelId 解析 + 去重 + 脏数据容错', () => {
    const rows = parseSearchCandidates(fixture);
    assert.equal(rows.length, 2);
    assert.deepEqual(
      rows.map((r) => r.providerHotelId),
      ['132615689', '99001']
    );
    assert.equal(rows[0].name, '喜鹊倾城酒店(洛阳应天门南广场洛邑古城景区店)');
    assert.equal(rows[0].city, '洛阳');
    assert.equal(rows[0].province, '河南');
    assert.equal(rows[0].cityId, '350');
  });

  it('city 过滤：district 全文包含城市名（兼容直轿市区名变体）', () => {
    const rows = parseSearchCandidates(fixture, { city: '洛阳' });
    assert.equal(rows.length, 1);
    assert.equal(rows[0].providerHotelId, '132615689');
    assert.equal(parseSearchCandidates(fixture, { city: '上海' }).length, 0);
  });

  it('limit 截断与非法 limit 兑底（兜底默认 10）', () => {
    assert.equal(parseSearchCandidates(fixture, { limit: 1 }).length, 1);
    assert.equal(parseSearchCandidates(fixture, { limit: -1 }).length, 2);
    assert.equal(parseSearchCandidates([], { limit: 5 }).length, 0);
    assert.equal(parseSearchCandidates(null).length, 0);
  });
});

// ②-b 详情坐标提取（竞争圈 geo 路前置）：真实响应字段名未核实，按 ctrip 常见命名候选式防御；
// 提取不到 → lat/lng = null，不误写、不影响既有解析。
describe('parseRoomListResponse ②-b 坐标提取', () => {
  const SALES = [sale(101, 547018058)];
  const PHYS = [phys(547018058, '大床房')];

  it('hotelBasicInfo.latitude/longitude → lat/lng（字符串数字可解析）', () => {
    const json = roomListPayload({
      sales: SALES,
      phys: PHYS,
      extraData: { hotelBasicInfo: { name: 'X', latitude: '34.61', longitude: '112.45' } },
    });
    const parsed = parseRoomListResponse(json);
    assert.equal(parsed.ok, true);
    assert.equal(parsed.lat, 34.61);
    assert.equal(parsed.lng, 112.45);
  });

  it('短键 lat/lng（含 position/coordinate 对象候选）', () => {
    const json = roomListPayload({
      sales: SALES,
      phys: PHYS,
      extraData: { position: { lat: 34.6, lng: 112.4 } },
    });
    const parsed = parseRoomListResponse(json);
    assert.equal(parsed.lat, 34.6);
    assert.equal(parsed.lng, 112.4);
  });

  it('顶层 data.latitude/longitude 兜底', () => {
    const json = roomListPayload({
      sales: SALES,
      phys: PHYS,
      extraData: { latitude: 34.66, longitude: 112.46 },
    });
    const parsed = parseRoomListResponse(json);
    assert.equal(parsed.lat, 34.66);
    assert.equal(parsed.lng, 112.46);
  });

  it('无坐标 → lat/lng 为 null（不影响正常解析）', () => {
    const parsed = parseRoomListResponse(roomListPayload({ sales: SALES, phys: PHYS }));
    assert.equal(parsed.ok, true);
    assert.equal(parsed.lat, null);
    assert.equal(parsed.lng, null);
  });

  it('脏坐标防御：null 不会被 Number() 误判为 0', () => {
    const json = roomListPayload({
      sales: SALES,
      phys: PHYS,
      extraData: { hotelBasicInfo: { name: 'X', latitude: null, longitude: null } },
    });
    const parsed = parseRoomListResponse(json);
    assert.equal(parsed.lat, null);
    assert.equal(parsed.lng, null);
  });
});

// ②-b 坐标透传源码契约（薄胶水无 DI 缝，按 hotelsRouteSource 模式做源码断言）：
// parse → _scrapeOnce 结果 → scraper ctrip 通道 → persistSuccessfulScrape 既有 lat/lng 回写。
describe('②-b 坐标透传源码契约', () => {
  const ctripSource = readFileSync(new URL('../src/lib/ctrip-browser.mjs', import.meta.url), 'utf8');
  const scraperSource = readFileSync(new URL('../src/lib/scraper.mjs', import.meta.url), 'utf8');

  it('_scrapeOnce 成功结果携带坐标（__NEXT_DATA__ 优先，roomList 解析兑底）', () => {
    assert.ok(/__NEXT_DATA__/.test(ctripSource), '须读页面内嵌 __NEXT_DATA__（roomList 响应不含坐标）');
    assert.ok(/extractHotelPosition\(/.test(ctripSource), '须复用 extractHotelPosition 纯函数');
    assert.ok(/lat:\s*pagePosition\.lat\s*\?\?/.test(ctripSource), '_scrapeOnce ok 结果须透传页面坐标');
    assert.ok(/lng:\s*pagePosition\.lng\s*\?\?/.test(ctripSource), '_scrapeOnce ok 结果须透传页面坐标');
  });

  it('scraper ctrip 通道把坐标并入统一 data（供 persistSuccessfulScrape 回写）', () => {
    assert.ok(/res\.lat\s*!=\s*null/.test(scraperSource), '_fetchViaCtrip 须并入 lat');
    assert.ok(/res\.lng\s*!=\s*null/.test(scraperSource), '_fetchViaCtrip 须并入 lng');
  });
});

// ②-b 真实坐标源（2026-10-25 真机实测）：roomList 响应不含酒店坐标
// （hotelBasicInfo 仅 isOneRoomHotel/isOneRoomNonStandardHotel 两个布尔字段），
// 本店坐标固定在 PC 详情页内嵌 __NEXT_DATA__ 的 hotelDetailResponse.hotelPositionInfo。
describe('extractHotelPosition（②-b 真实坐标源 __NEXT_DATA__）', () => {
  const nextData = (pos) => ({ props: { pageProps: { hotelDetailResponse: { hotelPositionInfo: pos } } } });

  it('hotelDetailResponse.hotelPositionInfo.lat/lng → 数字（真机值 34.680537/112.478558）', () => {
    assert.deepEqual(
      extractHotelPosition(nextData({ lat: 34.680537, lng: 112.478558 })),
      { lat: 34.680537, lng: 112.478558 },
    );
  });

  it('字符串数字可解析', () => {
    assert.deepEqual(extractHotelPosition(nextData({ lat: '34.6', lng: '112.4' })), { lat: 34.6, lng: 112.4 });
  });

  it('缺失/异常结构 → null，不阻断采集', () => {
    assert.deepEqual(extractHotelPosition(null), { lat: null, lng: null });
    assert.deepEqual(extractHotelPosition({ props: {} }), { lat: null, lng: null });
    assert.deepEqual(extractHotelPosition(nextData(undefined)), { lat: null, lng: null });
  });

  it('null/空串不误判为 0', () => {
    assert.deepEqual(extractHotelPosition(nextData({ lat: null, lng: '' })), { lat: null, lng: null });
  });

  it('直接传 positionInfo 也支持（evaluate 返回值形态）', () => {
    assert.deepEqual(extractHotelPosition({ lat: 34.5, lng: 112.5 }), { lat: 34.5, lng: 112.5 });
  });
});
