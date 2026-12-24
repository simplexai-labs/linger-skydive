# Text-only candidate scoring

The experimental `pnpm logits` command runs a separate PolyStrata #1025 classifier. It leaves the standalone Fast and Slow models unchanged. It has no connection to the microphone, screen, accessibility tree or desktop executor. A high score alone cannot authorize a click.

## Run

Build with `pnpm build`. The optional local deployment must provide `~/.local/share/polystrata-1025-4fc2c354/skydive-logits.mjs` and its companion files. The helper manages the private key, SSH tunnel, startup and calibration. Only the logits command loads it. Use synthetic text since the classifier receives the state, instructions and candidates.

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
