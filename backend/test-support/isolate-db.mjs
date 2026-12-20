// backend/test-support/isolate-db.mjs
//
// 通过 `node --import ./test-support/isolate-db.mjs --test` 在每个测试子进程加载。
//
// 作用：让每个测试文件运行在自己的数据库里（数据库名 = 基础库名 + 该文件的 tag），
// 避免多个 .test.mjs 并行执行时互相 dropDatabase / deleteMany 串数据。
//
// 做法：不侵入任何用例——对 mongoose 的 connect 入口与全局的 MONGODB_URI /
// MONGO_TEST_URI（含各文件的 *_FUTURE7D、*_ALERT_READ、*_FRESHNESS_GATE 等变体）
// 做透明改写，只把 URI 里的数据库名替换成带 tag 的名字。host/port/参数一律不动。
//
// 若显式设置 TEST_DB_ISOLATION=off，则完全不改写（用于排查问题）。
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

function baseNameFromUri(uri) {
  if (typeof uri !== 'string' || !uri) return '';
  const noQuery = uri.split('?')[0];
  const idx = noQuery.lastIndexOf('/');
  if (idx < 0) return '';
  return noQuery.slice(idx + 1);
}

function withDbName(uri, newName) {
  if (typeof uri !== 'string' || !uri) return uri;
  const qIdx = uri.indexOf('?');
  const query = qIdx >= 0 ? uri.slice(qIdx) : '';
  const withoutQuery = qIdx >= 0 ? uri.slice(0, qIdx) : uri;
  const idx = withoutQuery.lastIndexOf('/');
  if (idx < 0) return uri;
  const prefix = withoutQuery.slice(0, idx + 1);
  return `${prefix}${newName}${query}`;
}

function tagFromFile(file) {
  if (!file) return 'default';
  const base = path.basename(file).replace(/\.test\.mjs$/i, '').replace(/\.mjs$/i, '');
  // 清理成合法且短的 database 名片段
  const slug = base.replace(/[^A-Za-z0-9_]/g, '_').slice(0, 40);
  const hash = createHash('sha1').update(file).digest('hex').slice(0, 6);
  return `${slug}_${hash}`;
}

function computeTag() {
  const argv1 = process.argv[1] || '';
  const file = argv1.endsWith('.mjs') ? argv1 : '';
  if (file && !file.endsWith('.test.mjs')) return null; // 非测试文件，不改写
  if (file) return tagFromFile(file);
  // 没有文件信息：退化为按进程
  return `pid_${process.pid}`;
}

function shouldIsolate() {
  return String(process.env.TEST_DB_ISOLATION || '').toLowerCase() !== 'off';
}

const tag = computeTag();

if (tag !== null && shouldIsolate()) {
  const suffix = `_t_${tag}`;

  function rewrite(uri) {
    if (typeof uri !== 'string' || !uri) return uri;
    if (!/^mongodb(\+srv)?:\/\//i.test(uri)) return uri;
    const base = baseNameFromUri(uri);
    if (!base) return uri; // 没有库名，无法改写
    if (base.endsWith(suffix)) return uri; // 已改写，幂等
    return withDbName(uri, `${base}${suffix}`);
  }

  for (const key of Object.keys(process.env)) {
    if (key === 'MONGODB_URI' || key === 'MONGO_TEST_URI' || key.startsWith('MONGO_TEST_URI_')) {
      process.env[key] = rewrite(process.env[key]);
    }
  }

  // 兜底：即便用例里硬编码了 URI 而没读环境变量，也无法在此改写；
  // 但当前仓库的连库用例均通过环境变量或下方 mongoose 钩子进入。
  try {
    const mod = await import('mongoose');
    const mongoose = mod.default || mod;
    if (mongoose && typeof mongoose.connect === 'function' && !mongoose.__isolateDbPatched) {
      const originalConnect = mongoose.connect.bind(mongoose);
      mongoose.connect = (uri, options) => originalConnect(rewrite(uri), options);
      mongoose.__isolateDbPatched = true;
    }
    if (mongoose && typeof mongoose.createConnection === 'function' && !mongoose.__isolateDbPatchedCreate) {
      const originalCreate = mongoose.createConnection.bind(mongoose);
      mongoose.createConnection = (uri, options) => originalCreate(rewrite(uri), options);
      mongoose.__isolateDbPatchedCreate = true;
    }
  } catch {
    // 万一当前环境没有 mongoose，可忽略
  }
}
