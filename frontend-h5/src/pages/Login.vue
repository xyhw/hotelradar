<template>
  <div class="page auth-page">
    <div class="card auth-intro">
      <div class="auth-kicker">REVENUE INTELLIGENCE</div>
      <div class="title">把价格、库存、预警和 AI 建议放进同一块移动值守面。</div>
      <div class="auth-points">
        <div class="auth-point">
          <span>监控</span>
          <strong>竞品价格与库存</strong>
        </div>
        <div class="auth-point">
          <span>处理</span>
          <strong>预警与异常波动</strong>
        </div>
        <div class="auth-point">
          <span>动作</span>
          <strong>AI 建议与复盘</strong>
        </div>
      </div>
    </div>

    <div class="card auth-panel">
      <van-field v-if="desktop" v-model="apiBase" label="云端地址" placeholder="http://127.0.0.1:3000" @blur="saveApiBase" />
      <van-tabs v-model:active="activeTab" shrink>
        <van-tab title="登录">
          <van-field v-model="loginForm.username" label="账号" placeholder="请输入用户名或邮箱" />
          <van-field v-model="loginForm.password" label="密码" type="password" placeholder="请输入密码" />
          <van-button block type="primary" :loading="loadingLogin" @click="onLogin">登录</van-button>
          <div class="link-row">
            <span class="link-btn" @click="forgotVisible = true">忘记密码？</span>
          </div>
        </van-tab>
        <van-tab title="注册">
          <van-field v-model="registerForm.username" label="用户名" placeholder="3-32位，字母数字下划线" />
          <van-field v-model="registerForm.nickname" label="昵称" placeholder="可选" />
          <van-field v-model="registerForm.email" label="邮箱" placeholder="用于找回密码（建议填写）" />
          <van-field v-model="registerForm.phone" label="手机号" type="tel" maxlength="13" placeholder="选填；填写后机器人私聊自动关联账号" />
          <van-field v-model="registerForm.password" label="密码" type="password" placeholder="至少6位" />
          <van-button block type="primary" plain :loading="loadingRegister" @click="onRegister">注册并登录</van-button>
        </van-tab>
      </van-tabs>
    </div>

    <van-popup v-model:show="forgotVisible" round position="bottom" :style="{ padding: '16px 16px 24px', minHeight: '220px' }">
      <div class="popup-title">找回密码</div>
      <van-field v-model="forgotEmail" label="邮箱" placeholder="请输入注册邮箱" />
      <van-button block type="primary" :loading="loadingForgot" @click="onForgotPassword">发送重置邮件</van-button>
      <div class="helper-text">开发环境下如果未配置真实邮件服务，会返回调试用重置链接。</div>
      <div v-if="devResetUrl" class="dev-link">调试链接：{{ devResetUrl }}</div>
    </van-popup>
  </div>
</template>

<script setup lang="ts">
import { reactive, ref } from 'vue'
import { useRouter, useRoute } from 'vue-router'
import { showToast } from 'vant'
import { forgotPassword, login, register } from '../services/auth'
import { normalizeRelativeRedirect } from '../../../shared/loginRedirect.mjs'
import { isDesktopApp } from '../services/desktop'

const router = useRouter()
const route = useRoute()

const loginForm = reactive({ username: '', password: '' })
const registerForm = reactive({ username: '', nickname: '', email: '', phone: '', password: '' })
const forgotEmail = ref('')
const forgotVisible = ref(false)
const devResetUrl = ref('')
const loadingLogin = ref(false)
const loadingRegister = ref(false)
const loadingForgot = ref(false)
const desktop = isDesktopApp()
const apiBase = ref(localStorage.getItem('desktopApiBase') || 'http://127.0.0.1:3000')
function saveApiBase() { localStorage.setItem('desktopApiBase', apiBase.value.trim().replace(/\/$/, '')) }

// 默认停在登录 tab；支持 /login?tab=register 直达注册
const activeTab = ref(route.query.tab === 'register' ? 1 : 0)

function nextPath() {
  return normalizeRelativeRedirect(route.query.redirect, '/')
}

const onLogin = async () => {
  if (!loginForm.username || !loginForm.password) return showToast('请输入账号和密码')
  loadingLogin.value = true
  try {
    if (desktop) saveApiBase()
    await login({ username: loginForm.username, password: loginForm.password })
    showToast('登录成功')
    router.replace(nextPath())
  } catch (e: any) {
    showToast(e.message || '登录失败')
  } finally {
    loadingLogin.value = false
  }
}

const onRegister = async () => {
  if (!registerForm.username || !registerForm.password) return showToast('请输入用户名和密码')
  loadingRegister.value = true
  try {
    await register({
      username: registerForm.username,
      password: registerForm.password,
      nickname: registerForm.nickname,
      email: registerForm.email,
      phone: registerForm.phone || undefined,
    })
    showToast('注册成功，已自动登录')
    router.replace(nextPath())
  } catch (e: any) {
    showToast(e.message || '注册失败')
  } finally {
    loadingRegister.value = false
  }
}

async function onForgotPassword() {
  if (!forgotEmail.value) return showToast('请输入邮箱')
  loadingForgot.value = true
  try {
    const res = await forgotPassword(forgotEmail.value)
    devResetUrl.value = String(res?.devResetUrl || '')
    showToast(res?.message || '如果邮箱存在，我们已发送重置邮件')
  } catch (e: any) {
    showToast(e.message || '发送失败')
  } finally {
    loadingForgot.value = false
  }
}
</script>

<style scoped>
.page { padding-bottom: 20px; }
.auth-page { display: grid; gap: 12px; }
.auth-intro { display: grid; gap: 8px; }
.auth-kicker { position: relative; z-index: 1; display: inline-flex; align-self: flex-start; padding: 5px 10px; border-radius: 999px; font-size: 11px; letter-spacing: 0.16em; color: var(--accent-secondary); background: rgba(25, 137, 250, 0.08); }
.auth-points { position: relative; z-index: 1; display: grid; gap: 4px; }
.auth-point { display: flex; justify-content: space-between; gap: 10px; align-items: baseline; padding: 6px 0; border-bottom: 1px solid var(--surface-border); }
.auth-point:last-child { border-bottom: none; }
.auth-point span { font-size: 11px; letter-spacing: 0.12em; color: var(--text-soft); }
.auth-point strong { font-size: 13px; line-height: 1.5; color: var(--text-strong); }
.auth-panel { position: relative; }
.auth-panel :deep(.van-tabs__nav) { background: transparent; }
.auth-panel :deep(.van-field) { border-radius: 8px; }
.auth-panel :deep(.van-button) { margin-top: 12px; }
.link-row { margin-top: 10px; text-align: right; }
.link-btn { font-size: 13px; color: var(--accent-primary); }
.popup-title { font-size: 16px; font-weight: 700; margin-bottom: 12px; color: var(--text-strong); }
.helper-text { margin-top: 12px; font-size: 12px; color: var(--text-muted); line-height: 1.6; }
.dev-link { margin-top: 10px; font-size: 12px; color: var(--text-primary); word-break: break-all; }

:global(:root[data-ui-theme='editorial']) .auth-intro {
  background:
    linear-gradient(145deg, rgba(255, 247, 233, 0.95), rgba(255, 251, 244, 0.76)),
    repeating-linear-gradient(0deg, rgba(140, 79, 34, 0.04) 0, rgba(140, 79, 34, 0.04) 1px, transparent 1px, transparent 24px);
}

:global(:root[data-ui-theme='editorial']) .auth-kicker {
  background: rgba(140, 79, 34, 0.1);
}
</style>
