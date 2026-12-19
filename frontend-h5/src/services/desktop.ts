export const isDesktopApp = () => __HOTELRADAR_DESKTOP__

export async function openCtripBrowser(): Promise<void> {
  if (!isDesktopApp()) return
  const { invoke } = await import('@tauri-apps/api/core')
  await invoke('open_ctrip_browser')
}

export async function saveUploadSettings(apiBase: string, token: string, userId = ''): Promise<void> {
  if (!isDesktopApp()) return
  const { invoke } = await import('@tauri-apps/api/core')
  await invoke('save_upload_settings', { settings: { apiBase, token, userId: userId || null } })
}

export type OutboxStats = { pending: number; failed: number; synced: number }
export type OutboxSyncResult = { synced: number; failed: number; pending: number; errors: string[] }

export async function outboxStats(): Promise<OutboxStats> {
  if (!isDesktopApp()) return { pending: 0, failed: 0, synced: 0 }
  const { invoke } = await import('@tauri-apps/api/core')
  return invoke<OutboxStats>('outbox_stats')
}

export async function syncOutbox(): Promise<OutboxSyncResult> {
  if (!isDesktopApp()) return { synced: 0, failed: 0, pending: 0, errors: [] }
  const { invoke } = await import('@tauri-apps/api/core')
  return invoke<OutboxSyncResult>('outbox_sync')
}

export type LocalCollection = {
  id: string
  status: string
  createdAt: number
  hotelId: string
  hotelName: string
  checkIn: string
  checkOut: string
  roomCount: number
  minPrice: number | null
}

export type LocalCollectionDetail = {
  id: string
  status: string
  createdAt: number
  rooms: Array<{ roomType: string; area: string; bedType: string; minPrice: number | null; rateCount: number }>
  payload: any
}

export async function localCollections(): Promise<LocalCollection[]> {
  if (!isDesktopApp()) return []
  const { invoke } = await import('@tauri-apps/api/core')
  return invoke<LocalCollection[]>('local_collections_list', { limit: 100 })
}

export async function localCollectionDetail(id: string): Promise<LocalCollectionDetail> {
  const { invoke } = await import('@tauri-apps/api/core')
  return invoke<LocalCollectionDetail>('local_collections_get', { id })
}

export async function clearSyncedCollections(): Promise<number> {
  if (!isDesktopApp()) return 0
  const { invoke } = await import('@tauri-apps/api/core')
  return invoke<number>('outbox_clear_synced')
}

export async function retryFailedCollections(): Promise<number> {
  if (!isDesktopApp()) return 0
  const { invoke } = await import('@tauri-apps/api/core')
  return invoke<number>('outbox_retry_failed')
}
