<template>
  <div class="page">
    <div class="card" style="margin-bottom:12px;">
      <div class="title-row">
        <div>
          <div class="title">竞争圈酒店管理</div>
          <div class="sub-text">
            <template v-if="isCtrip">可以直接从携程详情页逐家添加竞对；添加后仅进入竞争圈，不占「我的酒店」名额。只要套餐名额未满，逐家添加不受整圈调整冷却限制。</template>
            <template v-else>{{ crossBrandEnabled ? '候选覆盖锦江与华住，可跨品牌对比。' : '当前套餐候选仅限本集团酒店，升级专业版可跨集团圈选。' }}手动刷新后锦江、华住各最多展示 10 家；实际可加入竞争圈的数量仍受当前套餐限制。</template>
          </div>
        </div>
      </div>

      <div v-if="cooldownDays > 0" class="permission-tip">
        竞争圈每店每 {{ cooldownDays }} 天可调整 1 次；升级专业版不限次数。
      </div>

      <van-skeleton v-if="loading" title :row="3" />
      <van-empty v-else-if="monitors.length===0" description="请先添加酒店" />
      <div v-else class="monitor-list">
        <div v-for="item in monitors" :key="item.hotelId" class="monitor-row" @click="openEditor(item)">
          <div class="monitor-main">
            <div class="monitor-name">{{ item.name }}</div>
            <div class="monitor-sub">{{ providerLabel(item.providerId) }} · {{ item.city || item.brand || '未设置城市/品牌' }}</div>
          </div>
          <div class="monitor-side">
            <div class="monitor-meta">已选 {{ item._competitorCount || 0 }}/{{ competitorLimit }}</div>
            <div class="monitor-meta" v-if="item._nextAdjustAt">下次可调：{{ formatTime(item._nextAdjustAt) }}</div>
            <van-button size="small" plain type="primary">
              设置
            </van-button>
          </div>
        </div>
      </div>
    </div>

    <van-popup
      teleport="body"
      v-model:show="showPopup"
      position="bottom"
      round
      :class="{ 'competitor-popup-desktop': desktop }"
      :overlay-class="desktop ? 'competitor-overlay-desktop' : ''"
      :style="{ height: '72%', width: desktop ? 'calc(100vw - 236px)' : '100vw', left: desktop ? '236px' : '0' }"
    >
      <div class="popup-wrap">
        <div class="popup-header">
        <div class="popup-title">管理竞争圈酒店</div>
        <div class="popup-sub">{{ currentMonitor?.name || '' }}</div>
        <div class="popup-tip">
          最多选择 {{ competitorLimit }} 家。<template v-if="isCtrip">携程不自动推荐附近酒店，请从携程搜索并逐家添加竞对。</template><template v-else>{{ crossBrandEnabled ? '候选为' + CROSS_BRAND_LABEL_TEXT + '品牌。' : '当前套餐仅支持本集团候选。' }}</template>{{ cooldownDays > 0 ? `整圈调整每店每 ${cooldownDays} 天可进行 1 次；从携程逐家添加不受此冷却限制。` : '' }}{{ currentNextAdjustAt ? `下次可调整：${formatTime(currentNextAdjustAt)}` : '' }}
        </div>
        <div class="popup-toolbar">
          <span class="popup-source">{{ candidateSourceText }}</span>
          <div class="toolbar-actions">
            <van-button v-if="desktop && isCtrip" size="small" type="warning" plain @click="openCtripCompetitorAdd">从携程添加竞对</van-button>
            <van-button v-if="!isCtrip" size="small" plain type="primary" :loading="candidateLoading" @click="refreshCandidates">刷新候选</van-button>
          </div>
        </div>
        <div class="candidate-summary">
          <div class="candidate-tabs" role="tablist" aria-label="按酒店品牌筛选">
            <button
              v-for="tab in candidateTabs"
              :key="tab.id"
              type="button"
              class="candidate-tab"
              :class="{ active: candidateTab === tab.id }"
              role="tab"
              :aria-selected="candidateTab === tab.id"
              @click="candidateTab = tab.id"
            >{{ tab.label }} <span>{{ tab.count }}</span></button>
          </div>
          <span class="candidate-selected">已选 {{ selectedIds.length }}/{{ competitorLimit }}</span>
        </div>
        </div>

        <div class="popup-body">
        <van-empty v-if="candidateLoading && candidates.length===0" description="正在加载候选酒店" />
        <van-empty v-if="isCtrip && baseCandidates.length===0 && candidateLoading" description="正在加载竞争圈酒店" />
        <van-empty v-else-if="isCtrip && baseCandidates.length===0" description="还没有竞对酒店。点「从携程添加竞对」，在携程搜索框手动输入酒店名称，打开详情页后加入。">
          <van-button v-if="desktop" size="small" type="warning" plain @click="openCtripCompetitorAdd">从携程添加竞对</van-button>
        </van-empty>
        <van-empty v-else-if="baseCandidates.length===0 && !hasGeo" description="待首次采集完成后可圈选竞争酒店" />
        <van-empty v-else-if="baseCandidates.length===0" description="暂无候选酒店" />
        <van-empty v-else-if="filteredCandidates.length===0" description="该品牌暂无候选酒店" />
        <div v-else class="candidate-list">
          <label v-for="item in filteredCandidates" :key="item.hotelId" class="candidate-row">
            <div class="candidate-main">
              <div class="candidate-name">{{ item.name }}</div>
              <div class="candidate-meta">{{ providerLabel(item.providerId) }} · {{ item.city || '' }} <span v-if="item.distance!=null">· 距离 {{ formatDistance(item.distance) }}</span></div>
            </div>
            <input type="checkbox" :checked="selectedIds.includes(item.hotelId)" :disabled="!canAdjustNow && !selectedIds.includes(item.hotelId)" @change="toggleSelected(item.hotelId)" />
          </label>
        </div>
        </div>

        <div class="popup-footer">
          <van-button block @click="showPopup=false">关闭</van-button>
          <van-button block type="primary" :disabled="!canAdjustNow" :loading="saving" @click="saveCurrent">保存</van-button>
        </div>
      </div>
    </van-popup>
  </div>
</template>

<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref } from 'vue'
import { useRoute } from 'vue-router'
import { showToast } from 'vant'
import { getMonitorList, getCompetitors, updateCompetitors } from '../services/hotels'
import { providerLabel, CROSS_BRAND_LABEL_TEXT } from '../utils/providers'
import { currentHotelId as globalHotelId } from '../store/hotelContext'
import { isDesktopApp, cloudApiBase, openCtripTask, saveUploadSettings } from '../services/desktop'
import { getStoredAuthToken, getStoredUserId, saveUserId } from '../../../shared/authToken.mjs'
import http from '../services/http'

const route = useRoute()
const desktop = isDesktopApp()
const loading = ref(false)
const saving = ref(false)
const monitors = ref<any[]>([])
const showPopup = ref(false)
const currentMonitor = ref<any>(null)
let unlistenTask: any = null
const currentNextAdjustAt = ref('')
const canAdjustNow = ref(true)
const competitorLimit = ref(3)
// B2 套餐门控：跨品牌候选开关 / 冷却天数 / 本店集团（过滤跨品牌候选用）
const crossBrandEnabled = ref(true)
const cooldownDays = ref(0)
const currentProviderId = ref('')
const candidates = ref<any[]>([])
const candidateTab = ref<string>('all')
// B2 套餐门控：跨品牌候选按 competitorCrossBrandEnabled 过滤（免费档仅本集团）；
// 爷爷条款——存量已选的跨品牌店保持可见可管理（存量保用、新建受限）
const baseCandidates = computed(() => {
  const all = [...candidates.value]
  for (const row of currentMonitor.value?.competitorHotels || []) {
    const id = String(row?.hotelId || '')
    if (!id || all.some((item: any) => String(item.hotelId) === id)) continue
    all.push({ ...row, providerId: row.providerId || currentProviderId.value })
  }
  if (crossBrandEnabled.value) return all
  const pid = String(currentProviderId.value || '')
  if (!pid) return all
  const filtered = all.filter((item: any) => String(item.providerId || '') === pid)
  const held = all.filter((item: any) => selectedIds.value.includes(String(item.hotelId)) && !filtered.includes(item))
  return held.length ? [...filtered, ...held] : filtered
})
const candidateTabs = computed(() => {
  const tabs: Array<{ id: string; label: string; count: number }> = [
    { id: 'all', label: '全部', count: baseCandidates.value.length },
  ]
  // ③ 按候选实际品牌动态生成 tab（显式 providerId 匹配，不再硬编码两品牌、不用「非华住」混入）
  const pids = [...new Set(baseCandidates.value.map((item: any) => String(item.providerId || '').trim()).filter(Boolean))]
  for (const pid of pids) {
    tabs.push({
      id: pid,
      label: providerLabel(pid),
      count: baseCandidates.value.filter((item: any) => item.providerId === pid).length,
    })
  }
  return tabs
})
const filteredCandidates = computed(() => {
  if (candidateTab.value === 'all') return baseCandidates.value
  return baseCandidates.value.filter((item: any) => item.providerId === candidateTab.value)
})
const selectedIds = ref<string[]>([])
const candidateLoading = ref(false)
const candidateSource = ref<string>('')
// ②-6：本店是否已有坐标（携程店待首次采集回写 lat/lng）；旧后端无该字段时默认 true 保持原空态文案
const hasGeo = ref(true)
// 携程门店：竞争圈候选=自有其它携程门店（同源对标）
const isCtrip = computed(() => String(currentProviderId.value || '').toLowerCase() === 'ctrip')
let editorRequestSeq = 0

const candidateSourceText = computed(() => {
  if (candidateLoading.value) return '正在加载候选...'
  if (candidateSource.value === 'live') return '当前为最新候选'
  if (candidateSource.value === 'cache') return '当前为已缓存候选'
  if (candidateSource.value === 'own-ctrip') return '候选为你已添加的其它携程门店'
  if (candidateSource.value === 'empty' && !hasGeo.value) return '待首次采集完成后可圈选'
  if (candidateSource.value === 'empty') return '当前暂无已缓存候选'
  return '候选酒店'
})

function formatTime(v: string) {
  if (!v) return '-'
  try {
    const d = new Date(v)
    if (Number.isNaN(d.getTime())) return v
    return d.toLocaleString('zh-CN', { hour12: false })
  } catch {
    return v
  }
}

function formatDistance(distance: any) {
  const n = Number(distance)
  if (!Number.isFinite(n)) return '-'
  return n >= 1000 ? `${(n / 1000).toFixed(1)}km` : `${Math.round(n)}m`
}

function toggleSelected(id: string) {
  const exists = selectedIds.value.includes(id)
  if (exists) {
    selectedIds.value = selectedIds.value.filter((x) => x !== id)
    return
  }
  if (selectedIds.value.length >= competitorLimit.value) return showToast(`最多选择 ${competitorLimit.value} 家`)
  selectedIds.value = [...selectedIds.value, id]
}

async function load() {
  loading.value = true
  try {
    const rows = await getMonitorList('all')
    const list = Array.isArray(rows) ? rows : []
    monitors.value = list.map((item: any) => ({
      ...item,
      _competitorCount: Array.isArray(item?.competitorHotels) ? item.competitorHotels.length : 0,
      _nextAdjustAt: item?.competitorNextAdjustAt || '',
    }))
  } catch (e: any) {
    showToast(e.message || '加载失败')
  } finally {
    loading.value = false
  }
}

async function loadCompetitorEditor(item: any, refresh = false) {
  const requestSeq = ++editorRequestSeq
  candidateLoading.value = true
  try {
    const data = await getCompetitors(item.hotelId, { refresh })
    if (requestSeq !== editorRequestSeq) return
    currentMonitor.value = item
    currentNextAdjustAt.value = data?.competitorNextAdjustAt || ''
    canAdjustNow.value = Boolean(data?.canAdjustNow ?? true)
    crossBrandEnabled.value = Boolean(data?.competitorCrossBrandEnabled ?? crossBrandEnabled.value)
    cooldownDays.value = Math.max(0, Number(data?.competitorChangeCooldownDays) || 0)
    currentProviderId.value = String(data?.providerId || '')
    hasGeo.value = data?.hasGeo !== false
    const limit = Number(data?.competitorLimit)
    if (Number.isFinite(limit) && limit >= 1) competitorLimit.value = Math.floor(limit)
    candidates.value = Array.isArray(data?.nearbyCandidates) ? data.nearbyCandidates : []
    const savedCompetitors = Array.isArray(data?.competitorHotels)
      ? data.competitorHotels
      : (Array.isArray(item?.competitorHotels) ? item.competitorHotels : [])
    currentMonitor.value = { ...item, competitorHotels: savedCompetitors }
    selectedIds.value = savedCompetitors.map((x: any) => String(x.hotelId))
    candidateSource.value = (data?.nearbySource as any) || ''
    showPopup.value = true
    const currentId = String(item?.hotelId || '')
    monitors.value = monitors.value.map((row: any) => (
      String(row.hotelId) === currentId
        ? {
            ...row,
            competitorHotels: savedCompetitors,
            nearbyCandidates: data?.nearbyCandidates || row.nearbyCandidates || [],
            competitorNextAdjustAt: data?.competitorNextAdjustAt || row.competitorNextAdjustAt || '',
            _competitorCount: savedCompetitors.length,
            _nextAdjustAt: data?.competitorNextAdjustAt || row._nextAdjustAt || '',
          }
        : row
    ))
  } catch (e: any) {
    if (requestSeq !== editorRequestSeq) return
    showToast(e.message || '加载失败')
  } finally {
    if (requestSeq === editorRequestSeq) candidateLoading.value = false
  }
}

async function openEditor(item: any) {
  candidateTab.value = 'all'
  await loadCompetitorEditor(item, false)
}

async function refreshCandidates() {
  if (!currentMonitor.value?.hotelId || candidateLoading.value) return
  await loadCompetitorEditor(currentMonitor.value, true)
}

async function saveCurrent() {
  if (!currentMonitor.value?.hotelId) return
  saving.value = true
  try {
    const picked = candidates.value.filter((x: any) => selectedIds.value.includes(String(x.hotelId)))
    const result = await updateCompetitors(currentMonitor.value.hotelId, picked)
    const nextAdjustAt = result?.competitorNextAdjustAt || ''
    currentNextAdjustAt.value = nextAdjustAt
    showToast('竞争圈酒店已更新')
    monitors.value = monitors.value.map((row: any) => (
      String(row.hotelId) === String(currentMonitor.value.hotelId)
        ? {
            ...row,
            competitorHotels: picked,
            _competitorCount: picked.length,
            competitorNextAdjustAt: nextAdjustAt,
            _nextAdjustAt: nextAdjustAt,
          }
        : row
    ))
    showPopup.value = false
    await load()
  } catch (e: any) {
    showToast(e.message || '保存失败')
  } finally {
    saving.value = false
  }
}

async function ensureUserId(): Promise<string> {
  const cached = getStoredUserId()
  if (cached) return cached
  const me = await http.get('/api/auth/me')
  const id = String(me.data?._id || me.data?.id || '')
  if (id) saveUserId(id)
  return id
}

async function openCtripCompetitorAdd() {
  const monitor = currentMonitor.value
  if (!monitor?.hotelId) {
    showToast('请先选择主酒店')
    return
  }
  try {
    await saveUploadSettings(cloudApiBase(), getStoredAuthToken() || '', await ensureUserId())
    await openCtripTask({
      mode: 'add_competitor',
      mainHotelId: String(monitor.hotelId),
      mainHotelName: String(monitor.name || ''),
      returnRoute: route.fullPath,
    })
    showToast('请在携程搜索框手动输入竞对酒店名称，打开详情页后点「加入竞争圈」')
  } catch (e: any) {
    showToast(e?.message || '打开携程浏览器失败')
  }
}

onMounted(async () => {
  await load()
  const qh = String(route.query.h || '').trim()
  if (qh && monitors.value.length) {
    const target = monitors.value.find(m => String(m.hotelId) === qh)
    if (target) {
      await openEditor(target)
    }
  }
  if (desktop) {
    try {
      const { listen } = await import('@tauri-apps/api/event')
      unlistenTask = await listen('hotelradar-ctrip-task-done', async (event: any) => {
        if (event?.payload?.mode !== 'add_competitor') return
        const message = String(event?.payload?.message || '')
        if (message.startsWith('已加入竞争圈：')) {
          showToast(message)
          if (currentMonitor.value) await openEditor(currentMonitor.value)
          else await load()
        } else {
          showToast(message || '竞对酒店操作已结束')
        }
      })
    } catch {}
  }
})

onUnmounted(() => {
  if (unlistenTask) unlistenTask()
})
</script>

<style scoped>
:global(.competitor-popup-desktop) { left: 236px !important; width: calc(100vw - 236px) !important; }
:global(.competitor-overlay-desktop) { left: 236px !important; width: calc(100vw - 236px) !important; }
.page { padding: 12px; background: #f7f8fa; min-height: 100vh; }
.title { font-size: 16px; font-weight: 700; color: #222; }
.sub-text { margin-top: 4px; font-size: 12px; color: #888; }
.title-row { display: flex; align-items: flex-start; justify-content: space-between; gap: 10px; margin-bottom: 8px; }
.permission-tip { margin: 10px 0 6px; padding: 10px 12px; border-radius: 10px; background: #fff7e8; color: #ad6800; font-size: 12px; line-height: 1.6; }
.monitor-list { display: flex; flex-direction: column; }
.monitor-row { display: flex; align-items: center; justify-content: space-between; gap: 12px; padding: 12px 0; border-bottom: 1px solid #f2f3f5; cursor: pointer; }
.monitor-row:last-child { border-bottom: none; }
.monitor-main { min-width: 0; flex: 1; }
.monitor-name { font-size: 15px; font-weight: 600; color: #222; }
.monitor-sub { margin-top: 4px; font-size: 12px; color: #888; }
.monitor-side { display: flex; flex-direction: column; align-items: flex-end; gap: 6px; }
.monitor-meta { font-size: 12px; color: #999; }
.popup-wrap { display: flex; flex-direction: column; padding: 16px 16px 0; height: 100%; box-sizing: border-box; }
.popup-header { flex: 0 0 auto; }
.popup-body { flex: 1 1 auto; overflow: auto; padding-bottom: 12px; }
.popup-title { font-size: 16px; font-weight: 700; color: #222; }
.popup-sub { margin-top: 6px; font-size: 13px; color: #666; }
.popup-tip { margin-top: 6px; margin-bottom: 12px; font-size: 12px; color: #999; line-height: 1.6; }
.popup-toolbar { margin-bottom: 10px; display: flex; align-items: center; justify-content: space-between; gap: 10px; }
.toolbar-actions { display: flex; align-items: center; gap: 8px; flex: 0 0 auto; }
.popup-source { font-size: 12px; color: #999; }
.candidate-summary { display: flex; align-items: center; justify-content: space-between; gap: 8px; margin-bottom: 10px; }
.candidate-tabs { display: flex; flex: 1; min-width: 0; padding: 3px; gap: 2px; background: #f2f4f7; border-radius: 6px; }
.candidate-tab { flex: 1; min-width: 0; padding: 7px 5px; border: 0; border-radius: 4px; background: transparent; color: #666; font-size: 12px; white-space: nowrap; }
.candidate-tab.active { background: #fff; color: #1677c8; font-weight: 600; box-shadow: 0 1px 3px rgba(0, 0, 0, .10); }
.candidate-tab span { margin-left: 2px; color: #999; font-size: 11px; }
.candidate-selected { flex: 0 0 auto; color: #777; font-size: 12px; }
.candidate-list { display: flex; flex-direction: column; gap: 10px; }
.candidate-row { display: flex; align-items: center; justify-content: space-between; gap: 12px; padding: 10px 0; border-bottom: 1px solid #f2f3f5; }
.candidate-main { min-width: 0; flex: 1; }
.candidate-name { font-size: 14px; font-weight: 600; color: #222; }
.candidate-meta { margin-top: 4px; font-size: 12px; color: #888; }
.popup-footer { display: flex; gap: 10px; flex: 0 0 auto; padding: 12px 0 calc(12px + env(safe-area-inset-bottom)); }
</style>
