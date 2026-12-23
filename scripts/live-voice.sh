#!/usr/bin/env bash
# Local development launcher. --build-only never starts the server or the mic.
set -euo pipefail
cd "$(dirname "$0")/.."
pnpm build
out="$PWD/native/macos/.build/live-voice"
bash scripts/package-macos-app.sh --profile standalone --out "$out" --verify
app="$out/OpenSkydiveOverlay.app"
if [[ "${1:-}" == "--build-only" ]]; then
  printf 'Packaged %s\n' "$app"
  exit 0
fi

export SKYDIVE_LOCAL_LIVE=1
exec node packages/cli/bin/open-skydive.mjs serve \
  --provider openai-compatible --mode drive --vision --launch "$app" \
  --model "${SKYDIVE_MODEL:-qwen4-35b-a3b}" \
  --base-url "${SKYDIVE_BASE_URL:-http://127.0.0.1:18100/v1}"
