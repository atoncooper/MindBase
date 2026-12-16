# 接口与故障排查

[文档首页](../README.md) · [API 概览](api.md) · [常见问题](faq.md)

| 现象 | 先检查 | 详细说明 |
| --- | --- | --- |
| 首页打不开或返回 502 | 确认入口可达，再检查前端和业务网关 | [分层验收](../deploy/verification.md) |
| 登录后仍返回 401 | 确认使用了对应站点的会话，检查请求前缀和认证服务 | [接口鉴权](api.md) · [Google 回调](../architecture/auth-google-oauth.md) |
| 聊天能回答，找不到文件 | 查看文件解析和向量化状态，再用文件内的独有短语提问 | [检索验收](../deploy/verification.md) |
| 服务间调用返回 403 | 核对调用方与网关使用的消费者和密钥映射 | [服务认证](../architecture/service-key-auth.md) |
| 集群 Pod 长时间未就绪 | 查看事件、PVC 与初始化容器 | [集群排障](../kubernetes/05-troubleshooting.md) |
| 升级后数据异常 | 暂停写入，保留现场并核对备份版本 | [恢复演练](../deploy/recovery.md) |

提交问题时附上版本、部署方式、时间与时区、复现步骤、预期和实际结果，以及[脱敏日志](../architecture/logging.md)。请移除令牌、Cookie、连接串和文档正文。
