# TLS / 内部服务加密（已完成）

> 状态：**阶段一（网关/身份/MCP/任务/支付链路）+ 阶段二（应用自身 TLS 监听）+ 阶段三（数据层 TLS）均已上线并验证**（2026-11-15）；2026-12 起数据层向量库由 PostgreSQL/pgvector 承担、APISIX 为 standalone 配置模式（Milvus/etcd 已退役）。

## 1. 证书体系（仓库根 secrets/certs/，整体 gitignored；app-pay 例外）

    secrets/certs/
    ├── openresty/{dev-ca.crt,dev-ca.key,dev-ca.srl,fullchain.pem,privkey.pem}
    │     └─ 共享开发 CA（根锚点）+ 浏览器入口叶子
    ├── ca-bundle.crt            # 系统公共 CA + dev CA（容器统一信任 bundle）
    ├── <service>/               # 每个服务/数据面一份叶子
    │   ├── dev-ca.crt
    │   ├── server.crt
    │   └── server.key

- 由 scripts/gen-certs.sh 统一签发（compose cert-gen 一次性容器，幂等/自动续期）；scripts/certgen.Dockerfile 增加 ca-certificates 以生成信任 bundle。
- 所有叶子共用一份 CA，**SAN 覆盖全部服务/数据面别名**（app-user、apisix、mysql、mongo、redis、**postgres**、minio…），任何客户端都能按 compose DNS 名校验证书。
- **叶子 EKU = serverAuth,clientAuth**：同一批叶子既做服务端证书，也为将来需要 mTLS 的链路预留客户端身份（当前各数据面均为单向 TLS，客户端不要求证书）。
- app-pay 例外：叶子仍在 app-pay/certs/（PAY_TLS_CERT/KEY 相对路径契约）。
- 信任注入：
  - Go 服务：挂载 ca-bundle.crt 覆盖 /etc/ssl/certs/ca-certificates.crt，SSL_CERT_FILE 指向它；
  - Node（app-ts）：同上挂载 + NODE_EXTRA_CA_CERTS；PostgreSQL 客户端另外显式传 ssl.ca + servername（唯一映射点 `src/infra/postgres.ts`）；
  - Java（app-pay）：一次性 cert-truststore 容器用 keytool 生成 app-pay/certs/truststore.p12（PKCS12, changeit），**先导入 JRE 默认 cacerts（公网 CA，支付宝/微信等出站必需），再追加内部 dev CA**，经 JAVA_TOOL_OPTIONS 注入；只导入内部 CA 会导致 PKIX path building failed；
  - OpenResty：proxy_ssl_verify on + proxy_ssl_trusted_certificate /etc/openresty/certs/dev-ca.crt。

## 2. 最终加密矩阵

### 2.1 边缘 / 网关

| 链路 | 状态 | 校验 |
|---|---|---|
| 浏览器 → OpenResty:443 | **HTTPS** | dev CA（浏览器需信任一次） |
| OpenResty → APISIX:9443 | **HTTPS** | OpenResty 真校验（dev CA；upstream 静态块 keepalive+重试） |
| OpenResty → frontend:8443 / sandbox:8443 / higress:9443 | **HTTPS** | 同 netns OpenResty stream TLS 前置（镜像不自带 TLS），edge 真校验 |
| OpenResty → app-cloud:8007(公开分享) / minio:9000 | **HTTPS** | edge 真校验（minio 预览走 proxy_ssl_verify off，预签名/自签场景）；app-user/app-admin-api 现在只由 APISIX 访问 |
| APISIX forward-auth → app-user | **HTTPS** | 同上 |
| 管理台 UI(3001) → app-admin-api:8016 | **HTTPS** | nginx(admin UI 镜像) 真校验（dev CA + `proxy_ssl_name app-admin`；入口 3001 仅回环/SSH 隧道） |
| APISIX 自身 TLS | 9443 监听 + 声明式 ssls（render-config.sh 注入 PEM，SNI 覆盖 apisix/mindbase/localhost） | — |

### 2.2 服务 ↔ 服务（应用自身 TLS 监听）

| 服务 | 监听 | 出站 |
|---|---|---|
| app-user | 8006/8015 **HTTPS**（auth/settings；B 站域 8010 已移除，TLS__CERT_FILE/KEY_FILE） | MySQL TLS、Mongo TLS、Redis rediss://、MinIO https、APISIX https |
| app-content | 8004 **HTTPS**（原有） | MySQL TLS |
| app-cloud | 8007 **HTTPS**（server.tls + ListenAndServeTLS） | MySQL TLS、Mongo TLS、Redis rediss://、MinIO https、APISIX https |
| app-admin-api | 8016 **HTTPS**（server.tls） | MySQL TLS（主库 MYSQL_TLS_MODE；支付库同） |
| app-pay | 8002 **HTTPS**（PEM，app-pay/certs） | app_pay MySQL **sslMode=REQUIRED**；APISIX https（PKCS12 truststore） |
| app-content-mcp | 8019 **HTTPS**（CONTENTMCP__SERVER__TLS__ENABLED=true） | APISIX（key-auth internal 路由）https |
| app-sandbox / frontend / higress | 容器内仍明文，由同 netns OpenResty stream 前置终结 TLS（8443/8443/9443） | — |
| frontend SSR → OpenResty:443 | **HTTPS**（INTERNAL_API_URL=https://openresty:443 + NODE_EXTRA_CA_CERTS；旧镜像的 `http://nginx:80` 由网络 alias 兜底） | 真校验 |

### 2.3 数据层

| 组件 | 服务端 | 客户端 |
|---|---|---|
| MySQL（mind_base / app_pay） | --require-secure-transport=ON（8.4 自动证书，非 dev CA） | Go 各服务 DSN 追加 &tls=skip-verify（MYSQL_TLS_MODE，compose 注入）；app-pay JDBC sslMode=REQUIRED&useSSL=true&requireSSL=true（CLI 覆盖，镜像未重建） |
| MongoDB | --tlsMode requireTLS --tlsCertificateKeyFile /tls/server.pem --tlsCAFile /tls/ca.crt --tlsAllowConnectionsWithoutCertificates（secrets/certs/mongo） | .env MONGO__URI 追加 &tls=true（Go / app-ts 全部） |
| Redis | --tls-port 6379 + --port 6380（legacy 明文仅给 MinIO bucket notify）；dev CA 证书 | 业务客户端一律 rediss://（CA 走 ca-bundle） |
| MinIO | /root/.minio/certs/{public.crt,private.key}（dev CA 叶子，SAN 含 minio） | OpenResty / app-ts / app-cloud / app-sandbox 全部 https |
| PostgreSQL（pgvector） | **TLS-only**：`postgresql.conf` 开 `ssl=on`（`/certs/server.crt` + `server.key` + `dev-ca.crt`）；`pg_hba.conf` 仅 `hostssl` 允许 TCP（`host … reject`），scram-sha-256；私钥 0600 + 属主 postgres(999)（`scripts/gen-certs.sh` 统一修正） | app-ts `pg` Pool：`ssl.ca=/app/certs/dev-ca.crt` + `servername=postgres` + `rejectUnauthorized=true`（`src/infra/postgres.ts` 唯一映射点） |

## 3. 已验证（2026-11-15，真实请求）

    # 边缘（Windows 本机 curl 走 schannel，需要 --ssl-no-revoke）
    curl -s -6 --ssl-no-revoke --cacert secrets/certs/openresty/dev-ca.crt \
      -H 'Authorization: Bearer <token>' -H 'X-Requested-With: XMLHttpRequest' \
      https://localhost/account          # 200（Next.js 页面 SSR 正常）
    curl ... https://localhost/auth/me   # 200 {"uid":...,"nickname":"AtonCooper",...}
    # /pay/membership /pay/products /quota/summary /chat/sessions /notes
    # /cloud/folders /cloud/videos 均为 200

- **MySQL**：SHOW GLOBAL STATUS LIKE 'Ssl_accepts' = 28（mind_base）/ 23（app_pay）→ 客户端确实走 TLS。
- **Redis**：redis-cli --tls --cacert /certs/dev-ca.crt -p 6379 ping → PONG。
- **Mongo**：mongosh --tls ... --eval 'db.adminCommand({ping:1})' → { ok: 1 }。
- **PostgreSQL**：容器 healthcheck healthy（`pg_isready`）；app-ts 日志 `[PGVECTOR] initialized ... cloud_drive_chunks`、`/health` 的 `vector.available=true`；`psql "sslmode=require"` 可连接（`SHOW ssl` = on）。
- **app-pay**：[PAY] env_summary ... rdbms=jdbc:mysql://app-pay-mysql:3306/app_pay?sslMode=REQUIRED...。
- **app-ts**：MCP 12 工具 kind=ok、board 5/5 注册、[BOOT] listening on https://0.0.0.0:8000。

## 4. 关键实现要点 / 坑

1. **APISIX 3.20**：ssl.listen 里 enable_http2 已废弃（去掉）；9443 证书必须由声明式 `ssls` 按 SNI 提供（`apisix/render-config.sh` 注入 PEM，证书缺失时删掉整块）；`apisix.ssl.cert/key` 不参与该 listener（CLI 固定使用 `cert/ssl_PLACE_HOLDER.crt` 占位，已在 3.11→3.20 升级时删除这两个死配置）。
2. **PostgreSQL 私钥权限**：postgres 以 uid 999 运行，`secrets/certs/postgres/server.key` 必须 0600 且属主 999，否则启动报 private key file has group or world access / must be owned by the PostgreSQL user；cert-gen 在容器内以 root 运行时自动 `chown 999:999` + 0600（K8s 由 StatefulSet 的 initContainer 修正 Secret 卷权限）。
3. **PostgreSQL 配置必须完整**：`deploy/config/postgresql/postgresql.conf` 是唯一服务端配置源（根 compose / deploy/docker / k8s ConfigMap `postgres-conf` 共用），以 `config_file` 方式挂载；`pg_hba.conf` 通过 `hba_file` 显式指向挂载点（不在 PGDATA 默认路径）。改配置 = 改文件 + 重建容器/滚动重启，不要把服务端配置塞进 k8s 清单目录。
4. **PostgreSQL 客户端统一入口**：`src/infra/postgres.ts` 的 `connectPostgres()` / `postgresSslConfig()` 是进程内唯一 `pg.Pool` 工厂与 TLS/SNI 映射点，infra 之外禁止 new Pool 或读连接配置。
5. **Redis 双端口**：MinIO bucket notify 不支持 rediss://（too many colons in address），所以保留 6380 明文仅供 MinIO；业务客户端全部 rediss://。
6. **Windows curl**：本机 curl 是 schannel 后端，--cacert 之外必须加 --ssl-no-revoke（否则 schannel: the revocation status is unknown），localhost 解析到 ::1 时用 -6。

7. **APISIX 配置源（3.20 standalone）**：`deployment.role: data_plane` + `role_data_plane.config_provider: yaml`，运行时真值 = 启动时渲染的 `conf/apisix.yaml`（模板 `apisix/apisix.yaml.template`，必须以 `#END` 结尾）；没有 etcd、没有 Admin API（9180）、没有内嵌 Dashboard，也没有 `APISIX_ADMIN_KEY`。改配置 = 改模板后重建容器；备份 = git + `.env` + `secrets/`（无 etcd 快照）。

## 5. 维护 / 轮换

    docker compose run --rm --no-deps cert-gen all        # 幂等：有效复用、临期重签
    docker compose run --rm --no-deps cert-gen services   # 只重签服务叶子（CA 必须在）
    MB_CERT_FORCE=1 ... cert-gen all                      # 强制全量重签

- 叶子默认 825 天、剩余 ROTATE_WITHIN_DAYS 内自动重签；重签后重启对应容器（服务启动时读证书）。
- 新增服务：在 gen-certs.sh 的 service 列表与 SAN alias 列表各加一行 → 重跑 services → 挂载 secrets/certs/<name> + 设置对应 TLS env。
- 生产替换正式 CA：MB_CERT_KEEP=1 + 外部证书（保持挂载路径契约不变）。

## 6. 例外与待办

| 项 | 现状 | 原因 / 后续 |
|---|---|---|
| APISIX → 上游 | 只加密不校验证书 | APISIX 3.20 已支持 `tls.verify`/`tls.ca_certs`；当前未挂内部 CA，换正式 CA 后可逐 upstream 打开，或在 OpenResty→APISIX 侧保持真校验。 |
| 管理台 UI 入口 | 127.0.0.1:3001 明文（仅回环/SSH 隧道） | 静态 SPA + `/api` 反代；`/api` 到 app-admin-api 已是 https 且真校验，302/登录 cookie 在回环内。要全链路 https 可再给 admin UI nginx 加 8443 TLS 监听（非必需）。 |
| deploy/k8s（K8s 清单） | PostgreSQL TLS 已接（Secret `postgres-tls` + initContainer 修正私钥权限）；MinIO/Redis/Mongo 等数据层仍未挂证书 ConfigMap/Secret，应用侧 `30-apps` 已部分同步 | 逐组件补 cert Secret 挂载与 TLS 参数；单机 compose 是已验证路径。 |
| secrets/certs 目录 | 整体 gitignored | 新 clone 后第一次 docker compose up 由 cert-gen 自动生成。 |
