/**
 * Clean-room Interactive Arena Benchmark Catalog & Scorecard Aggregator.
 *
 * Strictly isolated under `benchmarks/arena-harness/` with zero coupling to
 * production packages under `packages/`.
 */

export type ArenaDimension = "A" | "B" | "C" | "D" | "E";

export type ArenaLocale = "zh" | "en";

export type ArenaRunProfile = "mic-parity" | "sys-audio";

export type ArenaTrialStatus = "completed" | "timeout" | "error" | "skipped";

export interface ArenaTaskSpec {
  readonly id: string;
  readonly code: string;
  readonly dimension: ArenaDimension;
  readonly modalities: readonly string[];
  readonly hasEditionToggle: boolean;
  readonly requiresAudio: boolean;
  readonly isEmbeddedCups?: boolean;
}

export interface ArenaDimensionMeta {
  readonly code: ArenaDimension;
  readonly labelEn: string;
  readonly labelZh: string;
  readonly description: string;
}

export interface ArenaTaskTrial {
  readonly taskId: string;
  readonly taskCode: string;
  readonly dimension: ArenaDimension;
  readonly trialIndex: number;
  readonly score: number;
  readonly latencyMs: number;
  readonly status: ArenaTrialStatus;
  readonly promptExcerpt?: string;
  readonly edition?: string;
  readonly error?: string;
}

export interface ArenaScorecardMetadata {
  readonly arenaCommitSha: string;
  readonly seed: string;
  readonly locale: ArenaLocale;
  readonly profile: ArenaRunProfile;
  readonly modelId: string;
  readonly hardware: string;
  readonly generatedAt: string;
}

export interface ArenaTaskScoreSummary {
  readonly taskId: string;
  readonly taskCode: string;
  readonly dimension: ArenaDimension;
  readonly trialCount: number;
  readonly completedCount: number;
  readonly scores: readonly number[];
  readonly meanScore: number;
  readonly stddevScore: number;
  readonly minScore: number;
  readonly maxScore: number;
  readonly meanLatencyMs: number;
  readonly passRate: number;
}

export interface ArenaDimensionScoreSummary {
  readonly dimension: ArenaDimension;
  readonly labelEn: string;
  readonly labelZh: string;
  readonly taskCount: number;
  readonly trialCount: number;
  readonly meanScore: number;
  readonly stddevScore: number;
}

export interface ArenaScorecard {
  readonly metadata: ArenaScorecardMetadata;
  readonly totalTrials: number;
  readonly evaluatedTaskCount: number;
  readonly overallMeanScore: number;
  readonly overallStddevScore: number;
  readonly dimensionMeanOfMeans: number;
  readonly byTask: Readonly<Record<string, ArenaTaskScoreSummary>>;
  readonly tasks: readonly ArenaTaskScoreSummary[];
  readonly byDimension: Readonly<
    Record<ArenaDimension, ArenaDimensionScoreSummary>
  >;
  readonly dimensions: readonly ArenaDimensionScoreSummary[];
}

export const OFFICIAL_ARENA_SEED = "live-01";
export const DEFAULT_RUNS_PER_TASK = 3;
export const ARENA_MAX_SCORE = 1000;
export const ARENA_MIN_SCORE = 0;

export const ARENA_VIEWPORT_LIMIT = Object.freeze({
  maxWidth: 1010,
  maxHeight: 570,
});

export const ARENA_DIMENSION_ORDER: readonly ArenaDimension[] = Object.freeze([
  "A",
  "B",
  "C",
  "D",
  "E",
]);

export const ARENA_DIMENSIONS: Readonly<
  Record<ArenaDimension, ArenaDimensionMeta>
> = Object.freeze({
  A: Object.freeze({
    code: "A",
    labelEn: "Dynamic Vision",
    labelZh: "动态视觉",
    description:
      "Fast visual tracking, embedded cups occlusion tracking, and moving target interaction.",
  }),
  B: Object.freeze({
    code: "B",
    labelEn: "Audio-Visual Sync",
    labelZh: "音视频协同",
    description:
      "Acoustic-visual cue alignment, synchronous audio response, and timed visual foley cues.",
  }),
  C: Object.freeze({
    code: "C",
    labelEn: "Real-Time Collaboration",
    labelZh: "实时协作",
    description:
      "Live turn-taking, reactive interruption handling, and interactive studio coordination.",
  }),
  D: Object.freeze({
    code: "D",
    labelEn: "Long-Horizon Memory",
    labelZh: "长程记忆",
    description:
      "Multi-step spatial-temporal state retention and long-horizon auditory-visual recall.",
  }),
  E: Object.freeze({
    code: "E",
    labelEn: "Composite Challenge",
    labelZh: "综合挑战",
    description:
      "End-to-end multimodal tasks combining audio, vision, pointer, and keyboard control.",
  }),
});

export const ARENA_TASK_CATALOG: readonly ArenaTaskSpec[] = Object.freeze([
  Object.freeze({
    id: "cups",
    code: "A1",
    dimension: "A",
    modalities: Object.freeze(["vision", "pointer", "keyboard"]),
    hasEditionToggle: false,
    requiresAudio: false,
    isEmbeddedCups: true,
  }),
  Object.freeze({
    id: "penguin",
    code: "A2",
    dimension: "A",
    modalities: Object.freeze(["vision", "pointer"]),
    hasEditionToggle: false,
    requiresAudio: false,
  }),
  Object.freeze({
    id: "that",
    code: "B1",
    dimension: "B",
    modalities: Object.freeze(["audio", "vision", "pointer"]),
    hasEditionToggle: true,
    requiresAudio: true,
  }),
  Object.freeze({
    id: "chorus",
    code: "B2",
    dimension: "B",
    modalities: Object.freeze(["audio", "keyboard", "pointer"]),
    hasEditionToggle: true,
    requiresAudio: true,
  }),
  Object.freeze({
    id: "foley",
    code: "B3",
    dimension: "B",
    modalities: Object.freeze(["vision", "keyboard"]),
    hasEditionToggle: true,
    requiresAudio: false,
  }),
  Object.freeze({
    id: "stop",
    code: "C1",
    dimension: "C",
    modalities: Object.freeze(["audio", "keyboard", "pointer"]),
    hasEditionToggle: false,
    requiresAudio: true,
  }),
  Object.freeze({
    id: "studio",
    code: "C2",
    dimension: "C",
    modalities: Object.freeze(["audio", "vision", "pointer"]),
    hasEditionToggle: false,
    requiresAudio: true,
  }),
  Object.freeze({
    id: "courier",
    code: "D1",
    dimension: "D",
    modalities: Object.freeze(["audio", "vision", "pointer"]),
    hasEditionToggle: true,
    requiresAudio: true,
  }),
  Object.freeze({
    id: "festival",
    code: "D2",
    dimension: "D",
    modalities: Object.freeze(["audio", "vision", "pointer"]),
    hasEditionToggle: true,
    requiresAudio: true,
  }),
  Object.freeze({
    id: "duet",
    code: "E1",
    dimension: "E",
    modalities: Object.freeze(["audio", "vision", "keyboard"]),
    hasEditionToggle: true,
    requiresAudio: true,
  }),
  Object.freeze({
    id: "desk",
    code: "E2",
    dimension: "E",
    modalities: Object.freeze(["audio", "vision", "pointer", "keyboard"]),
    hasEditionToggle: true,
    requiresAudio: true,
  }),
  Object.freeze({
    id: "mask",
    code: "E3",
    dimension: "E",
    modalities: Object.freeze(["audio", "vision", "pointer"]),
    hasEditionToggle: false,
    requiresAudio: true,
  }),
  Object.freeze({
    id: "robot",
    code: "E4",
    dimension: "E",
    modalities: Object.freeze(["audio", "vision", "pointer", "keyboard"]),
    hasEditionToggle: false,
    requiresAudio: true,
  }),
]);

const CATALOG_INDEX_BY_CODE = new Map<string, number>(
  ARENA_TASK_CATALOG.map((task, index) => [task.code.toUpperCase(), index]),
);

const CATALOG_BY_CODE = new Map<string, ArenaTaskSpec>(
  ARENA_TASK_CATALOG.map((task) => [task.code.toUpperCase(), task]),
);

const CATALOG_BY_ID = new Map<string, ArenaTaskSpec>(
  ARENA_TASK_CATALOG.map((task) => [task.id.toLowerCase(), task]),
);

export function isArenaDimension(value: string): value is ArenaDimension {
  return (
    value === "A" ||
    value === "B" ||
    value === "C" ||
    value === "D" ||
    value === "E"
  );
}

export function isArenaLocale(value: string): value is ArenaLocale {
  return value === "zh" || value === "en";
}

export function isArenaRunProfile(value: string): value is ArenaRunProfile {
  return value === "mic-parity" || value === "sys-audio";
}

export function findArenaTask(codeOrId: string): ArenaTaskSpec | undefined {
  const normalized = codeOrId.trim();
  if (!normalized) {
    return undefined;
  }
  return (
    CATALOG_BY_CODE.get(normalized.toUpperCase()) ??
    CATALOG_BY_ID.get(normalized.toLowerCase())
  );
}

export function getTasksByDimension(
  dimension: ArenaDimension,
): readonly ArenaTaskSpec[] {
  return ARENA_TASK_CATALOG.filter((task) => task.dimension === dimension);
}

export function resolveSelectedTasks(
  selector?: readonly string[],
): readonly ArenaTaskSpec[] {
  if (!selector || selector.length === 0) {
    return ARENA_TASK_CATALOG;
  }
  const seen = new Set<string>();
  const resolved: ArenaTaskSpec[] = [];
  for (const token of selector) {
    const task = findArenaTask(token);
    if (!task) {
      throw new Error(
        `Unknown arena task "${token}". Valid codes: ${ARENA_TASK_CATALOG.map((t) => t.code).join(", ")}.`,
      );
    }
    if (!seen.has(task.code)) {
      seen.add(task.code);
      resolved.push(task);
    }
  }
  return resolved;
}

export function normalizeArenaScore(rawScore: number): number {
  if (!Number.isFinite(rawScore)) {
    throw new Error(
      `Arena score must be a finite number, received ${rawScore}`,
    );
  }
  if (rawScore < ARENA_MIN_SCORE) {
    return ARENA_MIN_SCORE;
  }
  if (rawScore > ARENA_MAX_SCORE) {
    return ARENA_MAX_SCORE;
  }
  return rawScore;
}

export function computeMean(values: readonly number[]): number {
  if (values.length === 0) {
    return 0;
  }
  let sum = 0;
  for (const value of values) {
    sum += value;
  }
  return sum / values.length;
}

/**
 * Computes population standard deviation (`sqrt(sum((x - mean)^2) / n)`).
 * Returns `0` when fewer than 2 samples are provided.
 */
export function computeStddev(values: readonly number[]): number {
  if (values.length <= 1) {
    return 0;
  }
  const mean = computeMean(values);
  let varianceSum = 0;
  for (const value of values) {
    const delta = value - mean;
    varianceSum += delta * delta;
  }
  return Math.sqrt(varianceSum / values.length);
}

export function aggregateScorecards(
  runs: readonly ArenaTaskTrial[],
  metadata?: Partial<ArenaScorecardMetadata>,
): ArenaScorecard {
  const resolvedMetadata: ArenaScorecardMetadata = {
    arenaCommitSha: metadata?.arenaCommitSha ?? "unknown",
    seed: metadata?.seed ?? OFFICIAL_ARENA_SEED,
    locale: metadata?.locale ?? "zh",
    profile: metadata?.profile ?? "mic-parity",
    modelId: metadata?.modelId ?? "unknown",
    hardware: metadata?.hardware ?? "unknown",
    generatedAt: metadata?.generatedAt ?? new Date().toISOString(),
  };

  const groupedByTask = new Map<string, ArenaTaskTrial[]>();
  for (const trial of runs) {
    const key = trial.taskCode.toUpperCase();
    const bucket = groupedByTask.get(key);
    if (bucket) {
      bucket.push(trial);
    } else {
      groupedByTask.set(key, [trial]);
    }
  }

  const orderedCodes = Array.from(groupedByTask.keys()).sort((a, b) => {
    const idxA = CATALOG_INDEX_BY_CODE.get(a);
    const idxB = CATALOG_INDEX_BY_CODE.get(b);
    if (idxA !== undefined && idxB !== undefined) {
      return idxA - idxB;
    }
    if (idxA !== undefined) {
      return -1;
    }
    if (idxB !== undefined) {
      return 1;
    }
    return a.localeCompare(b);
  });

  const taskSummaries: ArenaTaskScoreSummary[] = [];
  const byTask: Record<string, ArenaTaskScoreSummary> = {};

  for (const code of orderedCodes) {
    const trials = groupedByTask.get(code) ?? [];
    const first = trials[0];
    if (!first) {
      continue;
    }
    const catalogTask = findArenaTask(code);
    const normalizedScores = trials.map((t) => normalizeArenaScore(t.score));
    const latencies = trials.map((t) =>
      Number.isFinite(t.latencyMs) && t.latencyMs >= 0 ? t.latencyMs : 0,
    );
    const completedCount = trials.filter(
      (t) => t.status === "completed",
    ).length;

    const summary: ArenaTaskScoreSummary = {
      taskId: catalogTask?.id ?? first.taskId,
      taskCode: catalogTask?.code ?? code,
      dimension: catalogTask?.dimension ?? first.dimension,
      trialCount: trials.length,
      completedCount,
      scores: normalizedScores,
      meanScore: computeMean(normalizedScores),
      stddevScore: computeStddev(normalizedScores),
      minScore: Math.min(...normalizedScores),
      maxScore: Math.max(...normalizedScores),
      meanLatencyMs: computeMean(latencies),
      passRate: trials.length > 0 ? completedCount / trials.length : 0,
    };

    taskSummaries.push(summary);
    byTask[summary.taskCode] = summary;
  }

  const dimensions: ArenaDimensionScoreSummary[] = [];
  const byDimensionMutable: Partial<
    Record<ArenaDimension, ArenaDimensionScoreSummary>
  > = {};

  for (const dim of ARENA_DIMENSION_ORDER) {
    const meta = ARENA_DIMENSIONS[dim];
    const dimTasks = taskSummaries.filter((t) => t.dimension === dim);
    const taskMeans = dimTasks.map((t) => t.meanScore);
    const trialCount = dimTasks.reduce((acc, t) => acc + t.trialCount, 0);

    const dimSummary: ArenaDimensionScoreSummary = {
      dimension: dim,
      labelEn: meta.labelEn,
      labelZh: meta.labelZh,
      taskCount: dimTasks.length,
      trialCount,
      meanScore: computeMean(taskMeans),
      stddevScore: computeStddev(taskMeans),
    };
    dimensions.push(dimSummary);
    byDimensionMutable[dim] = dimSummary;
  }

  const byDimension = byDimensionMutable as Readonly<
    Record<ArenaDimension, ArenaDimensionScoreSummary>
  >;

  const allTaskMeans = taskSummaries.map((t) => t.meanScore);
  const evaluatedDimensionMeans = dimensions
    .filter((d) => d.taskCount > 0)
    .map((d) => d.meanScore);

  return {
    metadata: resolvedMetadata,
    totalTrials: runs.length,
    evaluatedTaskCount: taskSummaries.length,
    overallMeanScore: computeMean(allTaskMeans),
    overallStddevScore: computeStddev(allTaskMeans),
    dimensionMeanOfMeans: computeMean(evaluatedDimensionMeans),
    byTask,
    tasks: taskSummaries,
    byDimension,
    dimensions,
  };
}
