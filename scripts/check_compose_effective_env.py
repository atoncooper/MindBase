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
    if app_pay_internal and shared_key and app_pay_internal != shared_key:
        errors.append("app-pay PAY_INTERNAL_KEY does not match APISIX_CONSUMER_KEY (empty value did not fall back)")
    if app_pay_internal and apisix_internal and app_pay_internal != apisix_internal:
        errors.append("APISIX and app-pay disagree on PAY_INTERNAL_KEY (X-Internal-Key would 401)")

    app_ts_mcp_key = need("app-ts", "CONTENT_MCP__API_KEY")
    mcp_service_key = need("app-content-mcp", "CONTENTMCP__SERVER__SERVICE_API_KEY")
    need("app-content-mcp", "CONTENTMCP__UPSTREAM__API_KEY")
    need("app-user", "APPAUTH__INTERNAL__API_KEY")
    if app_ts_mcp_key and mcp_service_key and app_ts_mcp_key != mcp_service_key:
        errors.append("app-ts CONTENT_MCP__API_KEY != app-content-mcp SERVICE_API_KEY")

    admin_verify = text_env(services.get("app-admin-api") or {}, "APPADMIN__MCP__VERIFY_KEY")
    mcp_verify = text_env(services.get("app-content-mcp") or {}, "CONTENTMCP__KEYSERVICE__API_KEY")
    if bool(admin_verify.strip()) != bool(mcp_verify.strip()):
        errors.append("APPADMIN__MCP__VERIFY_KEY / CONTENTMCP__KEYSERVICE__API_KEY must both be set or both empty")
    if admin_verify.strip() and admin_verify != mcp_verify:
        errors.append("app-admin and app-content-mcp disagree on MCP_KEY_VERIFY_KEY")

    admin_issue = text_env(services.get("app-admin-api") or {}, "APPADMIN__MCP__ISSUE_KEY")
    if admin_issue.strip() and admin_verify.strip() and admin_issue == admin_verify:
        errors.append("APPADMIN__MCP__ISSUE_KEY must differ from APPADMIN__MCP__VERIFY_KEY")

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

    # OAuth resource-server secret must be independent from existing shared secrets.
    if app_user_oauth_secret.strip():
        other_secrets = {
            "APISIX_CONSUMER_KEY": text_env(services.get("app-pay") or {}, "APISIX_CONSUMER_KEY"),
            "APISIX_MCP_KEY": text_env(services.get("app-content-mcp") or {}, "CONTENTMCP__UPSTREAM__API_KEY"),
            "APISIX_SANDBOX_KEY": text_env(services.get("app-ts") or {}, "SANDBOX__API_KEY"),
            "CONTENT_MCP_SERVICE_KEY": text_env(services.get("app-content-mcp") or {}, "CONTENTMCP__SERVER__SERVICE_API_KEY"),
            "MCP_KEY_VERIFY_KEY": admin_verify,
            "MCP_KEY_ISSUE_KEY": admin_issue,
            "PAY_OPS_KEY": text_env(services.get("app-admin-api") or {}, "APPADMIN__PAY__OPS__KEY"),
        }
        for name, value in other_secrets.items():
            if value.strip() and app_user_oauth_secret == value:
                errors.append(f"MCP_OAUTH_RESOURCE_SERVER_SECRET must differ from {name}")

    if errors:
        return fail(errors)
    print("[compose-env] OK: critical fallback keys are materialized and consistent")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
