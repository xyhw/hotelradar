#!/usr/bin/env node
// ops/scripts/test-cleanup.mjs
//
// 测试用户清理闭环：按用户名删除云端 PG 里该测试用户及其全部业务数据。
// 用法：
//   node ops/scripts/test-cleanup.mjs --username ftest_xxx
//   node ops/scripts/test-cleanup.mjs --like 'ftest_%' --dry-run   # 先看命中哪些用户
//   node ops/scripts/test-cleanup.mjs --username ftest_xxx --host 113.44.133.77
//
// 说明：只删 username 精确匹配（或 --like 模糊匹配）的测试用户；
// 不会触碰其它用户。生成 SQL 与执行都用 Node 文本 + ssh stdin，无 BOM/引号问题。
import { buildCleanupSql, runRemotePsql, DEFAULT_HOST } from './lib/remote.mjs';

function parseArgs(argv) {
  const out = { _: [] };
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
    } else {
      out._.push(a);
    }
  }
  return out;
}

function sqlQuote(value) {
  return String(value).replace(/'/g, "''");
}

const args = parseArgs(process.argv.slice(2));
const host = args.host || DEFAULT_HOST;
const dryRun = args['dry-run'] === true;

function listUsernames(pattern, exact) {
  const where = exact
    ? `username = '${sqlQuote(pattern)}'`
    : `username LIKE '${sqlQuote(pattern)}'`;
  const sql = `SELECT username FROM users WHERE ${where} ORDER BY username;\n`;
  const res = runRemotePsql(sql, { host });
  const names = [];
  for (const line of res.stdout.split('\n')) {
    const t = line.trim();
    if (!t || t === 'username' || /^\((\d+) rows?\)$/.test(t) || /^-+$/.test(t)) continue;
    names.push(t);
  }
  return names;
}

function main() {
  if (!args.username && !args.like) {
    console.error('必须指定 --username <name> 或 --like <pattern>');
    process.exit(2);
  }

  const names = args.username
    ? listUsernames(args.username, true)
    : listUsernames(args.like, false);

  if (names.length === 0) {
    console.log(`[cleanup] 未匹配到用户（${args.username || args.like}），无需清理。`);
    return;
  }
  console.log(`[cleanup] 命中 ${names.length} 个用户：${names.join(', ')}`);

  if (dryRun) {
    console.log('[cleanup] --dry-run：仅列出，未删除。以下为将执行的 SQL：');
    for (const n of names) console.log('-----\n' + buildCleanupSql(n));
    return;
  }

  for (const n of names) {
    runRemotePsql(buildCleanupSql(n), { host });
    console.log(`[cleanup] 已删除用户 ${n} 及其业务数据。`);
  }
  console.log(`[cleanup] 完成，共清理 ${names.length} 个用户。`);
}

try {
  main();
} catch (err) {
  console.error('[cleanup] 失败:', err.message);
  process.exit(1);
}
