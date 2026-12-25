# Text-only candidate scoring

The experimental `pnpm logits` command runs a separate PolyStrata #1025 classifier. It leaves the standalone Fast and Slow models unchanged. It has no connection to the microphone, screen, accessibility tree or desktop executor. A high score alone cannot authorize a click.

## Run

Build with `pnpm build`. The optional local deployment must provide `~/.local/share/polystrata-1025-4fc2c354/skydive-logits.mjs` and its companion files. The helper manages the private key, SSH tunnel, startup and calibration. The standalone process can also load it with the explicit --jev flag. Use synthetic text since the classifier receives the state, instructions and candidates.

```sh
# Score the calendar correction from the helper's example.json
pnpm logits
pnpm logits --preset voice --goal '先打开日历，算了'
pnpm logits --preset scroll --goal '往上滚一点' --goal '往下滚半页'
pnpm logits --preset actions --goal '点周视图' --goal '点一下设置'
pnpm --silent logits --preset actions --no-cache --goal '点周视图'
```

`actions` describes a fixed synthetic calendar with day, week, month and today buttons, two scroll directions, wait and plan. `scroll` classifies direction only. Neither preset determines coordinates, scroll distance or a stopping condition.

## Custom choices

Use `pnpm logits --task task.json` with a single text question. The helper's `questions.next` file format also works. Other top-level fields, such as connection settings, are ignored.

```json
{
  "state": { "app": "Calendar", "goal": "Switch to the week view" },
  "instructions": "Select one unambiguous button or defer.",
  "criteria": {
    "defer": "No unique match, incomplete request or more steps required",
    "week": "Week view",
    "month": "Month view"
  }
}
```

Repeat `--goal` to replace the sample goal and score several texts in order. The command prepares the fixed prefix once with an empty goal. Use `--no-cache` to skip preparation and reuse. `--timeout-ms` limits each classifier request (default 10000 ms). The helper starts the server separately. Errors end the experiment without retries or fallback to chat.

## Read the output

- Each entry in `results` corresponds to one goal in input order. The CLI omits the supplied text. Candidate labels are printed.
- With 2–9 choices, `score_type` is `raw_logits`. With 10–16, the same `logits` field holds two-step joint log scores (`trie_log_scores`). Use the calibrated `probabilities` directly. They cover only the given choices.
- `elapsed_ms` includes the helper request and response. It excludes server startup, prefix preparation, UI observation and execution. Compare `cache_n` with `stable_prefix_tokens` to check reuse.
- The CLI module also exports `openLogitsExperiment(task)`. Call the returned `score(goal, signal)` with an AbortSignal to discard stale revisions. Open a new experiment when the controls, order or instructions change.

## Optional macOS object selection in standalone

After building both packages and the matching companion, enable the experimental path explicitly. Use one standalone instance at a time.

```sh
pnpm build
bash scripts/package-macos-app.sh --profile linger --out native/macos/.build/staged-darwin-arm64 --verify
pnpm standalone --jev --launch native/macos/.build/staged-darwin-arm64/LingerSkydive.app
```

Use `--start-hidden` to start the companion without opening the capsule or starting the microphone. The normal launcher shortcut remains active. Omit `--jev` to use the original loop. The flag is per process. It keeps your existing Fast and Slow configuration. With this flag, **drive mode can perform real actions**. The separate classifier receives eligible short navigation requests, a generic app category, masked effect questions and fixed action descriptions via the configured helper. It receives no screenshots, coordinates, arbitrary AX labels, field values or audio. Fast and Slow retain their existing inputs. During a navigation partial, only the prefix can be prepared with an empty goal. Existing speculative app-launch guards still apply.

1. On a final task the host checks the foreground process, active display, current frame, AX table and privacy state. If the companion suppressed an unchanged tree, the host requests a repeat AX scan for that frame and waits up to 80 ms for ordinary requests or 240 ms for potential navigation. Speech partials can prepare that scan without sending an action. Guide mode, custom system instructions, and incomplete observations bypass the shortcut. A screenshot covers the full active display. Convert global AX points relative to that display’s origin, including negative origins. For navigation on multi-display setups, require a unique containing AX window. For page requests on another display, a unique visible browser may be brought to the front. If already focused on the other display, only switch capture. Require the expected foreground app and display and rebind from the fresh full-size view before acting. Display metadata can identify a destination, but a click needs fresh evidence on that display.
2. Simple catalog app opens, explicit single scrolls in one pane and explicit selections of unique pressable tabs use local evidence. The existing navigation vocabulary still supplies aliases for known controls and safe descriptions for semantic matching. For eligible paraphrases a single question combines routing and selection. It includes wait, plan and up to seven concrete candidates. Require a calibrated probability of at least 0.9 and the same button on a permuted second pass. The two calls share a 500 ms deadline. A missing helper, a timeout, a compound task, an unsupported control or insufficient evidence before dispatch leaves the task to the original Fast and Slow path.
3. A navigation command goes through the normal command queue, lease and executor. A bound click cannot retry as a raw coordinate click. The native companion exposes otherwise unnamed scroll areas and numeric scroll and tab state only for the opt-in session.
4. A single successful dispatch can finish in smart mode when the same surface reports a newly selected target or a scrollbar change in the requested direction. Unverified actions go to Slow for visual review before any further step. A successful standalone application launch uses the existing receipt rule.

Look for `skydive.jev.ready`, `skydive.live.cascade` and `skydive.live.cascade_check` in standalone logs. The last two describe the selected stage and whether the host verified the effect or asked Slow to inspect it. If the isolated server is unavailable, local rules and the original models still work.


### Effect and target resolution

A target can be visible without being actionable. The live host joins the sanitized accessibility (AX) snapshot and available visual labels for the same display, frame, and process. The same object can supply an overlay rectangle or a verified control handle. Literal names are resolved locally. A spatial qualifier can distinguish separated names with the same owner. A named application needs a matching frontmost app and containing window. Unresolved collisions ask the user. Missing evidence normally goes to Fast and Slow.

For a missing literal annotation, the signed companion can run a short-lived `--lookup-screen-text` Vision request on the existing frame over local pipes. Only matching normalized rectangles return to the host. Adjacent words in a line are excluded when Vision supplies a range box. OCR never authorizes a press. If the browser AX route is unavailable, a unique matching text box on the working tile can guide Fast. A conflicting or stale Fast click is blocked. A display switch by Fast can trigger one fresh lookup on the destination. A direct annotation request restricts subsequent Fast retries to non-GUI commands. User takeover and cancellation remain available. A successful overlay dispatch indicates a drawing request was sent. It does not confirm that the pixels were visible.

For an indirect reference to a unique label, the host can replace the label with a placeholder and score the remaining operator language. A separate binary intent check can approve indirect navigation only for an already matched, actionable target with calibrated confidence of at least 0.90. An explicit selection of an enabled AX tab uses local role, action, and snapshot checks. The runtime keeps the original Fast / Slow configuration and uses it for unsupported tasks. The diagnostic stages include `mark-ax`, `mark-ocr`, `jev-mark`, `clarify`, and `fallback`. No screen text is included in these stage names.

### Browser navigation and verification

The host matches accessible link labels, search fields and visible image rows locally. It can focus an accessible search field without typing. It sorts non-overlapping image tiles in visual order and binds each press to an image or its unique enclosing link. Incomplete snapshots, overlapping windows and missing handles cannot authorize a direct press. Reference-only requests without an action remain with the regular planner.

To open a provider URL directly the host requires a browser, an identifiable search field and matching window and link evidence for Google, Bing or DuckDuckGo. Only the fixed HTTPS search endpoint for that provider receives the encoded query. The browser opens via the existing system handler. The host verifies the new query in the same window. Other requests can use the focused editor capabilities below or fall back to Fast and Slow.

### Editor actions

An explicit value request carries the desired text and whether the user asked for submission. Each fresh observation can authorize one action. A browser with a unique address field can open a fresh editor for a lookup when the scope is clear. A verified empty editor can accept the requested value. Ordinary text entry ends after exact readback. Only a lookup with the exact value in the native address field can use Enter. The host checks the resulting title and HTTPS query. If navigation is slow, a read-only Slow review can inspect the new page. It cannot resubmit.

The native companion checks `input_focus` against the live editor and owner at delivery. Its supported targets currently include the Chrome and Safari address fields and specific item editors in Notes, Reminders and Calendar. A page field with a similar name cannot supply that native proof. Missing focus, an incomplete tree or a window change can prevent the shortcut. Watch for `focus`, `insert`, `commit` and `input_unconfirmed` in the log.

### Feedback across planning steps

An unconfirmed keystroke, insertion, drag or scroll triggers reflection. Repeating the same unconfirmed operation can pause the task. Key and mouse releases remain available. During one task the loop remembers up to eight recent click attempts through display changes and Slow reviews. Near-identical clicks on an unchanged surface are deferred. If a replan repeats an ineffective click, the host pauses. A successful receipt alone cannot verify a browser destination. Watch for \`peek\`, \`search\`, \`jev-ax\`, \`skydive.live.click_no_progress\` and \`skydive.live.navigation_unconfirmed\`. The fallback record includes AX availability and the active display ID. The model settings, ledger and context thresholds are unchanged.


If the actuator lease is lost after the executor's own retry, pause the task. Release held inputs with the native cleanup-only payload, without capture timestamps. Wait for its acknowledgement before clearing outstanding input reservations. A human takeover still interrupts execution.

### Voice submission and search continuation

After filtering echoes and ambient acknowledgments locally, the host routes final speech to one of three outcomes. `WAIT` holds an incomplete request or asks the speaker to clarify. `ACT` submits the request or updates the current desktop task. `STOP` cancels work and clears the pending continuation. An explicit stop or takeover is handled locally. The optional classifier only handles ambiguous continuations with a bounded vocabulary. An action still goes through the executor’s checks.

In hands-free Drive mode, a spoken search command without a query can wait for the next utterance. The speaker must start within 1.2 seconds and the final transcript must arrive within 4 seconds of that onset. The app, display and session must still match. Only a final query is joined. A typed request, a stop, user takeover or privacy hold cancels the continuation. Complete queries do not wait. The diagnostic event `skydive.live.voice_search_joined` records the timing without the query. ASR spelling is preserved.

### Capture recovery on macOS

On wake or unlock, the companion requests a new frame. After 550 ms it can replace an unresponsive stream if the same capture generation is still active and capture remains permitted. If the host sees an initial frame older than 1.5 seconds, it requests a fresh companion frame before planning. When the refresh times out, the task stops. Recovery after a stale action receipt does not automatically replay the action.

### Bounded autonomous control on macOS

Use Drive with `--jev`. Focus the running playfield and say or type `自己玩` or `开始玩`. Use `听我指挥` for directed movement, `往上走` for a direction, `继续自己玩` to hand control back and `停` to stop. Speech requires the microphone to be active. For an unattended test start, append `--start-hidden --autoplay-pid <foreground-pid>` to the standalone launch command. This flag performs real keyboard input. It requests one turn after authentication and leaves the microphone off when paired with `--start-hidden`. A PID identifies an application. Check the active tab before starting.

After an `ACT`, explicit gestures use local direction and key mappings. For colloquial phrasing, the host restricts the available actions to the authority supported by the speaker’s words. JEV receives only a closed set of terms for delegation, direction and selection. It can decline an unclear request. Unknown objects and quoted instructions stay outside this classifier. An unavailable or inconclusive score falls back to Fast and Slow with a constrained response. A one-off selection does not grant continuous control.

Control binds to a fresh foreground window, capture generation and display. If capture advances during AX inspection, the original window can identify the target for one retry on a newer frame. Missing identity, a changed target, a focused editor or protected input prevents dispatch. A spoken direction can steer an ongoing run without renewing its 90-second or 100-action limit. A takeover yields to the user. A paused turn needs an explicit instruction to continue.

When explicitly asked to start, the host can click a single free session entry button. Two visual observations must agree on the label and location. The local image region and current window must still match, and the host must observe a changed view and verify the next scene before moving. It cannot automatically restart after an end screen. An ordinary menu, uncertain choice or missing feedback can pause the turn.

The visual models choose short movements and evaluate free, numbered, in-session choices. Two observations must agree on the options. The host checks for a changed menu before consecutive selections. If a verification response is missing or malformed, Slow can examine one newer frame. A conflicting foreground cannot be overridden. A directed selection yields after its effect is checked. An ongoing autonomous goal continues from the new observation, with the same budget and target binding. The diagnostic events `skydive.live.control_handoff`, `skydive.live.control_rebind`, `skydive.live.control_decision`, `skydive.live.control_effect` and `skydive.live.control_paused` record the route, binding check, proposed action, observed motion and pause reason.
