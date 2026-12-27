<template>
  <div class="page">
    <!-- 主数据加载失败：显式重试，不能误判为“未认领” -->
    <div v-if="!loading && loadError" class="card load-error">
      <div class="claim-title">驾驶舱加载失败</div>
      <div class="claim-sub">{{ loadError }}</div>
      <van-button type="primary" block @click="load">重新加载</van-button>
    </div>

    <!-- ===== 态一：未认领 → 引导 ===== -->
    <template v-else-if="!loading && claimedHotels.length===0">
      <div class="card home-hero" style="margin-bottom:12px;">
        <div class="hero-kicker">HOTEL OPS SIGNAL DESK</div>
        <div class="hero-copy">
          <div class="title">HotelRadar</div>
          <div class="hero-sub">监控、预警、分析都从这里开始。先看重点，再决定今天先处理哪家酒店。</div>
        </div>
      </div>
      <div class="card claim-guide">
        <div class="claim-title">添加你的酒店，开启价格监控</div>
        <div class="claim-sub">添加酒店后，系统将自动采集价格、库存，并为你建立竞争圈。</div>
        <van-button type="primary" block @click="goSearchPage">添加我的酒店</van-button>
      </div>
    </template>

    <!-- ===== 态二/三：驾驶舱 ===== -->
    <template v-else-if="!loading">
      <!-- 状态条 -->
      <div class="cockpit-status-bar">
        <span>待处理 <b class="pending-num">{{ alertSummary.pendingCount }}</b></span>
        <span>未读 <b>{{ alertSummary.unreadCount }}</b></span>
        <span>我的酒店 <b>{{ claimedHotels.length }}</b></span>
      </div>

      <!-- 多店选择器（>1 家才显示） -->
      <div v-if="claimedHotels.length > 1" class="hotel-selector-wrap">
        <div class="selector-label">当前酒店</div>
        <button class="hotel-selector" type="button" @click="showHotelSelector = true">
          <span class="selector-name">{{ currentHotel?.name || '选择酒店' }}</span>
          <span class="selector-arrow">⌄</span>
        </button>
      </div>

      <!-- 我的酒店主卡 -->
      <div class="card" v-if="currentHotel">
        <HotelCockpitCard
          :hotel="currentHotel"
          :status="currentStatus"
          :latest-price="currentPrice"
          @open="goDetail(currentHotel)"
        />
      </div>

      <!-- 添加酒店入口（还有可添加名额时，直接显示在当前酒店下方） -->
      <div v-if="canClaimMore" class="claim-more-row">
        <van-button size="small" plain type="primary" block @click="goSearchPage">+ 添加酒店</van-button>
      </div>

      <!-- 竞争圈 -->
      <div class="card">
        <CompetitorStrip
          :competitors="currentNearby"
          :my-price="currentPrice"
          @manage="router.push('/circle')"
        />
      </div>

      <!-- 最新预警 -->
      <div class="card">
        <LatestAlertsCard
          :alerts="latestAlerts"
          :pending-count="alertSummary.pendingCount"
          @all="router.push('/decision')"
          @open="openAlert"
        />
      </div>

      <van-popup v-model:show="showHotelSelector" position="bottom" round teleport="body" :style="{ maxHeight: '64%' }">
        <div class="hotel-picker">
          <div class="picker-head">
            <div class="picker-title">选择我的酒店</div>
            <button class="picker-close" type="button" @click="showHotelSelector = false">关闭</button>
          </div>
          <div class="picker-row-wrap" v-for="hotel in claimedHotels" :key="hotel.hotelId">
            <button
              type="button"
              class="picker-row"
              :class="{ selected: String(hotel.hotelId) === currentHotelId }"
              @click="selectHotel(String(hotel.hotelId))"
            >
              <span class="picker-copy">
                <span class="picker-name">{{ hotel.name }}</span>
                <span v-if="hotelMeta(hotel)" class="picker-meta">{{ hotelMeta(hotel) }}</span>
              </span>
              <span v-if="String(hotel.hotelId) === currentHotelId" class="picker-check">✓</span>
            </button>
            <van-button
              class="picker-delete"
              size="small"
              plain
              type="danger"
              icon="delete-o"
              title="删除酒店"
              aria-label="删除酒店"
              @click.stop="confirmRemoveHotel(hotel)"
            />
          </div>
        </div>
      </van-popup>
    </template>

    <!-- 加载骨架 -->
    <van-skeleton v-if="loading" title :row="6" style="margin: 12px" />
  </div>
</template>

<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import { useRouter } from 'vue-router'
import { showConfirmDialog, showToast } from 'vant'
import { getAlertSummary, getAlerts } from '../services/alerts'
import { getMonitorList, removeMonitor } from '../services/hotels'
import { providerLabel } from '../utils/providers'
import { getMonitorStatus, getMonitorDetail } from '../services/monitor'
import { getProfile } from '../services/profile'
import { currentHotelId as globalHotelId, setCurrentHotelId } from '../store/hotelContext'
import HotelCockpitCard from '../components/HotelCockpitCard.vue'
import CompetitorStrip from '../components/CompetitorStrip.vue'
import LatestAlertsCard from '../components/LatestAlertsCard.vue'
import { buildHotelPath, resolveAlertPath } from '../utils/hotelNavigation.mjs'

const router = useRouter()

const loading = ref(true)
const loadError = ref('')
const claimedHotels = ref<any[]>([])
const alertSummary = ref({ unreadCount: 0, pendingCount: 0 })
const latestAlerts = ref<any[]>([])
const monitorStatuses = ref<any[]>([])
const hotelLimit = ref(1)
const currentHotelId = ref('')
const showHotelSelector = ref(false)

// ---- 派生数据 ----
const currentHotel = computed(() => (
  claimedHotels.value.find((h) => String(h.hotelId) === currentHotelId.value) || claimedHotels.value[0] || null
))

const currentStatus = computed(() => {
  const row = monitorStatuses.value.find((s) => String(s.hotelId) === currentHotelId.value)
  return row || { lastScrape: null, hasToday: false, sparkline: [] }
})

// 本店今日价 + 竞争圈带价：复用 detail 接口（scope=today 响应已含 latestRooms/nearby，零后端改动）
const currentDetail = ref<any>(null)
let detailRequestSeq = 0

const currentPrice = computed(() => {
  const rooms = currentDetail.value?.latestRooms || []
  const prices = rooms.map((r: any) => Number(r.minPrice)).filter((v: number) => v > 0)
  return prices.length ? Math.min(...prices) : null
})

// 竞争圈：detail 响应 nearby（已带价、按套餐 limit 截断）
const currentNearby = computed(() => {
  const rows = currentDetail.value?.nearby
  return Array.isArray(rows) ? rows.map((c: any) => ({
    hotelId: String(c.hotelId || c.id || ''),
    name: c.name || '',
    minPrice: c.minPrice ?? null,
  })) : []
})

const canClaimMore = computed(() => hotelLimit.value > 1 || claimedHotels.value.length === 0)

// ---- 跳转 ----
function goSearchPage() { router.push('/search') }
function goDetail(item: any) {
  if (item) router.push(buildHotelPath(item.hotelId || item.id || currentHotelId.value))
}

function openAlert(a: any) {
  router.push(resolveAlertPath(a))
}

function hotelMeta(hotel: any) {
  const location = String(hotel?.city || hotel?.brand || '').trim()
  return [providerLabel(hotel?.providerId), location].filter(Boolean).join(' · ')
}

function selectHotel(id: string) {
  showHotelSelector.value = false
  switchHotel(id)
}

async function confirmRemoveHotel(hotel: any) {
  const hotelId = String(hotel?.hotelId || '')
  if (!hotelId) return
  try {
    await showConfirmDialog({
      title: '移除我的酒店',
      message: `确认移除「${hotel.name || hotelId}」？`,
      confirmButtonText: '移除',
      cancelButtonText: '取消',
    })
  } catch {
    return
  }

  try {
    await removeMonitor(hotelId)
    showHotelSelector.value = false
    await load()
    showToast('酒店已移除')
  } catch (e: any) {
    showToast(e.message || '移除失败')
  }
}

function switchHotel(id: string) {
  if (currentHotelId.value === id) return
  currentHotelId.value = id
  setCurrentHotelId(id)
  loadCurrentDetail(id)
}

// 拉当前酒店的今日详情（价格 + 竞争圈），失败静默降级
async function loadCurrentDetail(hotelId: string) {
  if (!hotelId) return
  const requestedHotelId = String(hotelId)
  const requestSeq = ++detailRequestSeq
  currentDetail.value = null
  try {
    const detail = await getMonitorDetail(requestedHotelId, 'today')
    if (requestSeq !== detailRequestSeq || currentHotelId.value !== requestedHotelId) return
    currentDetail.value = detail || null
  } catch {
    if (requestSeq !== detailRequestSeq || currentHotelId.value !== requestedHotelId) return
    currentDetail.value = null
  }
}

// ---- 加载 ----
const load = async () => {
  loading.value = true
  loadError.value = ''
  try {
    const [monitors, alertResp] = await Promise.all([
      getMonitorList('active'),
      getAlertSummary().catch(() => ({ unreadCount: 0, pendingCount: 0 })),
    ])
    claimedHotels.value = Array.isArray(monitors) ? monitors : []
    alertSummary.value = {
      unreadCount: Number(alertResp?.unreadCount || 0),
      pendingCount: Number(alertResp?.pendingCount || 0),
    }
    const fallbackId = claimedHotels.value.length ? String(claimedHotels.value[0].hotelId) : ''
    const hasGlobal = claimedHotels.value.some(h => String(h.hotelId) === globalHotelId.value)
    const targetId = hasGlobal ? globalHotelId.value : fallbackId
    currentHotelId.value = targetId
    setCurrentHotelId(targetId)
    if (!targetId) {
      currentDetail.value = null
      monitorStatuses.value = []
      latestAlerts.value = []
      return
    }

    // 已认领才拉：趋势/预警/套餐信息
    if (claimedHotels.value.length) {
      const [statuses, alertsPage, profile] = await Promise.all([
        getMonitorStatus({ status: 'active', includeTrend: true }).catch(() => []),
        getAlerts({ limit: 3 }).catch(() => ({ alerts: [] })),
        getProfile().catch(() => null),
      ])
      monitorStatuses.value = Array.isArray(statuses) ? statuses : []
      latestAlerts.value = Array.isArray(alertsPage?.alerts) ? alertsPage.alerts.slice(0, 3) : []
      hotelLimit.value = Number(profile?.hotelLimit) || 1
      await loadCurrentDetail(currentHotelId.value)
    }
  } catch (e: any) {
    loadError.value = e.message || '请检查网络后重试'
    showToast(loadError.value)
  } finally {
    loading.value = false
  }
}

onMounted(load)
</script>

<style scoped>
/* ===== 未认领引导 ===== */
.claim-guide, .load-error { display: grid; gap: 12px; position: relative; z-index: 1; }
.claim-title { font-size: 17px; font-weight: 700; color: var(--text-strong); }
.claim-sub { font-size: 13px; color: var(--text-muted); line-height: 1.6; }

/* ===== 驾驶舱 ===== */
.cockpit-status-bar {
  display: flex;
  gap: 16px;
  padding: 10px 14px;
  margin-bottom: 12px;
  font-size: 12px;
  color: var(--text-soft);
  background: var(--surface-elevated);
  border: 1px solid var(--surface-border);
  border-radius: 12px;
}
.cockpit-status-bar b { color: var(--text-strong); font-weight: 700; margin-left: 2px; }
.cockpit-status-bar .pending-num { color: #cf1322; }

.hotel-selector-wrap { display: grid; gap: 6px; margin-bottom: 12px; }
.selector-label { padding-left: 2px; font-size: 12px; color: var(--text-muted); }
.hotel-selector {
  width: 100%;
  display: flex;
  justify-content: space-between;
  align-items: center;
  padding: 12px 14px;
  border: 1px solid var(--surface-border);
  border-radius: 12px;
  background: var(--surface-elevated);
  color: var(--text-strong);
}
.selector-name { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 14px; font-weight: 700; }
.selector-arrow { flex-shrink: 0; color: var(--text-muted); }
.hotel-picker { padding: 8px 16px calc(18px + env(safe-area-inset-bottom)); overflow-y: auto; }
.picker-row-wrap { display: flex; align-items: center; border-bottom: 1px solid var(--surface-border); }
.picker-row-wrap .picker-row { flex: 1; min-width: 0; border-bottom: 0; }
.picker-delete { flex: 0 0 36px; width: 36px; height: 36px; padding: 0; }
.picker-delete :deep(.van-button__icon) { font-size: 18px; }
.picker-head {
  position: sticky;
  top: 0;
  display: flex;
  justify-content: space-between;
  align-items: center;
  padding: 10px 0;
  background: var(--surface-elevated);
}
.picker-title { color: var(--text-strong); font-size: 16px; font-weight: 700; }
.picker-close { padding: 6px; border: 0; background: transparent; color: var(--accent-primary); font-size: 14px; }
.picker-row {
  width: 100%;
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 12px;
  padding: 13px 10px;
  border: 0;
  background: transparent;
  text-align: left;
}
.picker-row.selected { background: rgba(25, 137, 250, 0.08); }
.picker-copy { display: grid; gap: 4px; min-width: 0; }
.picker-name { color: var(--text-strong); font-size: 14px; font-weight: 700; }
.picker-meta { color: var(--text-muted); font-size: 12px; }
.picker-check { color: var(--accent-primary); font-size: 18px; }

.claim-more-row { display: flex; justify-content: center; padding: 4px 0 12px; }

/* hero 氛围（未认领态保留） */
.home-hero { overflow: hidden; }
.hero-kicker { position: relative; z-index: 1; display: inline-flex; padding: 5px 10px; border-radius: 999px; font-size: 11px; letter-spacing: 0.16em; color: var(--accent-secondary); background: rgba(25, 137, 250, 0.08); }
.hero-copy { position: relative; z-index: 1; display: grid; gap: 10px; margin-top: 12px; }
.hero-sub { color: var(--text-muted); margin: 0; line-height: 1.7; }

:global(:root[data-ui-theme='editorial']) .hero-kicker {
  background: rgba(140, 79, 34, 0.1);
}

:global(:root[data-ui-theme='editorial']) .home-hero {
  background:
    linear-gradient(145deg, rgba(255, 247, 234, 0.90), rgba(255, 252, 246, 0.68)),
    repeating-linear-gradient(90deg, rgba(140, 79, 34, 0.04) 0, rgba(140, 79, 34, 0.04) 1px, transparent 1px, transparent 22px);
}
</style>
