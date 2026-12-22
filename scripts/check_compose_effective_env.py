#!/usr/bin/env python3
"""Assert critical fallback values in the effective Compose configuration.

Some services document "empty env falls back to the shared key", but passing an
explicit empty variable still overrides Spring/Go defaults differently: Spring
treats an env var set to "" as present, so an empty PAY_INTERNAL_KEY made
app-pay refuse to start (and Coding Plan / membership lookups return 503).

Usage:
    docker compose config --format json | python3 scripts/check_compose_effective_env.py
"""
from __future__ import annotations

import json
import sys


def fail(errors: list[str]) -> int:
    for err in errors:
        print(f"[compose-env] FAIL: {err}", file=sys.stderr)
    return 1


def text_env(svc: dict, key: str) -> str:
    env = svc.get("environment") or {}
    value = env.get(key, "")
    return "" if value is None else str(value)


def main() -> int:
    try:
        data = json.load(sys.stdin)
    except Exception as exc:  # noqa: BLE001 - CLI check must report parse errors clearly
        print(f"[compose-env] FAIL: cannot parse compose JSON: {exc}", file=sys.stderr)
        return 1
    services = data.get("services") or {}
    errors: list[str] = []

    # Default profile must include the gateways and office renderer. Accept
    # either Compose limit syntax (sandbox services use deploy.resources).
    for name in ("higress", "higress-tls", "gotenberg"):
        if name not in services:
            errors.append(f"default stack is missing {name}")
    for name, service in services.items():
        limits = service.get("deploy", {}).get("resources", {}).get("limits", {})
        if not (service.get("mem_limit") or limits.get("memory")):
            errors.append(f"{name} has no memory limit")

    def need(service: str, key: str) -> str:
        svc = services.get(service)
        if not isinstance(svc, dict):
            errors.append(f"missing service {service!r}")
            return ""
        value = text_env(svc, key)
        if not value.strip():
            errors.append(f"{service}.environment.{key} is empty in the effective compose config")
        return value

    app_pay_internal = need("app-pay", "PAY_INTERNAL_KEY")
    apisix_internal = need("apisix", "PAY_INTERNAL_KEY")
    shared_key = need("app-pay", "APISIX_CONSUMER_KEY")
    # Only fixtures with PAY_INTERNAL_KEY unset must use the shared fallback.
    # Real deployments may set a dedicated value on both sides.
    if "--expect-pay-fallback" in sys.argv and app_pay_internal and shared_key and app_pay_internal != shared_key:
        errors.append("app-pay PAY_INTERNAL_KEY does not match APISIX_CONSUMER_KEY (empty value did not fall back)")
    if app_pay_internal and apisix_internal and app_pay_internal != apisix_internal:
        errors.append("APISIX and app-pay disagree on PAY_INTERNAL_KEY (X-Internal-Key would 401)")

    app_ts_mcp_key = need("app-ts", "CONTENT_MCP__API_KEY")
    mcp_service_key = text_env(services.get("app-content-mcp") or {}, "CONTENTMCP__SERVER__SERVICE_API_KEY")
    upstream_key = need("app-content-mcp", "CONTENTMCP__UPSTREAM__API_KEY")
    need("app-user", "APPAUTH__INTERNAL__API_KEY")
    if mcp_service_key.startswith("mcm_"):
        errors.append("dynamic keys belong in CONTENT_MCP_APP_TS_KEY, never CONTENT_MCP_SERVICE_KEY")
    if mcp_service_key and mcp_service_key in (shared_key, upstream_key):
        errors.append("CONTENT_MCP_SERVICE_KEY must be independent of APISIX credentials")
    dynamic_service = app_ts_mcp_key.startswith("mcm_")
    if not dynamic_service and app_ts_mcp_key != mcp_service_key:
        errors.append("app-ts needs a dynamic service key or the matching legacy service key")

    admin_verify = text_env(services.get("app-admin-api") or {}, "APPADMIN__MCP__VERIFY_KEY")
    mcp_verify = text_env(services.get("app-content-mcp") or {}, "CONTENTMCP__KEYSERVICE__API_KEY")
    if bool(admin_verify.strip()) != bool(mcp_verify.strip()):
        errors.append("APPADMIN__MCP__VERIFY_KEY / CONTENTMCP__KEYSERVICE__API_KEY must both be set or both empty")
    if admin_verify.strip() and admin_verify != mcp_verify:
        errors.append("app-admin and app-content-mcp disagree on MCP_KEY_VERIFY_KEY")

    admin_issue = text_env(services.get("app-admin-api") or {}, "APPADMIN__MCP__ISSUE_KEY")
    if admin_issue.strip() and admin_verify.strip() and admin_issue == admin_verify:
        errors.append("APPADMIN__MCP__ISSUE_KEY must differ from APPADMIN__MCP__VERIFY_KEY")

    # 个人 MCP API Key 自助管理凭据：app-user（settings 代理）与 app-admin
    # （/internal/mcp-keys/user/:uid/*）必须一致；两侧同时为空 = 功能禁用（503），
    # admin API Key / OAuth 不受影响。
    app_user_manage_key = text_env(services.get("app-user") or {}, "APPSETTINGS__USER_MCP_KEYS__ADMIN_KEY")
    admin_manage_key = text_env(services.get("app-admin-api") or {}, "APPADMIN__MCP__USER_MANAGE_KEY")
    if (dynamic_service or app_user_manage_key.strip()) and not admin_verify.strip():
        errors.append("dynamic MCP service and personal keys require MCP_KEY_VERIFY_KEY")
    if bool(app_user_manage_key.strip()) != bool(admin_manage_key.strip()):
        errors.append(
            "app-user APPSETTINGS__USER_MCP_KEYS__ADMIN_KEY / app-admin-api "
            "APPADMIN__MCP__USER_MANAGE_KEY must both be set or both empty"
        )
    elif app_user_manage_key.strip() and app_user_manage_key.strip() != admin_manage_key.strip():
        errors.append("app-user and app-admin-api disagree on MCP_KEY_USER_MANAGE_KEY")

    # MCP OAuth 2.1 resource-server introspection client secret: app-user (AS) and
    # app-content-mcp (RS) must agree; empty on both sides disables OAuth cleanly.
    app_user_oauth_secret = text_env(services.get("app-user") or {}, "APPAUTH__MCP_OAUTH__RESOURCE_SERVER_CLIENT_SECRET")
    content_mcp_oauth_secret = text_env(services.get("app-content-mcp") or {}, "CONTENTMCP__OAUTH__CLIENT_SECRET")
    if bool(app_user_oauth_secret.strip()) != bool(content_mcp_oauth_secret.strip()):
        errors.append(
            "app-user APPAUTH__MCP_OAUTH__RESOURCE_SERVER_CLIENT_SECRET / app-content-mcp "
            "CONTENTMCP__OAUTH__CLIENT_SECRET must both be set or both empty"
        )
    elif app_user_oauth_secret.strip() and app_user_oauth_secret != content_mcp_oauth_secret:
        errors.append("app-user and app-content-mcp disagree on MCP_OAUTH_RESOURCE_SERVER_SECRET")

    # Public MCP OAuth origin/resource must agree between the AS (app-user) and RS
    # (app-content-mcp) or discovery/audience validation will fail at runtime.
    admin_oauth_issuer = text_env(services.get("app-user") or {}, "APPAUTH__MCP_OAUTH__ISSUER")
    rs_oauth_issuer = text_env(services.get("app-content-mcp") or {}, "CONTENTMCP__OAUTH__ISSUER")
    if admin_oauth_issuer.strip() and rs_oauth_issuer.strip() and admin_oauth_issuer != rs_oauth_issuer:
        errors.append("app-user APPAUTH__MCP_OAUTH__ISSUER != app-content-mcp CONTENTMCP__OAUTH__ISSUER")
    admin_oauth_resource = text_env(services.get("app-user") or {}, "APPAUTH__MCP_OAUTH__RESOURCE")
    rs_oauth_resource = text_env(services.get("app-content-mcp") or {}, "CONTENTMCP__OAUTH__RESOURCE_URL")
    if admin_oauth_resource.strip() and rs_oauth_resource.strip() and admin_oauth_resource != rs_oauth_resource:
        errors.append("app-user APPAUTH__MCP_OAUTH__RESOURCE != app-content-mcp CONTENTMCP__OAUTH__RESOURCE_URL")

    # Existing shared/internal secrets that new M2M credentials must never reuse.
    existing_secrets = {
        "CONTENT_MCP_APP_TS_KEY": app_ts_mcp_key,
        "APISIX_CONSUMER_KEY": text_env(services.get("app-pay") or {}, "APISIX_CONSUMER_KEY"),
        "APISIX_MCP_KEY": text_env(services.get("app-content-mcp") or {}, "CONTENTMCP__UPSTREAM__API_KEY"),
        "APISIX_SANDBOX_KEY": text_env(services.get("app-ts") or {}, "SANDBOX__API_KEY"),
        "CONTENT_MCP_SERVICE_KEY": text_env(services.get("app-content-mcp") or {}, "CONTENTMCP__SERVER__SERVICE_API_KEY"),
        "MCP_KEY_VERIFY_KEY": admin_verify,
        "MCP_KEY_ISSUE_KEY": admin_issue,
        "PAY_OPS_KEY": text_env(services.get("app-admin-api") or {}, "APPADMIN__PAY__OPS__KEY"),
        "PAY_INTERNAL_KEY": text_env(services.get("app-pay") or {}, "PAY_INTERNAL_KEY"),
        "PAY_READONLY_KEY": text_env(services.get("apisix") or {}, "PAY_READONLY_KEY"),
    }

    # OAuth resource-server secret must be independent from existing shared secrets.
    if app_user_oauth_secret.strip():
        for name, value in existing_secrets.items():
            if value.strip() and app_user_oauth_secret == value:
                errors.append(f"MCP_OAUTH_RESOURCE_SERVER_SECRET must differ from {name}")

    # 个人 MCP Key 管理凭据必须独立于全部既有 secret（含 OAuth 内省客户端 secret 与 PAY_*）。
    if app_user_manage_key.strip():
        compare_secrets = dict(existing_secrets)
        if app_user_oauth_secret.strip():
            compare_secrets["MCP_OAUTH_RESOURCE_SERVER_SECRET"] = app_user_oauth_secret
        for name, value in compare_secrets.items():
            if value.strip() and app_user_manage_key == value:
                errors.append(f"MCP_KEY_USER_MANAGE_KEY must differ from {name}")

    if errors:
        return fail(errors)
    print("[compose-env] OK: critical fallback keys are materialized and consistent")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
