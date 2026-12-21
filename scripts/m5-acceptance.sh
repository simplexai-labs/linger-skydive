#!/usr/bin/env bash

# Foreground acceptance for the signed, isolated M5 lab. Never replace or
# terminate a pre-existing desktop client, change its settings, or re-sign here.
set -euo pipefail
umask 077

export SKYDIVE_LAB="${SKYDIVE_LAB:-$HOME/codex-whi-1806/lab}"
node_bin="${SKYDIVE_NODE:-$SKYDIVE_LAB/Linger Codex.app/Contents/Resources/runtime/bin/node}"
runner="$(cd "$(dirname "$0")" && pwd -P)/preview/practice-runner.mjs"
if [[ ! -x "$node_bin" || ! -f "$runner" ]]; then
  echo "缺少隔离验收环境或运行脚本" >&2
  exit 2
fi
exec "$node_bin" "$runner" "$@"
