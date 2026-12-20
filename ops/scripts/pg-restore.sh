#!/bin/bash
# PostgreSQL 恢复脚本
# 用法: pg-restore.sh <备份文件.sql.gz>
# 警告：会先备份当前库，再覆盖恢复
set -euo pipefail

FILE="${1:-}"
CONTAINER="${PG_CONTAINER:-hotelradar-pg-min}"
DB_USER="${PG_USER:-hotelradar}"
DB_NAME="${PG_DB:-hotelradar}"

if [ -z "$FILE" ] || [ ! -f "$FILE" ]; then
  echo "用法: $0 <备份文件.sql.gz>" >&2
  exit 1
fi

if ! docker ps --format '{{.Names}}' | grep -qx "$CONTAINER"; then
  echo "[restore] ✗ 容器 $CONTAINER 未运行" >&2
  exit 1
fi

SAFETY="/opt/hotelradar-backup/pre-restore-$(date +%Y%m%d-%H%M%S).sql.gz"
mkdir -p "$(dirname "$SAFETY")"
echo "[restore] 先备份当前数据到 $SAFETY"
docker exec -i "$CONTAINER" pg_dump -U "$DB_USER" "$DB_NAME" | gzip > "$SAFETY"

echo "[restore] 开始恢复 $FILE"
gunzip -c "$FILE" | docker exec -i "$CONTAINER" psql -U "$DB_USER" -d "$DB_NAME" -v ON_ERROR_STOP=1

echo "[restore] ✓ 恢复完成。建议重启应用: docker compose restart app"
