<template>
  <div class="page">
    <div class="card" style="margin-bottom:12px;">
      <div class="title">酒店搜索</div>
      <div class="source-row">
        <div class="source-label">来源</div>
        <van-radio-group v-model="providerId" direction="horizontal">
          <van-radio name="jinjiang">锦江</van-radio>
          <van-radio name="huazhu">华住</van-radio>
          <van-radio name="ctrip">携程</van-radio>
        </van-radio-group>
      </div>
      <template v-if="providerId !== 'ctrip'">
        <van-field v-model="city" placeholder="城市" />
        <van-field v-model="q" :placeholder="keywordPlaceholder" />
        <van-button type="primary" block :loading="loading" @click="doSearch">搜索</van-button>
      </template>
      <template v-else>
        <p class="result-hint">携程请在 Windows 本地浏览器内搜索并打开酒店详情页，再点「加入我的酒店」。竞对酒店请到「竞争圈 → 管理竞对 → 从携程添加竞对」，不会占用我的酒店名额，也不会自动推荐附近酒店。</p>
        <van-button type="primary" block to="/ctrip-local">前往本地携程添加酒店</van-button>
        <van-button block plain style="margin-top: 10px" to="/circle/manage">管理竞争圈酒店</van-button>
      </template>
    </div>

    <div v-if="providerId !== 'ctrip'" class="card search-result-card">
      <div v-if="!loading && results.length" class="result-summary">{{ resultSummary }}</div>
      <div v-if="!loading && resultHint" class="result-hint">{{ resultHint }}</div>
      <van-empty v-if="!loading && results.length===0" :description="emptyDescription" />
      <div v-else class="result-list compact">
        <div v-for="item in results" :key="item.id || item.hotelId || item.name" class="result-row">
          <div class="result-left">
            <div class="result-title">{{ item.name }}</div>
            <div class="result-sub">{{ item.providerLabel || providerLabel(item.providerId) }} · {{ item.city || item.address || '' }}</div>
          </div>
          <div class="result-right">
            <van-button v-if="item._monitored" size="small" plain type="success" @click="goDetail(item)">查看详情</van-button>
            <van-button
              v-else
              size="small"
              type="primary"
              :loading="addingId === itemKey(item)"
              :disabled="Boolean(addingId)"
              @click="add(item)"
            >添加为我的酒店</van-button>
          </div>
        </div>
      </div>
    </div>

  </div>
</template>

<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { showToast } from 'vant'
import { searchHotels, addMonitor, getMonitorList, type HotelSearchMeta } from '../services/hotels'
import { providerLabel } from '../utils/providers'

const route = useRoute()
const router = useRouter()
const q = ref('')
const city = ref('')
const providerId = ref('')
const results = ref<any[]>([])
const loading = ref(false)
const addingId = ref('')
const monitoredIds = ref<Set<string>>(new Set())
const searchMeta = ref<HotelSearchMeta | null>(null)
// 各 provider 的失败原因（如云端携程已下线），用于在无结果时给出明确提示
const searchErrors = ref<string[]>([])

const keywordPlaceholder = computed(() => {
  if (providerId.value === 'huazhu') return '优先输入酒店全称，也支持商圈/地标'
  if (providerId.value === 'ctrip') return '输入酒店名称或关键词（携程站内联想）'
  return '酒店官网店名全称'
})

const resultSummary = computed(() => {
  if (!results.value.length) return ''
  const sortText = String(searchMeta.value?.sortText || '').trim()
  return sortText ? `${sortText}，共展示 ${results.value.length} 家` : `共展示 ${results.value.length} 家`
})

const resultHint = computed(() => String(searchMeta.value?.matchHint || '').trim())

const emptyDescription = computed(() => {
  if (providerId.value === 'huazhu') return '暂无结果，可先尝试酒店全称，再尝试商圈/地标词'
  if (providerId.value === 'ctrip') return '暂无结果，请尝试更完整的酒店名称'
  return '暂无结果，请尝试更完整店名'
})

async function loadMonitored() {
  const list = await getMonitorList('all').catch(() => [])
  monitoredIds.value = new Set((list || []).map((x: any) => String(x.hotelId)))
}

function markResultsMonitored() {
  results.value = results.value.map((item: any) => ({
    ...item,
    _monitored: monitoredIds.value.has(String(item.id || item.hotelId)),
  }))
}

const itemKey = (item: any) => String(item.id || item.hotelId || item.name || '')

const doSearch = async () => {
  if (!providerId.value.trim()) return showToast('请先选择来源')
  // 携程：云端搜索已下线，改由桌面端本地采集（跳转到本地携程采集页，在携程原页面搜索/添加）
  if (providerId.value === 'ctrip') {
    showToast('携程酒店请在本地携程采集中添加')
    router.push('/ctrip-local')
    return
  }
  if (!q.value.trim()) return showToast('请输入关键词')
  if (!city.value.trim()) return showToast('请选择城市')
  loading.value = true
  searchMeta.value = null
  searchErrors.value = []
  try {
    await loadMonitored()
    const response = await searchHotels(q.value.trim(), city.value.trim(), providerId.value)
    results.value = response.results
    searchMeta.value = response.meta
    searchErrors.value = response.errors || []
    if (!response.results.length && searchErrors.value.length) {
      showToast(searchErrors.value[0].replace(/^\[\w+\]\s*/, ''))
    }
    markResultsMonitored()
  } catch (e: any) {
    showToast(e.message || '搜索失败')
  } finally {
    loading.value = false
  }
}

const add = async (item: any) => {
  const key = itemKey(item)
  if (addingId.value) return
  addingId.value = key
  try {
    const payload = {
      hotelId: item.id || item.hotelId,
      providerId: item.providerId,
      providerHotelId: item.providerHotelId,
      name: item.name,
      brand: item.brand,
      city: item.city,
      cityCode: item.cityCode,
      lat: item.lat,
      lng: item.lng,
      address: item.address,
      detailUrl: item.detailUrl,
    }
    const res = await addMonitor(payload)
    showToast('酒店添加成功，接下来可以设置竞争圈。')
    monitoredIds.value.add(String(res?.item?.hotelId || payload.hotelId))
    markResultsMonitored()
  } catch (e: any) {
    showToast(e.message || '添加失败')
  } finally {
    addingId.value = ''
  }
}

const goDetail = (item: any) => {
  const id = item.id || item.hotelId
  if (id) router.push(`/hotel/${id}`)
}

onMounted(async () => {
  q.value = String(route.query.q || '')
  city.value = String(route.query.city || '')
  providerId.value = String(route.query.providerId || '')
  if (providerId.value && q.value && city.value) {
    await doSearch()
  }
})
</script>

<style scoped>
.search-result-card { padding-top: 10px; padding-bottom: 10px; }
.result-summary { margin-bottom: 8px; color: #666; font-size: 12px; }
.result-hint { margin-bottom: 10px; color: #999; font-size: 12px; line-height: 1.5; }
.source-row {
  margin: 10px 0 12px;
  display: flex;
  align-items: center;
  gap: 12px;
}
.source-label {
  color: #666;
  font-size: 13px;
  flex-shrink: 0;
}
.result-list.compact { display: flex; flex-direction: column; }
.result-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 10px 0;
  border-bottom: 1px solid #f2f3f5;
}
.result-row:last-child { border-bottom: none; }
.result-left {
  min-width: 0;
  flex: 1;
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.result-title {
  font-size: 15px;
  font-weight: 600;
  color: #222;
  line-height: 1.35;
}
.result-sub {
  color: #888;
  font-size: 12px;
  line-height: 1.4;
}
.result-right {
  flex-shrink: 0;
  display: flex;
  align-items: center;
}
</style>
