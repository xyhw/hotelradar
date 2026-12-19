export const AUTH_TOKEN_KEY = 'token'
export const LEGACY_ADMIN_TOKEN_KEY = 'admin_token'
export const AUTH_USER_ID_KEY = 'authUserId'

function canUseStorage(storage) {
  return storage && typeof storage.getItem === 'function'
}

export function getStoredAuthToken(storage = globalThis?.localStorage) {
  if (!canUseStorage(storage)) return ''
  return String(
    storage.getItem(AUTH_TOKEN_KEY)
    || storage.getItem(LEGACY_ADMIN_TOKEN_KEY)
    || ''
  )
}

export function saveAuthToken(token, storage = globalThis?.localStorage) {
  if (!canUseStorage(storage) || !token) return
  storage.setItem(AUTH_TOKEN_KEY, token)
  storage.removeItem(LEGACY_ADMIN_TOKEN_KEY)
}

export function clearAuthToken(storage = globalThis?.localStorage) {
  if (!canUseStorage(storage)) return
  storage.removeItem(AUTH_TOKEN_KEY)
  storage.removeItem(LEGACY_ADMIN_TOKEN_KEY)
  // 注意：不清 authUserId。用户退出登录后重新登录时，
  // 需要靠它找到自己的携程登录态目录，清掉就会要求重新登录携程。
}

export function getStoredUserId(storage = globalThis?.localStorage) {
  if (!canUseStorage(storage)) return ''
  return String(storage.getItem(AUTH_USER_ID_KEY) || '')
}

export function saveUserId(userId, storage = globalThis?.localStorage) {
  if (!canUseStorage(storage) || !userId) return
  storage.setItem(AUTH_USER_ID_KEY, String(userId))
}
