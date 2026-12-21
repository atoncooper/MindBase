# tiers/

会员档位介绍 Markdown（FREE.md / VIP.md / SVIP.md / PROMAX.md）。

- 由 app-pay 启动时从 classpath 加载（TierCatalogService），经 `GET /pay/tiers` 下发。
- 修改文案后需重新构建 app-pay 镜像并重启生效。
- 权益口径与各消费方保持一致；AI Credits 数字来自 `pay_ai_quota_plan`（管理台可编辑），markdown 用 `{{quota}}` 等占位符在请求期渲染。
