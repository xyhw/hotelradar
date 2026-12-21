#!/usr/bin/env node
// ops/scripts/deploy.mjs
//
// 一键只读部署：把本仓库 origin/<branch> 的最新提交部署到云端服务器。
// 服务器侧逻辑全部在 deploy-remote.sh 里，本脚本只负责：
//   1) 校验本地/远端基本状态（本地干净、可解析到远端分支）；
//   2) 把 deploy-remote.sh 以"无 BOM 文本 → ssh stdin → bash -s"方式送到服务器执行；
//   3) 打印服务器回传日志与最终 SHA。
//
// 用法：
//   node ops/scripts/deploy.mjs                      # 部署 origin/main
//   node ops/scripts/deploy.mjs --host 113.44.133.77 --branch main
//   node ops/scripts/deploy.mjs --dry-run            # 只打印目标 SHA，不做任何改动
//
// 约定：先本地 commit + push 到 origin，再用本脚本部署；不要在服务器上直接 commit。
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { runRemoteBash, DEFAULT_HOST } from './lib/remote.mjs';
import { spawnSync } from 'node:child_process';

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const key = a.slice(2);
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith('--')) {
        out[key] = next;
        i++;
      } else {
        out[key] = true;
      }
    }
  }
  return out;
}

function git(args, opts = {}) {
  const res = spawnSync('git', args, { encoding: 'utf8', ...opts });
  if (res.error) throw res.error;
  return res;
}

const args = parseArgs(process.argv.slice(2));
const host = args.host || DEFAULT_HOST;
const branch = args.branch || 'main';
const dryRun = args['dry-run'] === true;

function main() {
  const dirty = git(['status', '--porcelain']).stdout.trim();
  if (dirty) {
    console.error('[deploy] 本地工作区不干净，请先提交或清理：');
    console.error(dirty);
    process.exit(2);
  }

  console.log(`[deploy] 抓取 origin/${branch} ...`);
  const fetch = git(['fetch', 'origin', branch]);
  if (fetch.status !== 0) {
    console.error('[deploy] git fetch 失败：', fetch.stderr);
    process.exit(2);
  }
  const remoteSha = git(['rev-parse', `origin/${branch}`]).stdout.trim();
  const localSha = git(['rev-parse', 'HEAD']).stdout.trim();
  console.log(`[deploy] 本地 HEAD   = ${localSha}`);
  console.log(`[deploy] origin/${branch} = ${remoteSha}`);
  if (localSha !== remoteSha) {
    console.warn('[deploy] 警告：本地 HEAD 与 origin 不一致；云端将部署 origin 的提交。');
  }

  if (dryRun) {
    console.log(`[deploy] --dry-run：将部署 origin/${branch}=${remoteSha} 到 ${host}，未做任何改动。`);
    return;
  }

  const scriptPath = fileURLToPath(new URL('./deploy-remote.sh', import.meta.url));
  const script = readFileSync(scriptPath, 'utf8');
  console.log(`[deploy] 通过 ssh stdin 执行只读部署脚本 -> ${host} (APP_DIR=${args.appDir || '/opt/hotelradar-prod'})`);

  // 直接通过 ssh stdin 把脚本正文交给远端 `bash -s`，只用简单 export 传参，
  // 不在命令行拼接业务内容，规避引号/展开问题。
  const appDir = String(args.appDir || '/opt/hotelradar-prod').replace(/"/g, '');
  const wrapped = `export APP_DIR="${appDir}"\nexport BRANCH="${branch}"\n${script}`;

  const res = runRemoteBash(wrapped, { host, label: 'deploy' });
  process.stdout.write(res.stdout || '');
  if (res.stderr) process.stderr.write(res.stderr);
  if (res.status !== 0) {
    console.error(`[deploy] 远端执行失败(exit=${res.status})`);
    process.exit(1);
  }
  console.log('[deploy] 完成。');
}

try {
  main();
} catch (err) {
  console.error('[deploy] 失败:', err.message);
  process.exit(1);
}
