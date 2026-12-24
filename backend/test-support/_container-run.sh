#!/usr/bin/env sh
# 在测试容器内运行：装依赖、加载 schema、逐文件跑，输出精简汇总 + 失败详情。
set -uo pipefail
npm ci --no-audit --no-fund >/tmp/npm.log 2>&1 || { echo "npm ci 失败"; tail -20 /tmp/npm.log; exit 1; }
PGPASSWORD="$PGPASS" node -e 'const fs=require("fs");const pg=require("pg");const c=new pg.Client({connectionString:process.env.PG_URL});c.connect().then(async()=>{await c.query(fs.readFileSync("src/db/postgres/schema.sql","utf8"));await c.end()}).catch(e=>{console.error("schema err",e.message);process.exit(1)})' || exit 1

if [ -n "${CLI_ARGS:-}" ]; then FILES="$CLI_ARGS"; else FILES=$(ls test/*.test.mjs); fi
# 单文件 + RAW=1：直接透传原始输出（用于跑探针/定位）
if [ -n "${CLI_ARGS:-}" ] && [ "${RAW:-0}" = "1" ]; then
  PGPASSWORD="$PGPASS" true
  for f in $FILES; do echo "===== $f ====="; node "$f" 2>&1; done
  exit 0
fi
P=0; F=0; T=0; FAILED=""
for f in $FILES; do
  # 每个文件已经是独立 node 进程；关闭 test runner 的子进程 IPC 隔离，
  # 规避 Node 22.24 在并发日志下偶发 "Unable to deserialize cloned data" 的框架缺陷。
  out=$(timeout "${FILE_TIMEOUT:-120}" node --test --experimental-test-isolation=none "$f" 2>&1); rc=$?
  p=$(printf "%s\n" "$out" | grep -E "^# pass " | tail -1 | awk '{print $3}')
  fl=$(printf "%s\n" "$out" | grep -E "^# fail " | tail -1 | awk '{print $3}')
  if [ $rc -eq 124 ]; then
    T=$((T+1)); echo "TIMEOUT $f"; FAILED="$FAILED
[TIMEOUT] $f"
  elif [ $rc -ne 0 ] || { [ -n "$fl" ] && [ "$fl" != "0" ]; }; then
    F=$((F+1)); echo "FAIL $f (pass=${p:-0} fail=${fl:-?})"
    FAILED="$FAILED
[FAIL] $f (pass=${p:-0} fail=${fl:-?})"
    printf "%s\n" "$out" | grep -E "Error|error:|not ok|Cannot|TypeError|relation|does not exist|is not a function|expected|actual|missing|undefined" | head -12
  else
    P=$((P+1)); echo "ok   $f (pass=${p:-0})"
  fi
done
echo "[sync] 汇总: ok=$P fail=$F timeout=$T"
if [ -n "$FAILED" ]; then
  printf "[sync] 失败:%s\n" "$FAILED"
  exit 1
fi
exit 0
