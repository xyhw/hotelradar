import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const loginViewSource = readFileSync(new URL('../src/pages/Login.vue', import.meta.url), 'utf8');
const profileViewSource = readFileSync(new URL('../src/pages/Profile.vue', import.meta.url), 'utf8');
const authServiceSource = readFileSync(new URL('../src/services/auth.ts', import.meta.url), 'utf8');
const authCallbackViewSource = readFileSync(new URL('../src/pages/AuthCallback.vue', import.meta.url), 'utf8');


// 前端测试除了验证登录入口移除，还验证：
// 1. 授权回调页不再发起新的微信 OAuth 跳转（下线提示页）；
// 2. 旧链接携带 token 的兼容落地逻辑保留。
describe('h5 auth mode', () => {
  it('removes wechat login entry points from the login page and auth service', () => {
    assert.equal(loginViewSource.includes('微信一键登录'), false);
    assert.equal(loginViewSource.includes('微信登录'), false);
    assert.equal(loginViewSource.includes('onWechatLogin'), false);
    assert.equal(loginViewSource.includes('open.weixin.qq.com'), false);
    assert.equal(authServiceSource.includes("/api/auth/wx-login"), false);
    assert.equal(authServiceSource.includes("/api/auth/wechat/h5-authorize-url"), false);
  });

  it('removes wechat bind and unbind entry points from the profile page', () => {
    assert.equal(profileViewSource.includes('绑定微信'), false);
    assert.equal(profileViewSource.includes('解绑微信'), false);
  });

  it('uses tabs to switch between login and register forms', () => {
    // 登录/注册改为 van-tabs 切换，不再同屏展开两个表单
    assert.equal(loginViewSource.includes('<van-tabs'), true);
    assert.equal(loginViewSource.includes('title="登录"'), true);
    assert.equal(loginViewSource.includes('title="注册"'), true);
    assert.equal(loginViewSource.includes('activeTab'), true);
  });

  it('supports deep link to register tab via query param', () => {
    assert.equal(loginViewSource.includes("route.query.tab === 'register'"), true);
  });

  it('auth callback page handles feishu magic-login without starting any OAuth redirect', () => {
    // 回调页现为飞书免密登录落地页；不得再发起任何外部 OAuth 跳转
    assert.equal(authCallbackViewSource.includes('飞书免密'), true);
    assert.equal(authCallbackViewSource.includes('open.weixin.qq.com'), false);
    assert.equal(authCallbackViewSource.includes('startOAuth'), false);
  });

  it('still accepts legacy token-bearing links on callback page', () => {
    // 兼容旧链接：回调页保留 token 落地逻辑，避免在用会话被登出
    assert.equal(authCallbackViewSource.includes('saveAuthToken'), true);
  });
});
