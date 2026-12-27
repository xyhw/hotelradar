// 手机号字段契约（2026-10-26 用户拍板）：注册用户增加手机号字段（非必填），
// 用于飞书机器人按手机号自动匹配已有 App 账号（免口令配对）。
// 权限实测：飞书 contact API 返回 mobile（如 +8613510300720）；外部用户报
// 41050 no user authority → 手机号解析必须把 +86 前缀剥掉再匹配。
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import jwt from 'jsonwebtoken';
import { createServer } from 'node:http';
import express from 'express';
import mongoose from 'mongoose';

import authRoutes from '../src/routes/auth.mjs';
import UserModel from '../src/models/User.mjs';
import { connectTestDb, disconnectTestDb, isPg } from '../test-support/db.mjs';
import { normalizePhone, isValidPhone } from '../src/util/phone.mjs';
import '../src/models/User.mjs';
import { rawMongooseModel } from '../test-support/db.mjs';

const User = rawMongooseModel('User');

const authSource = readFileSync(new URL('../src/routes/auth.mjs', import.meta.url), 'utf8');

describe('手机号字段契约', () => {
  it('normalizePhone：+86/86 前缀剥离、空格横线清理、非法输入返回空串', () => {
    assert.equal(normalizePhone('+8613510300720'), '13510300720', '飞书 mobile 带 +86 前缀须剥掉');
    assert.equal(normalizePhone('8613510300720'), '13510300720');
    assert.equal(normalizePhone('135-1030 0720'), '13510300720');
    assert.equal(normalizePhone('1351030072'), '', '位数不足返回空串');
    assert.equal(normalizePhone(''), '');
    assert.equal(normalizePhone(null), '');
    assert.equal(normalizePhone('abc'), '');
  });

  it('isValidPhone：大陆手机号 1[3-9] 开头 11 位', () => {
    assert.equal(isValidPhone('13510300720'), true);
    assert.equal(isValidPhone('+8613510300720'), true);
    assert.equal(isValidPhone('12345678901'), false);
    assert.equal(isValidPhone(''), false);
  });

  it('User schema：phone 字段非必填 + sparse 唯一索引', () => {
    const p = User.schema.path('phone');
    assert.ok(p, 'User schema 须有 phone 路径');
    assert.ok(!p.isRequired, 'phone 非必填');
    const idx = User.schema.indexes().find(([f]) => f && f.phone);
    assert.ok(idx, 'phone 须有索引');
    assert.equal(idx[1].unique, true, 'phone 唯一');
    assert.equal(idx[1].sparse, true, 'sparse：未填写手机号的账号互不冲突');
  });

  it('register 路由：接受可选 phone + 校验 + 查重 + 落库', () => {
    assert.ok(authSource.includes("normalizePhone(req.body?.phone"), 'register 须解析 phone');
    assert.ok(authSource.includes("if (phone && !isValidPhone(phone))"), 'register 须校验手机号格式');
    assert.ok(authSource.includes("'手机号已被绑定'"), 'register 须对已占用手机号返回 409');
    assert.ok(/User\.create\(\{[\s\S]*?phone,/.test(authSource), 'User.create 须写入 phone');
  });

  it('PATCH /profile：支持补填/更新手机号（老用户后补绑定路径）', () => {
    assert.ok(/router\.patch\('\/profile'[\s\S]*?phone/.test(authSource), '/profile 须处理 phone');
    assert.ok(authSource.includes("'手机号已被绑定'") || authSource.includes('手机号已被'), '/profile 查重文案');
  });

  it('toUserPayload：下发 phone 供 H5 回显', () => {
    assert.ok(/toUserPayload[\s\S]*?phone: user\.phone/.test(authSource), 'payload 须含 phone');
  });

  it('PATCH /profile：传空手机号必须真正清除数据库绑定', async () => {
    if (!isPg) return;
    await connectTestDb();
    const user = await UserModel.create({
      username: `phone-clear-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      phone: '13510300720',
    });

    const app = express();
    app.use(express.json());
    app.use('/api/auth', authRoutes);
    const server = createServer(app);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${server.address().port}`;
    const token = jwt.sign({ userId: String(user._id) }, process.env.JWT_SECRET || 'dev_secret');
    const response = await fetch(`${base}/api/auth/profile`, {
      method: 'PATCH',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ nickname: user.nickname, phone: '' }),
    });
    await new Promise((resolve) => server.close(resolve));
    assert.equal(response.status, 200);

    const stored = await UserModel.findById(user._id).lean();
    assert.equal(stored.phone ?? undefined, undefined, 'phone 字段应被删除而非保留旧值');
    await UserModel.deleteOne({ _id: user._id });
    await disconnectTestDb();
  });
});
