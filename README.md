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
  <b>Open-source Skydive engine (<code>@linger-skydive/core</code>) and native macOS 14+ / Windows 11 companion — built for <a href="https://github.com/simplexai-labs/linger">Linger</a>, embeddable in any agent runtime.</b>
</p>

<p align="center">
  <a href="https://github.com/simplexai-labs/linger"><img height="28" alt="Linger Desktop (Coming Soon)" src="https://img.shields.io/badge/Linger%20Desktop-Coming%20Soon-0975ce?logo=apple&amp;logoColor=white&amp;style=for-the-badge"></a>
  <a href="https://github.com/simplexai-labs/linger"><img height="28" alt="Linger GitHub Stars" src="https://img.shields.io/github/stars/simplexai-labs/linger?style=for-the-badge&amp;logo=github&amp;logoColor=white&amp;label=Linger%20Stars&amp;color=1a1a16"></a>
  <img height="28" alt="macOS 14+" src="https://img.shields.io/badge/macOS-14%2B-111827?style=for-the-badge">
  <a href="LICENSE"><img height="28" alt="MIT License" src="https://img.shields.io/badge/License-MIT-0f766e?style=for-the-badge"></a>
  <a href="https://discord.gg/bmgnw6pdZ7"><img height="28" alt="Join our Discord" src="https://img.shields.io/badge/Discord-5865F2?logo=discord&amp;logoColor=white&amp;style=for-the-badge"></a>
  <a href="https://x.com/HeyLingerAI"><img height="28" alt="Follow on X" src="https://img.shields.io/badge/@HeyLingerAI-000000?logo=x&amp;logoColor=white&amp;style=for-the-badge"></a>
  <a href="https://linux.do"><img height="28" alt="LINUX DO" src="https://img.shields.io/badge/LINUX%20DO-Community-blue?style=for-the-badge"></a>
</p>

<p align="center">
  <img src="docs/assets/linger-skydive-hero.gif" width="520" alt="Linger-Skydive in motion: summon the Liquid Glass Skydive capsule with Option+Space, type or speak your goal, and watch the virtual cursor complete the task.">
</p>

- **A native macOS screen sidekick.** Press `Option+Space` anywhere to summon a Liquid Glass capsule that sees your screen, guides you with live callouts, or drives apps alongside you.
- **3.8× higher accuracy on local Qwen4, up to 3× faster.** Two-stage 4K ROI grounding, single-IPC Accessibility snapshots, and tile-budgeted `ScreenCaptureKit` streaming make local 4-bit VLMs fast and accurate.
- **Human-AI shared control, private by default.** Move your mouse or type to pause immediately, press `Esc` twice to stop and release every AI-held key, and strip password fields automatically.

## Features

- **Liquid Glass Capsule & Four Modes** — Toggle with `Option+Space` across **Drive** (shared-control cursor & keyboard), **Guide** (read-only visual ink callouts), **Background** (`AXUIElement` + `CGEventPostToPid` without moving your cursor), and **Dry-run** (zero OS input).
- **Instant Human Takeover** — Three-channel physical input detection (`pointer`, `click`, `keyboard`) yields immediately on human touch; `Esc × 2` aborts in `<170 ms`.
- **4K ROI Vision & Low-Latency Voice** — Adaptive `ScreenCaptureKit` tile budgeting (`<=768` cruising, `<=2,048` inspect + 1:1 ROI zoom), 24 kHz mic intake (`local-live`, `xai-live`, `push-to-talk`), and a built-in speaker echo gate.
- **Dedicated macOS Companion Identity & Safety** — Ships as a standalone zero-dependency Swift app bundle with its own macOS icon in **System Settings › Privacy & Security**, self-excluding capture, `AXSecureTextField` stripping, and risky-action confirmation gates.

## Benchmarks (vs Freefall, Same Model)

Evaluated head to head against [`walidboulanouar/freefall`](https://github.com/walidboulanouar/freefall) (`38935eb`) on identical hardware (**Apple M5 Pro, 64 GB RAM, macOS 26.6, Retina `1512×982 @2x`**) with identical model endpoints, symmetric `norm1000` coordinates, and official [`OSWorld-G`](https://github.com/xlang-ai/OSWorld-G), [`ScreenSpot-Pro`](https://github.com/likaixin2000/ScreenSpot-Pro-GUI-Grounding), and `MacArena` (ICML 2026) evaluators.

<p align="center">
  <img src="docs/assets/benchmark-qwen4-local.png" width="100%" alt="Local Model Benchmark on Qwen4-35B-A3B (4-bit) on Apple M5 Pro: ScreenSpot-Pro 4K macOS 48.9% (44/90, 1.84s med) vs Freefall 2.2% (2/90, 4.04s med); OSWorld-G Full 564 35.1% (198/564, 310.5 ms p50) vs Freefall 9.2% (52/564, 806.2 ms p50); MacArena Stage A1 50.0% (5/10, 4.89s med) vs Freefall 30.0% (3/10, 14.90s med); Skydive Community Suite 65.5/100 vs Freefall 58.0/100.">
</p>

<p align="center">
  <img src="docs/assets/benchmark-frontier.png" width="100%" alt="Frontier Model Benchmark across 4 macOS suites on Apple M5 Pro: Skydive Community Suite (gpt-6.2-sol) 97.9/100 (12/12, 100% pass) vs Freefall 82.2/100 (9/12); MacArena Stage A1 (gpt-6.2-sol) 80.0% (8/10, 24.95s median) vs Freefall 70.0% (7/10, 47.35s median); ScreenSpot-Pro 4K macOS (gpt-6.2-sol) 76.7% (69/90) vs Freefall 70.0% (63/90); OSWorld-G Stratified 100 (claude-sonnet-5-5-low) 83.0% overall and 87.8% grounding.">
</p>

👉 **Want to run Qwen4 + Skydive locally without manual setup?** Native one-click integration is **coming soon** to **[Linger](https://github.com/simplexai-labs/linger)** — star the repo to get notified when it ships.

## Quickstart

|                    | **Option 1: Inside [Linger Desktop](https://github.com/simplexai-labs/linger)** _(Recommended · **Coming Soon**)_       | **Option 2: Standalone CLI / Embed (`@linger-skydive/core`)** _(Available Today)_ |
| :----------------- | :---------------------------------------------------------------------------------------------------------------------- | :-------------------------------------------------------------------------------- |
| **Experience**     | **Zero compilation** — pre-signed `.app` bundle, guided macOS permission cards, shared memory & approval cards          | Build locally with `Node >= 22`, `pnpm`, and Swift (`xcode-select --install`)     |
| **Models & Voice** | One-click local **Qwen4-35B-A3B** ([PolyStrata](https://github.com/simplexai-labs/PolyStrata)) / BYOK + voice key reuse | Connect any OpenAI-compatible VLM, OpenAI, Anthropic, Gemini, or Codex CLI        |

### Option 1: Linger Desktop (Recommended · Coming Soon)

Running `Linger-Skydive` directly inside **[Linger Desktop](https://github.com/simplexai-labs/linger)** is the best experience — no Swift compilation, no manual socket tokens, and built-in [PolyStrata](https://github.com/simplexai-labs/PolyStrata) local VLM inference. Built-in desktop support is **coming soon**; star **[`simplexai-labs/linger`](https://github.com/simplexai-labs/linger)** (and **Watch → Custom → Releases**) to get notified on launch.

### Option 2: Run Standalone from Source

Requires **macOS 14+**, **Node.js `>= 22`**, `pnpm`, and Swift.

```bash
git clone https://github.com/simplexai-labs/linger-skydive.git
cd linger-skydive

pnpm install --frozen-lockfile
pnpm check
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

See the [macOS acceptance guide](docs/macos-acceptance.md) for permissions, shortcuts, local history and the isolated desktop profile.
See [the Codex adapter guide](docs/codex-adapter.md) for streaming and recovery details.
Run [text-only Decision Mode experiments](docs/logits.md) with `pnpm logits` and the optional PolyStrata #1025 helper.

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
// Launch LingerSkydiveOverlay with SKYDIVE_CONTROL_SOCKET=socketPath and SKYDIVE_CONTROL_TOKEN=engine.authToken
engine.open();
await engine.runTurn("Open Linger Release Notes");
```

For non-Node runtimes (Python, Go, Rust), connect directly to `control.sock` using the wire protocol in [`packages/core/src/protocol/`](packages/core/src/protocol/).

## License

- **`Linger-Skydive` (`@linger-skydive/core`, `@linger-skydive/cli`, `native/macos`, and `native/windows`):** [MIT License](LICENSE).
- **[Linger](https://github.com/simplexai-labs/linger) (host desktop application & TeamHub platform):** [Linger Open Source License](https://github.com/simplexai-labs/linger/blob/main/LICENSE) (Apache 2.0 with additional hosted-service and frontend-branding conditions).
