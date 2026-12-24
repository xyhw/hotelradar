#!/usr/bin/env node
// 本地 backend 源码 -> 云端临时目录 -> 容器挂载跑 PG 测试（不改生产目录）。
// 用法：node ops/scripts/test-pg-local-sync.mjs --args "test/xxx.test.mjs" [--db hotelradar_test] [--timeout 120]
import { spawnSync, spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { resolveSshKey, DEFAULT_HOST } from './lib/remote.mjs';

function parseArgs(argv) {
  const o = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) { const k = a.slice(2); const n = argv[i + 1]; if (n !== undefined && !n.startsWith('--')) { o[k] = n; i++; } else { o[k] = true; } }
  }
  return o;
}
const args = parseArgs(process.argv.slice(2));
const host = args.host || DEFAULT_HOST;
const db = args.db || 'hotelradar_test';
const cliArgs = typeof args.args === 'string' ? args.args : '';
const fileTimeout = String(args.timeout || '120');
const key = resolveSshKey();
const repo = process.cwd();
const tgz = join(tmpdir(), 'hr-backend.tgz');

// 1) 打包 backend（排除 node_modules/.git/data 导出）
console.log('[sync] 打包 backend 源码 ...');
let r = spawnSync('tar', [
  '-czf', tgz, '-C', repo,
  '--exclude=node_modules', '--exclude=.git', '--exclude=.t3',
  '--exclude=desktop/src-tauri/target', '--exclude=*/dist',
  '--exclude=backend/data/exports', '--exclude=backend/data/reports',
  '.',
], { stdio: 'inherit' });
if (r.status !== 0) { console.error('[sync] tar 失败'); process.exit(1); }

// 2) scp
console.log('[sync] 上传 ...');
const scpArgs = ['-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=accept-new'];
if (key) scpArgs.push('-i', key);
scpArgs.push(tgz, `root@${host}:/tmp/hr-backend.tgz`);
r = spawnSync('scp', scpArgs, { stdio: 'inherit' });
if (r.status !== 0) { console.error('[sync] scp 失败'); process.exit(1); }

// 3) 服务器执行 local-sync-remote.sh（环境变量注入参数）
const remoteSh = readFileSync(new URL('./local-sync-remote.sh', import.meta.url), 'utf8');
const raw = args.raw ? '1' : '0';
const wrapped = `export DB=${JSON.stringify(db)}\nexport CLI_ARGS=${JSON.stringify(cliArgs)}\nexport FILE_TIMEOUT=${JSON.stringify(fileTimeout)}\nexport RAW=${JSON.stringify(raw)}\n${remoteSh}`;
console.log('[sync] 服务器解包并运行 ...');
const sshArgs = ['-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=accept-new'];
if (key) sshArgs.push('-i', key);
sshArgs.push(`root@${host}`, 'bash -s');
const child = spawn('ssh', sshArgs, { stdio: ['pipe', 'inherit', 'inherit'] });
child.stdin.write(wrapped); child.stdin.end();
child.on('exit', (code) => process.exit(code === 0 ? 0 : 1));
