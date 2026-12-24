# Streaming voice actions in LiveLoop

With **Speculative Voice Prefetch** enabled, LiveSkydiveHost can act on a partial transcript. Use Drive with a compatible companion. For Apple Speech, the host and macOS companion negotiate `voice_partial_v1` alongside the existing hold, stop and cancellation capabilities. Age, revision and utterance checks reject obsolete snapshots. A native final or cancellation closes that utterance. Local sidecar and Realtime transcripts continue to use their existing inputs. No audio leaves the configured speech path because of this change. An active remote planner can receive partial text, and existing visual tasks can include screen context.

## Two layers

1. **Local rules.** “打开日历” and “麻烦你把日历打开” both resolve to Calendar on the device. An exact app alias and a complete launch instruction are required. This step makes no inference request, including when a subscription is configured. Start a cancellable 160 ms timer at the first complete target. A non-empty following clause shortens this to 120 ms from the original start. Repeated snapshots keep the same start time. An advancing snapshot confirming 160 ms of audio can also release the action. A different target replaces the timer. Stop, negation, final text, typed input or a new utterance cancels it. Without another snapshot the timer can still dispatch, so later withdrawals and ASR rewrites can arrive too late. A new verb after a known app can split a clause without punctuation. Legacy platform-specific sites, other exact catalog launches and clear commands retain their instant paths. Quoted commands, negation, dictation, unsafe actions and ambiguous targets are withheld from speculative dispatch.
2. **LiveLoop.** Complex instructions and unresolved targets go to the existing planner. Ordinary screen commands retain the existing speculative Fast path and the final Fast/Slow loop. A successful launch receipt lets the final request skip the confirmed prefix and submit the rest. An unsuccessful receipt leaves the complete request intact. For example, “打开日历，然后查周五的会议” can open Calendar while the user speaks and leave the query for the final text.

A clear interruption such as “等等” invalidates pending speculative work and aborts an active stream. A known standalone replacement for the interrupted task can then run immediately. An explicit edit to an app within the current utterance gets a 160 ms revision guard. Subsequent edits can replace it. Already delivered OS actions cannot be undone by cancelling a generation. A user changing their mind late can still see an unwanted app open.

## Run

With a signed-in Codex CLI and a packaged macOS companion, select a supported model and use the same voice path as a local model.

```sh
SKYDIVE_LOCAL_LIVE=1 pnpm open-skydive serve --provider codex-cli \
  --model "$SKYDIVE_MODEL" --mode drive --launch "$SKYDIVE_APP"
```

For a local compatible server, `bash scripts/live-voice.sh` builds and launches the macOS companion. Set `SKYDIVE_MODEL` and `SKYDIVE_BASE_URL`. The CLI uses the macOS companion for Apple Speech when launched with `SKYDIVE_LOCAL_LIVE=1`. Speech recognition prefers on-device recognition where supported and may fall back to Apple's standard recognition. No separate ASR server or API key is required.

Use **Option+Space** to open the composer. Select the Simplified Chinese input source before starting the microphone for Chinese commands. Allow Microphone and Speech Recognition when macOS asks. In Dry-run, try dictation without posting OS input. To act on partial speech, allow Screen Recording and Accessibility, choose **Drive** in Skydive Settings and keep **Speculative Voice Prefetch** enabled. Start the mic and try “麻烦你把日历打开，然后查明天的安排”. Press Esc twice to stop. A subscription planner may receive transcripts and screen content when LiveLoop needs them.

## Reproduce the replay

Build both checkouts with `pnpm install --frozen-lockfile` and `pnpm build`. Point `SKYDIVE_A` and `SKYDIVE_B` at their respective `packages/core/dist` directories. Set `SKYDIVE_MODEL` and `SKYDIVE_BENCH_URL` in the process environment for an isolated local server. If authentication is required, supply `SKYDIVE_BENCH_API_KEY`. The default endpoint is `http://127.0.0.1:18427/v1`.

```sh
node scripts/benchmark/live-voice.mjs partial.jsonl partial 3
node scripts/benchmark/live-voice.mjs adapter.jsonl adapter 3
node scripts/benchmark/live-voice.mjs final.jsonl final 3
python3 scripts/benchmark/live-voice-report.py partial.jsonl adapter.jsonl final.jsonl
```

The last timestamp in each fixture is the final transcript. The 47-case partial suite ends at that boundary. The 14-case final subset follows the final through the first action, completion or a 5 s budget, with 80 ms of grace. The nine-case adapter check uses a simulated subscription for idle launches and a controlled stream for the active interruption. It fails on any new model call. The replay feeds cumulative transcripts through an in-memory companion and records executor dispatches. The old stream is controlled to attempt a stale keypress after the interruption cue. Detecting an abort at teardown does not count as a takeover. This protocol measures controller latency and app selection. It excludes microphone recognition, real app startup, live screenshots and full task completion.

The [earlier V2 results](live-voice-v2-benchmark.md) describe the retired PlannerLoop and a different baseline.
