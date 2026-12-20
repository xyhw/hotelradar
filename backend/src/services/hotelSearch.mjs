// src/services/hotelSearch.mjs - 独立酒店搜索服务（可扩展 provider 链）
import { getActiveProviders } from './scrapeProviders/registry.mjs';
import { getProviderLabel, normalizeProviderId } from './providerCatalog.mjs';

function dedupeRows(rows = []) {
  const seen = new Set();
  const result = [];
  for (const row of rows) {
    const key = String(row?.hotelId || row?.providerHotelId || row?.name || '').trim();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    result.push(row);
  }
  return result;
}

function buildDefaultSearchMeta(providerId = '') {
  const id = normalizeProviderId(providerId);
  const providerLabel = getProviderLabel(id);
  return {
    providerId: id,
    providerLabel,
    searchMode: 'default',
    sortText: `按${providerLabel}官方搜索结果排序`,
  };
}

export function normalizeProviderSearchResult(result, providerId = '') {
  const baseMeta = providerId ? buildDefaultSearchMeta(providerId) : null;

  if (Array.isArray(result)) {
    return {
      rows: result,
      meta: baseMeta,
    };
  }

  if (!result || typeof result !== 'object') {
    return {
      rows: [],
      meta: baseMeta,
    };
  }

  const rows = Array.isArray(result.rows) ? result.rows : [];
  const rawMeta = result.meta && typeof result.meta === 'object' ? result.meta : null;
  if (!rawMeta) {
    return {
      rows,
      meta: baseMeta,
    };
  }

  const mergedProviderId = normalizeProviderId(rawMeta.providerId || providerId);
  return {
    rows,
    meta: {
      ...baseMeta,
      ...rawMeta,
      providerId: mergedProviderId,
      providerLabel: String(rawMeta.providerLabel || getProviderLabel(mergedProviderId)),
    },
  };
}

async function runProviderChain(method, args, options = {}) {
  const providerIds = options.providerId ? [String(options.providerId).trim()] : options.providerIds;
  const providers = getActiveProviders(providerIds);
  const errors = [];
  const rows = [];

  for (const provider of providers) {
    if (typeof provider?.[method] !== 'function') continue;
    try {
      const providerRows = await provider[method](...args);
      if (Array.isArray(providerRows) && providerRows.length) {
        rows.push(...providerRows);
      }
    } catch (error) {
      errors.push(`[${provider.id}] ${error.message}`);
    }
  }

  if (errors.length) {
    console.error(`[hotelSearch] ${method} failed across providers: ${errors.join(' | ')}`);
  }
  return dedupeRows(rows);
}

export function getConfiguredSearchProviderIds() {
  return getActiveProviders().map((provider) => provider.id);
}

export async function searchHotels(keyword, city = '上海', options = {}) {
  const providerIds = options.providerId ? [String(options.providerId).trim()] : options.providerIds;
  const providers = getActiveProviders(providerIds);
  const errors = [];
  const failures = [];
  const rows = [];
  const metas = [];

  // 云端携程采集已下线（改为桌面端本地采集）。
  // 携程 provider 依赖服务器端浏览器，未下线时会长时间挂起而非抛错，
  // 这里直接短路返回明确提示，避免用户看到无限转圈。
  const cloudCtripEnabled =
    String(process.env.CLOUD_CTRIP_ENABLED || 'false').toLowerCase() === 'true';

  for (const provider of providers) {
    if (typeof provider?.searchHotels !== 'function') continue;
    if (provider.id === 'ctrip' && !cloudCtripEnabled) {
      errors.push('[ctrip] 云端携程采集已停用，请在桌面版「本地携程采集」中直接搜索酒店');
      continue;
    }
    try {
      const result = await provider.searchHotels(keyword, city, options);
      const normalized = normalizeProviderSearchResult(result, provider.id);
      if (normalized.meta) metas.push(normalized.meta);
      if (normalized.rows.length) {
        rows.push(...normalized.rows);
      }
    } catch (error) {
      errors.push(`[${provider.id}] ${error.message}`);
      failures.push(`${provider.id}: ${error.message}`);
    }
  }

  // 只对真实异常打 stderr；“云端携程已停用”属于预期提示（随 errors 返回给前端），
  // 不重复刷日志。
  if (failures.length) {
    console.error(`[hotelSearch] searchHotels failed across providers: ${failures.join(' | ')}`);
  }

  return {
    rows: dedupeRows(rows),
    meta: metas[0] || null,
    metas,
    errors,
  };
}

export async function searchNearby(lat, lng, radiusKm = 3, city = '', options = {}) {
  return runProviderChain('searchNearby', [lat, lng, radiusKm, city, options], options);
}
