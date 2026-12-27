<script setup lang="ts">
// 竞对下钻详情页：一切数据 vs 我的酒店；无"添加到监控"入口（硬边界）
import { computed, onMounted, ref, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { getCompetitorCompare } from '../services/monitor'
import { usePlanGate } from '../composables/usePlanGate'
import GapTrend from '../components/GapTrend.vue'
import type { RoomRow } from '../services/monitor'
import { setCurrentHotelId } from '../store/hotelContext'

const route = useRoute()
const router = useRouter()
// B4：免费版深度对比被后端裁剪（monitor.mjs stripPremiumFields），weekendPremium 恒 null → 升级占位
const { load: loadPlanGate, isFree } = usePlanGate()
const loading = ref(true)
const loadError = ref('')
const data = ref<Awaited<ReturnType<typeof getCompetitorCompare>> | null>(null)

const hotelId = computed(() => String(route.query.h || ''))
const compId = computed(() => String(route.params.competitorHotelId))

let requestSeqCounter = 0

async function loadCompare() {
  const requestSeq = ++requestSeqCounter
  const requestedHotelId = hotelId.value
  const requestedCompId = compId.value
  data.value = null
  loadError.value = ''
  if (!hotelId.value || !compId.value) {
    loading.value = false
    loadError.value = '该链接缺少主酒店，请选择主酒店后查看竞对。'
    return
  }
  loading.value = true
  try {
    const res = await getCompetitorCompare(requestedHotelId, requestedCompId)
    if (requestSeq !== requestSeqCounter) return
    setCurrentHotelId(requestedHotelId)
    if (!res.competitor) {
      loadError.value = '该竞对不在当前竞争圈内，或尚未采集数据。'
      return
    }
    data.value = res
  } catch {
    if (requestSeq !== requestSeqCounter) return
    loadError.value = '无法加载该竞对，请确认主酒店及竞争圈配置。'
  } finally {
    if (requestSeq === requestSeqCounter) loading.value = false
  }
}

function returnToCircle() {
  router.push({ path: '/circle', query: { h: hotelId.value } })
}

onMounted(() => {
  loadPlanGate()
  loadCompare()
})
watch([hotelId, compId], loadCompare)

// 双曲线走势：竞对（实线）+ 我（虚线），统一归一化
const chart = computed(() => {
  const comp = data.value?.series || []
  const mine = (data.value?.mySeries || []).filter((p) => p.price != null) as Array<{ date: string; price: number }>
  const points = [...comp.map(p => ({ date: p.date, price: p.price, mine: false })), ...mine.map(p => ({ ...p, mine: true }))]
  if (!points.length) return { compLine: '', mineLine: '', dates: [] as string[] }
  const prices = points.map(p => p.price)
  const min = Math.min(...prices)
  const max = Math.max(...prices)
  const span = max - min || 1
  const w = 300
  const h = 110
  const dateList = Array.from(new Set(points.map(p => p.date)))
  const xOf = (date: string) => (dateList.length <= 1 ? w / 2 : (dateList.indexOf(date) * (w - 8)) / (dateList.length - 1) + 4)
  const yOf = (v: number) => h - 10 - ((v - min) / span) * (h - 24)
  const line = (arr: Array<{ date: string; price: number }>) =>
    arr.map(p => `${xOf(p.date)},${yOf(p.price)}`).join(' ')
  return {
    compLine: line(comp),
    mineLine: line(mine),
    dates: dateList,
  }
})

// 价差走势：改用后端 gapTrend（PRO，共同采集日对齐）；free 或无数据时退化旧逻辑（series 与 mySeries 按日对齐）
const gapTrend = computed(() => (data.value as any)?.gapTrend?.days7 || null)
const gapTrend30 = computed(() => (data.value as any)?.gapTrend?.days30 || null)
const gapWindow = ref<7 | 30>(7)
const activeGapTrend = computed(() => (gapWindow.value === 7 ? gapTrend.value : gapTrend30.value))
const gapSeries = computed(() => {
  if (activeGapTrend.value?.series?.length) return activeGapTrend.value.series
  // 退化：free 响应无 gapTrend 时按旧逻辑本地对齐（只看得到，无推演）
  const compMap = new Map((data.value?.series || []).map(p => [p.date, p.price]))
  const gaps: Array<{ date: string; gap: number }> = []
  for (const p of data.value?.mySeries || []) {
    if (p.price == null) continue
    const cp = compMap.get(p.date)
    if (cp == null) continue
    gaps.push({ date: p.date, gap: cp - p.price })
  }
  return gaps.slice(-7)
})

// 周末溢价对比（PRO + 门槛）：它 vs 我
const weekendPremium = computed(() => (data.value as any)?.weekendPremium || null)

function stockText(r: RoomRow) {
  const parts: string[] = []
  if (r.stock != null) parts.push(`库存 ${r.stock}`)
  if (r.status) parts.push(r.status)
  return parts.join(' · ')
}
</script>

<template>
  <div class="page">
    <div class="card">
      <van-button size="small" plain @click="returnToCircle">返回竞争圈</van-button>
    </div>
    <div v-if="loading" class="card"><van-skeleton title :row="6" /></div>
    <div v-else-if="loadError" class="card">
      <van-empty :description="loadError">
        <van-button size="small" type="primary" @click="returnToCircle">请选择主酒店</van-button>
      </van-empty>
    </div>

    <template v-else-if="data">
      <!-- 顶部：竞对信息 + 排名 + 价差 -->
      <div class="card">
        <div class="head">
          <div>
            <div class="name">{{ data.competitor?.hotelName }}</div>
            <div class="meta">
              竞争圈对手 · 今日
              <template v-if="data.competitor?.rank">价格第 {{ data.competitor.rank }} 名</template>
            </div>
          </div>
          <div class="head-price">
            <div class="price">{{ data.competitor?.minPrice != null ? `¥${data.competitor.minPrice}` : '暂无' }}</div>
            <div
              v-if="data.competitor?.gap"
              class="gap"
              :class="{ behind: (data.competitor.gap.abs ?? 0) < 0 }"
            >
              比我{{ (data.competitor.gap?.abs ?? 0) < 0 ? '低' : '高' }}
              ¥{{ Math.abs(data.competitor.gap?.abs ?? 0) }}（{{ data.competitor.gap?.pct }}%）
            </div>
          </div>
        </div>
      </div>

      <!-- 价格走势：双曲线叠加（竞对实线 + 我的基线虚线） -->
      <div class="card">
        <div class="section-title">价格走势（竞对 vs 我）</div>
        <div v-if="!chart.compLine" class="empty">暂无足够数据画走势图</div>
        <template v-else>
          <svg viewBox="0 0 300 110" class="chart">
            <polyline :points="chart.compLine" fill="none" stroke="#cf1322" stroke-width="2" />
            <polyline v-if="chart.mineLine" :points="chart.mineLine" fill="none" stroke="#1652f0" stroke-width="2" stroke-dasharray="5 3" />
          </svg>
          <div class="legend">
            <span><i class="dot comp"></i>它</span>
            <span><i class="dot mine"></i>我（基线）</span>
          </div>
        </template>
      </div>

      <!-- 价差走势：GapTrend 组件复用（PRO 有推演；free 退化本地对齐） -->
      <div class="card">
        <div class="section-title">
          价差走势（近 {{ gapSeries.length }} 个共同日）
          <span v-if="gapTrend && gapTrend30" class="window-switch">
            <van-button size="mini" :type="gapWindow === 7 ? 'primary' : 'default'" @click="gapWindow = 7">7日</van-button>
            <van-button size="mini" :type="gapWindow === 30 ? 'primary' : 'default'" @click="gapWindow = 30">30日</van-button>
          </span>
        </div>
        <GapTrend :gap-trend="gapTrend ? activeGapTrend : null" />
        <div v-if="!gapTrend" class="gap-list">
          <div v-for="g in gapSeries" :key="g.date" class="gap-row">
            <span class="date">{{ g.date }}</span>
            <span class="gap-val" :class="{ behind: g.gap < 0, ahead: g.gap > 0 }">
              {{ g.gap === 0 ? '持平' : (g.gap > 0 ? '它比我高 ' : '它比我低 ') + '¥' + Math.abs(g.gap) }}
            </span>
          </div>
        </div>
      </div>

      <!-- 周末溢价对比（PRO + 严格门槛） -->
      <div class="card" v-if="weekendPremium">
        <div class="section-title">周末溢价对比</div>
        <template v-if="weekendPremium.mine?.sufficient && weekendPremium.competitor?.sufficient">
          <div class="premium-row">
            <span>它</span>
            <span class="p-val">周末溢价 +{{ weekendPremium.competitor.premiumPct }}%</span>
          </div>
          <div class="premium-row">
            <span>你</span>
            <span class="p-val">周末溢价 +{{ weekendPremium.mine.premiumPct }}%</span>
          </div>
          <div class="premium-diff">
            {{ (weekendPremium.competitor.premiumPct - weekendPremium.mine.premiumPct) > 0
              ? `它周末比多涨 ${Math.abs(Math.round((weekendPremium.competitor.premiumPct - weekendPremium.mine.premiumPct) * 10) / 10)} 个点，周末你有上探空间`
              : `你周末比它多涨 ${Math.abs(Math.round((weekendPremium.competitor.premiumPct - weekendPremium.mine.premiumPct) * 10) / 10)} 个点` }}
          </div>
        </template>
        <div v-else class="premium-note">
          数据积累中·周末样本 {{ Math.max(weekendPremium.mine?.weekendSamples || 0, weekendPremium.competitor?.weekendSamples || 0) }}/8，攒够自动亮出
        </div>
      </div>

      <!-- B4：免费版周末溢价被后端裁剪（stripPremiumFields）→ 升级占位；PRO 恒有数据对象不误伤 -->
      <div v-if="isFree && !weekendPremium" class="card">
        <div class="section-title">周末溢价对比</div>
        <div class="pro-placeholder">
          <div class="pp-icon">📈</div>
          <div class="pp-title">升级专业版解锁</div>
          <div class="pp-desc">周末溢价模式对比 · 价差走势与周末推演 · 库存对比</div>
        </div>
      </div>

      <!-- 竞对房型价格明细 -->
      <div class="card">
        <div class="section-title">它的房型价格</div>
        <div v-if="!data.rooms.length" class="empty">暂无该竞对的房型采集数据</div>
        <van-cell-group v-else>
          <van-cell v-for="r in data.rooms" :key="r.name" :title="r.name">
            <template #value>
              <span class="price-text">{{ r.minPrice != null ? `¥${r.minPrice}` : '-' }}</span>
            </template>
            <template #label>
              <!-- B4：免费版竞对库存被后端裁剪（stripStockFields）→ 升级占位；PRO 不误伤 -->
              <span v-if="isFree && !stockText(r)" class="stock-lock" @click="router.push('/orders')">库存 · 专业版</span>
              <span v-else>{{ stockText(r) || '—' }}</span>
            </template>
          </van-cell>
        </van-cell-group>
      </div>

      <!-- 逐房型对标 -->
      <div class="card">
        <div class="section-title">逐房型对标（我 vs 它）</div>
        <div v-if="!data.roomCompare.length" class="empty">暂无可对标的房型</div>
        <div v-else class="rc-list">
          <div v-for="rc in data.roomCompare" :key="rc.myRoom" class="rc-row">
            <div class="rc-main">
              <div class="rc-name">我的 {{ rc.myRoom }}</div>
              <div class="rc-name muted">对标 {{ rc.counterpartRoom || '—（取最低价）' }}</div>
            </div>
            <div class="rc-right">
              <div class="rc-prices">
                <span>¥{{ rc.myPrice ?? '-' }}</span>
                <span class="vs">vs</span>
                <span>¥{{ rc.counterpartPrice ?? '-' }}</span>
              </div>
              <div v-if="rc.gap != null" class="gap" :class="{ behind: rc.gap < 0, ahead: rc.gap > 0 }">
                {{ rc.gap === 0 ? '持平' : (rc.gap > 0 ? '它高 ' : '它低 ') + '¥' + Math.abs(rc.gap) }}
              </div>
            </div>
          </div>
        </div>
      </div>
    </template>
  </div>
</template>

<style scoped>
.head { display: flex; justify-content: space-between; gap: 10px; align-items: flex-start; }
.name { font-size: 16px; font-weight: 700; color: var(--text-strong); }
.meta { font-size: 12px; color: var(--text-muted); margin-top: 4px; }
.head-price { text-align: right; flex-shrink: 0; }
.price { font-size: 20px; font-weight: 700; color: var(--text-strong); }
.gap { font-size: 11px; margin-top: 2px; color: #1f8f4a; }
.gap.behind { color: #cf1322; }

.section-title { font-size: 15px; font-weight: 700; color: var(--text-strong); margin-bottom: 8px; }
.empty { font-size: 13px; color: var(--text-muted); padding: 8px 0; text-align: center; }
.chart { width: 100%; height: 110px; display: block; }
.legend { display: flex; gap: 14px; font-size: 11px; color: var(--text-muted); margin-top: 4px; }
.dot { display: inline-block; width: 10px; height: 3px; border-radius: 2px; margin-right: 4px; vertical-align: middle; }
.dot.comp { background: #cf1322; }
.dot.mine { background: #1652f0; }

.gap-list { display: grid; }
.gap-row { display: flex; justify-content: space-between; padding: 7px 0; border-bottom: 1px dashed var(--surface-border); font-size: 13px; }
.gap-row:last-child { border-bottom: none; }
.date { color: var(--text-muted); }
.gap-val { font-weight: 600; }
.gap-val.behind { color: #cf1322; }
.gap-val.ahead { color: #1f8f4a; }

.price-text { font-weight: 600; }
.rc-list { display: grid; }
.rc-row { display: flex; justify-content: space-between; gap: 10px; padding: 10px 0; border-bottom: 1px dashed var(--surface-border); }
.rc-row:last-child { border-bottom: none; }
.rc-main { display: grid; gap: 3px; min-width: 0; }
.rc-name { font-size: 13px; color: var(--text-strong); }
.rc-name.muted { color: var(--text-muted); font-size: 12px; }
.rc-right { text-align: right; flex-shrink: 0; }
.rc-prices { font-size: 13px; font-weight: 600; }
.vs { color: var(--text-muted); font-weight: 400; margin: 0 4px; font-size: 11px; }

.window-switch { float: right; display: flex; gap: 4px; }
.premium-row { display: flex; justify-content: space-between; padding: 7px 0; border-bottom: 1px dashed var(--surface-border); font-size: 13px; }
.premium-row:last-of-type { border-bottom: none; }
.p-val { font-weight: 600; }
.premium-diff { font-size: 12px; color: #d46b08; margin-top: 6px; line-height: 1.6; }
.premium-note { font-size: 12px; color: var(--text-muted); }

/* B4 免费版库存升级占位 */
.stock-lock { font-size: 11px; color: #fa8c16; border: 1px solid #fa8c16; border-radius: 4px; padding: 0 5px; cursor: pointer; }

/* B4 免费版升级占位（同 Hub 页样式） */
.pro-placeholder { text-align: center; padding: 16px; background: rgba(0, 0, 0, 0.02); border-radius: 8px; }
.pp-icon { font-size: 22px; }
.pp-title { font-size: 13px; font-weight: 600; margin-top: 6px; color: var(--text-strong); }
.pp-desc { font-size: 11px; color: var(--text-muted); margin-top: 4px; }
</style>
