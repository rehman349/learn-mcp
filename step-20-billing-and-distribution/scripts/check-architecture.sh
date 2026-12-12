#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
SRC_DIR="$ROOT_DIR/src"
WIDGETS_DIR="$ROOT_DIR/widgets"

if [[ ! -d "$SRC_DIR" ]]; then
  echo "FAIL [missing-dir]: Required directory not found: $SRC_DIR" >&2
  exit 1
fi

if [[ ! -d "$WIDGETS_DIR" ]]; then
  echo "FAIL [missing-dir]: Required directory not found: $WIDGETS_DIR" >&2
  exit 1
fi

FAILURES=0

check_pattern() {
  local rule="$1"
  local pattern="$2"
  local search_dir="$3"
  local allowed_regex="$4"
  local matches=""
  local rc=0

  matches="$(grep -rnE --include='*.ts' --include='*.tsx' "$pattern" "$search_dir")" || rc=$?
  if [[ "$rc" -gt 1 ]]; then
    echo "FAIL [$rule]: grep failed with exit code $rc in $search_dir" >&2
    exit 1
  fi

  if [[ -z "$matches" ]]; then
    return 0
  fi

  while IFS= read -r hit; do
    local rel="${hit#"$ROOT_DIR"/}"
    local file="${rel%%:*}"
    if [[ -n "$allowed_regex" && "$file" =~ $allowed_regex ]]; then
      continue
    fi
    echo "FAIL [$rule]: $rel" >&2
    FAILURES=$((FAILURES + 1))
  done <<< "$matches"
}

check_pattern \
  "db-driver-boundary" \
  'from[[:space:]]+["'"'"'](pg|@neondatabase/serverless|postgres)["'"'"']' \
  "$SRC_DIR" \
  '^src/(db|billing)\.ts$'

check_pattern \
  "db-driver-boundary" \
  'from[[:space:]]+["'"'"'](pg|@neondatabase/serverless|postgres)["'"'"']' \
  "$WIDGETS_DIR" \
  ""

check_pattern \
  "tenant-set-config-boundary" \
  'set_config[[:space:]]*\(' \
  "$SRC_DIR" \
  '^src/db\.ts$'

check_pattern \
  "tenant-set-config-boundary" \
  'set_config[[:space:]]*\(' \
  "$WIDGETS_DIR" \
  ""

check_pattern \
  "do-id-boundary" \
  '\.idFromName[[:space:]]*\(' \
  "$SRC_DIR" \
  '^src/(user-state|org-usage)\.ts$'

check_pattern \
  "do-id-boundary" \
  '\.idFromName[[:space:]]*\(' \
  "$WIDGETS_DIR" \
  ""

check_pattern \
  "secrets-env-boundary" \
  '\.(BETTER_AUTH_SECRET|CONFIRMATION_HMAC_SECRET|EMBED_ADMIN_TOKEN|DATABASE_SHARED_URL|DATABASE_ENTERPRISE_URL|STRIPE_SECRET_KEY|STRIPE_WEBHOOK_SECRET)\b' \
  "$SRC_DIR" \
  '^src/(auth|db|billing|index|security|env\.d)\.ts$'

check_pattern \
  "secrets-env-boundary" \
  '\.(BETTER_AUTH_SECRET|CONFIRMATION_HMAC_SECRET|EMBED_ADMIN_TOKEN|DATABASE_SHARED_URL|DATABASE_ENTERPRISE_URL|STRIPE_SECRET_KEY|STRIPE_WEBHOOK_SECRET)\b' \
  "$WIDGETS_DIR" \
  ""

check_pattern \
  "widget-isolation-boundary" \
  '(dangerouslySetInnerHTML|\.innerHTML\b|window\.openai|cloudflare:workers|js\.stripe\.com|from[[:space:]]+["'"'"'](\.\./){2,}src/)' \
  "$WIDGETS_DIR" \
  ""

if [[ "$FAILURES" -gt 0 ]]; then
  echo "Architecture check failed with $FAILURES violation(s)." >&2
  exit 1
fi

echo "PASS: All Step 20 architecture boundary checks passed."
