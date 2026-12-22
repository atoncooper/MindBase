#!/usr/bin/env python3
"""Check that db/system.sql stays column-compatible with the services' runtime DDL.

Why this exists
---------------
db/system.sql is only executed by MySQL's docker-entrypoint-initdb.d hook on a
*fresh* data volume. Every Go service also ships its own
CREATE TABLE IF NOT EXISTS statements, which are the runtime schema authority
(they run on every boot, and CREATE TABLE IF NOT EXISTS is a no-op for an
already initialized database). Because of that split, a column added only to a
service's DDL is invisible to a fresh install, and a column added only to
db/system.sql is invisible to an existing install.

This script parses both sides and fails when db/system.sql is missing columns
that the runtime DDL declares for a shared (bootstrap-managed) table. It also
fails when a runtime DDL table is neither present in db/system.sql nor
explicitly allow-listed as service-owned, so a new table cannot silently
bypass the classification.

Rules
-----
* shared table  = a runtime DDL table that is not in SERVICE_OWNED_TABLES.
                  It must exist in db/system.sql and every runtime column must
                  appear there. Columns that only exist in db/system.sql are
                  reported as INFO (legacy columns are not deleted here).
* service-owned = a table only one service creates at boot (admin_*, per-service
                  settings, ...). It does not need to be in db/system.sql
                  because that service bootstraps it on startup.
* exit code     = 0 clean, 1 drift/classification problems, 2 parse/IO error.

Pure standard library, cross-platform (Windows/Linux/macOS), no network access.
"""

from __future__ import annotations

import os
import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
SYSTEM_SQL = ROOT / "db" / "system.sql"
APP_GO = ROOT / "app-go"

# Tables that are created and owned by exactly one service at boot. They are
# deliberately NOT part of db/system.sql (the service creates them), so drift
# checking is not applicable. Keep this list explicit: a new runtime table that
# is not listed here and not in db/system.sql fails the check on purpose.
SERVICE_OWNED_TABLES = {
    # app-admin (console accounts / audit)
    "admin_audit",
    "admin_invite",
    "admin_session",
    "admin_user",
    # app-admin (MCP API keys; owned by the admin console, digest-only storage)
    "mcp_api_keys",
    # app-content (board metadata; note/quiz tables are in db/system.sql)
    "board",
    "quiz_questions",
    # app-cloud (beyond the bootstrap tables cloud_files/cloud_folders/
    # workspaces/workspace_bindings which ARE in db/system.sql)
    "cloud_quota",
    "cloud_refs",
    "cloud_shares",
    "cloud_vector_tasks",
    "cloud_ai_cleanup",
    "cloud_derived_usage",
    "cloud_meta",
    # app-user auth (MCP OAuth authorization server, created by auth.Migrate)
    "oauth_clients",
    "oauth_codes",
    "oauth_tokens",
    # app-user settings domain
    "coding_plan_defaults",
    "coding_plans",
    "user_mcp_oauth",
    "user_mcp_oauth_states",
    "user_mcp_servers",
    "user_preferences",
}

# Tables deleted together with the Bilibili domain (2026-12-05).
# They must never reappear on either side: the drop migration
# (db/migrations/20261205_drop_bilibili.sql) owns their removal from existing
# databases and new deployments no longer create them.
DROPPED_BILIBILI_TABLES = {
    "collection",
    "favorite_folders",
    "video",
    "video_versions",
    "arc_meta",
    "async_tasks",
    "task_quiz_task",
    "task_quiz_answer",
    "task_quiz_notification",
    "quiz_task",
    "quiz_task_answer",
}

# SQL keywords that start a constraint/index clause, never a column definition.
_NON_COLUMN_PREFIXES = {
    "index",
    "key",
    "unique",
    "constraint",
    "primary",
    "foreign",
    "check",
    "fulltext",
    "spatial",
}

# Optional identifier quoting: double quote or backtick (written as \x60 so the
# regex stays readable in environments that mangle literal backticks).
_CREATE_RE = re.compile(
    r"(?is)\bcreate\s+table\s+(?:if\s+not\s+exists\s+)?[\x60\"]?([A-Za-z0-9_]+)[\x60\"]?\s*\("
)
_FIRST_WORD_RE = re.compile(r"^[\x60\"]?([A-Za-z0-9_]+)[\x60\"]?")


class ParseError(RuntimeError):
    pass


def _configure_stdout() -> None:
    """Keep output readable on Windows consoles with a legacy code page."""
    try:
        sys.stdout.reconfigure(encoding="utf-8", errors="replace")  # type: ignore[attr-defined]
    except Exception:
        pass


def strip_sql_comments(text: str) -> str:
    """Remove -- line comments and /* */ block comments outside SQL strings."""
    out: list[str] = []
    i, n = 0, len(text)
    quote: str | None = None
    while i < n:
        ch = text[i]
        if quote is not None:
            out.append(ch)
            if ch == "\\" and quote in ("'", '"'):
                if i + 1 < n:
                    out.append(text[i + 1])
                    i += 2
                    continue
            elif ch == quote:
                if i + 1 < n and text[i + 1] == quote:  # doubled quote
                    out.append(text[i + 1])
                    i += 2
                    continue
                quote = None
            i += 1
            continue
        if ch in ("'", '"'):
            quote = ch
            out.append(ch)
            i += 1
            continue
        if ch == "-" and i + 1 < n and text[i + 1] == "-":
            j = text.find("\n", i + 2)
            i = n if j < 0 else j  # keep the newline for the next iteration
            continue
        if ch == "/" and i + 1 < n and text[i + 1] == "*":
            j = text.find("*/", i + 2)
            i = n if j < 0 else j + 2
            continue
        out.append(ch)
        i += 1
    return "".join(out)


def read_balanced(text: str, open_idx: int) -> tuple[str, int]:
    """Return the parenthesized body starting at text[open_idx] == '('."""
    depth, i = 0, open_idx
    quote: str | None = None
    while i < len(text):
        ch = text[i]
        if quote is not None:
            if ch == "\\" and quote in ("'", '"'):
                i += 2
                continue
            if ch == quote:
                if i + 1 < len(text) and text[i + 1] == quote:
                    i += 2
                    continue
                quote = None
            i += 1
            continue
        if ch in ("'", '"'):
            quote = ch
            i += 1
            continue
        if ch == "(":
            depth += 1
        elif ch == ")":
            depth -= 1
            if depth == 0:
                return text[open_idx + 1 : i], i + 1
        i += 1
    raise ParseError("unbalanced parentheses while reading a CREATE TABLE body")


def split_top_level(body: str) -> list[str]:
    parts: list[str] = []
    depth, i = 0, 0
    quote: str | None = None
    start = 0
    while i < len(body):
        ch = body[i]
        if quote is not None:
            if ch == "\\" and quote in ("'", '"'):
                i += 2
                continue
            if ch == quote:
                if i + 1 < len(body) and body[i + 1] == quote:
                    i += 2
                    continue
                quote = None
            i += 1
            continue
        if ch in ("'", '"'):
            quote = ch
        elif ch == "(":
            depth += 1
        elif ch == ")":
            depth -= 1
        elif ch == "," and depth == 0:
            parts.append(body[start:i])
            start = i + 1
        i += 1
    tail = body[start:]
    if tail.strip():
        parts.append(tail)
    return parts


def extract_columns(body: str) -> list[str]:
    columns: list[str] = []
    for segment in split_top_level(body):
        segment = segment.strip()
        if not segment:
            continue
        match = _FIRST_WORD_RE.match(segment)
        if not match:
            continue
        word = match.group(1).lower()
        if word in _NON_COLUMN_PREFIXES:
            continue
        columns.append(word)
    return columns


def parse_create_tables(text: str) -> dict[str, list[str]]:
    """Parse all CREATE TABLE statements from SQL text.

    Comments are stripped only inside the extracted table body: the runtime DDL
    lives in Go source, where a global strip would misread glob patterns such as
    "/api/pay/**" (the "/*" prefix) as a block-comment opener.
    """
    tables: dict[str, list[str]] = {}
    for match in _CREATE_RE.finditer(text):
        name = match.group(1).lower()
        open_idx = match.end() - 1
        body, _ = read_balanced(text, open_idx)
        body = strip_sql_comments(body)
        merged = tables.setdefault(name, [])
        for column in extract_columns(body):
            if column not in merged:
                merged.append(column)
    return tables


def parse_system_sql() -> dict[str, list[str]]:
    if not SYSTEM_SQL.is_file():
        raise ParseError("missing file: db/system.sql")
    text = strip_sql_comments(SYSTEM_SQL.read_text(encoding="utf-8", errors="replace"))
    return parse_create_tables(text)


def iter_runtime_ddl_files() -> list[Path]:
    """Every non-test .go file under app-go/**/internal/ (the boot DDL lives there)."""
    files: list[Path] = []
    for path in sorted(APP_GO.rglob("*.go")):
        if path.name.endswith("_test.go"):
            continue
        parts = {part.lower() for part in path.parts}
        if "tests" in parts or "internal" not in parts:
            continue
        files.append(path)
    return files


def parse_runtime_ddl() -> tuple[dict[str, list[str]], dict[str, set[str]]]:
    """Return {table: [columns]} plus {table: {relative source files}}."""
    tables: dict[str, list[str]] = {}
    sources: dict[str, set[str]] = {}
    for path in iter_runtime_ddl_files():
        text = path.read_text(encoding="utf-8", errors="replace")
        rel = path.relative_to(ROOT).as_posix()
        parsed = parse_create_tables(text)
        for name, columns in parsed.items():
            merged = tables.setdefault(name, [])
            for column in columns:
                if column not in merged:
                    merged.append(column)
            sources.setdefault(name, set()).add(rel)
    return tables, sources


def main() -> int:
    _configure_stdout()

    try:
        system_tables = parse_system_sql()
        runtime_tables, runtime_sources = parse_runtime_ddl()
    except (ParseError, OSError) as exc:
        print(f"ERROR: cannot parse schema sources: {exc}")
        return 2

    errors: list[str] = []
    warnings: list[str] = []

    # Guard against re-introducing the deleted Bilibili domain tables.
    for table in sorted(DROPPED_BILIBILI_TABLES & set(system_tables)):
        errors.append(
            "db/system.sql still creates '" + table + "', which was dropped with the "
            "Bilibili domain (see db/migrations/20261205_drop_bilibili.sql)"
        )
    for table in sorted(DROPPED_BILIBILI_TABLES & set(runtime_tables)):
        errors.append(
            "runtime DDL re-creates '" + table + "', which was dropped with the "
            "Bilibili domain (source: " + ", ".join(sorted(runtime_sources.get(table, set()))) + ")"
        )

    shared_tables = sorted(set(runtime_tables) - SERVICE_OWNED_TABLES)
    ignored_owned = sorted(set(runtime_tables) & SERVICE_OWNED_TABLES)

    drift_rows: list[tuple[str, list[str], str]] = []
    identical = 0

    for table in shared_tables:
        runtime_columns = runtime_tables[table]
        sources = ", ".join(sorted(runtime_sources.get(table, set())))
        if table not in system_tables:
            errors.append(
                "shared runtime table '" + table + "' is missing from db/system.sql "
                "(created by " + sources + "); add it to db/system.sql or classify it "
                "in SERVICE_OWNED_TABLES"
            )
            continue
        system_columns = set(system_tables[table])
        missing = [c for c in runtime_columns if c not in system_columns]
        if missing:
            drift_rows.append((table, missing, sources))
            errors.append(
                "db/system.sql: table '" + table + "' is missing column(s): "
                + ", ".join(missing) + " (runtime DDL: " + sources + ")"
            )
        else:
            identical += 1
        system_only = sorted(system_columns - set(runtime_columns))
        if system_only:
            warnings.append(
                "db/system.sql only (not in runtime DDL, kept for legacy DBs) "
                + table + ": " + ", ".join(system_only)
            )

    # Tables that only db/system.sql knows about are legacy/unused in the Go
    # stack but must not be dropped silently (existing DBs still have them).
    legacy_only = sorted(set(system_tables) - set(runtime_tables))
    if legacy_only:
        warnings.append(
            "db/system.sql tables with no runtime DDL (legacy, not checked): "
            + ", ".join(legacy_only)
        )

    total_shared_columns = sum(len(runtime_tables[t]) for t in shared_tables if t in system_tables)

    print("=== db/system.sql vs runtime CREATE TABLE DDL ===")
    print(f"db/system.sql tables : {len(system_tables)}")
    print(f"runtime DDL tables   : {len(runtime_tables)}")
    print(f"shared tables checked: {len(shared_tables)} ({total_shared_columns} runtime columns)")
    print(f"service-owned skipped: {len(ignored_owned)} ({', '.join(ignored_owned) if ignored_owned else '-'})")
    print()

    if drift_rows:
        print("--- DRIFT (db/system.sql must add these columns) ---")
        for table, missing, sources in drift_rows:
            print(f"  [{table}] missing: {', '.join(missing)}")
            print(f"      runtime source : {sources}")
            print("      system.sql fix : add the column(s) to the CREATE TABLE block")
        print()

    if warnings:
        print("--- INFO (not failures) ---")
        for warning in warnings:
            print(f"  {warning}")
        print()

    if errors:
        for error in errors:
            print(f"ERROR: {error}")
            if os.environ.get("GITHUB_ACTIONS") == "true":
                escaped = error.replace("%", "%25").replace("\r", "").replace("\n", "%0A")
                print(f"::error title=Schema drift::{escaped}")
        print()
        print(f"RESULT: FAIL - {len(errors)} problem(s), {len(drift_rows)} drifted table(s)")
        return 1

    print(f"RESULT: OK - {identical} shared table(s) column-compatible with db/system.sql")
    return 0


if __name__ == "__main__":
    sys.exit(main())
