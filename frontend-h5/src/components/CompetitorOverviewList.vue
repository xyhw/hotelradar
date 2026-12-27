<script setup lang="ts">
// 竞争圈酒店收益概览列表：店长视角的高频收益指标（起步价、价差、售罄率、今日调价频次）
// 明确排除无实际决策价值的距离标签

export interface CompetitorRevenueItem {
  hotelId: string
  hotelName: string
  minPrice: number | null
  gap: { abs: number; pct: number } | null
  soldOutRate: number | null
  stockStatus?: 'full' | 'tight' | 'ample' | 'normal'
  tightRoomsCount?: number
  changeCountToday?: number
  latestChangeText?: string
}

defineProps<{
  items: CompetitorRevenueItem[]
  myPrice: number | null
}>()

const emit = defineEmits<{ (e: 'drill', hotelId: string): void }>()

function formatGap(gap: { abs: number; pct: number } | null) {
  if (!gap) return ''
  if (gap.abs === 0) return '与我持平'
  if (gap.abs > 0) return `比我高 ¥${gap.abs} (+${gap.pct}%)`
  return `比我低 ¥${Math.abs(gap.abs)} (${gap.pct}%)`
}

function formatStock(item: CompetitorRevenueItem) {
  if (/^ctrip:/i.test(item.hotelId)) return { text: '携程不提供库存', class: 'normal' }
  if (item.soldOutRate == null) return { text: '暂无库存数据', class: 'normal' }
  if (item.soldOutRate != null && item.soldOutRate >= 100) {
    return { text: '全满房 (注意拦截机会)', class: 'full' }
  }
  if (item.soldOutRate != null && item.soldOutRate >= 80) {
    return { text: `售罄率 ${item.soldOutRate}% · 紧张`, class: 'tight' }
  }
  if (item.soldOutRate != null && item.soldOutRate > 0) {
    return { text: `售罄率 ${item.soldOutRate}%`, class: 'normal' }
  }
  return { text: '房量充裕', class: 'ample' }
}
</script>

<template>
  <div class="competitor-overview-list">
    <div
      v-for="item in items"
      :key="item.hotelId"
      class="competitor-card"
      @click="item.hotelId && emit('drill', item.hotelId)"
    >
      <div class="card-head">
        <span class="hotel-name">{{ item.hotelName }}</span>
        <span class="drill-link">对标详情 &gt;</span>
      </div>

      <div class="card-body">
        <!-- 收益指标 1：价格与价差 -->
        <div class="metric-row price-row">
          <div class="main-price">
            <span class="label">今日起价</span>
            <span class="val">{{ item.minPrice != null ? `¥${item.minPrice}` : '暂无' }}</span>
          </div>
          <div
            v-if="item.gap"
            class="price-gap"
            :class="{ behind: item.gap.abs < 0, ahead: item.gap.abs > 0, same: item.gap.abs === 0 }"
          >
            {{ formatGap(item.gap) }}
          </div>
        </div>

        <!-- 收益指标 2：售罄率与库存状态 -->
        <div class="metric-row revenue-meta">
          <span class="badge" :class="formatStock(item).class">
            {{ formatStock(item).text }}
          </span>

          <!-- 收益指标 3：今日调价活跃度 -->
          <span class="adjust-tag">
            今日调价: {{ item.changeCountToday ?? 0 }}次
            <template v-if="item.latestChangeText"> · {{ item.latestChangeText }}</template>
          </span>
        </div>
      </div>
    </div>
  </div>
</template>

<style scoped>
.competitor-overview-list {
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.competitor-card {
  padding: 12px;
  background: var(--surface-card, #ffffff);
  border: 1px solid var(--surface-border, #f0f0f0);
  border-radius: 8px;
  cursor: pointer;
  transition: background 0.15s ease;
}

.competitor-card:active {
  background: rgba(0, 0, 0, 0.02);
}

.card-head {
  display: flex;
  justify-content: space-between;
  align-items: center;
  margin-bottom: 8px;
}

.hotel-name {
  font-size: 15px;
  font-weight: 700;
  color: var(--text-strong, #1f1f1f);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  flex: 1;
  padding-right: 8px;
}

.drill-link {
  font-size: 12px;
  color: var(--accent-primary, #1989fa);
  flex-shrink: 0;
}

.card-body {
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.metric-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
}

.price-row {
  font-size: 13px;
}

.main-price .label {
  color: var(--text-muted, #8c8c8c);
  margin-right: 4px;
}

.main-price .val {
  font-size: 16px;
  font-weight: 700;
  color: var(--text-strong, #1f1f1f);
}

.price-gap {
  font-size: 12px;
  font-weight: 500;
}

.price-gap.behind {
  color: #1f8f4a; /* 比我低，警示竞争 */
}

.price-gap.ahead {
  color: #cf1322; /* 比我高，空间 */
}

.price-gap.same {
  color: #8c8c8c;
}

.revenue-meta {
  font-size: 11px;
  color: var(--text-muted, #8c8c8c);
}

.badge {
  padding: 2px 6px;
  border-radius: 4px;
  font-weight: 500;
}

.badge.full {
  background: #fff1f0;
  color: #cf1322;
  border: 1px solid #ffa39e;
}

.badge.tight {
  background: #fff7e6;
  color: #d46b08;
}

.badge.ample, .badge.normal {
  background: #f6ffed;
  color: #389e0d;
}

.adjust-tag {
  color: var(--text-muted, #8c8c8c);
}
</style>
