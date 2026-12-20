# HotelRadar API 指南（按当前实现）

更新时间：2026-03-27
Base URL：`http://localhost:3000`（dev compose 常用 `3003`）
API 前缀：`/api`

> 说明：本文档以当前代码真实行为为准（`backend/src/routes/*.mjs`），优先可联调，不写理想态。

---

## 0) 通用约定

### 鉴权
- 需要登录的接口：`Authorization: Bearer <token>`
- 未登录返回：`401 { "error": "未登录" }`（或 token 无效相关 401）

### 统一健康检查
- `GET /health`
- `GET /api/health`

返回示例：
```json
{
  "status": "ok",
  "timestamp": "2026-03-27T04:06:43.671Z",
  "version": "0.1.0",
  "env": "development"
}
```

---

## 1) 认证 auth

### 1.1 微信登录
`POST /api/auth/wx-login`

Body:
```json
{ "code": "wx.login 返回 code" }
```

成功返回：
```json
{
  "token": "...",
  "user": {
    "id": "...",
    "nickname": "...",
    "plan": "free|pro|enterprise|api",
    "planExpiry": "...",
    "hotelLimit": 1,
    "role": "staff|admin|..."
  }
}
```

### 1.2 开发登录（仅非 production）
- `GET /api/auth/dev-login?openid=xxx`
- `POST /api/auth/dev-login`

GET Query / POST Body 二选一均可：
```json
{ "openid": "dev-openid" }
```

返回：同 wx-login（含 `token` + `user`）。

### 1.3 当前用户
`GET /api/auth/me`（需登录）

### 1.4 更新资料
`PATCH /api/auth/profile`（需登录）

Body 可选字段：
```json
{
  "nickname": "...",
  "avatarUrl": "...",
  "hotel": "..."
}
```

### 1.5 告警通知配置（v2 起，企微群机器人）

`GET /api/auth/me/notification-config`（需登录）— 返回脱敏视图：
```json
{
  "pushChannel": "wecom_bot | null",
  "wecomBotKeyBound": true,
  "wecomBotKeyMasked": "693a****6666",
  "wecomMentionMobile": "13800001111,13900002222"
}
```

`PATCH /api/auth/me/notification-config`（需登录）— Body 可选字段：
- `wecomBotKey`：完整 webhook URL 或纯 key（36 位 UUID）；空串代表解绑（自动把 pushChannel 回落 null）
- `pushChannel`：`"wecom_bot"` 或 `null`（设 wecom_bot 需先绑 key）
- `wecomMentionMobile`：企微手机号逗号分隔，非法项被过滤，最多 3 个

`POST /api/auth/me/wecom-bot/test`（需登录）— 向已绑定的企微群立刻发一条测试消息，群内亲见才算绑定成功；发送失败返回 502 + `errorType`（invalid_key / rate_limited / network_error / bad_response / api_error）。

---

## 2) 酒店 hotels

### 2.1 搜索酒店
`GET /api/hotels/search?providerId=jinjiang&q=关键词&city=城市`（需登录）

`providerId` 为必填，可选值为 `jinjiang`、`huazhu`。

返回体：`{ results: [...], meta: {...}|null, errors: string[] }`。

> `errors` 为各 provider 的失败原因数组，元素形如 `"[<providerId>] <原因>"`（例如 `"[ctrip] 云端携程采集已停用，请在桌面版「本地携程采集」中直接搜索酒店"`）。当 `results` 为空且 `errors` 非空时，前端会以 toast 提示首条错误（去掉前缀）。注意：云端携程采集默认停用（`CLOUD_CTRIP_ENABLED` 非 `true` 时短路返回该提示），携程搜索请在桌面版「本地携程采集」中进行。

### 2.2 附近酒店
`GET /api/hotels/nearby?lat=31.2&lng=121.4&radius=3`（需登录）

### 2.3 我的酒店列表（用户添加的酒店）
`GET /api/hotels/monitor`（需登录）

> 语义说明：`MonitorList` 集合表示用户添加的“我的酒店”；每条记录内嵌 `competitorHotels[]` 为其竞争圈。

### 2.4 添加我的酒店
`POST /api/hotels/monitor`（需登录）

Body:
```json
{
  "hotelId": "JJ123",
  "providerId": "jinjiang",
  "providerHotelId": "JJ123",
  "name": "酒店名",
  "brand": "可选",
  "city": "可选",
  "lat": 31.2,
  "lng": 121.4
}
```

返回：
```json
{ "ok": true, "item": { "...": "..." } }
```

### 2.5 移除我的酒店
`DELETE /api/hotels/monitor/:hotelId`（需登录）

返回：
```json
{ "ok": true }
```

---

## 3) 采集 monitor

### 3.1 采集状态
`GET /api/monitor/status`（需登录）

返回：
```json
{
  "statuses": [
    {
      "hotelId": "...",
      "name": "...",
      "lastScrape": "...",
      "lastDate": "YYYY-MM-DD",
      "hasToday": true
    }
  ]
}
```

### 3.2 手动触发采集
`POST /api/monitor/refresh`（需登录 + 套餐要求 `pro|enterprise|api`）

Body（可选 hotelId，不传表示全量触发）：
```json
{ "hotelId": "JJ123" }
```

返回：
```json
{ "ok": true, "message": "已触发 N 家酒店采集，结果将在1-3分钟内更新" }
```

### 3.3 历史数据
`GET /api/monitor/history/:hotelId?days=7`（需登录）

### 3.4 竞争圈对比（v2 M2 起；premium 字段 v2 M4 起）
`GET /api/monitor/compare/:hotelId`（需登录 + 套餐要求 `pro|enterprise|api`）

基础字段（所有套餐）：
```json
{
  "matrix": [], "events": [], "mySeries": [], "competitorSeries": {},
  "competitorRooms": {}, "myRooms": [], "updatedAt": "..."
}
```

高级对比字段（`premiumCompareEnabled=true` 套餐才有；free 响应直接删除以下三字段）：
```json
{
  "weekendPremium": {
    "mine": { "weekendAvg": 268, "weekdayAvg": 251, "premiumPct": 6.8, "weekendSamples": 7, "weekdaySamples": 19, "sufficient": false },
    "competitors": { "<hotelId>": { "..." : "同 mine 结构" } }
  },
  "gapTrends": {
    "<hotelId>": {
      "days7":  { "series": [{ "date": "...", "gap": -25 }], "latest": -25, "days": 7, "sufficient": false, "projectedWeekendGap": null },
      "days30": { "..." : "同 days7 结构" }
    }
  },
  "stockCompare": { "rows": [ { "hotelId": "...", "hotelName": "...", "soldOutRate": 11, "isMine": false, "opportunity": false } ] }
}
```

- `weekendPremium.sufficient`：严格门槛 `weekendSamples>=8 且 weekdaySamples>=16`；不足时前端展示「数据积累中」，`projectedWeekendGap` 为 null（不推演）
- `gap` 口径 = 竞对价 − 我的价（负 = 对方更便宜）；序列为按日均价（同日多次采集聚合为一天一点）
- `compare:userId:hotelId` Redis 缓存 30 分钟，竞对落库后主动失效（生产 REDIS_DISABLED=true 时静默降级）

### 3.5 竞对下钻对比
`GET /api/monitor/compare/:hotelId/competitor/:competitorHotelId`（需登录 + 套餐要求同 3.4）

premium 套餐响应额外含 `gapTrend`（days7/days30）与 `weekendPremium`（mine/competitor 两方）。

### 3.6 AI 建议
`GET /api/ai-advice`（概览）/ `GET /api/ai-advice/:hotelId`（详情，需登录）

详情响应含 `advice.actionData.reasonSignals`（信号权重学习输入）与 `advice.summary`（可能含竞对信号文案，如「竞对 N 家价格低于你」）。前端详情路由：`/decision/ai/:hotelId`（v2 M4 起替代旧 `/analytics/:hotelId`，旧路径自动重定向）。

---

## 4) 预警 alerts

### 4.1 预警列表
`GET /api/alerts?hotelId=...&type=...&unread=true`（需登录）

返回：
```json
{ "alerts": [ ... ], "unreadCount": 0 }
```

### 4.2 标记已读
`PATCH /api/alerts/read`（需登录）

Body（可选 ids，不传表示全部标记）：
```json
{ "ids": ["id1", "id2"] }
```

返回：
```json
{ "ok": true }
```

---

## 5) 报表 reports

> v2 M6 起 H5 端死页已移除（`/reports` 前端重定向至 `/hotel`）；以下接口保留供脚本/第三方使用。

### 5.1 日报
`GET /api/reports/daily/:hotelId?date=YYYY-MM-DD`（需登录）

### 5.2 周报
`GET /api/reports/weekly/:hotelId`（需登录 + 套餐要求 `pro|enterprise|api`）

### 5.3 月报
`GET /api/reports/monthly/:hotelId`（需登录 + 套餐要求 `pro|enterprise|api`）

### 5.4 有数据日期列表
`GET /api/reports/list?hotelId=...`（需登录）

---

## 6) 订单 orders

### 6.1 订单列表
`GET /api/orders`（需登录）

### 6.2 创建订单
`POST /api/orders/create`（需登录）

Body:
```json
{
  "plan": "pro|enterprise",
  "months": 1
}
```

返回：
```json
{
  "ok": true,
  "orderId": "HR...",
  "amount": 9900,
  "payParams": { "mock": true }
}
```

### 6.3 微信回调
`POST /api/orders/notify`

说明：当前实现下生产环境会严格校验，未完成签名配置将阻止真实下单流程。

---

## 7) 管理后台 admin（全部需 admin 权限）

前置：`router.use(authenticate, requireAdmin)`

### 7.1 用户管理
- `GET /api/admin/users?page=1&limit=20&plan=...&q=...`
- `PATCH /api/admin/users/:id/plan`
- `PATCH /api/admin/users/:id/role`
- `PATCH /api/admin/users/:id/active`
- `DELETE /api/admin/users/:id`

### 7.2 后台数据
- `GET /api/admin/stats`
- `GET /api/admin/dashboard`
- `GET /api/admin/monitors`

### 7.3 运营管理
- `DELETE /api/admin/alerts/:id`
- `PATCH /api/admin/orders/:id/status`
- `GET /api/admin/logs?page=1&limit=50&action=...&result=...`

### 7.4 系统配置
- `GET /api/admin/config`
- `POST /api/admin/config`

---

## 8) 当前 smoke 覆盖（脚本）

文件：`ops/scripts/smoke.sh`

已覆盖：
- `/health` 200
- `/api/health` 200
- `/api/auth/dev-login` 获取 token
- `/api/auth/me` 401/200
- `/api/admin/dashboard` 401/200
- `/api/admin/monitors` 401/200

运行：
```bash
./ops/scripts/smoke.sh
```

可选变量：
```bash
BASE_URL=http://127.0.0.1:3000 SMOKE_OPENID=test-openid ./ops/scripts/smoke.sh
```
