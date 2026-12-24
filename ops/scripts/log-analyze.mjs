#!/usr/bin/env node
// ops/scripts/log-analyze.mjs
//
// 云端错误日志分析：拉取服务器上 app 容器（以及可选的 pg/其它容器）日志，
// 归类统计“运行中的各类错误”，供 Codex / 运维快速定位问题。
//
// 用法：
//   node ops/scripts/log-analyze.mjs                       # 默认 app 容器最近 2000 行
//   node ops/scripts/log-analyze.mjs --lines 5000          # 更多历史
//   node ops/scripts/log-analyze.mjs --since 2h            # 仅最近2小时（docker --since）
//   node ops/scripts/log-analyze.mjs --container hotelradar-app-min
//   node ops/scripts/log-analyze.mjs --json                # 机器可读输出
//   node ops/scripts/log-analyze.mjs --http --token <t>     # 走云端 /api/error-report（进程内错误摘要，无需 SSH）
//
// 归类规则（贴合本仓库日志口径）：
//   - [ERROR] 前缀（errorHandler 统一打印）→ 按 message 归一化聚类
//   - HTTP 5xx（访问日志 "... 500 ..."）→ 按 路径+状态 聚类
//   - 含“失败/异常/error/exception/timeout/refused/ECONN/ETIMEDOUT” → 归类
//   - 启动告警（⚠️ ... 继续启动）单独归为 warning
import { runRemoteBash, DEFAULT_HOST } from './lib/remote.mjs';

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const k = a.slice(2);
      const n = argv[i + 1];
      if (n !== undefined && !n.startsWith('--')) { out[k] = n; i++; } else { out[k] = true; }
    }
  }
  return out;
}

const args = parseArgs(process.argv.slice(2));
const host = args.host || DEFAULT_HOST;
const container = args.container || 'hotelradar-app-min';
const lines = Number(args.lines) || 2000;
const since = args.since ? `--since ${args.since}` : '';
const asJson = args.json === true;

// —— HTTP 模式：从云端只读接口拿进程内错误摘要（需 ERROR_REPORT_TOKEN）——
if (args.http === true) {
  const base = String(args.base || process.env.HR_CLOUD_API || 'http://113.44.133.77:3000').replace(/\/$/, '');
  const token = String(args.token || process.env.ERROR_REPORT_TOKEN || '').trim();
  if (!token) { console.error('[log-analyze] --http 模式需要 --token 或环境变量 ERROR_REPORT_TOKEN'); process.exit(2); }
  const qs = new URLSearchParams();
  if (args.since) qs.set('since', args.since);
  if (args.source) qs.set('source', args.source);
  if (args.limit) qs.set('limit', args.limit);
  const url = `${base}/api/error-report?${qs.toString()}`;
  let data;
  try {
    const r = await fetch(url, { headers: { Authorization: `Bearer ${token}` } });
    if (!r.ok) { console.error(`[log-analyze] HTTP ${r.status}: ${await r.text()}`); process.exit(1); }
    data = await r.json();
  } catch (e) { console.error('[log-analyze] 请求失败:', e.message); process.exit(1); }
  if (asJson) { console.log(JSON.stringify(data, null, 2)); process.exit(0); }
  console.log(`\n=== 云端错误摘要 @ ${base} (进程内缓冲) ===`);
  console.log(`bufferSize=${data.bufferSize}  total=${data.total}  byType=${JSON.stringify(data.byType)}`);
  if (!data.top || !data.top.length) { console.log('\n✅ 进程内错误缓冲为空（可能是刚重启，或近期无 5xx/未捕获异常）。长期历史请用默认 docker logs 模式。'); process.exit(0); }
  console.log('\n--- Top 聚类 ---');
  for (const b of data.top) {
    console.log(`\n[${b.type}] x${b.count}  ${b.sample}`);
    if (b.lastAt) console.log(`    最近: ${b.lastAt}`);
  }
  process.exit(0);
}

// 拉日志（stderr+stdout 合并；docker logs 把 stderr 也走 stdout，需要 2>&1）
const cmd = `docker logs ${since} --tail ${lines} ${container} 2>&1`;
const res = runRemoteBash(cmd, { host });
if (res.status !== 0 && !res.stdout) {
  console.error('[log-analyze] 拉取日志失败:', res.stderr || '(empty)');
  process.exit(1);
}
const raw = res.stdout || '';
const allLines = raw.split('\n');

// —— 归类 ——
const buckets = new Map(); // key -> { count, sample, category }
function bump(key, category, sample) {
  const cur = buckets.get(key) || { count: 0, category, sample };
  cur.count++;
  if (!cur.sample && sample) cur.sample = sample;
  buckets.set(key, cur);
}

// 归一化：去掉时间戳/ID/数字，便于聚类同类错误
function normalize(msg) {
  return msg
    .replace(/\b[0-9a-f]{8,}\b/gi, '<id>')      // 长十六进制 id
    .replace(/\b\d{2,}\b/g, '<num>')            // 多位数字
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 200);
}

let http5xx = 0, errorLines = 0, warnLines = 0, otherBad = 0;
const errorTypeCount = new Map(); // 粗分类：timeout / econn / login / db / auth / unknown
function coarseType(s) {
  const t = s.toLowerCase();
  if (/etimedout|timeout|超时/.test(t)) return 'timeout';
  if (/econn|refused|enotfound|econnreset|network|网络/.test(t)) return 'network';
  if (/登录|login|401|token|鉴权|unauthor/.test(t)) return 'auth';
  if (/pg|postgres|sql|数据库|db |relation|column/.test(t)) return 'database';
  if (/ctrip|携程/.test(t)) return 'ctrip';
  if (/fetch failed|request failed|failed to fetch/.test(t)) return 'http-fetch';
  return 'other';
}

for (const line of allLines) {
  const L = line.trim();
  if (!L) continue;
  // 5xx 访问日志
  const m5 = L.match(/"\S+ ([^"]*?) HTTP\/[\d.]+" 5\d\d /);
  if (m5) {
    http5xx++;
    bump(`5xx ${m5[1]}`, 'http-5xx', L.slice(0, 240));
    errorTypeCount.set('http-5xx', (errorTypeCount.get('http-5xx') || 0) + 1);
    continue;
  }
  // [ERROR] 前缀（errorHandler）
  if (L.includes('[ERROR]') || /\bUnhandled|UnhandledPromiseRejection|FATAL\b/.test(L)) {
    errorLines++;
    const msg = L.replace(/^.*?\[ERROR\]\s*/, '');
    bump(normalize(msg), 'error', L.slice(0, 240));
    const t = coarseType(msg);
    errorTypeCount.set(t, (errorTypeCount.get(t) || 0) + 1);
    continue;
  }
  // 启动告警（继续启动）
  if (L.includes('⚠️') || L.includes('继续启动')) {
    warnLines++;
    bump(normalize(L), 'warning', L.slice(0, 240));
    continue;
  }
  // 其它疑似错误
  if (/失败|异常|error|exception|timeout|refused|ECONN|ETIMEDOUT|failed/i.test(L)) {
    otherBad++;
    bump(normalize(L.replace(/^.*?\]\s*/, '')), 'other', L.slice(0, 240));
    errorTypeCount.set(coarseType(L), (errorTypeCount.get(coarseType(L)) || 0) + 1);
  }
}

const summary = {
  container,
  scannedLines: allLines.length,
  since: args.since || `last ${lines} lines`,
  counts: { http5xx, errorLines, warnLines, otherBad },
  byCoarseType: Object.fromEntries([...errorTypeCount.entries()].sort((a, b) => b[1] - a[1])),
  topBuckets: [...buckets.entries()]
    .map(([key, v]) => ({ category: v.category, key, count: v.count, sample: v.sample }))
    .sort((a, b) => b.count - a.count)
    .slice(0, 40),
};

if (asJson) {
  console.log(JSON.stringify(summary, null, 2));
  process.exit(0);
}

// —— 人读输出 ——
console.log(`\n=== 云端错误日志分析 @ ${container} (${host}) ===`);
console.log(`扫描行数: ${summary.scannedLines}  范围: ${summary.since}`);
console.log(`5xx 请求: ${http5xx}   [ERROR]: ${errorLines}   启动告警: ${warnLines}   其它疑似错误: ${otherBad}`);
console.log('按类型:', JSON.stringify(summary.byCoarseType));

if (!summary.topBuckets.length) {
  console.log('\n✅ 未发现明显错误/异常。');
  process.exit(0);
}
console.log('\n--- Top 错误聚类（按出现次数）---');
for (const b of summary.topBuckets) {
  console.log(`\n[${b.category}] x${b.count}  ${b.key}`);
  if (b.sample) console.log(`    示例: ${b.sample}`);
}
