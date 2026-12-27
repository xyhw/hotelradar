import { normalizeProviderContext } from './providerCatalog.mjs';
import { normalizeProviderDistanceMeters } from './providerDistance.mjs';
import { buildHotelDetailUrl } from '../utils/hotel-url.mjs';

function toFiniteNumberOrNull(value) {
  const num = Number(value);
  return Number.isFinite(num) ? num : null;
}

export function buildNearbyDisplayItem(row = {}, selectedScrapedAt = null) {
  const provider = normalizeProviderContext(row);
  return {
    hotelId: provider.hotelId,
    providerId: provider.providerId,
    providerHotelId: provider.providerHotelId,
    name: String(row?.name || row?.hotelName || ''),
    minPrice: row?.minPrice ?? row?.lowestPrice ?? row?.price ?? null,
    distance: normalizeProviderDistanceMeters(provider.providerId, row?.distance ?? row?.dis ?? null),
    scrapedAt: selectedScrapedAt || null,
  };
}

export function normalizeCompetitorRows(rows = [], limit = 3) {
  // 显式传 Infinity = 不截断（PUT 需先看真实行数再判超限，避免静默截断);
  // 不传参默认 3 保持旧兼容
  const maxCount = Number.isFinite(Number(limit)) ? Math.max(1, Math.floor(Number(limit))) : Infinity;
  return (rows || [])
    .map((row) => {
      const provider = normalizeProviderContext(row);
      return {
        hotelId: provider.hotelId,
        providerId: provider.providerId,
        providerHotelId: provider.providerHotelId,
        name: String(row?.name || row?.hotelName || ''),
        brand: String(row?.brand || ''),
        city: String(row?.city || ''),
        cityCode: String(row?.cityCode || ''),
        address: String(row?.address || ''),
        detailUrl: String(row?.detailUrl || ''),
        lat: row?.lat == null ? null : toFiniteNumberOrNull(row.lat),
        lng: row?.lng == null ? null : toFiniteNumberOrNull(row.lng),
        distance: normalizeProviderDistanceMeters(provider.providerId, row?.distance ?? row?.dis ?? null),
        source: String(row?.source || ''),
        addedAt: row?.addedAt || null,
      };
    })
    .filter((row) => row.hotelId && row.name)
    .sort((a, b) => Number(a.distance ?? Number.POSITIVE_INFINITY) - Number(b.distance ?? Number.POSITIVE_INFINITY))
    .slice(0, maxCount);
}

export function normalizeNearbyCandidateRows(rows = [], currentHotelId = '') {
  const normalized = (rows || [])
    .map((row) => {
      const provider = normalizeProviderContext(row);
      return {
        hotelId: provider.hotelId,
        providerId: provider.providerId,
        providerHotelId: provider.providerHotelId,
        name: String(row?.name || row?.hotelName || ''),
        brand: String(row?.brand || ''),
        city: String(row?.city || ''),
        cityCode: String(row?.cityCode || ''),
        address: String(row?.address || ''),
        detailUrl: String(row?.detailUrl || buildHotelDetailUrl(provider.hotelId, { providerId: provider.providerId, providerHotelId: provider.providerHotelId })),
        lat: row?.lat == null ? null : toFiniteNumberOrNull(row.lat),
        lng: row?.lng == null ? null : toFiniteNumberOrNull(row.lng),
        distance: normalizeProviderDistanceMeters(provider.providerId, row?.distance ?? row?.dis ?? null),
      };
    })
    .filter((row) => row.hotelId && row.hotelId !== String(currentHotelId || '') && row.name)
    .sort((a, b) => Number(a.distance ?? Number.POSITIVE_INFINITY) - Number(b.distance ?? Number.POSITIVE_INFINITY));

  const byProvider = new Map();
  for (const row of normalized) {
    const providerId = row.providerId || 'jinjiang';
    const providerRows = byProvider.get(providerId) || [];
    if (providerRows.length < 10) providerRows.push(row);
    byProvider.set(providerId, providerRows);
  }
  return [...byProvider.values()].flat();
}

export function resolveNearbySourceRows(selected = null, monitorItem = null) {
  if (Array.isArray(selected?.nearby) && selected.nearby.length) return selected.nearby;
  if (Array.isArray(monitorItem?.competitorHotels) && monitorItem.competitorHotels.length) return monitorItem.competitorHotels;
  if (Array.isArray(monitorItem?.nearbyCandidates)) return monitorItem.nearbyCandidates;
  return [];
}

export function buildNearbyDisplayRows(selected = null, monitorItem = null, currentHotelId = '', selectedScrapedAt = null, limit = 3) {
  return resolveNearbySourceRows(selected, monitorItem)
    .map((row) => buildNearbyDisplayItem(row, selectedScrapedAt))
    .filter((row) => row.hotelId && row.hotelId !== String(currentHotelId || ''))
    .sort((a, b) => Number(a.distance ?? Number.POSITIVE_INFINITY) - Number(b.distance ?? Number.POSITIVE_INFINITY))
    .slice(0, Math.max(1, Number(limit) || 3));
}

export function normalizeCompetitorResponseState(item = {}, limit = 3) {
  const hotelId = String(item?.hotelId || '').trim();
  const nearbyCandidates = normalizeNearbyCandidateRows(item?.nearbyCandidates || [], hotelId);
  const competitorHotels = normalizeCompetitorRows(item?.competitorHotels || [], limit);
  const nearbyHotelIds = competitorHotels.map((row) => row.hotelId).filter(Boolean);
  return {
    nearbyCandidates,
    competitorHotels,
    nearbyHotelIds,
  };
}
