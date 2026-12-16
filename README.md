<h1 align="center">open-skydive</h1>

<p align="center">
  <b>Local-first AI screen companion engine and native macOS shared-control overlay for <a href="https://github.com/simplexai-labs/linger">Linger</a>, personal assistants, and agent runtimes.</b>
</p>

<p align="center">
  <a href="https://github.com/simplexai-labs/linger"><img height="26" alt="Built for Linger" src="https://img.shields.io/badge/Built%20for-Linger-0975ce?style=for-the-badge"></a>
  <a href="https://docs.heylinger.com/"><img height="26" alt="Linger Docs" src="https://img.shields.io/badge/Linger%20Docs-1a1a16?style=for-the-badge"></a>
  <img height="26" alt="macOS 14+" src="https://img.shields.io/badge/macOS-14%2B-334155?style=for-the-badge">
  <img height="26" alt="Node 22+" src="https://img.shields.io/badge/Node-%3E%3D22-0f766e?style=for-the-badge">
</p>

<p align="center">
  <img src="docs/assets/open-skydive-overview.png" width="100%" alt="open-skydive architecture overview: Agent Runtime / Host (@open-skydive/core) connected over authenticated control.sock UDS WebSocket to the zero-dependency Swift Native macOS Companion (ScreenCaptureKit 768/2048 tiles, sanitized AX tree, floating HUD, shared control), supporting Dry-Run, Background, Drive, and Guide modes.">
</p>

`open-skydive` pairs a lightweight TypeScript session & safety engine (`@open-skydive/core`) with a zero-dependency macOS 14+ Swift companion (`OpenSkydiveOverlay.app`) over an owner-only authenticated Unix Domain Socket (`control.sock`).

Created as the open-source Skydive plugin powering **[Linger](https://github.com/simplexai-labs/linger)**, it is designed to drop cleanly into any Electron desktop app, Personal Assistant (PA), or multi-agent runtime.

---

## Highlights

- **Dual-Tier `32×32` Vision Budget (`TileBudgetScaler`)**: Streams compact `≤ 768`-tile frames while cruising to minimize latency and tokens, and escalates on-demand via `computer.inspect.request` to `≤ 2,048`-tile high-resolution captures with monotonic timestamps.
- **Streaming Execution & Freshness Guard**: Incremental DSL parsing, safety-gated `LiveTyping` & streaming vector ink, `elapsed_credit` sleep deduction, and observation-timestamp `stale_context` rejection so stale in-flight actions drop cleanly after user interruption.
- **True Human-AI Shared Control**:
  - **Reverse Virtual Focus Routing**: Keeps OS focus on the active target app while routing human keystrokes cleanly to the non-activating overlay composer (with automatic `IsSecureEventInputEnabled()` fallback).
  - **3-Channel Independent Quiet Periods** (`pointer`, `keyboard`, `click`) + selective release of only AI-held modifiers + dynamic Carbon `TIS`/`UCKeyTranslate` layout mapping + `Esc × 2` emergency killswitch.
- **Defense-in-Depth Safety & Privacy**: `0700` `lstat`-verified UDS + single-client auth token, `ScreenCaptureKit` self-exclusion, protected-app & secure-input frame/action suppression, `AXSecureTextField` subtree stripping, 4-rule `SafetyGate` + strict per-turn FIFO `TurnExecutionQueue`.
- **Voice Input Closure & Fast Path**: Consumes `24 kHz` PCM16 mic chunks (`EnergyVAD` + pluggable `SttAdapter` + `audio.clear` barge-in; pure-uplink macOS capture avoids Bluetooth HFP downgrade), paired with zero-LLM `InstantCommandMatcher`, rolling `ContextCompactor`, and `AppNotesStore`.
- **Model-Agnostic**: Built-in adapters for `openai`, `anthropic`, `gemini`, `openai-compatible` (local models like Qwen4 / PolyStrata / llama.cpp), persistent locked-down `codex-cli` (`app-server`), and `fake` for deterministic tests.

## Operating Modes

| Mode         | Behavior                                                                         | OS Input Events  | Safety & Interruption                                |
| ------------ | -------------------------------------------------------------------------------- | ---------------- | ---------------------------------------------------- |
| `dry-run`    | Plans lines, animates virtual cursor & annotations; posts zero OS input events   | None             | Reports `would_confirm` without blocking             |
| `background` | Targets a bound app via AX (`#N` refs) + `CGEventPostToPid`; never moves pointer | App-scoped only  | Global HID denied fail-closed; secure fields blocked |
| `drive`      | Executes real mouse/keyboard `CGEvent`s tagged `0x534B5944`                      | Global `CGEvent` | 3-channel takeover pause; `Esc × 2` aborts           |
| `guide`      | Teaching mode (`say`, `point`, `circle`, `arrow`, `highlight`, `box`, `clear`)   | None             | Acting verbs denied (`guide_mode_acting_denied`)     |

---

## Quickstart

Requirements: Node.js `>= 22`, `pnpm`, and macOS 14+ (for the native companion).

```bash
pnpm install --frozen-lockfile
pnpm check

# Headless end-to-end protocol, safety gate, and settings verification
pnpm open-skydive demo

# Verify Node runtime, 0700 UDS path limits, and companion binary
pnpm open-skydive doctor

# Start a standalone control socket server (example: local OpenAI-compatible VLM)
pnpm open-skydive serve \
  --mode dry-run \
  --provider openai-compatible \
  --base-url http://127.0.0.1:18100/v1 \
  --model your-vision-model \
  --print-token
```

Build and smoke-test the macOS Swift companion:

```bash
swift test --package-path native/macos
swift build -c release --package-path native/macos

# Flat zero-dependency swiftc build (used by Linger desktop packaging)
swiftc -O -target arm64-apple-macos14.0 \
  native/macos/Sources/SkydiveKit/*.swift \
  native/macos/Sources/SkydiveApp/main.swift \
  -o /tmp/open-skydive-overlay

# Full macOS companion + FixtureApp smoke test
bash scripts/e2e-macos-smoke.sh
```

---

## Integrating with Linger

`open-skydive` is built as an independent plugin for **[Linger](https://github.com/simplexai-labs/linger)** ([docs.heylinger.com](https://docs.heylinger.com/)).

Linger embeds `@open-skydive/core` under `packages/open-skydive/` and the flat macOS Swift companion sources under `apps/desktop/packaging/mac/skydive/` (compiled into `LingerSkydive.app` and hosted by `SkydiveModule` in `apps/desktop/src/main/skydive.ts`).

From your Linger checkout:

```bash
# Sync @open-skydive/core and native/macos/Sources/SkydiveKit into Linger
node scripts/sync-open-skydive.mjs --source /path/to/open-skydive

# Verify zero sync drift (enforced in CI)
node scripts/sync-open-skydive.mjs --source /path/to/open-skydive --check

# Run Linger's end-to-end Skydive smoke pipeline
bash scripts/smoke-skydive.sh
```

---

## Integrating into Your Own PA or Agent Runtime

You can plug `open-skydive` into any Personal Assistant (PA), desktop shell, or agent runtime in two ways:

### 1. In-Process TypeScript / Node Embedding (`@open-skydive/core`)

Embed `SkydiveEngine` directly inside your Node/Electron runtime and inject your own LLM router (`ModelAdapter`) and speech recognizer (`SttAdapter`) — `@open-skydive/core` reads zero `process.env` variables internally so all credentials and routing stay under your host's control.

```ts
import { spawn } from "node:child_process";
import {
  SkydiveEngine,
  createModelAdapter,
  OpenAiCompatibleSttAdapter,
  type ModelAdapter,
} from "@open-skydive/core";

// Use a built-in provider or implement ModelAdapter ({ planStream, decide })
// to bridge directly into your PA / Agent Runtime's LLM router.
const modelAdapter: ModelAdapter = createModelAdapter({
  provider: "openai-compatible",
  baseUrl: "http://127.0.0.1:18100/v1",
  model: "qwen4-35b-a3b",
  apiKey: yourSecretStore.getApiKey(),
  supportsVision: true,
});

const engine = new SkydiveEngine({
  modelAdapter,
  sttAdapter: new OpenAiCompatibleSttAdapter({
    baseUrl: "http://127.0.0.1:18100/v1",
    model: "whisper-1",
    apiKey: yourSecretStore.getApiKey(),
  }),
  settings: { mode: "drive" },
  awaitCommandResults: true,
});

// 1. Start authenticated 0700 Unix Domain Socket server
const socketPath = await engine.start();

// 2. Launch the native macOS companion pointing at control.sock
const companion = spawn("/path/to/OpenSkydiveOverlay", [], {
  env: {
    ...process.env,
    SKYDIVE_CONTROL_SOCKET: socketPath,
    SKYDIVE_CONTROL_TOKEN: engine.authToken,
  },
});

// 3. Observe status & run turns from your PA / Agent tool loop
engine.onStatus((status) => {
  console.log("skydive:", status.state, status.mode, status.companionConnected);
});

engine.open();
const result = await engine.runTurn(
  "Open Calculator and compute 347 * 28 + 19",
);
console.log(result.ok, result.telemetry);

await engine.stop("shutdown");
companion.kill();
```

> **Tip for Agent Tool Loops:** Expose `engine.runTurn(instruction, { mode, targetBundleId })` as a desktop-action tool in your PA or agent orchestrator, or subscribe to `engine.on("voiceTranscript", ...)` to route push-to-talk speech from the floating HUD into your main agent brain.

### 2. Language-Agnostic Runtime Integration (Python / Go / Rust via `control.sock`)

Because the companion communicates over standard RFC6455 WebSocket on a local Unix Domain Socket (`control.sock`), non-Node agent runtimes can either:

- **Spawn `open-skydive serve`** as a local sidecar managed by your runtime, or
- **Host `control.sock` directly** using the wire contract in `packages/core/src/protocol/`:
  - **Text frames**: JSON envelopes `{ type, id, seq, ts, data }` (`auth`, `session.created`, `media.frame.meta`, `ax.elements`, `computer.commands`, `computer.command.results`, `computer.input.nack`, `confirm.request`/`confirm.response`, `ink.draw`, `say`, `audio.clear`, `session.stop`).
  - **Binary frames**: 13-byte big-endian header `>BdI` (`kind: uint8`, `ts: float64`, `seq: uint32`) + payload (`kind=1` JPEG frame, `kind=2` 24 kHz PCM16 mic chunk, `kind=3` 24 kHz PCM16 agent TTS chunk).

---

## Repository Layout

```text
open-skydive/
├── packages/
│   ├── core/          # @open-skydive/core (protocol, UDS WS, parser, safety, voice, planner, adapters)
│   └── cli/           # open-skydive CLI (demo, doctor, serve)
├── native/macos/      # Zero-dependency SwiftPM & swiftc macOS 14+ companion + FixtureApp
├── docs/assets/       # Architecture overview diagrams
├── scripts/           # macOS E2E smoke runner
└── tests/             # TypeScript unit, security, streaming, voice, and protocol tests
```
