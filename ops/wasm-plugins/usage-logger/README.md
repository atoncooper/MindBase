# usage-logger — Higress Wasm 插件（网关侧用量上报）

> 请求头阶段上报请求；响应结束后，如果非流式 JSON 或 SSE 中含完整 usage，
> 同一请求 ID 更新网关账本的 Token 数据。供应商未返回 usage、连接中断、
> 超过解析缓冲限制或异步上报失败时，数据仍标记为缺失。
> 插件不持久化提示词或响应正文，须确认插件已部署且上报接口可达。
> 若 app-ts 配置了 `quota.gatewayUsageToken`，插件配置中的 `usageToken` 必须匹配；该值属于密钥，须通过部署环境的秘密管理配置。

## 构建（产物不入库）

Higress Wasm 插件用 TinyGo 编译（产物 `*.wasm` 已 gitignore，不提交二进制）：

```bash
tinygo build -o usage-logger.wasm -scheduler=none -target=wasi .
```

## 加载

- Higress 控制台（http://127.0.0.1:18081）→ 插件 → 自定义插件上传 wasm，
  或 WasmPlugin CRD 挂载；配置项见 main.go 头部 `配置` 注释。
- 源码改动后必须重新编译并重新上传；仓库内不保存任何 .wasm 构建产物。
