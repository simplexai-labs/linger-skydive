#!/usr/bin/env bash
# Local development launcher. --build-only never starts the server or the mic.
set -euo pipefail
cd "$(dirname "$0")/.."
pnpm build
swift build --package-path native/macos --product OpenSkydiveOverlay
bin_dir="$(swift build --package-path native/macos --show-bin-path)"
app="$PWD/native/macos/.build/OpenSkydiveOverlay.app"
bash scripts/package-overlay.sh "$bin_dir" "$app"
if [[ "${1:-}" == "--build-only" ]]; then
  printf 'Packaged %s\n' "$app"
  exit 0
fi

umask 077
session_dir="$(mktemp -d /tmp/skydive-live.XXXXXXXX)"
socket="$session_dir/control.sock"
token="$(openssl rand -hex 32)"
SKYDIVE_LOCAL_LIVE=1 SKYDIVE_TOKEN="$token" node packages/cli/bin/open-skydive.mjs serve \
  --provider openai-compatible --mode drive --vision --socket "$socket" \
  --model "${SKYDIVE_MODEL:-qwen4-35b-a3b}" \
  --base-url "${SKYDIVE_BASE_URL:-http://127.0.0.1:18100/v1}" &
host_pid=$!
stop_voice_host() {
  kill -TERM "$host_pid" 2>/dev/null || true
  wait "$host_pid" || true
  rmdir "$session_dir" 2>/dev/null || true
}
trap stop_voice_host EXIT
for ((attempt = 0; attempt < 100; attempt++)); do
  [[ -S "$socket" ]] && break
  kill -0 "$host_pid" 2>/dev/null || exit 1
  sleep 0.1
done
[[ -S "$socket" ]] || { echo "Control server did not start" >&2; exit 1; }
SKYDIVE_CONTROL_SOCKET="$socket" SKYDIVE_CONTROL_TOKEN_FD=3 \
  "$app/Contents/MacOS/OpenSkydiveOverlay" 3<<<"$token"
