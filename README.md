# HotelRadar v1.01（生产交付树）

主目录**只保留生产交付**相关内容。历史/开发/冻结材料在 `_archive/`。

## 生产目录

```text
/home/bttme/hotelradar-v1.01
├── backend/                 # API · 调度 · 采集（唯一后端）
├── admin/                   # 桌面运营后台
├── frontend-h5/             # 主用户端 H5（亦含移动管理面）
├── shared/                  # 跨端共享模块
├── docs/                    # 生产文档（RUNBOOK / API 等）
├── ops/                     # 运维与验收脚本
├── docker-compose.yml       # 最小生产编排（app + mongo）
├── Dockerfile               # 后端镜像
├── Dockerfile.app           # 后端 + H5 静态资源一体化镜像
├── ecosystem.config.json    # 进程守护（PM2）
├── .env.example / .env.production
└── _archive/                # 非生产：历史、开发、冻结小程序等
```

## 子系统

| 目录 | 角色 | 默认端口 |
|---|---|---|
| `backend/` | 唯一 API / 调度 / 采集 | `3000` |
| `admin/` | 桌面运营后台 | `5175`（开发预览） |
| `frontend-h5/` | 用户端 + 移动管理 | `5173`（开发预览） |
| `shared/` | 共享常量/目录 | — |

> 微信小程序原 `frontend/` 已冻结并迁入 `_archive/.../frozen-frontend/`，不参与生产交付。

## 生产启动（最小）

```bash
# 配置环境变量（至少 JWT_SECRET 等）
cp .env.example .env   # 或使用 .env.production

# 最小生产栈
docker compose -f docker-compose.yml up -d --build

# 健康检查
curl -s http://127.0.0.1:3000/health
curl -s http://127.0.0.1:3000/api/health
```

`Dockerfile.app` 会构建 `frontend-h5` 并打进镜像的 `public/`，由 backend 一并托管。

## 进程守护（非 Docker 时）

```bash
pm2 startOrReload ecosystem.config.json
pm2 ls
```

## 文档与验收

- 普通用户上手指南：`docs/USER_GUIDE.md`
- 运行手册：`docs/RUNBOOK.md`
- API：`docs/API_GUIDE.md`
- 对齐矩阵：`docs/admin-h5-alignment.md`
- Smoke：`bash ops/scripts/smoke.sh`
- 测试指南：`docs/TESTING.md`
- 归档清单：`_archive/2026-08-03-workspace-cleanup/MANIFEST.md`

## 明确不在主目录的内容

| 原内容 | 现位置 |
|---|---|
| 冻结微信小程序 | `_archive/.../frozen-frontend/` |
| 开发 compose / 旧 deploy 脚本 | `_archive/.../deploy-configs|deploy-scripts/` |
| 本地开发说明 LOCAL_DEV | `_archive/.../dev-docs/` |
| 历史 md / tar / legacy 源码 | `_archive/2026-08-03-workspace-cleanup/` |
