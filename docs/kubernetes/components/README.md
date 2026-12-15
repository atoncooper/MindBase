# 组件部署索引

按部署依赖顺序排列；每个页面都包含清单/资源、配置、部署、验证、运维与排障。

| 顺序 | 组件 | 页面 | 清单 |
|---|---|---|---|
| 1 | 主 MySQL | [mysql.md](mysql.md) | `20-data/mysql.yaml` |
| 2 | app-pay MySQL | [app-pay-mysql.md](app-pay-mysql.md) | `20-data/mysql-extras.yaml` |
| 3 | PostgreSQL + pgvector | [postgresql.md](postgresql.md) | `20-data/postgres.yaml` |
| 4 | MongoDB | [mongodb.md](mongodb.md) | `20-data/mongo.yaml` |
| 5 | Redis | [redis.md](redis.md) | `20-data/redis.yaml` |
| 6 | MinIO | [minio.md](minio.md) | `20-data/minio.yaml` |
| 7 | APISIX | [apisix.md](apisix.md) | `30-apps/apisix.yaml` |
| 8 | OpenResty 入口 | [openresty.md](openresty.md) | `30-apps/openresty.yaml` |
| 9 | frontend | [frontend.md](frontend.md) | `30-apps/frontend.yaml` |
| 10 | app-ts | [app-ts.md](app-ts.md) | `30-apps/app-ts.yaml` |
| 11 | app-user | [app-user.md](app-user.md) | `30-apps/app-user.yaml` |
| 12 | app-cloud | [app-cloud.md](app-cloud.md) | `30-apps/app-cloud.yaml` |
| 13 | app-content | [app-content.md](app-content.md) | `30-apps/app-content.yaml` |
| 14 | app-content-mcp | [app-content-mcp.md](app-content-mcp.md) | `30-apps/app-content-mcp.yaml` |
| 15 | app-pay | [app-pay.md](app-pay.md) | `30-apps/app-pay.yaml` |
| 16 | app-admin | [app-admin.md](app-admin.md) | `30-apps/app-admin.yaml` |
| 17 | app-sandbox | [app-sandbox.md](app-sandbox.md) | `30-apps/app-sandbox.yaml` |
| 18 | OpenSandbox 运行时 | [opensandbox.md](opensandbox.md) | `40-sandbox/` |
| 19 | Higress（可选） | [higress.md](higress.md) | `30-apps/higress.yaml` |

公共前置见 [../02-secrets-and-configmaps.md](../02-secrets-and-configmaps.md)，节点分工见 [../04-operations.md](../04-operations.md)。
