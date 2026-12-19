#!/usr/bin/env bash
# Build an isolated, signed macOS staging directory without touching /Applications.
set -euo pipefail
root="$(cd "$(dirname "$0")/.." && pwd)"
native="$root/native/macos"
profile=standalone
out="$native/.build/staged"
verify=0
while (( $# )); do
  case "$1" in
    --profile) profile="$2"; shift 2;;
    --out) out="$2"; shift 2;;
    --verify) verify=1; shift;;
    *) echo "Usage: $0 [--profile standalone|linger|preview] [--out DIR] [--verify]" >&2; exit 2;;
  esac
done
case "$profile" in
  standalone) app=OpenSkydiveOverlay; executable=OpenSkydiveOverlay; identifier=com.heylinger.open-skydive;;
  preview) app=LingerSkydive; executable=linger-skydive; identifier=com.heylinger.skydive.codexpreview;;
  linger) app=LingerSkydive; executable=linger-skydive; identifier=com.heylinger.skydive;;
  *) echo "Unknown profile: $profile" >&2; exit 2;;
esac
swift build --package-path "$native" -c release --jobs "${SWIFT_JOBS:-2}"
bin=$(swift build --package-path "$native" -c release --show-bin-path)
mkdir -p "$out"
out=$(cd "$out" && pwd)
stage=$(mktemp -d "$out/.assemble.XXXXXX")
trap 'rm -rf -- "$stage"' EXIT
identity=${SKYDIVE_SIGN_IDENTITY:--}
build=${SKYDIVE_BUILD_NUMBER:-1}
[[ $build =~ ^[0-9]+$ ]] || exit 2
bundle() {
  local path="$1" exe="$2" source="$3" bid="$4" background="$5"
  mkdir -p "$path/Contents/MacOS" "$path/Contents/Resources"
  install -m 755 "$bin/$source" "$path/Contents/MacOS/$exe"
  cp "$native/Resources/linger-skydive.icns" "$path/Contents/Resources/linger-skydive.icns"
  cat >"$path/Contents/Info.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
<key>CFBundleExecutable</key><string>$exe</string>
<key>CFBundleIdentifier</key><string>$bid</string>
<key>CFBundleName</key><string>$(basename "$path" .app)</string>
<key>CFBundleIconFile</key><string>linger-skydive</string>
<key>CFBundlePackageType</key><string>APPL</string>
<key>CFBundleShortVersionString</key><string>0.1.0</string>
<key>CFBundleVersion</key><string>$build</string>
<key>LSMinimumSystemVersion</key><string>14.0</string>
<key>LSUIElement</key><$background/>
<key>NSHighResolutionCapable</key><true/>
<key>NSMicrophoneUsageDescription</key><string>Use the microphone for spoken instructions.</string>
<key>NSSpeechRecognitionUsageDescription</key><string>Transcribe your spoken instructions.</string>
<key>NSScreenCaptureUsageDescription</key><string>Read the active screen to guide and perform your task.</string>
</dict></plist>
PLIST
  plutil -lint "$path/Contents/Info.plist"
}
main="$stage/$app.app"
bundle "$main" "$executable" OpenSkydiveOverlay "$identifier" true
mkdir -p "$main/Contents/Resources/VoiceSounds"
swift "$root/scripts/voice-cues.swift" "$main/Contents/Resources/VoiceSounds"
bundle "$stage/FixtureApp.app" FixtureApp FixtureApp "$identifier.fixture" false
if [[ -x "$bin/SkydiveHelper" ]]; then
  helper="$main/Contents/SharedSupport/SkydiveHelper.app"
  bundle "$helper" SkydiveHelper SkydiveHelper "$identifier.helper" true
  mkdir -p "$main/Contents/Library/LaunchAgents"
  cat > "$main/Contents/Library/LaunchAgents/SkydiveHelper.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
<key>Label</key><string>$identifier.agent</string>
<key>MachServices</key><dict><key>$identifier.agent</key><true/></dict>
<key>BundleProgram</key><string>Contents/SharedSupport/SkydiveHelper.app/Contents/MacOS/SkydiveHelper</string>
<key>RunAtLoad</key><true/>
<key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>
</dict></plist>
PLIST
  codesign --force --sign "$identity" "$helper"
fi
for package in "$stage/FixtureApp.app" "$main"; do
  codesign --force --sign "$identity" "$package"
  if (( verify )); then codesign --verify --deep --strict --verbose=2 "$package"; fi
  dest="$out/$(basename "$package")"
  # Refuse to replace bundles not produced by this script.
  if [[ -e "$dest" ]]; then
    [[ -f "$out/.$(basename "$dest").staged" && ! -L "$dest" ]] || { echo "Output exists: $dest" >&2; exit 1; }
    mv "$dest" "$stage/old-$(basename "$dest")"
  fi
  mv "$package" "$dest"
  touch "$out/.$(basename "$dest").staged"
done
if (( verify )); then "$out/$app.app/Contents/MacOS/$executable" --version; fi
echo "Built $out/$app.app"
