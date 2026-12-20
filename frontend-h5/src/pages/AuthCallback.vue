<template>
  <div class="page auth-page">
    <div v-if="blockedNotice" class="card" style="margin-bottom:12px; border: 1px solid #ffccc7; background: #fff2f0;">
      <div class="title" style="color: #cf1322;">⚠️ 访问受限</div>
      <div class="sub-text" style="color: #434343; margin-top: 8px;">{{ blockedNotice }}</div>
    </div>
    <div v-else class="card" style="margin-bottom:12px;">
      <div class="title">正在验证飞书免密凭证…</div>
      <div class="sub-text">请稍候，系统正在为您自动进入…</div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { ref } from 'vue'
import { useRouter, useRoute } from 'vue-router'
import { showToast } from 'vant'
import { saveAuthToken, getStoredAuthToken, saveUserId } from '../../../shared/authToken.mjs'
import { exchangeMagicLogin } from '../services/auth'
import http from '../services/http'

const router = useRouter()
const route = useRoute()
const blockedNotice = ref('')

function isFeishuEnv() {
  if (typeof navigator === 'undefined') return true
  const ua = navigator.userAgent || ''
  return /Feishu|Lark/i.test(ua)
}

// 站内相对路径白名单（防 open redirect）：
// 免密链接的 redirect 参数是我们自己生成的业务路径（如 /decision/ai/xxx），
// 但参数可被篡改——只放行以单个 / 开头的站内路径，其余一律回首页。
function safeRedirect(raw: unknown): string {
  const v = String(raw || '').trim()
  if (!v) return '/'
  if (!v.startsWith('/')) return '/'
  if (v.startsWith('//')) return '/'
  if (v.startsWith('/\\')) return '/'
  return v
}

// 飞书专属免密登录 / 回调处理
async function init() {
  const token = route.query.token as string
  const error = route.query.error as string
  const redirect = safeRedirect(route.query.redirect)

  if (error) {
    showToast((route.query.message as string) || '授权失败')
    return
  }

  // 第一道防线：前端环境校验（阻断非飞书客户端打开）
  if (!isFeishuEnv()) {
    blockedNotice.value = '安全提醒：该专属免密链接仅限在飞书客户端内打开，禁止外部浏览器访问。'
    return
  }

  // 若当前本地已经持有有效登录凭证（如用户刷新页面）：直接落地
  const currentToken = getStoredAuthToken()
  if (currentToken && !token) {
    router.replace(redirect)
    return
  }

  if (token) {
    try {
      // 换取 JWT 并直接进入
      const res = await exchangeMagicLogin(token)
      saveAuthToken(res.token)
      // 免密登录只返回 token，补取一次用户信息，供携程登录态按用户隔离使用
      try {
        const me = await http.get('/api/auth/me')
        saveUserId(me.data?._id || me.data?.id || '')
      } catch {}
      // 桌面端：把“固定云端地址 + token + userId”写入 Tauri 侧，供后台同步/调度使用
      if (__HOTELRADAR_DESKTOP__ || (window as any).__TAURI_INTERNALS__) {
        try {
          const { cloudApiBase, saveUploadSettings } = await import('../services/desktop')
          const { getStoredAuthToken, getStoredUserId } = await import('../../../shared/authToken.mjs')
          await saveUploadSettings(cloudApiBase(), getStoredAuthToken(), getStoredUserId())
        } catch {}
      }
      showToast('登录成功')
      // 抹去浏览器地址栏的 token 参数
      if (typeof window !== 'undefined' && window.history?.replaceState) {
        window.history.replaceState(null, '', redirect)
      }
      router.replace(redirect)
    } catch (e: any) {
      if (currentToken) {
        router.replace(redirect)
        return
      }
      const errText = e?.response?.data?.error || e?.message || '凭证已失效'
      if (errText.includes('飞书客户端')) {
        blockedNotice.value = errText
      } else {
        showToast(errText)
        router.replace('/login')
      }
    }
  }
}

init()
</script>

<style scoped>
.auth-page {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  min-height: 60vh;
}
.sub-text {
  margin-top: 8px;
  color: #666;
  font-size: 14px;
}
</style>
