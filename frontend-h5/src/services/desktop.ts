// 判定“是否运行在桌面客户端”。
// 主来源是构建期注入的 __HOTELRADAR_DESKTOP__，但为避免“构建时漏设 TAURI_ENV_PLATFORM 导致
// 桌面 App 静默退化成手机版（导航栏消失、出现底部 tabbar）”，这里加运行时兜底：
// Tauri 会在窗口注入 window.__TAURI_INTERNALS__，存在即表示运行在桌面壳内。
export const isDesktopApp = () =>
  __HOTELRADAR_DESKTOP__ || typeof window !== 'undefined' && !!(window as any).__TAURI_INTERNALS__
// 桌面客户端固定的云端 API 地址（构建期注入，见 vite.config.ts）
export const cloudApiBase = () => __HR_CLOUD_API__

export async function openCtripBrowser(): Promise<void> {
  if (!isDesktopApp()) return
  const { invoke } = await import('@tauri-apps/api/core')
  await invoke('open_ctrip_browser')
}

export type CtripTaskMode = 'bind' | 'add_own' | 'add_competitor' | 'collect'
export type CtripTask = {
  mode: CtripTaskMode
  mainHotelId?: string
  mainHotelName?: string
  returnRoute?: string
}

export async function openCtripTask(task: CtripTask): Promise<void> {
  if (!isDesktopApp()) return
  const { invoke } = await import('@tauri-apps/api/core')
  await invoke('open_ctrip_browser', { task })
}

// 打开/复用携程窗口并导航到指定酒店详情页
export async function openCtripDetail(url: string): Promise<void> {
  if (!isDesktopApp()) return
  const { invoke } = await import('@tauri-apps/api/core')
  await invoke('open_ctrip_detail', { url })
}

export async function openCtripDetailTask(url: string, task: CtripTask): Promise<void> {
  if (!isDesktopApp()) return
  const { invoke } = await import('@tauri-apps/api/core')
  await invoke('open_ctrip_detail', { url, task })
}

export type CtripLoginStatus = {
  userId: string
  status: 'unbound' | 'bound_unverified' | 'active' | 'expired'
  state: { loggedIn?: boolean; status?: string; checkedAt?: number; source?: string } | null
  cookie: { hasCticket?: boolean; hasLoginUid?: boolean; cticketExpiresAt?: number; reason?: string }
}

export async function ctripLoginStatus(): Promise<CtripLoginStatus> {
  if (!isDesktopApp()) return { userId: '', status: 'unbound', state: null, cookie: {} }
  const { invoke } = await import('@tauri-apps/api/core')
  return invoke<CtripLoginStatus>('ctrip_login_status')
}

export async function saveUploadSettings(apiBase: string, token: string, userId = ''): Promise<void> {
  if (!isDesktopApp()) return
  const { invoke } = await import('@tauri-apps/api/core')
  await invoke('save_upload_settings', { settings: { apiBase, token, userId: userId || null } })
}

export async function clearUploadSettingsToken(): Promise<void> {
  if (!isDesktopApp()) return
  const { invoke } = await import('@tauri-apps/api/core')
  await invoke('clear_upload_settings_token')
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
  return invoke<LocalCollection[]>('local_collections_list', { limit: 500 })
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
