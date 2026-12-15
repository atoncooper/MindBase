# deploy/config — 生产级组件配置（非密钥）

本目录是第三方基础设施组件（PostgreSQL / Redis / MySQL / MongoDB）的**唯一服务端配置源**，
供 `docker-compose.yml`、`deploy/docker`、`deploy/k8s` 只读挂载；K8s 用同一份文件生成 ConfigMap，避免两处维护。**只保留生产形态**（无 dev/client 档）。

> 历史存档：`deploy/archive/china`、`deploy/archive/swarm` 是旧拓扑快照，不再维护，
> 其引用的部分旧组件配置已不在本目录。

## 边界（强约束）

- ❌ 密钥/口令/含密码 DSN 不进本目录：口令在 `.env`（compose env / K8s Secret）。
- ❌ 第一方服务配置不在这里（各服务 `default.yaml`；APISIX `apisix/`；入口 `openresty/`）。
- ✅ 硬化、持久化、日志/慢查询、TLS、以及 **容量参数**（buffer pool / cache / maxmemory / 连接数）都在这里。
- ✅ MySQL/MongoDB/Redis 的容量参数不写死：由各组件的 `entrypoint-autosize.sh` 按 **容器 cgroup 内存上限 + CPU 核数**
  推导，启动时生成/渲染最终配置；PostgreSQL 使用固定容量参数（向量检索单实例，不做 DBA 级调优）。

## 容量自动推导（生产标准）

所有脚本读取 cgroup v2（`/sys/fs/cgroup/memory.max`、`cpu.max`），回退 cgroup v1，再回退
`/proc/meminfo`、`/proc/cpuinfo`。启动日志会打印 `[*-autosize] mem=… cpu=… -> …`，便于核对。

| 组件 | 推导规则 | 覆盖环境变量 |
|------|---------|-------------|
| MySQL | buffer pool = 内存 × 50%（<2G）/60%（<8G）/70%（≥8G），至少留 256MB；redo = buffer/4（128M..4G）；buffer instances = 1 或 min(8, buffer/1G)；max_connections = cpu×100（100..500）；io_capacity = cpu×500（400..8000），max=2×；read/write io threads = clamp(cpu,4,16)；thread cache = cpu×8（8..64） → 写 `/etc/mysql/conf.d/99-auto-sizing.cnf` | `MYSQL_BUFFER_POOL_MB`、`MYSQL_MAX_CONNECTIONS`、`MYSQL_AUTOSIZE_DISABLE=1` |
| Redis | maxmemory = 内存 × 70%（≥64MB），预留 max(128MB, 10%)；策略 **noeviction**（会话/配额预占宁可写失败也不驱逐） → 命令行注入 | `REDIS_MAXMEMORY_MB`、`REDIS_MAXMEMORY_POLICY` |
| MongoDB | WiredTiger cacheSizeGB = min(内存 × 50%, 内存-256MB)，下限 0.25、上限 8 → 渲染 `/tmp/mongod.conf`（`MONGO_TLS=1` 启用 requireTLS 段） | `MONGO_CACHE_GB`、`MONGO_TLS=0\|1` |
| PostgreSQL | 固定值（见 `postgresql/postgresql.conf`）：shared_buffers=1GB、effective_cache_size=3GB、maintenance_work_mem=512MB（建 HNSW 索引用）、work_mem=64MB、max_connections=100 | — |

> 容器内存/CPU 上限示例（compose）：MySQL 4g/2.0、app-pay MySQL 2g/1.0、
> Redis 1g/1.0、MongoDB 1g/1.0、PostgreSQL 4g/2.0；K8s 用 `resources.limits`（mysql 1Gi、
> postgres 4Gi 等）。调整上限后只需重启组件，脚本自动重新推导，**无需改配置文件**
> （PostgreSQL 为静态配置，改容量需改 `postgresql.conf` 并重启）。

## 文件与挂载契约

| 文件 | 挂载点 | 启动方式 |
|------|--------|---------|
| `mysql/conf.d/00-base.cnf` | `/etc/mysql/conf.d/00-base.cnf` | 官方镜像自动加载 |
| `mysql/conf.d/10-tls.cnf` | `/etc/mysql/conf.d/10-tls.cnf` | 仅 TLS 实例（require_secure_transport） |
| `mysql/conf.d/95-binlog.cnf` | `/etc/mysql/conf.d/95-binlog.cnf` | 生产必挂（ROW/FULL、7 天保留、sync_binlog=1） |
| `mysql/entrypoint-autosize.sh` | `/opt/mindbase/entrypoint-autosize.sh` | `entrypoint: ["/bin/sh", "..."]`，最后 exec 官方 entrypoint |
| `redis/redis.conf`（TLS）/ `redis.plain.conf`（明文） | `/usr/local/etc/redis/redis.conf` | 由 `entrypoint-autosize.sh` 注入 maxmemory 后 `redis-server <conf>` |
| `redis/entrypoint-autosize.sh` | `/opt/mindbase/entrypoint-autosize.sh` | 同上 |
| `mongodb/mongod.tmpl.conf` | `/opt/mindbase/mongod.tmpl.conf` | `entrypoint-autosize.sh` 渲染为 `/tmp/mongod.conf` 后 `mongod --config` |
| `mongodb/entrypoint-autosize.sh` | `/opt/mindbase/entrypoint-autosize.sh` | 同上 |
| `postgresql/postgresql.conf` | `/etc/postgresql/postgresql.conf` | compose `command: postgres -c config_file=...`；K8s ConfigMap `postgres-conf`（subPath） |
| `postgresql/pg_hba.conf` | `/etc/postgresql/pg_hba.conf` | `postgresql.conf` 的 `hba_file` 指向；仅 `hostssl` + scram-sha-256 |
| `postgresql/init/01-vector.sql` | `/docker-entrypoint-initdb.d/01-vector.sql` | 首次 initdb 执行一次（`CREATE EXTENSION IF NOT EXISTS vector`） |
| `minio/README.md` | — | MinIO 无配置文件（env-only），契约见该文件 |

## 各栈使用哪一份

| 栈 | postgresql | redis | mysql | mongodb |
|----|------------|-------|-------|---------|
| 根 `docker-compose.yml`（生产全栈） | conf + hba + init（TLS，hostssl） | `redis.conf`（TLS） | base + TLS + binlog + autosize | 模板 + autosize（TLS） |
| `deploy/docker`（拆分） | conf + hba + init（TLS，hostssl） | `redis.plain.conf` | base + binlog + autosize | 模板 + autosize（明文） |
| `deploy/k8s` | conf + hba + init（ConfigMap `postgres-conf`，TLS） | `redis.plain.conf` | base + binlog + autosize | 模板 + autosize（明文） |

> `deploy/archive/*` 为旧拓扑快照（不再维护），仅 MySQL/Mongo/Redis 配置仍可参考。

## 校验 / 运维

**静态校验（无需启动）**：

```bash
sh -n deploy/config/*/entrypoint-autosize.sh
python -c "import io,yaml,sys;[yaml.safe_load(io.open(f,encoding='utf-8')) for f in sys.argv[1:]]" \
  deploy/config/mongodb/mongod.tmpl.conf
# PostgreSQL 配置/init SQL 由 compose 挂载校验（docker compose config -q 会校验路径）：
docker compose config -q
# compose 引用与挂载文件是否齐全
grep -rhoE '[^ ]*deploy/config[^:]*' docker-compose.yml deploy/docker/*.yml deploy/k8s/*.yaml | sort -u
```

**启动后冒烟**：

```bash
# 自动-sizing 结果（容器日志）
docker compose logs mysql | grep mysqld-autosize
docker compose logs redis | grep redis-autosize
docker compose logs mongo | grep mongo-autosize
# MySQL
docker compose exec mysql mysql -uroot -p"$MYSQL_ROOT_PASSWORD" -e \
  "SHOW VARIABLES WHERE Variable_name IN ('innodb_buffer_pool_size','innodb_redo_log_capacity','max_connections','require_secure_transport','log_bin','slow_query_log');"
# Redis（TLS 实例）
docker compose exec redis redis-cli --tls --cacert /certs/dev-ca.crt -a "$REDIS_PASSWORD" -p 6379 CONFIG GET maxmemory maxmemory-policy appendonly
# MongoDB
docker compose exec mongo mongosh --quiet --tls --tlsAllowInvalidCertificates --eval 'db.adminCommand({getCmdLineOpts:1}).parsed'
# PostgreSQL：扩展 + 表 + TLS 强制（hostssl only）
docker compose exec postgres psql -U mindbase -d mind_base_ts -c "SELECT extname, extversion FROM pg_extension WHERE extname='vector';"
docker compose exec postgres psql -U mindbase -d mind_base_ts -c "\\d+ cloud_drive_chunks"   # app-ts 启动后才有表
# 明文 TCP 必须被拒绝（应报 no pg_hba.conf entry ... SSL off）
docker compose exec postgres psql "host=127.0.0.1 port=5432 user=mindbase dbname=mind_base_ts sslmode=disable" -c "SELECT 1"
```

**日志与备份**：
- MySQL 慢查询 `/var/lib/mysql/slow.log`（1s 阈值）；binlog `mysql-bin.*` 保留 7 天 →
  **全量备份周期必须 < 7 天**（PITR）。
- Redis AOF `/data/appendonlydir` + RDB `/data/dump.rdb`；备份用 `BGSAVE` 后拷 `dump.rdb`。
- MongoDB slowOp 记录在 `system.profile`；日志走 stdout。
- PostgreSQL：`pg_dump -Fc -U mindbase mind_base_ts` 在线逻辑备份（向量表可重建，备份以业务数据为主）；
  大库用 `pg_basebackup` + WAL 归档做 PITR。向量是派生数据，删表后走 app-cloud reprocess 可重建。

**变更流程**：改文件 → 静态校验 → 预发重启并核对 autosize 日志 → 生产滚动（MySQL/Mongo
`stop-first`）→ 观察 5~10 分钟错误率/慢查询。

## K8s（同源 ConfigMap）

```bash
kubectl -n mind-base create configmap mysql-conf \
  --from-file=00-base.cnf=deploy/config/mysql/conf.d/00-base.cnf \
  --from-file=95-binlog.cnf=deploy/config/mysql/conf.d/95-binlog.cnf \
  --from-file=entrypoint.sh=deploy/config/mysql/entrypoint-autosize.sh
kubectl -n mind-base create configmap mongo-conf \
  --from-file=mongod.tmpl.conf=deploy/config/mongodb/mongod.tmpl.conf \
  --from-file=entrypoint.sh=deploy/config/mongodb/entrypoint-autosize.sh
kubectl -n mind-base create configmap redis-conf \
  --from-file=redis.conf=deploy/config/redis/redis.plain.conf \
  --from-file=entrypoint.sh=deploy/config/redis/entrypoint-autosize.sh
kubectl -n mind-base create configmap postgres-conf \
  --from-file=postgresql.conf=deploy/config/postgresql/postgresql.conf \
  --from-file=pg_hba.conf=deploy/config/postgresql/pg_hba.conf \
  --from-file=01-vector.sql=deploy/config/postgresql/init/01-vector.sql
```

Pod 的 cgroup 上限来自 StatefulSet `resources.limits`，entrypoint 在启动时自动推导容量；
更新配置后重跑 apply + `kubectl rollout restart statefulset/<name>`。
PostgreSQL 无 autosize 脚本：容量参数改 `postgresql.conf` 后重建 ConfigMap + 重启。

## 例外（保留 env / 镜像默认）

- **MinIO**：无配置文件（见 `minio/README.md`）。
- **Higress**：配置持久化在 `data/higress` 数据目录（控制台管理）。
- **PostgreSQL TLS**：服务端证书/私钥不在本目录（属密钥材料），由 `scripts/gen-certs.sh`
  生成到 `secrets/certs/postgres/`（compose 挂载 /certs）或 K8s Secret `postgres-tls`；
  `postgresql.conf` 只引用容器内路径。
