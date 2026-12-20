import http from './http'
import { getStoredAuthToken, saveAuthToken, clearAuthToken, saveUserId } from '../../../shared/authToken.mjs'
import { isDesktopApp, cloudApiBase, saveUploadSettings, clearUploadSettingsToken, openCtripBrowser } from './desktop'

export type LoginPayload = {
  username: string
  password: string
}

export type RegisterPayload = {
  username: string
  password: string
  nickname?: string
  email?: string
  phone?: string
}

function saveToken(token?: string) {
  if (token) saveAuthToken(token)
}

function saveUser(user?: { _id?: string; id?: string }) {
  const id = user?._id || user?.id
  if (id) saveUserId(id)
}

// 桌面客户端：登录成功后把“固定云端地址 + token + userId”写入 Tauri 侧（upload-settings.json），
// 供后台 outbox 同步与本地调度器使用。避免“登录了但后台仍用旧配置”。
async function syncDesktopAuth(user?: { _id?: string; id?: string }) {
  if (!isDesktopApp()) return
  const token = getStoredAuthToken()
  const userId = user?._id || user?.id || ''
  if (!token) return
  try {
    await saveUploadSettings(cloudApiBase(), token, String(userId))
    // 登录后自动打开携程浏览器首页（新用户可立即扫码登录携程；已登录则无副作用）
    try { await openCtripBrowser() } catch {}
  } catch (e) {
    // 写 Rust 失败不阻断登录；页面会提示用户到“本地携程采集”页重新保存
    console.warn('[desktop] 写入云端连接配置失败:', (e as any)?.message || e)
  }
}

export function logout() {
  clearAuthToken()
  // 桌面端：清空 Rust 侧 token，避免后台仍用旧 token 同步
  if (isDesktopApp()) clearUploadSettingsToken().catch(() => {})
}

export async function login(payload: LoginPayload) {
  const res = await http.post('/api/auth/login', payload)
  const { token, user } = res.data || {}
  saveToken(token)
  saveUser(user)
  await syncDesktopAuth(user)
  return user
}

export async function exchangeMagicLogin(token: string) {
  const res = await http.post('/api/auth/magic-login', { token })
  return res.data as { token: string }
}

export async function register(payload: RegisterPayload) {
  const res = await http.post('/api/auth/register', payload)
  const { token, user } = res.data || {}
  saveToken(token)
  saveUser(user)
  await syncDesktopAuth(user)
  return user
}

export async function forgotPassword(email: string) {
  const res = await http.post('/api/auth/forgot-password', { email })
  return res.data
}

export async function resetPassword(token: string, newPassword: string) {
  const res = await http.post('/api/auth/reset-password', { token, newPassword })
  return res.data
}

export async function getMe() {
  const res = await http.get('/api/auth/me')
  return res.data
}

export async function ensureAuth() {
  const token = getStoredAuthToken()
  if (!token) throw new Error('未登录，请先登录')
  return getMe()
}

export async function ensureAdmin() {
  const user = await ensureAuth()
  if (user?.role !== 'admin' && user?.role !== 'super_admin') {
    throw new Error('当前账号没有后台访问权限')
  }
  return user
}
