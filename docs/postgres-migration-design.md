# MongoDB → PostgreSQL 双驱动迁移设计

> 状态：设计阶段（Phase 1）
> 目标：保留 MongoDB 实现不动，新增 PostgreSQL 实现，通过 `DB_DRIVER` 环境变量切换。
> 迁移完成后，生产环境使用 PostgreSQL；MongoDB 保留作为回滚路径，直到验收通过。

## 1. 指导原则

1. **MongoDB 一行不改**。所有现有 `backend/src/models/*.mjs` 保持原样，可随时回滚。
2. **`_id` 字段名必须保留**。前后端共有 586 + 31 处依赖 `_id`，改为 `id` 会造成大面积破坏。
3. **数据用 JSONB 承载嵌套结构**。`rooms[]`、`futurePrices[]`、`nearby[]` 等嵌套数组存 JSONB 而非拆表，保证读写语义与 MongoDB 一致，避免 JOIN 爆炸。
4. **查询走适配层**。提供与 Mongoose 常用 API 同形的方法集，调用点尽量少改。
5. **分模块交付**，每模块附测试，未迁移模块回落到 MongoDB。

## 2. 切换开关

```
DB_DRIVER=mongo    # 默认，当前行为，零风险
DB_DRIVER=postgres # 启用 PG 实现
PG_URL=postgres://user:pass@host:5432/hotelradar
```

未设置 `PG_URL` 时强制回落 mongo，避免配置缺失导致启动失败。

## 3. 表结构设计要点

### 3.1 通用约定

| 项 | 规则 |
|---|---|
| 主键 | `_id TEXT PRIMARY KEY`，存 24 位 ObjectId 十六进制字符串，兼容现有前端 |
| 时间 | `TIMESTAMPTZ`；Mongo `Date` 直接映射 |
| 嵌套对象/数组 | `JSONB`（`rooms`、`futurePrices`、`nearby`、`basis`、`value`…） |
| 枚举 | `TEXT` + `CHECK` 约束（与 Mongoose enum 一致） |
| 空字符串 vs null | 保留 Mongoose 的 `default: ''` 语义，用 `DEFAULT ''` |
| 索引 | 按 Mongoose `index: true` / `unique` / 复合索引 1:1 建立 |

### 3.2 核心表（高价值、高频访问）

#### users

```sql
CREATE TABLE users (
  _id            TEXT PRIMARY KEY,
  openid         TEXT UNIQUE,
  wechat_open_id TEXT UNIQUE,
  wechat_union_id TEXT,
  username       TEXT UNIQUE,
  email          TEXT UNIQUE,
  phone          TEXT UNIQUE,
  email_verified BOOLEAN NOT NULL DEFAULT false,
  email_verified_at TIMESTAMPTZ,
  password_hash  TEXT,
  nickname       TEXT NOT NULL DEFAULT '',
  ...
);
```

**注意**：Mongo 的 `sparse: true` 允许大量 null 并存于唯一索引。PG 的 `UNIQUE` 允许多个 NULL（符合 PG 标准），但**不允许多个空字符串**。因此这类字段未设置时统一存 `NULL`，不存 `''`。

#### scrape_records（最核心、数据量最大）

```sql
CREATE TABLE scrape_records (
  _id              TEXT PRIMARY KEY,
  user_id          TEXT NOT NULL REFERENCES users(_id),
  hotel_id         TEXT NOT NULL,
  provider_id      TEXT NOT NULL,
  provider_hotel_id TEXT NOT NULL,
  hotel_name       TEXT NOT NULL DEFAULT '',
  date             TEXT NOT NULL,          -- YYYY-MM-DD
  check_in         TEXT,
  check_out        TEXT,
  min_price        INTEGER NOT NULL DEFAULT 0,
  avg_price        INTEGER NOT NULL DEFAULT 0,
  max_price        INTEGER NOT NULL DEFAULT 0,
  sold_out_rate    NUMERIC,
  rooms            JSONB NOT NULL DEFAULT '[]',
  future_prices    JSONB NOT NULL DEFAULT '[]',
  nearby           JSONB NOT NULL DEFAULT '[]',
  point_advice     JSONB,
  scraped_at       TIMESTAMPTZ,
  served_at        TIMESTAMPTZ,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX ON scrape_records (user_id, hotel_id, date DESC);
CREATE INDEX ON scrape_records (hotel_id, scraped_at DESC);
```

**分区策略（数据量上来后启用）**：按 `created_at` 月分区，`PARTITION BY RANGE (created_at)`。历史数据可 `DETACH PARTITION` 归档，不影响热数据查询。

#### monitor_lists

嵌套的 `candidates[]`、`competitors[]` 存 JSONB；`user_id + hotel_id` 建唯一索引。

### 3.3 其余表

按同样规则映射，共 26 张。完整 DDL 在 `backend/src/db/postgres/schema.sql`。

## 4. 适配层设计

```js
// backend/src/db/index.mjs
export function getModel(name) {
  return DB_DRIVER === 'postgres' ? pgModels[name] : mongoModels[name];
}
```

适配层提供与 Mongoose 同形的方法：

| Mongoose | PG 实现 |
|---|---|
| `Model.find(filter)` | `SELECT * WHERE ...` + 自动列名映射 |
| `.findOne()` / `.findById()` | 同上 + `LIMIT 1` |
| `.lean()` | 直接返回 plain object（适配层本身就是 plain） |
| `findOneAndUpdate(filter, update)` | `UPDATE ... WHERE ... RETURNING *`（单语句即原子） |
| `.countDocuments()` | `SELECT count(*)` |
| `.aggregate([...])` | **需逐个手写 SQL**（46 处，最耗时） |
| `.save()` | `INSERT ... ON CONFLICT DO UPDATE` |

## 5. 分阶段计划

| 阶段 | 范围 | 交付物 |
|---|---|---|
| **P1** | 设计 + schema.sql + 适配层骨架 + 连接切换 | 本文档、`schema.sql`、`db/index.mjs` |
| **P2** | 试点：User + Hotel + SystemConfig | 3 个模型 PG 实现 + 单测 |
| **P3** | 核心业务：MonitorList + ScrapeRecord + ScrapeJob | 含桌面上传链路打通 |
| **P4** | 告警与积分：Alert + AlertRule + Credit* | 含原子扣减实现 |
| **P5** | 机器人/飞书/管理后台 | 剩余模型 |
| **P6** | 46 处聚合管道改写 | 逐条测试 |
| **P7** | 双写灰度 + 数据迁移脚本 + 验收 | 上线 |

## 6. 风险与对策

| 风险 | 对策 |
|---|---|
| 聚合管道语义偏差 | 每处改写配单测；用 Mongo 与 PG 双跑对比结果 |
| 并发原子性（抢任务/扣积分） | `SELECT FOR UPDATE` / `UPDATE ... RETURNING` + 并发测试 |
| 唯一索引 NULL 语义差异 | 未设置字段存 NULL；迁移脚本清洗空串 |
| part 阶段双驱动并存导致不一致 | 未迁移模块明确回落 Mongo，不混写同一表 |
| 磁盘/内存 | PG 更省；`shared_buffers` 限 128MB |
