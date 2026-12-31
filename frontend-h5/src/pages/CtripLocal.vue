<template>
  <div class="page local-page">
    <div v-if="notice" class="collect-notice">
      <span class="notice-icon">✓</span>
      <div class="notice-body"><span>{{ notice }}</span></div>
      <button class="notice-close" type="button" aria-label="关闭提示" @click="notice = ''">×</button>
    </div>
    <div v-if="loginExpired" class="login-expired-card" role="status">
      <strong>携程登录已失效</strong>
      <span>请点击上方主按钮重新登录，登录后即可继续采集。</span>
      <button class="expired-close" type="button" aria-label="关闭提醒" @click="dismissLoginExpired">×</button>
    </div>

    <section class="local-hero">
      <div class="hero-heading">
        <div>
          <span class="hero-kicker">本地采集中心</span>
          <h1>本地携程采集</h1>
        </div>
        <span v-if="desktop" class="session-pill" :class="'is-' + ctripSession.tone">
          <span class="dot"></span>{{ ctripSession.title }}
        </span>
      </div>
      <p v-if="desktop" class="hero-hint">{{ primaryActionHint }}</p>
      <button v-if="desktop" class="browser-button" type="button" :disabled="opening" @click="openBrowser">
        <span class="browser-icon" aria-hidden="true">↗</span>
        <span class="button-copy">
          <strong>{{ primaryActionLabel }}</strong>
          <small>登录状态只保存在本机，不需要复制 Cookie</small>
        </span>
      </button>
      <p v-if="desktop" class="hero-footnote">采集结果会先保存到本机，再自动上传到 HotelRadar</p>
      <div v-else class="mobile-notice">请使用 Windows 桌面软件执行携程本地采集；你仍可在手机端查看已同步的酒店数据。</div>
    </section>

    <section v-if="desktop" class="sync-card" :class="{ 'has-failure': stats.failed, 'has-pending': stats.pending }">
      <div class="sync-head">
        <strong>上传状态</strong>
        <div class="sync-stats">
          <span class="chip chip-ok">已上传 {{ stats.synced }} 条</span>
          <span v-if="stats.pending" class="chip chip-pending">待上传 {{ stats.pending }} 条</span>
          <span v-if="stats.failed" class="chip chip-fail">{{ stats.failed }} 条上传失败</span>
          <span v-else-if="!stats.pending" class="chip chip-ok">云端同步正常</span>
        </div>
      </div>
      <p class="sync-tip">{{ stats.failed ? '记录仍保存在本机，可在“更多操作”中重试上传。' : stats.pending ? '采集记录已保存在本机，等待上传到云端。' : '采集记录会自动上传到云端。' }}</p>
      <p v-if="stats.lastSyncText !== '尚未同步'" class="sync-tip">{{ stats.lastSyncText }}</p>
      <p v-if="syncMsg" class="sync-msg">{{ syncMsg }}</p>
    </section>

    <details v-if="desktop" class="more-actions">
      <summary>更多操作</summary>
      <div class="more-action-list">
        <button class="more-action" type="button" :disabled="opening" @click="openOwnHotelSearch">＋ 添加我的酒店</button>
        <details class="add-by-id">
          <summary>通过携程链接或酒店 ID 添加</summary>
          <form class="settings-form" @submit.prevent="addCtripHotel">
            <input v-model.trim="ctripLink" aria-label="携程酒店详情链接或酒店 ID" placeholder="粘贴携程酒店详情链接或酒店 ID" />
            <button type="submit" :disabled="addingCtrip">{{ addingCtrip ? '添加中…' : '添加并打开' }}</button>
          </form>
        </details>
        <button class="more-action" type="button" :disabled="syncing" @click="doSync">{{ syncing ? '正在上传…' : '立即上传到云端' }}</button>
        <button v-if="stats.failed" class="more-action" type="button" @click="retryFailed">重试失败记录</button>
        <button class="more-action danger-action" type="button" @click="clearSynced">清理本机已上传记录</button>
        <details class="collection-help">
          <summary>采集说明</summary>
          <ol>
            <li>打开携程并登录。</li>
            <li>搜索并打开酒店详情页，选好入住日期并展开房型。</li>
            <li>点击携程窗口里的“采集当前酒店”。</li>
          </ol>
          <p>数据会先保存在本机，再自动上传；关闭携程窗口后，任务会等待窗口重新打开。</p>
        </details>
      </div>
    </details>

    <section v-if="desktop" class="records-card">
      <div class="records-head">
        <div>
          <strong>本地采集记录</strong>
          <p class="records-tip">最近 7 天 · 点击记录查看房型价格</p>
        </div>
        <button class="records-refresh records-refresh-quiet" type="button" aria-label="刷新记录" @click="loadCollections">刷新</button>
      </div>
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
      <div v-if="!records.length" class="records-empty">暂无本地采集记录，打开携程后采集一次吧。</div>
      <ul v-else class="records-list">
        <li v-for="item in pagedRecords" :key="item.id" @click="showDetail(item.id)">
          <div class="rec-main">
            <span class="rec-name">{{ item.hotelName || ('酒店 ' + item.hotelId) }}</span>
            <span class="rec-meta">{{ item.checkIn }} → {{ item.checkOut }} · {{ item.roomCount }} 个房型</span>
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

const primaryActionLabel = computed(() => {
  if (opening.value) return '正在打开携程…'
  if (ctripSession.status === 'active') return '打开携程，开始采集'
  if (ctripSession.status === 'expired') return '重新登录携程'
  if (ctripSession.status === 'bound_unverified') return '打开携程，完成验证'
  return '登录携程'
})

const primaryActionHint = computed(() => {
  if (ctripSession.status === 'active') return '携程账号已登录 · 打开酒店详情页后点击“采集当前酒店”'
  if (ctripSession.status === 'expired') return '携程登录已失效 · 重新登录后即可继续采集'
  if (ctripSession.status === 'bound_unverified') return '已检测到携程登录状态 · 打开携程完成一次验证'
  return '尚未登录携程 · 打开携程窗口登录后即可采集价格'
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
.local-page { padding-top: 16px; }
.hero-heading { display: flex; align-items: center; justify-content: space-between; gap: 16px; }
.hero-kicker { display: block; margin-bottom: 5px; color: #0f5ead; font-size: 12px; font-weight: 700; letter-spacing: .08em; }
.session-pill { display: inline-flex; align-items: center; gap: 7px; max-width: 48%; padding: 8px 12px; border: 1px solid #e2e8f0; border-radius: 999px; background: #f8fafc; color: #334155; font-size: 12px; font-weight: 600; }
.session-pill .dot { width: 8px; height: 8px; border-radius: 50%; background: #94a3b8; flex: 0 0 8px; }
.session-pill.is-ok { color: #047857; background: #ecfdf5; border-color: #a7f3d0; }
.session-pill.is-ok .dot { background: #10b981; }
.session-pill.is-warn { color: #b45309; background: #fffbeb; border-color: #fde68a; }
.session-pill.is-warn .dot { background: #f59e0b; }
.session-pill.is-bad { color: #b91c1c; background: #fef2f2; border-color: #fecaca; }
.session-pill.is-bad .dot { background: #ef4444; }
.hero-hint { margin: 10px 0 14px; color: #475569; font-size: 14px; line-height: 1.6; }
.button-copy { display: flex; flex-direction: column; gap: 3px; text-align: left; }
.button-copy small { color: rgba(255,255,255,.82); font-size: 11px; font-weight: 400; }
.hero-footnote { margin: 10px 0 0; color: #94a3b8; font-size: 12px; }
.login-expired-card { position: relative; display: flex; align-items: center; gap: 10px; margin-bottom: 12px; padding: 11px 14px; border-radius: 10px; background: #fff7ed; border: 1px solid #fdba74; color: #92400e; font-size: 13px; }
.login-expired-card strong { color: #b45309; }
.login-expired-card span { flex: 1; }
.expired-close { flex: 0 0 auto; border: 0; background: transparent; font-size: 20px; color: #b45309; cursor: pointer; line-height: 1; }
.collect-notice { display: flex; align-items: center; gap: 12px; margin-bottom: 12px; padding: 11px 14px; border-radius: 10px; background: #e7f8ee; border: 1px solid #a7f3c9; }
.notice-icon { display: grid; place-items: center; width: 26px; height: 26px; border-radius: 50%; background: #16a34a; color: #fff; font-weight: 700; flex-shrink: 0; }
.notice-body { flex: 1; display: flex; flex-direction: column; gap: 3px; }
.notice-body span { color: #166534; font-size: 13px; }
.notice-close { border: 0; background: transparent; font-size: 20px; color: #15803d; cursor: pointer; line-height: 1; }
.local-hero { padding: 18px 20px; border-radius: 14px; background: #fff; border: 1px solid #e2e8f0; }
h1 { margin: 0; color: #0f172a; font-size: 24px; }
p { color: #64748b; line-height: 1.6; }
.browser-button { display: inline-flex; gap: 12px; align-items: center; min-height: 58px; padding: 11px 16px; color: #fff; background: #0f5ead; border: 1px solid #0f5ead; border-radius: 10px; box-shadow: 0 6px 14px rgba(15, 94, 173, .16); cursor: pointer; }
.browser-button:hover { background: #1989fa; }
.browser-button:disabled { opacity: .65; cursor: default; }
.browser-button strong { font-size: 14px; }
.browser-icon { font-size: 20px; line-height: 1; }
.more-actions { margin-top: 10px; padding: 0 4px; }
.more-actions > summary, .more-action-list > .add-by-id summary, .collection-help summary { color: #64748b; font-size: 12px; cursor: pointer; }
.more-action-list { display: grid; gap: 8px; margin-top: 8px; padding: 12px; border: 1px solid #e2e8f0; border-radius: 10px; background: #f8fafc; }
.more-action { width: fit-content; padding: 0; border: 0; background: transparent; color: #0f5ead; font-size: 13px; cursor: pointer; }
.more-action:disabled { opacity: .6; cursor: default; }
.danger-action { color: #b45309; }
.add-by-id { margin-top: 0; }
.collection-help { margin: 0; padding: 0; }
.collection-help p, .collection-help ol { margin: 8px 0; font-size: 12px; color: #64748b; line-height: 1.7; }
.collection-help ol { padding-left: 20px; }
.sync-card { margin-top: 12px; padding: 14px 18px; border: 1px solid #e2e8f0; border-radius: 12px; background: #fff; }
.sync-card.has-failure { border-color: #fecaca; background: #fffafa; }
.sync-card.has-pending { border-color: #fde68a; background: #fffdf5; }
.sync-head { display: flex; gap: 12px; align-items: center; flex-wrap: wrap; }
.sync-head strong { color: #1e293b; font-size: 14px; }
.sync-stats { display: flex; flex: 1; gap: 8px; flex-wrap: wrap; }
.chip { padding: 4px 8px; border-radius: 999px; font-size: 12px; font-weight: 600; }
.chip-ok { background: #e7f8ee; color: #16a34a; }
.chip-pending { background: #fff4e5; color: #d97706; }
.chip-fail { background: #fdeaea; color: #dc2626; }
.sync-tip { margin: 8px 0 0; font-size: 12px; color: #64748b; }
.sync-msg { margin-top: 10px; font-size: 13px; color: #0f5ead; }
.records-card { margin-top: 18px; padding: 20px; border: 1px solid #e2e8f0; border-radius: 14px; background: #fff; }
.records-head { display: flex; justify-content: space-between; align-items: flex-start; }
.records-head strong { color: #1e293b; font-size: 16px; }
.records-refresh-quiet { padding: 2px 0; border: 0; color: #64748b; background: transparent; }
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
.mobile-notice { padding: 16px; margin-top: 20px; border-radius: 10px; background: #e8f3ff; color: #0f5ead; line-height: 1.6; }
.error-text { color: #dc2626; }
.settings-form { display: flex; gap: 8px; margin-top: 10px; }
.settings-form input { flex: 1; min-width: 0; padding: 9px 10px; border: 1px solid #cbd5e1; border-radius: 8px; font-size: 13px; }
.settings-form button { flex-shrink: 0; padding: 9px 12px; border: 0; border-radius: 8px; background: #334155; color: #fff; cursor: pointer; }
@media (max-width: 720px) {
  .local-page { padding-top: 16px; }
  .local-hero { padding: 16px; }
  h1 { font-size: 22px; }
  .hero-heading { align-items: flex-start; flex-direction: column; gap: 10px; }
  .session-pill { max-width: 100%; }
  .browser-button { width: 100%; justify-content: flex-start; }
  .more-action-list { margin-top: 8px; }
  .records-head { align-items: flex-start; gap: 10px; flex-wrap: wrap; }
  .records-actions { flex-wrap: wrap; }
  .records-list li { flex-direction: column; }
  .rec-side { flex-wrap: wrap; }
}
</style>
