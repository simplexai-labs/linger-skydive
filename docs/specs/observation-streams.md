# Live observation streams

A live request takes a snapshot of available input at a step boundary. New
observations continue to arrive during generation and are eligible for the next
step. The executor can use later observations to reject an outdated action.
An in-flight chat request keeps its original input.

## Screenshots

The existing companion capture, exclusion checks, JPEG scaling and SHM path
remain in place. The host records admitted observations before returning from
pixel deduplication. A repeat can advance the companion sequence and native
capture clock while retaining the same image sequence. `waitFresh` accepts
that observation. `waitChangedAfter` additionally requires a different image
sequence. Both support cancellation.

A newer sequence with an older capture timestamp cannot replace the current
input target or end a privacy hold. Equal timestamps are allowed. A crop
cannot release a privacy hold, even when the crop itself is newer.

On `capture.state` with reason `wake_refresh`, the optional `frame_gen`
gives the new minimum frame generation. The power `generation` is independent.
Older companions can omit the field. The host retains its previous minimum
and the lower bound inferred from the last visible frame.

An unexpected foreground stream stop can initiate one recovery attempt
after 750 ms. Restart requires the same active session, display and capture
state, with screen recording and privacy checks passing again. A user stop,
background target, or hibernation drain cannot initiate this recovery.
Releasing a task's lock on the same display or changing the foreground app
can preserve the detached stream's original deadline. The old app's frames
stay invalid. Recovery never replays an interrupted action.

If typing has an uncertain outcome, a newer capture of the same target can
go to Slow for review even when the pixels are identical. This never releases
a queued Enter or permits retyping the same text in that run.

When the host has to draw a landing marker locally, it can sample the
64 × 36 luma grid from the painted pixels before JPEG compression. The
ingest path still checks dimensions and downsizes oversized images. Native
grids keep precedence, and a rewritten JPEG drops the SHM handle to the
original pixels. The click-safety patch check still uses the actual JPEG.

For local foreground driving, the host can measure a single regular grid
of button faces in a safe frame without relying on the application name.
It reports row and column centers and leaves label recognition to the model.
The agent can mark a click within the measured grid with `control=button`
to skip single-target refinement. Ordinary clicks retain that refinement.
For an ungrounded click in a clear gap, the host withholds the action and
allows one correction on a compatible frame within the step budget.
An intentional `control=point` or dynamic `control=motion` click skips
grid measurement. All normal privacy and input checks still apply.
Grid checks never snap to a neighbor, chain clicks or request an AX table.

The observation store retains up to 16 recent frame references under a 12 MiB
budget, always retaining the newest frame. The host discards incompatible
history on a change of target, geometry, display, generation or exclusion
epoch. A normal single-frame step can advance to a newer compatible frame
before constructing its prompt and action basis. Motion sequences, crops and
already committed voice attachments keep their own provenance.

The fast step and the arbiter each check the admitted frame after any bounded
vision join. They take the newest compatible frame once, even if it lacks an
embedding. The prompt, JPEG, action basis and AX hint all use that frozen
selection. The HTTP transport never waits for a second image. A scope reset
during a join invalidates the pending selection, even if the original app
returns. If only the ring capacity was exceeded, the host can select a
newer, fresh image with matching dimensions in the same uninterrupted
scope and an identified process and bundle.

A newer unmarked capture can supersede a one-shot landing marker. Keep the
point in its original coordinate space through the next completion check,
and only tell the model to inspect a crosshair when it matches the displayed
frame. Coordinates alone do not establish that the action succeeded. The
original image and its embedding key stay intact.

## Review and action timing

When Slow returns, Fast refreshes the last motion sample from the same
capture scope. A single sequence number survives eviction during a long
review. An identical image advances the action basis without another upload.

After GUI input, the companion's capture time and settled sequence must
both meet the receipt when available. A late capture cannot satisfy the
wait or validate an AX hint. The existing deadline still applies. On
timeout, the loop pauses if it would otherwise promote a known pre-action
image. Legacy peers use host timing and an explicit stale warning.

For continuous directional control, sample cached brightness grids at
least 120 ms apart over the last 1.5 s. Prefer native capture timestamps
and use host arrival times only for legacy sequences. Never mix clocks.
Check the latest five samples first. If they provide no velocity, three
samples spanning the interval may reveal slow horizontal or vertical drift.
Report only past speed for a single pair of opposing edges shifting by one
cell per interval. Motion hints never dispatch input.

A timed direction hold can use the first fresh post-release frame. The
previous frame-to-input latency excludes the hold itself. After a hold
marked `control=motion`, a slow local normalized turn may use a smaller image if
no pre-encoding is ready. Action checks keep the original pixels. The model
chooses direction and duration. The host reports recent successful holds
as requested milliseconds per key, counting both keys of a simultaneous
hold. These totals cannot prove displacement. Reset them on capture
scope changes, interruption or an unrelated action. Explain the optional
two-command turn once, without suggesting a rhythm for ordinary holds.
Task wording and application names never enable a second key. Observed
motion can inform the next decision but cannot authorize another key or
shorten a hold.

## Accessibility on macOS

The latest approved capture anchors the target and window permissions.
Foreground drive defaults to on-demand AX when both `ax_revision_v1` and
`ax_on_demand_v1` are negotiated. Non-drive modes, legacy peers and hosts
started with `SKYDIVE_AX_ON_DEMAND=0` keep frame-driven scans.

With frame-driven delivery, observer events can invalidate and refresh a
foreground tree while the image stays unchanged. Value events coalesce over
40 ms. Event-driven rescans respect a 450 ms cooldown. A forced scan can
preempt a delayed scan. With revision support, an active turn or pending
submission triggers a missed-notification check after 2 s with full
subscription coverage or 500 ms otherwise.

Scans run serially, with one pending wakeup. An event during a scan invalidates
its result.

| Message          | Effect                                                                                                |
| ---------------- | ----------------------------------------------------------------------------------------------------- |
| `ax.invalidated` | Retire the prior generation and its control binding.                                                  |
| `ax.elements`    | Publish a sanitized table, scan ID, semantic revision, generation and native monotonic interval.      |
| `ax.verified`    | Refresh hints for the same verified table and revision. The original handles keep their frame number. |
| `ax.unchanged`   | Preserve the existing scroll-only geometry proof.                                                     |

Legacy peers retain frame-based AX delivery. Ordinary Fast steps wait zero
milliseconds for AX. Automatic delivery keeps the original Fast hints.
On-demand delivery omits them by default. Set `SKYDIVE_FAST_AX_HINTS`
to `1` or `0` to override either default independently of executor lookups.
Hosts read both flags during construction. Hints contain only fixed state
labels from a recent, complete table. A verified revision reuses its fixed labels after the timing
checks. A changed image can use hints if the same identified target
was scanned across its capture time and the scan took at most 250 ms. Click
and typing bindings retain the existing stricter checks. A step freezes the
original table for target comparison even if another scan arrives for the
same screenshot. A click bound to an exact AX element skips the on-demand
coordinate preflight capture, which would retire its own table. A frame or
table change before dispatch still invalidates the binding.

Exact clicks and explicit scrolls recheck their bindings after waiting for
foreground input permission. A stale proposal rejected locally before any
send pauses the task with zero actions. Only the executor can establish
that no command was sent. An identical error string in a companion receipt
cannot authorize a retry or erase the attempted action.

### Default AX policy for foreground drive

Foreground drive on macOS defaults to on-demand AX. Leaving
`SKYDIVE_AX_ON_DEMAND` unset is equivalent to setting it to `1`.
Set `SKYDIVE_AX_ON_DEMAND=0` and restart the host to restore automatic
tables. The host requires both `ax_on_demand_v1` and `ax_revision_v1`.
Background operation, other platforms and older peers retain automatic
delivery and their original Fast hints. Generic peers only advertise
on-demand support if they implement correlated replies.

Change drive mode through session settings. A host-only temporary
override across the drive boundary returns `mode_changed` on negotiated peers.

1. Keep the current approved frame as an anchor. Frames, image-only
   inspections, notifications, microphone activity and coverage timers never
   initiate an actionable table walk in this mode. Notifications still
   invalidate the previous generation and feed command settlement.
2. The first local planner may request a table for an explicit scroll or an
   exact control name. It sends `computer.inspect.request` with standard tier,
   `request_id` and `ax_frame_seq`. A new frame, invalidation, cancellation,
   disconnect or 80 ms deadline retires that request. The reply must be a
   fresh `ax.elements` with the same request ID, frame, PID and bundle.
   A miss falls through to Fast. There is no automatic rescan.
3. After local input, request fresh evidence against the post-action frame.
   Missing evidence cannot confirm the action or justify repeating it.
   Coordinate clicks and scrolls can read the numeric state of a single
   permitted toggle or scrollbar before and after input. Only a change bit
   enters the receipt. Keyboard input keeps its existing focus checks.
   Speculative action chains that rely on continuous AX evidence stay disabled.
   The model may propose two short holds on perpendicular axes in either
   order using one key family (arrows or WASD). The first command must
   include `control=motion` and the model must supply both commands.
   The first hold lasts 50–300 ms and the second 50–400 ms. Only a queued
   second command after a successful release can trigger a focus check.
   Wait for a capture meeting the release boundary in the same scope. Reuse
   an aligned table or request one local table with an 80 ms deadline.
   New frames never trigger retries. Lost focus evidence, a changed lease,
   speech, takeover or a missed 250 ms total deadline cancels the second key.
4. Privacy checks also apply to idle and warmup frames. Standard captures,
   crops, guardian patches, click checks and label preparation share a
   mask snapshot and recheck its validity before use. In on-demand mode,
   static secondary peeks are withheld because the active display filter
   cannot authorize a different display. Accessibility permission loss
   retires coverage, withholds unverified pixels and reports
   `permissions.status`. Revocation never enables an unmasked fallback.
5. A cache miss queues discovery on the serial AX worker and discards the
   current sample. On success the companion requests a fresh sample.
   Coverage is scoped to the foreground PID and filter generation. Observer
   invalidation retires the proof immediately. Its lifetime from discovery
   is at most two seconds with full event registration and 500 ms with
   incomplete coverage. Cache hits never extend it. These limits apply only to
   privacy checks and do not trigger actionable table requests.
6. Privacy traversal follows sheet links, inspects empty dialog fallbacks
   and separately probes permitted focus. It reads no text or values.
   An unreadable node gets one retry. Uncertain subtrees are masked inside
   their nearest clipping viewport. If no safe boundary exists or the walk
   exceeds its deadline, no image is authorized. This can reduce frame
   availability during heavy layout changes.

Retain frame-driven delivery and verification messages until permission
revocation, multiple displays, capture recovery, resize coverage and the
first-action latency tail have been validated on the shipping app.

### Interpreting counts

Native `AXActivity` logs cumulative requests, starts by trigger, coalescing,
discarded and duplicate results, publications, node counts and elapsed time.
Count privacy passes and local checks separately. Host `axScans` counts
accepted tables and excludes walks that never published. `axTableRequests`
counts sent requests. Each send increments one of `axControlRequests`,
`axScrollRequests`, `axPostActionRequests` or `axDirectionRequests`.
`axRequestTimeouts` counts expired timers. `axRejectedTables` counts
matched replies rejected during validation. `axLateTables` counts
unmatched replies reaching the demand filter. A timed-out request may
also yield a later unmatched reply, so these counts can overlap.

`axTablesConsulted` counts distinct tables used for instrumented lookup,
directional focus checks or verification. `axTablesEffective` counts distinct
tables used for a confirmed local action or a target-swap veto. A successful local operation can use two
tables. Use `axLocalPlans`, `axLocalConfirmed` and `axTargetSwaps` for action
counts. These metrics alone cannot establish a gain in task success.

## Vision pre-encoding

The host offers frames during active tasks, speculative and watch runs,
eligible speech windows and the existing post-task warmup. Private HTTP
OpenAI-chat readers need explicit or detected frame deduplication support.
The client keeps one running encode, one recent priority candidate and the
latest ordinary candidate. During a short burst it can start an ordinary
encode every 100 ms. After 750 ms of continuous changes, it samples a fresh
arrival at least 450 ms after the previous start, or flushes the latest
candidate after 180 ms of quiet. A transition to low motion (less than 0.5%
grid change) restores fast sampling for one frame. Action verification and
eligible speech take priority without interrupting a running encode. During
a streaming wait, the host offers each candidate once. The loop reserves
the legacy active-settle path for readers without streaming observations.

The first eligible offer can start or share the reader's `/health` probe.
While discovery is pending, the queue keeps the same two candidate slots
and waits for confirmed support before checking load or uploading images.
Clearing the queue or switching readers discards the pending candidates.

A preflight target check still enters the observation store and the normal
action safety checks. Its request ID starts with `preflight-`. The host skips
speculative uploads for these checks and duplicate ordinary captures, while
explicit verification frames and landing markers still take priority. Before
a queued encode starts, the client also checks the foreground transport's
session-specific confirmed blob cache. Skipping an upload never creates a
vision-ready receipt.

After a successful GUI action without a native settled frame, a capable reader
can start one pixel-free load check in parallel with capture. The next action
frame can use the check once within 125 ms of its start, including the first
ordinary update after keyboard input. A new call, invalidation, reader change
or session mismatch prevents reusing that check. A negative response still
blocks the upload. This adds no sleep to capture, verification or inference.

Busy and failed attempts back off from 700 ms to 2.8 s. When foreground
inference ends, the client can recheck the latest candidate for that session
immediately after a busy load probe. The post-task warmup also offers the
latest admitted frame. Both paths still check load and respect HTTP rate
limits and error backoff. A successful encode resets the backoff. There is
no periodic upload of a stationary desktop.

The existing reader owns embeddings. The host accepts a streaming pre-encode
receipt only for `ready` and the exact image ID (or, on the zero-copy loopback
`vision_shm://` fast path, a valid `ready` `image_id` without eager Base64
re-encoding). A foreground request can join a running upload of the same bytes
and session for up to `visionJoinMaxWaitMs` (default 85 ms, returning
immediately when the encode completes). It otherwise proceeds through normal
image transport. The existing session blob cache, inline or SHM fallback and
HTTP 409 recovery still apply.

The full-duplex runtime snapshot exposes `observations` counters for captures,
AX publications, verification, invalidation, hints, vision offers, busy
responses, ready receipts, rejections and joins. A ready receipt confirms
pre-encoding at that point in time. Only reader-side metrics can establish
a subsequent GPU cache hit.
