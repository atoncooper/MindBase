# 参考与 FAQ

> [← 返回文档索引](../README.md)

本目录放**速查/参考/常见问题**类文档；完整 API 规范在仓库根 [api/README.md](../../api/README.md)。

| 文档 | 内容 |
|---|---|
| [api.md](api.md) | API 概览：请求入口、鉴权、按域前缀、SSE 帧与错误约定 |
| [faq.md](faq.md) | 常见问题：运行环境、数据存储、AI 密钥、科研沙箱、管理台与运维 |
| [API 完整参考](../../api/README.md) | OpenAPI 规格 + Swagger UI + 端点/鉴权/内部 M2M 清单 |

## 其他参考入口

- 根 [README.md](../../README.md)：项目介绍与详细部署；
- [deploy/README.md](../deploy/README.md)：部署文档包总览、默认栈/健康检查；
- `AGENTS.md`（仓库根，本地维护、不入 git）：开发规范与红线；
- `plan/`（本地设计文档，不入 git）：各专题设计与实施计划。

## 常用排障入口

| 现象 | 先看 |
|---|---|
| 部署/启动/健康检查 | [deploy/README.md](../deploy/README.md)、[deploy/quick-start.md](../deploy/quick-start.md)、[deploy/standard.md](../deploy/standard.md) |
| K8s Pod/PVC/入口/沙箱 | [kubernetes/README.md](../kubernetes/README.md)（按组件：`kubernetes/components/`） |
| 配置/密钥/网关 | [architecture/configuration.md](../architecture/configuration.md)、[architecture/logging.md](../architecture/logging.md) |
| AI/模型/沙箱 | `app-ts/README.md`、`app-go/app-sandbox/README.md`、[reference/faq.md](faq.md) |
| 登录/OAuth/Token | [architecture/auth-google-oauth.md](../architecture/auth-google-oauth.md)、[architecture/service-key-auth.md](../architecture/service-key-auth.md) |
