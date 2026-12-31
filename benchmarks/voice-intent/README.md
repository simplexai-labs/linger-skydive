# Local voice intent evaluation

## Default behavior

With voice enabled, the standalone and serve CLIs discover JEV at startup
and when the selected model changes. They send an empty choice request to the selected model's
`/v1/classifier` API. They use its existing authorization and preserve model
aliases and gateway paths. Discovery is limited to local and private network
OpenAI-compatible services and recognized PolyStrata endpoints. It does not
search other ports or follow redirects. It never includes a transcript,
task history or images. Each result must name an offered label, have valid
confidence and margin values, and report zero generated tokens. The server
can score without KV snapshots.

- `SKYDIVE_JEV_ROUTING=auto` (default) accepts calibrated JEV results. On
  local and private LAN endpoints it also accepts raw joint scores when
  `model` matches the requested ID, `calibration.key` is `uncalibrated`,
  and both `calibration.calibrated` and `answers.intent.calibrated` are
  explicitly false. These checks apply to the probe and every subsequent
  result. Hosted endpoints still require calibration.
- `SKYDIVE_JEV_ROUTING=strict` requires calibration everywhere.
- `SKYDIVE_JEV_ROUTING=off` disables JEV discovery and chat follow-up routing.

To limit raw scores to one deployment, set both
`SKYDIVE_JEV_UNCALIBRATED_BASE_URL` and `SKYDIVE_JEV_UNCALIBRATED_MODEL`.
A partial or mismatched pair requires calibration. These variables never
select or redirect the endpoint. Leave both unset to use the default scope.

The discovery and intent logs include `calibrated`. Raw confidence reflects
model preference and may be unreliable as a probability. Successful requests log
elapsed `ms` and server `promptMs` when available. Fallback logs include the
route, elapsed time and task status. With JEV active the host cancels idle
prefix warmup when speech starts and defers new warmup while listening to
an utterance, transcribing it or waiting for its classification.

If discovery fails, an active task can use the selected local chat model
for follow-ups. Other utterances use local triage. Successful discovery
enables a single joint request per eligible final. The service receives the
final transcript and bounded task context. With a forwarded API, this
includes the upstream service.

An explicit `SKYDIVE_JEV_BASE_URL` selects a separate trusted HTTP loopback
classifier and skips discovery. Its optional `SKYDIVE_JEV_MODEL` and
`SKYDIVE_JEV_API_KEY` are independent of the selected model. Set the model
ID to use raw joint scores with this override. The host leaves the model
server configuration unchanged. Use `SKYDIVE_JEV_ROUTING=serial`
with this override only to compare the older two-stage path. Both stages
share the 450 ms deadline. A failed secondary score leaves the request
unexecuted.

Only one dependent follow-up is held in memory until the same task succeeds.
Stop, replacement, privacy suppression
or a failed prerequisite prevents dispatch. A fresh request after an unsuccessful
turn gets a scheduling score with `task_ended` set. Only a NOW decision can start
the new turn. It never resumes the previous action. The controller keeps local emergency stop and echo/privacy
guards. It defers speculative partial actions until classification when enabled.
A classification timeout, HTTP or
protocol failure falls back to the original triage for the same utterance if
the session and task still match. Aborted or superseded decisions are ignored.
A progress query only reads current task evidence or a task that ended within
30 seconds. It only replies for a named button with a confirmed click outcome.
Task state, queue and clarification decisions do not generate replies.
A progress query never authorizes a pending action. No explicit confirmation
comes from a model score.

By default, JEV scores one choice combining intent with
the applicable scheduling decision. It supplies one score per
pair. Idle, ongoing, completed and interrupted tasks have separate fixed
prefixes. Only task lifecycle selects the prefix. All state values and the
transcript stay after the stable boundary. A new final arriving during a
Slow request holds its verdict until the initial intent decision settles
within the existing deadline. A correction or supplement invalidates the
old verdict without restarting the task or resetting its budget. Progress
queries and ignored input leave the verdict intact.

## Running

Build with `pnpm build` and run from the repository root. Standalone benchmark
scripts use an explicit `SKYDIVE_JEV_BASE_URL` such as `http://127.0.0.1:18525/v1`.
Set the classifier model and key if needed. Never pipe credentials to a log.
The tests use text or generated fixtures, no desktop automation or microphone.

```sh
HOLDOUT=1 FOLLOW_UPS=1 INTERRUPTED=1 node benchmarks/voice-intent/run.mjs > decisions.jsonl
FOLLOW_UPS=1 REPS=2 node benchmarks/voice-intent/host-replay.mjs > followups.jsonl
INTERRUPTED=1 node benchmarks/voice-intent/host-replay.mjs > interrupted.jsonl
REPS=3 node benchmarks/voice-intent/host-replay.mjs > host.jsonl
PAIRS=24 node benchmarks/voice-intent/contention.mjs > shared.jsonl
node benchmarks/voice-intent/summarize.mjs decisions.jsonl host.jsonl shared.jsonl followups.jsonl interrupted.jsonl
```

- `run.mjs` pairs cached and uncached scores with identical stable boundaries
  and alternating order. The model is scored even on emergency stops. The
  route column simulates the host stop override and timeout using elapsed
  time. The effective column includes scheduling, and ms includes both calls.
  With FOLLOW_UPS=1, 40 additional cases score semantics and policy separately.
  INTERRUPTED=1 adds 18 cases after a cancelled, paused, or failed task.
  The scoring deadline is 5 s so slow calls can still be measured.
  Actual host timing and side effects are measured separately in `host-replay.mjs`.
- Provide a directory as the first argument to `run.mjs` to include historical
  data. It must contain the Decision Mode `main/samples.json` as `legacy.json`,
  the 47-entry `live-voice-cases.json` as `replay.json`, and the ten-text
  array from #26's in-flight replay as `route.json`. These local fixtures
  are excluded from source control. Set `SKIP_LEGACY=1` to omit the separate
  original three-task replay. Set `CACHE_ONLY=1` for just the cached arm.
- `host-replay.mjs` holds a foreground task open with a scripted Fast stream.
  A synthetic companion presents an AX Play button and returns a cancelled
  click. It exercises the real host through in-memory transport. Setting
  `REPLAY_SCORES` substitutes a saved decisions file for the network and
  cannot measure model latency. `BASELINE_ONLY=1` runs the original rules.
- With `FOLLOW_UPS=1`, host replay uses three browser/search phrasings both
  during and after the first task. It checks task order, goal text, no fallback
  and exactly one simulated type/press sequence. Requires the real classifier.
  Fast and Slow are scripted, so this does not prove a web page was loaded.
- With `INTERRUPTED=1`, host replay sends a pointer takeover during the
  first turn. It checks the cancellation, outcome of the next final and
  absence of any automatically repeated action. A second turn uses a
  scripted completion to isolate the routing decision.
- `contention.mjs` issues four-token streaming chat requests using production
  Fast and Slow text templates, varying timestamps and interleaving which
  arm goes first. This is a shared-instance contention probe. It excludes
  vision, screen pre-encoding and complete task runtime.
- `summarize.mjs` reports nearest-rank P50 and P95, in that order. Keep
  warm-ups, model accuracy, simulated routing and physical effects separate.

## Scoring

The 54 development cases include a synthetic Play button example. The 38 extra cases are kept in
a separate file. The 74 ambient cases use the repo's Chinese and English
prompts with unrelated audio scored as IGNORE under the proposed semantics.
Original labels are retained in the raw rows. Neither system has speaker ID.

Score the original 120 Decision Mode cases under their own labels. In a
separate comparison, group independent operations in 36 intent items under
NEW, and compare 36 revisions by whether they invalidate the old action
(STOP, CORRECT, NEW) or keep it. The 48 ASR cut items only belong to the
legacy comparison. Evaluate the 47 cumulative-ASR fixtures at their final
transcript only, with replacement goals, withdrawn actions and dictation
relabeled for the new semantics. The #26 replay uses an unrelated meeting
task as a concrete busy context. Eight explicit requests should start a new
task. The other two should neither replace nor stop the task. Do not pool
these metrics as a single classification accuracy.
