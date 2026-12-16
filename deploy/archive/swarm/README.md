# deploy/swarm — 历史存档、不再维护

本目录是早期 `docker stack deploy` 单文件栈（`docker-stack.yml`）。**已归档，请勿使用。**

归档原因：

- 入口 config 仍引用仓库根 `nginx/nginx.conf` / `nginx/locations.conf`，该目录已删除（现入口为 `openresty/`）；
- 入口镜像为 stock `nginx:alpine`，无法加载现行配置中的 `lua_shared_dict`、`access_by_lua_file`、`more_set_headers`（OpenResty / headers-more 指令），容器无法启动；
- Swarm 模式的 configs/volume 语义与当前发布流程（根 compose 模块化 + K8s kustomize）长期分叉，无法保证与主线一致。

现行部署：单机用仓库根 `docker-compose.yml`（见 [docs/deploy/standard.md](../../../docs/deploy/standard.md)），集群用 [deploy/k8s](../../k8s/README.md)。

`docker-stack.yml` 仅保留为历史参考（git 历史完整可查），不再接收修改。
