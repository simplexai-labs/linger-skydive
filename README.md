<p align="center">
  <a href="https://github.com/simplexai-labs/linger">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="docs/assets/dual-logo-dark.png">
      <source media="(prefers-color-scheme: light)" srcset="docs/assets/dual-logo-light.png">
      <img src="docs/assets/dual-logo-light.png" width="580" alt="Linger × Linger-Skydive">
    </picture>
  </a>
</p>

<h1 align="center">Linger-Skydive</h1>

<p align="center">
  <b>Open-source Skydive engine (<code>@linger-skydive/core</code>) and native macOS 14+ / Windows 11 companion — built into <a href="https://github.com/simplexai-labs/linger">Linger Desktop</a>, embeddable in any agent runtime.</b>
</p>

<p align="center">
  <a href="https://github.com/simplexai-labs/linger"><img height="28" alt="Linger Desktop Built-In" src="https://img.shields.io/badge/Linger%20Desktop-Built--In-16a34a?style=for-the-badge"></a>
  <a href="https://github.com/simplexai-labs/linger"><img height="28" alt="Linger GitHub Stars" src="https://img.shields.io/github/stars/simplexai-labs/linger?style=for-the-badge&amp;logo=github&amp;logoColor=white&amp;label=Linger%20Stars&amp;color=1a1a16"></a>
  <img height="28" alt="macOS 14+" src="https://img.shields.io/badge/macOS-14%2B-111827?style=for-the-badge">
  <img height="28" alt="Windows 11" src="https://img.shields.io/badge/Windows-11-0f4c81?style=for-the-badge">
  <a href="LICENSE"><img height="28" alt="MIT License" src="https://img.shields.io/badge/License-MIT-0f766e?style=for-the-badge"></a>
  <a href="https://discord.gg/bmgnw6pdZ7"><img height="28" alt="Join our Discord" src="https://img.shields.io/badge/Discord-5865F2?logo=discord&amp;logoColor=white&amp;style=for-the-badge"></a>
  <a href="https://x.com/HeyLingerAI"><img height="28" alt="Follow on X" src="https://img.shields.io/badge/@HeyLingerAI-000000?logo=x&amp;logoColor=white&amp;style=for-the-badge"></a>
  <a href="https://linux.do"><img height="28" alt="LINUX DO" src="https://img.shields.io/badge/LINUX%20DO-Community-blue?style=for-the-badge"></a>
</p>

<p align="center">
  <img src="docs/assets/linger-skydive-hero.gif" width="520" alt="Linger-Skydive in motion: summon the Skydive capsule from anywhere, type or speak your goal, and watch the virtual cursor complete the task.">
</p>

- **A native macOS 14+ & Windows 11 screen sidekick.** Press `⌘⇧Space` (macOS) or `Ctrl+Shift+Space` (Windows) inside [Linger Desktop](https://github.com/simplexai-labs/linger) — or `Option+Space` standalone — to summon a floating capsule that sees your screen, guides you with live callouts, or drives apps alongside you.
- **3.8× higher accuracy on local Qwen4, up to 3× faster.** Two-stage 4K ROI grounding, single-IPC accessibility snapshots, and tile-budgeted native capture (`ScreenCaptureKit` on macOS, `Windows Graphics Capture` on Windows 11) make local 4-bit VLMs fast and accurate.
- **Human-AI shared control, private by default.** Move your mouse or type to pause immediately, press `Esc` twice to stop and release every AI-held key, and strip password fields automatically.

## Features

- **Native Floating Capsule on macOS & Windows** — Built natively in Swift/SwiftUI (Liquid Glass on macOS 14+) and Rust/Win32 (`skydive-helper.exe` with `WDA_EXCLUDEFROMCAPTURE` self-hiding overlay on Windows 11). Dynamically adapts between **Drive** (shared-control cursor & keyboard), **Guide** (read-only visual ink callouts), **Background** (`AXUIElement` / `CGEventPostToPid`), and **Dry-run** (zero OS input).
- **Instant Human Takeover** — Three-channel physical input detection (`pointer`, `click`, `keyboard`) yields immediately on human touch; `Esc × 2` aborts in `<170 ms`.
- **4K ROI Vision & Full-Duplex Voice** — Adaptive screen tile budgeting (`<=768` cruising, `<=2,048` inspect + 1:1 ROI zoom), 24 kHz mic capture (`local-live` with SenseVoice + Silero VAD, `xai-live`, `gpt-live`, `gemini-live`, or `push-to-talk`), and built-in **WebRTC AEC3** acoustic echo cancellation on both macOS and Windows.
- **Multi-Protocol Models & Safety** — Supports **OpenAI Chat** (`/chat/completions`), **OpenAI Responses** (`/responses`), **Anthropic** (`/messages`, including custom gateways), **Gemini**, **Codex CLI**, and local OpenAI-compatible VLMs (`Qwen4-35B-A3B` via [PolyStrata](https://github.com/simplexai-labs/PolyStrata)). Includes self-excluding capture, `AXSecureTextField` / password-box redaction, Windows UIPI protection, and risky-action confirmation gates.

## Benchmarks

### Authoritative 4-Suite Evaluation (`691` Deterministic Items · `Qwen4-35B-A3B` `UD-Q4_K_XL`)

All model grounding, refusal, and real-time interactive benchmarks live in this repository (see [`benchmarks/README.md`](benchmarks/README.md) and the extensible suite registry [`benchmarks/suites.json`](benchmarks/suites.json)). Evaluated under identical single-tenant serialized `Qwen4-35B-A3B` (`UD-Q4_K_XL`) endpoints with Wilson 95% CIs and paired McNemar significance testing:

| Agent                                             | `SkydiveCapBench v0.1` (17)  |   `OSWorld-G Full` (564 / Refusal 54)   | `ScreenSpot-Pro 4K` (97) |                `Skydive-Arena 13` (ZH 24-step)                |
| :------------------------------------------------ | :--------------------------: | :-------------------------------------: | :----------------------: | :-----------------------------------------------------------: |
| **OpenAI Official Skydive** _(closed-source ref)_ |              —               |                    —                    |            —             |                           **814.7**                           |
| **`Linger Skydive`** _(v0.3.1)_                   | 15/17 (88.2%, `0` parse err) | **375/564 (66.5%)** / **Refusal 75.9%** |      31/97 (32.0%)       | **259.2** (Dim C **900.0**, Dim D **500.0**, **79.2%** cache) |
| **Reference Compact Agent**                       |      **16/17 (94.1%)**       |     353/564 (62.6%) / Refusal 37.0%     |      28/97 (28.9%)       |               205.2 (Dim C 504.5, 67.2% cache)                |
| **Reference Open-Source Agent**                   |         7/17 (41.2%)         |     355/564 (62.9%) / Refusal 18.5%     |    **37/97 (38.1%)**     |                              0.0                              |
| **`Baseline System-2 CUA`**                       |        10/17 (58.8%)         |     245/564 (43.4%) / Refusal 25.9%     |      13/97 (13.4%)       |                              0.0                              |
| **`Skyfall`**                                     |         3/17 (17.6%)         |     300/564 (53.2%) / Refusal 20.4%     |      15/97 (15.5%)       |                              0.0                              |
| **`Freefall`**                                    |         4/17 (23.5%)         |     93/564 (16.5%) / Refusal 59.3%      |       1/97 (1.0%)        |                              0.0                              |

_(`OSWorld-G Full-564`: `Linger Skydive` Wilson 95% CI `[62.5%, 70.3%]`, paired exact McNemar vs. Reference Compact Agent `p = 0.0371` (`62` vs. `40` discordant pairs); `ScreenSpot-Pro 4K`: `[23.5%, 41.8%]`, `p = 0.6900` (`14` vs. `11`). See [`benchmarks/README.md`](benchmarks/README.md) for the full runbook, coordinate sanity gates, and how to register additional suites.)_

### Earlier Local 4-Bit & Frontier Charts (vs Freefall, macOS Subsets)

_Note: The charts below capture earlier `v0.2` / local 4-bit MLX and frontier-model runs on macOS-only subsets (`ScreenSpot-Pro` 90 macOS samples, `MacArena Stage A1`, and `Skydive Community Suite`); the authoritative `v0.3.1` full cross-OS `691`-item evaluation (`UD-Q4_K_XL` BYOK) is reported in the table above._

Evaluated head to head against [`walidboulanouar/freefall`](https://github.com/walidboulanouar/freefall) (`38935eb`) on identical hardware (**Apple M5 Pro, 64 GB RAM, macOS 26.6, Retina `1512×982 @2x`**) with identical model endpoints, symmetric `norm1000` coordinates, and official [`OSWorld-G`](https://github.com/xlang-ai/OSWorld-G), [`ScreenSpot-Pro`](https://github.com/likaixin2000/ScreenSpot-Pro-GUI-Grounding), and `MacArena` (ICML 2026) evaluators.

<p align="center">
  <img src="docs/assets/benchmark-qwen4-local.png" width="100%" alt="Local Model Benchmark on Qwen4-35B-A3B (4-bit) on Apple M5 Pro: ScreenSpot-Pro 4K macOS 48.9% (44/90, 1.84s med) vs Freefall 2.2% (2/90, 4.04s med); OSWorld-G Full 564 35.1% (198/564, 310.5 ms p50) vs Freefall 9.2% (52/564, 806.2 ms p50); MacArena Stage A1 50.0% (5/10, 4.89s med) vs Freefall 30.0% (3/10, 14.90s med); Skydive Community Suite 65.5/100 vs Freefall 58.0/100.">
</p>

<p align="center">
  <img src="docs/assets/benchmark-frontier.png" width="100%" alt="Frontier Model Benchmark across 4 macOS suites on Apple M5 Pro: Skydive Community Suite (gpt-6.2-sol) 97.9/100 (12/12, 100% pass) vs Freefall 82.2/100 (9/12); MacArena Stage A1 (gpt-6.2-sol) 80.0% (8/10, 24.95s median) vs Freefall 70.0% (7/10, 47.35s median); ScreenSpot-Pro 4K macOS (gpt-6.2-sol) 76.7% (69/90) vs Freefall 70.0% (63/90); OSWorld-G Stratified 100 (claude-sonnet-5-5-low) 83.0% overall and 87.8% grounding.">
</p>

👉 **Want to run Qwen4 or BYOK with Skydive in one click?** Skydive is now **built directly into [Linger Desktop](https://github.com/simplexai-labs/linger)** for macOS (`arm64` / `x64`) and Windows 11 (`x64`) — no Swift/Rust build required.

## Quickstart

|                    | **Option 1: Inside [Linger Desktop](https://github.com/simplexai-labs/linger)** _(Recommended · Built-In)_                           | **Option 2: Standalone CLI / Embed (`@linger-skydive/core`)**                                        |
| :----------------- | :----------------------------------------------------------------------------------------------------------------------------------- | :--------------------------------------------------------------------------------------------------- |
| **Platforms**      | **macOS 14+ (`arm64` & `x64`)** and **Windows 11 (`x64`)** — pre-signed bundles + automatic V2 hot-updates                           | Build locally with `Node >= 22.18`, `pnpm`, plus Swift (macOS) or Rust MSVC (Windows 11)                |
| **Models & Voice** | Automatically reuses **BYOK** (OpenAI / Anthropic) and local **Qwen4** from **Settings › Models** + speech from **Settings › Voice** | Connect any OpenAI-compatible VLM, OpenAI, Anthropic, Gemini, Codex CLI, or `standalone`             |
| **Permissions**    | macOS inherits `Linger.app` TCC (no duplicate grants across hot-updates); Windows uses native WGC + Win32/UIA with zero restart      | Standalone `.app` bundle registers its own macOS TCC identity; Windows runs via `skydive-helper.exe` |

### Option 1: Built Into Linger Desktop (Recommended)

1. Install **[Linger Desktop](https://github.com/simplexai-labs/linger)** on macOS 14+ or Windows 11.
2. Configure a **BYOK** vision model (OpenAI Chat, OpenAI Responses, or Anthropic) or download a local vision model such as **Qwen4-35B-A3B** in **Settings › Models** (and microphone / local speech in **Settings › Voice**).
3. Open **Settings › Skydive** to pick among your configured models or customize the launcher shortcut, then press **`⌘ ⇧ Space`** (macOS) / **`Ctrl + Shift + Space`** (Windows) — or click **Skydive** in the Linger sidebar — to summon the floating capsule.

### Option 2: Run Standalone from Source

Requires **Node.js `>= 22.18`** and `pnpm`, plus **Swift** on macOS 14+ or **Rust (`x86_64-pc-windows-msvc`)** on Windows 11.

The frame pipeline uses native JPEG and Lanczos-3 bindings. Keep optional
dependencies enabled. A fresh pnpm install on Apple Silicon also installs
the Intel Mac binding for release builds. For other cross-builds, provide the matching version of the target-specific
`@napi-rs/image` binary package through `NODE_PATH` (for example,
`@napi-rs/image-win32-x64-msvc` for Windows x64). Ship the whole
`runtime/` directory, including the frame worker and both native binaries.
On Linux keep the adjacent `libturbojpeg.so.0` in place.


```bash
git clone https://github.com/simplexai-labs/linger-skydive.git
cd linger-skydive

pnpm install --frozen-lockfile
pnpm check
```

#### macOS 14+

```bash
bash scripts/package-macos-app.sh --profile standalone --out native/macos/.build/staged --verify

# Launch the native companion with your running local vision model
pnpm linger-skydive serve \
  --launch native/macos/.build/staged/LingerSkydiveOverlay.app \
  --provider openai-compatible \
  --base-url http://127.0.0.1:18100/v1 \
  --model qwen4-35b-a3b \
  --vision --mode drive
```

To run with a signed-in **Codex CLI** (`gpt-6.3-astra` or `gpt-6.2-sol`):

```bash
pnpm linger-skydive serve \
  --launch native/macos/.build/staged/LingerSkydiveOverlay.app \
  --provider codex-cli --model gpt-6.3-astra --mode drive
```

#### Windows 11 (`x64`)

```powershell
cargo build --manifest-path native/windows/Cargo.toml --release -p skydive-helper

pnpm linger-skydive serve `
  --launch-win native/windows/target/release/skydive-helper.exe `
  --provider openai-compatible `
  --base-url http://127.0.0.1:18100/v1 `
  --model qwen4-35b-a3b `
  --vision --mode drive
```

You can also use `pnpm standalone --configure` / `pnpm standalone` on macOS or Windows to auto-reuse local models/BYOK or set up standalone SenseVoice + Silero VAD voice.

With voice enabled, Skydive automatically checks the selected model for PolyStrata JEV. A supported classifier receives the final transcript and brief task context in a single request. On local and private network endpoints, the default `SKYDIVE_JEV_ROUTING=auto` also accepts explicitly uncalibrated scores for the selected model. Hosted endpoints still require calibration. Set `SKYDIVE_JEV_ROUTING=strict` to require calibration everywhere or `off` to disable intent routing. See [voice intent routing](benchmarks/voice-intent/README.md) for the checks and fallback behavior.

See the [macOS acceptance guide](docs/macos-acceptance.md) for permissions, shortcuts, local history and the isolated desktop profile.
See [the Codex adapter guide](docs/codex-adapter.md) for streaming and recovery details.

## Embed in Your App

Drop `@linger-skydive/core` into any Node.js or Electron app (zero `process.env` reads):

```ts
import { SkydiveEngine, createModelAdapter } from "@linger-skydive/core";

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
// Launch LingerSkydiveOverlay (macOS) or skydive-helper.exe (Windows) with SKYDIVE_CONTROL_SOCKET and SKYDIVE_CONTROL_TOKEN
engine.open();
await engine.runTurn("Open Linger Release Notes");
```

For Electron / desktop thin-host embedding (the architecture used by Linger Desktop), spawn `linger-skydive serve --provision-stdin --host-ipc` and communicate over the authenticated NDJSON Host IPC socket (Unix domain socket on macOS / Named Pipe on Windows); see [`packages/core/src/host-bridge/host-ipc.ts`](packages/core/src/host-bridge/host-ipc.ts). For non-Node runtimes (Python, Go, Rust), connect directly to `control.sock` using the wire protocol in [`packages/core/src/protocol/`](packages/core/src/protocol/).

## License

- **`Linger-Skydive` (`@linger-skydive/core`, `@linger-skydive/cli`, `native/macos`, and `native/windows`):** [MIT License](LICENSE).
- **[Linger](https://github.com/simplexai-labs/linger) (host desktop application & TeamHub platform):** [Linger Open Source License](https://github.com/simplexai-labs/linger/blob/main/LICENSE) (Apache 2.0 with additional hosted-service and frontend-branding conditions).
