#!/usr/bin/env bash
# 在服务器执行：解包 /tmp/hr-backend.tgz -> /tmp/hr-backend-src，重建测试库，容器挂载跑测试。
# 由 test-pg-local-sync.mjs 经环境变量注入 DB / CLI_ARGS / FILE_TIMEOUT。
set -uo pipefail
DB="${DB:-hotelradar_test}"
CLI_ARGS="${CLI_ARGS:-}"
FILE_TIMEOUT="${FILE_TIMEOUT:-120}"
APP_DIR=/opt/hotelradar-prod

rm -rf /tmp/hr-backend-src && mkdir -p /tmp/hr-backend-src
tar -xzf /tmp/hr-backend.tgz -C /tmp/hr-backend-src
# Windows 工作区可能带 CRLF；Node 22.24 的 --test 子进程协议在部分 CRLF 源文件上会
# 触发 "Unable to deserialize cloned data"，临时源码统一转 LF（仓库提交仍由 .gitattributes 管）。
find /tmp/hr-backend-src/backend -type f \( -name '*.mjs' -o -name '*.js' -o -name '*.sh' -o -name '*.sql' \) \
  -exec sed -i 's/\r$//' {} +

PGPASS="$(grep '^PG_PASSWORD=' "$APP_DIR/.env" | head -1 | sed 's/PG_PASSWORD=//')"
NETWORK="$(docker inspect hotelradar-app-min -f '{{range $k,$v := .NetworkSettings.Networks}}{{$k}}{{end}}')"

docker exec hotelradar-pg-min psql -U hotelradar -d postgres -v ON_ERROR_STOP=1 \
  -c "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname='$DB' AND pid<>pg_backend_pid();" >/dev/null 2>&1 || true
docker exec hotelradar-pg-min psql -U hotelradar -d postgres -c "DROP DATABASE IF EXISTS $DB" >/dev/null
docker exec hotelradar-pg-min psql -U hotelradar -d postgres -c "CREATE DATABASE $DB" >/dev/null
echo "[sync] 测试库 $DB 已重建"

docker run --rm --network "$NETWORK" \
  -e DB_DRIVER=postgres -e PG_URL="postgres://hotelradar:${PGPASS}@pg:5432/${DB}" \
  -e JWT_SECRET=dev_secret -e REDIS_DISABLED=true -e NODE_OPTIONS=--no-warnings \
  -e CLI_ARGS="$CLI_ARGS" -e FILE_TIMEOUT="$FILE_TIMEOUT" -e PGPASS="$PGPASS" -e RAW="${RAW:-0}" \
  -v /tmp/hr-backend-src:/app -w /app/backend node:22-alpine \
  sh test-support/_container-run.sh
