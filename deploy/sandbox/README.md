# deploy/sandbox — hardened Python runtime + package layer

> 部署文档包入口：[docs/deploy/README.md](../../docs/deploy/README.md) · 沙箱运行时包说明：[docs/deploy/packages.md](../../docs/deploy/packages.md) · 生产部署：[docs/deploy/standard.md](../../docs/deploy/standard.md)。

运行镜像与构建脚本（控制层与依赖治理实现见 `app-go/app-sandbox/`）。
用户沙箱**禁止运行期安装依赖**：镜像没有 pip/ensurepip，包层只由管理员在管理台一键构建并被
只读挂载。构建包层用 stock `python:3.12`（含 pip），因此运行镜像与构建镜像必须分开。
镜像内置 **numpy / pandas / matplotlib** 基线（构建期安装，运行期不可装），常用 2D 绘图/数据分析开箱可用；
更多依赖走管理员包层。

## 组成

| 文件 | 说明 |
|---|---|
| `python-hardened.Dockerfile` | `FROM python:3.12`：删除 pip/setuptools/wheel 与 ensurepip 内置 wheels；`/usr/local/bin/pip`、`pip3` 换成 shim（把 argv 追加到 `/workspace/.sandbox/blocked-install.log` 后 exit 1）；site-packages 置只读（best effort）；移除 curl/wget；保留 bash/tar/coreutils/du/find |
| `build.sh` | 构建 + 冒烟验证（`python -m pip` 不可用、`pip install` 被拒并写日志、shim 日志内容正确） |

镜像 tag 默认 `mindbase-sandbox-python:3.12-hardened`，与 `compose/apps.yml` 的
`SANDBOX__RUNTIME__IMAGE` 默认值一致。

## 构建

```bash
./deploy/sandbox/build.sh                     # 默认 tag
./deploy/sandbox/build.sh my-registry/sandbox-python:3.12-hardened
```

脚本只构建 + 冒烟，不会重启任何服务。**不要在已有租约运行时重建同名镜像**（运行中的 sandbox
容器不会自动切换镜像；新 lease 才会使用新镜像）。

冒烟内容（可用 `docker run` 手工复现）：

```bash
# 1) 安装器已不在
docker run --rm mindbase-sandbox-python:3.12-hardened sh -lc 'python3 -m pip --version; echo exit=$?'
# -> exit=1（No module named pip）

# 2) pip shim 拒绝安装并写日志（/workspace 需要一个可写挂载）
docker run --rm --tmpfs /workspace:rw,mode=1777 mindbase-sandbox-python:3.12-hardened sh -lc \
  'pip install requests; echo exit=$?; cat /workspace/.sandbox/blocked-install.log'
# -> exit=1 + "runtime installs disabled: ..." + "pip install requests"
```

## 与 compose / 运行时的接线

app-sandbox 的镜像、包层与 pip guard 默认值写在 `app-go/app-sandbox/default.yaml`（不再由 compose 注入这些非密钥环境变量）：

| 配置项（`default.yaml`） | 默认 | 说明 |
|---|---|---|
| `runtime.image` | `mindbase-sandbox-python:3.12-hardened` | 用户沙箱镜像（临时覆盖：`SANDBOX__RUNTIME__IMAGE`） |
| `packages.enabled` | `true` | 包层总开关；`false` = 不挂载包层、resolve/install 返回 503 |
| `packages.layerVolume` | `sandbox-packages` | 共享包层卷名（Docker named volume / K8s PVC） |
| `packages.builderImage` | `python:3.12` | 构建沙箱镜像（**必须含 pip**，不能是 hardened 镜像） |
| `packages.pipIndexUrl` | `https://mirrors.aliyun.com/pypi/simple` | 构建沙箱的 pip `--index-url` |
| `pipGuard.enabled` | `true` | 安装尝试/导入缺失埋点 |
| `pipGuard.blockPackageIndexEgress` | `true` | 用户沙箱 egress 追加 deny：`pypi.org` / `files.pythonhosted.org` / `registry.npmjs.org`（构建沙箱不受限） |

需要临时覆盖时用 compose override / 环境变量（对应 `SANDBOX__...` 名）。

包层卷由 OpenSandbox 在首次 install 时通过 `createIfNotExists` 创建；用户沙箱以
`subPath=v-<buildId>` **只读**挂载到 `/opt/sandbox-packages` 并注入
`PYTHONPATH=/opt/sandbox-packages`。因此：

- **更换包层不需要重建运行镜像**：管理员安装成功后新 lease 立即挂到新 subPath（包层身份参与
  lease `specHash`，旧 lease 不会被复用成新层）；
- **升级运行镜像**（例如此次新增 shim/去 pip）必须重建该镜像并释放旧 lease；
- K8s 形态需要 **RWX PVC**（ReadWriteMany）承载包层，目前 Docker 命名卷是主支持路径。

## 首次部署顺序

1. `./deploy/sandbox/build.sh`（本地构建 hardened 镜像，不要 restart 正在运行的服务）；
2. `docker compose up -d app-sandbox opensandbox-server`（或按需重启 app-sandbox，使其读取新镜像名 env）；
3. 管理台「沙箱 → 依赖管理」解析 → 安装，首次安装会创建 `sandbox-packages` 卷与 `v-<buildId>` 目录；
4. 新 lease 生效；旧 lease 保持原挂载直到 TTL 回收（管理台可手动释放租约）。

## 回滚与清理

- 回滚：管理台对任一 `status=published && kind=install` 的历史任务点「回滚」，只切换
  active 层（新 lease 生效），不会删除旧 subPath 数据；
- 失败安装：任务失败后 app-sandbox 用短生命周期 helper sandbox 尽力清理 `v-<jobId>` 目录；
- 卷本身不随容器删除，完全由安装/回滚写入，不会自动清扫；需要整卷回收时停机后手动删除
  `sandbox-packages` 卷并重新安装。
