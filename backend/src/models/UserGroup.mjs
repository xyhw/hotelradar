import mongoose from 'mongoose';

// 机器人分组:一组用户 ↔ 一台机器人 ↔ 一个企微组织。
// 语义:机器人唯一属于一个企微组织,「组配机器人」即声明该组对应的企微组织。
// 边界:与套餐(User.plan 计费档位)、角色权限组(AdminGroups 固定三角色)完全无关,
//       只决定「机器人对哪些用户可见」。成员由后台管理员手工指定。
const userGroupSchema = new mongoose.Schema({
  // 字段级 unique 已定义索引,不再重复 schema.index() 声明(防 Duplicate schema index 警告)
  name: { type: String, required: true, unique: true, trim: true },
  // 备注该组对应哪个企微组织,防止管理多组后混淆
  note: { type: String, default: '', trim: true },
  // 分配的机器人:unique+sparse → 一台机器人最多归一个组(多个 null 组不受影响)
  botRef: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'AibotBot',
    default: null,
    index: { unique: true, sparse: true },
  },
  // 组成员:普通用户 + 管理员都可拉入;机器人可见性按此判定
  userIds: { type: [mongoose.Schema.Types.ObjectId], default: [] },
  createdBy: { type: mongoose.Schema.Types.ObjectId, default: null },
}, { timestamps: true });

// 始终注册 Mongoose 模型（MongoDB 路径保持完全不变）
const mongoModel = mongoose.models.UserGroup || mongoose.model('UserGroup', userGroupSchema);
const UserGroup = mongoModel;

// 驱动切换：DB_DRIVER=postgres 且配置 PG_URL 时，默认导出改为 PostgreSQL 实现
const usePg =
  String(process.env.DB_DRIVER || 'mongo').toLowerCase() === 'postgres' && !!process.env.PG_URL;

export default usePg
  ? (await import('../db/postgres/models.mjs')).PgUserGroup
  : mongoModel;
export { UserGroup };
