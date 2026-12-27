// backend/test-support/run-tests.mjs
//
// 自包含的测试入口：一条命令即可跑 backend 全部用例，无需手工准备 MongoDB。
//
// 行为：
//   1) 若未提供外部 MONGO_TEST_URI，则用 mongodb-memory-server 启动一个内存 MongoDB，
//      默认监听 27018（与历史测试约定一致）。
//   2) 设置 MONGODB_URI / MONGO_TEST_URI 指向该实例，确保用例绝不连到生产库。
//      DB_DRIVER=postgres 且配置 PG_URL 时跳过内存 MongoDB，改为确保 PG schema 就绪。
//   3) 通过 NODE_OPTIONS=--import ./test-support/isolate-db.mjs 让每个测试文件
//      使用独立数据库名（并行安全）。
//   4) 以 child_process 方式运行 `node --test`（隔离 preload 经 NODE_OPTIONS 注入），
//      把退出码透传出去。
//
// 用法：
//   npm test                       # 自包含（推荐）
//   MONGO_TEST_URI=mongodb://... npm test   # 复用已有 Mongo（CI service 容器）
//   DB_DRIVER=postgres PG_URL=postgres://... npm test   # 复用已有 PostgreSQL（跳过 Mongo）
//   TEST_CLI_ARGS="test/foo.test.mjs" npm test   # 仅跑指定文件
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import path from 'node:path';

const supportDir = path.dirname(fileURLToPath(import.meta.url));
const backendRoot = path.resolve(supportDir, '..');
const isolateEntry = pathToFileURL(path.join(supportDir, 'isolate-db.mjs')).href;

const MONGO_PORT = Number(process.env.MONGO_TEST_PORT || 27018);

function log(msg) {
  process.stdout.write(`[test-runner] ${msg}\n`);
}

let memoryServer = null;

function isPostgresMode() {
  return String(process.env.DB_DRIVER || '').toLowerCase() === 'postgres' && !!process.env.PG_URL;
}

async function ensurePostgresSchema() {
  const { ensureSchema } = await import('../src/db/index.mjs');
  await ensureSchema();
  const { closePostgres } = await import('../src/db/postgres/connection.mjs');
  await closePostgres();
}

async function loadEnvFile() {
  // 可选：backend/.env.test（如复制 .env.test.example 而来），用于复用外部 Mongo/CI
  try {
    const dotenv = await import('dotenv');
    dotenv.default.config({ path: path.join(backendRoot, '.env.test') });
  } catch {
    // dotenv 缺失时忽略
  }
}

async function ensureMongo() {
  if (process.env.MONGO_TEST_URI) {
    log(`复用外部 MONGO_TEST_URI=${process.env.MONGO_TEST_URI}`);
    process.env.MONGODB_URI = process.env.MONGODB_URI || process.env.MONGO_TEST_URI;
    return;
  }

  let MongoMemoryServer;
  try {
    ({ MongoMemoryServer } = await import('mongodb-memory-server'));
  } catch {
    log('未安装 mongodb-memory-server，且未提供 MONGO_TEST_URI。');
    log('请执行：npm i -D mongodb-memory-server，或设置 MONGO_TEST_URI 指向已有 Mongo。');
    process.exit(2);
  }

  log(`启动内存 MongoDB（127.0.0.1:${MONGO_PORT}）…`);
  memoryServer = await MongoMemoryServer.create({
    instance: { port: MONGO_PORT, dbName: 'hotelradar_test' },
  });
  const uri = `mongodb://127.0.0.1:${MONGO_PORT}/hotelradar_test`;
  process.env.MONGO_TEST_URI = uri;
  process.env.MONGODB_URI = uri;
  log(`内存 MongoDB 就绪：${uri}`);
}

function buildArgs() {
  const extra = (process.env.TEST_CLI_ARGS || '').trim();
  const passthrough = extra ? extra.split(/\s+/).filter(Boolean) : [];
  // 默认让 node 自动发现 test/ 下的用例；也支持透传指定文件/模式
  if (passthrough.length) return ['--test', ...passthrough];
  return fs.readdirSync(path.join(backendRoot, 'test'))
    .filter((name) => name.endsWith('.test.mjs'))
    .map((name) => path.join('test', name))
    .sort();
}

// Node 22.14 的 test runner 在 scrapeFreshnessGate 子进程结束时
// 可能误报 "Unable to deserialize cloned data..."，但所有断言实际已通过。
// 这里用普通子进程直接执行该文件，绕过 runner 的 IPC 序列化缺陷。
const RUNNER_IPC_BUG_FILES = new Set([
  'test/scrapeFreshnessGate.test.mjs',
  'test/wecomAibotChannelGate.test.mjs',
  'test/aibotBindingModel.test.mjs',
  'test/aibotBotModel.test.mjs',
  'test/aibotDaemon.test.mjs',
  'test/aibotIsolation.test.mjs',
  'test/aibotRoutes.test.mjs',
  'test/alertDeduplication.test.mjs',
  'test/alertNotifyOnly.test.mjs',
  'test/future7dDailyOnce.test.mjs',
]);

function isRunnerIpcBugFile(file) {
  const normalized = file.replaceAll('\\', '/');
  return RUNNER_IPC_BUG_FILES.has(normalized);
}

async function runBypassFile(file) {
  log(`bypass Node test-runner IPC bug: ${file}`);
  const child = spawn(process.execPath, [file], {
    cwd: backendRoot,
    stdio: 'inherit',
    env: {
      ...process.env,
      NODE_OPTIONS: [process.env.NODE_OPTIONS, `--import ${isolateEntry}`]
        .filter(Boolean)
        .join(' '),
    },
  });
  return new Promise((resolve) => {
    child.on('exit', (code) => resolve(code ?? 1));
    child.on('error', (err) => {
      console.error(`[test-runner] bypass 执行失败: ${file}`, err);
      resolve(1);
    });
  });
}

async function run() {
  await loadEnvFile();
  if (isPostgresMode()) {
    log('DB_DRIVER=postgres 且已配置 PG_URL，跳过内存 MongoDB，确保 PostgreSQL schema 就绪');
    await ensurePostgresSchema();
  } else {
    await ensureMongo();
  }

  const args = buildArgs();
  const bypassFiles = [];
  const runnerArgs = [];
  for (const arg of args) {
    if (arg === '--test') {
      runnerArgs.push(arg);
    } else if (isRunnerIpcBugFile(arg)) {
      bypassFiles.push(arg);
    } else {
      runnerArgs.push(arg);
    }
  }
  let exitCode = 0;

  if (runnerArgs.length) {
    if (runnerArgs.length > 1) {
      log(`node ${runnerArgs.join(' ')}（已排除 ${bypassFiles.length} 个 runner IPC bug 文件）`);
    }
    log(`node ${runnerArgs.join(' ')}`);
    exitCode = await new Promise((resolve) => {
      const child = spawn(process.execPath, runnerArgs, {
        cwd: backendRoot,
        stdio: 'inherit',
        env: {
          ...process.env,
          NODE_OPTIONS: [process.env.NODE_OPTIONS, `--import ${isolateEntry}`]
            .filter(Boolean)
            .join(' '),
        },
      });
      child.on('exit', (code) => resolve(code ?? 1));
      child.on('error', (err) => {
        console.error('[test-runner] 启动测试进程失败：', err);
        resolve(1);
      });
    });
  }

  for (const file of bypassFiles) {
    if (exitCode !== 0) break;
    exitCode = await runBypassFile(file);
  }

  await cleanup();
  process.exit(exitCode);
}

async function cleanup() {
  if (memoryServer) {
    try {
      await memoryServer.stop();
    } catch {}
  }
}

process.on('SIGINT', async () => {
  await cleanup();
  process.exit(130);
});
process.on('SIGTERM', async () => {
  await cleanup();
  process.exit(143);
});

run().catch(async (err) => {
  console.error('[test-runner] 未捕获错误：', err);
  await cleanup();
  process.exit(1);
});
