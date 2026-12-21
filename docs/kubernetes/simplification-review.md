# Kubernetes 部署精简评估

本评估基于仓库中的清单和部署脚本。首次部署优先使用 `bash deploy/k8s/bootstrap.sh --wait`；多节点集群加 `--database-node <节点名>`。脚本默认使用 `deploy/k8s-overlays/minimal`，不部署沙箱控制层，并关闭 app-ts 的沙箱工具。它仍需要 `.env`、证书、可用存储和 AI 网关，具体步骤见 [部署手册](README.md)。

| 方向 | 当前情况和建议 | 代价或前置条件 |
| --- | --- | --- |
| 沙箱 | 首次部署使用 minimal overlay；确需代码执行时再安装 OpenSandbox 并使用 `--with-sandbox`。 | 无沙箱时不能执行代码；从完整部署切换到 minimal 时，`apply` 不会删除已有沙箱资源。管理 API 的沙箱管理功能也不可用。 |
| AI 网关 | 复用已有 Higress，通过 `.env` 中的 `AI_GATEWAY__BASE_URL` 配置可访问的地址。默认清单不创建 Higress。 | 必须配置网关的模型、路由和消费者凭证；默认 `http://higress:8080/v1` 在没有同名 Service 时不可用。 |
| 数据服务 | 优先使用现有受管数据库和对象存储可减少集群内有状态工作负载及备份运维。 | 当前清单仍创建六个有状态工作负载；外接需要单独设计 overlay、连接地址、认证、初始化及迁移，不能仅删除 StatefulSet。 |
| 网关层 | OpenResty 和 APISIX 各有入口缓存、鉴权和路由职责，暂保留。 | 合并前须验证上传、分享、SSE、身份头清理、内部 key-auth 和全部显式路由；不能直接绕过 APISIX。 |
| 服务数量 | 暂保留业务服务边界；部署复杂度优先通过现有脚本和 overlay 降低。 | 合并服务涉及数据归属、鉴权、发布和故障隔离，需独立设计及端到端验证。 |

## 使用和运维注意事项

- `bootstrap.sh` 会更新集群 Secret、ConfigMap 和节点标签；运行前核对 `kubectl config current-context`。已有环境须保留原数据库凭据和 `secrets/api_key_encryption_key`，并备份主密钥；缺失时脚本会生成新密钥，旧加密数据可能无法解密。
- 脚本默认沿用已有 `.env.k8s`，修改 `.env` 后需显式加 `--refresh-env-k8s`；更新 Secret 或 ConfigMap 后按部署手册重启受影响的工作负载。
- `--wait` 对超时工作负载只输出警告，脚本成功退出不代表业务验收通过。检查 Pod、PVC 和入口后，按 [部署与验收](03-deploy-and-verify.md) 完成验证。
- 默认数据节点约束将有状态工作负载放到带 `mindbase.io/database=true` 的节点。节点故障、卷迁移和备份恢复仍需运维规划；减少副本不等同于高可用。
- 最小部署仍包含管理 API，但不包含管理前端；开发证书和集群内明文 Redis/Mongo 配置需要按目标环境评估，生产要求见 [运维手册](04-operations.md)。

建议下一步先在目标集群完成一次最小部署及恢复演练，再根据现有托管服务确定外接数据层的 overlay；在验证之前不要把架构合并当作部署前提。
