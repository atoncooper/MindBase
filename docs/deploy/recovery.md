# 单机备份与恢复演练

[生产部署](standard.md) · [功能验收](verification.md) · [Kubernetes 运维](../kubernetes/04-operations.md)

本流程适用于使用仓库默认命名卷、允许维护窗口的单机 Compose 实例。以停写后的一整组冷备份作为恢复点。下方 SQL 导出用于单库检查，无法单独恢复文件、笔记正文或加密凭据。

## 1. 记录恢复点

在发布主机执行以下只读命令，记录项目名、提交、镜像 ID、卷名和挂载位置。使用镜像包交付时记录包版本及校验值。另行保存覆盖文件、启用的 profiles 和可重新加载的镜像。

```bash
git rev-parse HEAD
docker compose --profile "*" images
docker compose --profile "*" ps -a
docker compose --profile "*" config --volumes
docker compose --profile "*" ps -aq | while read -r id; do
  docker inspect --format '{{.Name}} {{range .Mounts}}{{.Name}} {{.Source}} -> {{.Destination}} {{end}}' "$id"
done
```

为备份分配独立编号，记录 UTC 时间、最近一篇测试笔记、一个测试文件及其校验值。停止新请求，等上传、向量化、支付处理和沙箱任务结束。安排维护窗口时计入数据复制和验证时间。

## 2. 可选的逻辑导出

在服务仍运行、写入已暂停时执行。下例在用户主目录下新建私有目录，请确保空间充足。若命令失败，保留错误信息，标记本次导出无效。

```bash
(
  set -eu
  umask 077
  dest="$HOME/mindbase-$(date -u +%Y%m%dT%H%M%SZ)"
  mkdir "$dest"
  docker compose exec -T mysql sh -c 'MYSQL_PWD="$MYSQL_ROOT_PASSWORD" exec mysqldump -uroot --single-transaction --routines --triggers mind_base' > "$dest/mind_base.sql"
  docker compose exec -T app-pay-mysql sh -c 'MYSQL_PWD="$MYSQL_ROOT_PASSWORD" exec mysqldump -uroot --single-transaction app_pay' > "$dest/app_pay.sql"
  docker compose exec -T postgres pg_dump -U mindbase -d mind_base_ts -Fc > "$dest/mind_base_ts.dump"
  cd "$dest"
  test -s mind_base.sql && test -s app_pay.sql && test -s mind_base_ts.dump || exit 1
  sha256sum mind_base.sql app_pay.sql mind_base_ts.dump > SHA256SUMS
  printf '导出目录 %s\n' "$dest"
)
```

将导出文件移入受控的加密备份存储。校验和只能检测文件变化，还需要完成恢复演练。

## 3. 制作完整冷备份

确认已进入维护窗口，执行 `docker compose --profile "*" stop`，再用 `docker compose --profile "*" ps -a` 确认没有运行中的写入进程。使用宿主机或存储平台的快照工具备份以下内容，保留文件属主、权限和目录结构。卷的实际名称通常带项目名前缀，以第 1 步输出为准。

| 对象 | 恢复用途 |
| --- | --- |
| `mysql_data`、`app_pay_mysql_data` | 账号、业务元数据、订单和会员状态 |
| `mongo_data`、`minio_data` | 正文、修订和文件对象。只恢复元数据可能导致列表可见而内容打不开 |
| `postgres_data`、`redis_data` | 向量索引和 Redis 持久化状态，恢复时核对未完成任务 |
| `.env`、`secrets/`、`app-pay/certs/` | 数据库连接、加密主密钥、证书和信任库 |
| `data/higress/`、部署配置、镜像包 | 模型路由、消费者和原版本运行环境 |
| 其他业务卷和审计日志卷 | 按实际挂载清单和留存要求纳入备份 |

记录每个快照的编号并异地加密保存。确认快照完成后，按原有范围启动主栈和已启用的可选服务。避免使用 `full` 恢复生产实例。

## 4. 在隔离主机恢复

1. 准备与原版本兼容的 Docker 主机，隔离生产数据库、对象存储、邮件、支付渠道和外部回调。保持公网入口关闭。使用相同项目名、数据库镜像版本和应用镜像。
2. 恢复配置、证书和原主密钥。核对所有连接地址指向演练环境。执行 `docker compose config -q`，再执行 `docker compose create --no-build` 创建容器和空卷。此时不要启动数据库或运行初始化脚本。
3. 按第 1 步核对目标卷，使用备份平台将同一恢复点的快照还原到对应空卷。若目标卷已有数据，停止操作并重新确认主机与项目。使用冷备卷恢复时无需叠加 SQL 导入。
4. 运行 `docker compose up -d --no-build`，按原范围恢复网关等可选服务。观察 `docker compose ps -a`，如出现重新初始化数据库、认证失败或缺表，先检查卷名、版本和凭据。
5. 按[验收表](verification.md)验证登录、笔记和文件读取。对照第 1 步的样本和文件校验值，核对订单与会员记录。仅在模型网关已隔离且允许测试时验证检索问答。

记录实际恢复用时、恢复点距故障时间的间隔和未通过项。任何关键数据缺失时保持隔离，保留原实例和备份，排查后重新演练。
