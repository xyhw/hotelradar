import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import '../src/models/User.mjs';
import { rawMongooseModel } from '../test-support/db.mjs';

const User = rawMongooseModel('User');

describe('User 全局告警策略字段', () => {
  it('全局默认策略仅支持 private 与 both', () => {
    const schemaPath = User.schema.paths.alertPushMode;
    assert.ok(schemaPath, '缺少 alertPushMode');
    assert.deepEqual(schemaPath.enumValues, ['private', 'both']);
  });

  it('新用户默认仅私聊', () => {
    const user = new User({ username: 'alert-mode-default-user', passwordHash: 'x' });
    assert.equal(user.alertPushMode, 'private');
  });

  it('User 不再存个人群 Webhook 告警路由字段', () => {
    const paths = Object.keys(User.schema.paths);
    for (const path of ['wecomBotKey', 'pushChannel', 'wecomMentionMobile']) {
      assert.ok(!paths.includes(path), `不应继续保留 ${path}`);
    }
  });
});
