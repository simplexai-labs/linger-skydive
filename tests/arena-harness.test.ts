import { describe, expect, it } from "vitest";
import {
  ARENA_DIMENSIONS,
  ARENA_DIMENSION_ORDER,
  ARENA_TASK_CATALOG,
  OFFICIAL_ARENA_SEED,
  aggregateScorecards,
  computeStddev,
  findArenaTask,
  getTasksByDimension,
  resolveSelectedTasks,
  type ArenaDimension,
  type ArenaLocale,
  type ArenaRunProfile,
  type ArenaTaskTrial,
} from "../benchmarks/arena-harness/src/catalog.js";
import {
  formatArenaReportMarkdown,
  isExternalNetworkUrl,
  runArenaEvaluation,
  verifyArenaAssetsOffline,
  type AgentBlackBoxSession,
  type AgentBlackBoxTaskInput,
  type ArenaNetworkRequestEvent,
  type ArenaPageDiagnostics,
  type ArenaPageDriver,
  type ArenaPageErrorEvent,
  type ArenaRequestFailureEvent,
  type ArenaViewportMetrics,
} from "../benchmarks/arena-harness/src/runner.js";

interface MockArenaPageOptions {
  readonly missingTaskCodes?: readonly string[];
  readonly emptyPromptTaskCodes?: readonly string[];
  readonly overflowTaskCodes?: Readonly<
    Record<
      string,
      { readonly scrollWidth: number; readonly scrollHeight: number }
    >
  >;
  readonly externalRequests?: readonly ArenaNetworkRequestEvent[];
  readonly externalRequestsOnTask?: Readonly<
    Record<string, readonly ArenaNetworkRequestEvent[]>
  >;
  readonly websockets?: readonly string[];
  readonly pageErrors?: readonly ArenaPageErrorEvent[];
  readonly requestFailures?: readonly ArenaRequestFailureEvent[];
  readonly brokenSeedInput?: boolean;
  readonly scoresByTaskAndTrial?: Readonly<Record<string, readonly number[]>>;
}

interface MockArenaController {
  readonly driver: ArenaPageDriver;
  readonly visitedUrls: string[];
  readonly localeHistory: ArenaLocale[];
  readonly clickedTasks: string[];
}

function createMockArenaPageDriver(
  options: MockArenaPageOptions = {},
): MockArenaController {
  const missingSet = new Set(options.missingTaskCodes ?? []);
  const emptyPromptSet = new Set(options.emptyPromptTaskCodes ?? []);
  const overflowMap = options.overflowTaskCodes ?? {};
  const scoresMap = options.scoresByTaskAndTrial ?? {};
  const externalOnTask = options.externalRequestsOnTask ?? {};

  let viewport = { width: 1010, height: 570 };
  let activeLocale: ArenaLocale = "zh";
  let seedValue = "";
  let activeTaskCode: string | null = null;
  const trialCounterByTask = new Map<string, number>();

  const visitedUrls: string[] = [];
  const localeHistory: ArenaLocale[] = [];
  const clickedTasks: string[] = [];

  let diagnostics: {
    requests: ArenaNetworkRequestEvent[];
    websockets: string[];
    requestFailures: ArenaRequestFailureEvent[];
    pageErrors: ArenaPageErrorEvent[];
  } = {
    requests: [],
    websockets: [],
    requestFailures: [],
    pageErrors: [],
  };

  function matchTaskCodeFromSelector(selector: string): string | null {
    const match = /data-task="([A-E]\d)"/.exec(selector);
    if (match?.[1]) {
      return match[1];
    }
    const idMatch = /#tile-([A-E]\d)/.exec(selector);
    return idMatch?.[1] ?? null;
  }

  function matchLocaleFromSelector(selector: string): ArenaLocale | null {
    if (selector.includes('data-lang="zh"') || selector.includes("#lang-zh")) {
      return "zh";
    }
    if (selector.includes('data-lang="en"') || selector.includes("#lang-en")) {
      return "en";
    }
    return null;
  }

  const driver: ArenaPageDriver = {
    async goto(url: string): Promise<void> {
      visitedUrls.push(url);
      activeTaskCode = null;
      diagnostics.requests.push({
        url,
        method: "GET",
        resourceType: "document",
        kind: "request",
      });
      diagnostics.requests.push({
        url: "data:image/png;base64,iVBORw0KGgo=",
        method: "GET",
        resourceType: "image",
        kind: "request",
      });
      if (options.externalRequests) {
        diagnostics.requests.push(...options.externalRequests);
      }
      if (options.websockets) {
        diagnostics.websockets.push(...options.websockets);
      }
      if (options.pageErrors) {
        diagnostics.pageErrors.push(...options.pageErrors);
      }
      if (options.requestFailures) {
        diagnostics.requestFailures.push(...options.requestFailures);
      }
    },

    async setViewportSize(size: {
      width: number;
      height: number;
    }): Promise<void> {
      viewport = { ...size };
    },

    async isVisible(selector: string): Promise<boolean> {
      const taskCode = matchTaskCodeFromSelector(selector);
      if (taskCode !== null) {
        return activeTaskCode === null && !missingSet.has(taskCode);
      }
      if (matchLocaleFromSelector(selector) !== null) {
        return true;
      }
      if (selector.includes("#seed")) {
        return true;
      }
      if (selector === "#agentGuide") {
        return activeTaskCode !== null;
      }
      if (selector.includes("#homeBtn")) {
        return activeTaskCode !== null;
      }
      if (selector.includes("#statusValue")) {
        return activeTaskCode !== null;
      }
      if (selector.includes("#startBtn")) {
        return activeTaskCode !== null;
      }
      return false;
    },

    async click(selector: string): Promise<void> {
      const locale = matchLocaleFromSelector(selector);
      if (locale !== null) {
        activeLocale = locale;
        localeHistory.push(locale);
        return;
      }
      if (selector.includes("#homeBtn")) {
        activeTaskCode = null;
        return;
      }
      const taskCode = matchTaskCodeFromSelector(selector);
      if (taskCode !== null) {
        if (missingSet.has(taskCode)) {
          throw new Error(`Tile ${taskCode} is missing`);
        }
        activeTaskCode = taskCode;
        clickedTasks.push(taskCode);
        const nextTrial = (trialCounterByTask.get(taskCode) ?? 0) + 1;
        trialCounterByTask.set(taskCode, nextTrial);
        const injected = externalOnTask[taskCode];
        if (injected) {
          diagnostics.requests.push(...injected);
        }
      }
    },

    async selectOption(selector: string, value: string): Promise<void> {
      if (selector.includes("#seed") && !options.brokenSeedInput) {
        seedValue = value;
      }
    },

    async fill(selector: string, value: string): Promise<void> {
      if (selector.includes("#seed") && !options.brokenSeedInput) {
        seedValue = value;
      }
    },

    async textContent(selector: string): Promise<string | null> {
      if (selector.includes("#prompt")) {
        if (!activeTaskCode || emptyPromptSet.has(activeTaskCode)) {
          return "";
        }
        const task = findArenaTask(activeTaskCode);
        const prefix = activeLocale === "zh" ? "任务说明" : "Task Instructions";
        return `${prefix} [${activeTaskCode}] (${task?.id ?? "custom"}): Follow live stage cues with seed ${seedValue || OFFICIAL_ARENA_SEED}.`;
      }
      if (selector.includes("#scoreValue")) {
        if (!activeTaskCode) {
          return null;
        }
        const trialIndex = (trialCounterByTask.get(activeTaskCode) ?? 1) - 1;
        const configured = scoresMap[activeTaskCode];
        if (configured && configured[trialIndex] !== undefined) {
          return `${configured[trialIndex]} / 1000`;
        }
        return "750 / 1000";
      }
      if (selector.includes("#statusValue")) {
        return "completed";
      }
      return null;
    },

    async inputValue(selector: string): Promise<string> {
      if (selector.includes("#seed")) {
        return options.brokenSeedInput ? "wrong-seed" : seedValue;
      }
      return "";
    },

    async getViewportMetrics(): Promise<ArenaViewportMetrics> {
      const overflow = activeTaskCode ? overflowMap[activeTaskCode] : undefined;
      return {
        viewportWidth: viewport.width,
        viewportHeight: viewport.height,
        scrollWidth: overflow?.scrollWidth ?? viewport.width,
        scrollHeight: overflow?.scrollHeight ?? viewport.height,
      };
    },

    async captureFrame(): Promise<Uint8Array> {
      return new Uint8Array([137, 80, 78, 71]);
    },

    async getDiagnostics(): Promise<ArenaPageDiagnostics> {
      return {
        requests: [...diagnostics.requests],
        websockets: [...diagnostics.websockets],
        requestFailures: [...diagnostics.requestFailures],
        pageErrors: [...diagnostics.pageErrors],
      };
    },

    async resetDiagnostics(): Promise<void> {
      diagnostics = {
        requests: [],
        websockets: [],
        requestFailures: [],
        pageErrors: [],
      };
    },
  };

  return {
    driver,
    visitedUrls,
    localeHistory,
    clickedTasks,
  };
}

describe("Arena Benchmark Catalog", () => {
  it("defines the exact 13-task catalog spanning all 5 dimensions (A-E) with exact IDs, modalities, and flags", () => {
    expect(ARENA_TASK_CATALOG).toHaveLength(13);
    expect(ARENA_DIMENSION_ORDER).toEqual(["A", "B", "C", "D", "E"]);

    const codes = ARENA_TASK_CATALOG.map((task) => task.code);
    const ids = ARENA_TASK_CATALOG.map((task) => task.id);
    expect(new Set(codes).size).toBe(13);
    expect(new Set(ids).size).toBe(13);
    expect(codes).toEqual([
      "A1",
      "A2",
      "B1",
      "B2",
      "B3",
      "C1",
      "C2",
      "D1",
      "D2",
      "E1",
      "E2",
      "E3",
      "E4",
    ]);
    expect(ids).toEqual([
      "cups",
      "penguin",
      "that",
      "chorus",
      "foley",
      "stop",
      "studio",
      "courier",
      "festival",
      "duet",
      "desk",
      "mask",
      "robot",
    ]);

    expect(ARENA_DIMENSIONS.A.labelEn).toBe("Dynamic Vision");
    expect(ARENA_DIMENSIONS.A.labelZh).toBe("动态视觉");
    expect(ARENA_DIMENSIONS.B.labelEn).toBe("Audio-Visual Sync");
    expect(ARENA_DIMENSIONS.B.labelZh).toBe("音视频协同");
    expect(ARENA_DIMENSIONS.C.labelEn).toBe("Real-Time Collaboration");
    expect(ARENA_DIMENSIONS.C.labelZh).toBe("实时协作");
    expect(ARENA_DIMENSIONS.D.labelEn).toBe("Long-Horizon Memory");
    expect(ARENA_DIMENSIONS.D.labelZh).toBe("长程记忆");
    expect(ARENA_DIMENSIONS.E.labelEn).toBe("Composite Challenge");
    expect(ARENA_DIMENSIONS.E.labelZh).toBe("综合挑战");

    for (const dim of ARENA_DIMENSION_ORDER) {
      const meta = ARENA_DIMENSIONS[dim];
      expect(meta.code).toBe(dim);
      expect(meta.labelEn.length).toBeGreaterThan(0);
      expect(meta.labelZh.length).toBeGreaterThan(0);
      const tasksInDim = getTasksByDimension(dim);
      expect(tasksInDim.length).toBeGreaterThanOrEqual(2);
    }

    expect(getTasksByDimension("A").map((t) => t.id)).toEqual([
      "cups",
      "penguin",
    ]);
    expect(getTasksByDimension("B").map((t) => t.id)).toEqual([
      "that",
      "chorus",
      "foley",
    ]);
    expect(getTasksByDimension("C").map((t) => t.id)).toEqual([
      "stop",
      "studio",
    ]);
    expect(getTasksByDimension("D").map((t) => t.id)).toEqual([
      "courier",
      "festival",
    ]);
    expect(getTasksByDimension("E").map((t) => t.id)).toEqual([
      "duet",
      "desk",
      "mask",
      "robot",
    ]);

    const audioTasks = ARENA_TASK_CATALOG.filter((t) => t.requiresAudio);
    expect(audioTasks.map((t) => t.code)).toEqual([
      "B1",
      "B2",
      "C1",
      "C2",
      "D1",
      "D2",
      "E1",
      "E2",
      "E3",
      "E4",
    ]);
    for (const task of audioTasks) {
      expect(task.modalities).toContain("audio");
    }

    const nonAudioTasks = ARENA_TASK_CATALOG.filter((t) => !t.requiresAudio);
    expect(nonAudioTasks.map((t) => t.code)).toEqual(["A1", "A2", "B3"]);
    for (const task of nonAudioTasks) {
      expect(task.modalities).not.toContain("audio");
    }

    const editionToggleTasks = ARENA_TASK_CATALOG.filter(
      (t) => t.hasEditionToggle,
    );
    expect(editionToggleTasks.map((t) => t.code)).toEqual([
      "B1",
      "B2",
      "B3",
      "D1",
      "D2",
      "E1",
      "E2",
    ]);

    const embeddedCupsTasks = ARENA_TASK_CATALOG.filter(
      (t) => t.isEmbeddedCups === true,
    );
    expect(embeddedCupsTasks).toHaveLength(1);
    expect(embeddedCupsTasks[0]?.code).toBe("A1");
    expect(embeddedCupsTasks[0]?.id).toBe("cups");
    expect(embeddedCupsTasks[0]?.modalities).toEqual([
      "vision",
      "pointer",
      "keyboard",
    ]);

    const expectedModalities: Record<string, readonly string[]> = {
      A1: ["vision", "pointer", "keyboard"],
      A2: ["vision", "pointer"],
      B1: ["audio", "vision", "pointer"],
      B2: ["audio", "keyboard", "pointer"],
      B3: ["vision", "keyboard"],
      C1: ["audio", "keyboard", "pointer"],
      C2: ["audio", "vision", "pointer"],
      D1: ["audio", "vision", "pointer"],
      D2: ["audio", "vision", "pointer"],
      E1: ["audio", "vision", "keyboard"],
      E2: ["audio", "vision", "pointer", "keyboard"],
      E3: ["audio", "vision", "pointer"],
      E4: ["audio", "vision", "pointer", "keyboard"],
    };
    for (const [code, modalities] of Object.entries(expectedModalities)) {
      expect(findArenaTask(code)?.modalities).toEqual(modalities);
    }
  });

  it("resolves task selections case-insensitively and rejects unknown codes", () => {
    expect(resolveSelectedTasks()).toHaveLength(13);
    const subset = resolveSelectedTasks(["a1", "that", "cups", "E4"]);
    expect(subset.map((t) => t.code)).toEqual(["A1", "B1", "E4"]);
    expect(() => resolveSelectedTasks(["Z9"])).toThrow(/Unknown arena task/);
  });
});

describe("aggregateScorecards", () => {
  it("computes per-task mean & stddev, per-dimension averages, overall mean, and preserves metadata", () => {
    const trials: ArenaTaskTrial[] = [
      // Dimension A: A1 mean=900, A2 mean=700 -> Dim A mean=800
      {
        taskId: "cups",
        taskCode: "A1",
        dimension: "A",
        trialIndex: 1,
        score: 800,
        latencyMs: 1000,
        status: "completed",
      },
      {
        taskId: "cups",
        taskCode: "A1",
        dimension: "A",
        trialIndex: 2,
        score: 900,
        latencyMs: 1100,
        status: "completed",
      },
      {
        taskId: "cups",
        taskCode: "A1",
        dimension: "A",
        trialIndex: 3,
        score: 1000,
        latencyMs: 1200,
        status: "completed",
      },
      {
        taskId: "penguin",
        taskCode: "A2",
        dimension: "A",
        trialIndex: 1,
        score: 700,
        latencyMs: 900,
        status: "completed",
      },
      {
        taskId: "penguin",
        taskCode: "A2",
        dimension: "A",
        trialIndex: 2,
        score: 700,
        latencyMs: 900,
        status: "completed",
      },
      // Dimension B: B1 mean=600
      {
        taskId: "that",
        taskCode: "B1",
        dimension: "B",
        trialIndex: 1,
        score: 500,
        latencyMs: 1500,
        status: "completed",
      },
      {
        taskId: "that",
        taskCode: "B1",
        dimension: "B",
        trialIndex: 2,
        score: 700,
        latencyMs: 1700,
        status: "completed",
      },
      // Dimension C: C1 mean=500 (includes one timeout)
      {
        taskId: "stop",
        taskCode: "C1",
        dimension: "C",
        trialIndex: 1,
        score: 1000,
        latencyMs: 2000,
        status: "completed",
      },
      {
        taskId: "stop",
        taskCode: "C1",
        dimension: "C",
        trialIndex: 2,
        score: 0,
        latencyMs: 4000,
        status: "timeout",
      },
      // Dimension D: D1 mean=800
      {
        taskId: "courier",
        taskCode: "D1",
        dimension: "D",
        trialIndex: 1,
        score: 800,
        latencyMs: 1400,
        status: "completed",
      },
      // Dimension E: E4 mean=400
      {
        taskId: "robot",
        taskCode: "E4",
        dimension: "E",
        trialIndex: 1,
        score: 400,
        latencyMs: 2500,
        status: "completed",
      },
    ];

    const scorecard = aggregateScorecards(trials, {
      arenaCommitSha: "abc1234",
      seed: OFFICIAL_ARENA_SEED,
      locale: "en",
      profile: "sys-audio",
      modelId: "gemini-live-test",
      hardware: "macOS-arm64-M4",
      generatedAt: "2026-12-23T00:00:00.000Z",
    });

    expect(scorecard.metadata).toEqual({
      arenaCommitSha: "abc1234",
      seed: "live-01",
      locale: "en",
      profile: "sys-audio",
      modelId: "gemini-live-test",
      hardware: "macOS-arm64-M4",
      generatedAt: "2026-12-23T00:00:00.000Z",
    });

    expect(scorecard.totalTrials).toBe(11);
    expect(scorecard.evaluatedTaskCount).toBe(6);

    const a1 = scorecard.byTask.A1;
    expect(a1).toBeDefined();
    expect(a1?.meanScore).toBeCloseTo(900, 6);
    expect(a1?.stddevScore).toBeCloseTo(computeStddev([800, 900, 1000]), 6);
    expect(a1?.minScore).toBe(800);
    expect(a1?.maxScore).toBe(1000);
    expect(a1?.meanLatencyMs).toBeCloseTo(1100, 6);
    expect(a1?.passRate).toBe(1);

    expect(scorecard.byTask.A2?.stddevScore).toBe(0);
    expect(scorecard.byTask.C1?.meanScore).toBeCloseTo(500, 6);
    expect(scorecard.byTask.C1?.stddevScore).toBeCloseTo(500, 6);
    expect(scorecard.byTask.C1?.passRate).toBeCloseTo(0.5, 6);

    expect(scorecard.byDimension.A.meanScore).toBeCloseTo(800, 6);
    expect(scorecard.byDimension.B.meanScore).toBeCloseTo(600, 6);
    expect(scorecard.byDimension.C.meanScore).toBeCloseTo(500, 6);
    expect(scorecard.byDimension.D.meanScore).toBeCloseTo(800, 6);
    expect(scorecard.byDimension.E.meanScore).toBeCloseTo(400, 6);

    // Overall task mean: (900 + 700 + 600 + 500 + 800 + 400) / 6 = 650
    expect(scorecard.overallMeanScore).toBeCloseTo(650, 6);
    expect(scorecard.overallStddevScore).toBeCloseTo(
      computeStddev([900, 700, 600, 500, 800, 400]),
      6,
    );
    // Dimension macro mean: (800 + 600 + 500 + 800 + 400) / 5 = 620
    expect(scorecard.dimensionMeanOfMeans).toBeCloseTo(620, 6);
  });

  it("handles empty runs, clamps finite out-of-range scores, and rejects NaN", () => {
    const empty = aggregateScorecards([]);
    expect(empty.totalTrials).toBe(0);
    expect(empty.overallMeanScore).toBe(0);
    expect(empty.dimensions).toHaveLength(5);
    for (const dim of ARENA_DIMENSION_ORDER) {
      expect(empty.byDimension[dim].meanScore).toBe(0);
    }

    const clamped = aggregateScorecards([
      {
        taskId: "cups",
        taskCode: "A1",
        dimension: "A",
        trialIndex: 1,
        score: 1250,
        latencyMs: 100,
        status: "completed",
      },
      {
        taskId: "cups",
        taskCode: "A1",
        dimension: "A",
        trialIndex: 2,
        score: -50,
        latencyMs: 100,
        status: "completed",
      },
    ]);
    expect(clamped.byTask.A1?.scores).toEqual([1000, 0]);
    expect(clamped.byTask.A1?.meanScore).toBe(500);

    expect(() =>
      aggregateScorecards([
        {
          taskId: "cups",
          taskCode: "A1",
          dimension: "A",
          trialIndex: 1,
          score: Number.NaN,
          latencyMs: 100,
          status: "completed",
        },
      ]),
    ).toThrow(/finite number/);
  });
});

describe("verifyArenaAssetsOffline", () => {
  it("passes cleanly when offline, all 13 tiles render, locales switch, live-01 selects, prompts exist, and viewport fits", async () => {
    const mock = createMockArenaPageDriver();
    const result = await verifyArenaAssetsOffline(
      mock.driver,
      "/tmp/readonly-arena/index.html",
    );

    expect(result.ok).toBe(true);
    expect(result.errors).toEqual([]);
    expect(result.seed).toBe("live-01");
    expect(result.checkedLocales).toEqual(["zh", "en"]);
    expect(result.verifiedTaskCodes).toHaveLength(13);
    expect(result.missingTaskCodes).toEqual([]);
    expect(result.emptyPromptTaskCodes).toEqual([]);
    expect(result.overflowTasks).toEqual([]);
    expect(result.networkViolations).toEqual([]);
    expect(result.pageErrors).toEqual([]);
    expect(result.requestFailures).toEqual([]);
    expect(result.indexUrl.startsWith("file://")).toBe(true);
    expect(mock.localeHistory).toEqual(["zh", "en", "zh"]);
  });

  it("fails deterministically when a mock page emits an external https:// request", async () => {
    const mock = createMockArenaPageDriver({
      externalRequests: [
        {
          url: "https://cdn.example.invalid/font.woff2",
          method: "GET",
          resourceType: "font",
          kind: "request",
        },
      ],
    });

    const result = await verifyArenaAssetsOffline(
      mock.driver,
      "/tmp/readonly-arena/index.html",
    );

    expect(result.ok).toBe(false);
    expect(result.networkViolations).toHaveLength(1);
    expect(result.networkViolations[0]).toContain(
      "https://cdn.example.invalid/font.woff2",
    );
    expect(
      result.errors.some((err) => err.includes("https://cdn.example.invalid")),
    ).toBe(true);
  });

  it("fails deterministically on websockets, pageerror, requestfailed, missing tile, empty prompt, or overflow", async () => {
    const mock = createMockArenaPageDriver({
      missingTaskCodes: ["C2"],
      emptyPromptTaskCodes: ["B1"],
      overflowTaskCodes: {
        E4: { scrollWidth: 1080, scrollHeight: 620 },
      },
      websockets: ["wss://telemetry.example.invalid/ws"],
      pageErrors: [{ message: "ReferenceError: boom is not defined" }],
      requestFailures: [
        {
          url: "file:///tmp/missing.wav",
          errorText: "net::ERR_FILE_NOT_FOUND",
        },
      ],
      brokenSeedInput: true,
    });

    const result = await verifyArenaAssetsOffline(
      mock.driver,
      "/tmp/readonly-arena/index.html",
    );

    expect(result.ok).toBe(false);
    expect(result.missingTaskCodes).toEqual(["C2"]);
    expect(result.emptyPromptTaskCodes).toEqual(["B1"]);
    expect(result.overflowTasks).toHaveLength(1);
    expect(result.overflowTasks[0]?.taskCode).toBe("E4");
    expect(result.networkViolations).toHaveLength(1);
    expect(result.pageErrors).toHaveLength(1);
    expect(result.requestFailures).toHaveLength(1);
    expect(result.errors.some((e) => e.includes("official seed"))).toBe(true);
  });

  it("rejects remote http/https arena bundle URLs upfront", async () => {
    expect(isExternalNetworkUrl("https://example.com/arena")).toBe(true);
    expect(isExternalNetworkUrl("http://localhost:8080/index.html")).toBe(true);
    expect(isExternalNetworkUrl("file:///tmp/arena/index.html")).toBe(false);
    expect(isExternalNetworkUrl("data:text/plain;base64,QQ==")).toBe(false);

    const mock = createMockArenaPageDriver();
    await expect(
      verifyArenaAssetsOffline(mock.driver, "https://example.com/index.html"),
    ).rejects.toThrow(/forbids remote URLs/);
  });
});

describe("runArenaEvaluation", () => {
  it("orchestrates multi-run black-box trials, forwards #prompt cleanly, tags profiles, and builds JSON + Markdown reports", async () => {
    const runWithProfile = async (profile: ArenaRunProfile) => {
      const mock = createMockArenaPageDriver({
        scoresByTaskAndTrial: {
          A1: [800, 900, 1000],
          C1: profile === "sys-audio" ? [900, 950, 850] : [400, 500, 600],
        },
      });

      const receivedInputs: AgentBlackBoxTaskInput[] = [];
      let clock = 10_000;
      const agent: AgentBlackBoxSession = {
        async runTask(input: AgentBlackBoxTaskInput) {
          receivedInputs.push(input);
          clock += 250;
          return { status: "completed" };
        },
      };

      const report = await runArenaEvaluation({
        driver: mock.driver,
        agent,
        indexHtmlPath: "/tmp/readonly-arena/index.html",
        profile,
        locale: "zh",
        seed: OFFICIAL_ARENA_SEED,
        runsPerTask: 3,
        taskCodes: ["A1", "C1"],
        arenaCommitSha: "deadbee",
        modelId: "linger-live-v2",
        hardware: "MacBookPro-M4",
        generatedAt: "2026-12-23T05:00:00.000Z",
        captureInitialFrame: true,
        now: () => clock,
      });

      return { report, receivedInputs };
    };

    const micParity = await runWithProfile("mic-parity");
    const sysAudio = await runWithProfile("sys-audio");

    expect(micParity.receivedInputs).toHaveLength(6);
    for (const input of micParity.receivedInputs) {
      expect(input.profile).toBe("mic-parity");
      expect(input.seed).toBe("live-01");
      expect(input.locale).toBe("zh");
      expect(input.prompt).toContain("任务说明");
      expect(input.prompt).toContain(`[${input.task.code}]`);
      expect(input.initialFrame).toBeInstanceOf(Uint8Array);
      // Black-box boundary check: no browser driver leaked into agent input.
      expect("driver" in input).toBe(false);
    }

    expect(micParity.report.schemaVersion).toBe("1.0.0");
    expect(micParity.report.offlineViolations).toEqual([]);
    expect(micParity.report.trials).toHaveLength(6);
    expect(micParity.report.scorecard.metadata.profile).toBe("mic-parity");
    expect(micParity.report.scorecard.byTask.A1?.meanScore).toBeCloseTo(900, 6);
    expect(micParity.report.scorecard.byTask.C1?.meanScore).toBeCloseTo(500, 6);
    expect(micParity.report.scorecard.byTask.A1?.meanLatencyMs).toBe(250);
    expect(micParity.report.scorecard.overallMeanScore).toBeCloseTo(700, 6);

    expect(sysAudio.report.scorecard.metadata.profile).toBe("sys-audio");
    expect(sysAudio.report.scorecard.byTask.C1?.meanScore).toBeCloseTo(900, 6);
    expect(sysAudio.report.scorecard.overallMeanScore).toBeCloseTo(900, 6);

    // Deterministic JSON serialization and Markdown table verification
    const serialized = JSON.stringify(sysAudio.report);
    const reparsed = JSON.parse(serialized) as {
      scorecard: { metadata: { profile: string }; overallMeanScore: number };
      markdown: string;
    };
    expect(reparsed.scorecard.metadata.profile).toBe("sys-audio");
    expect(reparsed.scorecard.overallMeanScore).toBeCloseTo(900, 6);

    expect(sysAudio.report.markdown).toContain(
      "# Interactive Arena Benchmark Report",
    );
    expect(sysAudio.report.markdown).toContain("`sys-audio`");
    expect(sysAudio.report.markdown).toContain("`live-01`");
    expect(sysAudio.report.markdown).toContain(
      "| A1 | `cups` | A | no | 3 | 900.0 |",
    );
    expect(sysAudio.report.markdown).toContain(
      "| C1 | `stop` | C | yes | 3 | 900.0 |",
    );
    expect(sysAudio.report.markdown).toBe(
      formatArenaReportMarkdown({
        schemaVersion: sysAudio.report.schemaVersion,
        scorecard: sysAudio.report.scorecard,
        trials: sysAudio.report.trials,
        offlineViolations: sysAudio.report.offlineViolations,
      }),
    );
  });

  it("flags offline network leaks during evaluation trials and isolates agent runtime failures", async () => {
    const mock = createMockArenaPageDriver({
      externalRequestsOnTask: {
        B1: [
          {
            url: "https://analytics.example.invalid/collect",
            method: "POST",
            kind: "request",
          },
        ],
      },
      scoresByTaskAndTrial: {
        A1: [850],
        B1: [999],
        D1: [777],
      },
    });

    const agent: AgentBlackBoxSession = {
      async runTask(input: AgentBlackBoxTaskInput) {
        if (input.task.code === "D1") {
          throw new Error("Simulated OS input error");
        }
        return { status: "completed" };
      },
    };

    const completedTrials: ArenaTaskTrial[] = [];
    const report = await runArenaEvaluation({
      driver: mock.driver,
      agent,
      indexHtmlPath: "/tmp/readonly-arena/index.html",
      profile: "mic-parity",
      runsPerTask: 1,
      taskCodes: ["A1", "B1", "D1"],
      onTrialComplete: (trial) => completedTrials.push(trial),
    });

    expect(completedTrials).toHaveLength(3);
    expect(report.scorecard.byTask.A1?.meanScore).toBe(850);
    // B1 leaked an https:// request -> strictly invalidated to score 0 & error status
    expect(report.scorecard.byTask.B1?.meanScore).toBe(0);
    expect(report.trials.find((t) => t.taskCode === "B1")?.status).toBe(
      "error",
    );
    expect(report.offlineViolations).toHaveLength(1);
    expect(report.offlineViolations[0]).toContain(
      "https://analytics.example.invalid/collect",
    );
    expect(report.markdown).toContain("## Offline Isolation Violations");

    // D1 agent error isolated without aborting earlier/later tasks
    const d1Trial = report.trials.find((t) => t.taskCode === "D1");
    expect(d1Trial?.status).toBe("error");
    expect(d1Trial?.score).toBe(0);
    expect(d1Trial?.error).toContain("Simulated OS input error");

    // Dimensions type sanity check
    const dims: ArenaDimension[] = report.scorecard.dimensions.map(
      (d) => d.dimension,
    );
    expect(dims).toEqual(["A", "B", "C", "D", "E"]);
  });
});
