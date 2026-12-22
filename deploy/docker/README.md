# deploy/docker — 两机分离部署（每服务一份 compose）

> 部署文档包入口：[docs/deploy/README.md](../../docs/deploy/README.md) · 包交付说明：[docs/deploy/packages.md](../../docs/deploy/packages.md) · 规范化生产部署：[docs/deploy/standard.md](../../docs/deploy/standard.md)。

> 每个服务一个独立 compose 文件（独立 project，可单独 up/down/看日志），全部挂同一张
> **attachable overlay 网络 mind-base-overlay**——server1 与 server2 上的容器按服务名互通
> （compose 自动把服务名注册为 overlay DNS alias），OpenResty 的 resolver 与 apisix 的
> upstream 无需任何改动。每个文件顶部 name 不同，down 互不影响。

## 一、机器分工

| 机器 | 文件 | 说明 |
|---|---|---|
| **server1**（manager，边缘层） | 00-certs / 10-frontend / 12-minio / 13-apisix / 14-openresty | TLS 入口、网关、前端、对象存储 |
| **server2**（worker，数据+后端） | 20-redis / 21-mongo / 23-postgres / 25-app-pay-mysql / 30-app-user（auth+settings）/ 30-app-content（note+quiz+board 合一）/ 34(app-cloud) / 38(app-content-mcp) / 42-app-pay / 43-app-ts | 数据层 + 全部业务后端 |
| 可选 | 90-higress / 96-app-admin | .env 已指向外部 AI 网关就不用起 higress；统一管理后台（分享审核 + 支付运营 + 账户 + 审计）用 SSH 隧道访问 3001 |

> 主库 mind_base 用外部 MySQL（.env 的 RDBMS__URL），两份文件里都不含主 mysql；
> app-pay 专用小库（app_pay，表自动建）默认随 server2 起；B 站域（收藏夹/ASR/向量化/KG/定时出题）已整体移除。
> 图数据库与 KG/定时出题服务不再部署；云盘文档向量检索改用 PostgreSQL 17 + pgvector
> （23-postgres.yml，库 mind_base_ts，表 cloud_drive_chunks）；旧向量库与独立配置库已删除
> （APISIX 改为 standalone，配置随镜像/容器渲染）。向量是派生数据，切换后需全量重灌（见契约 §0）。

## 可选：OpenSandbox（沙箱运行时）

科研代码执行需要沙箱时，单机最小部署见 [opensandbox/README.md](opensandbox/README.md)：
`docker compose -f deploy/docker/opensandbox/docker-compose.yml up -d`；或直接用 root
root compose 默认 `docker compose up -d`（同时起 opensandbox-server + app-sandbox + sandbox-tls）；`--profile sandbox` 仍可用于单独拉起沙箱。
多机 split 部署不包含沙箱控制层；生产/多租户请用 K8s（`deploy/k8s/40-sandbox`）。

## 数据层配置

PostgreSQL / Redis / MySQL 的服务端参数统一来自仓库根 `deploy/config/`（只读挂载，
非密钥；密码仍由 `.env` 注入），与根 compose、K8s 共用同一份文件：

- `deploy/config/postgresql/postgresql.conf` + `pg_hba.conf` + `init/01-vector.sql` → `23-postgres.yml`（TLS-only：`hostssl` + scram）
- `deploy/config/redis/redis.plain.conf` → `20-redis.yml`
- `deploy/config/mysql/conf.d/00-base + 95-binlog.cnf` + `entrypoint-autosize.sh` → `25-app-pay-mysql.yml`（主库为外部 MySQL；按文件名挂载，容量按容器内存/CPU 自动计算）

改参数 = 改这些文件 + 重建对应容器。PostgreSQL 的 TLS 服务端证书由 server1 的
`00-certs`（共享 dev CA）生成到 `secrets/certs/postgres/`，随 `secrets/` 拷贝到 server2；
私钥由 gen-certs.sh 设为 postgres 用户 0600（否则 PostgreSQL 拒绝启动）。详见
[deploy/config/README.md](../config/README.md)。

> 入口层（14-openresty.yml）必须使用 `openresty/openresty` 镜像：现行 `openresty/nginx.conf` 含
> `lua_shared_dict` / `access_by_lua_file` / `more_set_headers` 等 OpenResty/headers-more 指令，
> stock `nginx:alpine` 会因未知指令启动失败。网络别名 `nginx` 保留，旧配置里的 `nginx:80` 继续可用。

## 二、前置条件

1. swarm：server1 manager、server2 worker 已互 join（docker node ls 两行）
2. overlay：server1 上 docker network create -d overlay --attachable mind-base-overlay（已建）
3. 安全组两台之间放行：**2377/tcp、7946/tcp+udp、4789/udp**；外部 MySQL 对两台放行 3306
4. 两台都能看到该网络：docker network ls | grep mind-base-overlay
5. 本目录在仓库内：<repo>/deploy/docker/（文件里的 ../../ 相对路径依赖这个位置）

## 三、server1 部署

```bash
cd /MindBase && git pull        # 或 scp -r deploy/ 到服务器
cd deploy/docker
docker volume ls | grep -E 'minio|certbot'   # 确认旧数据卷名（默认 mindbase_minio_data / mindbase_certbot_www）
#   若名字不同：改 12-minio.yml / 14-openresty.yml 里 volumes 的 external name

# .env 里建议配置（证书 SAN 覆盖你的访问地址）：
#   MB_CERT_HOST=你的域名或公网IP
#   MB_CERT_EXTRA_SAN=额外域名,公网IP     （可选）
bash start-frontend.sh
```

旧栈迁移：先 cd /MindBase && docker compose down（数据卷保留），再跑上面的脚本。
minio/certbot 卷通过 external name 复用旧数据，**不要 down -v**；OpenResty 缓存（`mindbase_openresty_cache`）是可重建的本地卷。
独立配置库已随 APISIX standalone 删除（其旧数据卷可弃）；向量库换成 PostgreSQL，
`mindbase_postgres_data` 是新卷：旧向量库里的向量不迁移，切换后由 app-cloud 的
`cloud_vector_tasks` 全量重灌（见 docs 与 plan/1.0.30）。

## 四、server2 部署

从 server1 拷贝（不需要完整仓库，但要保持下面的目录结构）：

```bash
# server2 上：<repo>/deploy/docker/ 放本目录全部文件
scp -r manager:/MindBase/.env                    <repo>/
# secrets/ 含 certs/（openresty + app-content + app-content-mcp + 各服务/数据面叶子，
# 含 postgres）。postgres 私钥为 postgres(999) 0600，需 root 读取 → 用 sudo scp/tar 拷贝。
sudo scp -r manager:/MindBase/secrets            <repo>/
scp -r manager:/MindBase/app-pay/certs           <repo>/app-pay/  # 例外：app-pay 自持证书
scp -r manager:/MindBase/data/higress            <repo>/data/                 # 本机 higress 时
```

.env 必须包含：RDBMS__URL（外部主库）、APISIX_CONSUMER_KEY（server1 的 apisix 容器启动时渲染进模板；只填 .env 一处；standalone 模式不再需要 Admin key）、
APISIX_MCP_KEY / APISIX_SANDBOX_KEY（独立 MCP 上游/沙箱内部 consumer key；init-env.sh 生成；缺失时回落共享 key 会导致 consumer 覆盖/403）、CONTENT_MCP_SERVICE_KEY（app-ts → app-content-mcp 入站服务 key，独立于上游 APISIX_MCP_KEY；缺失时回落旧行为）、MCP_KEY_VERIFY_KEY（管理台动态 MCP Key 校验，app-admin 与 app-content-mcp 共用；可选）、MCP_KEY_ISSUE_KEY（app-admin 内部编程签发 Key，独立于 verify key；可选）、MCP_KEY_USER_MANAGE_KEY（app-user ↔ app-admin 用户个人 MCP API Key 管理凭据，X-Internal-Key；init-env.sh 生成；可选，空 = 用户个人 Key 功能禁用、admin API Key / OAuth 仍可用）、MCP_OAUTH_RESOURCE_SERVER_SECRET（app-user OAuth AS ↔ app-content-mcp 内省客户端共用；可选，空 = OAuth 禁用、API Key 仍可用；详见 docs/architecture/mcp-oauth.md）、
AI_GATEWAY__API_KEY / AI_GATEWAY__BASE_URL、REDIS_PASSWORD / MONGO_* / MINIO_* /
POSTGRES__PASSWORD、PAY_MYSQL_*（与 server1 同值）。

```bash
cd <repo>/deploy/docker
bash start-backend.sh
```

## 五、单服务启停（模板）

```bash
cd <repo>/deploy/docker
docker compose --env-file ../../.env -f 30-app-user.yml up -d app-user     # 启动（8006 auth+settings）
docker compose --env-file ../../.env -f 30-app-user.yml down               # 停止并删除容器
docker compose --env-file ../../.env -f 30-app-user.yml logs -f app-user   # 日志
docker compose --env-file ../../.env -f 30-app-content.yml up -d app-content  # 启动（单端口 8004 HTTPS：/board /notes /quiz /tasks）
docker compose --env-file ../../.env -f 13-apisix.yml up -d --force-recreate apisix  # 改配置后重建
```

### 合并代码后更新容器（重要）

`up -d` 是幂等的：**镜像与配置都没变就原样保留容器**；且所有服务
`pull_policy: missing`——本机已有旧 `:latest` 时 `up -d` **不会**拉取新镜像。
所以"合并了 PR"不等于"线上已更新"，正确流程：

1. 等 GitHub Actions 的 **Docker Build & Push** 工作流跑完（push main 自动触发，
   构建并推送全部 `atoncooper/mind-base-*:latest`；未改动服务的镜像也会重建但内容不变）；
2. 服务器上带 `--pull` 重跑启动脚本——脚本先 `docker compose pull` 再 `up -d`
   （镜像更新 → 自动重建容器；拉取失败仅告警，继续用本地镜像）：

```bash
bash start-frontend.sh --pull    # server1
bash start-backend.sh --pull     # server2
```

3. 或单服务手动更新：`docker compose ... pull <svc> && docker compose ... up -d <svc>`。
   不要在服务器上本地 build——镜像一律来自 Docker Hub（CI 构建）。

## 六、跨机依赖：depends_on 为什么用不了，等价物是什么

`depends_on`（含 `condition: service_healthy`）只在**同一台主机、同一个 compose
project 内**生效——等待的也是本地容器的 healthcheck。它不能引用另一台机器上的
服务，更不能"探测一个远程 URL 视为依赖完成"。本目录每服务一份 compose（独立
project、分属两台主机），所以**没有任何一份文件能声明跨机 depends_on**，跨机
启动顺序靠三层保障：

1. **启动脚本远程健康门（本次新增）**：`start-backend.sh` 的 `wait_http`——
   在 overlay 内起一次性容器轮询 server1 的 minio `/minio/health/live` 与
   apisix `http://apisix:9080/`（收到任意 HTTP 响应即视为存活，含 404）。
   这就是"远程服务 OK = 依赖完成"的实现；超时只告警不阻断。探针镜像可用
   `WAIT_CURL_IMAGE` 覆盖（默认 `curlimages/curl:8.11.1`，server2 需能拉取）。
2. **网关侧健康检查**：APISIX 每个 upstream 配了 active check（5s `/health`），
   节点不可用自动摘除、恢复自动加回——运行期的"depends"由网关持续验证。
3. **应用内降级 + restart**：所有跨服务客户端带超时与 fail-open/fail-closed
   语义（会员档位、知识库 scope、M2M 写面各自方向不同），容器
   `restart: unless-stopped`——启动顺序错误造成的失败会在依赖恢复后自愈。

## 七、证书（关于浏览器警告，必须说清楚）

- Subject 已是完整字段：C=CN / ST=Sichuan / L=Chengdu / O=MindBase / OU=MindBase Platform；
  CA 的 CN=MindBase Root CA，叶子的 CN=访问主机名（MB_CERT_HOST）。
- SAN 覆盖：MB_CERT_HOST（域名或 IP）+ localhost / 127.0.0.1 / ::1 / app-pay / app-pay-test / postgres 及各内部服务名 + MB_CERT_EXTRA_SAN。
- **Subject 填得再完整也不会消除自签证书的浏览器警告**——警告来自信任链，不是字段缺失。
  消除警告的两条正路：
  1. 导入信任：把 secrets/certs/openresty/dev-ca.crt 导入访问端的
     Windows：certmgr.msc → 受信任的根证书颁发机构；macOS：钥匙串→系统→始终信任；
     Firefox 有独立证书库（设置→隐私与安全→证书→导入）。
     之后 https://<MB_CERT_HOST> 全绿；curl 加 --cacert secrets/certs/openresty/dev-ca.crt。
  2. 真 CA（推荐，有 mindbase.top 后所有人零警告）：
     ```bash
     # 前提：DNS A 记录 mindbase.top -> server1 公网IP；80/443 对公网开放
     mkdir -p /MindBase/data/letsencrypt
     docker run --rm -v mindbase_certbot_www:/var/www/certbot \
       -v /MindBase/data/letsencrypt:/etc/letsencrypt certbot/certbot \
       certonly --webroot -w /var/www/certbot -d mindbase.top \
       --email you@example.com --agree-tos --no-eff-email
     cp /MindBase/data/letsencrypt/live/mindbase.top/{fullchain,privkey}.pem /MindBase/secrets/certs/openresty/ 2>/dev/null || \
       (cp /MindBase/data/letsencrypt/live/mindbase.top/fullchain.pem /MindBase/secrets/certs/openresty/ && \
        cp /MindBase/data/letsencrypt/live/mindbase.top/privkey.pem /MindBase/secrets/certs/openresty/)
     chmod 600 /MindBase/secrets/certs/openresty/privkey.pem
     # .env 设 MB_CERT_KEEP=1（cert-gen 不再覆盖真证书），然后
     docker compose --env-file ../../.env -f 14-openresty.yml restart openresty
     # 续期（90 天，放 crontab）：
     # 0 3 * * 1 docker run --rm -v mindbase_certbot_www:/var/www/certbot -v /MindBase/data/letsencrypt:/etc/letsencrypt certbot/certbot renew --webroot -w /var/www/certbot && cp /MindBase/data/letsencrypt/live/mindbase.top/*.pem /MindBase/secrets/certs/openresty/ && docker exec mind-base-openresty openresty -s reload
     ```
- 重新生成：改 MB_CERT_HOST/EXTRA_SAN 后重跑 docker compose --env-file ../../.env -f 00-certs.yml up cert-gen
  （相关叶子自动按新 SAN 重签）；全量重签 MB_CERT_FORCE=1。
- server2 的 app-pay/app-content（board 域，证书目录 `secrets/certs/app-content`）/postgres（`secrets/certs/postgres`）必须用 server1 拷来的**同一套**证书（客户端信任的就是这套 dev-CA）。
  `secrets/certs/postgres/server.key` 由 gen-certs.sh 改为 postgres(999) 0600——从 server1 拷贝
  `secrets/` 时需用 root（`sudo scp/tar`），否则普通用户读不到该私钥。

## 八、验证

```bash
# server2 → server1 按名解析
docker run --rm --network mind-base-overlay busybox ping -c2 minio
# server1 → server2
docker exec mind-base-apisix getent hosts app-user
# 健康面（/health 的 vector 段应返回 store=pgvector、available=true、真实 chunk 数）
docker exec mind-base-app-ts wget -qO- http://127.0.0.1:8000/health
docker exec mind-base-postgres pg_isready -h 127.0.0.1 -p 5432 -U mindbase -d mind_base_ts
# app-user 健康面（8006 auth+settings 单监听；8015 已不再监听）
docker run --rm --network mind-base-overlay curlimages/curl:8.11.1 -s "http://app-user:8006/health"; echo
# app-content 单端口健康面（8004 HTTPS）
docker run --rm --network mind-base-overlay curlimages/curl:8.11.1 -sk https://app-content:8004/health; echo
# 端到端：浏览器 https://<MB_CERT_HOST> 登录 + 聊天；docker logs -f mind-base-apisix
```

## 九、排障

| 症状 | 检查 |
|---|---|
| 跨机 ping 不通 | 安全组 4789/udp（overlay 数据面）、7946/tcp+udp、2377/tcp |
| server2 起容器报 network not found | server2 未加入 swarm 或 overlay 没建 |
| apisix 502 | 对应后端容器没起/不健康：getent hosts <服务名> |
| app-pay 拒启 | ../../app-pay/certs 缺失（未从 server1 拷） |
| postgres 拒启（private key file has group or world access / must own） | `secrets/certs/postgres/server.key` 属主/权限不对：重跑 00-certs（容器内 root 会 chown 999:999 + 0600）或手工 `chown 999:999`/`chmod 600` |
| app-ts /health 的 vector.available=false | postgres 未起/证书不受信/密码不符：`docker logs mind-base-postgres`、确认 .env 的 POSTGRES__PASSWORD 两机一致 |
| app-content board TLS 握手失败 | server2 的 secrets/certs/app-content（app-content 挂载的证书目录）不是 server1 那套 dev-CA |
| minio 事件不触发云盘管线 | redis 密码不一致；docker restart mind-base-minio |
| 镜像拉取失败 | server2 无本地镜像且 Hub 不可达：docker pull 手动补 |
