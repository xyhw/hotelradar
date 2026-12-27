<template>
  <div class="page">
    <!-- 顶部：当前主酒店信息条 + 切换主店弹层（复用 HotelWorkspace / P4 规范） -->
    <div class="card hub-head-card">
      <div class="hub-head">
        <div class="hub-title-wrap" @click="claimedHotels.length > 1 && (showPicker = true)">
          <div class="hub-hotel-row">
            <span class="hub-hotel-name">{{ currentHotel?.name || '竞争圈' }}</span>
            <span v-if="claimedHotels.length > 1" class="switch-badge">切换主店 ▾</span>
          </div>
          <div class="hub-sub">收益盯盘 · 价格与库存对比 · 调价动作追踪</div>
        </div>
        <van-button size="small" plain round :to="`/circle/manage?h=${encodeURIComponent(currentHotelId)}`">管理竞对</van-button>
      </div>
    </div>

    <!-- 加载骨架 -->
    <div v-if="loading" class="card"><van-skeleton title :row="4" /></div>

    <!-- 未认领 → 引导 -->
    <div v-else-if="!claimedHotels.length" class="card">
      <div class="empty-guide">
        <div class="empty-icon">⚔️</div>
        <div class="empty-title">先添加你的酒店</div>
        <div class="empty-desc">添加我的酒店后可配置竞争圈；携程酒店请在「管理竞对」中逐家添加</div>
        <van-button type="primary" round to="/search">添加我的酒店</van-button>
      </div>
    </div>

    <!-- 主体区域：以当前主酒店为中心的竞争圈 -->
    <template v-else>
      <!-- 1. 核心收益概览列表卡片 -->
      <div class="card">
        <div class="section-title-row">
          <div class="section-title">竞争圈概览</div>
          <span class="count-tag" v-if="hasCompetitors">共 {{ competitorOverviewItems.length }} 家对标店</span>
        </div>

        <!-- 暂无竞对时，在卡片内引导，不阻断主店切换 -->
        <div v-if="!hasCompetitors" class="no-comp-box">
          <div class="no-comp-title">{{ hasConfiguredCompetitors ? '竞争圈已配置，等待采集数据' : '本店暂无默认对标酒店' }}</div>
          <div class="no-comp-desc">
            {{ hasConfiguredCompetitors
              ? `已选 ${configuredCompetitors.length} 家对标酒店，首次采集完成后这里会展示价格与库存对比。`
              : '你可以点击右上角「管理竞对」从周边搜索或勾选加入竞争圈。' }}
          </div>
          <van-button size="small" type="primary" plain round :to="`/circle/manage?h=${encodeURIComponent(currentHotelId)}`">
            {{ hasConfiguredCompetitors ? '管理竞对' : '+ 添加竞对酒店' }}
          </van-button>
        </div>

        <div v-if="pendingCompetitors.length" class="pending-competitors">
          <div v-for="hotel in pendingCompetitors" :key="hotel.hotelId" class="pending-competitor">
            <button type="button" class="pending-name" @click="goDetail(String(hotel.hotelId))">{{ hotel.name || hotel.hotelName || hotel.hotelId }} <span>查看详情 ›</span></button>
            <span class="pending-actions"><span class="count-tag">已加入 · 等待采集价格</span><button v-if="desktop && isCtrip" type="button" class="pending-collect" :disabled="collectingCompetitorId === String(hotel.hotelId)" @click="collectCompetitor(hotel)">{{ collectingCompetitorId === String(hotel.hotelId) ? '入队中…' : '立即采集' }}</button></span>
          </div>
        </div>

        <!-- 有竞对时渲染收益指标列表 -->
        <CompetitorOverviewList
          v-if="hasCompetitors"
          :items="competitorOverviewItems"
          :my-price="myCurrentPrice"
          @drill="goDetail"
        />
      </div>

      <!-- 2. 价格对比矩阵（详细行，有数据才展示） -->
      <div v-if="hasCompetitors" class="card">
        <div class="section-title">价格对标全景</div>
        <CompetitorMatrix :rows="matrixRows" @drill="goDetail" />
      </div>

      <!-- 3. 竞对动态流（调价、售罄等事件） -->
      <div v-if="hasCompetitors && events.length" class="card">
        <div class="section-title">今日竞对调价与库存动态</div>
        <CompetitorEvents :events="events" @drill="goDetail" />
      </div>

      <!-- 4. PRO：溢价模式对比（数据不足显示积累中进度；free 显示升级占位） -->
      <div v-if="hasCompetitors" class="card">
        <div class="section-title">周末溢价模式对比</div>
        <template v-if="weekendPremium">
          <div class="premium-row mine">
            <span class="p-name">我的酒店</span>
            <span class="p-val">{{ premiumText(weekendPremium.mine) }}</span>
          </div>
          <div v-for="row in premiumCompetitorRows" :key="row.hotelId" class="premium-row" @click="goDetail(row.hotelId)">
            <span class="p-name">{{ row.name }}</span>
            <span class="p-val" :class="{ ahead: row.diffPct != null && row.diffPct > 0 }">{{ row.text }}</span>
          </div>
          <div v-if="!weekendPremium.mine?.sufficient" class="premium-note">
            数据积累中·周末样本 {{ weekendPremium.mine?.weekendSamples || 0 }}/8，攒够自动亮出
          </div>
        </template>
        <div v-else class="pro-placeholder">
          <div class="pp-icon">📈</div>
          <div class="pp-title">升级专业版解锁</div>
          <div class="pp-desc">周末溢价模式对比 · 价差走势与周末推演 · 库存对比</div>
        </div>
      </div>

      <!-- 5. PRO：价差走势（取价差最大的一家竞对展示，点击行进下钻页看逐家） -->
      <div v-if="hasCompetitors" class="card">
        <div class="section-title">价差走势与周末推演</div>
        <template v-if="hasGapTrend">
          <GapTrend :gap-trend="biggestGapTrend" />
        </template>
        <div v-else class="pro-placeholder">
          <div class="pp-icon">📉</div>
          <div class="pp-title">升级专业版解锁</div>
          <div class="pp-desc">按当前价差到周末预计被超/反超多少元的推演</div>
        </div>
      </div>

      <!-- 6. PRO：库存/满房率对比 -->
      <div v-if="hasCompetitors && !isCtrip" class="card">
        <div class="section-title">库存/满房率对比</div>
        <template v-if="stockCompare">
          <StockCompare :rows="stockCompare.rows" />
        </template>
        <div v-else class="pro-placeholder">
          <div class="pp-icon">🏠</div>
          <div class="pp-title">升级专业版解锁</div>
          <div class="pp-desc">各家满房率对比 · 竞对满房而我低价的机会提示</div>
        </div>
      </div>
    </template>

    <!-- 多店切换弹层：复用 P4 底部弹层选择器范式 -->
    <van-popup v-model:show="showPicker" position="bottom" round teleport="body" :style="{ maxHeight: '64%' }">
      <div class="hotel-picker">
        <div class="picker-head">
          <div class="picker-title">切换主酒店</div>
          <button class="picker-close" type="button" @click="showPicker = false">关闭</button>
        </div>
        <button
          v-for="hotel in claimedHotels"
          :key="hotel.hotelId"
          type="button"
          class="picker-row"
          :class="{ selected: String(hotel.hotelId) === currentHotelId }"
          @click="selectHotel(String(hotel.hotelId))"
        >
          <span class="picker-copy">
            <span class="picker-name">{{ hotel.name }}</span>
            <span v-if="hotel.city || hotel.brand" class="picker-meta">{{ [hotel.city, hotel.brand].filter(Boolean).join(' · ') }}</span>
          </span>
          <span v-if="String(hotel.hotelId) === currentHotelId" class="picker-check">✓</span>
        </button>
      </div>
    </van-popup>
  </div>
</template>

<script setup lang="ts">
// 竞争圈页：以当前选中的主酒店为中心，展示收益盯盘概览、对标矩阵与动态
import { computed, onMounted, ref, watch } from 'vue'
import { useRouter } from 'vue-router'
import { showToast } from 'vant'
import { getMonitorList } from '../services/hotels'
import { isDesktopApp, cloudApiBase, saveUploadSettings } from '../services/desktop'
import { getStoredAuthToken, getStoredUserId, saveUserId } from '../../../shared/authToken.mjs'
import http from '../services/http'
import { getCompare, triggerRefresh } from '../services/monitor'
import type { CompareMatrixRow, CompetitorEvent } from '../services/monitor'
import { currentHotelId as globalHotelId, setCurrentHotelId } from '../store/hotelContext'
import CompetitorOverviewList, { type CompetitorRevenueItem } from '../components/CompetitorOverviewList.vue'
import CompetitorMatrix from '../components/CompetitorMatrix.vue'
import CompetitorEvents from '../components/CompetitorEvents.vue'
import GapTrend from '../components/GapTrend.vue'
import StockCompare from '../components/StockCompare.vue'

const router = useRouter()
const loading = ref(true)
const claimedHotels = ref<any[]>([])
const currentHotelId = ref(globalHotelId.value || '')
const showPicker = ref(false)
const compareData = ref<Awaited<ReturnType<typeof getCompare>> | null>(null)
let detailRequestSeq = 0
const desktop = isDesktopApp()
const collectingCompetitorId = ref('')

// 当前选中的主酒店对象
const currentHotel = computed(() => {
  return claimedHotels.value.find((h) => String(h.hotelId) === currentHotelId.value) || claimedHotels.value[0] || null
})

// 矩阵行：来自 compare 接口
const matrixRows = computed<CompareMatrixRow[]>(() => compareData.value?.matrix || [])
const events = computed<CompetitorEvent[]>(() => (compareData.value?.events || []).slice(0, 20))
const hasCompetitors = computed(() => matrixRows.value.some((r) => !r.isMine))
const configuredCompetitors = computed(() => (
  Array.isArray(currentHotel.value?.competitorHotels) ? currentHotel.value.competitorHotels : []
))
const hasConfiguredCompetitors = computed(() => configuredCompetitors.value.length > 0)
const pendingCompetitors = computed(() => configuredCompetitors.value.filter((hotel: any) => !matrixRows.value.some(row => !row.isMine && String(row.hotelId) === String(hotel.hotelId))))
const isCtrip = computed(() => String(currentHotel.value?.providerId || currentHotel.value?.provider || '').toLowerCase() === 'ctrip' || currentHotelId.value.startsWith('ctrip:'))

// 本店今日起步价
const myCurrentPrice = computed<number | null>(() => {
  const mine = matrixRows.value.find(r => r.isMine)
  return mine?.minPrice ?? null
})

// 收益概览列表 items（排除距离，聚焦起步价、价差、售罄率、今日调价频次）
const competitorOverviewItems = computed<CompetitorRevenueItem[]>(() => {
  const compRows = matrixRows.value.filter((r) => !r.isMine)
  const stockMap = new Map((compareData.value?.stockCompare?.rows || []).map(r => [r.hotelId, r.soldOutRate]))
  
  // 统计每家竞对今日的动态/调价事件
  const changeCountMap = new Map<string, { count: number; latestText: string }>()
  for (const ev of events.value) {
    const compId = ev.competitorHotelId
    if (!compId) continue
    const curr = changeCountMap.get(compId) || { count: 0, latestText: '' }
    curr.count += 1
    if (!curr.latestText && ev.summary) {
      curr.latestText = ev.summary
    }
    changeCountMap.set(compId, curr)
  }

  return compRows.map(row => {
    const sRate = stockMap.get(row.hotelId) ?? null
    const changes = changeCountMap.get(row.hotelId)
    return {
      hotelId: row.hotelId,
      hotelName: row.hotelName,
      minPrice: row.minPrice,
      gap: row.gap,
      soldOutRate: sRate,
      changeCountToday: changes?.count ?? 0,
      latestChangeText: changes?.latestText ?? '',
    }
  })
})

// —— M4 PRO 三卡数据 ——
interface PremiumResult { premiumPct: number | null; weekendSamples: number; weekdaySamples: number; sufficient: boolean }
const weekendPremium = computed<any>(() => (compareData.value as any)?.weekendPremium || null)
const stockCompare = computed<any>(() => (compareData.value as any)?.stockCompare || null)
const gapTrends = computed<any>(() => (compareData.value as any)?.gapTrends || null)

function premiumText(p: PremiumResult | null | undefined): string {
  if (!p || p.premiumPct == null) return '数据积累中'
  return `周末溢价 +${p.premiumPct}%`
}
const premiumCompetitorRows = computed(() => {
  const wp = weekendPremium.value
  if (!wp?.competitors) return []
  const nameById = new Map(matrixRows.value.map(r => [r.hotelId, r.hotelName]))
  const myPremium = wp.mine?.premiumPct ?? null
  return Object.entries<any>(wp.competitors).map(([hid, p]) => ({
    hotelId: hid,
    name: nameById.get(hid) || hid,
    text: premiumText(p),
    diffPct: (p?.premiumPct != null && myPremium != null) ? Math.round((p.premiumPct - myPremium) * 10) / 10 : null,
  }))
})

// 价差走势展示
const biggestGapTrend = computed(() => {
  const gt = gapTrends.value
  if (!gt) return null
  let best: { hotelId: string; trend: any } | null = null
  for (const [hid, t] of Object.entries<any>(gt)) {
    const g7 = t?.days7
    if (!g7?.series?.length) continue
    if (!best || Math.abs(g7.latest ?? 0) > Math.abs(best.trend?.latest ?? 0)) best = { hotelId: hid, trend: g7 }
  }
  return best?.trend || null
})
const hasGapTrend = computed(() => biggestGapTrend.value != null)

function goDetail(hotelId: string) {
  router.push({ path: `/circle/competitor/${encodeURIComponent(hotelId)}`, query: { h: currentHotelId.value } })
}

async function collectCompetitor(hotel: any) {
  const hotelId = String(hotel?.hotelId || '')
  const providerHotelId = String(hotel?.providerHotelId || hotelId.replace(/^ctrip:/i, ''))
  if (!/^\d+$/.test(providerHotelId)) {
    showToast('该竞对缺少有效的携程酒店 ID')
    return
  }
  collectingCompetitorId.value = hotelId
  try {
    const userId = getStoredUserId() || String((await http.get('/api/auth/me')).data?._id || '')
    if (userId) saveUserId(userId)
    await saveUploadSettings(cloudApiBase(), getStoredAuthToken() || '', userId)
    await triggerRefresh(hotelId)
    showToast('竞对采集已入队，请保持桌面端运行；携程窗口关闭后自动执行')
  } catch (error: any) {
    showToast(error?.message || '竞对采集入队失败')
  } finally {
    collectingCompetitorId.value = ''
  }
}

function selectHotel(hotelId: string) {
  if (currentHotelId.value === hotelId) {
    showPicker.value = false
    return
  }
  currentHotelId.value = hotelId
  setCurrentHotelId(hotelId)
  showPicker.value = false
  loadCompare(hotelId)
}

// 加载逻辑与 HotelWorkspace 相同范式：requestedHotelId + 请求序号双重竞态防护
async function loadCompare(hotelId: string) {
  if (!hotelId) return
  const requestedHotelId = String(hotelId)
  const requestSeq = ++detailRequestSeq
  compareData.value = null
  try {
    const res = await getCompare(requestedHotelId)
    if (requestSeq !== detailRequestSeq || currentHotelId.value !== requestedHotelId) return
    compareData.value = res
  } catch {
    if (requestSeq !== detailRequestSeq || currentHotelId.value !== requestedHotelId) return
    compareData.value = null
  }
}

// 监听全局 store 主酒店变化（如从首页或我的酒店切换了店）
watch(globalHotelId, (newId) => {
  if (newId && newId !== currentHotelId.value) {
    currentHotelId.value = newId
    loadCompare(newId)
  }
})

onMounted(async () => {
  try {
    const monitors = await getMonitorList('active')
    claimedHotels.value = Array.isArray(monitors) ? monitors : []
    
    // 如果全局已有选中的有效主酒店，沿用；否则取列表第一个
    const hasGlobal = claimedHotels.value.some(h => String(h.hotelId) === globalHotelId.value)
    let validGlobalId = ''
    if (hasGlobal) {
      validGlobalId = globalHotelId.value
    } else if (claimedHotels.value.length) {
      validGlobalId = String(claimedHotels.value[0].hotelId)
    }

    currentHotelId.value = validGlobalId
    if (validGlobalId && validGlobalId !== globalHotelId.value) {
      setCurrentHotelId(validGlobalId)
    }

    if (currentHotelId.value) {
      await loadCompare(currentHotelId.value)
    }
  } catch {
    claimedHotels.value = []
  } finally {
    loading.value = false
  }
})
</script>

<style scoped>
.hub-head-card { margin-bottom: 12px; }
.hub-head { display: flex; justify-content: space-between; align-items: center; gap: 10px; position: relative; z-index: 1; }
.hub-title-wrap { display: grid; gap: 4px; min-width: 0; cursor: pointer; }
.hub-hotel-row { display: flex; align-items: center; gap: 6px; }
.hub-hotel-name { font-size: 17px; font-weight: 700; color: var(--text-strong); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; max-width: 220px; }
.switch-badge { font-size: 11px; color: var(--accent-primary); background: rgba(25, 137, 250, 0.08); padding: 1px 6px; border-radius: 4px; font-weight: 500; }
.hub-sub { font-size: 12px; color: var(--text-muted); }

.section-title-row {
  display: flex;
  justify-content: space-between;
  align-items: center;
  margin-bottom: 12px;
}
.section-title {
  font-size: 15px;
  font-weight: 700;
  color: var(--text-strong);
}
.count-tag {
  font-size: 12px;
  color: var(--text-muted);
}

.pending-competitors { display: grid; gap: 10px; margin-top: 12px; }
.pending-competitor { display: flex; flex-wrap: wrap; justify-content: space-between; align-items: center; gap: 8px; padding: 12px; border: 1px solid var(--surface-border); border-radius: 8px; }
.pending-name { padding: 0; border: 0; color: inherit; background: transparent; text-align: left; font: inherit; cursor: pointer; }
.pending-name span { margin-left: 6px; color: var(--accent-primary); font-size: 12px; }
.pending-actions { display: flex; align-items: center; gap: 10px; }
.pending-collect { padding: 5px 9px; border: 1px solid var(--accent-primary); border-radius: 7px; color: var(--accent-primary); background: #fff; font-size: 12px; cursor: pointer; }
.pending-collect:disabled { opacity: .6; cursor: wait; }

.no-comp-box {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 8px;
  padding: 16px 10px;
  text-align: center;
}
.no-comp-title {
  font-size: 14px;
  font-weight: 600;
  color: var(--text-strong);
}
.no-comp-desc {
  font-size: 12px;
  color: var(--text-muted);
  max-width: 260px;
  line-height: 1.5;
}

.empty-guide { display: grid; gap: 10px; justify-items: center; text-align: center; padding: 18px 12px; }
.empty-icon { font-size: 34px; }
.empty-title { font-size: 16px; font-weight: 700; color: var(--text-strong); }
.empty-desc { font-size: 13px; color: var(--text-muted); line-height: 1.6; }

/* 切换弹层样式 */
.hotel-picker { padding: 8px 16px calc(18px + env(safe-area-inset-bottom)); overflow-y: auto; }
.picker-head {
  display: flex;
  justify-content: space-between;
  align-items: center;
  padding: 8px 0 12px;
  border-bottom: 1px solid var(--surface-border, #f0f0f0);
}
.picker-title { color: var(--text-strong); font-size: 16px; font-weight: 700; }
.picker-close { padding: 6px; border: 0; background: transparent; color: var(--accent-primary); font-size: 14px; }
.picker-row {
  width: 100%;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 12px 10px;
  margin: 6px 0;
  border: 1px solid transparent;
  border-radius: 8px;
  background: var(--surface-card, #ffffff);
  text-align: left;
}
.picker-row.selected { background: rgba(25, 137, 250, 0.08); }
.picker-copy { display: grid; gap: 4px; min-width: 0; }
.picker-name { color: var(--text-strong); font-size: 14px; font-weight: 700; }
.picker-meta { color: var(--text-muted); font-size: 12px; }
.picker-check { color: var(--accent-primary); font-size: 18px; }

/* PRO 卡片 */
.pro-placeholder { text-align: center; padding: 16px; background: rgba(0,0,0,0.02); border-radius: 8px; }
.pp-icon { font-size: 24px; margin-bottom: 4px; }
.pp-title { font-size: 14px; font-weight: 600; color: var(--text-strong); }
.pp-desc { font-size: 12px; color: var(--text-muted); margin-top: 2px; }

.premium-row { display: flex; justify-content: space-between; padding: 8px 0; border-bottom: 1px dashed var(--surface-border); font-size: 13px; }
.premium-row.mine { font-weight: 700; border-bottom: 1px solid var(--surface-border); }
.p-val.ahead { color: #cf1322; }
.premium-note { font-size: 11px; color: var(--text-muted); margin-top: 6px; }
</style>
