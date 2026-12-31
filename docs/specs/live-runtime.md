# Live Runtime — Behavioral Specification (v1)

Status: authoritative spec for the new Skydive streaming main loop. Linear: WHI-1870.

This document is a **behavioral specification only** (inputs, outputs, timing,
parameters, acceptance cases). It intentionally contains no implementation.
Implementers must build from this spec plus the reusable modules already in
this repository.

---

## 0. Clean-room rules (mandatory for every implementer)

1. Never open, list, grep, or read anything under
   `/Users/binjunwen/Desktop/sky-dive/` (in particular `oss-refs/`). Do not
   search the web for third-party open-source desktop-agent implementations
   of this design. Only this spec, this repository, the `linger` repository,
   and public vendor API documentation (OpenAI / xAI / Gemini / vLLM) are
   allowed inputs.
2. All prompt text, identifiers, comments, log keys and file names are
   written fresh. Do not introduce third-party product names. `pnpm check:brand`
   must report 0 violations.
3. Do not reproduce names of closed-source products' internals. Use only the
   vocabulary in this spec (Fast gear, Slow gear, Live loop, Ledger, Trigger
   router, Companion executor, Live host).

---

## 1. Goal and non-goals

Goal: replace the turn-based planner (`engine/planner-loop.ts`) and the
monolithic `engine/skydive-engine.ts` with a **streaming dual-gear live loop**:

- voice and screen frames continuously flow into **one append-only
  conversation** (stable prefix → server-side KV/prefix cache reuse);
- the **Fast gear** runs with thinking disabled and **executes each action line
  the moment it is streamed**;
- the **Slow gear** runs with low thinking to verify, plan the next burst, and
  run read-only tools (history recall, shell probe);
- screen changes automatically trigger the next turn (silent screen watch);
- partial transcripts trigger speculative safe actions before the user finishes;
- while the Slow gear thinks, trajectory frames keep being recorded;
- after an action the loop waits for a **monotonically fresh** frame.

There are **no feature flags, settings toggles or tuning-profile switches**
that select between old and new behaviour. The live loop is the only engine.
Old options (`enableDualGearInMainLoop`, `unrestrictedExecution`,
`disableDefaultOptimizations`, rollback flag sets, AX/ROI "modes", etc.) are not
carried over. Parameters in §3 are constants (a constructor may accept
overrides **for tests only**; desktop never passes them).

Non-goals: Android, Linux desktop; changing the Swift companion or the Windows
helper; changing the UDS wire protocol.

---

## 2. Package layout

New code lives in `packages/core/src/live/` (inside `@linger-skydive/core` so the
existing `linger` sync pipeline `scripts/sync-linger-skydive.mjs` carries it with
no new package plumbing). Exported from `packages/core/src/index.ts` as
`live/*`.

| Module (file)                | Responsibility                                                                                         |
| ---------------------------- | ------------------------------------------------------------------------------------------------------ |
| `live/params.ts`             | Frozen constants of §3. Re-export from `engine/full-duplex-tuning.ts` values (single source of truth). |
| `live/ledger.ts`             | Append-only conversation memory (§4). May wrap/extend `context/prefix-ledger.ts`.                      |
| `live/grammar.ts`            | Streaming line parser for the model action grammar (§5).                                               |
| `live/prompts.ts`            | Shared system prompt + per-mode user-turn builders (§6).                                               |
| `live/model-client.ts`       | Multi-message streaming chat client (§7).                                                              |
| `live/frames.ts`             | Frame store: downscale, dedup, sequence, diff ratio, motion sampling, fresh-frame wait (§8).           |
| `live/loop.ts`               | The live loop state machine (§9).                                                                      |
| `live/slow-gear.ts`          | Verifier/planner call, JSON decision parsing, tool rounds (§10).                                       |
| `live/triggers.ts`           | Trigger router: frames → live push / screen watch; transcripts → speculative / task (§11).             |
| `live/companion-executor.ts` | Grammar command → companion wire commands, AX targeting, overlay, say (§12).                           |
| `live/history.ts`            | Session history archive + recall windows (wrap `storage/episodic-timeline.ts`) (§10.3).                |
| `live/host.ts`               | `LiveSkydiveHost`: drop-in replacement for the `SkydiveEngine` host API used by linger (§13).          |
| `live/metrics.ts`            | Counters + `getFullDuplexRuntimeSnapshot()` (§14).                                                     |

Reusable modules that **must** be reused rather than rewritten: transport /
UDS server (`transport/*`, `protocol/*`), `voice/voice-session.ts`,
`voice/realtime-provider.ts` (xAI / OpenAI realtime / Gemini live),
`voice/energy-vad.ts`, `voice/onset-frame-anchor.ts`,
`voice/speculative-preact.ts` (instant prep matcher), `voice/proactive-watch.ts`
(watch list bookkeeping), `context/prefix-ledger.ts`,
`storage/episodic-timeline.ts`, `storage/session-memory.ts`,
`engine/readonly-probes.ts` (shell probe), `models/provider-matrix.ts`,
`models/frame-dedup.ts`, `models/failover-adapter.ts`, `models/adapters.ts`,
`settings/*`, `safety/delegation.ts`, `engine/host-event-bus.ts`,
`engine/ax-candidate-selector.ts` (as an internal targeting helper only).
`detectActionCycle` must live in a standalone util (`live/cycle.ts`), not be
imported from `planner-loop`.

---

## 3. Constants (baseline, not user-tunable)

| Name                                      | Value                                                                                                                                                                       |
| ----------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| fast max output tokens                    | 768                                                                                                                                                                         |
| fast thinking                             | disabled (`enable_thinking=false` / `reasoning_effort` omitted or `none`)                                                                                                   |
| slow max output tokens                    | 6144                                                                                                                                                                        |
| slow thinking                             | enabled, effort `low`                                                                                                                                                       |
| reflect policy                            | `smart` (§9.7)                                                                                                                                                              |
| max steps per task                        | 36                                                                                                                                                                          |
| fast burst max steps                      | 12                                                                                                                                                                          |
| context window                            | 131072 tokens, clamped to server `max_model_len` if advertised (`GET /v1/models`)                                                                                           |
| evict high watermark                      | 0.90 of input budget                                                                                                                                                        |
| idle rollover watermark                   | 0.85                                                                                                                                                                        |
| evict target                              | 0.50                                                                                                                                                                        |
| prefill on rollover                       | on                                                                                                                                                                          |
| image token estimate                      | 900                                                                                                                                                                         |
| frame max edge                            | 1280 px, JPEG quality 60                                                                                                                                                    |
| intermediate motion frame                 | 640 px, JPEG quality 50                                                                                                                                                     |
| post-action settle                        | 180 ms                                                                                                                                                                      |
| post-action fresh-frame timeout           | 400 ms                                                                                                                                                                      |
| watch min interval / min change           | 600 ms / 0.03                                                                                                                                                               |
| watch post-action cooldown                | 800 ms                                                                                                                                                                      |
| active-stream min interval / min change   | 120 ms / 0.012                                                                                                                                                              |
| think-frame interval                      | 220 ms (never below 180 ms)                                                                                                                                                 |
| motion sample max frames                  | 5                                                                                                                                                                           |
| live frame queue cap                      | 24 frames; live note cap 8                                                                                                                                                  |
| speculative min chars / max per utterance | 3 / 5                                                                                                                                                                       |
| slow shell timeout / max tool rounds      | 30 s / 12                                                                                                                                                                   |
| wait clamp                                | 50..2500 ms                                                                                                                                                                 |
| same-frame reuse window (final voice)     | 2.0 s and diff < 0.015                                                                                                                                                      |
| speculative frame reuse window            | 3.0 s                                                                                                                                                                       |
| think-recorder significance               | diff ≥ 0.015                                                                                                                                                                |
| idle watch backoff                        | after 3 consecutive watch `noop`s: ratio ≥ 0.15 and interval ≥ 6 s; after 6: no model call, archive-only when ratio ≥ 0.18 at most every 5 s; any user input resets counter |
| system audio capture                      | on                                                                                                                                                                          |
| default voice                             | xAI Live (falls back per existing voice resolver)                                                                                                                           |

---

## 4. Ledger (append-only conversation)

- Message 0 is the shared system prompt (§6), **byte-identical** for Fast and
  Slow calls and for the whole session.
- Turns alternate `user` / `assistant`. A user turn may carry 0..N images
  (data URLs), in chronological order, last image = current screen.
- `appendUser(text, frames, {pinned, tag})`, `appendAssistant(text, {tag})`,
  `messages()`, `messagesWithEphemeralUser(text, frames)` (returns the full
  list plus an extra user turn **without** committing it), `commitEphemeral()`.
- Token estimate = text chars/3.5 (CJK char = 1 token) + 900 per image.
- LiveLoop pins only the system prompt. The first screenshot follows the same
  pruning rules as later screenshots, and the opening pair can be summarized.
- Eviction: when estimate ≥ 0.90 × budget before a call, drop oldest unpinned
  middle pairs down to 0.50 × budget and insert/update **one** compact summary
  pair right after the pinned zone (timestamps + action lines only, no images).
  Eviction happens **only** at these watermarks (hysteresis) so the prefix stays
  stable between evictions.
- After a task ends, compact to the target if projected usage reaches 85% of
  the input budget. In the same idle pass, prune local images above 8, keeping
  the latest 4 image-bearing turns by default. Finish both edits before prefill.
  During compaction only, older generated continuation and post-planner turns
  may shed the exact repeated output reminder. Preserve user-authored text,
  the latest complete pair and the pending request.
- A prefix rewrite can queue one background prefill batch per `prefixEpoch`.
  Idle rollover and idle frame compaction share this queue. Dispatch consumes
  the request before either template starts (max_tokens=1 per template).
  On local dual-template endpoints, LiveLoop warms Fast first. Slow starts
  only after Fast completes if the batch is still active and the endpoint
  still supports distinct templates. New input cancels the batch.
  After a cancellation or failure, the next foreground request computes any
  missing prefix. Appending turns alone never requeues the batch. The
  `prefills` counter increments only when an uncancelled batch finishes
  while its epoch is still current.
- Remote endpoints also run a separate post-task pruning pass before idle
  rollover. By default it triggers above 12 images and keeps up to 4 recent
  image-bearing turns.
- Record per-call usage (`prompt_tokens`, `cached_tokens` /
  `prompt_tokens_details.cached_tokens`, `completion_tokens`) for cache-hit
  metrics.
- User cancel (`user_stop`, `user_esc`, `nack:*`) appends a user notice that the
  previous task was explicitly cancelled and must not be resumed, plus a short
  assistant acknowledgement.

---

## 5. Action grammar (model → loop)

One command per line, plain text. Comment lines start with `#` (kept in the
ledger, never executed; `# state: …` lines carry tracking state between waits).
Quoted args use double quotes with `\"` escaping. Coordinates are integer
pixel coordinates of the **latest attached screenshot** (`0 0` top-left).
Options are `key=value` tokens.

| Command                                                                      | Args              | Kind                                   |
| ---------------------------------------------------------------------------- | ----------------- | -------------------------------------- |
| `say "text"`                                                                 | text              | reply (non-terminal narration paired with action)    |
| `answer "text"` / `ask "text"` / `refuse "text"`                             | text              | reply (1-line terminal exit, no `done` needed)       |
| `open_app "Name"`                                                            | app               | gui                                    |
| `open_url "https://…"`                                                       | url               | gui                                    |
| `move X Y`                                                                   |                   | gui                                    |
| `click X Y [left\|right\|middle]`                                            |                   | gui                                    |
| `double_click X Y` / `right_click X Y`                                       |                   | gui                                    |
| `drag X1 Y1 X2 Y2`                                                           |                   | gui                                    |
| `mouse_down X Y` / `mouse_up X Y`                                            |                   | gui (held-input tracked)               |
| `scroll X Y DX DY`                                                           | DY>0 = down       | gui                                    |
| `type "text"`                                                                |                   | gui                                    |
| `press KEY` / `hotkey K1+K2[+K3]`                                            |                   | gui                                    |
| `wait MS`                                                                    | clamp 50..2500    | control (interruptible, §9.4)          |
| `stroke X1 Y1 X2 Y2 …`                                                       | in-app drag brush | gui                                    |
| `circle CX CY R [SEGMENTS]` / `ellipse CX CY RX RY [ANGLE]` without `color=` | in-app drag       | gui                                    |
| `pen X1 Y1 …` / `marker X1 Y1 …` `[color= width= ttl=]`                      |                   | overlay                                |
| `circle CX CY R color=…` / `ellipse CX CY RX RY [ANGLE] color=…`             |                   | overlay                                |
| `label X Y "text" [color= bg=on\|off ttl=]`                                  |                   | overlay                                |
| `caption "text" [ttl=]`                                                      |                   | overlay                                |
| `clear`                                                                      |                   | overlay                                |
| `escalate "reason"`                                                          |                   | control → forces Slow gear             |
| `noop`                                                                       |                   | control                                |
| `done "summary"`                                                             |                   | control                                |

Parser requirements: incremental `feed(delta) → commands[]` emitting a
command as soon as its line is complete; `flush()` for the tail; tolerate
leading `- `, numbering `1.`, surrounding backticks, code fences (ignored),
XML/tool-call tags (ignored), CRLF; unknown lines are returned as parse errors
(logged, not executed). Colour palette: coral, rose, amber, gold, sky, mint,
violet, white, ink.

---

## 6. Prompts (behavior, write your own wording)

**Shared system prompt** must state:

1. Identity: always-on desktop assistant that can both operate the computer and
   reply via a floating bubble; target OS (macOS or Windows) injected once at
   session start.
2. History rule: conversation = chronological, timestamped screenshots and
   actions; trust it.
3. Coordinate rule: exact pixel coordinates of the latest screenshot whose
   `W×H` is stated in each turn; a red crosshair on post-action screenshots
   marks where the last pointer action landed—use it to correct misses.
4. Act on what is visible; don't re-navigate if the target is visible.
5. Two gears selected by the tag at the top of the last user turn:
   - `[GEAR: REFLEX]` — output **only** command lines of §5 (no prose,
     no fences). Grammar list with one-line semantics. OS tips (use
     `open_app` / `open_url` directly; keep waits 300–1500 ms). Don't guess
     unverified URLs/paths. Direct Q&A, missing-parameter clarifications, and
     confirmed factual refusals close in one line without `done` via
     `answer "…"`, `ask "…"`, or `refuse "…"` (never refuse merely because a
     high-res screen is downscaled/blurry; emit a coarse `click` for 1:1 ROI
     verification). `say "…"` is strictly non-terminal narration paired with an
     action. Tasks needing local files/repos/shell/long history → `escalate`.
     Destructive/irreversible actions (delete, send, pay, purchase, submit
     forms with personal data) require an `ask "…"` confirmation first unless
     the user explicitly asked for that exact action.
   - `[GEAR: ARBITER]` — think briefly, output **only** a JSON object
     `{ "goal_met": bool, "keep_running": bool, "next_plan": string, "user_reply": string }`.
     `next_plan` may be a concrete plan for the next reflex burst, may
     start with a reply line (`say`/`answer`/`ask`/`refuse`) for the user, or
     may be a probe directive:
     `recall_history HH:MM:SS HH:MM:SS` | `recall_history last 5m` |
     `recall_history turns A-B` | `recall_history seq A-B` | `run_shell <cmd>`.
6. Proactive mode: when a turn is triggered by a screen change, report only if
   a watch is active or help is clearly needed; else `noop`.

Per-turn user text begins with the gear tag. Put the guide notice and current
request or goal, when present, before the volatile `Timestamp:` (ISO local
time with ms) and observations. Keep the output reminder at the end.

| Turn kind                    | Must contain                                                                                                                                                                                                                                                                                     |
| ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| first task of session        | request + source (`voice`/`text`), initial frame seq, resolution note, `Step: 1/36`, fast output contract reminder                                                                                                                                                                               |
| new task                     | `New user request (source)`, resolution note, step                                                                                                                                                                                                                                               |
| fast continuation            | `Goal`, resolution note, `Step: n/36 (fast b/12)`, `Previous action:` summary with `OK`/`ERR(code)` per line and crosshair landing point, optional motion note (`k chronological frames: seq=…@ts -> …; last image is current`), stale-frame warning (§9.5), live stream notes, active plan line |
| after slow decision          | `Goal`, resolution, step, "screen updated while planning" note if frames were captured, live notes, `Execute the planner's next_action_plan: …`, recalled excerpts block if any                                                                                                                  |
| speculative (partial speech) | trigger = partial speech, partial text so far, resolution; ask for ONE safe action or `noop`                                                                                                                                                                                                     |
| proactive watch              | trigger = screen change with changed-area %, active watch list, ask to compare with previous screenshots                                                                                                                                                                                         |
| arbiter reflect              | `[GEAR: ARBITER]`, goal, step, executed lines with timestamps and ok/error, post-action frame seq + resolution, warnings (loop / stale frame / reflex gave up), history time range and probe list, JSON contract                                                                                 |

---

## 7. Model client

`LiveModelClient` with:

- `streamFast(messages, signal) → AsyncIterable<string>` — content deltas only;
  records `lastTtftMs`, `lastUsage`.
- `completeSlow(messages, signal) → { content, reasoning, usage, elapsedMs }`.
- `prefill(messages, signal)` — max_tokens 1, ignore output.
- `detectMaxModelLen()` — once per session.

Transport: OpenAI-compatible `POST {baseUrl}/chat/completions`, `stream:true`,
`stream_options.include_usage:true`, full `messages` array with
`image_url` data-URL parts. Thinking control: for local vLLM/SGLang/Qwen-style
servers send `chat_template_kwargs.enable_thinking` (false for fast, true for
slow) and for OpenAI-style send `reasoning_effort` (`low` for slow, omitted for
fast). If the slow response's content has no JSON but reasoning does, extract
JSON from reasoning; if neither, issue one rescue call asking for JSON only.

Provider coverage: everything the linger model bridge can produce
(`createAdapter` / `resolveAdapterConfig`). Implement the messages path
natively for OpenAI-compatible, OpenAI, xAI, Gemini(OpenAI-compat endpoint),
and the Codex/astra path in `models/adapters.ts` (add a `streamMessages`
capability there if needed). Failover via `models/failover-adapter.ts` rules.

Provider profile: `provider-matrix` profile is derived from the **actual base
URL in use**: loopback or RFC1918 (`10/8`, `172.16/12`, `192.168/16`) host ⇒
`local-vllm`. Example: `http://192.168.10.118:3425/v1` ⇒ `local-vllm`.

---

## 8. Frames

Source: companion `media.frame.meta` + binary JPEG (existing frame ring).

- Every complete companion frame is **ingested**: downscale to ≤1280 px q60,
  dedup by bytes, assign monotonically increasing live `seq`, keep
  `width,height,ts,companionSeq,frameGen,lastPointerMarker`. Counter
  `framesIngested++` per distinct ingested frame.
- `diffRatio(prevJpeg, currJpeg)`: grayscale 64×36 bilinear, per-cell
  |Δ| ≥ 15 counts as changed; mask row 0 (menu bar) and the bottom-center
  region (rows ≥ 76 %, cols 22–78 %, capsule/HUD area); ratio =
  changed/(35×64). Identical bytes ⇒ 0; no previous ⇒ 1.
- `sampleMotion(frames, max=5)`: if ≤5 take all, else evenly spaced indices
  incl. first & last; all but the last are re-encoded at 640 px q50; the last
  stays full. `motionSamplesRecorded++` per sampled frame.
- `waitFreshFrame(afterTs, timeout=400ms)`: resolves with the first frame whose
  capture time is after `afterTs` (prefer `capture_monotonic_ms`); on timeout
  returns latest frame with `fresh=false`.
- Frames carrying `secure_input=true` are **not** attached to model turns
  (privacy: password fields). They still count for change detection.

---

## 9. Live loop

State: `idle | running | speculative | watching | stopping`. One active task.
New task input supersedes (stops) the running one; speculative tasks are
superseded by final input.

### 9.1 Entry points

- `submitTask(text, source)` — final transcript or typed text.
- `submitPartial(text)` — §11.2.
- `submitScreenWatch(frame, ratio)` — only when idle and user not speaking.
- `pushLive({speech?, frame?, ratio?})` — feed an active task.
- `stop(reason)`, `softPause(bool)` (barge-in pause of dispatch without losing
  the stream; auto-resume after 6 s).

Do not inject timed status messages during inference. On an explicit progress
query, report elapsed time or pending work before the first receipt.
Only verified receipts can support claims about an action's result.

Voice intent discovery probes the selected model without a transcript. In
`auto` mode, local and private LAN endpoints can return raw joint JEV scores
when the response names the requested model and explicitly identifies both
the profile and the choice as uncalibrated. Validate every reply. Hosted
services and `strict` mode require calibration. `SKYDIVE_JEV_ROUTING=off`
disables discovery and chat follow-up routing.

With JEV active, cancel background prefix prefill at speech onset and before
classification. Defer new prefix warmup during voice activity, transcription
or a pending decision. The 450 ms classification deadline remains in force.

Explicit stop commands bypass classification. A spoken stop, a standalone
final 别动 or a JEV STOP cancels the current task and playback while keeping
hands-free listening active. Apply STOP directly regardless of calibration or
confidence. Never reinterpret it as a replacement command. Only an explicit
final voice exit such as 退出语音模式, 关闭麦克风 or "stop listening" closes
the microphone by voice.

If discovery fails, an active foreground task
can route a final follow-up via the selected local or private LAN OpenAI Chat
endpoint. Use a separate text-only label request with no tools, redirects or
provider fallback. On HTTP 400 or 422, retry once without chat template
options within the same deadline. Remember a successful downgrade for this
router only. If Screen Recording is unavailable, skip this fallback and use
local triage so actions get permission guidance and text-only questions and
dry runs remain available. Keep stop, echo and confirmation handling local. An invalid
or timed-out follow-up decision invalidates queued inputs and asks the original
task to reconsider the utterance. An idle host sends no such chat request.

### 9.2 Initial frame

- instant overlay clear (`clear` grammar matched from text without model) ⇒ no
  frame, no model call.
- watch ⇒ the trigger frame.
- speculative ⇒ cached latest if < 3 s old, else fresh.
- final voice ⇒ reuse latest if it was already attached, < 2 s old, and diff to
  current < 0.015; else fresh.
- otherwise fresh frame.

### 9.3 Fast step

1. Build user turn (§6). Speculative/watch first steps are **ephemeral**
   (not committed unless they produce a real action).
2. Stream `streamFast(messages)`; feed parser; push each complete command into a
   FIFO executed by a single worker **concurrently with the stream**.
3. Worker: honour soft pause; skip if cancelled; in speculative mode only
   execute safe verbs (`say, open_app, open_url, scroll, wait, noop, clear,
caption, label, pen, marker, circle(color), ellipse(color)`) — others are
   recorded as `deferred_until_final_speech`.
4. On cancel/exception mid-stream: commit the executed lines plus
   `# interrupted by user` as the assistant turn (lossless interrupt commit);
   release held inputs in `finally`.
5. Commit assistant turn = raw streamed text (trimmed, `noop` if empty).
6. Increment `dualGearTurns` once per fast step that reached the model.

### 9.4 `wait`

Interruptible: wakes immediately on live speech; if woken by frames, coalesce
≤180 ms more to gather trajectory; if frames are already streaming, observe up
to min(ms, 550) waking on speech.

### 9.5 After the step

- GUI action (non say/done/noop/escalate/overlay) and not pure wait ⇒ sleep
  180 ms then `waitFreshFrame(actionEnd, 400)`. Not fresh ⇒ next turn includes a
  warning not to repeat toggle actions and to `wait 600` and re-check.
- Post frame gets the companion crosshair (`last_pointer_marker`) or, if absent,
  a locally drawn red crosshair at the last pointer target; summary mentions the
  landing point.
- Cycle detection over last 8 GUI signatures (period 1,2,3).
- Pure wait steps: allow up to 16 consecutive while motion is active (else 8)
  and keep the burst counter from expiring during active motion.

### 9.6 Fast stop conditions

No commands, `done`, `escalate`, no GUI action, repeat/cycle, burst ≥ 12, or
step ≥ 36. Otherwise continue fast with the post frame + drained live frames
(chronological, motion-sampled).

### 9.7 Reflect policy (`smart`), reply continuation, and Stage-2 ROI

- Single-line terminal replies (`answer` / `ask` / `refuse`) with zero GUI/HUD
  actions and no errors complete immediately (0 extra calls) and record
  `doneSummary` (never misclassified as `max_steps` on the final allowed step).
- Any 0-GUI/0-HUD turn emitting `say` (with or without `done`) or wrapping an
  unacted action narration inside `answer` enters **one lightweight cached Fast
  continuation** (`pendingFrames = []`, deduplicating repeated TTS) to emit an
  action or close via `answer`/`ask`/`refuse`, escalating to Slow gear if still
  unresolved.
- Downscaled single-target pointer proposals without a high-confidence AX hit
  (gated by `isRoiEligibleGoal`) run single-crop Stage-2 1:1 ROI verification
  with 3-state output: `click X Y`, `not_in_crop` (2-hop wide-crop recovery;
  crop-visibility `mismatch` reasons also downgrade to `not_in_crop`), or
  1-hop `mismatch "<reason>"` (immediate veto into one cached Fast retry; a
  second `mismatch` vetoes to Slow gear). On 2-hop recentering, if Hop-2 snaps
  back near the coarse proposal (2-to-1 agreement against a Hop-1 outlier),
  Hop-2 is preferred over `recenter_keep_p1`.
- Call Slow gear if any GUI action was executed in the task, escalate, fast gave
  up with `noop` or bare `done` on a direct request, any error, repeat/cycle,
  burst cap, or empty stop. Skip for overlay-only successful tasks and clean
  terminal `answer`/`ask`/`refuse` turns.
- Proactive reply-only alerts: skip slow; if the session has user requests, run
  a low-think **watch cleanup** call returning
  `{resolved_items, remaining_active_watches, should_keep_watching}` and update
  the watch list.

### 9.8 Slow phase

Run §10 while a background **think recorder** samples frames every 220 ms
(from the live queue or companion latest), keeping those with diff ≥ 0.015 to
the previous kept frame. After the decision: `task_completed` ⇒ deliver a
leading `say` from the plan if present, finish; `!should_continue` ⇒ paused;
else `active_plan = next_action_plan`, reset burst counters, next fast step
attaches the think-recorded frames (motion-sampled).

### 9.9 Task end

Emit `task.completed {status, steps, ttftMs, totalMs, cacheHitRatio}`;
idle rollover/prefill (§4); queued speculative partial re-submitted.

---

## 10. Slow gear

### 10.1 Decision

JSON with aliases accepted (`need_continue`→`should_continue`,
`next_step`→`next_action_plan`); fences stripped; first `{…}` block parsed.

### 10.2 Tool rounds (≤ 12)

If `next_action_plan` is a `recall_history …` directive ⇒ query history (§10.3),
append a user turn with matched lines and up to N frames, call slow again.
If `run_shell <cmd>` ⇒ execute via `engine/readonly-probes.ts` (30 s timeout,
existing allow/deny policy, cwd = session dir), append result, call again.
Shell is always available (no setting).

### 10.3 History

Every action line, user input, slow decision, shell call and archived frame is
timestamped (ms) into the session archive (episodic timeline, encrypted vault
as today). Recall by absolute time range, last N minutes, turn range, or frame
seq range, optional keyword filter; returns lines + frames.

---

## 11. Trigger router

### 11.1 Frames

For every ingested frame compute ratio vs previous ingested frame.

- Task active: ratio ≥ 0.012 and ≥ 120 ms since last push ⇒ `pushLive(frame)`.
- Idle: proactive watch is always on. Skip if user speaking / ASR in flight,
  within 800 ms of last action, Esc-paused, or backoff (§3). Ratio ≥ 0.03 and
  ≥ 600 ms since last watch ⇒ `submitScreenWatch`. `proactiveWatchChecks++`
  per submitted watch.

### 11.2 Partial transcript

`voice.partial_transcript` / realtime partials:

- With JEV active, resolve a single named app from the platform's app catalog.
  Send the original partial and the candidate app to JEV. Only a confident
  `OPEN` decision can launch it. A revised partial cancels the pending decision
  even if the app name stays the same. A validated raw score from the selected
  local or private LAN model can authorize a browser launch only. Other apps
  require calibration. Search terms and subsequent steps wait for the final.
- Without JEV, ignore fillers and text shorter than 3 characters. Limit
  speculative runs to 5 per utterance.
- First try the zero-model instant matcher (`voice/speculative-preact.ts`):
  open app/site or clear overlay ⇒ execute directly, dedup per utterance.
- Else if a speculative run is in flight queue only the newest partial; else
  start a speculative task. `speculativePrefetches++` per started run.
- While a task is running, partials are pushed as live notes (`pushLive`).

### 11.3 Final transcript / typed text

`submitTask`. Speech-hold behaviour from the old engine is preserved (§15).

---

## 12. Companion executor

- Grammar command → `computer.commands` (`ComputerCommandsData`) with
  `cmd_id`, `mode` (current Skydive mode), `frame_seq`, `frame_gen`,
  `lease_epoch` of the task lease, and one
  `ComputerCommandItem` (`line`, `verb`, `args`) in the companion's existing
  verb vocabulary (`parser/line-parser.ts` defines it; map `double_click`→
  `double`, `right_click`→`click … right`, `hotkey`→`press`,
  `open_app`/`open_url`→`open`, `mouse_down`→`hold`, `mouse_up`→`release`).
  Coordinates are converted from the attached frame's pixel space to the
  companion's expected space (frame `width/height/scale`,
  `active_display_rect`).
- **No blocking receipt pipeline**: the worker sends the command and awaits
  `computer.command.results` for at most 1500 ms solely to obtain ok/error for
  the ledger summary; the model stream is never paused for receipts.
- **Lease**: acquire one actuator lease when a task's first GUI command is
  dispatched (drive/background modes), reuse it for the task, release at task
  end. No per-action heartbeat. If the companion replies `stale_lease_epoch`,
  re-acquire once and resend once.
- When the model plans a coordinate click, preserve the pinned observation's
  `frame_seq` through dispatch and confirmation. The companion uses it to
  compare the target with live pixels. Background captures can advance while
  the model is deciding. A preflight capture updates the
  live pixels while leaving the original reference in place. Bound controls
  and approvals keep their own frame references.
- Retry a recoverable `stale_context` once with fresh metadata. If the companion
  reports `skipped_before_down=image_superseded` or `user_input_superseded_frame`,
  return the refusal to the loop without replaying the old coordinates.
- AX targeting (keeps calculator-class accuracy): for `click`/`double_click`
  whose point falls inside an AX element known from the latest `ax.elements`
  snapshot, attach `element` / `target` refs (via `ax-candidate-selector`) so the
  companion clicks the element centre. Never a separate execution path.
- Overlay verbs → `ink.draw` / `ink.clear` payloads in pixel space; `caption` →
  capsule subtitle; `say` / `answer` / `ask` / `refuse` → reply message + TTS
  through voice session.
- Keep internal failures in turn results and diagnostics. They must not
  generate a reply, a spoken error, or an error label that replaces a reply.
  Preserve any answer already delivered and prompts for user action such as
  sign-in, permission requests and confirmation.
- `finally` on task end/cancel/error: send `release all` cleanup (target-free,
  allowed without lease) if any input may be held.
- Privacy: while `secure_input` is active the executor refuses `type` and
  frames are not attached; it does not pause the loop otherwise. No extra
  confirmation dialogs; destructive-action confirmation is handled by the model
  via `ask` (prompt rule §6.5).

---

## 13. Live host (`LiveSkydiveHost`)

Drop-in replacement for the `SkydiveEngine` surface used by
`linger/apps/desktop/src/main/skydive.ts`, the CLI (`packages/cli`) and the
arena harness. Constructor accepts the same option object shape linger passes
today; options related to removed behaviour are accepted and ignored (typed as
deprecated) so linger compiles unchanged in step 1, then removed from linger in
step 2.

Required members (all must keep current semantics):
`start, stop, open, hide, setEnabled, getStatus, onStatus, on, off, once,
transport, authToken, sessionId, getSettings, getSettingsState, updateSetting
(with {fromTrustedHost}), handleSettingRequest, getPermissions,
requestPermission, reconfigureVoice, voice, tryReserveHostMicrophone,
notifyCompanionExited, setModelAdapter, reconfigureModelAdapter, stopSession,
getCapturePowerSnapshot, notifyWindowShareCaptureState, setExcludedWindowIds,
getExcludedWindowIds, getSnapshotConsent, setSnapshotConsent, hostEvents,
getRetainedHostEvents, registerVerifiedDelegationGrant,
issueDelegationConfirmationToken, executeRendererDelegationIntent,
executeDelegation, runDryRunCheck, getFullDuplexRuntimeSnapshot, clearMemory,
resetAll, getSessionHistory, clearError, runTurn(text) (= submitTask, resolves on
task end — used by tests/arena)`.

Companion messages to handle (same semantics as today): `media.frame.meta`,
binary frames, `ax.elements`, `computer.command.results`,
`computer.input.nack` (⇒ stop task, reason `nack:<reason>`), `launcher.state`,
`capture.state`, `permissions.status`, `permissions.request`, `settings.get`,
`settings.set`, `input.audio.start/end`, `voice.speech_onset`,
`voice.partial_transcript`, `voice.speculative_pause` (⇒ softPause),
`voice.speech_resumed`, `audio.clear`, `audio.playback_state`, `mic.state`,
`input.text`, `ui.action`, `spoken_stop`, `user_takeover` (⇒ stop).
Outbound kept: `session.created`, `say`, `ink.draw`, `ink.clear`,
`computer.commands`, `computer.label.updated` (status label per step),
`capture.power`, `mic.control`, `audio.clear`, `turn.cancel`, `session.stop`,
`settings.response`, `ui.visibility`, `ui.excluded_windows`, `permissions.get`,
`launcher.history`, `session.lease`.

Settings: `updateSetting` must succeed for every field the linger settings page
writes (mode, voice choice, cloud provider, API key ref, spoken replies, opens
listening, system audio, hotkey, model, mouse speed, custom instructions) and
return `{ok:true}`; voice reconfiguration failures are reported as a warning
field, never as `ok:false` (fixes "Failed to apply Skydive change").

---

## 14. Metrics and logs

`getFullDuplexRuntimeSnapshot()` returns at least:
`dualGearTurns, slowGearCalls, framesIngested, motionSamplesRecorded,
proactiveWatchChecks, speculativePrefetches, liveFramePushes, toolRounds,
activeProviderProfile, ledgerMessages, ledgerTokensEstimate, lastTtftMs,
lastTaskTotalMs, cacheHitRatio (cached_tokens / prompt_tokens over the session),
evictions, prefills`.

Logger events (desktop log): `skydive.live.task_started`,
`skydive.live.fast_step {step, ttftMs, actions, usage}`,
`skydive.live.slow_decision {step, elapsedMs, decision}`,
`skydive.live.watch {ratio, result}`, `skydive.live.speculative {chars, result}`,
`skydive.live.task_finished {status, steps, firstActionMs, totalMs,
cacheHitRatio, snapshot}`. `firstActionMs` = task start → first command
dispatched.

---

## 15. Old-engine behaviours that must be preserved

| Behaviour                                                                                 | Keep?    | How                                                                                                                               |
| ----------------------------------------------------------------------------------------- | -------- | --------------------------------------------------------------------------------------------------------------------------------- |
| AX candidate targeting (calculator-class precision)                                       | yes      | §12 AX targeting                                                                                                                  |
| Speculative control preselect                                                             | replaced | by speculative partial runs §11.2                                                                                                 |
| Idle persistent-motion filter                                                             | yes      | masks + diff threshold §8; ignore regions that change every frame for > 3 s while idle (blinking caret / clocks)                  |
| 80 ms settler quiet window                                                                | replaced | 180 ms settle + fresh-frame wait §9.5                                                                                             |
| ROI grounding cache                                                                       | no       | full-frame grounding + crosshair calibration                                                                                      |
| Verified requested repeat                                                                 | yes      | cycle detection exempts repeats explicitly requested ("press 5 three times")                                                      |
| Carry progress across task turns                                                          | yes      | shared ledger by construction                                                                                                     |
| Target-swap pre-down guard                                                                | yes      | executor drops a `mouse_down`/`drag` whose target AX element changed identity since the attached frame (resend after fresh frame) |
| Hardware-verified speaker full duplex                                                     | yes      | reuse voice session behaviour                                                                                                     |
| Speech hold: release on short noise, empty transcript, STT error, native-onset-only spike | yes      | reuse voice session; never leave the loop soft-paused > 6 s                                                                       |
| Held-input release in `finally`                                                           | yes      | §12                                                                                                                               |
| `check:brand` 0                                                                           | yes      |                                                                                                                                   |

---

## 16. Acceptance

### 16.1 Unit / integration (vitest, no network)

Fake model server (scripted streamed deltas, usage with cached tokens) + fake
companion (UDS via existing transport test helpers, scripted frames and
results). Required cases:

1. Streaming execution: the first command is dispatched before the stream ends
   (assert dispatch timestamp < last delta timestamp).
2. Prefix stability: across 5 fast steps + 1 slow call, `messages[0..k]` of each
   request is a byte-identical prefix of the next request (except at eviction).
3. Ephemeral watch `noop` leaves the ledger unchanged; a watch with `say`
   commits.
4. Speculative: partial "打开计算器" triggers instant open without model call;
   partial "click the blue" runs one speculative fast step; unsafe verb is
   deferred; final transcript supersedes.
5. Live push: frames with ratio ≥ 0.012 during a `wait 2000` wake the wait
   within 200 ms and appear as a motion sequence (≤5 images, intermediates
   640 px) in the next turn.
6. Fresh frame: post-action turn attaches a frame captured after the action;
   when none arrives in 400 ms the stale warning text is present.
7. Smart reflect: GUI task ⇒ slow called; `answer` / `ask` / `refuse` Q&A ⇒
   slow not called; overlay-only ⇒ not called.
8. Slow tool loop: `recall_history last 5m` and `run_shell echo hi` rounds,
   capped at 12.
9. Cancel mid-stream: assistant commit contains executed lines +
   `# interrupted by user`; `release all` sent.
10. Eviction at 0.90 → 0.50 with the system prompt intact and one summary pair.
11. Provider profile: `http://192.168.10.118:3425/v1` ⇒ `local-vllm`.
12. Lease: one acquire per task, zero heartbeats; `stale_lease_epoch` ⇒
    re-acquire + single resend.
13. Settings: every linger settings field update returns `ok:true`.
14. Metrics counters all > 0 after a scripted session covering the above.

### 16.2 Real machine (local Mac, not M5)

Install over `/Applications/Linger.app`; run with BYOK
`http://192.168.10.118:3425/v1` model `gpu3-qwen4/qwen4-35b-a3b-ud-q4_k_xl`.

- Snapshot counters `dualGearTurns, framesIngested, motionSamplesRecorded,
proactiveWatchChecks, speculativePrefetches` all > 0;
  `activeProviderProfile = local-vllm`.
- Old vs new on the same tasks (≥1 browser task, ≥1 Calculator task):
  firstActionMs, totalMs, cacheHitRatio from desktop logs.
- Arena 13 tasks through the desktop execution path; report real score.
- xAI Live voice end-to-end; settings page no error.
- `pnpm check` green (incl. `check:brand`), `swift build` OK.

---

## 17. Implementation split & order

| Wave | Owner (fresh subagent, never read reference) | Scope                                                                                                                                                                              | Depends on                                                         |
| ---- | -------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------ |
| 1a   | Live Loop Engineer                           | `live/params, ledger, prompts, loop, slow-gear, history, cycle` + tests 2,3,6,7,8,9,10 (with fakes for model/executor/frames)                                                      | spec                                                               |
| 1b   | Perception & Model Engineer                  | `live/grammar, frames, triggers, model-client` + provider profile + tests 1,4,5,11                                                                                                 | spec                                                               |
| 1c   | Host & Executor Engineer                     | `live/companion-executor, host, metrics` + tests 12,13,14, linger wiring (`apps/desktop/src/main/skydive.ts` constructs `LiveSkydiveHost`)                                         | spec (codes against interfaces in §2; integrates 1a/1b when ready) |
| 2    | Coordinator                                  | sync into linger, build, install locally, real-machine acceptance 16.2, arena                                                                                                      | 1a–1c                                                              |
| 3    | Removal Engineer                             | delete `planner-loop.ts`, `skydive-engine.ts`, `dual-gear-coordinator.ts`, `full-duplex-orchestrator.ts` and planner-only modules/tests; keep reusable modules; `pnpm check` green | 2 passes                                                           |

Interface contracts between 1a/1b/1c (TypeScript, owned by 1a in
`live/types.ts`, created first):

```ts
interface LiveFrame {
  seq: number;
  ts: number;
  jpeg: Uint8Array;
  width: number;
  height: number;
  companionSeq: number;
  frameGen: number;
  captureMonotonicMs?: number;
  pointerMarker?: [number, number];
  secureInput?: boolean;
  frontmostApp?: string;
}
interface LiveCommand {
  verb: string;
  kind: "gui" | "overlay" | "reply" | "control";
  args: Record<string, string | number | boolean | number[]>;
  raw: string;
}
interface LiveActionResult {
  command: LiveCommand;
  ok: boolean;
  error?: string;
  startedAt: number;
  finishedAt: number;
  landing?: [number, number];
}
interface LiveExecutor {
  execute(
    cmd: LiveCommand,
    frame: LiveFrame | undefined,
    signal: AbortSignal,
  ): Promise<LiveActionResult>;
  releaseAll(): Promise<void>;
  beginTask(): void;
  endTask(): Promise<void>;
}
interface LiveFrameSource {
  latest(): LiveFrame | undefined;
  waitFresh(
    afterTs: number,
    timeoutMs: number,
  ): Promise<{ frame?: LiveFrame; fresh: boolean }>;
  capture(): Promise<LiveFrame | undefined>;
}
interface LiveModel {
  streamFast(m: ChatMessage[], s: AbortSignal): AsyncIterable<string>;
  completeSlow(
    m: ChatMessage[],
    s: AbortSignal,
  ): Promise<{
    content: string;
    reasoning?: string;
    usage?: Usage;
    elapsedMs: number;
  }>;
  prefill(m: ChatMessage[], s: AbortSignal): Promise<void>;
  detectMaxModelLen(): Promise<number | undefined>;
  readonly lastTtftMs?: number;
  readonly lastUsage?: Usage;
}
```

---

## 18. Local Live Voice Upgrade (Periodic Sliding-Window STT & Silero Neural VAD)

No new user toggles or settings switches are introduced. These behaviours are
unconditionally active on the local STT track (`local-live` / hands-free and
non-hold local STT).

### 18.1 Periodic Mid-Speech Sliding-Window Partial STT (650 ms)

- While `vad.isActive` during an utterance on the local STT track (with
  `sttAdapter` configured and `!untilRelease`), the voice controller samples the
  accumulated utterance PCM buffer every **650 ms** of active speech once
  `voicedMs >= minVoicedMs` (without waiting for a 380 ms breath pause).
- Concurrency & cancellation:
  - Starting a new sliding-window (or `speculative_pause`) STT request aborts
    any previous still-in-flight speculative STT request (`AbortController`).
  - Continuing to speak (`speech_resumed` or subsequent voiced chunks) must
    **not** abort an in-flight sliding-window STT request; it is only superseded
    by the next 650 ms window, spoken stop, audio clear, or final utterance
    completion.
  - **Full-utterance finalization guard**: each speculative STT request records
    the byte length of the PCM snapshot it transcribed (`pcmByteLength`). When
    the utterance ends with `finalPcm`, final dispatch may reuse an in-flight or
    completed speculative transcript **only** when
    `pending.pcmByteLength === finalPcm.byteLength`; otherwise it aborts any
    in-flight partial request and transcribes the full `finalPcm` so trailing
    words are never truncated.
- Partial-transcript delta throttling in `LiveTriggerRouter`:
  - Keep filler stripping, `min_chars >= 3`, and per-utterance cap `5`.
  - After the first speculative trigger in an utterance, subsequent non-instant
    speculative triggers require at least **4 characters of net change**
    (length growth `>= 4` or character edit distance `>= 4` on the normalized
    filler-stripped text) relative to the last triggered partial in the same
    utterance. Reset on utterance start / final transcript / typed text.

### 18.2 Silero Neural VAD with Automatic `EnergyVAD` Fallback

- Local voice activity detection uses **Silero VAD** (`16 kHz`, `512`-sample /
  `32 ms` frames, speech probability hysteresis `onset >= 0.50`,
  `offset >= 0.35`, anti-aliased resampling when input PCM is `24 kHz` or
  another rate) to separate human speech from mechanical keyboard typing, mouse
  clicks, and ambient room noise.
- Native binding discovery:
  - Auto-load Linger's ABI-stable N-API `@livekit/local-inference` Silero
    binding (`createVad()`, `VAD_WINDOW_SAMPLES === 512`) from injected factory,
    workspace `node_modules`, or Linger's installed model-package directories
    (`~/.simplexai/instances/desktop/data/agent/models/node_modules/@livekit/local-inference-<triple>`
    and `~/.linger-canary/instances/desktop/data/agent/models/node_modules/@livekit/local-inference-<triple>`,
    plus `SIMPLEXAI_HOME` override and Windows `%USERPROFILE%` equivalent).
  - Warm-check with one silent 512-sample frame on open. If the native binding
    is absent or throws at load or prediction time, log one warning and
    transparently fall back to `EnergyVAD` so voice startup never blocks or
    fails.
- Barge-in noise immunity:
  - When `SileroVAD` is active (`vadBackend === "silero"`), local barge-in and
    voiced-sample accumulation require neural speech confirmation (not raw dBFS
    amplitude spikes alone), preventing keyboard clacks from false-interrupting
    active tasks or TTS playback.

---

## 19. 11-Module Parity Delta (P0 & P1 Alignment)

### 19.1 Module 6 — Non-Protected Visible Window Delivery in `drive` Mode & Monotonic Timestamps (P0)

- Every `computer.commands` payload emitted by `CompanionExecutor` carries
  `input_capture_monotonic_ms`, `input_capture_ntp_ms`, and `batch_seq` from the
  latest `media.frame.meta`, refreshing metadata before retrying on
  `stale_context` and after `open_app` / `open_url`.
- In macOS Swift `InputAndSafetyMonitor`, when `mode == .drive` and
  `input_capture_pid == nil` (`inputPID == nil` / `captured == nil`,
  `preferredPID == nil`), coordinate `click` / `double`, `move`, `scroll`, and
  `drag` targeting any visible top-most window (`SharedPointer.foreground`) whose
  owner is **not** protected (`!isPIDProtected(hit.owner)`) and not in
  `secure_input` must be delivered to (and activate, on click) that visible
  window rather than failing with `stale_context` when
  `hit.owner != frontmostPIDProvider()`. When `input_capture_pid != nil`, strict
  captured-PID matching remains unchanged.

### 19.2 Module 10 — Text-Only Replies by Default & `xai-live` Silero Barge-In Gate (P0)

- `spokenRepliesEnabled` defaults to **`false`**.
- Whenever `spokenRepliesEnabled === false`:
  - `say` and `done` replies render strictly as text in the floating capsule /
    bubble (`speak: false`) and never invoke local TTS synthesis.
  - `LiveSkydiveHost` suppresses all downlink TTS / Realtime (`xai-live`,
    OpenAI Realtime, Gemini Live) PCM playback chunks (`onSendTtsPcmChunk`),
    keeping replies text-only.
- In `VoiceSessionController.handleMicPcm16`, the `xai-live` branch's local
  `user_barge_in` / `audio.clear` trigger is gated by `SileroVAD` neural speech
  confirmation when `vadBackend === "silero"` (plus the `+8 dB` speaker boost if
  audio is playing), automatically falling back to the energy threshold only
  when `vadBackend === "energy"`.

### 19.3 Module 11 — Fast/Slow Temperature & `local-vllm` Dual Thinking Hints (P1)

- `streamFast` sends `temperature: 0.1` and `enable_thinking: false` (no
  `reasoning_effort`).
- `completeSlow` sends `temperature: 0.2`, and on `local-vllm` / `polystrata`
  profiles sends **both** `chat_template_kwargs: { enable_thinking: true }` and
  `reasoning_effort: "low"`. If an endpoint rejects `reasoning_effort` (HTTP
  400), `LiveModelClient` retries once without `reasoning_effort`.

### 19.4 Module 3 — Shell Directive Alias `run_bash` (P1)

- `parseShellDirective` accepts both `run_shell <cmd>` and `run_bash <cmd>` (and
  tool-round cap sanitization strips either prefix).

### 19.5 Module 7 — Slow-Gear Shell Probe Destructive Blacklist (P1)

- `ReadOnlyProbeExecutor` blocks catastrophic destructive shell commands
  (`rm -rf /` or `~`, `mkfs*`, raw device `dd ... of=/dev/...`,
  `diskutil erase*`, `shutdown` / `reboot` / `halt` / `poweroff`, fork bombs)
  with `blocked: true, reason: "dangerous_shell_command"`, while allowing
  normal file/directory inspection, searches, and Python/Node/shell calculations
  under the `30 s` timeout and `16 KB` stdout/stderr cap.

---

## 20. Active-Display 1:1 Capture, Timed Key Hold & Static-Screen Inspect Refresh

Pure TypeScript `packages/core/src/live/*` additions; no new user toggles or
Swift companion changes.

### 20.1 Single Active-Display 1:1 Capture & Multi-Monitor Navigation

- **`live/types.ts` & `live/frames.ts`**:
  - Every attached frame represents a 1:1 full screenshot of the currently
    active display (`displays?: readonly DisplayInfo[]`,
    `otherDisplayWindows?: readonly OtherDisplayWindowInfo[]`,
    `activeDisplayId?: number`,
    `activeDisplayRect?: readonly [number, number, number, number]`,
    `sourceWidth?: number`, `sourceHeight?: number`).
- **`live/companion-executor.ts`**:
  - Project target coordinates `(x, y)` 1:1 onto `active_display_rect` and set
    `target.display = activeDisplayId`, supporting negative multi-monitor
    coordinates and mixed `2x`/`1x` backing scales.
  - Support `switch_display <id>` and automatic display follow after
    `open_app` / `open_url`.
- **`live/prompts.ts`**:
  - When multiple displays are connected, `resolutionNote` lists the other
    connected displays and visible window inventory, instructing the model to
    call `switch_display <id>` (or `open_app`) to bring another display into view.

### 20.2 Timed Key Hold (`hold_key KEY MS`) & Split `key_down` / `key_up`

- **`live/grammar.ts`**:
  - Support `hold_key KEY MS` (and 2-arg numeric tail aliases `hold KEY MS` and
    `press KEY MS`), clamping `MS` to `50..10_000 ms`.
  - Support `key_down KEY` (alias `hold KEY`) and `key_up KEY` (alias
    `release KEY`).
  - Track `hold_key`, `key_down`, and `hold` in `LIVE_HELD_INPUT_VERBS`
    (`liveHeldInputDelta` `+1` for `key_down`/`hold`, `-1` for
    `key_up`/`release`) so `finally` unconditionally sends `release all` on
    abort or error.
- **`live/companion-executor.ts`**:
  - `key_down KEY` / `hold KEY` -> sends `computer.commands` with
    `verb: "hold", args: [key]` and sets `#anyHeldDuringTask = true`.
  - `key_up KEY` / `release KEY` -> sends `verb: "release", args: [key]`.
  - `hold_key KEY MS` -> sends `hold KEY` (`#anyHeldDuringTask = true`), waits
    `MS` via an `AbortSignal`-interruptible local timer (waking immediately on
    cancellation), and in `finally` unconditionally sends `release KEY` (no
    second model round-trip).
- **`live/prompts.ts`**:
  - Document `hold_key KEY MS`, `key_down KEY`, and `key_up KEY` in the
    `[GEAR: REFLEX]` command reference.

### 20.3 Static-Screen Post-Hibernation Fresh Frame (`computer.inspect.request`)

- When `SCStream` wakes from idle hibernation onto a static desktop, macOS
  ScreenCaptureKit does not emit a new frame until either pixels change or an
  explicit `computer.inspect.request` (`{ request_id, tier: "standard" }`) is
  sent, which otherwise leaves `frame_gen` stale (`stale_display_frame`).
- `LiveSkydiveHost` sends `computer.inspect.request` alongside `wakeCapture`
  whenever `frameStore.capture()` requests a fresh frame (e.g. initial task
  frame after `> 1.5 s` idle) AND whenever `CompanionExecutor` retries after
  `stale_display_frame` or `stale_context` (waiting up to `600 ms` for the new
  `media.frame.meta`). `LiveSkydiveHost` routes `computer.input.nack` with
  `reason === "stale_display_frame"` to `CompanionExecutor` for retry rather
  than aborting the active task.

---

## 21. Real-Machine Hardening & Wave 3 Legacy Engine Removal

### 21.1 Actuator Lease Heartbeat & Late-Receipt Input Settlement (`live/companion-executor.ts`)

- **Stable Lease ID & Proactive Heartbeat**:
  - Use a stable per-session `leaseId` (`live-skydive-${sessionId}`) rather than
    incrementing `leaseId` across tasks on the same session.
  - Before every GUI dispatch in `#executeGui` and `#executeHoldKey` (and on a
    periodic `Math.max(1_000, Math.floor(leaseTtlMs / 3))` background timer
    while `#taskLease` is active), call `#ensureTaskLease()`:
    - When `#taskLease` is active, call
      `leaseManager.heartbeat(taskLease.leaseId, taskLease.epoch)`; on success,
      update `#taskLease = res.lease` and re-send `session.lease` (same `epoch`,
      refreshed `expires_at_ms`) whenever the remaining wall-clock TTL was below
      `Math.min(20_000, Math.floor(leaseTtlMs * 0.4))`.
    - When `#taskLease` is absent or `heartbeat` reports `LEASE_EXPIRED` /
      `NO_ACTIVE_LEASE` / `STALE_LEASE_EPOCH`, acquire a fresh lease via
      `#acquireTaskLease(false)`.
- **Late-Receipt & `releaseAll` Input Reservation Settlement (Zero Permanent Lockout)**:
  - Maintain `#unsettledByCmdId: Map<string, { sessionId: string; releaseInput: () => void }>`
    for every `cmdId` that reserved input via `leaseManager.reserveInput(...)`.
  - If `#waitForReceipt` resolves early due to `AbortSignal` cancellation
    (`settledByCompanion === false`), keep `cmdId` in `#unsettledByCmdId` so
    that when the companion's `computer.command.results` (with
    `code !== "effect_unknown"` and `code !== "command_result_timeout"`) or
    `computer.input.nack` subsequently arrives, `onCommandResult` /
    `onInputNack` immediately settles `releaseInput` and removes `cmdId` from
    both `#unsettledByCmdId` and `#unsettledInputsBySession`.
  - In `endTask()`, whenever `this.hasUnsettledInput(sessionId)` is true (even
    if `#mouseHeld` and `#anyHeldDuringTask` were false, e.g. a click or wait
    was aborted mid-flight), invoke `releaseAll()`; once the companion confirms
    `release all` (`receipt.ok === true`) or disconnects (`onDisconnected()` /
    `dispose()`), settle all remaining input reservations for that session so a
    cancelled task can never leave `DesktopActuatorLeaseManager` permanently
    blocked with `LEASE_HELD_BY_OTHER`.

### 21.2 macOS `.drive` Non-AX Keyboard Delivery, `press` Fence Error Classification & Calculator Backspace (`InputAndSafetyMonitor.swift`, `Guardian.swift`)

- **Window-level `.drive` `type` fallback**: In `InputAndSafetyMonitor.swift`
  `case "type":`, when `mode == .drive`, `cmd.element == nil`,
  `cmd.inputFocus == nil`, and the frontmost owner is non-Mail, non-protected,
  and non-secure (`!mail`, `!isPIDProtected(owner)`, `!secureInputChecker()`,
  `!backgroundSecureFieldChecker(owner)`), if `typingFocus(owner)` is `nil` or
  `axBuilder.keyboardTarget(...)` is `nil` (because apps such as Calculator,
  Terminal, or HTML5 `<canvas>` stages accept keyboard typing without an AX
  focused editable text field), deliver Unicode text via `postUnicodeText` over
  HID events with live validation (`canAct()`, `frontmostPIDProvider() == owner`,
  non-protected, non-secure).
- **`press` pre-start error classification**: Validate every segment of `combo`
  upfront via `KeyboardLayout.shared.resolveStroke` / `ModifierTracker.normalizeModifier`
  so `"unknown_key_combo"` is returned **only** for genuinely unknown key tokens.
  When `postKeyCombo` returns `.notStarted`, classify `beforeStart` accurately:
  `cancelledInput()` if `isCancelled(generation)`, `staleDisplayFrame` if
  `frameFence.currentSnapshot().frameGen != snapshot.frameGen`, and
  `staleInput()` otherwise (so `CompanionExecutor` automatically refreshes frame
  metadata and retries instead of failing with a spurious `ERR(cancelled)`).
- **Calculator digit-backspace exemption**: In `Guardian.swift`, exempt
  `com.apple.calculator` digit-backspace buttons (`role == "AXButton"`) from
  `blocksUnapprovedInput` so Calculator digit editing (`⌫` labeled `"Delete"` /
  `"删除"`) is not treated as destructive file/account deletion.

### 21.3 Wave 3 Legacy Engine Removal

- Delete legacy turn-based planner and wrapper modules:
  `packages/core/src/engine/{skydive-engine,planner-loop,dual-gear-coordinator,full-duplex-orchestrator,tier0-resolver,instant-commands,single-activation,context-compactor,follow,streaming-emitter,item-editor,ui-progress,calculation,timed-key,app-launch}.ts`
  and all legacy planner-bound test files.
- Retain only shared clean-room primitives consumed by `live/*` or public
  contracts (`arbiter-types.ts`, `ax-candidate-selector.ts`,
  `full-duplex-tuning.ts`, `host-event-bus.ts`, `prompt-composer.ts`,
  `readonly-probes.ts`), wire `packages/cli/src/commands.ts` directly to
  `LiveSkydiveHost`, and ensure zero feature flags, zero tuning toggles, and
  zero legacy fallback paths remain anywhere in `linger-skydive` or `linger`.

---

## 22. Local Visual Controller Beneath Fast/Slow (P0–P2)

A lightweight local visual control layer sits beneath the Fast/Slow dual-gear
loop without modifying model-side vision pre-encoding (`VisionQueue` /
`/v1/vision/preencode` / `linger-blob://`) or relaxing on-demand AX
(`ax_on_demand_v1`), actuator leases, privacy masks, or confirmation gates.

### 22.1 P0 — Single-Clock Monotonic Timing, Protocol Contract & Decoupled Capture

- **`live/observation-time.ts` & `live/metrics.ts`**:
  - Compute per-action timing telemetry strictly within the native monotonic
    clock domain (`modelFrameAgeMs`, `executionFrameAgeMs`, `nativeExecMs`,
    `localVisionProcessMs`) and track four independent rates
    (`nativeCaptureFps`, `localControlFps`, `jpegPublishFps`,
    `modelVisionOfferFps`).
- **`protocol/{types,contracts,codec}.ts` & `WireProtocol.swift`**:
  - Define `visual_primitive_v1`, `VisualPrimitiveCapabilityProfile`
    intersection, `ComputerCommandVisualPrimitive`, and
    `VisualPrimitiveOutcome` (`triggered`, `released`, `timeout`, `lost`,
    `uncertain`, `cancelled`, `missed_historical`, `unsupported`) with strict
    codec validation.
- **`LocalVisualController.swift` & `ScreenCaptureManager.swift`**:
  - Branch 320 × 180 grayscale frames after `CaptureRedaction.masking` +
    privacy checks and before JPEG encoding into `LocalVisualRingBuffer`
    (100-frame ring, max 2 pinned `F0` refs, sparse 3 × 3 global motion
    consensus, cleared on every `clearFrameLocked()` boundary).

### 22.2 P1 — Static Precision Grounding & Bounded Visually Verified Short Sequences

- **`live/observation-store.ts` & `live/visual-grounding.ts`**:
  - Pin the active Fast step's `F0` reference frame (max 2 pinned entries,
    cleared on scope/display/privacy change).
  - For clicks without a high-confidence AX hit (preserving AX priority), run
    `verifyStaticTargetFreshness` (`F0 → F_now` 25 × 25 exact 1 px NCC search
    within ±16 px plus competing-peak check) to follow small shifts or preempt
    vanished/ambiguous targets, and `refineStaticClickPoint` (multi-band
    perpendicular gradient analysis) to veto clicks on inter-control gaps
    (`gap_ambiguous`) and gently nudge near-border clicks into a verified
    interior without false positives on text glyphs.
- **`live/static-sequence.ts` & `live/host.ts`**:
  - Under on-demand AX (`ax_on_demand_v1`), permit bounded 2–5 step visually
    verified static click sequences (`MAX_STATIC_SEQUENCE_STEPS = 5`) with
    tiered pacing (`40 ms` distinct targets, `180 ms` repeated target within
    16 px to avoid OS double-click collapse).
  - Between every step, verify three layers: companion receipt OK, visual
    effect proof via 16 × 16 tiled Effect ROI diff (excluding a 24 px radius
    around the click/hover point and top menu bar), and next target
    `F0 → F_now` freshness. Any failure aborts immediately with a structured
    `effect_unknown` or `stale_context` report listing dispatched steps.

### 22.3 P2 — Native Dynamic Visual Tracker & Closed-Loop Primitives

- **`LocalVisualTracker.swift` & `InputAndSafetyMonitor.swift`**:
  - Define the pluggable `LocalTargetTracker` protocol and default
    `TemplateLocalTargetTracker` (multi-scale template init on `F0` from point
    or optional `bbox`, hybrid local-window NCC guided by global background
    motion and bounded velocity, 3-state `tracking` / `uncertain` / `lost`).
  - Replay `F0 → F_now` within a 30 ms hard budget before entering the live
    8 ms control loop (`setLocalControlBoost(true)` for the primitive's
    lifetime, guaranteed reset in `defer`). Strictly historical crossings prior
    to `F_now` return `missed_historical` and never trigger retroactively.
  - `hold_until` acquires a `ModifierTracker`-owned key hold and guarantees
    paired key-up on condition satisfaction (with bounded `<= 80 ms` lead
    compensation), target `lost`, timeout, focus loss, takeover, voice hold,
    `frameGen` change, or cancellation.
  - `trigger_once` holds zero input while tracking and fires one key press or
    coordinate click only when `.tracking` satisfies `enter`, `cross_x`, or
    `cross_y`; timeouts, `lost`, `uncertain`, `missed_historical`, and
    unsupported peers never fire blindly.
- **`live/{grammar,prompts,loop,companion-executor,host}.ts`**:
  - Add single-primitive DSL verbs `hold_until` and `trigger_once` (`hold_until`
    registered in `LIVE_HELD_INPUT_VERBS`), gate their prompt documentation
    strictly behind negotiated `visual_primitive_v1` (preserving prompt prefix
    cache when absent), project `norm1000`/pixel coordinates to global display
    points, disable blind `stale_context` auto-retry on visual primitives, and
    fail closed with `unsupported_visual_primitive` when the companion lacks
    `visual_primitive_v1`.
