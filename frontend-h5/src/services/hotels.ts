import http from './http'

export type HotelSearchMeta = {
  providerId?: string
  providerLabel?: string
  searchMode?: string
  sortText?: string
  promptName?: string
  promptLabels?: string[]
  matchHint?: string
}

export async function searchHotels(q: string, city?: string, providerId?: string) {
  const res = await http.get('/api/hotels/search', { params: { q, city, providerId } })
  return {
    results: Array.isArray(res.data?.results) ? res.data.results : [],
    meta: res.data?.meta as HotelSearchMeta | null,
    errors: Array.isArray(res.data?.errors) ? (res.data.errors as string[]) : [],
  }
}

export async function getMonitorList(status: 'all' | 'active' | 'paused' = 'all') {
  const res = await http.get('/api/hotels/monitor', { params: { status } })
  return res.data.list
}

export async function addMonitor(payload: any) {
  const res = await http.post('/api/hotels/monitor', payload)
  return res.data as { ok?: boolean; item?: any; nearbyCandidates?: any[]; message?: string }
}

export async function getCompetitors(hotelId: string, options: { refresh?: boolean } = {}) {
  const res = await http.get(`/api/hotels/monitor/${hotelId}/competitors`, {
    params: options.refresh ? { refresh: 1 } : {},
  })
  return res.data as {
    hotelId: string
    hotelName: string
    competitorHotels: any[]
    nearbyCandidates: any[]
    competitorUpdatedAt?: string
    competitorNextAdjustAt?: string
    canAdjustNow?: boolean
    competitorCrossBrandEnabled?: boolean
    competitorChangeCooldownDays?: number
    providerId?: string
    competitorLimit?: number
    nearbySource?: string
  }
}

export async function updateCompetitors(hotelId: string, competitors: any[]) {
  const res = await http.put(`/api/hotels/monitor/${hotelId}/competitors`, { competitors })
  return res.data as { ok?: boolean; competitorHotels?: any[]; competitorUpdatedAt?: string; competitorNextAdjustAt?: string; message?: string }
}

export async function updateMonitorStatus(hotelId: string, isActive: boolean) {
  const res = await http.patch(`/api/hotels/monitor/${hotelId}/status`, { isActive })
  return res.data as { ok?: boolean; item?: any; message?: string }
}

export async function removeMonitor(hotelId: string) {
  const res = await http.delete(`/api/hotels/monitor/${hotelId}`)
  return res.data.ok
}
