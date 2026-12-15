# Higress AI 网关（集群内可选）部署

> 清单：[`deploy/k8s/30-apps/higress.yaml`](../../../deploy/k8s/30-apps/higress.yaml)（**默认在 `kustomization.yaml` 中注释**）。

## 1. 两种模式（二选一）

- **外部/独立 Higress（默认，参考部署）**：不把 Higress 放进集群；`mindbase-defaults` 的 `AI_GATEWAY__BASE_URL` 默认 `http://higress:8080/v1`，部署前在 `mindbase-env`/`.env.k8s` 设置外部网关可达地址（app-ts/app-cloud 均映射为 optional Secret 键）并重启两者，或直接改 `mindbase-defaults`；外部网关的消费者 key 与 `AI_GATEWAY__API_KEY` 一致。
- **集群内 Higress**：取消 `deploy/k8s/kustomization.yaml` 中 `- 30-apps/higress.yaml` 注释，随 base 一起部署；无需改 `AI_GATEWAY__BASE_URL`（保持 `http://higress:8080/v1` 即可）。

## 2. 集群内清单与资源

- Service `higress`：ClusterIP，8080（gateway）、8001（console）。
- Deployment `higress`：**1 副本，strategy `Recreate`**（`/data` 为 RWO PVC）；`revisionHistoryLimit: 3`；镜像 `higress-registry.cn-hangzhou.cr.aliyuncs.com/higress/all-in-one:latest`（`Always`；**生产固定 digest**）。
- env：`GATEWAY_HTTP_PORT=8080`、`GATEWAY_HTTPS_PORT=8443`、`CONSOLE_PORT=8001`、`NO_PROXY`/`no_proxy` 内部名单（避免被宿主注入代理劫持）。
- 端口：8080（AI 网关入口）、8443（HTTPS，当前未作为 Service 暴露）、8001（控制台）。
- 挂载：PVC `higress-data`（5Gi，RWO，默认 SC）→ `/data`（控制台配置/路由/Provider 持久化）。
- 探针：startup TCP 8080（5s×24）、readiness TCP 8080（10s×18）、liveness TCP 8080（30s）。
- 资源：requests 250m/512Mi，limits 1 CPU/2Gi。

## 3. 部署步骤（集群内）

```bash
# 1) 取消 kustomization.yaml 中 30-apps/higress.yaml 注释
# 2) 应用（或先单独 apply）
kubectl apply -k deploy/k8s
kubectl -n mind-base rollout status deploy/higress --timeout=300s

# 3) 配置控制台（仅 port-forward；控制台默认无公网暴露）
kubectl -n mind-base port-forward svc/higress 18081:8001 &
# 浏览器/CLI 打开 http://127.0.0.1:18081，配置：
#   - Provider：供应商 API Key / Base URL（密钥只存控制台 /data，不进 .env/日志）
#   - 路由：/v1（OpenAI 兼容 chat/embedding）与 /api/v1（rerank 等原生透传；模型名原样透传）
#   - Consumer：创建 mindbase-backend，key 必须与 mindbase-env.AI_GATEWAY__API_KEY 一致
```

## 4. 验证

```bash
kubectl -n mind-base get deploy,pod,svc,pvc -l app=higress -o wide
kubectl -n mind-base logs deploy/higress --tail=100
kubectl -n mind-base port-forward svc/higress 18080:8080 &
# 用 AI_GATEWAY__API_KEY 调一个已配置路由（或从 app-ts 发起聊天/向量化）
kubectl -n mind-base logs deploy/app-ts --tail=100 | grep -i -E "AI_GATEWAY|gateway|model|error" || true
```

期望：Higress Ready；控制台可配置；app-ts/app-cloud AI 调用成功；无 401/404/模型缺失。

## 5. 配置、升级、备份与排障

- **关键红线**：路由模型名必须原样透传；`text-embedding-v4`/1024 维等模型/维度不得在网关侧改写，否则需全量重建 pgvector 向量表；供应商 key 只在控制台（`/data`），不进 `.env`/镜像/日志。
- **持久化/备份**：`higress-data` PVC 保存控制台配置；备份/迁移该 PVC 或导出控制台配置；单副本 Recreate 升级会短暂中断 AI 调用。
- **升级**：固定 all-in-one 镜像 digest；`kubectl apply -k`；升级后重新验证路由/Provider/consumer 与 AI 调用；需要回滚时改回旧 digest 并等待 Recreate。
- **AI 调用失败**：先看 `kubectl -n mind-base logs deploy/higress` 与 app-ts/app-cloud 日志；常见为未配置 Provider/路由、`AI_GATEWAY__API_KEY` 与 consumer 不一致、`AI_GATEWAY__BASE_URL` 指向 `http://higress:8080/v1` 但集群内 Higress 未部署、外部网关不可达、模型名/维度不匹配。
- **安全**：Higress 仅 ClusterIP；控制台 8001 用 port-forward 访问，不要暴露公网；生产可加 BasicAuth/网络策略；上游 external gateway 的 TLS 由集群网络/CA 决定。
- **外部网关部署**：不启用本清单；在 `mindbase-env` 设置 `AI_GATEWAY__BASE_URL=<外部网关>/v1`（app-ts/app-cloud 均读取）或改 `mindbase-defaults`，重启两者；确保集群可解析/出网、消费者 key 一致、模型路由一致；外部网关不依赖 `higress-data`。
- **Higress 与 OpenResty/APISIX**：Higress 只承载 AI 出网；业务 API 仍走 OpenResty→APISIX；两者互不替代。
