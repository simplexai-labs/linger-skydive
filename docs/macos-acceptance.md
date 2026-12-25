# Run and verify the macOS companion

The companion uses the repository's model adapters, speech pipeline and local control socket.
The desktop profile adds a separate settings connection. Neither profile needs a private Skydive server.

## Run from source

Use macOS 14 or newer and an installed Swift toolchain. Use Node 22.13 or newer with built-in SQLite.
From the checkout, run the following commands.

```sh
pnpm install --frozen-lockfile
pnpm build
bash scripts/package-macos-app.sh --profile standalone --out native/macos/.build/staged --verify
pnpm linger-skydive serve \
  --provider codex-cli --model gpt-6.3-astra --mode guide \
  --launcher-shortcut Command+Shift+Space \
  --launch native/macos/.build/staged/LingerSkydiveOverlay.app
```

Use an existing signed-in Codex CLI session. See [the adapter guide](codex-adapter.md) for configuration.
For a local vision model, use the provider, URL and model name in the [quickstart](../README.md#option-2-run-standalone-from-source).
Use `--vision` for a vision-capable OpenAI-compatible endpoint.
The standalone profile uses system dictation. The desktop acceptance profile also supports local live voice.

- `--launch` starts a companion, passes the control token through a pipe and reports readiness after authentication.
- Omit `--launch` for a server managed by another host. Set `SKYDIVE_SETTINGS_ENABLED=1` to enable the separate settings socket in that configuration.
- `--launcher-shortcut` overrides `SKYDIVE_LAUNCHER_SHORTCUT`. The default is Option+Space. Use distinct shortcuts when comparing two clients.
- By default, the CLI restores tasks and pending actions from `~/Library/Application Support/LingerSkydive/skydive-account/`.
- Set `SKYDIVE_STORAGE_PATH` to a private directory to use another profile. Keep the same override to reopen a previous directory such as `LingerSkydive/local`.
- Set `SKYDIVE_STORAGE_PATH=:memory:` or an explicit empty value to keep session data in memory for this process only.
- Use `--review-pending` with the same directory if an earlier action has an unknown result. Check the target application before answering yes or no.
- Ctrl+C shuts down the host and the companion it launched.

## Check the interaction

1. Open the guide. Check Screen Recording and Accessibility permissions. Check Microphone and Speech Recognition before using system dictation.
2. Use the configured shortcut to open the editor. Enter text, try Shift+Return for another line and submit with Return.
3. Use Command+Return to reopen the editor after completion. Check draft retention, input methods and focus in the target window.
4. Use guide mode to locate a label. For actions, restart in drive mode with a local practice window in front.
5. Move the mouse during an action. Verify that the agent yields and observes the target again.
6. Press Escape twice within one second to stop. Command+Shift+Period also stops the session when available.
7. A timed review can end without a click. A sensitive action needs a separate confirmation. Cancel with Escape and check the actual control state.

## Verify the build

```sh
VITEST_MAX_WORKERS=1 pnpm check
pnpm exec tsc -p tsconfig.json --noEmit
pnpm exec eslint --max-warnings=0 scripts/preview
node --test scripts/preview/local-runtime.test.mjs
swift test --package-path native/macos --jobs 2
bash scripts/e2e-macos-smoke.sh
```

The last command needs an unlocked test desktop. Use `--expect-locked` only for the lock-screen interruption and capture checks.
Set `SKYDIVE_SNAPSHOT_DIR` to a new private directory to exercise the opt-in AppKit tests during `swift test`.
On an isolated desktop, set `SKYDIVE_TEST_HOT_KEYS=1` to test Carbon conflict recovery.
The test briefly registers Control+Option+Shift+Command with F10 and F11. It sends events only to the test process.
Offscreen rendering cannot establish compositor timing, real focus routing or microphone quality.

The AppKit privacy test uses a real secure text field inside a hidden panel.
It compares two different synthetic values before and after masking. Only the masked image and public control names are exported.
With the same `SKYDIVE_SNAPSHOT_DIR`, run `node scripts/preview/check-private-input.mjs` in the lab described below.
Add `--local` to exercise the local vision adapter. The test sends a synthetic marker during a privacy hold.
It checks the adapter boundary, history, logs, outgoing messages, stale frames and temporary storage before and after shutdown.
The input table uses the control's AppKit accessibility role. Cross-process accessibility and screen capture require the foreground check.

## Isolated desktop acceptance build

The preview is a local integration fixture. It requires an existing compatible Linger desktop build and local model files.
The public standalone build works without that fixture.

Run `bash scripts/package-macos-app.sh --profile preview --out "$LAB/staged" --verify` from the checkout.
Use a dedicated lab directory with the following inputs.

- An independent copy named `Linger Codex.app`, with the original Linger 0.2.3 main module preserved as `host-baseline.mjs`.
- Built `packages/core/dist` copied to `core`, with ES module resolution enabled, and a copy of `scripts/preview`.
- For local inference, private `speech-eval/home` and `speech-eval/models` directories matching [the test runtime](../scripts/preview/local-runtime.mjs).
- For adapter checks, two generated target images from `swift scripts/preview/targets.swift` and a private `evidence` directory.

Run `node scripts/preview/stage.mjs` inside the lab. It verifies the pinned host digest and signs the independent copy.
It replaces the embedded companion and integration files in that copy. Keep the installed app and the source checkout separate.
Launch the copy and choose a practice group from its Skydive menu.
Each preview profile uses its own `skydive-account/` directory under its Electron user data directory.
The first launch moves the whole legacy `memory/local/` directory into place. If both directories contain data, startup stops and preserves both.
Only the interactive preview accepts an external `SKYDIVE_STORAGE_PATH` directory.
Verification and timed practice use separate profiles, with a fresh directory for each acceptance run.

For offline practice, issue the following commands from the lab.

```sh
export PRACTICE_APP=staged/FixtureApp.app/Contents/MacOS/FixtureApp
node scripts/preview/check-cases.mjs --input-text --elements
node scripts/preview/check-cases.mjs --input-text --elements --alternate --local
node scripts/preview/check-cases.mjs --input-text --compact --alternate --local
node scripts/preview/check-cases.mjs --input-audio --elements --local read mark
```

Each run uses a new temporary store. The recall case restarts the engine with the prior store and changes the visible code.
The practice view uses native capture dimensions and JPEG quality. It handles commands only inside the fixture.
`--elements` supplies a control table directly from that view. Omitting it tests screenshot-only localization.
`--input-audio` feeds generated speech through the live input protocol without using a physical microphone.
Use Astra only with test content intended for the selected model service.

### Signed foreground acceptance

Use a private lab directory on an unlocked, single-screen test Mac.
Set `SKYDIVE_LAB` to its real absolute path and `SKYDIVE_SIGN_IDENTITY` to the fixed certificate fingerprint before packaging or staging.
Keep the signing key in its own keychain. The runner checks the exact certificate, signed bundles and staged content.
Copy `scripts/m5-acceptance.sh` alongside the preview sources. Grant Screen Recording and Accessibility to the staged GUI only.
Resolve any system consent dialog yourself. The runner never grants permissions or dismisses alerts.

```sh
cd "$SKYDIVE_LAB"
bash scripts/m5-acceptance.sh
bash scripts/m5-acceptance.sh --replies
bash scripts/m5-acceptance.sh --live calc
bash scripts/m5-acceptance.sh --live web
```

The default run checks Terra Low and Qwen4 in normalized coordinates.
Set `SKYDIVE_BACKEND` to `terra` or `qwen4` for a single backend.
Each complete run needs nine passing cases and a denied simulated payment with zero clicks.
Use `--pointer drag timed` or `--text-only pay` to diagnose one group. Subsets never count as full runs.

Start Chrome beforehand and leave Calculator closed. Each live trial uses a new window.
For `--live tiles` and `--live chess`, inspect the initial screenshot named by the runner.
Only when the correct board is ready, write its SHA-256 hex digest into that run's `board-ready` file within 60 seconds.
Review the before and after images with the corresponding receipts.
An `observed` entry records the interaction and still requires this review.
If ownership becomes uncertain, retain the window and record the failure.
Keep screenshots and `evidence/<run>/summary.jsonl` private.

For a lab with approved SSH forwarding, bind only private Unix sockets in the lab directory.
Set `SKYDIVE_QWEN_SSH=1` for `qwen4.sock` forwarded to the model host's loopback service.
Set `SKYDIVE_TERRA_SSH=1` for `terra.sock` forwarded to the Mac with the existing Codex login.
The following snippet starts the latter endpoint from a built checkout on that Mac.
Set `SKYDIVE_SOCKET_DIR` to a fresh private directory owned by the current user.

```sh
umask 077
node --input-type=module <<'JS'
import { getSharedCodexAppServer, closeAllCodexAppServers } from "./packages/core/dist/index.js";
import { serveTerra } from "./scripts/preview/terra-practice.mjs";
const client = await getSharedCodexAppServer("codex");
const server = serveTerra(process.env.SKYDIVE_SOCKET_DIR, client);
const stop = () => {
  server.close();
  server.closeAllConnections();
  closeAllCodexAppServers();
};
process.once("SIGTERM", stop);
process.once("SIGINT", stop);
JS
```

The endpoint accepts only pinned model requests with text and optional inline JPEG inputs.
Keep the CLI login on the original Mac. Never forward the general Codex app server.
Close the forwarding sessions and stop the helper after the trial.
A forwarded run cannot validate the direct client connection.

### Reproduce a speech correction

Use the same lab, fixture and service versions for both runs. Store generated samples in a new private evidence directory.

```sh
node scripts/preview/check-cases.mjs --input-audio --local --elements --save-audio --correct-entry fill
node scripts/preview/check-cases.mjs --input-audio --elements --reuse-audio --correct-entry fill
```

The first command creates an exclusive file. Use `--reuse-audio` for all subsequent runs with that speaker and request.
The two records must have matching sample digests and speech event arrays.
Run both commands with `--alternate --conversational` for the second recording.
Use `--spelling` or `--english` in place of `--correct-entry` to measure those different utterances separately.
Use `--spoken-correction` instead of `--correct-entry` to spell the name after a misrecognition in the same live microphone session.
For `--reuse-audio`, record the initial request and the spelling request with the same speaker first.

An incorrect first write keeps a failing exit status even after successful correction.
The optional correction uses the same nonempty field and the same engine. Check its own result and the change in save count.
Missing fields, skipped corrections, partial text and late writes after a save are separate outcomes.

For an already populated field, run `--input-text --elements fill --edit=append`.
Repeat with `--edit=suffix`, `--edit=spelling` and `--edit=replace`.
Each run initializes the practice field before connecting the planner and checks the entire saved value.
Appending and changing a suffix must retain the original name.

### Compare the foreground clients

For the paired foreground check, start a fresh practice window for each client and each action.
Record both client versions, first dispatch, any incorrect actions, actual control counters and completion separately.
The allowlisted probe in [paired-ui.swift](../scripts/preview/paired-ui.swift) refuses capture while locked.
A successful offline check does not establish equivalence with another running client.

Build the probe and run it from the lab directory. Start only the intended client and the practice board for each trial.

```sh
swiftc -parse-as-library -j 1 -O scripts/preview/paired-ui.swift -o pair-ui
./pair-ui status
open -n staged/FixtureApp.app --args --practice --log "$PWD/evidence/board-preview-read.jsonl" --auto-close-seconds 150
./pair-ui controls practice
```

Verify a single unlocked display with the board in front. Check that the client has no ongoing task or unrelated draft.
Run one command at a time and inspect the result before continuing.

```sh
./pair-ui shortcut preview
./pair-ui controls preview
./pair-ui enter preview read
./pair-ui snapshot preview read-draft
./pair-ui submit preview read
./pair-ui controls preview
./pair-ui snapshot preview read-result
```

Use `official` in place of `preview` with a fresh board and a separate log.
The default shortcuts are Option+Space for the reference client and Command+Shift+Space for the preview.
Use `submit-reopen` to test Command+Return, or `cancel` to send Escape.
The probe has no command to approve actions. Its status and control summaries omit draft contents.
Snapshots include only the board and the selected client windows. Keep them local.
If the configuration or editor cannot be verified, the probe stops. Dispatch alone cannot prove a successful action.

