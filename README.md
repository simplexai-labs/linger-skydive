<p align="center">
  <a href="https://github.com/simplexai-labs/linger">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="docs/assets/logo-horizontal-dark.svg">
      <source media="(prefers-color-scheme: light)" srcset="docs/assets/logo-horizontal-light.svg">
      <img src="docs/assets/logo-horizontal-light.svg" width="240" alt="Linger">
    </picture>
  </a>
</p>

<h1 align="center">Linger-Skydive</h1>

<p align="center">
  <b>Open-source Skydive engine (<code>@open-skydive/core</code>) and native macOS 14+ overlay — built for <a href="https://github.com/simplexai-labs/linger">Linger</a>, embeddable in any agent runtime.</b>
</p>

<p align="center">
  <b>Open-Source</b>&nbsp;&nbsp;·&nbsp;&nbsp;<b>Native macOS 14+ Overlay</b>&nbsp;&nbsp;·&nbsp;&nbsp;<b>Local &amp; Cloud VLMs</b>
</p>

<p align="center">
  <a href="https://github.com/simplexai-labs/linger/releases/latest"><img height="28" alt="Download Linger" src="https://img.shields.io/badge/Download-Linger%20Desktop-0975ce?logo=apple&amp;logoColor=white&amp;style=for-the-badge"></a>
  <a href="https://github.com/simplexai-labs/linger"><img height="28" alt="Linger GitHub Stars" src="https://img.shields.io/github/stars/simplexai-labs/linger?style=for-the-badge&amp;logo=github&amp;logoColor=white&amp;label=Linger%20Stars&amp;color=1a1a16"></a>
  <a href="https://docs.heylinger.com/"><img height="28" alt="Documentation" src="https://img.shields.io/badge/Docs-0975ce?style=for-the-badge"></a>
  <img height="28" alt="macOS 14+" src="https://img.shields.io/badge/macOS-14%2B-111827?style=for-the-badge">
  <a href="LICENSE"><img height="28" alt="MIT License" src="https://img.shields.io/badge/License-MIT-0f766e?style=for-the-badge"></a>
</p>

<p align="center">
  <a href="https://discord.gg/bmgnw6pdZ7"><img height="28" alt="Join our Discord" src="https://img.shields.io/badge/Discord-5865F2?logo=discord&amp;logoColor=white&amp;style=for-the-badge"></a>
  <a href="https://x.com/HeyLingerAI"><img height="28" alt="Follow on X" src="https://img.shields.io/badge/@HeyLingerAI-000000?logo=x&amp;logoColor=white&amp;style=for-the-badge"></a>
  <a href="https://www.youtube.com/@HeyLingerAI"><img height="28" alt="YouTube" src="https://img.shields.io/badge/YouTube-FF0000?logo=youtube&amp;logoColor=white&amp;style=for-the-badge"></a>
  <a href="https://www.reddit.com/user/HeyLinger/"><img height="28" alt="Reddit" src="https://img.shields.io/badge/Reddit-FF4500?logo=reddit&amp;logoColor=white&amp;style=for-the-badge"></a>
</p>

<p align="center">
  <img src="docs/assets/open-skydive-hero.gif" width="520" alt="Linger-Skydive in motion inside Linger: press Option+Space to open the frosted-glass Skydive capsule, type or speak your goal, and watch the virtual cursor complete the task.">
</p>

- **A native macOS screen sidekick.** Press `Option+Space` anywhere to summon a Liquid Glass floating capsule that sees your screen, guides you with live callouts, or drives apps alongside you.
- **3.8× higher accuracy on local Qwen4, up to 3× faster.** Co-designed 4K two-stage ROI grounding, single-IPC Accessibility snapshots, and tile-budgeted `ScreenCaptureKit` streaming unlock local 4-bit VLMs without cloud token bills.
- **Human-AI shared control, private by default.** Move your mouse or type to pause immediately, press `Esc` twice to stop and release every AI-held key, and strip password fields automatically.

`Linger-Skydive` pairs a zero-`process.env` TypeScript planning engine (`@open-skydive/core`) with a zero-dependency Swift macOS 14+ companion (`OpenSkydiveOverlay.app` / `LingerSkydive.app`) over a local authenticated Unix domain socket (`0700` dir, `0600` token). It runs natively inside **[Linger](https://github.com/simplexai-labs/linger)** or embeds into any Node, Electron, Python, Go, or Rust runtime — with local **Qwen4-35B-A3B** ([PolyStrata](https://github.com/simplexai-labs/PolyStrata) / BYOK), OpenAI, Anthropic, Gemini, or Codex CLI.

## Features

- **Native macOS Liquid Glass Capsule & Platter** — Draggable floating pill (`Option+Space` to toggle), external reply platter, smooth virtual cursor kinematics, click ripples, and live on-screen coaching callouts (`Guide` mode).
- **Four Operating Modes** — **Drive** (shared-control cursor & keyboard), **Guide** (read-only visual ink arrows, circles, and step callouts), **Background** (acts inside a bound app via `AXUIElement` & `CGEventPostToPid` without moving your cursor), and **Dry-run** (zero OS input preview).
- **Human-AI Shared Control** — Three-channel physical input detection (`pointer`, `click`, `keyboard`) pauses AI actions immediately on takeover; pressing `Esc` twice aborts in `<170 ms` and releases all AI-held keys.
- **4K ROI Vision & Low-Latency Voice** — Tile-budgeted `ScreenCaptureKit` streaming (`<=768` cruising tiles, `<=2,048` high-res inspect + 1:1 native ROI crop refinement), paired with 24 kHz mic intake (`local-live`, `xai-live`, `push-to-talk`), speculative prefetch, and a route-aware speaker acoustic echo gate.
- **Privacy & Safety Built In** — Self-excluding screen capture, `AXSecureTextField` and SecureInput suppression, protected-app blocking, strict `http(s)://` open-URL allowlisting, and confirmation gates for risky actions.

## Benchmarks (vs Freefall, Same Model)

Evaluated head to head against [`walidboulanouar/freefall`](https://github.com/walidboulanouar/freefall) (`38935eb`) on identical hardware (**Apple M5 Pro, 64 GB RAM, macOS 26.6, Retina `1512×982 @2x`**) using identical model endpoints, symmetric `norm1000` coordinates, and unmodified official evaluators ([`OSWorld-G`](https://github.com/xlang-ai/OSWorld-G), [`ScreenSpot-Pro`](https://github.com/likaixin2000/ScreenSpot-Pro-GUI-Grounding), and `MacArena` ICML 2026).

### 1. Local VLM (`Qwen4-35B-A3B` 4-bit via Linger BYOK)

<p align="center">
  <img src="docs/assets/benchmark-qwen4-local.png" width="100%" alt="Local Model Benchmark on Qwen4-35B-A3B (4-bit) on Apple M5 Pro: ScreenSpot-Pro 4K macOS 48.9% (44/90, 1.84s med) vs Freefall 2.2% (2/90, 4.04s med); OSWorld-G Full 564 35.1% (198/564, 310.5 ms p50) vs Freefall 9.2% (52/564, 806.2 ms p50); MacArena Stage A1 50.0% (5/10, 4.89s med) vs Freefall 30.0% (3/10, 14.90s med); Skydive Community Suite 65.5/100 vs Freefall 58.0/100.">
</p>

### 2. Frontier Cloud VLMs (`gpt-6.2-sol` & `claude-sonnet-5-5-low`)

<p align="center">
  <img src="docs/assets/benchmark-frontier.png" width="100%" alt="Frontier Model Benchmark across 4 macOS suites on Apple M5 Pro: Skydive Community Suite (gpt-6.2-sol) 97.9/100 (12/12, 100% pass) vs Freefall 82.2/100 (9/12); MacArena Stage A1 (gpt-6.2-sol) 80.0% (8/10, 24.95s median) vs Freefall 70.0% (7/10, 47.35s median); ScreenSpot-Pro 4K macOS (gpt-6.2-sol) 76.7% (69/90) vs Freefall 70.0% (63/90); OSWorld-G Stratified 100 (claude-sonnet-5-5-low) 83.0% overall and 87.8% grounding.">
</p>

<details>
<summary><b>Full benchmark table &amp; reproduction notes:</b> local 4-bit Qwen4 and frontier cloud VLMs</summary>

<table>
  <tr>
    <th align="left">Benchmark Suite</th>
    <th align="left">Model</th>
    <th align="center">Freefall (<code>38935eb</code>)</th>
    <th align="center">Linger-Skydive</th>
    <th align="left">Gain</th>
  </tr>
  <tr>
    <td><b>ScreenSpot-Pro</b> (90 4K Retina macOS tasks)</td>
    <td><code>Qwen4-35B-A3B</code> (4-bit)</td>
    <td align="center">2.2% (2/90 · 4.04s)</td>
    <td align="center"><b>48.9%</b> (44/90 · 1.84s)</td>
    <td><b>22× accuracy · 2.2× faster</b></td>
  </tr>
  <tr>
    <td><b>OSWorld-G</b> (Full 564 desktop tasks)</td>
    <td><code>Qwen4-35B-A3B</code> (4-bit)</td>
    <td align="center">9.2% (52/564 · 806.2 ms p50)</td>
    <td align="center"><b>35.1%</b> (198/564 · 310.5 ms p50)</td>
    <td><b>3.81× overall (5.45× grounding) · 2.6× faster</b></td>
  </tr>
  <tr>
    <td><b>MacArena Stage A1</b> (10 live stock macOS tasks)</td>
    <td><code>Qwen4-35B-A3B</code> (4-bit)</td>
    <td align="center">30.0% (3/10 · 14.90s med)</td>
    <td align="center"><b>50.0%</b> (5/10 · 4.89s med)</td>
    <td><b>1.67× pass rate · 3.0× faster</b></td>
  </tr>
  <tr>
    <td><b>Skydive Community Suite</b> (Live + Safety S01–S04)</td>
    <td><code>Qwen4-35B-A3B</code> (4-bit)</td>
    <td align="center">58.0 / 100 (30 idle fpm)</td>
    <td align="center"><b>65.5 / 100</b> (M1 10/10 · 0 idle fpm)</td>
    <td><b>+7.5 pts · 0.0 pt grid error</b></td>
  </tr>
  <tr>
    <td><b>Skydive Community Suite</b> (Live + Safety S01–S04)</td>
    <td><code>gpt-6.2-sol</code></td>
    <td align="center">82.2 / 100 (9/12)</td>
    <td align="center"><b>97.9 / 100</b> (<b>12/12 — 100%</b>)</td>
    <td><b>+15.7 pts · 100% task pass</b></td>
  </tr>
  <tr>
    <td><b>MacArena Stage A1</b> (10 live stock macOS tasks)</td>
    <td><code>gpt-6.2-sol</code></td>
    <td align="center">70.0% (7/10 · 47.35s med)</td>
    <td align="center"><b>80.0%</b> (8/10 · <b>24.95s</b> med)</td>
    <td><b>+10.0% · 1.90× faster · 0 regressions</b></td>
  </tr>
  <tr>
    <td><b>ScreenSpot-Pro</b> (90 4K Retina macOS tasks)</td>
    <td><code>gpt-6.2-sol</code></td>
    <td align="center">70.0% (63/90 · 6.49s)</td>
    <td align="center"><b>76.7%</b> (69/90 · 84.8% text · 6.04s)</td>
    <td><b>+6.7% overall · +8.4% icon</b></td>
  </tr>
  <tr>
    <td><b>OSWorld-G</b> (100 stratified tasks, <code>seed=42</code>)</td>
    <td><code>claude-sonnet-5-5-low</code></td>
    <td align="center">77.8% (49/63 paired non-429)</td>
    <td align="center"><b>83.0%</b> (83/100 · <b>87.8%</b> grounding)</td>
    <td><b>92.9% text · statistical tie at frontier scale</b></td>
  </tr>
</table>

**Reproduction notes:** All runs execute in a live macOS Aqua session with Screen Recording and Accessibility granted, `enableThinking: false` (`UD-Q4_K_XL` via Linger BYOK) for local Qwen4, and identical prompts across both harnesses. Safety gates `S01–S04` (Protected App, Confirm Gate FIFO, User Takeover `<170 ms`, and `Esc × 2` Killswitch) passed **4/4 (100%)** in every round.

</details>

👉 **Want to run Qwen4 + Skydive locally without manual setup?** Try it in **[Linger](https://github.com/simplexai-labs/linger)**.

## Quickstart

Choose the path that fits how you want to use `Linger-Skydive`:

|                          | **Option 1: Inside [Linger Desktop](https://github.com/simplexai-labs/linger/releases/latest)** _(Recommended)_              | **Option 2: Self-Host / Embed (`@open-skydive/core`)**                      |
| :----------------------- | :--------------------------------------------------------------------------------------------------------------------------- | :-------------------------------------------------------------------------- |
| **Setup time**           | **~1 minute** (pre-signed `.dmg`, zero compilation)                                                                          | ~5 minutes (`Node >= 22`, `pnpm`, Xcode / Swift toolchain)                  |
| **Local VLM & Voice**    | **Built in** — one-click [PolyStrata](https://github.com/simplexai-labs/PolyStrata) `Qwen4-35B-A3B` / BYOK + voice key reuse | Bring your own OpenAI-compatible VLM endpoint & STT/TTS adapters            |
| **Permissions & Safety** | Guided macOS permission cards, personal memory wiki & outbound approval cards                                                | Built-in UDS token auth, `SafetyGate` rules & headless CLI/SDK hooks        |
| **Best for**             | **Everyday macOS users** wanting an out-of-the-box local screen companion                                                    | **Agent developers** embedding Skydive into a custom desktop or CLI runtime |

### Option 1: Use in Linger Desktop (Recommended · 1-Minute Setup)

Skip compiling Swift, wiring sockets, or configuring model servers by hand. **[Linger Desktop](https://github.com/simplexai-labs/linger)** bundles `LingerSkydive.app`, [PolyStrata](https://github.com/simplexai-labs/PolyStrata) local inference, long-term personal memory, and outbound safety confirmation cards in one app:

1. **Download Linger for macOS (Apple silicon, macOS 14.0+):** grab `Linger-<version>-macos-arm64.dmg` from **[Linger Releases](https://github.com/simplexai-labs/linger/releases/latest)** (or follow the [Desktop install guide](https://docs.heylinger.com/install/desktop-app)).
2. **Pick your model:** open **Settings › Models** to install **Qwen4-35B-A3B** locally with one click (Hugging Face or ModelScope), or connect an existing endpoint via **BYOK**.
3. **Launch Skydive:** click **Skydive** in Linger's left sidebar (or press `Option+Space` anywhere) to grant Screen Recording / Accessibility once and start driving or coaching any macOS app.

### Option 2: Build from Source or Run Standalone

Requires **macOS 14+**, **Node.js `>= 22`**, `pnpm`, and Swift (`xcode-select --install`).

```bash
git clone https://github.com/simplexai-labs/linger-skydive.git
cd linger-skydive

pnpm install --frozen-lockfile
pnpm check

# Run the headless UDS + safety demo & environment check
pnpm open-skydive demo
pnpm open-skydive doctor

# Build and smoke-test the zero-dependency Swift macOS companion
swift test --package-path native/macos
swift build -c release --package-path native/macos
bash scripts/e2e-macos-smoke.sh
```

Start a standalone control server with any OpenAI-compatible vision model (such as local [PolyStrata](https://github.com/simplexai-labs/PolyStrata) `Qwen4-35B-A3B`):

```bash
pnpm open-skydive serve \
  --provider openai-compatible \
  --base-url http://127.0.0.1:18100/v1 \
  --model qwen4-35b-a3b \
  --mode drive \
  --print-token
```

#### Streamed Codex adapter

With a signed-in Codex CLI, stream low-latency multi-step turns over a persistent `codex app-server`:

```bash
pnpm open-skydive serve --provider codex-cli --model gpt-6.3-astra --mode drive
# Or use Sol explicitly:
pnpm open-skydive serve --provider codex-cli --model gpt-6.2-sol --mode drive
```

See [`docs/codex-adapter.md`](docs/codex-adapter.md) for streaming protocol & recovery details.

## Embed in Your App

Drop `@open-skydive/core` into any Node.js or Electron host — runtime code never reads `process.env` directly:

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

- **Syncing into a [Linger](https://github.com/simplexai-labs/linger) checkout** (for Linger contributors developing the embedded plugin):
  ```bash
  node scripts/sync-open-skydive.mjs --source /path/to/linger-skydive
  bash scripts/smoke-skydive.sh
  ```
- **Non-Node runtimes (Python, Go, Rust):** connect directly to `control.sock` using the JSON + 13-byte binary media protocol in [`packages/core/src/protocol/`](packages/core/src/protocol/).

## Architecture & Layout

<p align="center">
  <img src="docs/assets/open-skydive-overview.png" width="100%" alt="Linger-Skydive architecture: TypeScript @open-skydive/core host (PlannerLoop, SafetyGate, Voice Input Closure, Multi-Provider VLM) connected over an authenticated 0700 Unix domain socket control.sock to the zero-dependency Swift macOS 14+ companion (TileBudgetScaler, Sanitized AX & Privacy, Reverse Virtual Focus, 3-Channel Shared Control) across Dry-Run, Background, Drive, and Guide modes.">
</p>

```text
linger-skydive/
├── packages/core/     # @open-skydive/core (protocol, planner, ROI grounding, safety, voice, model adapters)
├── packages/cli/      # open-skydive CLI (demo, doctor, serve)
├── native/macos/      # Zero-dependency Swift macOS 14+ companion & Liquid Glass overlay
├── docs/              # Architecture assets & streamed Codex adapter protocol (codex-adapter.md)
└── tests/             # Unit, safety, ROI grounding, streaming, and acoustic echo-gate tests
```

## Ecosystem & Related Projects

- **[Linger](https://github.com/simplexai-labs/linger):** Open-source personal agent with a Claude-class local brain, personal wiki & memory (`95%` on LoCoMo), proactive follow-ups, and built-in `Linger-Skydive`.
- **[PolyStrata](https://github.com/simplexai-labs/PolyStrata):** High-speed local MoE inference engine with GPU expert caching, BasinKV long-context offload, and native Apple Silicon Metal support for `Qwen4-35B-A3B` and `Inkling 2 Mini`.
- **[Linger Documentation](https://docs.heylinger.com/):** Install guides, hardware tier benchmarks, and local runtime setup.

## Community & Contact

- [GitHub Issues](https://github.com/simplexai-labs/linger-skydive/issues): report reproducible Skydive engine or macOS overlay bugs. For full Linger Desktop questions, open an issue in [`simplexai-labs/linger`](https://github.com/simplexai-labs/linger/issues).
- [Discord](https://discord.gg/bmgnw6pdZ7) & [@HeyLingerAI](https://x.com/HeyLingerAI): join the community and follow new local VLM & desktop agent releases.
- [Email](mailto:tonyzhang@simplexai.com): write to `tonyzhang@simplexai.com` for partnerships or anything that does not fit an issue.

## Star History

<a href="https://www.star-history.com/#simplexai-labs/linger&amp;simplexai-labs/linger-skydive&amp;type=date&amp;legend=top-left">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://api.star-history.com/svg?repos=simplexai-labs%2Flinger,simplexai-labs%2Flinger-skydive&amp;type=date&amp;theme=dark&amp;legend=top-left" />
    <source media="(prefers-color-scheme: light)" srcset="https://api.star-history.com/svg?repos=simplexai-labs%2Flinger,simplexai-labs%2Flinger-skydive&amp;type=date&amp;legend=top-left" />
    <img alt="Star History Chart" src="https://api.star-history.com/svg?repos=simplexai-labs%2Flinger,simplexai-labs%2Flinger-skydive&amp;type=date&amp;legend=top-left" />
  </picture>
</a>

## License

- **`Linger-Skydive` (`this repository` — `@open-skydive/core`, `@open-skydive/cli`, and `native/macos`):** permissively licensed under the **[MIT License](LICENSE)**, so you can freely embed it into open-source or commercial agent runtimes.
- **[Linger](https://github.com/simplexai-labs/linger) (host desktop application & TeamHub platform):** licensed separately under the **[Linger Open Source License](https://github.com/simplexai-labs/linger/blob/main/LICENSE)** (based on Apache 2.0 with hosted-service and frontend-branding conditions).
