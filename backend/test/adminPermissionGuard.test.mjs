import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';

import { requirePermission, invalidatePermissionCache } from '../src/middleware/auth.mjs';
import { connectTestDb, disconnectTestDb, resetTables } from '../test-support/db.mjs';

describe('Admin 细粒度权限拦截与缓存失效测试', () => {
  before(async () => {
    await connectTestDb();
    await resetTables(['system_configs']);
    invalidatePermissionCache();
  });

  after(async () => {
    await resetTables(['system_configs']);
    await disconnectTestDb();
  });

  it('requirePermission: super_admin 拥有 * 权限,全部放通', async () => {
    const req = { user: { role: 'super_admin' } };
    const res = {
      status(code) {
        this.statusCode = code;
        return this;
      },
      json(payload) {
        this.payload = payload;
        return this;
      },
    };
    let called = false;
    const next = () => { called = true; };

    const mw = requirePermission('admin.users.manage');
    await mw(req, res, next);
    assert.equal(called, true);
  });

  it('requirePermission: 普通 admin 缺少权限点时返回 403', async () => {
    const req = { user: { role: 'admin' } };
    let capturedStatus = 0;
    let capturedBody = null;
    const res = {
      status(code) {
        capturedStatus = code;
        return this;
      },
      json(payload) {
        capturedBody = payload;
        return this;
      },
    };
    let called = false;
    const next = () => { called = true; };

    // admin 默认只有 ['admin.dashboard.view', 'admin.users.manage', 'admin.permissions.manage', 'admin.plans.manage']
    // 不包含不存在的权限点
    const mw = requirePermission('admin.unknown.action');
    await mw(req, res, next);
    assert.equal(called, false);
    assert.equal(capturedStatus, 403);
    assert.equal(capturedBody?.error, '权限不足');
  });

  it('requirePermission: 普通用户 user 缺少任何权限时返回 403', async () => {
    const req = { user: { role: 'user' } };
    let capturedStatus = 0;
    const res = {
      status(code) {
        capturedStatus = code;
        return this;
      },
      json() {
        return this;
      },
    };
    let called = false;
    const next = () => { called = true; };

    const mw = requirePermission('admin.users.manage');
    await mw(req, res, next);
    assert.equal(called, false);
    assert.equal(capturedStatus, 403);
  });

  it('invalidatePermissionCache: 成功导出并不抛出异常', () => {
    assert.doesNotThrow(() => {
      invalidatePermissionCache();
    });
  });
});
