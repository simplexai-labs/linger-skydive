# Linger-Skydive Authoritative Benchmark Suite & Runbook

This directory defines the canonical **model, grounding, and real-time interaction benchmark suite** for `linger-skydive` (**4 core `skydive-691-v1` suites · 691 deterministic items**), along with an extensible machine-readable registry in [`suites.json`](suites.json) so additional suites can be appended without rewriting the evaluation workflow.

> **Repository scope boundary:**
>
> - **This repository (`linger-skydive`)** owns all vision grounding, real-time Arena, and engine capability benchmarks (`OSWorld-G`, `ScreenSpot-Pro`, `Skydive-Arena`, `SkydiveCapBench`, `ambient-eval`, and `live-outcomes`).
> - **Linger Desktop (`simplexai-labs/linger`)** owns host integration, Settings › Models/Voice/Skydive linkage, OS permissions, live capsule host plumbing, and upgrade regression scenarios (see `simplexai-labs/linger/.agents/skills/verify-linger/features/skydive.md`). Passing headless benchmarks here does **not** replace host Desktop integration verification.

---

## 1. Hard Operational Rules

1. **Dedicated Benchmark Host & Single-Tenant GPU Serialization**
   - Run heavy macOS builds (`pnpm build` + Swift packaging) and multi-minute Playwright suites on a dedicated benchmark machine (macOS Apple Silicon or Windows 11 x64), never on an interactive development laptop.
   - **Never run two benchmark suites concurrently** against the same local VLM gateway. Concurrent GPU queueing inflates TTFT, triggers false `90 s` timeouts on `Skydive-Arena`, and invalidates physical-clock suites (`SkydiveCapBench`).
2. **Resumable Execution & Isolated Output**
   - Launch multi-minute suites detached (for example `nohup bash ... > run.log 2>&1 < /dev/null &` with a recorded PID file) and skip stages whose output JSON already exists (`rm` the target JSON to force a rerun).
   - Store pulled raw JSON archives and generated reports outside the Git worktree (and outside `--arena-root`).
3. **Report Labeling & Credibility Hygiene**
   - Label comparison rows cleanly by system name (`Linger Skydive`, `Freefall`, `Skyfall`, `Baseline System-2 CUA`, plus anonymized external reference baselines where required by repository brand hygiene, and **OpenAI Official Skydive** `814.7` as the sole closed-source reference). Do **not** include machine names or commit hashes in presentation tables, and never mix unrelated model-family citations into the same comparison table.
   - Always report **Wilson 95% confidence intervals** and **paired two-sided exact McNemar `p`-values** (with discordant pair counts) on `OSWorld-G Full-564` and `ScreenSpot-Pro 4K`.
   - Always execute the **3-sample coordinate sanity check** (`0FOB4CLBT2-0`, `0FOB4CLBT2-1`, `0FOB4CLBT2-2`) after any change to `prompts.ts`, `frames.ts`, or `host.ts` coordinate math.
4. **Headless vs. Physical Capture Separation**
   - All 4 authoritative suites run headless/isolated for deterministic reproducibility and zero desktop-focus interference.
   - Physical `ScreenCaptureKit` / `CGEvent` / Metal overlay or Windows `WGC` / `Win32` / `Named Pipe` validation is run separately (see [`docs/macos-acceptance.md`](../docs/macos-acceptance.md) and [`scripts/e2e-macos-smoke.sh`](../scripts/e2e-macos-smoke.sh)).

---

## 2. Authoritative 4-Suite Matrix (`skydive-691-v1` · `691` Deterministic Items)

| Suite ID                | Suite                    |              Items | Role                            | Primary Harness / Entry                                                                                                                                    | Key Gate / Statistical Requirement                                                                                     |
| :---------------------- | :----------------------- | -----------------: | :------------------------------ | :--------------------------------------------------------------------------------------------------------------------------------------------------------- | :--------------------------------------------------------------------------------------------------------------------- |
| `skydive-capbench-v0.1` | **SkydiveCapBench v0.1** |                 17 | Fast smoke gate (~45 s)         | External live-companion UDS / Named Pipe smoke runner (`multi_step`, `live_dynamic`, `visual_guide`, `mid_task_pivot`, `safety_restraint`, `pixel_canvas`) | `>= 15/17` (`16/17` target), `0` parse errors, `multi_step` mean `<= 2.5 s`                                            |
| `osworld-g-full-564`    | **OSWorld-G Full-564**   | 564 _(54 refusal)_ | 1080p grounding & refusal       | [`scripts/benchmark/grounding.mjs`](../scripts/benchmark/grounding.mjs) (`--byok --manifest <file.jsonl>`)                                                 | Wilson 95% CI, paired McNemar `p`, 3-sample coordinate sanity (`0FOB4CLBT2-0/1/2`)                                     |
| `screenspot-pro-4k-97`  | **ScreenSpot-Pro 4K**    |     97 _(seed 42)_ | 4K high-DPI ROI grounding       | [`scripts/benchmark/grounding.mjs`](../scripts/benchmark/grounding.mjs) (`--byok --roi-zoom --manifest <file.jsonl>`)                                      | Wilson 95% CI, paired McNemar `p`, Stage-2 1:1 ROI zoom enabled                                                        |
| `skydive-arena-13`      | **Skydive-Arena 13**     | 13 _(ZH, 24-step)_ | Real-time interactive (Dim A–E) | [`benchmarks/arena-harness/src/cli.mjs`](arena-harness/src/cli.mjs)                                                                                        | Offline static root (`0` external requests), explicit `--max-steps 24 --task-timeout-ms 90000 --step-timeout-ms 60000` |

Additional specialized harnesses in this repository:

- [`benchmarks/ambient-eval/`](ambient-eval/) — Ambient screen-watch scenarios (`scenarios.json`, `inject.mjs`, `score.mjs`).
- [`scripts/benchmark/live-outcomes.mjs`](../scripts/benchmark/live-outcomes.mjs) — Offline deterministic paired live-outcome replay scorer (see [`scripts/benchmark/live-outcomes.md`](../scripts/benchmark/live-outcomes.md)).
- [`scripts/benchmark/desktop.mjs`](../scripts/benchmark/desktop.mjs) & [`scripts/benchmark/paired-model.mjs`](../scripts/benchmark/paired-model.mjs) — Desktop and paired-model A/B helpers.

---

## 3. Verified Reference Baselines (`Qwen4-35B-A3B` `UD-Q4_K_XL`, Single-Tenant Serialized)

| Agent                                             |    `SkydiveCapBench v0.1` (17)     |   `OSWorld-G Full` (564 / Refusal 54)   | `ScreenSpot-Pro 4K` (97) |                      `Skydive-Arena 13` (ZH 24-step)                      |
| :------------------------------------------------ | :--------------------------------: | :-------------------------------------: | :----------------------: | :-----------------------------------------------------------------------: |
| **OpenAI Official Skydive** _(closed-source ref)_ |                 —                  |                    —                    |            —             |                                 **814.7**                                 |
| **`Linger Skydive`** _(v0.3.1)_                   |    15/17 (88.2%, `0` parse err)    | **375/564 (66.5%)** / **Refusal 75.9%** |      31/97 (32.0%)       | **259.2** (Dim C **900.0**, Dim D **500.0**, **41.4 s**, **79.2%** cache) |
| **`Linger Skydive`** _(v0.3.0)_                   | **16/17 (94.1%)** (`multi 1.85 s`) |     355/564 (62.9%) / Refusal 74.1%     |      25/97 (25.8%)       |                 204.8 (Dim C 793.0, 43.3 s, 76.3% cache)                  |
| **Reference Compact Agent**\*                     | **16/17 (94.1%)** (`multi 2.02 s`) |     353/564 (62.6%) / Refusal 37.0%     |      28/97 (28.9%)       |                 205.2 (Dim C 504.5, 48.7 s, 67.2% cache)                  |
| **Reference Open-Source Agent**\*                 |            7/17 (41.2%)            |     355/564 (62.9%) / Refusal 18.5%     |    **37/97 (38.1%)**     |                                    0.0                                    |
| **`Baseline System-2 CUA`**                       |           10/17 (58.8%)            |     245/564 (43.4%) / Refusal 25.9%     |      13/97 (13.4%)       |                                    0.0                                    |
| **`Skyfall`**                                     |            3/17 (17.6%)            |     300/564 (53.2%) / Refusal 20.4%     |      15/97 (15.5%)       |                                    0.0                                    |
| **`Freefall`**                                    |            4/17 (23.5%)            |     93/564 (16.5%) / Refusal 59.3%      |       1/97 (1.0%)        |                                    0.0                                    |

\* _Third-party reference implementations whose names are restricted by repository brand hygiene (`scripts/check-brand.mjs`) are labeled with neutral identifiers in public manifests._

### Statistical Summary (`Linger Skydive` v0.3.1 vs. Reference Compact Agent)

- **`OSWorld-G Full-564`**: `Linger Skydive` **375/564 (66.5%, Wilson 95% CI `[62.5%, 70.3%]`)** vs. Reference Compact Agent 353/564 (62.6%, `[58.5%, 66.5%]`), exact two-sided paired McNemar **`p = 0.0371`** (`62` vs. `40` discordant pairs); Refusal subset **41/54 (75.9%)** vs. 20/54 (37.0%).
- **`ScreenSpot-Pro 4K`**: `Linger Skydive` **31/97 (32.0%, Wilson 95% CI `[23.5%, 41.8%]`)** vs. Reference Compact Agent 28/97 (28.9%, `[20.8%, 38.6%]`), exact two-sided paired McNemar **`p = 0.6900`** (`14` vs. `11` discordant pairs).

---

## 4. Reproducing & Running the Suite

### Environment Variables & Runtime Gotchas

Use the exact environment variables read by [`scripts/benchmark/grounding.mjs`](../scripts/benchmark/grounding.mjs) and [`benchmarks/arena-harness/src/cli.mjs`](arena-harness/src/cli.mjs) (and pass `--base-url` / `--model` explicitly so an existing host `~/.simplexai/runtime/localmodels/state/byok.json` is never silently preferred over your target gateway):

```bash
export OPENAI_BASE_URL="http://127.0.0.1:18100/v1"     # OpenAI-compatible VLM gateway
export OPENAI_MODEL="qwen4-35b-a3b"                     # Model ID served by the gateway
export SKYDIVE_MODEL="$OPENAI_MODEL"                    # Read by arena-harness cli.mjs
export OPENAI_API_KEY="<your-gateway-key>"              # Keep in 0600 file or private env
export PLAYWRIGHT_MODULE_PATH="/path/to/node_modules/playwright/index.js"
export PLAYWRIGHT_CHROMIUM_EXECUTABLE="/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"
```

- **Playwright module path:** `benchmarks/arena-harness/src/cli.mjs` requires `PLAYWRIGHT_MODULE_PATH` to point directly to `.../playwright/index.js` (not the package directory).
- **System Chrome:** If Playwright's bundled Chromium is not installed on the benchmark host, set `PLAYWRIGHT_CHROMIUM_EXECUTABLE` to the system Chrome/Chromium binary (consumed by `resolveSystemChromiumExecutable` in [`benchmarks/arena-harness/src/live-eval.ts`](arena-harness/src/live-eval.ts)).
- **Windows 11 IPC:** On Windows 11 x64, `linger-skydive` automatically binds Windows Named Pipes (`\\.\pipe\linger-skydive-*`) instead of Unix domain sockets.
- **Arena defaults vs. authoritative 24-step budget:** `arena-harness/src/cli.mjs` defaults to `--arena-mode ladder` (`120` steps / `420000 ms` task timeout) when flags are omitted. Always pass `--max-steps 24 --task-timeout-ms 90000 --step-timeout-ms 60000` for authoritative 24-step comparisons. For full 80-step / 240 s multi-level settlement, raise `DEFAULT_LIVE_EVAL_TASK_TOKEN_BUDGET` (`400_000` in [`benchmarks/arena-harness/src/live-eval.ts`](arena-harness/src/live-eval.ts)) to `>= 1_000_000`.

### Execution Order

1. **Build cleanly on the benchmark host:**
   ```bash
   pnpm install --frozen-lockfile && pnpm build && pnpm test
   ```
2. **Run the fast ~45 s smoke gate (`SkydiveCapBench v0.1`, 17 tasks) first** via the external live-companion UDS / Named Pipe smoke runner.
   If pass rate drops below `15/17` or parse errors exceed `0`, stop and inspect prompts/coordinates before committing ~20 minutes to the full grounding and Arena suites.
3. **Run `OSWorld-G Full-564` and `ScreenSpot-Pro 4K (97, seed=42)` serially** using [`scripts/benchmark/grounding.mjs`](../scripts/benchmark/grounding.mjs) with `--byok` (required to read `.jsonl` manifests rather than blocking on stdin) and `--roi-zoom` for 4K two-stage grounding:

   ```bash
   node scripts/benchmark/grounding.mjs \
     --byok \
     --manifest /path/to/osworld-g-564.jsonl \
     --base-url "$OPENAI_BASE_URL" \
     --model "$OPENAI_MODEL" \
     --api-key "$OPENAI_API_KEY" \
     > /path/to/results/osworld-g-564.jsonl

   node scripts/benchmark/grounding.mjs \
     --byok \
     --roi-zoom \
     --manifest /path/to/screenspot-pro-97-seed42.jsonl \
     --base-url "$OPENAI_BASE_URL" \
     --model "$OPENAI_MODEL" \
     --api-key "$OPENAI_API_KEY" \
     > /path/to/results/screenspot-pro-4k-97.jsonl
   ```

4. **Run `Skydive-Arena 13` (offline static root, `0` external requests):**
   ```bash
   node benchmarks/arena-harness/src/cli.mjs \
     --mode live-eval \
     --arena-root /path/to/skydive-arena \
     --lang zh \
     --base-url "$OPENAI_BASE_URL" \
     --model "$OPENAI_MODEL" \
     --max-steps 24 \
     --task-timeout-ms 90000 \
     --step-timeout-ms 60000 \
     --out /path/to/results/arena-13-linger.json
   ```

---

## 5. Mandatory Post-Run Verification Checklist

1. **3-Sample Coordinate Sanity Check (`OSWorld-G`):**
   Verify `0FOB4CLBT2-0`, `0FOB4CLBT2-1`, and `0FOB4CLBT2-2` land within a few pixels of `[1430, 344]`, `[1144, 528]`, and `[472, 448]` (all `ok: true`).
   - _Known regression signature:_ X matching (`~1436`) while Y scales by `~0.72×` (`~247` vs. `344`) means `norm1000` mode is leaking pixel dimensions into `resolutionNote` or `syncTargetPrompt()` was skipped.
2. **Statistical Rigor:** Compute Wilson 95% CI and paired two-sided exact McNemar `p`-value (with discordant pair counts) against the reference baseline on identical item IDs.
3. **Zero External Network Calls (`Skydive-Arena`):** Confirm `offlineViolations` is empty (`offlineViolations.length === 0`) in the Arena JSON report (`Offline Isolation: PASS (0 external requests)` in the rendered Markdown summary).

---

## 6. Extending the Benchmark Suite

[`benchmarks/suites.json`](suites.json) and [`tests/benchmark-suites.test.ts`](../tests/benchmark-suites.test.ts) are designed so new suites can be added without modifying frozen historical `skydive-691-v1` baselines:

1. Append a new suite entry to [`benchmarks/suites.json`](suites.json) with a unique `id`, `role`, positive `itemCount`, `runnerKind` (`"in-repo"` with a real `runnerHint` file path, or `"external-host-smoke"`), `passBar`, and `statistics` requirements (omit `"canonicalSet": "skydive-691-v1"` for extension suites).
2. Document its prerequisites, command, and pass bar in Section 2 of this runbook.
3. Append a new `referenceBaselines` record listing the new suite ID in its `evaluatedSuites` array and run `pnpm test && pnpm check:brand`.
