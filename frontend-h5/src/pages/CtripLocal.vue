<template>
  <div class="page local-page">
    <div v-if="loginExpired" class="login-expired-card">
      <div class="expired-body">
        <strong>携程提示价格需登录</strong>
        <span>请在携程浏览器里确认登录状态，登录后回到酒店详情页点击「采集当前酒店」。</span>
      </div>
      <button class="expired-btn" type="button" :disabled="opening" @click="reloginCtrip">{{ opening ? '正在打开…' : '打开携程浏览器' }}</button>
      <button class="expired-close" type="button" @click="dismissLoginExpired">×</button>
    </div>
    <div v-if="notice" class="collect-notice">
      <span class="notice-icon">✓</span>
      <div class="notice-body"><span>{{ notice }}</span></div>
      <button class="notice-close" type="button" @click="notice = ''">×</button>
    </div>
    <section class="local-hero">
      <div class="eyebrow">本地采集中心</div>
      <h1>本地携程采集</h1>
      <div v-if="desktop" class="ctrip-account-card" :class="'is-' + ctripSession.tone">
        <div class="account-copy">
          <span class="dot"></span>
          <div><strong>{{ ctripSession.title }}</strong><small>{{ ctripSession.text }}</small></div>
        </div>
        <button v-if="ctripSession.status !== 'active'" type="button" :disabled="opening" @click="openBrowser">
          {{ ctripSession.status === 'expired' ? '重新登录' : '登录携程' }}
        </button>
      </div>
      <p>登录和酒店操作共用一个携程浏览器窗口。先登录携程账号，再按需要采集价格或添加酒店。</p>
      <ol class="hero-steps">
        <li><span>1</span>打开携程浏览器并登录携程账号（绑定登录态）</li>
        <li><span>2</span>在携程窗口搜索并打开目标酒店详情页</li>
        <li><span>3</span>回到本店页点「采集当前酒店」（需先在「我的酒店」添加本店）</li>
      </ol>
      <button v-if="desktop" class="browser-button" type="button" :disabled="opening" @click="openBrowser">
        <span class="browser-icon" aria-hidden="true">↗</span>
        <span><strong>{{ opening ? '正在打开…' : (ctripSession.status === 'active' ? '打开携程浏览器采集价格' : '打开携程浏览器登录携程') }}</strong><small>{{ ctripSession.status === 'active' ? '登录状态有效，可打开已添加酒店采集价格' : '登录后即可添加酒店和采集价格' }}</small></span>
      </button>
      <button v-if="desktop" class="browser-button" type="button" :disabled="opening" @click="openOwnHotelSearch">
        <span class="browser-icon" aria-hidden="true">＋</span>
        <span><strong>搜索并添加酒店到「我的酒店」</strong><small>打开酒店详情页后点右下角「加入我的酒店」</small></span>
      </button>
      <form v-if="desktop" class="settings-form" @submit.prevent="addCtripHotel">
        <label>添加携程酒店到「我的酒店」（支持详情页链接或酒店 ID）<input v-model.trim="ctripLink" placeholder="粘贴携程酒店详情页链接，或输入酒店 ID" /></label>
        <button type="submit" :disabled="addingCtrip">{{ addingCtrip ? '添加中…' : '添加并打开' }}</button>
      </form>
      <div v-else class="mobile-notice">请使用 Windows 桌面软件执行携程本地采集；你仍可在手机端查看已同步的酒店数据。</div>
    </section>

    <section v-if="desktop" class="sync-card">
      <div class="sync-head">
        <strong>本地数据同步</strong>
        <span class="sync-time">{{ stats.lastSyncText }}</span>
      </div>
      <div class="sync-stats">
        <span class="chip chip-ok">已同步 {{ stats.synced }}</span>
        <span class="chip chip-pending">待同步 {{ stats.pending }}</span>
        <span class="chip chip-fail">失败 {{ stats.failed }}</span>
      </div>
      <p class="sync-tip">采集会先保存到本地，再自动上传云端；断网或失败会自动重试，不丢数据。每 60 秒自动同步一次，也可手动立即同步。</p>
      <button class="sync-btn" type="button" :disabled="syncing" @click="doSync">{{ syncing ? '同步中…' : '立即同步' }}</button>
      <p v-if="syncMsg" class="sync-msg">{{ syncMsg }}</p>
    </section>

    <section class="steps">
      <div class="step"><span>1</span><strong>打开携程</strong><p>在独立浏览器窗口登录并浏览目标酒店。</p></div>
      <div class="step"><span>2</span><strong>采集当前酒店</strong><p>酒店详情页右下角点击“采集当前酒店”，读取价格与库存。</p></div>
      <div class="step"><span>3</span><strong>同步业务数据</strong><p>数据存本地后自动同步云端，沿用现有数据加工与机器人通知。</p></div>
    </section>

    <section v-if="desktop" class="records-card">
      <div class="records-head">
        <strong>本地采集记录</strong>
        <div class="records-actions">
          <button class="records-refresh" type="button" @click="loadCollections">刷新</button>
          <button class="records-refresh" type="button" @click="retryFailed">重试失败</button>
          <button class="records-refresh" type="button" @click="clearSynced">清理已同步</button>
        </div>
      </div>
      <p class="records-tip">记录每次采集都存在本地 SQLite，云端同步状态见上；默认显示最近 7 天，可按日期切换。</p>
      <div v-if="visibleDateGroups.length > 1" class="records-days">
        <button
          v-for="g in visibleDateGroups"
          :key="g.key"
          type="button"
          class="records-day"
          :class="{ active: g.key === activeDate }"
          @click="activeDate = g.key"
        >{{ g.label }} <span>{{ g.items.length }}</span></button>
      </div>
      <button v-if="hasOlderDays" type="button" class="records-more" @click="showAllDays = true">查看更早记录（{{ olderCount }} 天）</button>
      <button v-else-if="showAllDays" type="button" class="records-more" @click="showAllDays = false">收起较早记录</button>
      <div v-if="!records.length" class="records-empty">暂无本地采集记录，去携程浏览器采集一次吧。</div>
      <ul v-else class="records-list">
        <li v-for="item in pagedRecords" :key="item.id" @click="showDetail(item.id)">
          <div class="rec-main">
            <span class="rec-name">{{ item.hotelName || ('酒店 ' + item.hotelId) }}</span>
            <span class="rec-meta">{{ item.checkIn }} → {{ item.checkOut }} · {{ item.roomCount }} 房型</span>
          </div>
          <div class="rec-side">
            <span class="rec-price">{{ item.minPrice != null ? ('¥' + item.minPrice + ' 起') : '—' }}</span>
            <span class="rec-status" :class="'rec-' + item.status">{{ statusText(item.status) }}</span>
            <span class="rec-time">{{ formatTime(item.createdAt) }}</span>
          </div>
        </li>
      </ul>
    </section>
    <p v-if="error" class="error-text">{{ error }}</p>

    <div v-if="detailVisible" class="detail-mask" @click.self="closeDetail">
      <div class="detail-panel">
        <div class="detail-head">
          <strong>{{ detail?.hotelName || '采集详情' }}</strong>
          <button class="detail-close" type="button" @click="closeDetail">×</button>
        </div>
        <p class="detail-meta">{{ detail?.checkIn }} → {{ detail?.checkOut }} · {{ formatTime(detail?.createdAt || 0) }}</p>
        <div v-if="!detailRooms.length" class="detail-empty">该记录没有可展示的房型数据</div>
        <table v-else class="detail-table">
          <thead><tr><th>房型</th><th>面积/床型</th><th>最低价</th><th>方案数</th></tr></thead>
          <tbody>
            <tr v-for="(room, i) in detailRooms" :key="i">
              <td>{{ room.roomType }}</td>
              <td class="dim">{{ [room.area, room.bedType].filter(Boolean).join(' / ') || '—' }}</td>
              <td class="price">{{ room.minPrice != null ? ('¥' + room.minPrice) : '—' }}</td>
              <td class="dim">{{ room.rateCount }}</td>
            </tr>
          </tbody>
        </table>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { reactive, ref, computed, onMounted, onUnmounted } from 'vue'
import { isDesktopApp, cloudApiBase, openCtripTask, openCtripDetailTask, ctripLoginStatus, saveUploadSettings, outboxStats, syncOutbox, localCollections, localCollectionDetail, clearSyncedCollections, retryFailedCollections, type LocalCollection, type LocalCollectionDetail } from '../services/desktop'
import { addMonitor } from '../services/hotels'
import { getStoredAuthToken, getStoredUserId, saveUserId } from '../../../shared/authToken.mjs'
import { extractCtripHotelId } from '../../../shared/ctripHotel.mjs'
import http from '../services/http'

const desktop = isDesktopApp()
const opening = ref(false)
const error = ref('')
const syncing = ref(false)
const syncMsg = ref('')
// 桌面客户端固定云端地址（构建期注入；用户不可改）
const apiBase = cloudApiBase()
const stats = reactive({ pending: 0, failed: 0, synced: 0, lastSyncText: '尚未同步' })
const records = ref<LocalCollection[]>([])
// 按日分页：把记录按采集日期（本地时区）分组，默认展示最新一天
const dateKeyFor = (ms: number) => {
  try { const d = new Date(ms); const p = (n: number) => String(n).padStart(2, '0'); return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}` } catch { return 'unknown' }
}
const dateLabelFor = (key: string) => {
  if (key === 'unknown') return '未知日期'
  try {
    const [y, m, d] = key.split('-').map(Number)
    const wd = ['日', '一', '二', '三', '四', '五', '六'][new Date(y, m - 1, d).getDay()]
    return `${m}月${d}日 周${wd}`
  } catch { return key }
}
const activeDate = ref<string>('')
// 默认只看最近 7 天；更早的需要点“查看更早记录”展开
const showAllDays = ref(false)
const dateGroups = computed(() => {
  const map = new Map<string, LocalCollection[]>()
  for (const item of records.value) {
    const k = dateKeyFor(item.createdAt)
    if (!map.has(k)) map.set(k, [])
    map.get(k)!.push(item)
  }
  return Array.from(map.entries())
    .sort((a, b) => (a[0] < b[0] ? 1 : -1))
    .map(([key, items]) => ({ key, label: dateLabelFor(key), items }))
})
const visibleDateGroups = computed(() => (showAllDays.value ? dateGroups.value : dateGroups.value.slice(0, 7)))
const hasOlderDays = computed(() => !showAllDays.value && dateGroups.value.length > 7)
const olderCount = computed(() => Math.max(0, dateGroups.value.length - 7))
const pagedRecords = computed(() => {
  const g = dateGroups.value.find((x) => x.key === activeDate.value)
  return g ? g.items : records.value
})
const detailVisible = ref(false)
const detail = ref<any>(null)
const detailRooms = ref<any[]>([])
const notice = ref('')
const loginExpired = ref(false)
const ctripSession = reactive({
  tone: 'unknown',
  status: 'unbound' as 'unbound' | 'bound_unverified' | 'active' | 'expired',
  title: '携程账号检测中',
  text: '正在读取本机携程登录态…',
})
const ctripLink = ref('')
const addingCtrip = ref(false)
let timer: any = null
let unlistenTask: any = null

function showNotice(msg: string) {
  notice.value = msg
  setTimeout(() => { if (notice.value === msg) notice.value = '' }, 8000)
}
function dismissLoginExpired() { loginExpired.value = false }
async function reloginCtrip() {
  loginExpired.value = false
  await openBrowser()
}
function onLoginExpired() {
  notice.value = ''
  loginExpired.value = true
}
function onCollectNotice(e: any) {
  loginExpired.value = false
  try { sessionStorage.removeItem('hr-ctrip-login-expired') } catch {}
  void loadCtripSession()
  showNotice((e && e.detail) || '采集成功，已同步至 HotelRadar')
}

async function loadCtripSession() {
  try {
    const status = await ctripLoginStatus()
    if (status.status === 'active') {
      ctripSession.tone = 'ok'
      ctripSession.status = 'active'
      ctripSession.title = '携程账号已登录'
      ctripSession.text = '最近一次采集已验证，登录态有效'
    } else if (status.status === 'expired') {
      ctripSession.tone = 'bad'
      ctripSession.status = 'expired'
      ctripSession.title = '携程登录需重新验证'
      ctripSession.text = '采集已暂停，请重新登录携程账号'
    } else if (status.status === 'bound_unverified') {
      ctripSession.tone = 'warn'
      ctripSession.status = 'bound_unverified'
      ctripSession.title = '携程账号待验证'
      ctripSession.text = '本机有登录凭据，完成一次采集后确认'
    } else {
      ctripSession.tone = 'bad'
      ctripSession.status = 'unbound'
      ctripSession.title = '携程账号未绑定'
      ctripSession.text = '打开携程浏览器登录后即可采集酒店价格'
    }
  } catch {
    ctripSession.tone = 'unknown'
    ctripSession.status = 'bound_unverified'
    ctripSession.title = '携程账号待验证'
    ctripSession.text = '暂时无法读取本机登录态'
  }
}

async function showDetail(id: string) {
  try {
    const d = await localCollectionDetail(id)
    detail.value = { ...d, ...(d.payload || {}) }
    detailRooms.value = (d.rooms || []).filter((r) => r.minPrice != null || r.roomType)
    detailVisible.value = true
  } catch {}
}
function closeDetail() { detailVisible.value = false }

async function retryFailed() {
  try { await retryFailedCollections(); await doSync(); await loadCollections() } catch {}
}
async function clearSynced() {
  try { await clearSyncedCollections(); await refreshStats(); await loadCollections() } catch {}
}

function statusText(status: string) {
  if (status === 'synced') return '已同步'
  if (status === 'failed') return '同步失败'
  return '待同步'
}

function formatTime(ms: number) {
  try { const d = new Date(ms); const p = (n: number) => String(n).padStart(2, '0'); return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}` } catch { return '' }
}

async function loadCollections() {
  if (!desktop) return
  try {
    records.value = await localCollections()
    // 默认选中最新一天；若当前选中的日期已不存在，也回落到最新一天
    if (!dateGroups.value.some((g) => g.key === activeDate.value)) {
      activeDate.value = dateGroups.value[0]?.key || ''
    }
  } catch {}
}

async function refreshStats() {
  if (!desktop) return
  try {
    const s = await outboxStats()
    stats.pending = s.pending
    stats.failed = s.failed
    stats.synced = s.synced
  } catch {}
}

async function doSync() {
  if (syncing.value) return
  syncing.value = true
  syncMsg.value = ''
  try {
    const r = await syncOutbox()
    stats.lastSyncText = `最近同步：刚刚（成功 ${r.synced}，失败 ${r.failed}，待同步 ${r.pending}）`
    syncMsg.value = r.failed > 0 ? `${r.failed} 条同步失败：${r.errors[0] || '请检查云端连接'}` : '同步完成'
    await refreshStats()
  } catch (cause) {
    syncMsg.value = cause instanceof Error ? cause.message : String(cause)
  } finally {
    syncing.value = false
  }
}

// 携程登录态按软件用户隔离，这里必须带上当前用户的 userId。
// 老版本登录过、本地还没存 userId 时，补取一次 /api/auth/me。
async function ensureUserId(): Promise<string> {
  const cached = getStoredUserId()
  if (cached) return cached
  const me = await http.get('/api/auth/me')
  const id = String(me.data?._id || me.data?.id || '')
  if (id) saveUserId(id)
  return id
}

async function openBrowser() {
  opening.value = true
  error.value = ''
  try {
    await saveUploadSettings(apiBase, getStoredAuthToken() || '', await ensureUserId())
    await openCtripTask({
      mode: ctripSession.status === 'active' ? 'collect' : 'bind',
      returnRoute: '/ctrip-local',
    })
    await loadCtripSession()
  } catch (cause) { error.value = cause instanceof Error ? cause.message : '打开失败，请检查 HotelRadar 登录状态' } finally { opening.value = false }
}

async function openOwnHotelSearch() {
  opening.value = true
  error.value = ''
  try {
    await saveUploadSettings(apiBase, getStoredAuthToken() || '', await ensureUserId())
    await openCtripTask({ mode: 'add_own', returnRoute: '/ctrip-local' })
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : '打开失败，请检查 HotelRadar 登录状态'
  } finally {
    opening.value = false
  }
}

// 添加携程酒店：解析 ID → 加入我的酒店 → 打开携程窗口并导航到该店详情页
async function addCtripHotel() {
  if (addingCtrip.value) return
  error.value = ''
  const hotelId = extractCtripHotelId(ctripLink.value)
  if (!hotelId) { error.value = '请输入携程酒店详情页链接或酒店 ID'; return }
  addingCtrip.value = true
  try {
    await saveUploadSettings(apiBase, getStoredAuthToken() || '', await ensureUserId())
    const res = await addMonitor({
      providerId: 'ctrip',
      providerHotelId: hotelId,
      name: `携程酒店 ${hotelId}`,
      detailUrl: `https://hotels.ctrip.com/hotels/${hotelId}.html`,
    })
    if (!res?.ok && !res?.item) throw new Error('添加失败')
    showNotice(`已添加携程酒店 ${hotelId}，正在打开携程…`)
    ctripLink.value = ''
    await openCtripDetailTask(`https://hotels.ctrip.com/hotels/${hotelId}.html`, {
      mode: 'add_own',
      returnRoute: '/ctrip-local',
    })
  } catch (cause) {
    const msg = cause instanceof Error ? cause.message : (cause as any)?.payload?.error || String(cause)
    error.value = msg
  } finally {
    addingCtrip.value = false
  }
}

onMounted(async () => {
  if (!desktop) return
  refreshStats()
  void loadCtripSession()
  loadCollections()
  try {
    const pendingNotice = sessionStorage.getItem('hr-collect-notice')
    if (pendingNotice) { showNotice(pendingNotice); sessionStorage.removeItem('hr-collect-notice') }
    const pendingExpired = sessionStorage.getItem('hr-ctrip-login-expired')
    if (pendingExpired) { onLoginExpired(); sessionStorage.removeItem('hr-ctrip-login-expired') }
  } catch {}
  window.addEventListener('hr-collect-notice', onCollectNotice as any)
  window.addEventListener('hr-ctrip-login-expired', onLoginExpired as any)
  try {
    const { listen } = await import('@tauri-apps/api/event')
    unlistenTask = await listen('hotelradar-ctrip-task-done', async (event: any) => {
      const payload = event?.payload || {}
      if (payload.mode === 'bind') {
        await loadCtripSession()
        showNotice(payload.message || '携程账号已登录')
        return
      }
      if (payload.mode !== 'add_own' && payload.mode !== 'collect') return
      loginExpired.value = false
      await loadCtripSession()
      await refreshStats()
      await loadCollections()
      showNotice(payload.message || '酒店任务已完成')
    })
  } catch {}
  timer = setInterval(() => { refreshStats(); loadCollections(); void loadCtripSession() }, 60000)
})
onUnmounted(() => { if (timer) clearInterval(timer); if (unlistenTask) unlistenTask(); window.removeEventListener('hr-collect-notice', onCollectNotice as any); window.removeEventListener('hr-ctrip-login-expired', onLoginExpired as any) })
</script>

<style scoped>
.local-page { padding-top: 24px; }
.ctrip-account-card { display: flex; align-items: center; justify-content: space-between; gap: 12px; margin: 10px 0 14px; padding: 12px 14px; border-radius: 12px; background: #f8fafc; border: 1px solid #e2e8f0; }
.ctrip-account-card .account-copy { display: flex; align-items: flex-start; gap: 9px; min-width: 0; }
.ctrip-account-card .account-copy div { display: flex; flex-direction: column; gap: 2px; }
.ctrip-account-card strong { font-size: 14px; color: #0f172a; }
.ctrip-account-card small { font-size: 12px; color: #64748b; }
.ctrip-account-card button { flex: 0 0 auto; border: 0; border-radius: 8px; padding: 8px 12px; background: #0f5ead; color: #fff; font-size: 13px; cursor: pointer; }
.ctrip-account-card .dot { width: 8px; height: 8px; margin-top: 5px; border-radius: 50%; background: #94a3b8; }
.ctrip-account-card.is-ok { background: #ecfdf5; border-color: #a7f3d0; }
.ctrip-account-card.is-ok .dot { background: #10b981; }
.ctrip-account-card.is-warn { background: #fffbeb; border-color: #fde68a; }
.ctrip-account-card.is-warn .dot { background: #f59e0b; }
.ctrip-account-card.is-bad { background: #fef2f2; border-color: #fecaca; }
.ctrip-account-card.is-bad .dot { background: #ef4444; }
.ctrip-session { display: inline-flex; align-items: center; gap: 7px; margin: 0 0 12px; padding: 6px 10px; border-radius: 999px; font-size: 13px; background: #f1f5f9; color: #475569; }
.ctrip-session .dot { width: 7px; height: 7px; border-radius: 50%; background: #94a3b8; }
.ctrip-session.is-ok { background: #ecfdf5; color: #047857; }
.ctrip-session.is-ok .dot { background: #10b981; }
.ctrip-session.is-warn { background: #fffbeb; color: #b45309; }
.ctrip-session.is-warn .dot { background: #f59e0b; }
.ctrip-session.is-bad { background: #fef2f2; color: #b91c1c; }
.ctrip-session.is-bad .dot { background: #ef4444; }
.login-expired-card { position: relative; display: flex; align-items: center; gap: 14px; margin-bottom: 16px; padding: 14px 18px; border-radius: 12px; background: #fff7ed; border: 1px solid #fdba74; }
.login-expired-card .expired-body { flex: 1; display: flex; flex-direction: column; gap: 3px; }
.login-expired-card .expired-body strong { color: #b45309; font-size: 15px; }
.login-expired-card .expired-body span { color: #92400e; font-size: 13px; line-height: 1.5; }
.expired-btn { flex: 0 0 auto; padding: 9px 16px; border: 0; border-radius: 9px; background: #ea580c; color: #fff; font-weight: 600; cursor: pointer; }
.expired-btn:disabled { opacity: .6; cursor: default; }
.expired-close { flex: 0 0 auto; border: 0; background: transparent; font-size: 20px; color: #b45309; cursor: pointer; line-height: 1; }
.collect-notice { display: flex; align-items: center; gap: 12px; margin-bottom: 16px; padding: 14px 18px; border-radius: 12px; background: #e7f8ee; border: 1px solid #a7f3c9; }
.notice-icon { display: grid; place-items: center; width: 30px; height: 30px; border-radius: 50%; background: #16a34a; color: #fff; font-weight: 700; flex-shrink: 0; }
.notice-body { flex: 1; display: flex; flex-direction: column; gap: 3px; }
.notice-body strong { color: #15803d; font-size: 15px; }
.notice-body span { color: #166534; font-size: 13px; }
.notice-close { border: 0; background: transparent; font-size: 20px; color: #15803d; cursor: pointer; line-height: 1; }
.local-hero { padding: 28px; border-radius: 18px; background: #fff; border: 1px solid #e2e8f0; }
.eyebrow { color: #0f5ead; font-size: 12px; font-weight: 700; letter-spacing: .12em; }
h1 { margin: 10px 0; color: #0f172a; font-size: 30px; }
p { color: #64748b; line-height: 1.7; }
.local-hero > p { max-width: 660px; font-size: 15px; }
.hero-steps { margin: 16px 0 4px; padding: 0; list-style: none; display: grid; gap: 8px; max-width: 660px; }
.hero-steps li { display: flex; align-items: center; gap: 10px; font-size: 14px; color: #334155; }
.hero-steps li span { flex: 0 0 auto; display: grid; place-items: center; width: 22px; height: 22px; border-radius: 50%; background: #e8f3ff; color: #0f5ead; font-weight: 700; font-size: 12px; }
.browser-button { display: flex; gap: 14px; align-items: center; margin-top: 24px; padding: 18px 24px; color: #fff; background: #0f5ead; border: 0; border-radius: 12px; cursor: pointer; box-shadow: 0 8px 18px rgba(15, 94, 173, .24); }
.browser-button:hover { background: #1989fa; }
.browser-button:disabled { opacity: .65; }
.browser-button strong, .browser-button small { display: block; text-align: left; }
.browser-button strong { font-size: 17px; }
.browser-button small { margin-top: 5px; color: #dbeafe; }
.browser-icon { font-size: 30px; }
.sync-card { margin-top: 18px; padding: 20px; border: 1px solid #e2e8f0; border-radius: 14px; background: #fff; }
.sync-head { display: flex; justify-content: space-between; align-items: baseline; }
.sync-head strong { color: #1e293b; font-size: 16px; }
.sync-time { color: #94a3b8; font-size: 12px; }
.sync-stats { display: flex; gap: 10px; margin-top: 12px; flex-wrap: wrap; }
.chip { padding: 6px 12px; border-radius: 999px; font-size: 13px; font-weight: 600; }
.chip-ok { background: #e7f8ee; color: #16a34a; }
.chip-pending { background: #fff4e5; color: #d97706; }
.chip-fail { background: #fdeaea; color: #dc2626; }
.sync-tip { margin-top: 12px; font-size: 13px; color: #64748b; }
.sync-btn { margin-top: 14px; padding: 11px 20px; border: 0; border-radius: 9px; background: #0f5ead; color: #fff; font-weight: 600; cursor: pointer; }
.sync-btn:disabled { opacity: .6; cursor: not-allowed; }
.sync-msg { margin-top: 10px; font-size: 13px; color: #0f5ead; }
.records-card { margin-top: 18px; padding: 20px; border: 1px solid #e2e8f0; border-radius: 14px; background: #fff; }
.records-head { display: flex; justify-content: space-between; align-items: center; }
.records-head strong { color: #1e293b; font-size: 16px; }
.records-actions { display: flex; gap: 8px; }
.records-refresh { padding: 7px 14px; border: 1px solid #cbd5e1; border-radius: 8px; background: #fff; color: #334155; cursor: pointer; }
.records-tip { margin-top: 8px; font-size: 13px; color: #94a3b8; }
.records-days { display: flex; gap: 8px; margin-top: 12px; overflow-x: auto; padding-bottom: 2px; }
.records-day { flex: 0 0 auto; padding: 6px 12px; border: 1px solid #cbd5e1; border-radius: 999px; background: #fff; color: #334155; font-size: 13px; cursor: pointer; white-space: nowrap; }
.records-day span { color: #94a3b8; margin-left: 2px; }
.records-day.active { background: #0f5ead; border-color: #0f5ead; color: #fff; }
.records-day.active span { color: #dbeafe; }
.records-more { margin-top: 10px; padding: 7px 14px; border: 1px dashed #cbd5e1; border-radius: 8px; background: #fff; color: #0f5ead; font-size: 13px; cursor: pointer; }
.records-empty { margin-top: 14px; padding: 16px; border-radius: 10px; background: #f8fafc; color: #94a3b8; font-size: 14px; text-align: center; }
.records-list { margin-top: 12px; list-style: none; padding: 0; display: grid; gap: 8px; }
.records-list li { display: flex; justify-content: space-between; gap: 12px; padding: 12px 14px; border: 1px solid #eef2f7; border-radius: 10px; cursor: pointer; }
.records-list li:hover { background: #f8fafc; }
.rec-main { display: flex; flex-direction: column; gap: 4px; min-width: 0; }
.rec-name { color: #1e293b; font-weight: 600; font-size: 14px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.rec-meta { color: #94a3b8; font-size: 12px; }
.rec-side { display: flex; align-items: center; gap: 10px; flex-shrink: 0; }
.rec-price { color: #0f5ead; font-weight: 700; font-size: 14px; }
.rec-status { font-size: 12px; font-weight: 600; padding: 3px 9px; border-radius: 999px; }
.rec-synced { background: #e7f8ee; color: #16a34a; }
.rec-failed { background: #fdeaea; color: #dc2626; }
.rec-pending { background: #fff4e5; color: #d97706; }
.rec-time { color: #cbd5e1; font-size: 12px; }
.detail-mask { position: fixed; inset: 0; z-index: 50; background: rgba(15, 23, 42, .45); display: flex; align-items: center; justify-content: center; padding: 20px; }
.detail-panel { width: min(640px, 100%); max-height: 80vh; overflow: auto; background: #fff; border-radius: 14px; padding: 20px; box-shadow: 0 20px 60px rgba(0,0,0,.25); }
.detail-head { display: flex; justify-content: space-between; align-items: center; }
.detail-head strong { color: #1e293b; font-size: 17px; }
.detail-close { border: 0; background: transparent; font-size: 22px; line-height: 1; color: #94a3b8; cursor: pointer; }
.detail-meta { margin-top: 6px; color: #94a3b8; font-size: 13px; }
.detail-empty { margin-top: 16px; padding: 16px; border-radius: 10px; background: #f8fafc; color: #94a3b8; text-align: center; }
.detail-table { width: 100%; margin-top: 14px; border-collapse: collapse; font-size: 13px; }
.detail-table th, .detail-table td { padding: 9px 10px; border-bottom: 1px solid #eef2f7; text-align: left; }
.detail-table th { color: #64748b; font-weight: 600; background: #f8fafc; }
.detail-table td { color: #1e293b; }
.detail-table .dim { color: #94a3b8; }
.detail-table .price { color: #0f5ead; font-weight: 700; }
.steps { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 16px; margin-top: 18px; }
.step { padding: 20px; border: 1px solid #e2e8f0; border-radius: 14px; background: #fff; }
.step > span { display: grid; place-items: center; width: 30px; height: 30px; margin-bottom: 14px; color: #0f5ead; background: #e8f3ff; border-radius: 50%; font-weight: 700; }
.step strong { color: #1e293b; }
.mobile-notice { padding: 16px; margin-top: 20px; border-radius: 10px; background: #e8f3ff; color: #0f5ead; line-height: 1.6; }
.error-text { color: #dc2626; }
.settings-form { display: flex; gap: 12px; margin-top: 22px; align-items: flex-end; }
.settings-form label { flex: 1; color: #334155; font-size: 13px; font-weight: 600; }
.settings-form input { display: block; width: 100%; margin-top: 7px; padding: 12px; border: 1px solid #cbd5e1; border-radius: 8px; font-size: 14px; }
.settings-form button { padding: 13px 18px; border: 0; border-radius: 8px; background: #334155; color: #fff; cursor: pointer; }
@media (max-width: 720px) {
  .local-page { padding-top: 16px; }
  .local-hero { padding: 20px; }
  h1 { font-size: 25px; }
  .steps { grid-template-columns: 1fr; gap: 10px; }
}
</style>
