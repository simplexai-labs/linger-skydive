# Offline live outcome replay

This command scores observed events from two recordings. It runs with Node 22+
without a build, model, network, microphone or desktop. The recorder owns the
input simulation. The scorer only reads JSON and never executes recorded actions.

## Try a synthetic split utterance

Save the following array as `cases.json` in a temporary directory. Keep
expectations independent of model output.

```json
[
  {
    "id": "split-1",
    "kind": "search",
    "transcript": ["Find the blue", "lighthouse"],
    "query": "blue lighthouse"
  }
]
```

Save these two lines as `events.jsonl` in that directory.

```jsonl
{"build":"main","id":"split-1","transcript":["Find the blue","lighthouse"],"queries":["blue"],"opened":[],"visible":"blue lighthouse","resultAt":400,"status":"completed"}
{"build":"trial","id":"split-1","transcript":["Find the blue","lighthouse"],"queries":["blue lighthouse"],"opened":[],"visible":"blue lighthouse","resultAt":520,"status":"completed"}
```

Run from the repository root, substituting the two paths.

```sh
node scripts/benchmark/live-outcomes.mjs cases.json main trial events.jsonl
```

The first recording reports completion but submitted a partial query. Only the
second passes. `improved` is 1, baseline `falseCompleted` is 1 and `deltaMs` is
null because comparing successful latency requires two successes.

## Recording contract

Use one manifest entry per paired trial, with a unique public `id` (letters,
digits, dot, dash, underscore). Match rows by id and optional `mode`. Give each
repeat a different id. When supplied, `transcript` in the manifest and both
records must contain identical final text segments in order. For legacy JSONL,
`source` in a manifest entry can point to a row's `goal` or `which` instead of
using its id. `side` and `condition` are accepted aliases for `build` and `mode`.
Multiple JSONL files are accepted. Other builds are ignored. Duplicate,
missing, or unlisted cases for the two requested builds invalidate the replay.
Choose one recording for each retest explicitly. No last-write-wins merging.

All times are milliseconds on the same elapsed clock for one trial.

| Kind     | Expectations                                                            | Observations and pass criteria                                                                                                                                                                                                                     |
| -------- | ----------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `wheel`  | `direction` of `up` or `down`                                           | Exactly one signed delta in `observed.wheels` and a nonzero final displacement `dy` of the same requested sign (down positive). Empty `observed.hits`. Repeated gestures fail even if net displacement is correct.                                 |
| `tab`    | `target` label                                                          | `observed.hits` contains just that label. Empty `observed.wheels`. If `executed` tuples are available, click count must match the hits.                                                                                                            |
| `search` | `query`, optional zero-based `open` index and `visible` substring       | Exactly one matching entry in `queries`. `opened` contains only the requested index, or is empty for a plain search. Final `visible` text contains the expected substring (defaults to the query). If `tasks` is present, only one task may start. |
| `motion` | `steps` such as `["up","auto","down"]`, optional `onsetMs` and `panels` | The first direction in each directed phase matches. Each auto phase has at least two direction events. Check release, selection and stop as described below.                                                                                       |

For motion, `marks` contains `[time]` for each final, then STOP, then
`[time,state]` at the observation deadline. An optional `onsetMs` excludes the
speech lead-in before the next final or STOP. State includes `downs`, `ups`,
`key` (held key or null) and ordered `events` of `[time,key,panelNumber]`.
Use ArrowUp/Down/Left/Right or lowercase WASD outside panels (number 0).
Any input at or after STOP, unequal down/up counts or a held key fails.
For selection trials, give opening times in the manifest's `panels` and
accepted 1-based panel numbers in state.panels. Each panel must accept one
numeric choice and movement must resume before the next panel or stop.
These checks establish activity, not strategy quality.

## Interpreting the report

- `passed` counts complete observed outcomes. `reportedCompleted` counts explicit
  completed statuses. Search can use the last `turns` entry's second field.
  Missing overall status stays unknown and is excluded from `withStatus`.
  Completed motion subturns do not settle a whole session. `falseCompleted`
  counts completion claims failing the chosen criteria. Inspect `issues` to
  distinguish a redundant input from a missing outcome.
- `firstCorrectMs` uses the first observed wheel or click time
  (`observed.firstSeen`) if the first input matched, `resultAt` for the first
  exact search submission observed on the page, or the first correct direction
  after the first final. A compound search additionally reports `goalMs` from
  `detailAt`. `resumeMs` measures time from each choice to subsequent movement.
  Unknown timings stay null. `deltaMs` is candidate minus baseline on successful,
  timed pairs. Compare within one kind and timing definition.
- Exit code 1 indicates a replay input error. A valid comparison with observed
  regressions exits 0. Inspect `regressed` and each pair for release decisions.
  Keep raw traces private. Only use non-sensitive case ids for shared reports.
