// src/services/competitorGuard.mjs
// 竞争圈变更四道门(冷却→限额→跨品牌→normalize)——backend 路由与 aibot daemon 共享,防止两处口径漂移。
// 企微二期 P0-4 抽取自 hotels.mjs PUT /monitor/:hotelId/competitors,路由行为不变(文案/状态码逐一保真)。

import { normalizeCompetitorRows } from './nearbyContext.mjs';
import { normalizeProviderId } from './providerCatalog.mjs';

const DAY_MS = 86400000;

// 校验并归一一次竞争圈变更。
// entitlements: getUserEntitlements 结果; item: MonitorList 文档(只读 competitorHotels/providerId/competitorNextAdjustAt);
// incomingRows: 提议写入的完整竞争圈行集(非增量); now: 当前时间(可注入,测试用)。
// 返回:
//   { ok:true, rows, competitorLimit, cooldownDays, competitorNextAdjustAt }
//   { ok:false, code, error, ...细节 } —— code: competitor_cooldown | competitor_limit | cross_brand_not_allowed
export function validateCompetitorChange({ entitlements, item, incomingRows, now = Date.now() }) {
  // B2 套餐化:冷却天数读档位(free 7 / pro、连锁 0=不限);0 时不再校验存量冷却标记
  const cooldownDays = Math.max(0, Number(entitlements?.competitorChangeCooldownDays) || 0);

  // 门 1:冷却(任一变更——增或删——都算一次调整)
  if (cooldownDays > 0 && item?.competitorNextAdjustAt && new Date(item.competitorNextAdjustAt).getTime() > now) {
    const nextAt = new Date(item.competitorNextAdjustAt).getTime();
    const remainDays = Math.max(1, Math.ceil((nextAt - now) / DAY_MS));
    return {
      ok: false,
      code: 'competitor_cooldown',
      error: `竞争圈酒店每店每 ${cooldownDays} 天仅可调整 1 次，${remainDays} 天后可再修改`,
      remainDays,
      cooldownDays,
      nextAdjustAt: new Date(nextAt),
    };
  }

  // 门 2:限额(先看 normalize 后真实行数再判超限,避免静默截断)
  const competitorLimit = Number(entitlements?.competitorLimit) || 3;
  const normalized = normalizeCompetitorRows(incomingRows, Number.POSITIVE_INFINITY);
  if (normalized.length > competitorLimit) {
    return {
      ok: false,
      code: 'competitor_limit',
      error: `竞争圈酒店数量超出当前套餐上限（${competitorLimit}）`,
      competitorLimit,
    };
  }

  // 门 3:跨品牌(免费档拦新增;存量已选的跨品牌店 grandfather 保用)
  // ②-e：ctrip 本店豁免——携程门店的竞争圈候选为“用户自有其它携程门店”（同源对标），
  // 与 expectProviderId 相同，本不触发跨品牌门；此处保留豁免以防历史/边界数据混入。
  const existingIds = new Set(
    (Array.isArray(item?.competitorHotels) ? item.competitorHotels : []).map((row) => String(row?.hotelId || '')),
  );
  const expectedProviderId = normalizeProviderId(item?.providerId);
  const crossBrandEnabled = entitlements?.competitorCrossBrandEnabled === true
    || expectedProviderId === 'ctrip';
  if (!crossBrandEnabled && normalized.some((row) =>
    !existingIds.has(String(row.hotelId || '')) && normalizeProviderId(row.providerId) !== expectedProviderId,
  )) {
    return {
      ok: false,
      code: 'cross_brand_not_allowed',
      error: '当前套餐仅支持本集团竞争圈对比，升级专业版可跨集团圈选',
      competitorLimit,
    };
  }

  // 门 4:normalize 结果即写入集;冷却标记按档位写入(0=不限并清空旧硬编码遗留标记)
  return {
    ok: true,
    rows: normalized,
    competitorLimit,
    cooldownDays,
    competitorNextAdjustAt: cooldownDays > 0 ? new Date(now + cooldownDays * DAY_MS) : null,
  };
}
