// src/routes/hotels.mjs - 酒店搜索与竞品列表
import { Router } from 'express';
import { authenticate } from '../middleware/auth.mjs';
import { ctripCompetitorAddLimiter } from '../middleware/rateLimiter.mjs';
import MonitorList from '../models/MonitorList.mjs';
import ScrapeRecord from '../models/ScrapeRecord.mjs';
import { searchHotels, searchNearby } from '../services/hotelSearch.mjs';
import { triggerScrape } from '../services/scrapeService.mjs';
import { opLog } from '../middleware/logger.mjs';
import { getUserEntitlements } from '../services/entitlements.mjs';
import { normalizeProviderContext, normalizeProviderId } from '../services/providerCatalog.mjs';
import {
  normalizeCompetitorResponseState,
  normalizeCompetitorRows,
  normalizeNearbyCandidateRows,
} from '../services/nearbyContext.mjs';
import { searchGeoHotels, searchNearbyCrossBrand } from '../services/geoHotelSearch.mjs';
import { validateCompetitorChange } from '../services/competitorGuard.mjs';
import { buildHotelDetailUrl } from '../utils/hotel-url.mjs';
import { resolveCityCodeSafe } from '../utils/city-codes.mjs';
import { resolveCityFromCoords } from '../utils/geoCityResolver.mjs';

const router = Router();

export function parseRefreshFlag(value) {
  const text = String(value || '').trim().toLowerCase();
  return ['1', 'true', 'yes', 'y', 'on'].includes(text);
}

export function shouldRefreshCompetitorCandidates(item = {}, forceRefresh = false) {
  if (item?.lat == null || item?.lng == null) return false;
  if (forceRefresh) return true;
  return !Array.isArray(item?.nearbyCandidates) || item.nearbyCandidates.length === 0;
}

// GET /api/hotels/search?q=关键词&city=城市
// 支持两种鉴权：用户 Bearer token（H5/Admin）或 127.0.0.1 本地回环直接放行（aibot 等内部微服务转发）
router.get('/search', async (req, res, next) => {
  // 内部转发白名单：回环地址 + 内部调用方标头双校验（aibot 静默注册用户无 Web JWT）。
  // 双条件收紧：本机其他进程不带标头仍走公网同款 JWT 鉴权，401 契约不变。
  const isLoopback = ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.ip || req.socket?.remoteAddress);
  if (isLoopback && req.get('X-Internal-Caller') === 'aibot') {
    return next();
  }
  return authenticate(req, res, next);
}, async (req, res, next) => {
  try {
    const { q, city, providerId = '' } = req.query;
    if (!q) return res.status(400).json({ error: '请输入搜索关键词' });
    if (!city) return res.status(400).json({ error: '请选择城市' });
    const rawProviderId = String(providerId || '').trim();
    if (!rawProviderId) return res.status(400).json({ error: '请先选择集团' });
    const resolvedProviderId = normalizeProviderId(rawProviderId);
    if (resolvedProviderId !== rawProviderId) {
      return res.status(400).json({ error: '无效集团类型' });
    }
    const { rows: results, meta, errors: searchErrors } = await searchHotels(q, city, { providerId: resolvedProviderId });
    res.json({ results, meta, errors: searchErrors || [] });
  } catch (err) { next(err); }
});

// GET /api/hotels/nearby?lat=xx&lng=xx&radius=3
router.get('/nearby', authenticate, async (req, res, next) => {
  try {
    const { lat, lng, radius = 3, city = '', providerId = '', providerHotelId = '', hotelId = '', cityCode = '' } = req.query;
    if (lat === undefined || lng === undefined) {
      return res.status(400).json({ error: '请提供坐标' });
    }

    const latNum = Number(lat);
    const lngNum = Number(lng);
    const radiusNum = Number(radius);

    if (!Number.isFinite(latNum) || !Number.isFinite(lngNum)) {
      return res.status(400).json({ error: '坐标格式无效' });
    }

    const safeRadius = Number.isFinite(radiusNum) && radiusNum > 0 ? radiusNum : 3;
    const results = await searchNearby(latNum, lngNum, safeRadius, String(city || ''), {
      providerId: String(providerId || '').trim(),
      providerHotelId: String(providerHotelId || '').trim(),
      hotelId: String(hotelId || '').trim(),
      cityCode: String(cityCode || '').trim(),
    });
    res.json({ results });
  } catch (err) { next(err); }
});

// GET /api/hotels/geo-search?lat=xx&lng=xx&city=城市&radius=5
router.get('/geo-search', authenticate, async (req, res, next) => {
  try {
    const { lat, lng, city = '', cityCode = '', radius = 5, providerId = '', providerIds = '' } = req.query;
    if (lat === undefined || lng === undefined) {
      return res.status(400).json({ error: '请提供坐标' });
    }

    const latNum = Number(lat);
    const lngNum = Number(lng);
    const radiusNum = Number(radius);
    const safeCityCode = String(cityCode || '').trim();

    if (!Number.isFinite(latNum) || !Number.isFinite(lngNum)) {
      return res.status(400).json({ error: '坐标格式无效' });
    }

    let safeCity = String(city || '').trim();
    // 纯坐标反查：city/cityCode 均缺省时由坐标定位最近地级市（华住 geo 搜索强依赖城市名）。
    if (!safeCity && !safeCityCode) {
      const resolved = resolveCityFromCoords(latNum, lngNum);
      if (!resolved) {
        return res.status(400).json({ error: '无法识别该坐标所在城市，请附带 city 参数' });
      }
      safeCity = resolved.cityName;
    }

    const results = await searchGeoHotels(latNum, lngNum, safeCity, {
      cityCode: safeCityCode,
      radiusKm: Number.isFinite(radiusNum) && radiusNum > 0 ? radiusNum : 5,
      providerId: String(providerId || '').trim(),
      providerIds: String(providerIds || '')
        .split(',')
        .map((value) => value.trim())
        .filter(Boolean),
    });

    res.json(results);
  } catch (err) { next(err); }
});

// GET /api/hotels/monitor - 获取监控列表
router.get('/monitor', authenticate, async (req, res, next) => {
  try {
    const { status = 'all' } = req.query;
    const query = { userId: req.user._id, role: { $ne: 'competitor' } };
    if (status === 'active') query.isActive = true;
    if (status === 'paused') query.isActive = false;
    const list = await MonitorList.find(query).sort({ updatedAt: -1, addedAt: -1 });
    res.json({ list });
  } catch (err) { next(err); }
});

// GET /api/hotels/monitor/:hotelId/competitors - 获取竞争圈配置与候选
router.get('/monitor/:hotelId/competitors', authenticate, async (req, res, next) => {
  try {
    const item = await MonitorList.findOne({ userId: req.user._id, hotelId: req.params.hotelId });
    if (!item) return res.status(404).json({ error: '我的酒店不存在' });

    const entitlements = await getUserEntitlements(req.user);
    const competitorLimit = Number(entitlements?.competitorLimit) || 3;
    const forceRefresh = parseRefreshFlag(req.query.refresh);
    const normalizedState = normalizeCompetitorResponseState(item, competitorLimit);
    let nearbyCandidates = normalizedState.nearbyCandidates;
    let competitorHotels = normalizedState.competitorHotels;
    let nearbySource = nearbyCandidates.length ? 'cache' : 'empty';
    let shouldPersist = false;

    if (JSON.stringify(item.nearbyCandidates || []) !== JSON.stringify(nearbyCandidates)) {
      item.nearbyCandidates = nearbyCandidates;
      shouldPersist = true;
    }
    if (JSON.stringify(item.competitorHotels || []) !== JSON.stringify(competitorHotels)) {
      item.competitorHotels = competitorHotels;
      item.nearbyHotelIds = normalizedState.nearbyHotelIds;
      shouldPersist = true;
    }

    const ownProviderId = String(item.providerId || '').trim().toLowerCase();
    if (ownProviderId === 'ctrip') {
      // 方案 A（同源）：携程门店的竞争圈候选 = 该用户其它携程门店（携程对标携程）。
      // 这些店本身也在被主采，直接用它们各自最新的 ScrapeRecord 作为对标价，无需额外抓取。
      const ctripSiblings = await MonitorList.find(
        { userId: req.user._id, providerId: 'ctrip', hotelId: { $ne: item.hotelId }, isActive: true, role: { $ne: 'competitor' } },
        { hotelId: 1, providerId: 1, providerHotelId: 1, name: 1, brand: 1, city: 1, cityCode: 1, address: 1, detailUrl: 1, lat: 1, lng: 1 }
      ).lean();
      if (ctripSiblings.length) {
        const siblingIds = ctripSiblings.map((h) => h.hotelId);
        const latestRecords = await ScrapeRecord.aggregate([
          { $match: { userId: req.user._id, hotelId: { $in: siblingIds } } },
          { $sort: { servedAt: -1, scrapedAt: -1 } },
          { $group: { _id: '$hotelId', minPrice: { $first: '$minPrice' }, scrapedAt: { $first: '$scrapedAt' } } },
        ]);
        const priceMap = new Map(latestRecords.map((r) => [String(r._id), r]));
        nearbyCandidates = normalizeNearbyCandidateRows(
          ctripSiblings.map((h) => {
            const rec = priceMap.get(String(h.hotelId));
            return {
              hotelId: h.hotelId,
              providerId: 'ctrip',
              providerHotelId: h.providerHotelId,
              name: h.name,
              brand: h.brand,
              city: h.city,
              cityCode: h.cityCode,
              address: h.address,
              detailUrl: h.detailUrl,
              lat: h.lat,
              lng: h.lng,
              minPrice: rec && Number(rec.minPrice) > 0 ? rec.minPrice : null,
            };
          }),
          item.hotelId
        );
        item.nearbyCandidates = nearbyCandidates;
        nearbySource = 'own-ctrip';
        shouldPersist = true;
      } else {
        nearbyCandidates = [];
        nearbySource = 'empty-own-ctrip';
        item.nearbyCandidates = [];
        shouldPersist = true;
      }
    } else if (shouldRefreshCompetitorCandidates(item, forceRefresh)) {
      let nearbyRows = null;
      try {
        // 跨品牌：本店品牌走参考店检索，其他品牌（如华住）走 geo/POI 检索，候选可跨集团。
        nearbyRows = await searchNearbyCrossBrand({
          lat: item.lat,
          lng: item.lng,
          radiusKm: 10,
          city: String(item.city || ''),
          cityCode: String(item.cityCode || '').trim(),
          providerId: String(item.providerId || '').trim(),
          providerHotelId: String(item.providerHotelId || '').trim(),
          hotelId: String(item.hotelId || '').trim(),
        });
      } catch {
        if (forceRefresh) {
          return res.status(502).json({ error: '候选酒店刷新失败，请稍后重试' });
        }
        nearbyCandidates = normalizedState.nearbyCandidates;
        nearbySource = nearbyCandidates.length ? 'cache' : 'empty';
        shouldPersist = false;
      }
      if (nearbyRows !== null) {
        nearbyCandidates = normalizeNearbyCandidateRows(nearbyRows, item.hotelId);
        item.nearbyCandidates = nearbyCandidates;
        nearbySource = 'live';
        shouldPersist = true;
      }
    }

    if ((!Array.isArray(item.competitorHotels) || item.competitorHotels.length === 0) && nearbyCandidates.length) {
      const defaultCompetitors = normalizeCompetitorRows(nearbyCandidates, competitorLimit);
      competitorHotels = defaultCompetitors;
      item.competitorHotels = defaultCompetitors;
      item.nearbyHotelIds = defaultCompetitors.map((x) => x.hotelId).filter(Boolean);
      shouldPersist = true;
    } else {
      competitorHotels = normalizeCompetitorRows(item.competitorHotels || [], competitorLimit);
      if (JSON.stringify(item.competitorHotels || []) !== JSON.stringify(competitorHotels)) {
        item.competitorHotels = competitorHotels;
        item.nearbyHotelIds = competitorHotels.map((x) => x.hotelId).filter(Boolean);
        shouldPersist = true;
      }
    }

    if (shouldPersist) {
      await item.save();
    }

    const canAdjustNow = !item.competitorNextAdjustAt || new Date(item.competitorNextAdjustAt).getTime() <= Date.now();
    res.json({
      hotelId: item.hotelId,
      hotelName: item.name,
      competitorHotels: competitorHotels,
      nearbyCandidates: nearbyCandidates,
      competitorUpdatedAt: item.competitorUpdatedAt || null,
      competitorNextAdjustAt: item.competitorNextAdjustAt || null,
      canAdjustNow,
      // B2 套餐门控：前端据此过滤跨品牌候选与冷却文案
      competitorCrossBrandEnabled: entitlements?.competitorCrossBrandEnabled === true,
      competitorChangeCooldownDays: Math.max(0, Number(entitlements?.competitorChangeCooldownDays) || 0),
      providerId: String(item.providerId || ''),
      competitorLimit,
      // ②-6：H5 竞争圈编辑器空态区分「坐标未回写（待首采）」vs「真无候选」
      hasGeo: item.lat != null && item.lng != null,
      nearbySource,
    });
  } catch (err) { next(err); }
});

// PUT /api/hotels/monitor/:hotelId/competitors - 设置竞争圈酒店（7天最多调整1次）
router.put('/monitor/:hotelId/competitors', authenticate, async (req, res, next) => {
  try {
    const entitlements = await getUserEntitlements(req.user);

    const { competitors = [] } = req.body || {};
    const item = await MonitorList.findOne({ userId: req.user._id, hotelId: req.params.hotelId });
    if (!item) return res.status(404).json({ error: '我的酒店不存在' });

    // 四道门抽共享(企微二期 P0-4):冷却→限额→跨品牌→normalize,与 aibot 同一口径;
    // 文案/状态码与原内联实现逐一保真(cooldown→429,其余→400)
    const verdict = validateCompetitorChange({ entitlements, item, incomingRows: competitors });
    if (!verdict.ok) {
      return res.status(verdict.code === 'competitor_cooldown' ? 429 : 400)
        .json({ error: verdict.error, code: verdict.code });
    }

    item.competitorHotels = verdict.rows;
    item.nearbyHotelIds = verdict.rows.map((x) => x.hotelId).filter(Boolean);
    item.competitorUpdatedAt = new Date();
    // 冷却标记由 guard 按档位返回(0=不限并清空旧硬编码遗留标记)
    item.competitorNextAdjustAt = verdict.competitorNextAdjustAt;
    await item.save();
    await deactivateUnusedCompetitorTargets(req.user._id);

    res.json({
      ok: true,
      competitorHotels: item.competitorHotels,
      competitorUpdatedAt: item.competitorUpdatedAt,
      competitorNextAdjustAt: item.competitorNextAdjustAt,
      message: '竞争圈酒店已更新',
    });
  } catch (err) { next(err); }
});

async function deactivateUnusedCompetitorTargets(userId) {
  const ownHotels = await MonitorList.find({
    userId,
    isActive: true,
    role: { $ne: 'competitor' },
  }).lean();
  const referenced = new Set();
  for (const hotel of ownHotels) {
    for (const competitor of hotel.competitorHotels || []) {
      if (competitor?.hotelId) referenced.add(String(competitor.hotelId));
    }
  }
  await MonitorList.updateMany(
    { userId, role: 'competitor', hotelId: { $nin: [...referenced] } },
    { $set: { isActive: false } },
  );
}

router.post('/monitor/:hotelId/competitors/from-ctrip',
  ctripCompetitorAddLimiter,
  authenticate,
  opLog('competitor.add_from_ctrip', (req) => ({ target: req.params.hotelId, hotelId: req.body?.providerHotelId })),
  async (req, res, next) => {
    try {
      const mainHotelId = String(req.params.hotelId || '');
      const item = await MonitorList.findOne({
        userId: req.user._id,
        hotelId: mainHotelId,
        role: { $ne: 'competitor' },
      });
      if (!item) return res.status(404).json({ error: '我的酒店不存在' });

      const providerHotelId = String(req.body?.providerHotelId || '').trim();
      if (!/^\d+$/.test(providerHotelId)) {
        return res.status(400).json({ error: '仅支持携程酒店' });
      }
      const mainProvider = normalizeProviderContext(item);
      if (mainProvider.providerId !== 'ctrip') {
        return res.status(400).json({ error: '携程酒店只能添加到携程主店的竞争圈', code: 'CTRIP_MAIN_REQUIRED' });
      }
      const ctx = normalizeProviderContext({
        providerId: 'ctrip',
        providerHotelId,
        hotelId: `ctrip:${providerHotelId}`,
      });
      if (ctx.hotelId === mainHotelId) {
        return res.status(400).json({ error: '不能把自己的酒店加为竞对' });
      }
      const own = await MonitorList.exists({
        userId: req.user._id,
        providerId: 'ctrip',
        providerHotelId,
        role: { $ne: 'competitor' },
      });
      if (own) {
        return res.status(409).json({ error: '该酒店已在你的酒店列表中，不能加为竞对', code: 'OWN_HOTEL' });
      }

      const entitlements = await getUserEntitlements(req.user);
      const limit = Number(entitlements?.competitorLimit) || 3;
      const current = Array.isArray(item.competitorHotels) ? item.competitorHotels : [];
      const existing = current.find((row) => String(row.hotelId) === ctx.hotelId);
      // 携程手动添加是逐个消费套餐名额，不替换/重配整圈；已有冷却不能阻止尚有名额的增量添加。
      // 完整圈选 PUT 仍按 competitorChangeCooldownDays 限制变更频率。
      if (!existing && current.length >= limit) {
        return res.status(403).json({ error: `竞争圈最多 ${limit} 家`, code: 'competitor_limit' });
      }

      const detailUrl = String(req.body?.detailUrl || '').trim()
        || buildHotelDetailUrl(ctx.hotelId, { providerId: 'ctrip', providerHotelId });
      const row = normalizeCompetitorRows([{
        hotelId: ctx.hotelId,
        providerId: 'ctrip',
        providerHotelId,
        name: String(req.body?.name || '').trim(),
        city: String(req.body?.city || '').trim(),
        cityCode: String(req.body?.cityCode || '').trim(),
        address: String(req.body?.address || '').trim(),
        detailUrl,
        lat: req.body?.lat,
        lng: req.body?.lng,
        source: 'ctrip_manual',
        addedAt: new Date(),
      }], 1)[0];
      if (!row) return res.status(400).json({ error: '缺少酒店名称' });

      if (!existing) {
        item.competitorHotels = [...current, row];
        item.nearbyHotelIds = item.competitorHotels.map((x) => x.hotelId).filter(Boolean);
        item.competitorUpdatedAt = new Date();
        await item.save();
      }

      await MonitorList.findOneAndUpdate(
        { userId: req.user._id, hotelId: ctx.hotelId },
        {
          $set: {
            role: 'competitor',
            providerId: 'ctrip',
            providerHotelId,
            name: row.name,
            city: row.city,
            cityCode: row.cityCode,
            address: row.address,
            detailUrl: row.detailUrl,
            lat: row.lat,
            lng: row.lng,
            isActive: true,
            addedAt: new Date(),
          },
        },
        { upsert: true, new: true, setDefaultsOnInsert: true },
      );
      // 统一队列入队；云端消费者跳过携程，由桌面端认领并复用本机登录态执行。
      const hidden = await MonitorList.findOne({ userId: req.user._id, hotelId: ctx.hotelId }).lean();
      const jobIds = hidden && !existing
        ? await triggerScrape(req.user, [hidden], { manual: true, source: 'competitor_add' })
          .catch((e) => {
            console.error('[competitor.add_from_ctrip] immediate scrape failed:', e?.message || e);
            return [];
          })
        : [];

      res.json({
        ok: true,
        already: Boolean(existing),
        jobIds,
        queueWarning: !existing && !jobIds.length ? '竞对已添加，但采集未入队，请点击立即采集重试' : '',
        competitorHotels: item.competitorHotels || [],
        competitorLimit: limit,
      });
    } catch (err) { next(err); }
  });

// POST /api/hotels/monitor - 添加监控酒店
router.post('/monitor',
  authenticate,
  opLog('monitor.add', (req) => ({ target: req.body.name || req.body.hotelId, hotelId: req.body.hotelId })),
  async (req, res, next) => {
  try {
    const { hotelId: rawHotelId, providerId = '', providerHotelId = '', name, brand, brandCode, city, cityCode, lat, lng, address, detailUrl, rateUrl } = req.body;
    const ctx = normalizeProviderContext({
      providerId,
      providerHotelId,
      hotelId: rawHotelId,
    });

    if (!ctx.providerHotelId) return res.status(400).json({ error: '缺少酒店信息' });
    // ctrip 手动添加（粘贴详情页链接/ID）时可能没有酒店名，用 ID 占位，等本地采集成功后由采集回写真实名。
    const resolvedName = String(name || '').trim()
      || (ctx.providerId === 'ctrip' ? `携程酒店 ${ctx.providerHotelId}` : '');
    if (!resolvedName) return res.status(400).json({ error: '缺少酒店信息' });

    const count = await MonitorList.countDocuments({ userId: req.user._id, isActive: true, role: { $ne: 'competitor' } });
    const entitlements = await getUserEntitlements(req.user);
    const hotelLimit = Number(entitlements?.hotelLimit ?? 1);
    // 若该店已在监控列表（重复添加/幂等更新），不占用新名额、不拦截。
    const alreadyMonitored = await MonitorList.exists({ userId: req.user._id, hotelId: ctx.hotelId, role: { $ne: 'competitor' } });
    if (!alreadyMonitored && count >= hotelLimit) {
      return res.status(403).json({ error: `当前套餐最多监控 ${hotelLimit} 家酒店，请升级套餐` });
    }

    // ②-a 锦江城市码兜底：联想行未带 cityCode（如携程酒店）时按城市名查表补齐，
    // 供竞争圈 geo 路的锦江城市级候选使用；查不到/查表失败 → 空串，不阻断加监控
    const resolvedCityCode = String(cityCode || '').trim()
      || await resolveCityCodeSafe(String(city || '').trim());

    let nearbyCandidates = [];
    let defaultCompetitors = [];
    if (lat != null && lng != null) {
      const nearbyRows = await searchNearbyCrossBrand({
        // 跨品牌：本店品牌参考店检索 + 其他品牌 geo 检索（详见 geoHotelSearch.mjs）
        lat,
        lng,
        radiusKm: 10,
        city: String(city || ''),
        cityCode: resolvedCityCode,
        providerId: ctx.providerId,
        providerHotelId: ctx.providerHotelId,
        hotelId: ctx.hotelId,
      }).catch(() => []);
      nearbyCandidates = normalizeNearbyCandidateRows(nearbyRows, ctx.hotelId);
      defaultCompetitors = normalizeCompetitorRows(nearbyCandidates, Number(entitlements?.competitorLimit) || 3);
    }

    const resolvedDetailUrl = String(detailUrl || rateUrl || '').trim() || buildHotelDetailUrl(ctx.hotelId, {
      providerId: ctx.providerId,
      providerHotelId: ctx.providerHotelId,
    });

    const item = await MonitorList.findOneAndUpdate(
      { userId: req.user._id, hotelId: ctx.hotelId },
      {
        hotelId: ctx.hotelId,
        role: 'own',
        providerId: ctx.providerId,
        providerHotelId: ctx.providerHotelId,
        name: resolvedName,
        brand,
        brandCode: String(brandCode || '').trim(),
        city,
        cityCode: resolvedCityCode,
        lat,
        lng,
        address: String(address || '').trim(),
        detailUrl: resolvedDetailUrl,
        rateUrl: String(rateUrl || '').trim(),
        metaUpdatedAt: new Date(),
        isActive: true,
        addedAt: new Date(),
        nearbyCandidates,
        competitorHotels: defaultCompetitors,
        nearbyHotelIds: defaultCompetitors.map((x) => x.hotelId).filter(Boolean),
      },
      { upsert: true, new: true }
    );

    triggerScrape(req.user, [item], { manual: true, source: 'monitor_add' })
      .catch((e) => console.error('[monitor.add] immediate scrape failed:', e?.message || e));

    res.json({
      ok: true,
      item,
      nearbyCandidates,
      message: '酒店添加成功，接下来可以设置竞争圈。',
    });
  } catch (err) { next(err); }
});

// DELETE /api/hotels/monitor/:hotelId - 移除监控酒店
router.delete('/monitor/:hotelId',
  authenticate,
  opLog('monitor.remove', (req) => ({ target: req.params.hotelId, hotelId: req.params.hotelId })),
  async (req, res, next) => {
    try {
      const removed = await MonitorList.findOneAndDelete(
        { userId: req.user._id, hotelId: req.params.hotelId }
      );
      if (!removed) return res.status(404).json({ error: '我的酒店不存在' });
      res.json({ ok: true });
    } catch (err) { next(err); }
  }
);

// PATCH /api/hotels/monitor/:hotelId/status - 暂停/恢复监控
router.patch('/monitor/:hotelId/status',
  authenticate,
  opLog('monitor.status', (req) => ({ target: req.params.hotelId, hotelId: req.params.hotelId, isActive: req.body?.isActive })),
  async (req, res, next) => {
    try {
      const { isActive } = req.body || {};
      if (typeof isActive !== 'boolean') {
        return res.status(400).json({ error: 'isActive 必须是布尔值' });
      }
      const item = await MonitorList.findOneAndUpdate(
        { userId: req.user._id, hotelId: req.params.hotelId },
        { isActive },
        { new: true }
      );
      if (!item) return res.status(404).json({ error: '我的酒店不存在' });
      res.json({ ok: true, item, message: isActive ? '已恢复监控' : '已暂停监控' });
    } catch (err) { next(err); }
  }
);

export default router;
