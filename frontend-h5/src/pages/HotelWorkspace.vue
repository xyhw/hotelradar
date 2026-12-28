<template>
  <div class="page">
    <!-- 主数据加载失败：显式重试 -->
    <div v-if="!loading && loadError" class="card">
      <div class="claim-title">我的酒店加载失败</div>
      <div class="claim-sub">{{ loadError }}</div>
      <van-button type="primary" block @click="load">重新加载</van-button>
    </div>

    <!-- 未认领 → 引导 -->
    <template v-else-if="!loading && !claimedHotels.length">
      <div class="card">
        <div class="claim-title">还没有添加酒店</div>
        <div class="claim-sub">添加酒店后，这里会展示你的酒店价格、历史走势与竞争圈速览。</div>
        <van-button type="primary" block @click="router.push('/search')">添加我的酒店</van-button>
      </div>
    </template>

    <template v-else>
      <!-- 顶部：酒店卡片 + 多店切换器 -->
      <div class="card header-card">
        <HotelHeaderCard
          :hotel-name="currentHotel?.name || '我的酒店'"
          :hotel-meta="hotelMeta(currentHotel)"
          :min-price="currentPrice"
          :trend-pct="currentTrendPct"
          :fresh-text="freshText"
          :multi-hotel="claimedHotels.length > 0"
          :switch-label="claimedHotels.length > 1 ? '切换酒店' : '管理酒店'"
          @switch="showPicker = true"
        />
      </div>

      <van-tabs v-model:active="activeTab" class="workspace-tabs" sticky>
        <!-- Tab1 概览：本店紧凑房型列表 + 竞争圈速览 -->
        <van-tab title="概览">
          <div class="tab-body">
            <!-- AI 建议卡：首屏秒开（读缓存/规则版），可主动触发实时分析 -->
            <div class="card advice-card" v-if="adviceCard">
              <div class="section-head-row">
                <div class="section-title">
                  {{ adviceCard.isAi ? '🤖 AI 收益分析' : '📊 今日经营看板' }}
                </div>
                <van-button
                  size="mini"
                  plain
                  type="primary"
                  :loading="liveAdviceLoading"
                  @click="runLiveAdvice"
                >{{ liveAdviceLoading ? '分析中…' : '⚡ 实时分析' }}</van-button>
              </div>

              <div v-if="liveAdviceLoading" class="advice-progress">
                正在结合最新竞对数据深度分析，AI 排队可能需要 1~3 分钟，请稍候…
              </div>

              <div class="advice-basis">
                <span class="basis-pill" :class="{ live: adviceCard.isAi }">
                  {{ adviceCard.isAi ? 'AI 生成' : '规则建议' }}
                </span>
                <span class="basis-text">{{ adviceCard.basisText }}</span>
              </div>

              <div class="advice-summary">{{ adviceCard.summary }}</div>

              <div v-if="adviceCard.steps.length" class="advice-steps">
                <div v-for="(st, i) in adviceCard.steps" :key="i" class="advice-step">
                  <span class="step-idx">{{ ['①','②','③','④','⑤'][i] || (i + 1) }}</span>
                  <span class="step-text">
                    <b>{{ st.room }}</b>
                    <template v-if="st.targetPrice"> → ¥{{ st.targetPrice }}</template>
                    <template v-if="st.condition"><i class="step-cond">（{{ st.condition }}）</i></template>
                  </span>
                </div>
              </div>

              <div v-if="adviceCard.action && !adviceCard.steps.length" class="advice-action">
                {{ adviceCard.action }}
              </div>

              <div v-if="adviceCard.watch" class="advice-watch">👀 观察哨：{{ adviceCard.watch }}</div>
            </div>

            <div class="card">
              <div class="section-head-row">
                <div class="section-title">本店房型与价格</div>
                <div class="quick-actions">
                  <span class="fresh-hint">{{ freshText }}</span>
                  <van-button size="mini" plain type="primary" :loading="scraping" @click="rescrapeNow">立即采集</van-button>
                </div>
              </div>
              <div v-if="loading" class="section-body"><van-skeleton title :row="3" /></div>
              <van-empty v-else-if="!roomRows.length" description="当前暂无房型数据，请等待采集完成" />
              <div v-else class="compact-room-list">
                <div v-for="row in roomRows" :key="row.name" class="compact-room-row">
                  <div class="room-left">
                    <span class="room-name">{{ row.name }}</span>
                  </div>
                  <div class="room-mid">
                    <svg width="64" height="18" viewBox="0 0 92 26" class="mini-spark">
                      <polyline :points="sparkline(row.trend)" fill="none" stroke="#1989fa" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" />
                    </svg>
                  </div>
                  <div class="room-right">
                    <span class="price-text">¥{{ row.minPrice ?? '-' }}</span>
                    <!-- B4.2：免费版用锁图标占位（位置即原库存 tag 位，语义=功能被锁；点击 toast 引导升级） -->
                    <van-icon
                      v-if="!canSeeStock"
                      name="lock"
                      class="stock-lock-icon"
                      @click="toastStockUpgrade"
                    />
                  </div>
                </div>
              </div>
            </div>

            <!-- 竞争圈速览（复用 CompetitorStrip，点击进入竞争圈模块） -->
            <div class="card">
              <CompetitorStrip
                :competitors="currentNearby"
                :my-price="currentPrice"
                @manage="router.push('/circle')"
              />
            </div>
          </div>
        </van-tab>

        <!-- Tab2 历史：走势图 + 每日采集概览 -->
        <van-tab title="历史">
          <div class="tab-body">
            <!-- 卡片1：价格走势（近7天，按天聚合） -->
            <div class="card">
              <div class="section-head-row">
                <div class="section-title">价格走势（近 7 天）</div>
                <span class="fresh-hint">取当日最后采集价</span>
              </div>
              <div v-if="historyLoading" class="section-body"><van-skeleton title :row="4" /></div>
              <HistoryTrend v-else :records="dailyRecords" />
            </div>

            <!-- 卡片2：每日采集概览（按天聚合紧凑行，支持展开单日流水） -->
            <div class="card">
              <div class="section-head-row">
                <div class="section-title">每日采集概览</div>
                <span class="fresh-hint">点击展开当日流水</span>
              </div>
              <div v-if="historyLoading" class="section-body"><van-skeleton title :row="4" /></div>
              <van-empty v-else-if="!dailyRecords.length" description="暂无历史采集记录" />
              <div v-else class="daily-history-list">
                <div v-for="d in dailyRecords" :key="d.date" class="daily-item">
                  <!-- 每日聚合行 -->
                  <div class="daily-row" @click="toggleExpand(d.date)">
                    <div class="daily-left">
                      <div class="daily-date">
                        {{ formatDayLabel(d.date) }}
                        <span class="daily-caret">{{ expandedDate === d.date ? '▴' : '▾' }}</span>
                      </div>
                      <div class="daily-sub">共采集 {{ d.scrapes.length }} 次</div>
                    </div>
                    <div class="daily-mid">
                      <div class="daily-price">
                        <span class="price-val">¥{{ d.latestPrice ?? '-' }}</span>
                        <span v-if="d.priceDiffText" class="price-diff" :class="{ up: d.priceDiff > 0, down: d.priceDiff < 0 }">
                          {{ d.priceDiffText }}
                        </span>
                        <span v-else class="price-diff flat">全天平价</span>
                      </div>
                    </div>
                    <div class="daily-right">
                      <template v-if="canSeeStock">
                        <span v-if="d.maxSoldOutRate > 0" class="risk-badge" :class="{ hot: d.maxSoldOutRate >= 80 }">
                          峰值售罄 {{ d.maxSoldOutRate }}%
                        </span>
                        <span v-else class="ok-badge">库存宽松</span>
                      </template>
                      <!-- B4.2：免费版售罄率被裁剪，不显示假「库存宽松」→ 带语义占位 -->
                      <span v-else class="stock-tag stock-lock" @click="router.push('/orders')">库存 · 专业版</span>
                    </div>
                  </div>

                  <!-- 展开后的当日流水 -->
                  <div v-if="expandedDate === d.date" class="daily-expand-box">
                    <div class="expand-title">{{ d.date }} 采集流水（{{ d.scrapes.length }} 次）</div>
                    <div v-for="(s, idx) in d.scrapes" :key="idx" class="scrape-record-row">
                      <span class="scrape-time">{{ s.time }}</span>
                      <span class="scrape-price">¥{{ s.minPrice ?? '-' }}</span>
                      <span v-if="canSeeStock" class="scrape-stock" :class="{ hot: s.soldOutRate >= 80 }">
                        售罄率 {{ s.soldOutRate ?? 0 }}%
                      </span>
                      <!-- B4：免费版售罄率被裁剪，不显示假 0% → 升级占位 -->
                      <span v-else class="scrape-stock stock-lock" @click="router.push('/orders')">售罄率 · 专业版</span>
                    </div>
                  </div>
                </div>
              </div>
            </div>
          </div>
        </van-tab>
      </van-tabs>

      <!-- 多店选择弹层：复用 P4 底部弹层选择器范式 -->
      <van-popup v-model:show="showPicker" position="bottom" round teleport="body" :style="{ maxHeight: '64%' }">
        <div class="hotel-picker">
          <div class="picker-head">
            <div class="picker-title">{{ claimedHotels.length > 1 ? '选择我的酒店' : '我的酒店' }}</div>
            <button class="picker-close" type="button" @click="showPicker = false">关闭</button>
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
// 我的酒店页：MonitorList + HotelDetail 合并瘦身（两 Tab：概览/历史）
// 数据获取：与 Home.vue 相同的接口与竞态防护范式
import { computed, onMounted, ref, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { showConfirmDialog, showToast } from 'vant'
import { getMonitorList, removeMonitor } from '../services/hotels'
import { providerLabel } from '../utils/providers'
import { getMonitorDetail, getMonitorStatus, getHistory, triggerRefresh, getLatestJob, requestLiveAdvice } from '../services/monitor'
import { currentHotelId as globalHotelId, setCurrentHotelId } from '../store/hotelContext'
import HotelHeaderCard from '../components/HotelHeaderCard.vue'
import HistoryTrend from '../components/HistoryTrend.vue'
import CompetitorStrip from '../components/CompetitorStrip.vue'
import { resolveHotelContext } from '../utils/hotelNavigation.mjs'

const route = useRoute()
const router = useRouter()

const loading = ref(true)
const loadError = ref('')
const scraping = ref(false)
const claimedHotels = ref<any[]>([])
const monitorStatuses = ref<any[]>([])
const currentHotelId = ref('')
const showPicker = ref(false)
const activeTab = ref(0)

// 当前酒店详情（today：latestRooms + nearby + entitlement）
const currentDetail = ref<any>(null)
let detailRequestSeq = 0

// 历史 Tab 数据（getHistory 近 7 天记录，按需懒加载）
const historyRecords = ref<any[]>([])
const historyLoading = ref(false)
const expandedDate = ref<string>('')
let historyLoadedHotelId = ''
let historyRequestSeq = 0

// 按天聚合历史数据（解决多流水重复、走势毛刺、售罄盲区问题）
interface DailyScrapeItem {
  time: string
  minPrice: number | null
  soldOutRate: number | null
}

interface DailyRecord {
  date: string
  latestPrice: number | null
  firstPrice: number | null
  priceDiff: number
  priceDiffText: string
  maxSoldOutRate: number
  scrapes: DailyScrapeItem[]
  minPrice: number | null // 给 HistoryTrend.vue 消费
}

const dailyRecords = computed<DailyRecord[]>(() => {
  if (!historyRecords.value.length) return []
  const group = new Map<string, any[]>()
  for (const r of historyRecords.value) {
    const d = String(r.date || '')
    if (!d) continue
    if (!group.has(d)) group.set(d, [])
    group.get(d)!.push(r)
  }

  const result: DailyRecord[] = []
  for (const [date, list] of group.entries()) {
    // 列表按时间降序（最新采集在前）
    const scrapes: DailyScrapeItem[] = list.map((item) => {
      let time = '--:--'
      if (item.scrapedAt) {
        try {
          const t = new Date(item.scrapedAt)
          if (!Number.isNaN(t.getTime())) {
            time = `${String(t.getHours()).padStart(2, '0')}:${String(t.getMinutes()).padStart(2, '0')}`
          }
        } catch {}
      }
      return {
        time,
        minPrice: Number(item.minPrice) > 0 ? Number(item.minPrice) : null,
        soldOutRate: Number.isFinite(Number(item.soldOutRate)) ? Number(item.soldOutRate) : null,
      }
    })

    const latest = scrapes[0]
    const oldest = scrapes[scrapes.length - 1]
    const latestPrice = latest?.minPrice ?? null
    const firstPrice = oldest?.minPrice ?? null
    let priceDiff = 0
    let priceDiffText = ''
    if (latestPrice != null && firstPrice != null && latestPrice !== firstPrice) {
      priceDiff = latestPrice - firstPrice
      priceDiffText = priceDiff > 0 ? `+¥${priceDiff} ↑` : `-¥${Math.abs(priceDiff)} ↓`
    }

    const rates = scrapes.map((s) => Number(s.soldOutRate) || 0)
    const maxSoldOutRate = rates.length ? Math.max(...rates) : 0

    result.push({
      date,
      latestPrice,
      firstPrice,
      priceDiff,
      priceDiffText,
      maxSoldOutRate,
      scrapes,
      minPrice: latestPrice, // 传递给走势图
    })
  }

  // 保证日期按降序（今天在前）
  return result.sort((a, b) => b.date.localeCompare(a.date))
})

function toggleExpand(date: string) {
  expandedDate.value = expandedDate.value === date ? '' : date
}

function formatDayLabel(dateStr: string) {
  if (!dateStr) return ''
  const today = new Date().toISOString().slice(0, 10)
  const yesterday = new Date(Date.now() - 86400000).toISOString().slice(0, 10)
  const shortDate = dateStr.slice(5) // MM-DD
  if (dateStr === today) return `${shortDate} (今天)`
  if (dateStr === yesterday) return `${shortDate} (昨天)`
  return shortDate
}

const currentHotel = computed(() => (
  claimedHotels.value.find((h) => String(h.hotelId) === currentHotelId.value) || claimedHotels.value[0] || null
))

const currentStatus = computed(() => {
  const row = monitorStatuses.value.find((s) => String(s.hotelId) === currentHotelId.value)
  return row || { lastScrape: null, hasToday: false, sparkline: [] }
})

// 本店今日最低价：latestRooms 全房型最低
const currentPrice = computed(() => {
  const rooms = currentDetail.value?.latestRooms || []
  const prices = rooms.map((r: any) => Number(r.minPrice)).filter((v: number) => v > 0)
  return prices.length ? Math.min(...prices) : null
})

// 趋势：sparkline 最近两点对比（前值>0 才可比，与 HotelCockpitCard 范式一致）
const currentTrendPct = computed(() => {
  const sp = (currentStatus.value.sparkline || []).filter((v: number) => Number.isFinite(v) && v > 0)
  if (sp.length < 2) return null
  const prev = sp[sp.length - 2]
  const curr = sp[sp.length - 1]
  return prev > 0 ? Math.round(((curr - prev) / prev) * 1000) / 10 : null
})

// 数据新鲜度：相对时间文案
const freshText = computed(() => {
  if (!currentStatus.value?.lastScrape) return '尚未采集'
  const ts = new Date(currentStatus.value.lastScrape).getTime()
  if (Number.isNaN(ts)) return '尚未采集'
  const diffMin = Math.max(1, Math.round((Date.now() - ts) / 60000))
  if (diffMin < 60) return `${diffMin} 分钟前采集`
  if (diffMin < 60 * 24) return `${Math.round(diffMin / 60)} 小时前采集`
  return `${Math.round(diffMin / 60 / 24)} 天前采集`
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

const canSeeStock = computed(() => currentDetail.value?.entitlement?.stockFieldVisible !== false)

// 本店房型指标行（today 视图：价格 + 库存 + 趋势 sparkline）
const roomRows = computed(() => {
  const rows = Array.isArray(currentDetail.value?.latestRooms) ? currentDetail.value.latestRooms : []
  const trendMap = new Map<string, any[]>()
  for (const t of currentDetail.value?.roomTrends || []) {
    trendMap.set(t.name, Array.isArray(t.points) ? t.points : [])
  }
  return rows.map((r: any) => ({
    name: r.name || '未命名房型',
    minPrice: Number(r.minPrice) > 0 ? Number(r.minPrice) : null,
    stock: r.stock,
    status: r.status,
    trend: trendMap.get(r.name || '未命名房型') || [],
  }))
})

function hotelMeta(hotel: any) {
  const location = String(hotel?.city || hotel?.brand || '').trim()
  return [providerLabel(hotel?.providerId), location].filter(Boolean).join(' · ')
}

// 房型趋势 sparkline（照搬 HotelDetail.vue 既有实现）
function sparkline(points: any[]) {
  const prices = points.map((p: any) => Number(p.price)).filter((v: number) => Number.isFinite(v) && v > 0)
  const w = 92
  const h = 26
  if (!prices.length) return `1,${h - 2} ${w - 1},${h - 2}`
  const min = Math.min(...prices)
  const max = Math.max(...prices)
  const span = max - min || 1
  return prices.map((v: number, i: number) => {
    const x = prices.length === 1 ? w / 2 : (i * (w - 4)) / (prices.length - 1) + 2
    const y = h - 3 - ((v - min) / span) * (h - 8)
    return `${x},${y}`
  }).join(' ')
}

// ---- 多店切换 ----
function selectHotel(id: string) {
  showPicker.value = false
  if (currentHotelId.value === id) return
  if (route.query.h) {
    router.replace({ path: '/hotel', query: { ...route.query, h: id } })
    return
  }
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
    showPicker.value = false
    await load()
    showToast('酒店已移除')
  } catch (e: any) {
    showToast(e.message || '移除失败')
  }
}

function setWorkspaceHotel(id: string) {
  if (currentHotelId.value === id) return
  currentHotelId.value = id
  liveAdvice.value = null // 切店清空实时结果，避免张冠李戴
  currentDetail.value = null
  // 历史数据随酒店切换失效，重置懒加载标记
  historyLoadedHotelId = ''
  historyRecords.value = []
  expandedDate.value = ''
  historyRequestSeq++
  historyLoading.value = false
}

function switchHotel(id: string) {
  if (currentHotelId.value === id) return
  setWorkspaceHotel(id)
  setCurrentHotelId(id)
  loadCurrentDetail(id)
  if (activeTab.value === 1) loadHistory(id)
}

// —— AI 建议卡（2026-10-31）——
// 首屏直接展示 detail 里已算好的 rangeAdvice（毫秒级，绝不阻塞）；
// 「⚡ 实时分析」才现场跑完整引擎链，结果覆盖展示（liveAdvice）。
const liveAdvice = ref<any>(null)
const liveAdviceLoading = ref(false)

function formatBasisTime(iso?: string | null) {
  if (!iso) return '基于近期综合数据'
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return '基于近期综合数据'
  const pad = (n: number) => String(n).padStart(2, '0')
  return `基于 ${d.getMonth() + 1}月${d.getDate()}日 ${pad(d.getHours())}:${pad(d.getMinutes())} 采集数据`
}

const adviceCard = computed(() => {
  const live = liveAdvice.value
  const base = live?.rangeAdvice || currentDetail.value?.rangeAdvice
  if (!base) return null
  const meta = live?.meta || {}
  // AI 版判定：llmMeta.used 为真才算 AI 生成；否则是规则版兜底（绝不冒充）
  const isAi = base?.llmMeta?.used === true
  const steps = Array.isArray(base?.actionData?.steps) ? base.actionData.steps : []
  return {
    isAi,
    summary: base?.summary || '',
    action: base?.action || '',
    steps,
    watch: base?.actionData?.watch || '',
    basisText: (() => {
      if (meta.dataSourceText) return meta.dataSourceText
      const fb = currentDetail.value?.dataFallbackFrom
      if (fb) {
        const [y, m, d] = String(fb).split('-')
        return `今日尚未采集，展示 ${Number(m)}月${Number(d)}日 数据`
      }
      return formatBasisTime(currentDetail.value?.selectedSlot)
    })(),
  }
})

async function runLiveAdvice() {
  const hotelId = currentHotelId.value
  if (!hotelId || liveAdviceLoading.value) return
  liveAdviceLoading.value = true
  try {
    const res = await requestLiveAdvice(String(hotelId), 'today')
    if (currentHotelId.value !== hotelId) return
    if (res?.ok) {
      liveAdvice.value = res
      const used = res?.rangeAdvice?.llmMeta?.used === true
      showToast(used ? '实时分析完成' : 'AI 暂不可用，已展示规则建议')
    } else {
      showToast('实时分析失败，请稍后再试')
    }
  } catch (e: any) {
    if (currentHotelId.value === hotelId) showToast(e?.message || '实时分析失败')
  } finally {
    liveAdviceLoading.value = false
  }
}

// 拉当前酒店的今日详情（房型 + 竞争圈），detailRequestSeq + requestedHotelId 双重竞态防护 —— 照搬 Home.vue 模式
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

// 历史 Tab 懒加载：getHistory 近 7 天（请求序号防竞态）
async function loadHistory(hotelId: string) {
  if (!hotelId || historyLoadedHotelId === String(hotelId)) return
  const requestSeq = ++historyRequestSeq
  historyLoading.value = true
  try {
    const records = await getHistory(hotelId, 7)
    if (requestSeq !== historyRequestSeq || currentHotelId.value !== String(hotelId)) return
    historyRecords.value = Array.isArray(records) ? records : []
    historyLoadedHotelId = String(hotelId)
  } catch {
    if (requestSeq !== historyRequestSeq || currentHotelId.value !== String(hotelId)) return
    historyRecords.value = []
  } finally {
    if (requestSeq === historyRequestSeq) historyLoading.value = false
  }
}

// 切到历史 Tab 时按需加载
watch(activeTab, (tab) => {
  if (tab === 1 && currentHotelId.value) loadHistory(currentHotelId.value)
})

// ---- 立即采集 ----
let jobPollTimer: any = null

// B4.2：免费版库存锁图标点击引导（语义明确：什么被锁 + 如何解锁）
function toastStockUpgrade() {
  showToast('库存与售罄状态为专业版权益，升级专业版可解锁')
}

async function rescrapeNow() {
  if (!currentHotelId.value || scraping.value) return
  scraping.value = true
  try {
    const res = await triggerRefresh(currentHotelId.value)
    // B4：后端返回当日配额，弹窗体现剩余次数（免费版 5 次/日可见）
    const q = (res as any)?.quota
    const remainText = q && q.remaining != null && q.limit > 0 ? `，今日还剩 ${q.remaining}/${q.limit} 次` : ''
    showToast((res.message || '已触发立即采集') + remainText)
    startJobPolling()
  } catch (e: any) {
    showToast(e.message || '触发失败')
  } finally {
    scraping.value = false
  }
}

function startJobPolling() {
  if (jobPollTimer) clearInterval(jobPollTimer)
  jobPollTimer = setInterval(async () => {
    try {
      const job = await getLatestJob(currentHotelId.value)
      const s = job?.status
      if (s && s !== 'queued' && s !== 'running' && jobPollTimer) {
        clearInterval(jobPollTimer)
        jobPollTimer = null
        if (s === 'success') {
          await loadCurrentDetail(currentHotelId.value)
          historyLoadedHotelId = ''
          if (activeTab.value === 1) loadHistory(currentHotelId.value)
        }
      }
    } catch {
      /* 轮询失败静默，下轮重试 */
    }
  }, 3000)
}

// ---- 加载 ----
const load = async () => {
  loading.value = true
  loadError.value = ''
  try {
    const monitors = await getMonitorList('active')
    claimedHotels.value = Array.isArray(monitors) ? monitors : []
    
    const targetId = resolveWorkspaceHotel(route.query.h)
    setWorkspaceHotel(targetId)
    setCurrentHotelId(targetId)
    if (!targetId) {
      currentDetail.value = null
      monitorStatuses.value = []
      historyRecords.value = []
      historyLoadedHotelId = ''
      expandedDate.value = ''
      return
    }

    if (claimedHotels.value.length) {
      const statuses = await getMonitorStatus({ status: 'active', includeTrend: true }).catch(() => [])
      monitorStatuses.value = Array.isArray(statuses) ? statuses : []
      await loadCurrentDetail(currentHotelId.value)
      if (activeTab.value === 1) loadHistory(currentHotelId.value)
    }
  } catch (e: any) {
    loadError.value = e.message || '请检查网络后重试'
    showToast(loadError.value)
  } finally {
    loading.value = false
  }
}

function resolveWorkspaceHotel(queryHotelId: unknown) {
  const requestedHotelId = typeof queryHotelId === 'string' ? queryHotelId : ''
  const validatedId = resolveHotelContext(claimedHotels.value, requestedHotelId, globalHotelId.value)
  if (requestedHotelId && !validatedId) showToast('该门店不在你的监控列表，请重新选择')
  return validatedId || resolveHotelContext(claimedHotels.value, '', globalHotelId.value)
}

onMounted(load)

watch(() => route.query.h, (hotelId) => {
  if (route.name !== 'HotelWorkspace' || !claimedHotels.value.length) return
  const nextId = resolveWorkspaceHotel(hotelId)
  if (nextId) switchHotel(nextId)
})
</script>

<style scoped>
.claim-title { font-size: 17px; font-weight: 700; color: var(--text-strong); }
.claim-sub { font-size: 13px; color: var(--text-muted); line-height: 1.6; margin: 8px 0 12px; }
.header-card { margin-bottom: 8px; }
.workspace-tabs { position: relative; z-index: 1; }
/* 移除左右双重 padding，保证卡片与上方 header-card 完全 100% 等宽对齐 */
.tab-body { padding: 10px 0 0; display: grid; gap: 10px; }
.section-head-row {
  display: flex;
  justify-content: space-between;
  align-items: center;
  margin-bottom: 8px;
}
.section-title { font-size: 15px; font-weight: 700; color: var(--text-strong); }
.quick-actions { display: flex; align-items: center; gap: 8px; }
.fresh-hint { font-size: 11px; color: var(--text-muted); }
.section-body { padding: 4px 0; }

/* 紧凑型房型表格 */
.compact-room-list {
  display: flex;
  flex-direction: column;
}
.compact-room-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 7px 2px;
  border-bottom: 1px dashed var(--surface-border, #f0f0f0);
}
.compact-room-row:last-child { border-bottom: none; }
.room-left { flex: 1; min-width: 0; }
.room-name {
  font-size: 13px;
  font-weight: 500;
  color: var(--text-strong);
  display: block;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.room-mid { flex-shrink: 0; display: flex; align-items: center; }
.mini-spark { display: block; opacity: 0.85; }
.room-right {
  flex-shrink: 0;
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 82px;
  justify-content: flex-end;
}
.price-text { font-size: 14px; font-weight: 700; color: var(--text-strong); }
.stock-tag {
  font-size: 11px;
  padding: 1px 5px;
  border-radius: 4px;
  background: #f5f5f5;
  color: var(--text-muted);
}
.stock-tag.soldout {
  background: #fff1f0;
  color: #cf1322;
}
/* B4 免费版库存升级占位 */
.stock-lock {
  color: #fa8c16 !important;
  border: 1px solid #fa8c16 !important;
  background: transparent !important;
  cursor: pointer;
  white-space: nowrap;
}
/* B4.2 房型行免费版锁图标占位（替代文字 tag，不挤占价格布局，点击 toast 引导） */
.stock-lock-icon {
  font-size: 13px;
  color: #fa8c16;
  cursor: pointer;
}

/* 紧凑型历史聚合列表与展开流水 */
.daily-history-list { display: flex; flex-direction: column; }
.daily-item { border-bottom: 1px solid var(--surface-border, #f2f3f5); }
.daily-item:last-child { border-bottom: none; }
.daily-row {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 8px;
  padding: 10px 2px;
  cursor: pointer;
}
.daily-left { flex: 1.1; min-width: 0; }
.daily-date {
  font-size: 14px;
  font-weight: 600;
  color: var(--text-strong);
  display: flex;
  align-items: center;
  gap: 4px;
}
.daily-caret { font-size: 11px; color: var(--accent-primary, #1989fa); }
.daily-sub { font-size: 11px; color: var(--text-muted); margin-top: 2px; }

.daily-mid { flex: 1; text-align: right; }
.daily-price { display: flex; flex-direction: column; align-items: flex-end; }
.price-val { font-size: 15px; font-weight: 700; color: var(--text-strong); }
.price-diff { font-size: 11px; font-weight: 600; }
.price-diff.up { color: #cf1322; }
.price-diff.down { color: #389e0d; }
.price-diff.flat { color: var(--text-muted); font-weight: 400; }

.daily-right { flex-shrink: 0; min-width: 78px; text-align: right; }
.risk-badge {
  display: inline-block;
  font-size: 11px;
  font-weight: 600;
  padding: 2px 6px;
  border-radius: 4px;
  background: #fff7e6;
  color: #d46b08;
}
.risk-badge.hot {
  background: #fff1f0;
  color: #cf1322;
}
.ok-badge {
  display: inline-block;
  font-size: 11px;
  padding: 2px 6px;
  border-radius: 4px;
  background: #f5f5f5;
  color: var(--text-muted);
}

.daily-expand-box {
  background: rgba(25, 137, 250, 0.04);
  border-left: 3px solid var(--accent-primary, #1989fa);
  border-radius: 0 6px 6px 0;
  padding: 8px 10px;
  margin: 2px 0 8px;
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.expand-title {
  font-size: 11px;
  font-weight: 600;
  color: var(--accent-primary, #1989fa);
  margin-bottom: 2px;
}
.scrape-record-row {
  display: flex;
  justify-content: space-between;
  align-items: center;
  font-size: 12px;
  color: var(--text-strong);
  padding: 3px 0;
  border-bottom: 1px dashed rgba(0, 0, 0, 0.06);
}
.scrape-record-row:last-child { border-bottom: none; }
.scrape-time { color: var(--text-muted); font-family: monospace; width: 44px; }
.scrape-price { font-weight: 600; }
.scrape-stock { color: var(--text-muted); font-size: 11px; }
.scrape-stock.hot { color: #cf1322; font-weight: 600; }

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

.advice-card { border-left: 3px solid #2f54eb; }
.advice-progress { margin: 8px 0; padding: 8px 10px; border-radius: 8px; background: #f0f5ff; color: #2f54eb; font-size: 12px; line-height: 1.6; }
.advice-basis { display: flex; align-items: center; gap: 8px; margin: 6px 0 10px; }
.basis-pill { font-size: 11px; padding: 2px 8px; border-radius: 10px; background: #f2f3f5; color: #666; }
.basis-pill.live { background: #e8f5e9; color: #1b7a3d; }
.basis-text { font-size: 11px; color: #98a2b3; }
.advice-summary { font-size: 14px; font-weight: 600; line-height: 1.6; color: #1f2d3d; margin-bottom: 10px; }
.advice-steps { display: flex; flex-direction: column; gap: 6px; }
.advice-step { display: flex; gap: 6px; font-size: 13px; line-height: 1.6; }
.step-idx { color: #2f54eb; font-weight: 700; }
.step-cond { color: #98a2b3; font-style: normal; }
.advice-action { font-size: 13px; line-height: 1.7; color: #444; }
.advice-watch { margin-top: 10px; padding-top: 8px; border-top: 1px dashed #e4e7ec; font-size: 12px; color: #7a5c00; background: #fffbe6; padding: 8px; border-radius: 6px; }

@media (max-width: 380px) {
  .tab-body { gap: 8px; }
  .card { padding: 12px; }
  .section-head-row { align-items: flex-start; gap: 8px; }
  .section-title { line-height: 1.35; }
  .quick-actions { flex-wrap: wrap; justify-content: flex-end; gap: 4px; }
  .fresh-hint { max-width: 100px; text-align: right; }
  .compact-room-row { align-items: flex-start; gap: 5px; padding: 9px 0; }
  .room-name { white-space: normal; overflow-wrap: anywhere; line-height: 1.35; }
  .room-mid { margin-top: 2px; }
  .room-right { min-width: 68px; flex-direction: column; align-items: flex-end; gap: 2px; }
  .daily-row { display: grid; grid-template-columns: minmax(0, 1fr) auto; align-items: start; gap: 4px 8px; padding: 11px 0; }
  .daily-left { grid-column: 1; }
  .daily-mid { grid-column: 2; grid-row: 1; }
  .daily-right { grid-column: 1 / -1; min-width: 0; text-align: left; }
  .daily-right .stock-tag, .daily-right .risk-badge, .daily-right .ok-badge { white-space: normal; }
  .scrape-record-row { align-items: flex-start; gap: 6px; flex-wrap: wrap; }
  .scrape-stock { margin-left: auto; }
}
</style>
