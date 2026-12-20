#!/bin/bash
# PostgreSQL 定时备份脚本
# 用法: pg-backup.sh [备份目录] [保留天数]
# 默认: /opt/hotelradar-backup  保留 14 天
set -euo pipefail

BACKUP_DIR="${1:-/opt/hotelradar-backup}"
KEEP_DAYS="${2:-14}"
CONTAINER="${PG_CONTAINER:-hotelradar-pg-min}"
DB_USER="${PG_USER:-hotelradar}"
DB_NAME="${PG_DB:-hotelradar}"
STAMP="$(date +%Y%m%d-%H%M%S)"

mkdir -p "$BACKUP_DIR"

if ! docker ps --format '{{.Names}}' | grep -qx "$CONTAINER"; then
  echo "[backup] ✗ 容器 $CONTAINER 未运行，跳过本次备份" >&2
  exit 1
fi

FILE="$BACKUP_DIR/hotelradar-$STAMP.sql.gz"

if docker exec -i "$CONTAINER" pg_dump -U "$DB_USER" "$DB_NAME" | gzip > "$FILE"; then
  SIZE=$(du -h "$FILE" | cut -f1)
  echo "[backup] ✓ 备份完成: $FILE ($SIZE)"
else
  echo "[backup] ✗ 备份失败" >&2
  rm -f "$FILE"
  exit 1
fi

# 清理超过保留期的备份
find "$BACKUP_DIR" -name 'hotelradar-*.sql.gz' -type f -mtime "+$KEEP_DAYS" -print -delete \
  | sed 's/^/[backup] 清理过期: /'

echo "[backup] 当前备份数量: $(find "$BACKUP_DIR" -name 'hotelradar-*.sql.gz' | wc -l)"
