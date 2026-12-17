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

### Running the streamed Codex adapter

With a signed-in Codex CLI that lists the model, start the server with
`pnpm open-skydive serve --provider codex-cli --model gpt-6.3-astra --mode drive`.
Select `gpt-6.2-sol` explicitly to use the same path with Sol.
The app server must return the requested model. The adapter keeps the
configured service tier and never requests priority.
Connect the macOS companion as in the embedding example. Authentication or
opening the launcher prepares an empty, ephemeral thread. If the engine
starts with one of these models explicitly enabled and no custom instructions, it can
begin this handshake at server startup. The command-only thread skips skill
instructions and uses the selected reasoning effort during preparation.
A task sends its observations only after submission. The adapter uses low
effort by default.
It forwards final-answer text deltas to the line parser, skips commentary,
and retains context between observations within that task. Cancelling,
changing the adapter or finishing discards that thread. Direct callers of
`planStream` should supply one task AbortSignal and call `release(signal)`
when finished. The planner also includes the task signal on its input so
instrumentation that forwards just the input preserves streaming and
cancellation. Calls without either signal retain the one-turn tool adapter.
With vision, the streaming adapter allows up to 16 observations for a
drive or background task, including final verification. An explicit
`maxTurns` wins. The default 60-second deadline and interruption,
repetition and safety checks still apply.

The model receives a measured scroll distance per row for uniform columns in
drive mode. It selects the distance and checks the new screen before acting.
For an explicit, bounded request to match successive choices to a changing
heading, the model may delegate one sequence in drive mode with receipts.
A named menu path can also use this mechanism. The companion must advertise
`can_verify_choice` on the frame. Older companions keep ordinary single-turn
planning.
This lets the Mac re-read the screen between actions without another model
request for each choice. The sequence counts toward the observation limit
and reserves a final model check. At most 12 presses can be requested.

- `follow #S #B N` binds a visible heading or static label `#S` to the
  button `#B` it names. The companion checks the live label, button and
  hit target again after moving the pointer.
- `follow X Y "heading" "tile" N` binds the exact text and screenshot
  position on a web drawing surface with no exposed controls. The companion
  uses Apple Vision to read that area locally without cursor pixels.
  During the first decision it can prepare text locally. An explicit
  read still captures the surface again and reuses the result only for
  an identical owner, display, geometry, pixel format and full crop hash.
  A new planning frame or privacy suppression clears the prepared result.
  Recognized text stays out of the model prompt and telemetry.
- `path #B "next label" "last label"` follows up to five user-named
  destinations in order. Every label, including the first button, must be
  present verbatim in the request. A single-column menu must have one
  heading, no form, no separate message in the menu and unique enabled
  buttons. On each subsequent screen the heading must equal the last
  selection and the next destination must be newly visible.
- Each press requires fresh evidence from the same window, with a
  different, unambiguous match. Repeated choices require a stable group.
  A stale heading or partial button update can trigger a bounded rescan,
  never an input on that evidence. An unexpected change returns control to
  the model. Only an explicit rejection of superseded pixels before mouse-down
  allows one fresh check of the same choice. An uncertain receipt stops execution.

Ordinary actions use the image geometry and accessibility table the model saw.
The optional `ax_table_id` on a thinking label keeps that table in the
bounded native cache. The optional `frame_seq` on the same label pins
a low-resolution brightness grid in memory. Before a coordinate click,
the companion compares the target area with its latest sampled image.
For ordinary foreground coordinates, it also samples a local cursor-free
still after hover and before mouse-down. The still never goes to the
model or advances the frame sequence. A timeout, large local contrast
change or missing pinned observation asks the planner to look again. This is a heuristic for canvases without native
controls. It cannot identify every moving target or color change.
Changing a control or its owner can also invalidate an action before input.
If a visible button disappears or is replaced before
the first output, the streaming adapter can abandon that observation and
replan from fresh pixels once per task. The retry counts toward the turn
limit. Text-only changes outside the controls do not trigger it.

On a single web drawing surface with no exposed controls, the first
planning notice can include `prepare_labels`. It also scopes a comparison
of the live brightness grid with the pinned observation. Sparse, separated
brightening and darkening can mark `replaced_surface_seq`. This signal
only invalidates the old observation. It supplies no click coordinates.
It can miss subtle changes and may react to unrelated animation.

Before any output, one such change may continue the same Codex turn via
`turn/steer`. This requires the same canvas, a fresh accessibility scan
and enough steps for recovery and verification. The update contains one
image. The host waits for that exact image in a completed user item and
a distinct final answer. Acknowledgement alone never enables input.
Only one plain coordinate click inside the canvas is eligible. The host
checks the owner again before dispatch. A rejected update or unsuitable
command returns to planning with the latest frame. Missing evidence,
inconsistent identities and failed turns stop the task. A later change
still goes through the ordinary click checks. Older companions omit this
signal and keep the ordinary observation path.

Before foreground pointer input the companion checks whether the capsule
covers the target. It moves the capsule aside temporarily, preserving its
anchor. It stays displaced during takeover and after completion until
the next submission, drag, new anchor or dismissal. An open composer,
confirmation or user drag takes precedence.
Background commands leave the capsule in place.

A visual task in drive or background mode needs a later observation to
confirm completion. After the last native receipt the planner waits for a
fresh frame, asks for a refresh on timeout, and stops if none arrives.
An inspection alone can replace the next image with a higher-resolution
capture. A mixed batch still needs a post-action image. A missing background
target stops input and clears observations. Reactivate its window to resume.

Only session creation and settings can change mode. Submit again if the
mode changed while sending a prompt. With command receipts enabled, typing
uses a complete command. For single-line accessibility value edits, the
companion reads back the field before advancing. An unconfirmed write
(`effect_unknown`), an ambiguous accessibility action or a lost receipt
stops the task without replay. Check the field before submitting again.
Optional `skydive.turn_finished`
diagnostics include input preparation, output gaps, replaced frames,
native queue and execution times, and post-action capture latency. Each
step identifies its `source` as `model`, `instant` or `follow`. Count
the latter as local decisions. A label read included in a post-action frame
contributes to the previous step's `settle_ms`.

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
