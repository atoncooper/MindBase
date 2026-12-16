# 选择部署方式

[文档首页](../README.md) · [功能验收](verification.md) · [备份与恢复](recovery.md)

| 场景 | 从哪里开始 | 部署前确认 |
| --- | --- | --- |
| 本机体验或内部试用 | [单机 Compose](quick-start.md) | 主机可信，80 和 443 可用，已准备一种登录方式 |
| 单机生产 | [生产部署与升级](standard.md) | 域名、证书、备份位置和维护窗口已确定 |
| 前端和后端分两台机器 | [两机部署](../../deploy/docker/README.md) | 两台机器之间的地址、证书和访问规则已核对 |
| 已有集群或需要隔离运行环境 | [Kubernetes](../kubernetes/README.md) | 节点、持久卷、负载均衡和沙箱运行时已规划 |
| 离线交付或镜像分发 | [交付清单](packages.md) | 已确定接收端架构和镜像来源 |

## 单机服务范围

根 [Compose 文件](../../docker-compose.yml) 引入 [compose 目录](../../compose/)中的编排。主栈包含入口、用户端、管理台、业务服务、支付、沙箱、数据库、对象存储和证书任务。默认沙箱运行时挂载宿主 Docker socket，部署前请确认主机的信任边界。

先启动主栈，再按需执行下表中的命令。单独指定 `ai` 只会选中 Higress、TLS 代理和基础依赖，无法启动整套应用。

| 需要的能力 | 操作 | 如何确认 |
| --- | --- | --- |
| 本机 AI 网关 | `docker compose --profile ai up -d` | 本机打开 http://127.0.0.1:18081 并完成[模型路由配置](quick-start.md) |
| Office 渲染 | `docker compose --profile office up -d gotenberg` | 导出一份包含正文的文档并打开 |
| 代码执行 | 按[沙箱镜像说明](../../deploy/sandbox/README.md)准备运行镜像 | 通过聊天执行一次简单计算并核对工具结果 |
| 调试或支付测试 | 仅在测试环境选择 `tools` 或 `pay-test` | `full` 会同时带上这两组服务，仍不含 `office` |

查看当前版本选中的服务时使用 `docker compose config --services`。查看实际状态时使用 `docker compose --profile "*" ps -a`。检查失败时按[验收表](verification.md)定位到具体服务。

## 已经有数据的实例

保留原有 `.env`、主密钥、证书和数据卷。从[生产部署第 10 节](standard.md)开始。若接手的只有备份，先在隔离主机完成[恢复演练](recovery.md)。
