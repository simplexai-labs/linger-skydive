#!/usr/bin/env bash
# Build an isolated, signed macOS staging directory without touching /Applications.
set -euo pipefail
root="$(cd "$(dirname "$0")/.." && pwd)"
native="$root/native/macos"
profile=standalone
out="$native/.build/staged"
verify=0
target_arch=""
while (( $# )); do
  case "$1" in
    --profile) profile="$2"; shift 2;;
    --out) out="$2"; shift 2;;
    --arch) target_arch="$2"; shift 2;;
    --verify) verify=1; shift;;
    *) echo "Usage: $0 [--profile standalone|linger|preview] [--out DIR] [--arch arm64|x86_64] [--verify]" >&2; exit 2;;
  esac
done
case "$profile" in
  standalone) app=LingerSkydiveOverlay; executable=LingerSkydiveOverlay; identifier=com.heylinger.linger-skydive;;
  preview) app=LingerSkydive; executable=linger-skydive; identifier=com.heylinger.skydive.codexpreview;;
  linger) app=LingerSkydive; executable=linger-skydive; identifier=com.heylinger.skydive;;
  *) echo "Unknown profile: $profile" >&2; exit 2;;
esac
identity=${SKYDIVE_SIGN_IDENTITY:--}
if [[ "$profile" == preview ]]; then
  [[ "$identity" =~ ^[0-9a-fA-F]{40}$ ]] || {
    echo "SKYDIVE_SIGN_IDENTITY must be a fixed certificate fingerprint for preview" >&2
    exit 2
  }
  verify=1
fi
sign_args=(--force --sign "$identity")
if [[ -n "${SKYDIVE_SIGN_KEYCHAIN:-}" ]]; then
  [[ -f "$SKYDIVE_SIGN_KEYCHAIN" ]] || { echo "Signing keychain missing" >&2; exit 2; }
  sign_args+=(--keychain "$SKYDIVE_SIGN_KEYCHAIN")
fi
# A lab certificate need not be trusted system-wide. Keep the installer and
# the verifier independent. Only the preview profile accepts a private signer.
signer=/usr/bin/codesign
if [[ -n "${SKYDIVE_PREVIEW_SIGNER:-}" ]]; then
  signer="$SKYDIVE_PREVIEW_SIGNER"
  [[ "$profile" == preview && -n "${SKYDIVE_SIGN_KEYCHAIN:-}" &&
      "$signer" == /* && -f "$signer" && -x "$signer" && -O "$signer" && ! -L "$signer" ]] ||
    { echo "Expected a private preview signer and keychain" >&2; exit 2; }
  (( (8#$(stat -f %Lp "$signer") & 8#022) == 0 )) || exit 2
fi
host_arch=$(uname -m)
arch=${target_arch:-$host_arch}
case "$arch" in
  arm64|x86_64) ;;
  *) echo "Unsupported --arch: $arch (expected arm64 or x86_64)" >&2; exit 2;;
esac
aec_root="${SKYDIVE_AEC3_CACHE_DIR:-$native/.build/aec3-2.1}"
aec="$aec_root/$arch"
/usr/bin/python3 -I "$native/AEC3/build-aec3.py" --arch "$arch" --output "$aec" --cache "$aec_root/sources"
lab_flags=()
if [[ "$profile" == preview ]]; then lab_flags+=(-Xswiftc -DSKYDIVE_VOICE_LAB); fi
swift build --package-path "$native" -c release --arch "$arch" ${lab_flags[@]+"${lab_flags[@]}"} --jobs "${SWIFT_JOBS:-2}" \
  -Xswiftc -DSKYDIVE_REQUIRE_AEC3 -Xswiftc -I -Xswiftc "$aec" \
  -Xlinker "$aec/libSkydiveAEC3.a" -Xlinker -lc++
bin=$(swift build --package-path "$native" -c release --arch "$arch" --show-bin-path)
mkdir -p "$out"
out=$(cd "$out" && pwd -P)
case "$out/" in
  /Applications/*|"$HOME"/Applications/*) echo "Only isolated staging directories are allowed" >&2; exit 2;;
esac
stage=$(mktemp -d "$out/.assemble.XXXXXX")
trap 'rm -rf -- "$stage"' EXIT
sign_bundle() {
  "$signer" "${sign_args[@]}" "$1"
  if (( verify )); then /usr/bin/codesign --verify --deep --strict "$1"; fi
  if [[ "$profile" == preview ]]; then
    local certdir actual
    certdir=$(mktemp -d "$stage/.certificate.XXXXXX")
    /usr/bin/codesign -d --extract-certificates="$certdir/leaf-" "$1"
    actual=$(/usr/bin/shasum -a 1 "$certdir/leaf-0" | awk '{print toupper($1)}')
    [[ "$actual" == "$(printf '%s' "$identity" | tr '[:lower:]' '[:upper:]')" ]] ||
      { echo "Unexpected preview signing certificate" >&2; exit 1; }
  fi
}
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
<key>NSAppleEventsUsageDescription</key><string>Control other applications for tasks you request.</string>
<key>NSScreenCaptureUsageDescription</key><string>Read the active screen to guide and perform your task.</string>
</dict></plist>
PLIST
  plutil -lint "$path/Contents/Info.plist"
}
main="$stage/$app.app"
bundle "$main" "$executable" LingerSkydiveOverlay "$identifier" true
install -m 644 "$aec/SkydiveAEC3-NOTICES.txt" "$main/Contents/Resources/"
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
  sign_bundle "$helper"
fi
for package in "$stage/FixtureApp.app" "$main"; do
  sign_bundle "$package"
  dest="$out/$(basename "$package")"
  # Refuse to replace bundles not produced by this script.
  if [[ -e "$dest" ]]; then
    [[ -f "$out/.$(basename "$dest").staged" && ! -L "$dest" ]] || { echo "Output exists: $dest" >&2; exit 1; }
    mv "$dest" "$stage/old-$(basename "$dest")"
  fi
  mv "$package" "$dest"
  touch "$out/.$(basename "$dest").staged"
done
if (( verify )); then
  /usr/bin/file "$out/$app.app/Contents/MacOS/$executable" | grep -q "$arch" || {
    echo "Expected Mach-O architecture $arch in $out/$app.app/Contents/MacOS/$executable" >&2
    exit 1
  }
  if [[ "$arch" == "$host_arch" ]]; then
    "$out/$app.app/Contents/MacOS/$executable" --version
  fi
fi
echo "Built $out/$app.app"
