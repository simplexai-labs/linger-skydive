#!/usr/bin/env bash
set -euo pipefail

NATIVE_DIR="$(cd "$(dirname "$0")/../native/macos" && pwd)"
BIN_DIR="${1:?Expected a Swift build directory}"
OVERLAY_APP="${2:?Expected the destination .app path}"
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
  <string>OpenSkydive uses the microphone for voice commands.</string>
  <key>NSSpeechRecognitionUsageDescription</key>
  <string>OpenSkydive recognizes spoken instructions while the microphone is active.</string>
  <key>NSScreenCaptureUsageDescription</key>
  <string>OpenSkydive captures the active display to understand screen context.</string>
  <key>NSAppleEventsUsageDescription</key>
  <string>OpenSkydive automates macOS windows when authorized.</string>
</dict>
</plist>
PLIST

codesign --force --sign - "$OVERLAY_APP"
codesign --verify --deep --strict "$OVERLAY_APP"
