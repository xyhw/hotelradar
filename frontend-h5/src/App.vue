<template>
  <div class="app-layout" :class="{ 'is-desktop': desktop }">
    <nav v-if="desktop" class="desktop-nav" aria-label="桌面主导航">
      <div class="desktop-brand"><div class="brand-symbol">HR</div><div><strong>HotelRadar</strong><span>酒店价格工作台</span></div></div>
      <router-link v-for="item in navigation" :key="item.path" :to="item.path" class="nav-link">
        <span class="nav-symbol" aria-hidden="true">{{ item.symbol }}</span><span>{{ item.label }}</span>
      </router-link>
      <router-link to="/ctrip-local" class="local-nav">
        <span class="local-dot" aria-hidden="true" /><strong>本地携程采集</strong><span>浏览携程 · 本机采集</span>
      </router-link>
      <div class="desktop-update" :class="{ 'has-update': updateState === 'available' || updateState === 'downloading' }">
        <div v-if="updateState !== 'available'" class="update-head">
          <strong v-if="updateState === 'downloading'">正在更新</strong>
          <button type="button" :disabled="updateState === 'checking' || updateState === 'downloading'" @click="checkForUpdate">
            {{ updateButtonLabel }}
          </button>
        </div>
        <span v-if="updateMessage" class="update-message" role="status">{{ updateMessage }}</span>
        <div v-if="updateState === 'available'" class="update-actions">
          <button type="button" class="update-install" @click="checkForUpdate">立即更新</button>
          <button type="button" class="update-later" @click="dismissUpdate">稍后</button>
        </div>
        <div v-if="updateState === 'downloading'" class="update-progress" role="progressbar" :aria-valuenow="update.progress?.percent || 0" aria-valuemin="0" aria-valuemax="100">
          <div class="update-progress-fill" :style="{ width: `${update.progress?.percent || 0}%` }" />
        </div>
      </div>
      <div class="desktop-version">Windows 本地工作台</div>
    </nav>
    <div class="app-shell">
    <div class="shell-ornament shell-ornament-a" aria-hidden="true" />
    <div class="shell-ornament shell-ornament-b" aria-hidden="true" />
    <div v-if="showPageNavigation" class="page-navigation" aria-label="页面导航">
      <button v-if="showBackButton" type="button" @click="goBack">‹ 返回</button>
      <router-link v-if="route.path !== '/'" to="/">首页</router-link>
      <router-link v-if="route.path !== '/profile'" to="/profile">我的</router-link>
    </div>
    <router-view />
    </div>
    <div v-if="desktopNotice" class="desktop-toast" role="status" aria-live="polite">
      <span>{{ desktopNotice }}</span>
      <button type="button" aria-label="关闭通知" @click="desktopNotice = ''">×</button>
    </div>
  </div>
  <van-tabbar v-if="showTabbar" v-model="active" route class="app-tabbar">
    <van-tabbar-item to="/">首页</van-tabbar-item>
    <van-tabbar-item to="/hotel">我的酒店</van-tabbar-item>
    <van-tabbar-item to="/circle">竞争圈</van-tabbar-item>
    <van-tabbar-item to="/decision">决策中心</van-tabbar-item>
    <van-tabbar-item to="/ctrip-local" class="local-tab">携程采集</van-tabbar-item>
    <van-tabbar-item to="/profile">我的</van-tabbar-item>
  </van-tabbar>
</template>

<script setup lang="ts">
import { computed, reactive, ref, onMounted, onUnmounted } from 'vue'
import { createPortableUpdater } from './services/portableUpdate.mjs'
import { useRoute, useRouter } from 'vue-router'
import { isDesktopApp } from './services/desktop'

const active = ref(0)
type UpdateState = 'idle' | 'checking' | 'available' | 'downloading' | 'current' | 'error'
const update = reactive<{ status: UpdateState; message: string; progress: null | { phase: string; received: number; total: number; percent: number; version?: string } }>({ status: 'idle', message: '', progress: null })
const updateState = computed(() => update.status)
const updateMessage = computed(() => update.message)
const desktopNotice = ref('')
let desktopNoticeTimer: ReturnType<typeof window.setTimeout> | null = null
function showDesktopNotice(message: string) {
  desktopNotice.value = message
  if (desktopNoticeTimer) window.clearTimeout(desktopNoticeTimer)
  desktopNoticeTimer = window.setTimeout(() => { desktopNotice.value = '' }, 5000)
}
const runUpdateAction = createPortableUpdater(
  update,
  async (command: string) => {
    const { invoke } = await import('@tauri-apps/api/core')
    return invoke(command)
  },
  async (handler) => {
    const { listen } = await import('@tauri-apps/api/event')
    return listen('hotelradar-update-progress', handler)
  },
)
const updateButtonLabel = computed(() => ({
  idle: '检查更新',
  checking: '正在检查…',
  available: '立即更新',
  downloading: '正在下载…',
  current: '检查更新',
  error: '重试检查',
}[updateState.value]))
const route = useRoute()
const router = useRouter()
const desktop = isDesktopApp()
// Teleport 到 body 的所有弹层共用桌面内容边界，手机端不设置此类。
if (typeof document !== 'undefined') document.body.classList.toggle('hotelradar-desktop', desktop)
const showPageNavigation = computed(() => !['/login', '/reset-password', '/verify-email', '/auth/callback'].includes(route.path) && !route.path.startsWith('/admin'))
const showBackButton = computed(() => route.path.startsWith('/circle/') || route.path.startsWith('/decision/') || ['/search', '/orders', '/settings', '/notify-settings', '/robot-notice', '/ctrip-binding', '/ctrip-local'].includes(route.path))
function goBack() {
  const fallback = route.path.startsWith('/circle/') ? '/circle' : route.path.startsWith('/decision/') ? '/decision' : route.path === '/ctrip-local' || route.path === '/ctrip-binding' ? '/profile' : route.path === '/search' ? '/' : '/profile'
  if (router.options.history.state.back) router.back()
  else router.push(fallback)
}
let unlistenCollected: any = null
let unlistenLoginExpired: any = null
let updateCheckTimer: ReturnType<typeof window.setTimeout> | null = null

onMounted(async () => {
  if (!desktop) return
  updateCheckTimer = window.setTimeout(() => { void checkForUpdate().catch(() => {}) }, 1200)
  try {
    const { listen } = await import('@tauri-apps/api/event')
    unlistenCollected = await listen('hotelradar-collected', (event: any) => {
      const msg = event?.payload?.message || '采集成功，已同步至 HotelRadar'
      showDesktopNotice(msg)
      if (router.currentRoute.value.path !== '/ctrip-local') {
        try {
          sessionStorage.removeItem('hr-ctrip-login-expired')
          sessionStorage.setItem('hr-collect-notice', msg)
        } catch {}
        router.replace('/ctrip-local')
      } else {
        window.dispatchEvent(new CustomEvent('hr-collect-notice', { detail: msg }))
      }
    })
    unlistenLoginExpired = await listen('hotelradar-ctrip-login-expired', (event: any) => {
      const msg = event?.payload?.message || '携程提示价格需登录，请登录后再采集'
      if (router.currentRoute.value.path !== '/ctrip-local') {
        try {
          sessionStorage.removeItem('hr-collect-notice')
          sessionStorage.setItem('hr-ctrip-login-expired', msg)
        } catch {}
        router.replace('/ctrip-local')
      } else {
        window.dispatchEvent(new CustomEvent('hr-ctrip-login-expired', { detail: msg }))
      }
    })
  } catch {}
})
async function checkForUpdate() {
  if (desktop) await runUpdateAction()
}
function dismissUpdate() {
  runUpdateAction.dismiss?.()
}

onUnmounted(() => {
  if (updateCheckTimer) window.clearTimeout(updateCheckTimer)
  if (desktopNoticeTimer) window.clearTimeout(desktopNoticeTimer)
  if (unlistenCollected) unlistenCollected()
  if (unlistenLoginExpired) unlistenLoginExpired()
})
const navigation = [
  { path: '/', label: '首页', symbol: '⌂' },
  { path: '/hotel', label: '我的酒店', symbol: '▦' },
  { path: '/circle', label: '竞争圈', symbol: '◎' },
  { path: '/decision', label: '决策中心', symbol: '↗' },
  { path: '/profile', label: '我的', symbol: '●' },
]
const showTabbar = computed(() => {
  if (desktop) return false
  if (route.path === '/login' || route.path === '/reset-password' || route.path === '/verify-email') return false
  return !route.path.startsWith('/admin')
})
</script>

<style>
.app-shell {
  min-height: 100vh;
  position: relative;
}

.page-navigation { display: flex; gap: 16px; align-items: center; padding: 12px 16px 0; position: relative; z-index: 1; }
.page-navigation button, .page-navigation a { border: 0; background: transparent; padding: 6px 0; color: var(--accent-primary); font: inherit; font-size: 14px; text-decoration: none; cursor: pointer; }
/* body 上的弹层包含 Teleport 和非 Teleport 两类；统一约束底部面板及遮罩，保留桌面导航可操作。 */
body.hotelradar-desktop .van-popup--bottom,
body.hotelradar-desktop .van-overlay { left: 236px !important; right: 0; width: calc(100% - 236px) !important; box-sizing: border-box; }
body.hotelradar-desktop .van-dialog { left: calc(50% + 118px); max-width: calc(100% - 260px); }
body.hotelradar-desktop .detail-mask { left: 236px; }
@media (max-width: 620px) { .desktop-toast { right: 12px; bottom: 12px; max-width: calc(100vw - 24px); } }
.app-layout.is-desktop { min-height: 100vh; padding-left: 236px; }
.desktop-nav { position: fixed; z-index: 30; inset: 0 auto 0 0; width: 236px; display: flex; flex-direction: column; gap: 8px; padding: 28px 16px 20px; color: #1e293b; background: #fff; border-right: 1px solid #e5e7eb; box-shadow: 4px 0 24px rgba(15, 23, 42, .06); }
.desktop-brand { display: flex; gap: 10px; align-items: center; padding: 0 8px 28px; }
.desktop-brand strong { display: block; font-size: 20px; }
.desktop-brand span { display: block; margin-top: 4px; color: #64748b; font-size: 12px; }
.brand-symbol { display: grid; place-items: center; width: 38px; height: 38px; border-radius: 12px; color: #fff; background: #0f5ead; font-size: 13px; font-weight: 800; }
.nav-link { display: flex; gap: 12px; align-items: center; padding: 13px 14px; border-radius: 10px; color: #475569; font-size: 15px; text-decoration: none; }
.nav-link:hover { background: #f1f5f9; }
.nav-link.router-link-active { color: #0f5ead; background: #e8f3ff; font-weight: 700; }
.nav-symbol { width: 20px; text-align: center; font-size: 20px; }
.local-nav { display: flex; flex-direction: column; gap: 8px; margin: 18px 0 8px; padding: 18px 16px; color: #fff; background: linear-gradient(135deg, #0f5ead, #1989fa); border-radius: 14px; box-shadow: 0 8px 20px rgba(15, 94, 173, .25); text-decoration: none; }
.local-nav strong { font-size: 17px; }
.local-nav span:last-child { color: #dbeafe; font-size: 12px; }
.local-nav.router-link-active { outline: 3px solid #bfdbfe; outline-offset: 3px; }
.local-dot { width: 10px; height: 10px; border-radius: 50%; background: #86efac; box-shadow: 0 0 0 5px rgba(134, 239, 172, .18); }
.desktop-update { display: flex; flex-direction: column; gap: 8px; margin: auto 0 4px; padding: 12px; border: 1px solid #e2e8f0; border-radius: 12px; background: #f8fafc; }
.desktop-update.has-update { border-color: #bfdbfe; background: #f0f7ff; }
.desktop-update .update-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
.desktop-update strong { color: #1e293b; font-size: 13px; }
.desktop-update button { align-self: flex-start; padding: 0; border: 0; color: #0f5ead; background: transparent; font: inherit; font-size: 13px; font-weight: 700; cursor: pointer; }
.desktop-update .update-message { color: #64748b; font-size: 11px; line-height: 1.45; overflow-wrap: anywhere; }
.desktop-update .update-actions { display: flex; gap: 8px; align-items: center; }
.desktop-update .update-actions .update-install { padding: 6px 10px; border-radius: 7px; color: #fff; background: #0f5ead; }
.desktop-update .update-actions .update-later { padding: 6px 8px; color: #64748b; font-size: 12px; }
.desktop-update button:disabled { opacity: .55; cursor: wait; }
.desktop-update .update-progress { height: 6px; overflow: hidden; border-radius: 999px; background: #dbeafe; }
.desktop-update .update-progress-fill { height: 100%; border-radius: inherit; background: linear-gradient(90deg, #0f5ead, #38bdf8); transition: width .18s ease; }
.desktop-version { color: #94a3b8; font-size: 12px; text-align: center; }
.desktop-toast { position: fixed; z-index: 90; right: 24px; bottom: 24px; display: flex; align-items: flex-start; gap: 14px; max-width: min(420px, calc(100vw - 280px)); padding: 14px 16px; border: 1px solid #bfdbfe; border-radius: 12px; color: #0f3b68; background: #eff6ff; box-shadow: 0 12px 35px rgba(15, 23, 42, .18); font-size: 14px; line-height: 1.5; }
.desktop-toast button { flex: 0 0 auto; padding: 0; border: 0; color: #64748b; background: transparent; font-size: 18px; cursor: pointer; }
.app-tabbar .local-tab .van-tabbar-item__text { color: #0f5ead; font-weight: 700; }

.shell-ornament {
  position: fixed;
  pointer-events: none;
  z-index: 0;
  opacity: 0;
  transition: opacity 220ms ease;
}

:root[data-ui-theme='editorial'] .shell-ornament {
  opacity: 1;
}

.shell-ornament-a {
  top: 96px;
  left: 18px;
  width: 88px;
  height: 88px;
  border: 1px solid rgba(140, 79, 34, 0.18);
  border-radius: 24px;
  transform: rotate(12deg);
}

.shell-ornament-b {
  right: 18px;
  bottom: 120px;
  width: 116px;
  height: 116px;
  border-radius: 50%;
  background: radial-gradient(circle, rgba(208, 154, 61, 0.15) 0%, rgba(208, 154, 61, 0) 72%);
}

.app-tabbar {
  backdrop-filter: blur(18px);
  border-top: 1px solid var(--tabbar-border);
  background: var(--tabbar-bg);
}

.app-tabbar .van-tabbar-item__text {
  font-size: 11px;
  letter-spacing: 0.02em;
}
</style>
