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
- 复用本地/外部 PostgreSQL：设置 `DB_DRIVER=postgres` 与 `PG_URL` 后，`npm test` 会跳过内存 MongoDB 并自动确保 schema 就绪，例如 `DB_DRIVER=postgres PG_URL=postgres://postgres@127.0.0.1:5432/hotelradar_test npm test`（`TEST_CLI_ARGS` 用法不变；PG 模式不按文件隔离数据库，全量建议逐文件串行执行）。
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

## 云端远程测试 / 部署 / 清理（ops/scripts）

面向已部署环境（默认 `http://113.44.133.77:3000`）的脚本。原则：所有需要在服务器
执行的内容都由 Node 生成「无 BOM 文本」再经 `ssh` stdin 交给远端 `bash`/`psql`，
命令行不拼接业务文本，规避 PowerShell 引号、`$()`、CRLF/BOM 破坏（详见 `ops/scripts/lib/remote.mjs`）。

- 功能/旅程测试：`node ops/scripts/func-test-remote.mjs`、`node ops/scripts/user-journey-remote.mjs`；
  加 `--cleanup` 会在结束时立即删除本脚本创建的测试用户及其业务数据。
- 用户清理：`node ops/scripts/test-cleanup.mjs --username <name>`（或 `--like 'ftest_%'` 批量、`--dry-run` 只列不删）。
  PG 主键是 `_id`（历史脚本误用 `select id` 会报错，已修复）。
- 只读部署：`node ops/scripts/deploy.mjs`（`--dry-run` 只校验目标 SHA）。云端只做
  `git fetch + reset --hard origin/<branch>`，禁止在服务器上提交；部署前会把当前镜像打成
  `pre-<sha>-<ts>` 回滚标签。
- 调度测试提速：设置 `SCHEDULER_CHECK_CRON='*/1 * * * *'` 可缩短调度检查周期；
  停采窗口判定支持注入小时（`checkScrapeWindowAsync(entitlements, hour)`），不依赖真实时间。

## 静态检查（轻量 lint）

- 后端：`cd backend && npm run check:syntax` —— 对 `backend/src` 全部 `.mjs` 递归 `node --check`
  （语法/解析层零依赖检查），已接入 CI 的 `backend` 与 `backend-pg` 两个 job。
- 桌面 Rust：CI 用 `cargo fmt --check`（`desktop/src-tauri`）。本地若报 `cargo-fmt.exe` 缺失，
  先 `rustup component add rustfmt`；统一格式用 `cargo fmt`。

## 桌面端联调提速（环境变量）

桌面 Tauri 客户端的后台循环间隔均可用环境变量覆盖（缺省为生产值，测试时缩短即可免等待）：

- `HR_CTRIP_SCHED_FIRST_SECS`：调度首次延迟（默认 15s）
- `HR_CTRIP_SCHED_TICK_SECS`：调度轮询认领间隔（默认 60s）
- `HR_CTRIP_COLLECT_WAIT_SECS`：采集触发后等待（默认 6s）
- `HR_OUTBOX_SYNC_SECS`：离线队列同步间隔（默认 20s）
- `HR_CTRIP_SCHED_PAUSED=1`：暂停本地调度轮询
