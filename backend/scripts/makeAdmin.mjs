#!/usr/bin/env node
// 把指定用户名提升为管理员（部署后创建首个管理员用）
// 用法：
//   docker compose exec app node scripts/makeAdmin.mjs <username> [admin|super_admin]
// 说明：注册接口固定创建 role=user，故首个管理员需用本脚本提升。
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
// 与 backend/src/app.mjs 同级的 dist 根，保证 import 路径一致
process.chdir(path.join(__dirname, '..'));

const username = String(process.argv[2] || '').trim();
const role = String(process.argv[3] || 'super_admin').trim();

if (!username) {
  console.error('用法: node scripts/makeAdmin.mjs <username> [admin|super_admin]');
  process.exit(1);
}
if (!['admin', 'super_admin'].includes(role)) {
  console.error('role 只能是 admin 或 super_admin');
  process.exit(1);
}

(async () => {
  const { DB_DRIVER, connectDatabase, ensureSchema } = await import('../src/db/index.mjs');
  console.log(`[makeAdmin] 驱动: ${DB_DRIVER}`);
  await connectDatabase();
  if (DB_DRIVER === 'postgres') await ensureSchema();

  const User = (await import('../src/models/User.mjs')).default;
  const user = await User.findOne({ username });
  if (!user) {
    console.error(`[makeAdmin] 未找到用户: ${username}。请先在 H5 注册该账号。`);
    process.exit(1);
  }
  await User.updateOne({ _id: user._id }, { $set: { role } });
  console.log(`[makeAdmin] 已将 ${username} 提升为 ${role}`);
  process.exit(0);
})().catch((e) => {
  console.error('[makeAdmin] 失败:', e.message);
  process.exit(1);
});
