#!/usr/bin/env bash
# ops/scripts/deploy-remote.sh
#
# 只读部署脚本（在服务器上执行，由 deploy.mjs 经 ssh stdin 送入 `bash -s`）。
#
# 设计原则（解决历史"部署漂移"问题）：
#   1) 服务器只做 `git fetch + reset --hard origin/main`，绝不在服务器上 commit；
#   2) 重置前若工作区有本地改动，先 `git stash push` 存档（不丢弃），并在输出里提示；
#   3) 记录回滚点：构建/部署前把当前镜像 tag 成 pre-<sha>-<ts>，回滚只需 docker tag + up。
#
# 可用环境变量（由 deploy.mjs 通过 ssh 命令行传入，均为简单值，不含业务文本）：
#   APP_DIR      默认 /opt/hotelradar-prod
#   BRANCH       默认 main
set -euo pipefail

APP_DIR="${APP_DIR:-/opt/hotelradar-prod}"
BRANCH="${BRANCH:-main}"

echo "[deploy] ==== 只读部署开始 $(date '+%F %T') ===="
cd "$APP_DIR"

echo "[deploy] 远端仓库 remote："
git remote -v | sed -n '1p'

echo "[deploy] 存档任何本地改动（如无则跳过，绝不丢弃）"
if [ -n "$(git status --porcelain)" ]; then
  STASH_MSG="deploy-autostash-$(date +%Y%m%d_%H%M%S)"
  git stash push -u -m "$STASH_MSG"
  echo "[deploy] 已 stash 本地改动：$STASH_MSG"
else
  echo "[deploy] 工作区干净，无需 stash"
fi

echo "[deploy] 拉取 origin/$BRANCH"
git fetch origin "$BRANCH"

PREV_SHA="$(git rev-parse HEAD)"
echo "[deploy] 回滚点（部署前 SHA）：$PREV_SHA"

echo "[deploy] 硬重置到 origin/$BRANCH（丢弃服务器上与 origin 的分叉）"
git reset --hard "origin/$BRANCH"

TARGET_SHA="$(git rev-parse HEAD)"
echo "[deploy] 目标 SHA：$TARGET_SHA"

TS="$(date +%Y%m%d_%H%M%S)"
if docker image inspect hotelradar-prod-app:latest >/dev/null 2>&1; then
  docker tag hotelradar-prod-app:latest "hotelradar-prod-app:pre-${PREV_SHA:0:7}-${TS}" || true
  echo "[deploy] 已打回滚镜像标签 hotelradar-prod-app:pre-${PREV_SHA:0:7}-${TS}"
fi

echo "[deploy] 构建并重建容器（docker compose up -d --build）"
docker compose up -d --build

echo "[deploy] 等待 app 健康检查"
for i in $(seq 1 30); do
  STATUS="$(docker inspect -f '{{.State.Health.Status}}' hotelradar-app-min 2>/dev/null || echo unknown)"
  if [ "$STATUS" = "healthy" ]; then
    echo "[deploy] app 健康：healthy"
    break
  fi
  echo "[deploy] 等待中... status=$STATUS ($i/30)"
  sleep 4
done

echo "[deploy] 当前容器："
docker ps --filter name=hotelradar --format '  {{.Names}} {{.Status}}'

echo "[deploy] 部署完成：$TARGET_SHA"
echo "[deploy] 回滚命令：docker tag hotelradar-prod-app:pre-${PREV_SHA:0:7}-${TS} hotelradar-prod-app:latest && docker compose up -d"
echo "[deploy] ==== 只读部署结束 $(date '+%F %T') ===="
