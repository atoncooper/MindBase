# MindBase 文档

MindBase 将云盘文档、笔记和科研资料放在同一工作台中。要验证检索问答，请先上传云盘文档。单独保存一篇笔记不会把正文加入云盘索引。

## 从这里开始

| 你的目标 | 阅读顺序 | 完成标志 |
| --- | --- | --- |
| 在一台机器上体验 | [单机快速部署](deploy/quick-start.md) → [功能验收](deploy/verification.md) | 能登录、保存笔记，并从上传的文件中查到答案 |
| 上线或升级已有实例 | [生产部署](deploy/standard.md) → [恢复演练](deploy/recovery.md) | 正式域名通过验证，有可恢复的备份和回滚版本 |
| 部署到集群 | [Kubernetes 手册](kubernetes/README.md) → [组件索引](kubernetes/components/README.md) | 工作负载就绪，入口和业务验收通过 |
| 交付给另一台主机或团队 | [部署选型](deploy/README.md) → [打包与校验](deploy/packages.md) | 接收方能核对版本、镜像和配置 |
| 参与开发 | [本地环境](development/getting-started.md) → [项目结构与测试](development/project-structure.md) | 能独立运行目标模块的检查 |

## 理解一次请求

用户端从 `/mindbase/api/v1/` 发起请求。OpenResty 将业务请求交给 APISIX，受保护的请求由 app-user 校验身份。上传文档后，app-cloud 管理文件和解析进度，app-ts 负责切块、向量化和问答。管理台使用独立的登录和 API 入口。

- [系统架构与数据归属](architecture/architecture.md)解释服务之间如何调用。[配置与密钥](architecture/configuration.md)列出各服务读取的配置；[MCP API Key 管理](mcp-api-keys.md)说明两类 Key 来源（用户自助个人 Key 与管理台/内部签发 Key）、校验、轮换、撤销和安全边界。
- [接口参考](reference/api.md)说明路由、鉴权和流式事件。仓库中的 `api/` 保存旧版接口，新增调用请核对[网关路由](../apisix/apisix.yaml.template)与对应服务代码。
- [开发指南](development/README.md)收录编辑器配置和数据访问说明。[运维与常见问题](reference/README.md)按故障现象提供入口。

## 使用约定

命令默认从仓库根目录在 Bash 中执行。请使用与部署版本相同的文档和清单。示例中的域名、节点名和镜像版本需替换为本环境的值。排障时只分享脱敏信息。

[项目介绍](../README.md) · [版本记录](../CHANGELOG.md) · [架构专题](architecture/README.md)
