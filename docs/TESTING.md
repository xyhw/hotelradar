# 测试指南

本文说明本项目各子系统的测试如何运行、依赖什么，以及跨平台与 CI 约定。

## 快速开始

```bash
# 后端（推荐：自包含，自动起内存 MongoDB，无需手工准备数据库）
cd backend
npm install          # 首次：会安装 mongodb-memory-server
npm test

# 前端 H5
cd frontend-h5
npm install
npm test

# 运营后台
cd admin
npm install
npm test

# 桌面端（Tauri 采集脚本单测）
cd desktop
npm test
```

## 后端测试基建

- 一条命令、零外部依赖：`npm test` 由 `backend/test-support/run-tests.mjs` 驱动。未提供 `MONGO_TEST_URI` 时，它会用 `mongodb-memory-server` 在 `127.0.0.1:27018` 启动一个内存 MongoDB（与历史测试约定端口一致），跑完自动关闭。
- 绝不连生产库：运行器与用例统一从 `MONGODB_URI` / `MONGO_TEST_URI` 取地址，默认指向测试实例。`backend/.env.example` 的 `MONGODB_URI` 指向的是业务库，不要用它来跑测试。
- 按文件隔离数据库：`backend/test-support/isolate-db.mjs` 经 `--import` 在每个测试子进程加载，把 URI 里的数据库名改写为“基础名 + 文件 tag”。这样多个 `.test.mjs` 并行 `dropDatabase()` / `deleteMany()` 不会互相串数据（此前随机失败即此原因）。关闭隔离（排查用）：`TEST_DB_ISOLATION=off npm test`。
- 复用外部 Mongo（CI）：设置 `MONGO_TEST_URI` 即可跳过内存实例，例如 `MONGO_TEST_URI=mongodb://127.0.0.1:27018/hotelradar_test npm test`；也可复制 `backend/.env.test.example` 为 `backend/.env.test` 填写（运行器会自动加载）。
- 只跑部分文件：`TEST_CLI_ARGS="test/api-smoke.test.mjs" npm test`。
- 绕过运行器：`npm run test:direct`（等价 `node --test`），要求已自行准备好 Mongo。

### 关于 Redis

后端在无 Redis 时会“降级启动”（记录告警后继续），因此测试不强制依赖 Redis。`api-smoke` 会显式以 `REDIS_DISABLED=true` 启动被测服务。

## 跨平台约定

- 源码/脚本统一 LF（见 `.gitattributes`）。做“源码字符串断言”的测试应先归一化换行（`text.replace(/\r\n/g, '\n')`），避免 Windows 检出 CRLF 导致误判。
- 拼接/断言路径用 `node:path`（`path.join`），不要硬编码 `/`。
- 启动子进程用 `process.execPath`，`cwd` 用 `fileURLToPath(new URL(...))`，不要用 `URL.pathname`（Windows 下会得到 `/D:/...` 导致 ENOENT）。
- 不要依赖 `grep`/`cmd.exe` 等 shell；源码检索用 Node 递归读文件实现。

## CI

见仓库根 `.github/workflows/ci.yml`：并行跑 backend / frontend-h5 / admin / desktop 的测试与构建。backend 在 CI 中用 `mongo:7` service 容器（`MONGO_TEST_URI`），无需下载内存 MongoDB 二进制。
