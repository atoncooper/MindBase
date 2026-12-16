# 部署验收与故障定位

[部署指南](README.md) · [集群探针与端口转发](../kubernetes/03-deploy-and-verify.md)

首次安装、升级和恢复后使用同一套业务检查。以下命令在 Compose 宿主机执行。集群部署按上方链接检查工作负载，再执行第 3 节。

## 1. 确认容器与入口

```bash
docker compose --profile "*" ps -a
curl -fsS http://127.0.0.1/_edge/health
curl -fkSs https://localhost/health
```

证书任务应以 0 退出，常驻服务应保持运行，有健康探针的服务应变为 `healthy`。`/_edge/health` 检查 OpenResty，`/health` 经 APISIX 到 app-ts，成功结果可能缓存 5 秒。正式环境使用真实域名和 HTTPS 验证证书，去掉 `-k`。以下 `-k` 仅用于本机开发证书诊断。

## 2. 定位服务

```bash
for port in 8000 8006 8004 8002 8016; do
  printf '\n%s ' "$port"
  curl -fkSs --max-time 10 "https://127.0.0.1:$port/health" || echo "检查失败"
done
docker compose port app-cloud 8007
curl -fkSs "https://$(docker compose port app-cloud 8007)/health"
curl -fsS http://127.0.0.1:8017/health
```

| 检查点 | 成功条件 | 失败时先查 |
| --- | --- | --- |
| 入口 | 首页可加载，健康请求成功 | `docker compose logs --tail=100 openresty frontend apisix` |
| app-ts · 8000 | 返回成功，检索场景要求 `vector.available=true` | `docker compose logs --tail=100 app-ts postgres` |
| app-user · 8006、app-content · 8004 | 两个健康请求均成功 | 登录查 app-user，保存查 app-content，继续核对 MySQL、MongoDB 和 Redis |
| app-cloud · 8007 | 使用实际映射端口返回成功 | 宿主端口从 8007–8009 分配，检查 app-cloud 和 MinIO |
| app-pay · 8002、app-admin-api · 8016 | 两个 HTTPS 探针均成功 | 检查支付库迁移、证书任务和管理台初始口令 |
| app-sandbox · 8017 | HTTP 探针成功 | 检查 opensandbox-server、运行镜像和沙箱密钥 |

## 3. 验证用户实际操作

使用测试账号和无敏感内容的样本。按已启用的能力记录通过、失败或未启用。

| 操作 | 通过条件 | 失败时如何缩小范围 |
| --- | --- | --- |
| 登录后新建笔记，保存并刷新 | 仍可读到刚才的文字 | 查看浏览器中失败请求的状态码，401 先查会话，502 先查网关 |
| 将“海棠项目的验收代号为 HT-7392”保存为 UTF-8 文件 `haitang.txt` 并上传云盘 | 能打开文件，解析和向量化完成 | 能预览但处理失败时，查 app-cloud 任务日志和 app-ts 的向量模型请求 |
| 在新对话中选择该文件，询问“海棠项目的验收代号是什么？” | 回答包含 `HT-7392`，来源指向 `haitang.txt` | 核对检索范围和索引状态。若普通对话也失败，检查 Higress 消费者与模型路由 |
| 打开管理台并完成首次改密，退出后再登录 | 新密码生效，可打开用户列表 | 核对管理台独立会话和 app-admin-api 日志 |
| 启用沙箱后让助手用代码计算 17 × 23 | 工具执行记录显示结果 391 | 仅有文字回答无法证明代码已执行，检查运行时和镜像 |

记录部署版本、检查时间、失败步骤和脱敏日志。升级后若出现数据缺失或写入异常，暂停放量并按[恢复演练](recovery.md)核对恢复点。
