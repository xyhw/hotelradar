import { createRouter, createWebHashHistory, createWebHistory } from 'vue-router'
import type { RouteRecordRaw } from 'vue-router'
import Home from '../pages/Home.vue'
import Search from '../pages/Search.vue'
import Profile from '../pages/Profile.vue'
import AdminDashboard from '../pages/AdminDashboard.vue'
import Competitors from '../pages/Competitors.vue'
import Login from '../pages/Login.vue'
import ResetPassword from '../pages/ResetPassword.vue'
import VerifyEmail from '../pages/VerifyEmail.vue'
import AuthCallback from '../pages/AuthCallback.vue'
import { getAdminRouteRecords } from '../admin/featureMap.js'
import { getMe } from '../services/auth'

const routes: RouteRecordRaw[] = [
  { path: '/login', name: 'Login', component: Login },
  { path: '/reset-password', name: 'ResetPassword', component: ResetPassword },
  { path: '/verify-email', name: 'VerifyEmail', component: VerifyEmail },
  { path: '/auth/callback', name: 'AuthCallback', component: AuthCallback },
  { path: '/', name: 'Home', component: Home },
  { path: '/search', name: 'Search', component: Search },
  // v2 新导航：我的酒店 / 竞争圈 / 决策中心
  { path: '/hotel', name: 'HotelWorkspace', component: () => import('../pages/HotelWorkspace.vue') },
  { path: '/hotel/:id', redirect: (to) => ({ path: '/hotel', query: { h: to.params.id as string } }) },
  { path: '/circle', name: 'CompetitorHub', component: () => import('../pages/CompetitorHub.vue') },
  { path: '/circle/manage', name: 'CompetitorManage', component: Competitors },
  { path: '/circle/competitor/:competitorHotelId', name: 'CompetitorDetail', component: () => import('../pages/CompetitorDetail.vue') },
  { path: '/decision', name: 'DecisionHub', component: () => import('../pages/DecisionHub.vue') },
  { path: '/decision/ai/:hotelId', name: 'AiAdviceDetail', component: () => import('../pages/AiAdviceDetail.vue') },
  // 旧路由重定向
  { path: '/monitors', redirect: '/hotel' },
  { path: '/alerts', redirect: '/decision' },
  { path: '/analytics', redirect: '/decision' },
  { path: '/analytics/:hotelId', redirect: (to) => ({ path: `/decision/ai/${to.params.hotelId}` }) },
  { path: '/competitors', redirect: '/circle' },
  { path: '/reports', redirect: '/hotel' }, // v2 M6：死页清除，旧外链/书签兜底
  { path: '/profile', name: 'Profile', component: Profile },
  { path: '/admin', name: 'AdminDashboard', component: AdminDashboard, meta: { requiresAdmin: true, title: 'H5 管理后台' } },
  { path: '/orders', name: 'Orders', component: () => import('../pages/Orders.vue') },
  { path: '/settings', name: 'Settings', component: () => import('../pages/Settings.vue') },
  { path: '/notify-settings', name: 'NotifySettings', component: () => import('../pages/NotifySettings.vue') },
  { path: '/robot-notice', name: 'RobotNotice', component: () => import('../pages/RobotNotice.vue') },
  // T7：我的-携程账号绑定（扫码绑定 + 登录态失效检测）
  { path: '/ctrip-binding', name: 'CtripBinding', component: () => import('../pages/CtripBinding.vue') },
  { path: '/ctrip-local', name: 'CtripLocal', component: () => import('../pages/CtripLocal.vue') },
  ...getAdminRouteRecords(),
  { path: '/:pathMatch(.*)*', redirect: '/' }
]

// 桌面判定（含运行时兜底）：桌面 App 必须用 hash 路由（file:///app 内嵌场景 history 模式会失效）
const DESKTOP = __HOTELRADAR_DESKTOP__ || (typeof window !== 'undefined' && !!(window as any).__TAURI_INTERNALS__)
const router = createRouter({
  history: DESKTOP ? createWebHashHistory() : createWebHistory(),
  routes
})

router.beforeEach(async (to) => {
  // 桌面端：携程登录走本地采集，云端扫码绑定页重定向到本地采集
  if (DESKTOP && to.path === '/ctrip-binding') {
    return { path: '/ctrip-local' }
  }
  if (
    to.path === '/login' ||
    to.path === '/reset-password' ||
    to.path === '/verify-email' ||
    to.path === '/auth/callback'
  ) return true
  const token = localStorage.getItem('token')
  if (!token) {
    return { path: '/login', query: { redirect: to.fullPath } }
  }
  if (to.meta?.requiresAdmin) {
    try {
      const user = await getMe()
      if (user?.role === 'admin' || user?.role === 'super_admin') return true
      return { path: '/profile' }
    } catch {
      return { path: '/login', query: { redirect: to.fullPath } }
    }
  }
  return true
})

export default router
