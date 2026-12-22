#!/usr/bin/env bash
# scripts/init-env.sh — 首次部署时生成 .env（随机密钥/DSN）与主密钥文件。
#
# 用法（仓库根任一路径均可）：
#   bash scripts/init-env.sh            # 已有 .env 时拒绝覆盖
#   bash scripts/init-env.sh --force    # 重新生成 .env（不会覆盖已有主密钥）
#
# 生成后仍需手工补充：EMAIL__API_KEY（或 GOOGLE__CLIENT_ID/SECRET）、ALIPAY_*、LANGSMITH_API_KEY 等第三方密钥。
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
FORCE=0
for arg in "$@"; do
  case "$arg" in
    --force|-f) FORCE=1 ;;
    --help|-h) sed -n '2,8p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "未知参数：$arg（可用 --force 或 --help）" >&2; exit 2 ;;
  esac
done

if [ ! -f "$ROOT/.env.example" ]; then
  echo "未找到 $ROOT/.env.example；请在仓库根目录执行" >&2; exit 1
fi
if [ -e "$ROOT/.env" ] && [ "$FORCE" -ne 1 ]; then
  echo ".env 已存在；为避免覆盖密钥，已中止。如需重建，请添加 --force；已有主密钥将保留。" >&2; exit 1
fi

PYBIN=""
for c in python3 python; do
  if command -v "$c" >/dev/null 2>&1; then PYBIN="$c"; break; fi
done
if [ -z "$PYBIN" ]; then
  echo "需要 Python 3（用于生成 .env）；也可按 docs/deploy/quick-start.md §2 手工填写。" >&2; exit 1
fi

"$PYBIN" - "$ROOT" "$FORCE" <<'PY'
import base64, os, re, secrets, sys
from pathlib import Path

root = Path(sys.argv[1]); force = sys.argv[2] == '1'
example = (root / '.env.example').read_text(encoding='utf-8')
target = root / '.env'
if target.exists() and not force:
    raise SystemExit('.env 已存在；为避免覆盖密钥，已中止（添加 --force 可重建）')

def tok(n=24): return secrets.token_hex(n)
mysql_pw, mongo_pw, redis_pw, pg_pw, pay_pw = tok(24), tok(24), tok(24), tok(24), tok(24)
admin_pw = 'Aa1!' + secrets.token_urlsafe(12)
shared_key = tok(32)
mcp_key = tok(32)
while mcp_key == shared_key:
    mcp_key = tok(32)
sandbox_key = tok(32)
while sandbox_key in (shared_key, mcp_key):
    sandbox_key = tok(32)
content_mcp_service_key = tok(32)
while content_mcp_service_key in (shared_key, mcp_key, sandbox_key):
    content_mcp_service_key = tok(32)
mcp_key_verify_key = tok(32)
while mcp_key_verify_key in (shared_key, mcp_key, sandbox_key, content_mcp_service_key):
    mcp_key_verify_key = tok(32)
mcp_key_issue_key = tok(32)
while mcp_key_issue_key in (shared_key, mcp_key, sandbox_key, content_mcp_service_key, mcp_key_verify_key):
    mcp_key_issue_key = tok(32)
mcp_oauth_resource_server_secret = tok(32)
while mcp_oauth_resource_server_secret in (shared_key, mcp_key, sandbox_key, content_mcp_service_key, mcp_key_verify_key, mcp_key_issue_key):
    mcp_oauth_resource_server_secret = tok(32)
mcp_key_user_manage_key = tok(32)
while mcp_key_user_manage_key in (shared_key, mcp_key, sandbox_key, content_mcp_service_key, mcp_key_verify_key, mcp_key_issue_key, mcp_oauth_resource_server_secret):
    mcp_key_user_manage_key = tok(32)
values = {
    'APISIX_CONSUMER_KEY': shared_key,
    'APISIX_MCP_KEY': mcp_key,
    'APISIX_SANDBOX_KEY': sandbox_key,
    'CONTENT_MCP_SERVICE_KEY': content_mcp_service_key,
    'MCP_KEY_VERIFY_KEY': mcp_key_verify_key,
    'MCP_KEY_ISSUE_KEY': mcp_key_issue_key,
    'MCP_OAUTH_RESOURCE_SERVER_SECRET': mcp_oauth_resource_server_secret,
    'MCP_KEY_USER_MANAGE_KEY': mcp_key_user_manage_key,
    'AI_GATEWAY__API_KEY': tok(32),
    'PAY_READONLY_KEY': tok(24),
    'PAY_OPS_KEY': tok(24),
    'PAY_INTERNAL_KEY': tok(24),
    'PURGE_TOKEN': tok(24),
    'MYSQL_PASSWORD': mysql_pw,
    'MYSQL_ROOT_PASSWORD': tok(24),
    'RDBMS__URL': f'mysql+aiomysql://mind_base:{mysql_pw}@mysql:3306/mind_base',
    'REDIS_PASSWORD': redis_pw,
    'REDIS__URL': f'rediss://:{redis_pw}@redis:6379/0',
    'POSTGRES__PASSWORD': pg_pw,
    'PAY_MYSQL_PASSWORD': pay_pw,
    'PAY_MYSQL_ROOT_PASSWORD': tok(24),
    'MONGO_PASSWORD': mongo_pw,
    'MONGO__URI': f'mongodb://admin:{mongo_pw}@mongo:27017/?authSource=admin&tls=true',
    'MINIO_ACCESS_KEY': 'mindbase',
    'MINIO_SECRET_KEY': tok(24),
    'SANDBOX_ADMIN_TOKEN': tok(24),
    'OPENSANDBOX_API_KEY': tok(32),
    'APP_CLOUD_ADMIN_REVIEW_TOKEN': tok(24),
    'APP_CLOUD_ATTEST_SECRET': tok(32),
    'MINIO_EVENT_TOKEN': tok(24),
    'CONTENT_MCP_AUTH_TOKEN': tok(24),
    'APPADMIN__SEED__PASSWORD': admin_pw,
}

missing = [k for k in values if not re.search(rf'^{re.escape(k)}=', example, re.M)]
if missing:
    raise SystemExit('.env.example 缺少以下键，已中止：' + ', '.join(missing))

text = example
for k, v in values.items():
    text, n = re.subn(rf'^{re.escape(k)}=.*$', f'{k}={v}', text, flags=re.M)
    if n != 1:
        raise SystemExit(f'.env.example 中 {k} 出现 {n} 次，已中止')
target.write_text(text, encoding='utf-8')
try:
    target.chmod(0o600)
except OSError:
    pass

# 主密钥文件：app-user/app-cloud 通过 /run/secrets/api_key_encryption_key 读取。
key_dir = root / 'secrets'
key_dir.mkdir(exist_ok=True)
try:
    key_dir.chmod(0o700)
except OSError:
    pass
key_file = key_dir / 'api_key_encryption_key'
if key_file.exists():
    key_note = '已存在，保留原值（更换后已加密数据将无法恢复）'
else:
    key_file.write_text(base64.b64encode(os.urandom(32)).decode() + '\n', encoding='ascii')
    try:
        key_file.chmod(0o600)
    except OSError:
        pass
    key_note = '已生成（请离线备份，不得提交）'

print('已生成 .env；主密钥文件 secrets/api_key_encryption_key：' + key_note)
print('管理台初始账号：admin / ' + admin_pw + '（首次登录强制改密）')
print('AI 网关消费者 key（在 Higress 中创建 mindbase-backend 时填写相同值）：' + values['AI_GATEWAY__API_KEY'])
print('下一步：补充 EMAIL__API_KEY（Google 登录还需在 app-go/app-user/default.yaml 启用并填写 GOOGLE__CLIENT_ID/GOOGLE__CLIENT_SECRET），随后执行 docker compose up -d && docker compose --profile ai up -d')
PY
