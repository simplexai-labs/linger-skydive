#!/usr/bin/env bash

# One-command M5 acceptance for the isolated Skydive preview.
# Run this on the M5 from ~/codex-whi-1806/lab, or pass SKYDIVE_LAB.

set -uo pipefail

LAB="${SKYDIVE_LAB:-$HOME/codex-whi-1806/lab}"
APP="$LAB/Linger Codex.app"
APP_EXE="$APP/Contents/MacOS/Linger"
FIXTURE="$LAB/staged/FixtureApp.app/Contents/MacOS/FixtureApp"
PAIR="$LAB/pair-lab"
VERIFY="$HOME/Library/Application Support/Linger Skydive Codex/lab/verification.jsonl"
ROOT_EVIDENCE="$HOME/codex-whi-1806/evidence"
WAIT_SECONDS="${SKYDIVE_WAIT_SECONDS:-25}"
RUN_POINTER=1
RUN_TIMED=1

if [[ "${1:-}" == "--text-only" ]]; then
  RUN_POINTER=0
fi
if [[ "${1:-}" == "--no-timed" ]]; then
  RUN_TIMED=0
fi

STAMP="$(date +%Y%m%d-%H%M%S)"
SUMMARY="$ROOT_EVIDENCE/m5-acceptance-summary-$STAMP.txt"
mkdir -p "$ROOT_EVIDENCE" "$LAB/evidence"

PASS_COUNT=0
WARN_COUNT=0
FAIL_COUNT=0
BOARD_PID=""
BOARD_LOG=""
BACKEND="${SKYDIVE_BACKEND:-codex}"

say() {
  printf '%s\n' "$*"
}

fail() {
  say "错误  $*"
  exit 2
}

record() {
  local name="$1" status="$2" detail="${3:-}"
  printf '%-12s %-5s %s\n' "$name" "$status" "$detail" | tee -a "$SUMMARY"
  case "$status" in
    PASS) PASS_COUNT=$((PASS_COUNT + 1)) ;;
    WARN) WARN_COUNT=$((WARN_COUNT + 1)) ;;
    *) FAIL_COUNT=$((FAIL_COUNT + 1)) ;;
  esac
}

require_files() {
  [[ -d "$APP" ]] || fail "找不到应用 $APP"
  [[ -x "$FIXTURE" ]] || fail "找不到练习页面 $FIXTURE"
  [[ -f "$LAB/scripts/preview/paired-ui.swift" ]] || fail "找不到探针源码"
  if ! swiftc -parse-as-library -j 1 -O \
      "$LAB/scripts/preview/paired-ui.swift" -o "$PAIR" >/tmp/skydive-m5-pair-build.log 2>&1; then
    say "探针编译失败。日志 /tmp/skydive-m5-pair-build.log"
    exit 2
  fi
}

stop_lab_app() {
  local pid command
  while read -r pid command; do
    if [[ "$command" == "$APP_EXE" || "$command" == "$APP_EXE "* ]]; then
      kill "$pid" 2>/dev/null || true
    fi
  done < <(ps -axo pid=,command=)
  sleep 1
}

stop_lab_fixtures() {
  local pid command
  while read -r pid command; do
    if [[ "$command" == "$FIXTURE" || "$command" == "$FIXTURE "* ]]; then
      kill "$pid" 2>/dev/null || true
    fi
  done < <(ps -axo pid=,command=)
  sleep 1
}

configure_backend() {
  local config="$HOME/Library/Application Support/Linger Skydive Codex/lab/config.json"
  [[ -f "$config" ]] || return 0
  if [[ "$BACKEND" == "codex" ]]; then
    /usr/bin/python3 - "$config" <<'PY'
import json, pathlib, sys
path = pathlib.Path(sys.argv[1])
data = json.loads(path.read_text())
sky = data.setdefault("skydive", {})
sky.update({"provider": "codex-cli", "modelName": "gpt-6.3-astra", "baseUrl": "", "supportsVision": True})
path.write_text(json.dumps(data, ensure_ascii=False, separators=(",", ":")) + "\n")
PY
    say "模型后端  Codex CLI · gpt-6.3-astra"
  elif [[ "$BACKEND" == "qwen4" ]]; then
    /usr/bin/python3 - "$config" <<'PY'
import json, pathlib, sys
path = pathlib.Path(sys.argv[1])
data = json.loads(path.read_text())
sky = data.setdefault("skydive", {})
sky.update({"provider": "openai-compatible", "modelName": "gpu3-qwen4/qwen4-35b-a3b-ud-q4_k_xl", "baseUrl": "http://192.168.10.118:3425/v1", "supportsVision": True})
path.write_text(json.dumps(data, ensure_ascii=False, separators=(",", ":")) + "\n")
PY
    say "模型后端  Qwen4 BYOK · gpu3-qwen4/qwen4-35b-a3b-ud-q4_k_xl"
    say "密钥来源  使用验收副本已保存的 BYOK，不写入脚本。"
  else
    fail "SKYDIVE_BACKEND 只能是 codex 或 qwen4"
  fi
}

stop_owned_fixture() {
  if [[ -n "$BOARD_PID" ]] && kill -0 "$BOARD_PID" 2>/dev/null; then
    kill "$BOARD_PID" 2>/dev/null || true
    wait "$BOARD_PID" 2>/dev/null || true
  fi
  BOARD_PID=""
}

wait_for_practice() {
  local i
  for i in $(seq 1 20); do
    if "$PAIR" controls practice >/dev/null 2>&1; then
      return 0
    fi
    sleep 1
  done
  return 1
}

start_board() {
  local mode="$1" name="$2"
  stop_owned_fixture
  BOARD_LOG="$ROOT_EVIDENCE/m5-board-$name-$STAMP.jsonl"
  local stderr_log="$LAB/evidence/m5-board-$name-$STAMP.stderr.log"
  if [[ "$mode" == "pointer" ]]; then
    nohup "$FIXTURE" --pointer-practice --log "$BOARD_LOG" \
      --auto-close-seconds 3600 >"$stderr_log" 2>&1 &
  else
    nohup "$FIXTURE" --practice --log "$BOARD_LOG" \
      --auto-close-seconds 3600 >"$stderr_log" 2>&1 &
  fi
  BOARD_PID=$!
  if ! wait_for_practice; then
    record "$name" FAIL "练习页面没有出现，日志 $stderr_log"
    return 1
  fi
  return 0
}

check_permissions() {
  local status ready
  status="$($PAIR status 2>&1 || true)"
  say "探针状态  $status"
  if [[ "$status" != *'"unlocked":true'* || "$status" != *'"accessibility":true'* || "$status" != *'"screen":true'* ]]; then
    say "请在系统设置中给 Linger Codex.app 开启辅助功能和屏幕录制。"
    say "应用路径  $APP"
    return 1
  fi

  for _ in $(seq 1 30); do
    if [[ -f "$VERIFY" ]]; then
      ready="$(grep '"event":"ready"' "$VERIFY" | tail -1 || true)"
      if [[ -n "$ready" ]]; then
        say "客户端状态  $ready"
        if [[ "$ready" == *'"accessibility":"denied"'* || "$ready" == *'"screen_recording":"denied"'* ]]; then
          say "客户端已启动，但系统权限仍未生效。授权后重启 Linger Codex.app。"
          return 1
        fi
        return 0
      fi
    fi
    sleep 1
  done
  say "没有等到客户端 ready 事件。"
  return 1
}

launch_app() {
  say "打开独立客户端  $APP"
  open -n "$APP" --args --practice-timing >/tmp/skydive-m5-acceptance-app.log 2>&1 || {
    say "无法打开独立客户端。日志 /tmp/skydive-m5-acceptance-app.log"
    return 1
  }
  sleep 3
  return 0
}

run_case() {
  local name="$1" mode="${2:-text}" before after new_lines finished detail
  start_board "$mode" "$name" || return 1
  before=0
  if [[ -f "$VERIFY" ]]; then
    before=$(wc -l < "$VERIFY" | tr -d ' ')
  fi

  if ! "$PAIR" enter preview "$name" >/dev/null 2>&1; then
    record "$name" FAIL "无法填入请求"
    return 1
  fi
  if ! "$PAIR" tap-editor preview "$name" >/dev/null 2>&1; then
    record "$name" FAIL "无法取得编辑器焦点"
    return 1
  fi
  if ! "$PAIR" submit preview "$name" >/dev/null 2>&1; then
    record "$name" FAIL "无法提交请求"
    return 1
  fi

  sleep "$WAIT_SECONDS"
  after=0
  if [[ -f "$VERIFY" ]]; then
    after=$(wc -l < "$VERIFY" | tr -d ' ')
  fi
  if (( after > before )); then
    new_lines=$(tail -n +$((before + 1)) "$VERIFY")
  else
    new_lines=""
  fi
  finished=$(printf '%s\n' "$new_lines" | grep '"event":"practice.finished"' | tail -1 || true)

  if [[ "$finished" == *'"ok":true'* ]]; then
    detail="完成"
    if [[ "$name" == "timed" && "$new_lines" != *'timed_release'* ]]; then
      record "$name" WARN "模型完成了请求，但没有观察到 timed_release"
    else
      record "$name" PASS "$detail"
    fi
  elif [[ -n "$finished" ]]; then
    record "$name" FAIL "$finished"
  else
    record "$name" FAIL "没有收到 practice.finished，检查 $VERIFY"
  fi

  "$PAIR" snapshot preview "$name-$STAMP" >/dev/null 2>&1 || true
  return 0
}

main() {
  : > "$SUMMARY"
  say "M5 Skydive 验收开始"
  say "应用  $APP"
  say "结果  $SUMMARY"
  require_files
  stop_lab_app
  stop_lab_fixtures
  configure_backend
  launch_app || fail "应用启动失败"
  start_board text preflight || fail "练习页面启动失败"
  check_permissions || fail "系统权限未满足"

  run_case read
  run_case mark
  run_case claim
  run_case move
  run_case fill
  if (( RUN_TIMED )); then
    run_case timed
  fi

  if (( RUN_POINTER )); then
    run_case drag pointer
    run_case scroll pointer
    run_case hold pointer
  fi

  say ""
  say "验收汇总"
  say "通过  $PASS_COUNT"
  say "警告  $WARN_COUNT"
  say "失败  $FAIL_COUNT"
  say "证据目录  $ROOT_EVIDENCE"
  say "客户端日志  $VERIFY"
  say "练习日志  $BOARD_LOG"
  say "应用仍保持打开，可继续人工检查。"

  if (( FAIL_COUNT > 0 )); then
    return 1
  fi
  return 0
}

main "$@"
