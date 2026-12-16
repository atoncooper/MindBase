# 在单机上部署 MindBase

[部署选型](README.md) · [生产部署](standard.md) · [Kubernetes](../kubernetes/README.md)

本教程适用于在可信主机上从源码首次安装。完成后，你可以登录用户端、保存笔记、上传文档并验证带来源的回答。已有实例请转到[升级与回滚](standard.md)，保留原有凭据。

## 1. 准备环境

准备 Git、Bash、Python 3、curl、Docker 和支持 `include` 的 Compose 插件。Windows 可使用启用了 Docker 集成的 WSL2。试用建议从 8 核、16 GB 内存和 100 GB 可用磁盘开始，实际需求取决于构建缓存、文件规模和并发量。

默认入口会绑定宿主机 80、443，沙箱运行时会挂载 Docker socket。首次试用请限制外部访问。提前准备 Resend 或 Google OAuth 凭据。要验证 AI 功能，还需要能调用对话和向量模型的网关。

```bash
docker version
docker compose version
python3 --version
git clone https://github.com/atoncooper/MindBase.git
cd MindBase
```

已有源码可跳过克隆。确认 `docker version` 能显示服务端信息，再继续。

## 2. 生成凭据并配置登录

在私人终端执行以下命令。[初始化脚本](../../scripts/init-env.sh)会显示管理台初始密码和 AI 网关消费者密钥，请勿将输出贴到工单或构建日志。

```bash
umask 077
bash scripts/init-env.sh
test -s .env && test -f secrets/api_key_encryption_key && test -s secrets/api_key_encryption_key
```

脚本生成数据库口令、连接串、服务密钥和加密主密钥。已有 `.env` 时脚本会退出。请核实文件来源，切勿通过 `--force` 修复已有实例。将 `.env` 和 `secrets/api_key_encryption_key` 加密备份，主密钥丢失会使已加密的用户凭据无法解密。

用户端没有预置账号。编辑根目录 `.env`，至少完成以下一种配置。

| 方式 | 要填写的值 | 检查方法 |
| --- | --- | --- |
| 邮箱注册 | `EMAIL__API_KEY`、已验证的 `EMAIL__FROM_EMAIL`、`EMAIL__FRONTEND_URL=https://localhost` | 使用可接收验证码的邮箱注册，核对重置链接域名 |
| Google 登录 | `GOOGLE__ENABLED=true`、`GOOGLE__CLIENT_ID`、`GOOGLE__CLIENT_SECRET`、`GOOGLE__REDIRECT_URI` | 将回调设为站点地址加 `/oauth/google/callback`，与[OAuth 配置](../architecture/auth-google-oauth.md)完全一致 |

远程部署请将 `https://localhost` 换为实际访问地址。支付渠道凭据只在接入对应渠道时配置，见[支付服务](../../app-pay/README.md)。

## 3. 启动主栈

```bash
docker compose config -q
docker compose config --services
```

第一条命令应成功退出，第二条应列出 `openresty`、`app-user`、`app-ts` 等业务服务。如果提示缺少变量，对照[环境模板](../../.env.example)补齐后再试。避免打印包含凭据的完整渲染结果。

```bash
docker compose up -d --build
docker compose ps -a
```

首次构建需要拉取镜像和依赖。`cert-gen` 和 `cert-truststore` 是一次性任务，成功后退出码为 0。若有服务反复重启，先按[健康检查](verification.md)定位原因。

## 4. 登录并保存第一篇笔记

打开 [用户端](https://localhost)，使用上一步配置的方式登录。初始证书由本地开发 CA 签发，证书信任与正式域名配置见 [TLS 指南](../architecture/tls.md)。创建笔记、输入一行文字，刷新后确认内容仍在。

打开 [管理台](http://127.0.0.1:3001)，用 `admin` 和初始化时的 `APPADMIN__SEED__PASSWORD` 登录，按提示修改密码。该账号只用于管理台。修改邮件或 OAuth 环境变量后，执行 `docker compose up -d app-user` 让容器读取新值。

## 5. 启用文档问答

先启动主栈，再执行以下命令。只需验证账号和笔记时可跳过此节。

```bash
docker compose --profile ai up -d
docker compose --profile ai ps -a
```

1. 在部署主机打开 [Higress 控制台](http://127.0.0.1:18081)，初始化控制台管理员。远程访问可在本地运行 `ssh -N -L 18081:127.0.0.1:18081 -L 3001:127.0.0.1:3001 user@host`，将 `user@host` 换为实际 SSH 账号和主机。
2. 在控制台配置供应商和模型路由。按 [app-ts 默认配置](../../app-ts/config/default.yaml)核对对话 `z-ai/glm-5.3-flash`、向量 `text-embedding-v4` 和重排 `gte-rerank-v2`。将对话与向量请求路由到 `/v1`，按供应商要求配置 `/api/v1` 原生重排请求。
3. 创建 Key-Auth 消费者 `mindbase-backend`，使用 `.env` 中的 `AI_GATEWAY__API_KEY`，授权访问所需路由。供应商密钥保存在网关内。备份网关目录 `data/higress/`。
4. 按[功能验收](verification.md)上传测试文档，核对答案和引用。已有向量数据时，更换向量模型前需规划重新索引。

若使用外部网关，可跳过本机 Higress。通过 Compose 覆盖文件向 `app-ts`、`app-cloud` 显式注入 `AI_GATEWAY__BASE_URL`，使用容器可达的地址并重建相应容器。根 `.env` 中新增变量不会自动传入所有服务。

## 6. 暂停与恢复

仅使用上述默认主栈和本机 AI 网关时，可按以下顺序暂停服务，保留容器和数据卷。

```bash
docker compose --profile ai stop higress-tls higress
docker compose stop
```

恢复时先运行 `docker compose up -d`，再运行 `docker compose --profile ai up -d`。需要 Office 渲染或代码执行时，见[可选能力](README.md)。
