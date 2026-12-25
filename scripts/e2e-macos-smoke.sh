#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
NATIVE_DIR="$ROOT_DIR/native/macos"
ALLOW_NO_TCC=0
EXPECT_LOCKED=0

for arg in "$@"; do
  case "$arg" in
    --allow-no-tcc)
      ALLOW_NO_TCC=1
      ;;
    --expect-locked)
      EXPECT_LOCKED=1
      ;;
    *)
      echo "Unknown option: $arg" >&2
      echo "Usage: $0 [--allow-no-tcc] [--expect-locked]" >&2
      exit 2
      ;;
  esac
done

ARCH="$(uname -m)"
if [[ "$ARCH" == "arm64" ]]; then
  SWIFT_TARGET="arm64-apple-macos14.0"
else
  SWIFT_TARGET="x86_64-apple-macos14.0"
fi

echo "==> [1/5] Building/reusing SkydiveAEC3 and running Swift unit tests..."
AEC_ROOT="${SKYDIVE_AEC3_CACHE_DIR:-$NATIVE_DIR/.build/aec3-2.1}"
AEC_DIR="$AEC_ROOT/$ARCH"
/usr/bin/python3 -I "$NATIVE_DIR/AEC3/build-aec3.py" --arch "$ARCH" --output "$AEC_DIR" --cache "$AEC_ROOT/sources"
swift test --package-path "$NATIVE_DIR" --jobs "${SWIFT_JOBS:-2}" \
  -Xswiftc -DSKYDIVE_REQUIRE_AEC3 -Xswiftc -I -Xswiftc "$AEC_DIR" \
  -Xlinker "$AEC_DIR/libSkydiveAEC3.a" -Xlinker -lc++

WORK_DIR="$(mktemp -d /tmp/skydive-smoke.XXXXXX)"
trap 'rm -rf "$WORK_DIR"' EXIT

echo "==> [2/5] Building signed release SwiftPM targets..."
bash "$ROOT_DIR/scripts/package-macos-app.sh" --profile standalone --out "$WORK_DIR" --verify

echo "==> [3/5] Verifying flat zero-dep direct swiftc compilation ($SWIFT_TARGET)..."
DIRECT_BIN="$WORK_DIR/linger-skydive-direct"
swiftc -O -j 2 -package-name LingerSkydiveMacOS -target "$SWIFT_TARGET" \
  "$NATIVE_DIR"/Sources/SkydiveKit/*.swift \
  "$NATIVE_DIR"/Sources/SkydiveApp/main.swift \
  -o "$DIRECT_BIN"
file "$DIRECT_BIN"

echo "==> [4/5] Checking both package entries and embedded resources..."
OVERLAY_APP="$WORK_DIR/LingerSkydiveOverlay.app"
OVERLAY_EXE="$OVERLAY_APP/Contents/MacOS/LingerSkydiveOverlay"
FIXTURE_EXE="$WORK_DIR/FixtureApp.app/Contents/MacOS/FixtureApp"
test -x "$OVERLAY_EXE" && test -x "$FIXTURE_EXE"
test -x "$OVERLAY_APP/Contents/SharedSupport/SkydiveHelper.app/Contents/MacOS/SkydiveHelper"
test -s "$OVERLAY_APP/Contents/Resources/VoiceSounds/start.caf"
test -s "$OVERLAY_APP/Contents/Resources/VoiceSounds/end.caf"
/usr/libexec/PlistBuddy -c "Print :NSSpeechRecognitionUsageDescription" "$OVERLAY_APP/Contents/Info.plist" | grep -q '[^[:space:]]'

echo "==> [5/5] Running real UDS WebSocket + Overlay + FixtureApp smoke..."
CONSOLE_UID="$(stat -f '%u' /dev/console 2>/dev/null || echo -1)"
CURRENT_UID="$(id -u)"
if [[ "$ALLOW_NO_TCC" == "1" && "$EXPECT_LOCKED" == "0" && "$CONSOLE_UID" != "$CURRENT_UID" ]]; then
  echo "  [warn] Background non-console UID ($CURRENT_UID != console $CONSOLE_UID); skipping live WindowServer NSApplication launch after verified Swift XCTests + signed bundle + flat swiftc checks (--allow-no-tcc)."
  exit 0
fi
python3 - "$OVERLAY_EXE" "$FIXTURE_EXE" "$WORK_DIR" "$ALLOW_NO_TCC" "$EXPECT_LOCKED" <<'PY'
import base64
import hashlib
import json
import os
import select
import socket
import struct
import subprocess
import sys
import time

overlay_exe, fixture_exe, work_dir, allow_no_tcc_str = sys.argv[1:5]
allow_no_tcc = allow_no_tcc_str == "1"
expect_locked = sys.argv[5] == "1"

sock_dir = os.path.join(work_dir, "sock")
os.makedirs(sock_dir, mode=0o700, exist_ok=True)
sock_path = os.path.join(sock_dir, "control.sock")
token_path = os.path.join(work_dir, "token.txt")
fixture_log = os.path.join(work_dir, "fixture.jsonl")
token = "smoke-token-0123456789abcdef"

with open(token_path, "w", encoding="utf-8") as fh:
    fh.write(token)
os.chmod(token_path, 0o600)

srv = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
srv.bind(sock_path)
srv.listen(2)
srv.settimeout(10.0)

env = os.environ.copy()
env["SKYDIVE_CONTROL_SOCKET"] = sock_path
env["SKYDIVE_CONTROL_TOKEN_FILE"] = token_path
settings_srv = settings_conn = None
if expect_locked:
    settings_srv = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    env["SKYDIVE_SETTINGS_SOCKET"] = os.path.join(sock_dir, "settings.sock")
    env["SKYDIVE_SETTINGS_TOKEN"] = os.urandom(32).hex()
    settings_srv.bind(env["SKYDIVE_SETTINGS_SOCKET"])
    settings_srv.listen(1)
    settings_srv.settimeout(5.0)

overlay_proc = subprocess.Popen(
    [overlay_exe],
    env=env,
    stdout=subprocess.PIPE,
    stderr=subprocess.PIPE,
)

fixture_proc = None

def recv_exact(conn, n):
    buf = bytearray()
    while len(buf) < n:
        chunk = conn.recv(n - len(buf))
        if not chunk:
            raise EOFError("socket closed")
        buf.extend(chunk)
    return bytes(buf)

def read_ws_frame(conn):
    b1, b2 = recv_exact(conn, 2)
    opcode = b1 & 0x0F
    masked = (b2 & 0x80) != 0
    length = b2 & 0x7F
    if length == 126:
        (length,) = struct.unpack("!H", recv_exact(conn, 2))
    elif length == 127:
        (length,) = struct.unpack("!Q", recv_exact(conn, 8))
    mask = recv_exact(conn, 4) if masked else b""
    payload = recv_exact(conn, length)
    if masked:
        payload = bytes(payload[i] ^ mask[i % 4] for i in range(length))
    return opcode, payload

def send_ws_text(conn, obj):
    raw = json.dumps(obj).encode("utf-8")
    header = bytearray([0x81])
    if len(raw) < 126:
        header.append(len(raw))
    elif len(raw) < 65536:
        header.append(126)
        header.extend(struct.pack("!H", len(raw)))
    else:
        header.append(127)
        header.extend(struct.pack("!Q", len(raw)))
    conn.sendall(bytes(header) + raw)

seq_counter = 0
def make_env(msg_type, data):
    global seq_counter
    seq_counter += 1
    return {
        "type": msg_type,
        "id": f"smoke-{seq_counter}",
        "seq": seq_counter,
        "ts": time.time() * 1000.0,
        "data": data,
    }

try:
    conn, _ = srv.accept()
    conn.settimeout(5.0)
    http_req = b""
    while b"\r\n\r\n" not in http_req:
        http_req += conn.recv(4096)
    key = None
    for line in http_req.decode("utf-8").split("\r\n"):
        if line.lower().startswith("sec-websocket-key:"):
            key = line.split(":", 1)[1].strip()
            break
    assert key, "Missing Sec-WebSocket-Key"
    accept = base64.b64encode(
        hashlib.sha1((key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").encode()).digest()
    ).decode()
    conn.sendall(
        f"HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: {accept}\r\n\r\n".encode()
    )

    # Expect auth frame immediately
    op, payload = read_ws_frame(conn)
    assert op == 0x1, f"Expected text auth frame, got opcode {op}"
    auth_env = json.loads(payload.decode("utf-8"))
    assert auth_env["type"] == "auth", f"First frame must be auth, got {auth_env['type']}"
    assert auth_env["data"]["token"] == token
    assert auth_env["data"]["protocol_version"] == 1
    assert not os.path.exists(token_path), "Token file must be unlinked immediately after read"
    print("  [ok] Authenticated UDS WebSocket handshake & ephemeral token unlink verified")

    # Gather initial launcher.state & permissions.status
    perms = None
    saw_launcher = False
    deadline = time.time() + 4.0
    while time.time() < deadline and (perms is None or not saw_launcher):
        r, _, _ = select.select([conn], [], [], 0.5)
        if not r:
            continue
        op, payload = read_ws_frame(conn)
        if op == 0x1:
            msg = json.loads(payload.decode("utf-8"))
            if msg["type"] == "permissions.status":
                perms = msg["data"]
            elif msg["type"] == "launcher.state":
                saw_launcher = True

    assert saw_launcher, "Did not receive launcher.state"
    assert perms is not None, "Did not receive permissions.status"
    print(f"  [ok] TCC status: {json.dumps(perms)}")

    tcc_ok = (perms.get("screen_recording") == "granted" and perms.get("accessibility") == "granted")
    if not tcc_ok:
        msg = (
            "TCC preflight missing Screen Recording and/or Accessibility permission for LingerSkydiveOverlay.\n"
            "Grant both in System Settings -> Privacy & Security (or run inside an authorized Aqua GUI session),\n"
            "or pass --allow-no-tcc in headless CI."
        )
        send_ws_text(conn, make_env("session.stop", {"reason": "tcc_preflight_exit"}))
        if not allow_no_tcc or expect_locked:
            print(f"  [fail] {msg}", file=sys.stderr)
            sys.exit(2)
        print(f"  [warn] {msg} (--allow-no-tcc enabled; skipping live GUI assertions)")
        sys.exit(0)

    if expect_locked:
        settings_conn, _ = settings_srv.accept()
        settings_conn.settimeout(3.0)
        assert recv_exact(settings_conn, 65) == (env["SKYDIVE_SETTINGS_TOKEN"] + "\n").encode()
        settings_conn.sendall(b'{"sequence":1,"refresh":true,"sections":[]}\n')
        pending = b""
        send_ws_text(conn, make_env("session.created", {
            "session_id": "smoke-lock", "mode": "dry-run", "protocol_version": 1,
            "capabilities": ["vision", "ax"], "protected_bundle_ids": [],
        }))
        blocked = False
        stages = []
        deadline = time.monotonic() + 4.0
        while time.monotonic() < deadline:
            ready = select.select([conn, settings_conn], [], [], 0.1)[0]
            if settings_conn in ready:
                packet = settings_conn.recv(65536)
                assert packet, "Settings connection closed"
                pending += packet
                while b"\n" in pending:
                    line, pending = pending.split(b"\n", 1)
                    if not blocked or not line.startswith(b"{"):
                        continue
                    state = json.loads(line)
                    if state["sequence"] != -1:
                        continue
                    if not stages and state["visible"] and state["working"]:
                        stages.append("working")
                        send_ws_text(conn, make_env("ui.visibility", {"visible": False}))
                    elif len(stages) == 1 and not state["visible"] and state["working"]:
                        stages.append("hidden-working")
                        send_ws_text(conn, make_env("computer.label.updated", {"state": "done", "label": "Done"}))
                    elif len(stages) == 2 and not state["working"] and not state["visible"] and not state["returning"]:
                        stages.append("closed")
                        assert state["settingsReady"] and state["canReopen"]
            if conn not in ready:
                continue
            op, payload = read_ws_frame(conn)
            assert op != 0x2, "Media emitted while locked"
            if op == 0x1:
                msg = json.loads(payload)
                assert msg["type"] not in ["media.frame.meta", "ax.elements"], "Desktop emitted while locked"
                if not blocked and msg["type"] == "computer.input.nack" and msg["data"]["reason"] == "secure_input":
                    blocked = True
                    # Exercise the real launcher channel with status-only messages.
                    # Never issue desktop commands, request audio or open the editor.
                    send_ws_text(conn, make_env("ui.visibility", {"visible": True, "open_composer": False}))
                    send_ws_text(conn, make_env("computer.label.updated", {"state": "working", "label": "Test"}))
        assert blocked, "Expected an explicit privacy interruption"
        assert stages == ["working", "hidden-working", "closed"], stages
        print("  [ok] Native launcher reported working, hidden while working, then closed on completion")
        print("  [ok] Locked desktop: secure_input interruption, zero media or AX snapshots during 4s")
        send_ws_text(conn, make_env("session.stop", {"reason": "user_stop"}))
        sys.exit(0)

    # Launch FixtureApp for real ScreenCaptureKit + AX + dry-run + guide smoke
    fixture_proc = subprocess.Popen(
        [fixture_exe, "--log", fixture_log, "--auto-close-seconds", "12"],
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
    )
    btn_frame = None
    for _ in range(40):
        if os.path.exists(fixture_log):
            with open(fixture_log, "r", encoding="utf-8") as fh:
                for line in fh:
                    ev = json.loads(line)
                    if ev.get("event") == "ready":
                        btn_frame = ev.get("button_frame")
                        break
        if btn_frame:
            break
        time.sleep(0.1)
    assert btn_frame, "FixtureApp did not emit ready event"

    session_id = "smoke-sess-1"
    lease_epoch = 1
    send_ws_text(conn, make_env("session.created", {
        "session_id": session_id,
        "mode": "dry-run",
        "protocol_version": 1,
        "capabilities": [
            "vision",
            "ax",
            "ink",
            "confirm",
            "audio_pcm16_24k",
            "settings",
            "permissions",
            "lease.actuator_epoch",
        ],
        "protected_bundle_ids": [],
    }))
    send_ws_text(conn, make_env("session.lease", {
        "session_id": session_id,
        "owner": "skydive",
        "lease_id": "smoke-lease-1",
        "epoch": lease_epoch,
        "expires_at_ms": time.time() * 1000.0 + 30_000.0,
    }))

    got_jpeg = False
    got_meta = False
    got_ax = False
    latest_frame = {}

    def is_number(val):
        return isinstance(val, (int, float)) and not isinstance(val, bool)

    def record_frame_meta(d):
        capture_mono = d.get("capture_monotonic_ms")
        if (
            d.get("width", 0) > 0
            and d.get("height", 0) > 0
            and d.get("frame_gen", 0) >= 1
            and is_number(capture_mono)
            and capture_mono > 0
        ):
            latest_frame["seq"] = int(d.get("seq", 1))
            latest_frame["frame_gen"] = int(d["frame_gen"])
            latest_frame["capture_monotonic_ms"] = float(capture_mono)
            capture_ntp = d.get("capture_ntp_ms")
            if is_number(capture_ntp):
                latest_frame["capture_ntp_ms"] = float(capture_ntp)
            return True
        return False

    deadline = time.time() + 6.0
    while time.time() < deadline and not (got_jpeg and got_meta and got_ax):
        r, _, _ = select.select([conn], [], [], 0.5)
        if not r:
            continue
        op, payload = read_ws_frame(conn)
        if op == 0x2 and len(payload) > 13:
            kind, ts, fseq = struct.unpack("!BdI", payload[:13])
            if kind == 1 and payload[13:15] == b"\xff\xd8":
                got_jpeg = True
        elif op == 0x1:
            msg = json.loads(payload.decode("utf-8"))
            if msg["type"] == "media.frame.meta":
                d = msg["data"]
                displays = d.get("displays", [])
                display_shape_ok = (
                    isinstance(displays, list)
                    and len(displays) > 0
                    and isinstance(displays[0].get("rect"), list)
                    and len(displays[0]["rect"]) == 4
                    and "display_id" in displays[0]
                    and "scale" in displays[0]
                )
                if display_shape_ok and record_frame_meta(d):
                    got_meta = True
            elif msg["type"] == "ax.elements":
                raw_dump = json.dumps(msg["data"])
                assert "fixture-secret-12345" not in raw_dump, "AXSecureTextField value leaked!"
                if "Click Target" in raw_dump and "Public Input" in raw_dump:
                    got_ax = True

    assert got_jpeg, "Expected >= 1 ScreenCaptureKit JPEG frame"
    assert got_meta and latest_frame, "Expected valid media.frame.meta with width>0, height>0, frame_gen>=1, capture_monotonic_ms>0 and displays[].rect[4]"
    assert got_ax, "Fixture button and public input missing from ax.elements"
    print("  [ok] Real SCStream JPEG frame, media.frame.meta & AX snapshot (AXSecureTextField omitted) verified")

    results = {}

    def command_frame_fields(include_lease=False):
        fields = {
            "frame_seq": latest_frame["seq"],
            "frame_gen": latest_frame["frame_gen"],
            "input_capture_monotonic_ms": latest_frame["capture_monotonic_ms"],
        }
        if "capture_ntp_ms" in latest_frame:
            fields["input_capture_ntp_ms"] = latest_frame["capture_ntp_ms"]
        if include_lease:
            fields["lease_epoch"] = lease_epoch
        return fields

    def drain_pending_frames():
        while select.select([conn], [], [], 0.0)[0]:
            op, payload = read_ws_frame(conn)
            if op == 0x1:
                msg = json.loads(payload.decode("utf-8"))
                if msg["type"] == "media.frame.meta":
                    record_frame_meta(msg["data"])
                elif msg["type"] == "computer.command.results":
                    results[msg["data"]["cmd_id"]] = msg["data"]

    def await_results(expected_ids, timeout_s=4.0):
        deadline = time.time() + timeout_s
        while time.time() < deadline and not all(cid in results for cid in expected_ids):
            r, _, _ = select.select([conn], [], [], 0.25)
            if not r:
                continue
            op, payload = read_ws_frame(conn)
            if op == 0x1:
                msg = json.loads(payload.decode("utf-8"))
                if msg["type"] == "media.frame.meta":
                    record_frame_meta(msg["data"])
                elif msg["type"] == "computer.command.results":
                    results[msg["data"]["cmd_id"]] = msg["data"]

    # Dry-run click with omitted target.space (defaults to global points) must succeed with 0 clicks on FixtureApp
    drain_pending_frames()
    cx = btn_frame[0] + btn_frame[2] / 2.0
    cy = btn_frame[1] + btn_frame[3] / 2.0
    send_ws_text(conn, make_env("computer.commands", {
        "cmd_id": "smoke-dry-1",
        "mode": "dry-run",
        **command_frame_fields(),
        "cmds": [{
            "line": f"click {int(cx)} {int(cy)}",
            "verb": "click",
            "args": [cx, cy],
            "target": {"x": cx, "y": cy},
        }],
    }))
    # Dry-run click with explicit norm1000 space must also succeed
    send_ws_text(conn, make_env("computer.commands", {
        "cmd_id": "smoke-dry-norm",
        "mode": "dry-run",
        **command_frame_fields(),
        "cmds": [{
            "line": "click 500 500",
            "verb": "click",
            "args": [500, 500],
            "target": {"x": 500, "y": 500, "space": "norm1000"},
        }],
    }))
    await_results(["smoke-dry-1", "smoke-dry-norm"])

    # Switch session to guide mode before testing guide acting denial & annotation
    send_ws_text(conn, make_env("settings.response", {
        "request_id": "smoke-mode-guide",
        "mode": "guide",
    }))
    # Guide acting command must be denied fail-closed
    send_ws_text(conn, make_env("computer.commands", {
        "cmd_id": "smoke-guide-1",
        "mode": "guide",
        **command_frame_fields(),
        "cmds": [{
            "line": f"click {int(cx)} {int(cy)}",
            "verb": "click",
            "args": [cx, cy],
            "target": {"x": cx, "y": cy},
        }],
    }))
    # Guide non-acting annotation must succeed
    send_ws_text(conn, make_env("computer.commands", {
        "cmd_id": "smoke-guide-2",
        "mode": "guide",
        **command_frame_fields(),
        "cmds": [{
            "line": f"circle {int(cx)} {int(cy)} 32",
            "verb": "circle",
            "args": [cx, cy, 32],
            "target": {"x": cx, "y": cy},
        }],
    }))
    await_results(["smoke-guide-1", "smoke-guide-2"])

    # Switch session to background mode before testing background AX-only refusal
    send_ws_text(conn, make_env("settings.response", {
        "request_id": "smoke-mode-bg",
        "mode": "background",
    }))
    # Background global shortcut without focus must be denied fail-closed
    send_ws_text(conn, make_env("computer.commands", {
        "cmd_id": "smoke-bg-1",
        "mode": "background",
        **command_frame_fields(include_lease=True),
        "cmds": [{
            "line": "press cmd+space",
            "verb": "press",
            "args": ["cmd+space"],
        }],
    }))
    await_results(["smoke-bg-1"])

    assert results.get("smoke-dry-1", {}).get("ok") is True, f"Dry-run failed: {results}"
    assert results.get("smoke-dry-norm", {}).get("ok") is True, f"Dry-run norm1000 failed: {results}"
    assert results.get("smoke-guide-1", {}).get("ok") is False, f"Guide click must fail: {results}"
    assert results["smoke-guide-1"].get("error") == "guide_mode_acting_denied"
    assert results.get("smoke-guide-2", {}).get("ok") is True, f"Guide circle failed: {results}"
    assert results.get("smoke-bg-1", {}).get("ok") is False, f"Background global shortcut must fail: {results}"
    assert results["smoke-bg-1"].get("error") == "background_mode_global_shortcut_denied"

    with open(fixture_log, "r", encoding="utf-8") as fh:
        clicks = [json.loads(l) for l in fh if '"clicked"' in l]
    assert len(clicks) == 0, f"Dry-run posted real clicks to FixtureApp: {clicks}"
    print("  [ok] Dry-run (omitted space=points & explicit norm1000, fixture_click_count == 0), guide & background AX-only verified")

    send_ws_text(conn, make_env("session.stop", {"reason": "user_stop"}))
finally:
    if settings_conn:
        settings_conn.close()
    if settings_srv:
        settings_srv.close()
    if fixture_proc and fixture_proc.poll() is None:
        fixture_proc.terminate()
    try:
        overlay_proc.wait(timeout=3.0)
    except subprocess.TimeoutExpired:
        overlay_proc.terminate()
    srv.close()
PY

echo "==> macOS smoke run complete. See assertions above for GUI coverage."
