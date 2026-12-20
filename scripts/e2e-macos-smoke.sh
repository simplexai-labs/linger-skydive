#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
NATIVE_DIR="$ROOT_DIR/native/macos"
ALLOW_NO_TCC=0

for arg in "$@"; do
  case "$arg" in
    --allow-no-tcc)
      ALLOW_NO_TCC=1
      ;;
    *)
      echo "Unknown option: $arg" >&2
      echo "Usage: $0 [--allow-no-tcc]" >&2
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

echo "==> [1/5] Running Swift unit tests..."
swift test --package-path "$NATIVE_DIR"

echo "==> [2/5] Building release SwiftPM targets..."
swift build -c release --package-path "$NATIVE_DIR"
BIN_DIR="$(swift build -c release --package-path "$NATIVE_DIR" --show-bin-path)"

WORK_DIR="$(mktemp -d /tmp/skydive-smoke.XXXXXX)"
trap 'rm -rf "$WORK_DIR"' EXIT

echo "==> [3/5] Verifying flat zero-dep direct swiftc compilation ($SWIFT_TARGET)..."
DIRECT_BIN="$WORK_DIR/linger-skydive-direct"
swiftc -O -target "$SWIFT_TARGET" \
  "$NATIVE_DIR"/Sources/SkydiveKit/*.swift \
  "$NATIVE_DIR"/Sources/SkydiveApp/main.swift \
  -o "$DIRECT_BIN"
file "$DIRECT_BIN"

echo "==> [4/5] Packaging OpenSkydiveOverlay.app and FixtureApp.app..."
OVERLAY_APP="$WORK_DIR/OpenSkydiveOverlay.app"
OVERLAY_EXE="$OVERLAY_APP/Contents/MacOS/OpenSkydiveOverlay"
mkdir -p "$OVERLAY_APP/Contents/MacOS" "$OVERLAY_APP/Contents/Resources"
cp "$BIN_DIR/OpenSkydiveOverlay" "$OVERLAY_EXE"
chmod 755 "$OVERLAY_EXE"
if [[ -f "$NATIVE_DIR/Resources/linger-skydive.icns" ]]; then
  cp "$NATIVE_DIR/Resources/linger-skydive.icns" "$OVERLAY_APP/Contents/Resources/linger-skydive.icns"
fi

cat > "$OVERLAY_APP/Contents/Info.plist" <<'PLIST'
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleDevelopmentRegion</key>
  <string>en</string>
  <key>CFBundleDisplayName</key>
  <string>OpenSkydiveOverlay</string>
  <key>CFBundleExecutable</key>
  <string>OpenSkydiveOverlay</string>
  <key>CFBundleIconFile</key>
  <string>linger-skydive</string>
  <key>CFBundleIdentifier</key>
  <string>com.heylinger.open-skydive</string>
  <key>CFBundleInfoDictionaryVersion</key>
  <string>6.0</string>
  <key>CFBundleName</key>
  <string>OpenSkydiveOverlay</string>
  <key>CFBundlePackageType</key>
  <string>APPL</string>
  <key>CFBundleShortVersionString</key>
  <string>0.1.0</string>
  <key>CFBundleVersion</key>
  <string>1</string>
  <key>LSMinimumSystemVersion</key>
  <string>14.0</string>
  <key>LSUIElement</key>
  <true/>
  <key>NSMicrophoneUsageDescription</key>
  <string>OpenSkydive uses the microphone for push-to-talk voice commands.</string>
  <key>NSSpeechRecognitionUsageDescription</key>
  <string>OpenSkydive transcribes your spoken commands locally when native speech recognition is active.</string>
  <key>NSScreenCaptureUsageDescription</key>
  <string>OpenSkydive captures the active display to understand screen context.</string>
  <key>NSAppleEventsUsageDescription</key>
  <string>OpenSkydive automates macOS windows when authorized.</string>
</dict>
</plist>
PLIST

FIXTURE_APP="$WORK_DIR/FixtureApp.app"
FIXTURE_EXE="$FIXTURE_APP/Contents/MacOS/FixtureApp"
mkdir -p "$FIXTURE_APP/Contents/MacOS"
cp "$BIN_DIR/FixtureApp" "$FIXTURE_EXE"
chmod 755 "$FIXTURE_EXE"

cat > "$FIXTURE_APP/Contents/Info.plist" <<'PLIST'
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleDevelopmentRegion</key>
  <string>en</string>
  <key>CFBundleExecutable</key>
  <string>FixtureApp</string>
  <key>CFBundleIdentifier</key>
  <string>com.heylinger.open-skydive.fixture</string>
  <key>CFBundleInfoDictionaryVersion</key>
  <string>6.0</string>
  <key>CFBundleName</key>
  <string>FixtureApp</string>
  <key>CFBundlePackageType</key>
  <string>APPL</string>
  <key>CFBundleShortVersionString</key>
  <string>0.1.0</string>
  <key>CFBundleVersion</key>
  <string>1</string>
  <key>LSMinimumSystemVersion</key>
  <string>14.0</string>
</dict>
</plist>
PLIST

codesign --force --sign - "$OVERLAY_APP"
codesign --verify --deep --strict "$OVERLAY_APP"
codesign --force --sign - "$FIXTURE_APP"
codesign --verify --deep --strict "$FIXTURE_APP"

echo "==> [5/5] Running real UDS WebSocket + Overlay + FixtureApp smoke..."
python3 - "$OVERLAY_EXE" "$FIXTURE_EXE" "$WORK_DIR" "$ALLOW_NO_TCC" <<'PY'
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
            "TCC preflight missing Screen Recording and/or Accessibility permission for OpenSkydiveOverlay.\n"
            "Grant both in System Settings -> Privacy & Security (or run inside an authorized Aqua GUI session),\n"
            "or pass --allow-no-tcc in headless CI."
        )
        send_ws_text(conn, make_env("session.stop", {"reason": "tcc_preflight_exit"}))
        if not allow_no_tcc:
            print(f"  [fail] {msg}", file=sys.stderr)
            sys.exit(2)
        print(f"  [warn] {msg} (--allow-no-tcc enabled; skipping live GUI assertions)")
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

    send_ws_text(conn, make_env("session.created", {
        "session_id": "smoke-sess-1",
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
        ],
        "protected_bundle_ids": [],
    }))

    got_jpeg = False
    got_meta = False
    got_ax = False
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
                if d.get("width", 0) > 0 and d.get("height", 0) > 0 and d.get("frame_gen", 0) >= 1 and display_shape_ok:
                    got_meta = True
            elif msg["type"] == "ax.elements":
                raw_dump = json.dumps(msg["data"])
                assert "fixture-secret-12345" not in raw_dump, "AXSecureTextField value leaked!"
                if len(msg["data"].get("elements", [])) > 0:
                    got_ax = True

    assert got_jpeg, "Expected >= 1 ScreenCaptureKit JPEG frame"
    assert got_meta, "Expected valid media.frame.meta with width>0, height>0, frame_gen>=1 and displays[].rect[4]"
    assert got_ax, "Expected >= 1 AX element in ax.elements"
    print("  [ok] Real SCStream JPEG frame, media.frame.meta & AX snapshot (AXSecureTextField omitted) verified")

    results = {}

    def await_results(expected_ids, timeout_s=4.0):
        deadline = time.time() + timeout_s
        while time.time() < deadline and not all(cid in results for cid in expected_ids):
            r, _, _ = select.select([conn], [], [], 0.25)
            if not r:
                continue
            op, payload = read_ws_frame(conn)
            if op == 0x1:
                msg = json.loads(payload.decode("utf-8"))
                if msg["type"] == "computer.command.results":
                    results[msg["data"]["cmd_id"]] = msg["data"]

    # Dry-run click with omitted target.space (defaults to global points) must succeed with 0 clicks on FixtureApp
    cx = btn_frame[0] + btn_frame[2] / 2.0
    cy = btn_frame[1] + btn_frame[3] / 2.0
    send_ws_text(conn, make_env("computer.commands", {
        "cmd_id": "smoke-dry-1",
        "mode": "dry-run",
        "frame_seq": 1,
        "frame_gen": 1,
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
        "frame_seq": 1,
        "frame_gen": 1,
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
        "frame_seq": 1,
        "frame_gen": 1,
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
        "frame_seq": 1,
        "frame_gen": 1,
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
        "frame_seq": 1,
        "frame_gen": 1,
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
    if fixture_proc and fixture_proc.poll() is None:
        fixture_proc.terminate()
    try:
        overlay_proc.wait(timeout=3.0)
    except subprocess.TimeoutExpired:
        overlay_proc.terminate()
    srv.close()
PY

echo "==> All M2 macOS smoke checks passed."
