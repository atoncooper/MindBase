# infra — 连接层（唯一允许建立外部连接的地方）

本目录集中管理**数据库与第三方组件的连接建立、连接配置读取与生命周期**。组合根
`bootstrap/container.ts` 在启动时创建一次，通过构造函数注入给 repositories / services /
clients；它们不再自己 `new` 客户端、不再读 `config.mongo|redis|postgres|minio|aiGateway|...`。

## 模块

| 模块 | 职责 | 注入对象 |
|---|---|---|
| mongo.ts | MongoClient 连接 + ping + close | `MongoConnection`（db 由适配器使用） |
| mikro-orm.ts | MikroORM init / ping / ensureIndexes / close | `MikroORM` |
| redis.ts | ioredis 单连/双连（命令+阻塞读）、ping、close | `RedisConnection` / `RedisConnectionPair` |
| postgres.ts | PostgreSQL(pgvector) Pool + TLS/SNI 配置（`postgresSslConfig`）+ connect/close | `PostgresConnection` |
| minio.ts | MinIO Client + bucket/publicEndpoint/secure | `MinioConnection` |
| http.ts | 内部服务 M2M HTTP 传输（apikey/X-Uid/timeout/{detail}） | `InternalServiceClient` |
| service-clients.ts | 从 config 生成各内部服务客户端 options / 实例工厂 | `App*Client` |
| literature.ts | Crossref/OpenAlex/arXiv/PubMed/Europe PMC/Semantic Scholar 端点与客户端 factory | `LiteratureClient` |
| ai-gateway.ts | Higress AI 网关配置、chatModel factory、Embeddings 实现 | 供 `llm/*` 兼容 re-export；config.aiGateway 只在这里读取 |

## 生命周期

```ts
// bootstrap/container.ts
const mongo = await connectMongo();
const orm = mongo && config.mongo.orm === "mikro" ? await connectMikroOrm() : null;
const postgres = connectPostgres();
const minio = connectMinio();
const redis = await connectRedis(config.redis.url);
const redisPair = await connectRedisPair(config.redis.url);

const chatStore = mongo ? await MongoChatStore.connect(mongo) : null; // 适配器只拿句柄
const quota = redis ? new RedisQuotaCounter(redis.client) : null;
const bus = redisPair ? new TurnEventBus(redisPair) : null;
// shutdown: await mongo?.close(); await orm?.close(true); await redis?.close(); ...
```

连接失败返回 `null`，由 container 决定 memory 降级；适配器不负责连接/重试/关闭。
Redis/限流等失败语义（fail-open / 降级）仍在业务适配器内，不吞连接错误。

## 约束

- ❌ infra 之外不得 `new MongoClient` / `new Redis` / `new Minio.Client` / `new Pool`，
  不得读 `config.mongo|redis|postgres|minio|aiGateway|appAuth|appCloud|appQuiz|appUserSettings|appPay`
  的**连接**字段（业务开关/策略字段可以留在对应域）。
- ✅ 一个进程一组连接；container 统一 close；禁止适配器 close 共享连接。
- ✅ 新增外部组件时先加 infra 模块 + 单测，再在 container 注入；`npm run typecheck` 必须过。
- 说明：工具层策略（web fetcher 的大小/SSRF/礼貌）、MCP 协议客户端、office 渲染进程不属于
  持久连接，仍留在各自域。
