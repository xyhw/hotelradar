// ops/scripts/lib/remote.mjs
//
// 远程运维/测试公共库。
// 目标：彻底规避"PowerShell 内联拼 shell + Set-Content BOM"导致的引号、
// $() 展开、CRLF/BOM 破坏问题。所有需要在服务器执行的脚本/SQL 都走
// 本库：由 Node 生成无 BOM 文本，再通过 ssh 的 stdin 交给远端 `bash`/`psql`
// 执行，命令行里不拼接任何业务内容。
import { spawnSync } from 'node:child_process';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { existsSync } from 'node:fs';

export const DEFAULT_HOST = '113.44.133.77';
export const DEFAULT_PG_CONTAINER = 'hotelradar-pg-min';
export const DEFAULT_PG_USER = 'hotelradar';
export const DEFAULT_PG_DB = 'hotelradar';

// 与 users 关联、需要随测试用户一并清理的业务表（顺序：先子表后主表）。
// 注意 PG 主键是 _id（不是 id），历史脚本里误用 `select id from users` 会报错。
export const USER_SCOPED_TABLES = [
  'monitor_lists',
  'scrape_records',
  'scrape_jobs',
  'alert_rules',
  'alerts',
  'credit_ledgers',
  'credit_orders',
  'credit_recharge_requests',
  'credit_accounts',
  'orders',
  'aibot_bindings',
  'aibot_identities',
  'aibot_bots',
  'feishu_apps',
  'ctrip_sessions',
  'ai_advice_page_caches',
  'ai_advice_feedbacks',
  'operation_logs',
];

export function resolveSshKey() {
  const explicit = process.env.DEPLOY_SSH_KEY;
  const candidates = [
    explicit,
    join(homedir(), '.ssh', 'hotelradar_deploy'),
    join(homedir(), '.ssh', 'id_ed25519'),
  ].filter(Boolean);
  for (const c of candidates) {
    if (existsSync(c)) return c;
  }
  return null; // 交给 ssh 默认（agent / 默认私钥）
}

function sshCommonArgs(host = DEFAULT_HOST) {
  const args = ['-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=accept-new'];
  const key = resolveSshKey();
  if (key) args.push('-i', key);
  args.push(`root@${host}`);
  return args;
}

function sqlQuote(value) {
  return String(value).replace(/'/g, "''");
}

// 生成"按用户名清理测试用户及其业务数据"的 SQL（PG）。
export function buildCleanupSql(username) {
  const u = sqlQuote(username);
  const lines = ['BEGIN;'];
  for (const table of USER_SCOPED_TABLES) {
    lines.push(
      `DELETE FROM ${table} WHERE user_id IN (SELECT _id FROM users WHERE username = '${u}');`
    );
  }
  lines.push(`DELETE FROM users WHERE username = '${u}';`);
  lines.push('COMMIT;');
  return lines.join('\n') + '\n';
}

// 通过 ssh stdin 把 SQL 交给远端 psql 执行（psql 从 stdin 读、无 BOM、无引号拼接）。
export function runRemotePsql(sqlText, opts = {}) {
  const {
    host = DEFAULT_HOST,
    container = DEFAULT_PG_CONTAINER,
    dbUser = DEFAULT_PG_USER,
    db = DEFAULT_PG_DB,
  } = opts;
  const remoteCmd = `docker exec -i ${container} psql -v ON_ERROR_STOP=1 -U ${dbUser} -d ${db}`;
  const res = spawnSync('ssh', [...sshCommonArgs(host), remoteCmd], {
    input: sqlText,
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
  });
  if (res.error) throw res.error;
  if (res.status !== 0) {
    throw new Error(
      `psql 执行失败(exit=${res.status})：\n${res.stderr || ''}${res.stdout || ''}`
    );
  }
  return { stdout: res.stdout || '', stderr: res.stderr || '' };
}

// 在远端执行一段 bash 脚本：由调用方生成无 BOM 文本，经 ssh stdin 交给 `bash -s`。
export function runRemoteBash(scriptText, opts = {}) {
  const { host = DEFAULT_HOST, label = 'remote-bash' } = opts;
  const res = spawnSync('ssh', [...sshCommonArgs(host), 'bash -s'], {
    input: scriptText,
    encoding: 'utf8',
    maxBuffer: 32 * 1024 * 1024,
  });
  if (res.error) throw res.error;
  return {
    status: res.status,
    stdout: res.stdout || '',
    stderr: res.stderr || '',
    label,
  };
}

// 测试脚本统一的收尾清理：
//   - 传了 --cleanup：同步调用 runRemotePsql 立即删除该测试用户及业务数据；
//   - 未传：打印一条可直接复制的闭环清理命令（指向 test-cleanup.mjs），不再打印易错的裸 SQL。
// 同步实现（spawnSync），任何调用方（含同步 finish()）都可用。
export function autoCleanupHint(username, argv = process.argv, opts = {}) {
  const wantCleanup = argv.includes('--cleanup');
  if (wantCleanup) {
    try {
      runRemotePsql(buildCleanupSql(username), opts);
      console.log(`[cleanup] 已通过 --cleanup 删除测试用户 ${username} 及其业务数据。`);
      return { cleaned: true };
    } catch (err) {
      console.error(`[cleanup] --cleanup 删除失败：${err.message}`);
      return { cleaned: false, error: err.message };
    }
  }
  console.log(
    `[cleanup] 如需清理该测试用户，执行：node ops/scripts/test-cleanup.mjs --username ${username}`
  );
  return { cleaned: false };
}

export default {
  DEFAULT_HOST,
  USER_SCOPED_TABLES,
  resolveSshKey,
  buildCleanupSql,
  runRemotePsql,
  runRemoteBash,
  autoCleanupHint,
};
