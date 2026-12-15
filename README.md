# open-skydive

`open-skydive` is a standalone, local-first AI screen companion engine (`@open-skydive/core`) and native macOS overlay/executor (`OpenSkydiveOverlay.app`). It pairs a TypeScript session engine and streaming DSL safety runtime with a zero-dependency Swift companion over an authenticated Unix Domain Socket (`control.sock`).

## Architecture

- **TypeScript Core (`packages/core`, published/synced as `@open-skydive/core`)**:
  - `./protocol` subpath export: strict JSON text envelopes, `>BdI` 13-byte binary media framing (`kind=1` JPEG screen frames, `kind=2` 24 kHz PCM16 mic audio, `kind=3` 24 kHz PCM16 agent TTS), and `PROTECTED_MAC_BUNDLE_IDS`.
  - Zero-dependency RFC6455 WebSocket server/client over `0700` `lstat`-verified Unix Domain Sockets with single-client enforcement and `5,000 ms` authentication timeout.
  - `LineParser`: incremental newline-delimited DSL parser for acting (`move`, `click`, `double`, `drag`, `scroll`, `type`, `press`, `hold`, `release`, `wait`, `open`, `focus`, `inspect`), guide (`point`, `circle`, `arrow`, `highlight`, `clear`), and meta (`say`, `note`, `done`) verbs.
  - `SafetyGate` + `TurnExecutionQueue`: Rule 1 hard-deny shell pattern detection (with `$IFS` / quote / backslash normalization), Rule 2 protected-app and secure-input blocking, Rule 3 always-confirm shortcuts and multiline typing, and Rule 4 `FastDecider` risk scoring with strict per-turn FIFO ordering.
  - `PlannerLoop`, `FrameRing`, `DisplayFrameFence`, `MultiDisplayComposition`, dynamic settings schema, and `ModelAdapter` implementations (`fake`, `openai`, `anthropic`, `gemini`, `openai-compatible`, `codex-cli`) declaring `supportsVision`.
- **CLI (`packages/cli`, `open-skydive`)**:
  - `demo`: headless end-to-end verification of UDS auth, AX sanitization, `dry-run` `would_confirm`, `guide` fail-closed denial, `drive` confirmation ordering + Rule 1 hard deny, and `settings.get` round-trip.
  - `doctor`: validates Node runtime (`>= 22`), `0700` UDS directory creation (`<= 103` byte `sockaddr_un` path), and optional `SKYDIVE_COMPANION_BIN`.
  - `serve`: launches `SkydiveEngine` with selectable `--mode`, `--provider`, `--model`, `--base-url`, `--socket`, and `--token`.
- **macOS Native Companion (`native/macos`)**:
  - Flat, zero-external-dependency Swift sources (`Sources/SkydiveKit/*.swift` + `Sources/SkydiveApp/main.swift`) buildable via both SwiftPM (`Package.swift`) and direct `swiftc` (`macOS 14+`).
  - Uses `Network.framework` (`NWProtocolWebSocket`), `ScreenCaptureKit` (`SCContentFilter` excluding self and suppressing frames for protected apps / `IsSecureEventInputEnabled()`), `AXUIElement` snapshots (stripping `AXSecureTextField` and descendants), non-activating `OverlayPanel` (`sharingType = .none`), `AgentCursorView`, `InkLayerView`, `ConfirmPill`, `UserInputTap` (`0x534B5944` tagged self-events, takeover detection, `Esc x 2` killswitch, unconditional modifier release), `AVAudioEngine` + `AVSpeechSynthesizer`, and Carbon global hotkeys.
  - Includes `FixtureApp` (`Sources/FixtureApp/main.swift`) for deterministic real-OS testing without touching user apps.

## Operating Modes

| Mode         | Behavior                                                                       | OS Input Events      | Safety / Interruption                            |
| ------------ | ------------------------------------------------------------------------------ | -------------------- | ------------------------------------------------ |
| `dry-run`    | Plans lines, animates virtual cursor & annotations; posts zero OS input events | None                 | Reports `would_confirm` without blocking         |
| `background` | Targets bound app via AX (`press #N`, `type #N`, `focus #N`); fails closed     | AX / app-scoped only | Global `CGEvent` clicks denied fail-closed       |
| `drive`      | Executes real mouse/keyboard `CGEvent`s tagged `0x534B5944`                    | Global `CGEvent`     | User input pauses turn; `Esc x 2` aborts         |
| `guide`      | Teaching mode (`say`, `point`, `circle`, `arrow`, `highlight`, `clear`)        | None                 | Acting verbs denied (`guide_mode_acting_denied`) |

## Quickstart

Requirements: Node.js `>= 22` and `pnpm`.

```bash
pnpm install --frozen-lockfile
pnpm check
```

Run the CLI commands:

```bash
# Headless UDS + safety + settings verification
pnpm open-skydive demo

# Verify Node runtime, 0700 UDS socket path limits, and optional companion binary
pnpm open-skydive doctor

# Start the control socket server (development)
pnpm open-skydive serve --mode dry-run --provider fake --print-token
```

## macOS Companion Build & Smoke

On macOS 14+:

```bash
# Run Swift unit tests
swift test --package-path native/macos

# Build release SwiftPM targets (OpenSkydiveOverlay and FixtureApp)
swift build -c release --package-path native/macos

# Verify flat zero-dependency swiftc compilation (used by Linger packaging)
swiftc -O -target arm64-apple-macos14.0 \
  native/macos/Sources/SkydiveKit/*.swift \
  native/macos/Sources/SkydiveApp/main.swift \
  -o /tmp/linger-skydive

# Run full macOS companion + FixtureApp smoke
# (pass --allow-no-tcc in headless CI where Screen Recording / Accessibility are absent)
bash scripts/e2e-macos-smoke.sh
```

## Linger Workspace Sync

Linger embeds `@open-skydive/core` in `packages/open-skydive/` and the flat macOS Swift companion sources in `apps/desktop/packaging/mac/skydive/` via `scripts/sync-open-skydive.mjs` so offline builds and `--frozen-lockfile` installs stay deterministic.

From the Linger repository root:

```bash
# Sync from sibling ../open-skydive (or $OPEN_SKYDIVE_DIR)
node scripts/sync-open-skydive.mjs --source /path/to/open-skydive

# Verify zero sync drift
node scripts/sync-open-skydive.mjs --source /path/to/open-skydive --check
```
