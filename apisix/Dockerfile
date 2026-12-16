# MindBase 定制 APISIX 镜像 — standalone yaml 模式（无 etcd、无 Admin API）。
#
# 相比上游镜像的唯一改动为 entrypoint.sh：由 apisix.yaml.template 与环境变量渲染声明式
# 运行时配置（conf/apisix.yaml），随后转交 stock /docker-entrypoint.sh 启动 OpenResty。
# 不再包含自定义 Go 二进制或同步代理：APISIX 自身轮询 conf/apisix.yaml。
ARG APISIX_IMAGE=apache/apisix:3.20.0-debian

FROM ${APISIX_IMAGE}
USER root
COPY entrypoint.sh /usr/local/bin/mindbase-apisix-entrypoint.sh
# entrypoint 会将渲染后的 apisix.yaml 写入 conf/，因此该目录须由 apisix 用户拥有。
RUN chmod 0755 /usr/local/bin/mindbase-apisix-entrypoint.sh \
    && chown -R apisix:apisix /usr/local/apisix/conf
USER apisix
ENTRYPOINT ["/usr/local/bin/mindbase-apisix-entrypoint.sh"]
CMD ["docker-start"]
