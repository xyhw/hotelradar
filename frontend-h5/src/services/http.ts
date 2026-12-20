import axios from 'axios'
import { buildLoginRedirectPath } from '../../../shared/loginRedirect.mjs'
import { clearAuthToken, getStoredAuthToken } from '../../../shared/authToken.mjs'

// 与 desktop.ts 一致的桌面判定（含运行时兜底），确保手工/异常构建下桌面 App 仍走桌面通道与固定云端地址。
const DESKTOP = __HOTELRADAR_DESKTOP__ || (typeof window !== 'undefined' && !!(window as any).__TAURI_INTERNALS__)

const http = axios.create({
  baseURL: DESKTOP
    // 桌面客户端固定指向云端 API（构建期注入），不再从 localStorage/127.0.0.1 回退，
    // 避免“用户改了地址却仍同步到旧地址”的坑。
    ? __HR_CLOUD_API__
    : (import.meta.env.VITE_API_BASE || '/'),
  timeout: 10000
})

// 仅缓存"核心只读数据"，鉴权/后台等敏感或不适合离线的接口不缓存
const CACHE_PREFIXES = ['/api/hotels', '/api/monitor', '/api/alerts', '/api/reports', '/api/ai-advice', '/api/credits', '/api/ui', '/api/aibot']

function cacheKeyFor(config: any): string | null {
  const path = String(config?.url || '')
  if (!CACHE_PREFIXES.some((prefix) => path.startsWith(prefix))) return null
  let params = ''
  try { params = config?.params ? JSON.stringify(config.params) : '' } catch { params = '' }
  return `${path}?${params}`
}

function buildQuery(params: any): string {
  if (!params) return ''
  try {
    const usp = new URLSearchParams()
    Object.entries(params).forEach(([key, value]) => { if (value !== undefined && value !== null) usp.append(key, String(value)) })
    return usp.toString()
  } catch { return '' }
}

function bridgeError(raw: any): Error {
  let text = (raw && raw.message) ? raw.message : String(raw || '本地桥接调用失败')
  let status = 0
  const match = /^HTTPSTATUS:(\d+):([\s\S]*)$/.exec(text)
  if (match) { status = Number(match[1]); text = match[2] }
  const error = new Error(`请求失败：${text}`) as any
  error.status = status
  error.response = { status, data: { error: text } }
  error.payload = { error: text }
  return error
}

if (DESKTOP) {
  http.defaults.adapter = async (config: any) => {
    const { invoke } = await import('@tauri-apps/api/core')
    const base = String(config.baseURL || '').replace(/\/$/, '')
    const path = String(config.url || '').replace(/^\//, '')
    const method = String(config.method || 'get').toUpperCase()
    const query = buildQuery(config.params)
    const fullUrl = query ? `${base}/${path}${path.includes('?') ? '&' : '?'}${query}` : `${base}/${path}`
    const key = cacheKeyFor(config)
    let body: any = null
    try { body = config.data ? (typeof config.data === 'string' ? JSON.parse(config.data) : config.data) : null } catch { body = config.data ?? null }
    try {
      const data = await invoke('desktop_api_request', {
        url: fullUrl,
        method,
        token: getStoredAuthToken() || '',
        body,
      })
      if (key && method === 'GET') { try { await invoke('local_store_set', { key, body: data }) } catch {} }
      return { data, status: 200, statusText: 'OK', headers: {}, config }
    } catch (raw) {
      // 网络失败时回退到本地缓存（离线可用）
      if (key && method === 'GET') {
        try {
          const cached = await invoke('local_store_get', { key })
          if (cached !== null && cached !== undefined) {
            return { data: cached, status: 200, statusText: 'OK (offline cache)', headers: { 'x-hr-cache': '1' }, config }
          }
        } catch {}
      }
      throw bridgeError(raw)
    }
  }
}

http.interceptors.request.use((config) => {
  const token = getStoredAuthToken()
  if (token) config.headers.Authorization = `Bearer ${token}`
  return config
})

http.interceptors.response.use(
  (res) => res,
  (err) => {
    const status = Number(err?.response?.status || 0)
    const msg = err?.response?.data?.error || err?.message || '请求失败'
    if (status === 401) {
      clearAuthToken()
      if (typeof window !== 'undefined') {
        const path = window.location.pathname || '/'
        const currentPath = `${path}${window.location.search || ''}${window.location.hash || ''}`
        const isAuthPage = path === '/login' || path === '/reset-password' || path === '/verify-email'
        if (!isAuthPage) {
          window.location.replace(buildLoginRedirectPath(currentPath))
        }
      }
    }
    const normalized = new Error(msg)
    ;(normalized as any).status = status
    ;(normalized as any).payload = err?.response?.data || null
    return Promise.reject(normalized)
  }
)

export default http
