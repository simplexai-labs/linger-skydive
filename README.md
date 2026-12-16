<h1 align="center">open-skydive</h1>

<p align="center">
  <b>Open-source Skydive engine and native macOS overlay for <a href="https://github.com/simplexai-labs/linger">Linger</a> and any agent runtime. Any model.</b>
</p>

<p align="center">
  <a href="https://github.com/simplexai-labs/linger"><img height="24" alt="Built for Linger" src="https://img.shields.io/badge/Built%20for-Linger-0975ce?style=for-the-badge"></a>
  <img height="24" alt="macOS 14+" src="https://img.shields.io/badge/macOS-14%2B-111827?style=for-the-badge">
  <img height="24" alt="Node 22+" src="https://img.shields.io/badge/Node-%3E%3D22-0f766e?style=for-the-badge">
</p>

<p align="center">
  <img src="docs/assets/open-skydive-hero.gif" width="440" alt="open-skydive in motion inside Linger: type or speak in the frosted-glass Skydive capsule, and the agent cursor flies across the screen to complete the task.">
</p>

`open-skydive` pairs a lightweight TypeScript engine (`@open-skydive/core`) with a zero-dependency Swift macOS 14+ overlay (`OpenSkydiveOverlay.app`) over a local authenticated Unix socket. Works with OpenAI, Anthropic, Gemini, Codex CLI, or any local OpenAI-compatible VLM.

## Features

- **Native macOS Capsule Overlay** — Draggable frosted-glass pill (`Ctrl+Space` to toggle), virtual cursor, click ripples, and live on-screen annotations.
- **Human-AI Shared Control** — Move the mouse or type to pause immediately; press `Esc` twice to abort and release all AI-held keys.
- **Adaptive Vision & Voice** — Compact screen streaming with on-demand high-res zoom, plus 24 kHz mic VAD and pluggable STT.
- **Privacy & Safety Built In** — Protected-app and password-field suppression, self-excluding screen capture, and confirmation prompts for risky actions.
- **Built for Linger, Easy to Embed** — Drop `@open-skydive/core` into any Node/Electron app, or connect any runtime over `control.sock`.

## Quickstart

Requires Node.js `>= 22`, `pnpm`, and macOS 14+.

```bash
pnpm install --frozen-lockfile
pnpm check

# Run the headless demo & environment check
pnpm open-skydive demo
pnpm open-skydive doctor

# Build and smoke-test the native macOS companion
swift test --package-path native/macos
swift build -c release --package-path native/macos
bash scripts/e2e-macos-smoke.sh
```

Start a standalone server with any OpenAI-compatible vision model:

```bash
pnpm open-skydive serve \
  --provider openai-compatible \
  --base-url http://127.0.0.1:18100/v1 \
  --model your-vision-model \
  --print-token
```

## Embed in Your App

```ts
import { SkydiveEngine, createModelAdapter } from "@open-skydive/core";

const engine = new SkydiveEngine({
  modelAdapter: createModelAdapter({
    provider: "openai-compatible",
    baseUrl: "http://127.0.0.1:18100/v1",
    model: "qwen4-35b-a3b",
    apiKey: yourSecretStore.getApiKey(),
    supportsVision: true,
  }),
  settings: { mode: "drive" },
  awaitCommandResults: true,
});

const socketPath = await engine.start();
// Launch OpenSkydiveOverlay with SKYDIVE_CONTROL_SOCKET=socketPath and SKYDIVE_CONTROL_TOKEN=engine.authToken
engine.open();
await engine.runTurn("Open Skydive Release Notes");
```

For **[Linger](https://github.com/simplexai-labs/linger)** desktop integration, run from your Linger checkout:

```bash
node scripts/sync-open-skydive.mjs --source /path/to/open-skydive
bash scripts/smoke-skydive.sh
```

For non-Node runtimes (Python, Go, Rust), connect directly to `control.sock` using the wire protocol in [`packages/core/src/protocol/`](packages/core/src/protocol/).

## Layout

```text
open-skydive/
├── packages/core/     # @open-skydive/core (protocol, planner, safety, voice, model adapters)
├── packages/cli/      # open-skydive CLI (demo, doctor, serve)
├── native/macos/      # Zero-dependency Swift macOS 14+ companion & overlay
└── tests/             # Unit, safety, streaming, and voice tests
```
