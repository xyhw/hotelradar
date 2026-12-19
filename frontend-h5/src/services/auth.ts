import http from './http'
import { getStoredAuthToken, saveAuthToken, clearAuthToken, saveUserId } from '../../../shared/authToken.mjs'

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

export function logout() {
  clearAuthToken()
}

export async function login(payload: LoginPayload) {
  const res = await http.post('/api/auth/login', payload)
  const { token, user } = res.data || {}
  saveToken(token)
  saveUser(user)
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
