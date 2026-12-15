# Derived APISIX image for MindBase — standalone yaml mode (no etcd, no Admin API).
#
# The only addition over the stock upstream image is entrypoint.sh: it renders the
# declarative runtime config (conf/apisix.yaml) from apisix.yaml.template + env
# and then hands over to the stock /docker-entrypoint.sh, which starts OpenResty.
# No custom Go binary / sync agent anymore: APISIX polls conf/apisix.yaml itself.
ARG APISIX_IMAGE=apache/apisix:3.20.0-debian

FROM ${APISIX_IMAGE}
USER root
COPY entrypoint.sh /usr/local/bin/mindbase-apisix-entrypoint.sh
# The entrypoint writes the rendered apisix.yaml into conf/, so the apisix user
# must own that directory.
RUN chmod 0755 /usr/local/bin/mindbase-apisix-entrypoint.sh \
    && chown -R apisix:apisix /usr/local/apisix/conf
USER apisix
ENTRYPOINT ["/usr/local/bin/mindbase-apisix-entrypoint.sh"]
CMD ["docker-start"]
