# 架构与平台

> [← 返回文档索引](../README.md)

本目录放**系统架构、配置体系、TLS/边缘网关、日志与认证安全**等平台级文档；它们是部署和排障的底层依据。实现细节看代码与各服务 `README.md`。

## 文档

| 文档 | 内容 |
|---|---|
| [architecture.md](architecture.md) | 服务拓扑、端口、OpenResty → APISIX 路由、数据归属、配置体系、CI；本目录入口 |
| [configuration.md](configuration.md) | 分层配置：各服务 YAML 入口、共享 env、Higress AI 网关、密钥清单、`.env` 边界 |
| [tls.md](tls.md) | 证书体系、开发 CA、服务间/数据层 TLS 加密矩阵、轮换与例外 |
| [openresty-edge.md](openresty-edge.md) | OpenResty 边缘层：TLS、负载均衡、多级缓存、软 purge、APISIX 上游与扩容、运维速查 |
| [logging.md](logging.md) | app-ts 日志规范：结构化字段、请求关联、脱敏、轮转/压缩/保留、访问日志与排障 |
| [auth-google-oauth.md](auth-google-oauth.md) | Google OAuth 2.0：Google Cloud 配置、popup 回调、绑定与安全边界 |
| [service-key-auth.md](service-key-auth.md) | 服务密钥的现行分域配置与后续设计（动态签发尚未落地） |

## 推荐阅读顺序

1. 先读 [architecture.md](architecture.md) 了解服务/端口/路由/数据归属；
2. 部署前读 [configuration.md](configuration.md) 与 [tls.md](tls.md)；
3. 改入口/缓存/网关看 [openresty-edge.md](openresty-edge.md) 和 [service-key-auth.md](service-key-auth.md)；
4. 排障看 [logging.md](logging.md)；登录/OAuth 看 [auth-google-oauth.md](auth-google-oauth.md)。

## 相关

- 部署：[deploy/standard.md](../deploy/standard.md)、[kubernetes/README.md](../kubernetes/README.md)、[deploy/quick-start.md](../deploy/quick-start.md)
- 开发：`AGENTS.md`（本地维护，不入 git）、[development/project-structure.md](../development/project-structure.md)
- 服务代码与简介：`app-ts/README.md`、`app-go/*/README.md`、`app-pay/README.md`
