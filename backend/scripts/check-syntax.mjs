#!/usr/bin/env node
// backend/scripts/check-syntax.mjs
//
// 零依赖静态检查：对 backend/src 下所有 .mjs 递归执行 `node --check`（语法/解析层）。
// 作为"轻量 lint"接入 CI，快速拦截语法错误、非法 import/export、括号不配对等低级问题，
// 无需引入 ESLint 及其依赖。退出码非 0 表示存在失败文件。
import { readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const backendDir = fileURLToPath(new URL('..', import.meta.url));
const srcDir = join(backendDir, 'src');

function walk(dir, out = []) {
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    const st = statSync(full);
    if (st.isDirectory()) walk(full, out);
    else if (entry.endsWith('.mjs')) out.push(full);
  }
  return out;
}

const files = walk(srcDir);
let failed = 0;
for (const file of files) {
  const res = spawnSync(process.execPath, ['--check', file], { encoding: 'utf8' });
  if (res.status !== 0) {
    failed++;
    console.error(`✗ ${relative(backendDir, file)}`);
    if (res.stderr) console.error(res.stderr.trim());
  }
}

console.log(`\n[check-syntax] 共 ${files.length} 个文件，失败 ${failed} 个。`);
process.exit(failed > 0 ? 1 : 0);
