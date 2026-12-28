<template>
  <div class="page">
    <!-- 卡片1: 用户信息 + 统计 -->
    <div class="card profile-card">
      <van-skeleton v-if="loading" title :row="4" />
      <template v-else>
        <div class="profile-header">
          <div class="profile-info">
            <div class="profile-name">{{ profile.nickname || '未命名用户' }}</div>
            <div class="profile-email">{{ profile.email || '未绑定邮箱' }}</div>
          </div>
          <van-button size="small" plain type="primary" @click="openEdit">编辑</van-button>
        </div>

        <div class="profile-tags">
          <van-tag type="primary">{{ planText }}</van-tag>
          <van-tag :type="profile.emailVerified ? 'success' : 'warning'">
            {{ profile.emailVerified ? '已验证' : '未验证' }}
          </van-tag>
          <van-tag v-if="profile.role === 'admin' || profile.role === 'super_admin'" type="success">
            {{ profile.role === 'super_admin' ? '超管' : '管理员' }}
          </van-tag>
        </div>

        <!-- 安全提醒（合并到这里） -->
        <div v-if="!hasPassword || !profile.emailVerified" class="security-notice">
          <div class="notice-text">
            <span class="notice-icon">⚠️</span>
            <span>账号待完善：{{ !hasPassword ? '密码' : '' }}{{ !hasPassword && !profile.emailVerified ? '、' : '' }}{{ !profile.emailVerified ? '邮箱验证' : '' }}</span>
          </div>
          <div class="notice-actions-inline">
            <van-button v-if="!hasPassword" size="mini" type="primary" @click="passwordVisible = true">设置密码</van-button>
            <van-button v-if="!profile.emailVerified" size="mini" plain type="primary" @click="emailVisible = true">验证邮箱</van-button>
          </div>
        </div>

        <!-- 统计数据 -->
        <div class="stats-row">
          <div class="stat-item">
            <div class="stat-value">{{ stats.monitorCount }}</div>
            <div class="stat-label">我的酒店</div>
          </div>
          <div class="stat-item">
            <div class="stat-value">{{ stats.pendingAlerts }}</div>
            <div class="stat-label">待处理</div>
          </div>
          <div class="stat-item">
            <div class="stat-value">{{ stats.unreadAlerts }}</div>
            <div class="stat-label">未读预警</div>
          </div>
          <div class="stat-item">
            <div class="stat-value">{{ stats.roleLabelShort }}</div>
            <div class="stat-label">身份</div>
          </div>
        </div>
      </template>
    </div>

    <!-- B4 卡片1.5: 套餐对比（三档 × 8 权益组，数据源 GET /api/credits/plans） -->
    <div v-if="plans.length" class="card plan-card">
      <div class="section-title plan-card-title">套餐对比</div>
      <div class="plan-grid">
        <div class="plan-grid-row plan-grid-head">
          <div class="plan-grid-c pg-label">权益</div>
          <div v-for="p in plans" :key="p.code" class="plan-grid-c pg-head" :class="{ cur: p.code === currentPlanCode }">
            <div class="pg-name">{{ planName(p.code) }}<span v-if="p.code === currentPlanCode" class="pg-cur">当前</span></div>
            <div class="pg-price">{{ p.creditCostMonthly ? `${p.creditCostMonthly} 积分/月` : '免费' }}</div>
          </div>
        </div>
        <template v-for="g in planGroups" :key="g.title">
          <div class="plan-grid-group">{{ g.title }}</div>
          <div v-for="r in g.rows" :key="r.field" class="plan-grid-row">
            <div class="plan-grid-c pg-label">{{ r.label }}</div>
            <div v-for="p in plans" :key="p.code" class="plan-grid-c" :class="{ cur: p.code === currentPlanCode }">{{ fmtCell(r, p) }}</div>
          </div>
        </template>
      </div>
      <van-button
        v-if="currentPlanCode !== 'enterprise'"
        block
        type="primary"
        size="small"
        plain
        style="margin-top: 12px"
        @click="router.push('/orders')"
      >
        {{ currentPlanCode === 'pro' ? '升级连锁版' : '升级专业版' }}
      </van-button>
    </div>

    <!-- 卡片2: 功能入口 -->
    <div class="card">
      <div class="section-group">
        <div class="section-title">功能与服务</div>
        <van-cell-group inset>
          <van-cell title="竞争圈酒店管理" is-link to="/circle/manage" />
          <van-cell title="告警通知" is-link to="/notify-settings">
            <template #value><span class="menu-hint">企微群推送</span></template>
          </van-cell>
          <van-cell title="我的通知" is-link to="/robot-notice">
            <template #value><span class="menu-hint">私聊/群收告警</span></template>
          </van-cell>
          <van-cell v-if="!desktop" title="桌面携程采集说明" is-link to="/ctrip-local">
            <template #value><span class="menu-hint">Windows 本地采集</span></template>
          </van-cell>
          <van-cell title="积分/套餐" is-link to="/orders" />
          <van-cell title="账户安全" is-link to="/settings" />
          <van-cell v-if="profile.role === 'admin' || profile.role === 'super_admin'" title="运营后台" is-link to="/admin" />
        </van-cell-group>
      </div>

      <div class="section-group">
        <van-cell-group inset>
          <van-cell title="退出登录" is-link @click="onLogout" />
        </van-cell-group>
      </div>
    </div>

    <!-- 弹窗: 编辑资料 -->
    <van-popup teleport="body" v-model:show="editVisible" round position="bottom" :style="{ padding: '16px 16px 24px' }">
      <div class="popup-title">编辑资料</div>
      <van-field v-model="form.nickname" label="昵称" placeholder="请输入昵称" />
      <van-field v-model="form.phone" label="手机号" type="tel" maxlength="13" placeholder="选填；填写后飞书机器人私聊自动关联" />
      <div class="helper-text">手机号用于智能机器人自动识别您的账号（免口令配对），建议填写飞书绑定的手机号。</div>
      <div class="popup-actions">
        <van-button block @click="editVisible = false">取消</van-button>
        <van-button type="primary" block @click="save" :loading="saving" :disabled="!isDirty || saving">保存</van-button>
      </div>
    </van-popup>

    <!-- 弹窗: 邮箱管理 -->
    <van-popup teleport="body" v-model:show="emailVisible" round position="bottom" :style="{ padding: '16px 16px 24px' }">
      <div class="popup-title">邮箱管理</div>
      <van-field v-model="emailForm.email" label="邮箱" placeholder="请输入邮箱" />
      <div class="helper-text">更新邮箱后可接收系统通知和找回密码。</div>
      <div class="popup-actions single">
        <van-button type="primary" block @click="saveEmail" :loading="emailSaving">保存邮箱</van-button>
      </div>
    </van-popup>

    <!-- 弹窗: 密码管理 -->
    <van-popup teleport="body" v-model:show="passwordVisible" round position="bottom" :style="{ padding: '16px 16px 24px' }">
      <div class="popup-title">{{ hasPassword ? '修改密码' : '设置密码' }}</div>
      <van-field
        v-if="hasPassword"
        v-model="passwordForm.currentPassword"
        label="当前密码"
        type="password"
        placeholder="请输入当前密码"
      />
      <van-field v-model="passwordForm.newPassword" label="新密码" type="password" placeholder="至少6位" />
      <van-field v-model="passwordForm.confirmPassword" label="确认密码" type="password" placeholder="请再次输入新密码" />
      <div v-if="!hasPassword" class="helper-text">设置密码后可用于账号密码登录。</div>
      <div class="popup-actions single">
        <van-button type="primary" block @click="savePassword" :loading="passwordSaving">
          {{ hasPassword ? '更新密码' : '保存密码' }}
        </van-button>
      </div>
    </van-popup>
  </div>
</template>

<script setup lang="ts">
import { computed, onMounted, reactive, ref } from 'vue'
import { useRouter } from 'vue-router'
import { showConfirmDialog, showToast } from 'vant'
import { logout } from '../services/auth'
import { getProfile, sendEmailVerification, updateEmail, updatePassword, updateProfile } from '../services/profile'
import { getMonitorList } from '../services/hotels'
import { getAlertSummary } from '../services/alerts'
import { getPlanDefinitions } from '../services/credits'
import { isDesktopApp } from '../services/desktop'

const router = useRouter()
// 桌面版本地采集无需云端扫码绑定，隐藏该入口（手机 H5 仍保留）
const desktop = isDesktopApp()
const profile = reactive<any>({})
const form = reactive({ nickname: '', phone: '' })
const emailForm = reactive({ email: '' })
const passwordForm = reactive({ currentPassword: '', newPassword: '', confirmPassword: '' })
const origin = reactive({ nickname: '', phone: '' })
const stats = reactive({ monitorCount: 0, pendingAlerts: 0, unreadAlerts: 0, roleLabelShort: '用户' })
const loading = ref(false)
const saving = ref(false)
const emailSaving = ref(false)
const passwordSaving = ref(false)
// ---- 弹窗状态 ----
const editVisible = ref(false)
const emailVisible = ref(false)
const passwordVisible = ref(false)

const planText = computed(() => {
  const p = String(profile.plan || 'free')
  if (p === 'enterprise') return '连锁版'
  if (p === 'pro') return '专业版'
  return '免费版'
})

// ---- B4 套餐对比（三档 × 8 权益组；数据源 GET /api/credits/plans，高亮当前档） ----
const plans = ref<any[]>([])
const planGroups = [
  { title: '监控规模', rows: [
    { field: 'hotelLimit', label: '监控酒店数', type: 'unit', unit: '家' },
    { field: 'monitorIntervalMin', label: '采集间隔', type: 'interval' },
  ] },
  { title: '立即采集', rows: [
    { field: 'instantScrapeDailyLimit', label: '每日立即采集', type: 'unit', unit: '次' },
  ] },
  { title: '竞争圈', rows: [
    { field: 'competitorLimit', label: '竞争圈上限', type: 'unit', unit: '家' },
    { field: 'competitorCrossBrandEnabled', label: '跨品牌加入', type: 'bool' },
    { field: 'competitorChangeCooldownDays', label: '变更冷却', type: 'cooldown' },
  ] },
  { title: '对比深度', rows: [
    { field: 'stockFieldVisible', label: '库存字段可见', type: 'bool' },
    { field: 'premiumCompareEnabled', label: '周末溢价深度对比', type: 'bool' },
  ] },
  { title: 'AI 研判', rows: [
    { field: 'aiAdviceMonthlyLimit', label: '每月 AI 研判', type: 'unit', unit: '次' },
    { field: 'aiDailyReportEnabled', label: 'AI 定价日报', type: 'bool' },
  ] },
  { title: '告警', rows: [
    { field: 'alertActiveRuleLimit', label: '生效规则数', type: 'unit', unit: '条' },
    { field: 'alertCustomRuleEnabled', label: '自定义规则', type: 'bool' },
  ] },
  { title: '机器人与群', rows: [
    { field: 'wecomBotLimit', label: '自建机器人', type: 'unit', unit: '个', zeroDash: true },
    { field: 'wecomGroupNotifyEnabled', label: '群通知（一店一群）', type: 'bool' },
    { field: 'multiChannelEnabled', label: '多通道预留', type: 'bool' },
  ] },
  { title: '报表', rows: [
    { field: 'reportsAdvancedEnabled', label: '周报/月报导出', type: 'bool' },
  ] },
]

const currentPlanCode = computed(() => String(profile.entitlements?.code || profile.plan || 'free'))

function planName(code: string) {
  if (code === 'enterprise') return '连锁版'
  if (code === 'pro') return '专业版'
  return '免费版'
}

function fmtCell(r: any, p: any) {
  const v = p?.[r.field]
  if (r.type === 'bool') return v ? '✓' : '—'
  if (r.type === 'cooldown') return Number(v) > 0 ? `${v} 天` : '无冷却'
  if (r.type === 'interval') return v ? `${v} 分钟` : '—'
  if (r.zeroDash && !Number(v)) return '—'
  return `${v ?? '—'}${r.unit || ''}`
}

const isDirty = computed(() => form.nickname !== origin.nickname || form.phone !== origin.phone)
const hasPassword = computed(() => {
  const methods = Array.isArray(profile.authProviders) ? profile.authProviders : []
  return methods.includes('password')
})

function syncForm(p: any) {
  form.nickname = p.nickname || ''
  form.phone = p.phone || ''
  emailForm.email = p.email || ''
  origin.nickname = form.nickname
  origin.phone = form.phone
}

function openEdit() {
  syncForm(profile)
  editVisible.value = true
}

async function load() {
  loading.value = true
  try {
    const [p, monitors, alertsResp, planDefs] = await Promise.all([
      getProfile(),
      getMonitorList().catch(() => []),
      getAlertSummary().catch(() => ({ unreadCount: 0, pendingCount: 0 })),
      getPlanDefinitions().catch(() => [] as any[]),
    ])

    Object.assign(profile, p)
    syncForm(p)
    plans.value = planDefs
    stats.monitorCount = Array.isArray(monitors) ? monitors.length : 0
    stats.pendingAlerts = Number(alertsResp?.pendingCount || 0)
    stats.unreadAlerts = Number(alertsResp?.unreadCount || 0)
    stats.roleLabelShort = profile.role === 'super_admin' ? '超管' : profile.role === 'admin' ? '管理员' : '用户'
  } catch (e: any) {
    showToast(e.message || '加载失败')
  } finally {
    loading.value = false
  }
}

async function save() {
  if (!isDirty.value) return
  saving.value = true
  try {
    await updateProfile({ nickname: form.nickname, phone: form.phone })
    showToast('已保存')
    editVisible.value = false
    await load()
  } catch (e: any) {
    showToast(e.message || '保存失败')
  } finally {
    saving.value = false
  }
}

async function saveEmail() {
  if (!emailForm.email) return showToast('请输入邮箱')
  emailSaving.value = true
  try {
    await updateEmail(emailForm.email)
    showToast('邮箱已更新')
    emailVisible.value = false
    await load()
  } catch (e: any) {
    showToast(e.message || '邮箱更新失败')
  } finally {
    emailSaving.value = false
  }
}

async function savePassword() {
  if (hasPassword.value && !passwordForm.currentPassword) return showToast('请填写当前密码')
  if (!passwordForm.newPassword) return showToast('请输入新密码')
  if (passwordForm.newPassword.length < 6) return showToast('新密码至少 6 位')
  if (passwordForm.newPassword !== passwordForm.confirmPassword) return showToast('两次输入的新密码不一致')
  passwordSaving.value = true
  try {
    await updatePassword(passwordForm.currentPassword, passwordForm.newPassword)
    showToast(hasPassword.value ? '密码已更新' : '密码已设置')
    passwordVisible.value = false
    passwordForm.currentPassword = ''
    passwordForm.newPassword = ''
    passwordForm.confirmPassword = ''
    await load()
  } catch (e: any) {
    showToast(e.message || '密码更新失败')
  } finally {
    passwordSaving.value = false
  }
}

async function handleSendVerify() {
  if (!profile.email) {
    showToast('请先绑定邮箱')
    return
  }
  try {
    const res = await sendEmailVerification()
    showToast(res?.message || '验证邮件已发送')
  } catch (e: any) {
    showToast(e.message || '发送验证邮件失败')
  }
}

async function onLogout() {
  try {
    await showConfirmDialog({ title: '确认退出', message: '确认退出当前账号？' })
  } catch {
    return
  }
  logout()
  showToast('已退出登录')
  router.replace('/login')
}

onMounted(load)
</script>

<style scoped>
.page {
  padding: 12px;
  background: #f7f8fa;
  min-height: 100vh;
}

.card {
  background: #fff;
  border-radius: 12px;
  padding: 16px;
  margin-bottom: 12px;
  box-shadow: 0 2px 8px rgba(0, 0, 0, 0.04);
}

/* 用户信息卡片 */
.profile-card {
  overflow: hidden;
}

.profile-header {
  display: flex;
  justify-content: space-between;
  align-items: flex-start;
  margin-bottom: 12px;
}

.profile-info {
  flex: 1;
}

.profile-name {
  font-size: 18px;
  font-weight: 700;
  color: #222;
}

.profile-email {
  font-size: 13px;
  color: #888;
  margin-top: 4px;
}

.profile-tags {
  display: flex;
  gap: 8px;
  margin-bottom: 12px;
  flex-wrap: wrap;
}

/* 安全提醒 */
.security-notice {
  display: flex;
  justify-content: space-between;
  align-items: center;
  padding: 12px;
  background: #fffbe6;
  border-radius: 8px;
  margin-bottom: 12px;
}

.notice-text {
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: 13px;
  color: #d48806;
}

.notice-icon {
  font-size: 16px;
}

.notice-actions-inline {
  display: flex;
  gap: 8px;
}

/* 统计数据 */
.stats-row {
  display: grid;
  grid-template-columns: repeat(4, 1fr);
  gap: 8px;
}

.stat-item {
  text-align: center;
  padding: 12px 8px;
  background: #f7f8fa;
  border-radius: 8px;
}

.stat-value {
  font-size: 18px;
  font-weight: 700;
  color: #222;
}

.stat-label {
  font-size: 11px;
  color: #888;
  margin-top: 4px;
}

/* 功能分组 */
.section-group {
  margin-bottom: 16px;
}

.section-group:last-child {
  margin-bottom: 0;
}

.section-title {
  font-size: 13px;
  color: #888;
  margin-bottom: 8px;
  padding-left: 4px;
}

/* 弹窗样式 */
.popup-title {
  font-size: 16px;
  font-weight: 700;
  margin-bottom: 12px;
  color: #222;
}

.popup-actions {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 10px;
  margin-top: 16px;
}

.popup-actions.single {
  grid-template-columns: 1fr;
}

.helper-text {
  margin-top: 12px;
  font-size: 12px;
  color: #888;
  line-height: 1.6;
}

/* 菜单行副标题 */
.menu-hint {
  font-size: 11px;
  color: #8a919f;
}

/* B4 套餐对比卡 */
.plan-card-title {
  font-size: 15px;
  font-weight: 700;
  color: #222;
}

.plan-grid {
  border: 1px solid #eef0f4;
  border-radius: 8px;
  overflow: hidden;
  font-size: 11px;
}

.plan-grid-row {
  display: grid;
  grid-template-columns: 1.5fr 1fr 1fr 1fr;
}

.plan-grid-row > .plan-grid-c {
  padding: 7px 6px;
  border-top: 1px solid #eef0f4;
  border-left: 1px solid #eef0f4;
  text-align: center;
  color: #555;
  line-height: 1.5;
  word-break: break-all;
}

.plan-grid-row > .plan-grid-c:first-child {
  border-left: none;
}

.plan-grid-head .plan-grid-c {
  border-top: none;
}

.pg-label {
  text-align: left;
}

.pg-head .pg-name {
  font-size: 12px;
  color: #222;
  font-weight: 600;
}

.pg-head .pg-price {
  font-size: 10px;
  color: #fa8c16;
  margin-top: 2px;
}

.pg-cur {
  font-size: 9px;
  color: #fff;
  background: #1989fa;
  border-radius: 4px;
  padding: 0 4px;
  margin-left: 3px;
}

.plan-grid-c.cur {
  background: #f0f7ff;
  color: #1677ff;
  font-weight: 600;
}

.plan-grid-group {
  background: #fafbfc;
  color: #888;
  font-size: 11px;
  padding: 6px 8px;
  border-top: 1px solid #eef0f4;
}

@media (max-width: 380px) {
  .page { padding: 10px 10px 18px; }
  .card { padding: 12px; border-radius: 10px; }
  .profile-header { gap: 8px; }
  .profile-name { font-size: 16px; }
  .stats-row { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  .security-notice { align-items: flex-start; flex-direction: column; gap: 8px; }
  .plan-grid { overflow-x: auto; }
  .plan-grid-row { min-width: 410px; }
}
</style>
