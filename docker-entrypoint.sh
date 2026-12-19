#!/bin/sh
set -e

# /app/data 是持久化卷；镜像内的只读种子文件放在 /app/seed-data。
# 首次启动（卷为空）时把种子数据复制进去，之后保留卷内已有文件不覆盖。
for f in city-codes.json chinaCitiesCoords.json; do
  if [ -f "/app/seed-data/$f" ] && [ ! -f "/app/data/$f" ]; then
    cp "/app/seed-data/$f" "/app/data/$f"
    echo "[entrypoint] seeded /app/data/$f"
  fi
done

mkdir -p /app/data/exports /app/data/reports

exec "$@"
