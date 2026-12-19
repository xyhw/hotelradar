# HotelRadar 生产部署（PostgreSQL）

> 目标环境：Ubuntu / Debian，单机 Docker Compose，先用固定 IP 访问，后续再加 HTTPS 域名。
> 默认驱动为 PostgreSQL；MongoDB 保留为可回滚路径。

## 0. 前置条件

- 服务器已装 Docker + Docker Compose v2（`docker compose version` 可用）
- 云厂商安全组已放行 HTTP 端口（示例用 `3000`）
- 已知固定 IP（示例 `113.44.133.77`）

## 1. 拉取代码

```bash
sudo mkdir -p /opt/hotelradar
sudo chown "$USER":"$USER" /opt/hotelradar
git clone https://github.com/xyhw/hotelradar.git /opt/hotelradar
cd /opt/hotelradar
```

## 2. 配置 .env

```bash
cat > .env <<'EOF'
# --- 必改 ---
JWT_SECRET=<换成 32 位以上随机串，可用 openssl rand -hex 32 生成>
PG_PASSWORD=<数据库密码，同样要随机>

# --- 驱动（默认 postgres）---
DB_DRIVER=postgres

# --- 业务 ---
ENABLE_SCHEDULER=true
CLOUD_CTRIP_ENABLED=false
CORS_ORIGIN=*
H5_BASE_URL=http://113.44.133.77:3000
REDIS_DISABLED=true
EOF
chmod 600 .env
```

> `JWT_SECRET` 与 `PG_PASSWORD` 必须改，否则任何人可伪造登录 / 连数据库。

## 3. 构建并启动

```bash
docker compose up -d --build
```

首次启动会自动：
- 建 26 张表（`schema.sql`）
- 补齐历史列（`migrate.mjs`，52 条幂等 ALTER）
- 建 5 个唯一索引（幂等 `CREATE UNIQUE INDEX IF NOT EXISTS`）

预期日志：

```
[db] 驱动: postgres
✓ PostgreSQL 连接成功
✓ 列迁移完成（52 条 ALTER 幂等执行）
✓ 唯一索引迁移完成（5/5）
✓ PostgreSQL schema 已就绪
```

## 4. 验证

```bash
docker compose ps
curl -s http://127.0.0.1:3000/health
curl -s http://113.44.133.77:3000/health   # 从外网测，若不通先查安全组
```

## 5. 创建首个管理员

注册接口固定创建普通用户，首个管理员需显式提升：

```bash
# ① 在 H5 页面注册账号（例如 boss）
curl -s -X POST http://127.0.0.1:3000/api/auth/register \
  -H 'Content-Type: application/json' \
  -d '{"username":"boss","password":"<强密码>","nickname":"管理员"}'

# ② 提升为超管
docker compose exec app node scripts/makeAdmin.mjs boss super_admin
```

验证：用该账号访问 `/api/admin/users` 应返回 200（而非 403）。

## 6. 桌面客户端连接

在桌面版「本地携程采集」页填写：

```
http://113.44.133.77:3000
```

> 测试期为明文 HTTP（token 会明文传输）。正式上线应加 HTTPS 域名并收紧
> `is_allowed_api_base`（见 `desktop/src-tauri/src/lib.rs`）。

## 7. 常用运维

```bash
docker compose logs -f app          # 看日志
docker compose restart app          # 重启应用
docker compose down                 # 停止（数据卷保留）
docker compose --profile mongo up -d  # 切回 MongoDB（需同时设 DB_DRIVER=mongo）
```

### 备份 PostgreSQL

```bash
docker exec hotelradar-pg-min pg_dump -U hotelradar hotelradar \
  | gzip > backup-$(date +%F).sql.gz
```

### 恢复

```bash
gunzip -c backup-2026-12-20.sql.gz \
  | docker exec -i hotelradar-pg-min psql -U hotelradar -d hotelradar
```

## 8. 回滚到 MongoDB

```bash
# .env 里改
DB_DRIVER=mongo
MONGODB_URI=mongodb://mongo:27017/hotelradar

docker compose --profile mongo up -d
```

代码层面无需任何改动——26 个模型文件同时保留两个实现。

## 9. 上线前检查清单

- [ ] `JWT_SECRET` / `PG_PASSWORD` 已改为强随机值，`.env` 权限 600
- [ ] 安全组仅放行业务端口，且来源尽量限定固定 IP
- [ ] `curl http://<公网IP>:3000/health` 外网可达
- [ ] 首个管理员已创建且能访问 `/api/admin/*`
- [ ] 桌面版填好云端地址，完成一次真实采集上传（应 201）
- [ ] 重复上传返回 `duplicate:true`（幂等生效）
- [ ] `docker compose logs app` 无 ERROR
- [ ] 已配置 `pg_dump` 定时备份
- [ ] 正式上线前：加 HTTPS 域名并收紧桌面端协议限制
