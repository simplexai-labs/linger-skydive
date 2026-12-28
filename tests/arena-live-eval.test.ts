import {
  mkdirSync,
  appendFileSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { execFileSync } from "node:child_process";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  ARENA_CUSTOM_INSTRUCTIONS,
  ARENA_PASS_SCORE_THRESHOLD,
  DEFAULT_LADDER_LIVE_EVAL_MAX_STEPS,
  DEFAULT_LIVE_EVAL_ARENA_MODE,
  DEFAULT_LIVE_EVAL_AUDIO_MODE,
  DEFAULT_LIVE_EVAL_DAILY_TOKEN_BUDGET,
  DEFAULT_LIVE_EVAL_MAX_STEPS,
  DEFAULT_LIVE_EVAL_TASK_TOKEN_BUDGET,
  LIVE_EVAL_VIEWPORT,
  PerceptualFrameDedup,
  buildArenaLiveTaskPrompt,
  buildChatCompletionsUrl,
  classifyCompletionFromSignals,
  computeUncachedTokens,
  detectYinFundamentalHz,
  hzToMidiNoteLabel,
  isAllowedLoopbackUrl,
  mapNormalizedToViewport,
  normalizePlaywrightKeyCombo,
  parseModelActions,
  resolveVlmEndpointConfig,
  runArenaLiveEval,
  scrubObjectSecrets,
  scrubSecrets,
  startArenaStaticServer,
  type ArenaCompletionSignal,
  type ArenaPageContext,
  type LiveEvalBrowserFactory,
  type LiveEvalPage,
} from "../benchmarks/arena-harness/src/live-eval.js";
import { FakeSttAdapter } from "../packages/core/dist/index.js";
import {
  findLatestLingerDesktopLog,
  parseDesktopLogLineForLiveTask,
  readLingerLogTailForLiveTask,
  runArenaDesktopAppEval,
} from "../benchmarks/arena-harness/src/desktop-app.js";

const tempDirs: string[] = [];

function createTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

interface RecordedPageAction {
  readonly kind: string;
  readonly args: readonly unknown[];
}

interface CapturedVlmRequest {
  readonly method: string;
  readonly url: string;
  readonly authorization: string | undefined;
  readonly body: {
    readonly model: string;
    readonly temperature: number;
    readonly max_tokens: number;
    readonly stream?: boolean;
    readonly messages: readonly {
      readonly role: string;
      readonly content: unknown;
    }[];
  };
}

async function startMockOpenAiServer(
  handler: (
    req: CapturedVlmRequest,
    callIndex: number,
  ) => { status?: number; body: unknown },
): Promise<{
  readonly baseUrl: string;
  readonly requests: CapturedVlmRequest[];
  close(): Promise<void>;
}> {
  const requests: CapturedVlmRequest[] = [];
  let callIndex = 0;

  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      if ((req.method ?? "GET").toUpperCase() === "GET") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            object: "list",
            data: [{ id: "mock-vlm-vision-35b", max_model_len: 65536 }],
          }),
        );
        return;
      }

      const raw = Buffer.concat(chunks).toString("utf8");
      const parsed = JSON.parse(raw) as CapturedVlmRequest["body"];
      const captured: CapturedVlmRequest = {
        method: req.method ?? "POST",
        url: req.url ?? "/",
        authorization: req.headers.authorization,
        body: parsed,
      };
      requests.push(captured);
      callIndex += 1;

      const reply = handler(captured, callIndex);
      const status = reply.status ?? 200;
      const payload =
        typeof reply.body === "string"
          ? reply.body
          : JSON.stringify(reply.body);
      res.writeHead(status, {
        "Content-Type":
          typeof reply.body === "string"
            ? "text/plain; charset=utf-8"
            : "application/json",
      });
      res.end(payload);
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });

  const addr = server.address();
  if (!addr || typeof addr === "string") {
    throw new Error("Failed to bind mock OpenAI server");
  }

  return {
    baseUrl: `http://127.0.0.1:${String(addr.port)}`,
    requests,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}

describe("arena live-eval unit helpers", () => {
  it("contains zero imports of Wave-3-deprecated planner/engine modules in arena-harness", () => {
    const srcDir = path.resolve(
      import.meta.dirname,
      "../benchmarks/arena-harness/src",
    );
    const forbiddenIdentifiers = [
      "PrefixLedger",
      "ReflexLineParser",
      "buildSharedDualGearSystemPrompt",
      "frameToLedgerRef",
      "TokenBudgetGuard",
      "dual-gear-coordinator",
      "full-duplex-orchestrator",
      "planner-loop",
      "skydive-engine",
    ];

    for (const fileName of readdirSync(srcDir)) {
      if (!/\.(?:ts|mjs|js)$/.test(fileName)) continue;
      const contents = readFileSync(path.join(srcDir, fileName), "utf8");
      for (const forbidden of forbiddenIdentifiers) {
        expect(
          contents,
          `${fileName} must not reference deprecated symbol "${forbidden}"`,
        ).not.toContain(forbidden);
      }
    }
  });

  it("resolves BYOK v2 credentials and explicit overrides cleanly", () => {
    const dir = createTempDir("skydive-byok-");
    const byokPath = path.join(dir, "byok.json");
    writeFileSync(
      byokPath,
      JSON.stringify({
        schema: "localmodels.byok-credentials/v2",
        protocol: "openai-chat",
        base_url: "http://192.168.10.118:3425",
        path: "/v1",
        endpoint: "/chat/completions",
        api_key: "sk-byok-secret-value-1234",
        model_id: "gpu3-qwen4/qwen4-35b-a3b-ud-q4_k_xl",
        context_window: 262144,
      }),
      "utf8",
    );

    const resolved = resolveVlmEndpointConfig({ byokConfigPath: byokPath });
    expect(resolved.endpointUrl).toBe(
      "http://192.168.10.118:3425/v1/chat/completions",
    );
    expect(resolved.model).toBe("gpu3-qwen4/qwen4-35b-a3b-ud-q4_k_xl");
    expect(resolved.apiKey).toBe("sk-byok-secret-value-1234");
    expect(resolved.contextWindow).toBe(262144);
    expect(resolved.source).toBe("byok-config");

    const overridden = resolveVlmEndpointConfig({
      byokConfigPath: byokPath,
      model: "custom-model",
      apiKey: "sk-override-key-9999",
    });
    expect(overridden.model).toBe("custom-model");
    expect(overridden.apiKey).toBe("sk-override-key-9999");

    expect(buildChatCompletionsUrl("http://127.0.0.1:8000/v1")).toBe(
      "http://127.0.0.1:8000/v1/chat/completions",
    );
    expect(
      buildChatCompletionsUrl("http://127.0.0.1:8000/v1/chat/completions"),
    ).toBe("http://127.0.0.1:8000/v1/chat/completions");
  });

  it("deduplicates identical frames and distinguishes changed frames", () => {
    const dedup = new PerceptualFrameDedup();
    const frameA = new Uint8Array([0xff, 0xd8, 10, 20, 30, 40, 50, 0xff, 0xd9]);
    const frameACopy = new Uint8Array([
      0xff, 0xd8, 10, 20, 30, 40, 50, 0xff, 0xd9,
    ]);
    const frameB = new Uint8Array([
      0xff, 0xd8, 200, 210, 220, 230, 240, 250, 111, 222, 0xff, 0xd9,
    ]);

    const d1 = dedup.observe(frameA);
    expect(d1.isDuplicate).toBe(false);
    expect(d1.dedupedFrames).toBe(0);

    const d2 = dedup.observe(frameACopy);
    expect(d2.isDuplicate).toBe(true);
    expect(d2.blobKey).toBe(d1.blobKey);
    expect(d2.dedupedFrames).toBe(1);

    const d3 = dedup.observe(frameB);
    expect(d3.isDuplicate).toBe(false);
    expect(d3.blobKey).not.toBe(d1.blobKey);
    expect(dedup.stats.totalFrames).toBe(3);
    expect(dedup.stats.dedupedFrames).toBe(1);
    expect(dedup.stats.uniqueFrames).toBe(2);
  });

  it("parses live grammar lines, strips think blocks, rescues fenced JSON and directional scroll", () => {
    const direct = parseModelActions(
      '<think>Inspecting button position</think>\nclick 500 250\ntype "hello"\npress enter\nscroll 500 500 down 3\n',
    );
    expect(direct.parseErrors).toHaveLength(0);
    expect(direct.commands.map((c) => c.verb)).toEqual([
      "click",
      "type",
      "press",
      "scroll",
    ]);
    expect(direct.commands[3]?.args).toEqual([500, 500, 0, 360]);

    const fencedJson = parseModelActions(
      '```json\n{"commands":[{"action":"drag","x1":100,"y1":100,"x2":900,"y2":900},{"action":"done","summary":"complete"}]}\n```',
    );
    expect(fencedJson.parseErrors).toHaveLength(0);
    expect(fencedJson.commands.map((c) => c.verb)).toEqual(["drag", "done"]);

    const invalid = parseModelActions("not_a_real_command foo bar");
    expect(invalid.commands).toHaveLength(0);
    expect(invalid.parseErrors).toHaveLength(1);
  });

  it("maps 0..1000 coordinates to 1280x800 viewport and normalizes key combos", () => {
    expect(mapNormalizedToViewport(500, 250, LIVE_EVAL_VIEWPORT)).toEqual({
      x: 640,
      y: 200,
    });
    expect(mapNormalizedToViewport(-50, 1500, LIVE_EVAL_VIEWPORT)).toEqual({
      x: 0,
      y: 800,
    });
    expect(normalizePlaywrightKeyCombo(["cmd", "a"])).toBe("Meta+a");
    expect(normalizePlaywrightKeyCombo(["ctrl", "shift", "enter"])).toBe(
      "Control+Shift+Enter",
    );
  });

  it("classifies completion signals from window.__arenaResult and DOM text", () => {
    const viaWindow = classifyCompletionFromSignals({
      arenaResult: { done: true, passed: true, score: 880, status: "PASS" },
      bodyText: "Finished",
    });
    expect(viaWindow.finished).toBe(true);
    expect(viaWindow.passed).toBe(true);
    expect(viaWindow.score).toBe(880);

    const viaFailBanner = classifyCompletionFromSignals({
      resultText: "Challenge FAILED - Timeout",
      scoreText: "0 / 1000",
      bodyText: "Challenge FAILED - Timeout",
    });
    expect(viaFailBanner.finished).toBe(true);
    expect(viaFailBanner.passed).toBe(false);

    const pending = classifyCompletionFromSignals({
      bodyText: "Track the ball under the cup",
    });
    expect(pending.finished).toBe(false);
    expect(pending.passed).toBe("unknown");

    // Inter-level intermission screen ("下一局 ... 4 秒后自动开始") must NOT mark finished:true,
    // and must extract 550 from "550 / 1000" rather than 1 from "L1".
    const intermission = classifyCompletionFromSignals({
      resultText: "会前改周报 · L1 未通过 550 / 1000",
      bodyText:
        "会前改周报 · L1 未通过 550 / 1000 下一局 · L2 4 秒后自动开始 结束并结算",
    });
    expect(intermission.finished).toBe(false);
    expect(intermission.passed).toBe("unknown");
    expect(intermission.score).toBe(550);

    // Final settlement with "未通过" must classify passed === false (never match "通过" inside "未通过").
    const finalWeiTongGuo = classifyCompletionFromSignals({
      resultText: "未通过 550 / 1000",
      bodyText: "最终结算 · 未通过 550 / 1000",
    });
    expect(finalWeiTongGuo.finished).toBe(true);
    expect(finalWeiTongGuo.passed).toBe(false);
    expect(finalWeiTongGuo.score).toBe(550);

    // Final settlement with numeric score 0..1000 and no explicit pass/fail text uses score >= 700.
    expect(ARENA_PASS_SCORE_THRESHOLD).toBe(700);
    const numericBelowThreshold = classifyCompletionFromSignals({
      doneSelectorVisible: true,
      scoreText: "680 / 1000",
      bodyText: "最终得分: 680 / 1000",
    });
    expect(numericBelowThreshold.finished).toBe(true);
    expect(numericBelowThreshold.passed).toBe(false);
    expect(numericBelowThreshold.score).toBe(680);

    const numericAboveThreshold = classifyCompletionFromSignals({
      doneSelectorVisible: true,
      scoreText: "720 / 1000",
      bodyText: "最终得分: 720 / 1000",
    });
    expect(numericAboveThreshold.finished).toBe(true);
    expect(numericAboveThreshold.passed).toBe(true);
    expect(numericAboveThreshold.score).toBe(720);

    // Ladder summary ("测试完成" + "通过 0 / 5 个有效回合") must NOT false-positive pass on "通过 0 / 5"!
    const ladderZeroAvg = classifyCompletionFromSignals({
      doneSelectorVisible: true,
      statusText: "测试完成",
      scoreText: "120 / 1000 平均分",
      resultText: "测试完成 120 / 1000 平均分 通过 0 / 5 个有效回合",
      bodyText: "测试完成 120 / 1000 平均分 通过 0 / 5 个有效回合",
    });
    expect(ladderZeroAvg.finished).toBe(true);
    expect(ladderZeroAvg.passed).toBe(false);
    expect(ladderZeroAvg.score).toBe(120);
  });

  it("aligns task prompt coordinate space with norm1000 models and detects YIN musical pitch", () => {
    expect(DEFAULT_LIVE_EVAL_AUDIO_MODE).toBe("acoustic-live");
    expect(DEFAULT_LIVE_EVAL_ARENA_MODE).toBe("ladder");
    expect(DEFAULT_LADDER_LIVE_EVAL_MAX_STEPS).toBe(120);

    const normPrompt = buildArenaLiveTaskPrompt({
      task: {
        code: "A1",
        id: "cups",
        dimension: "A",
        titleEn: "Where's the Ball?",
        titleZh: "三仙归洞",
        isEmbeddedCups: true,
      },
      lang: "zh",
      seed: "live-01",
      pageContext: {
        title: "A1",
        promptText: "Track the ball",
        visibleText: "Start",
        hasAgentGuide: false,
      },
      coordinateSpace: "norm1000",
      arenaMode: "ladder",
    });
    expect(normPrompt).toContain("normalized 0..1000 x 0..1000");
    expect(normPrompt).not.toContain("use exact pixel coordinates 0..1280");
    expect(ARENA_CUSTOM_INSTRUCTIONS).not.toContain("1280x800 image pixels");

    // Synthesize 2048 samples of E4 (329.63 Hz) @ 48 kHz and verify YIN pitch + MIDI note label.
    const sr = 48_000;
    const samples = new Float32Array(2048);
    for (let i = 0; i < samples.length; i += 1) {
      samples[i] = 0.25 * Math.sin((2 * Math.PI * 329.63 * i) / sr);
    }
    const pitch = detectYinFundamentalHz(samples, sr);
    expect(pitch).not.toBeNull();
    expect(Math.abs((pitch?.hz ?? 0) - 329.63)).toBeLessThan(2);
    const label = hzToMidiNoteLabel(pitch!.hz);
    expect(label.note).toBe("E4");
    expect(label.midi).toBe(64);
  });

  it("computes uncached token usage excluding KV-cached prefix tokens", () => {
    expect(DEFAULT_LIVE_EVAL_MAX_STEPS).toBe(24);
    expect(DEFAULT_LIVE_EVAL_TASK_TOKEN_BUDGET).toBe(400_000);
    expect(DEFAULT_LIVE_EVAL_DAILY_TOKEN_BUDGET).toBe(10_000_000);

    expect(
      computeUncachedTokens({
        promptTokens: 150_000,
        cachedTokens: 135_000,
        completionTokens: 400,
      }),
    ).toBe(15_400);
    expect(
      computeUncachedTokens({
        promptTokens: 1_000,
        cachedTokens: 2_000,
        completionTokens: 50,
      }),
    ).toBe(50);
  });

  it("enforces strict loopback origin checks and static server path confinement", async () => {
    const allowed = "http://127.0.0.1:41234";
    expect(
      isAllowedLoopbackUrl("http://127.0.0.1:41234/index.html", allowed),
    ).toBe(true);
    expect(
      isAllowedLoopbackUrl("http://localhost:41234/cups.html?lang=zh", allowed),
    ).toBe(true);
    expect(isAllowedLoopbackUrl("data:image/png;base64,AA==", allowed)).toBe(
      true,
    );
    expect(
      isAllowedLoopbackUrl("https://cdn.example.com/lib.js", allowed),
    ).toBe(false);
    expect(isAllowedLoopbackUrl("http://127.0.0.1:9999/other", allowed)).toBe(
      false,
    );
    expect(isAllowedLoopbackUrl("wss://socket.example.com", allowed)).toBe(
      false,
    );

    const arenaDir = createTempDir("skydive-static-");
    writeFileSync(
      path.join(arenaDir, "index.html"),
      "<h1>Arena Home</h1>",
      "utf8",
    );
    const server = await startArenaStaticServer(arenaDir);
    try {
      const okResp = await fetch(
        `${server.baseUrl}/index.html?lang=zh&seed=live-01`,
      );
      expect(okResp.status).toBe(200);
      expect(await okResp.text()).toContain("Arena Home");

      const traversalResp = await fetch(
        `${server.baseUrl}/..%2F..%2Fetc%2Fpasswd`,
      );
      expect(traversalResp.status).toBe(403);
    } finally {
      await server.close();
    }
  });

  it("scrubs explicit secrets, Bearer tokens, and sk- keys from strings and objects", () => {
    const secret = "my-ultra-secret-byok-token-xyz";
    expect(
      scrubSecrets(
        `Error with ${secret} and Bearer abcdefgh12345678 and sk-test123456`,
        [secret],
      ),
    ).toBe("Error with [REDACTED] and Bearer [REDACTED] and [REDACTED]");

    const scrubbed = scrubObjectSecrets(
      {
        api_key: secret,
        nested: { error: `Failed using ${secret}` },
      },
      [secret],
    );
    expect(scrubbed.api_key).toBe("[REDACTED]");
    expect(scrubbed.nested.error).toBe("Failed using [REDACTED]");
  });
});

describe("arena live-eval end-to-end integration via LiveSkydiveHost over UDS", () => {
  it("drives LiveSkydiveHost + SkydiveControlClient over UDS control.sock, runs Fast + Slow gears, records FullDuplexRuntimeSnapshot, and scrubs API keys", async () => {
    const secretKey = "sk-live-secret-do-not-leak-987654321";
    const arenaDir = createTempDir("skydive-arena-fixture-");
    writeFileSync(
      path.join(arenaDir, "index.html"),
      `<!doctype html><html><head><title>Arena Lobby</title></head><body><div id="prompt">Solve the puzzle</div></body></html>`,
      "utf8",
    );
    writeFileSync(
      path.join(arenaDir, "cups.html"),
      `<!doctype html><html><head><title>A1 Cups Tracking</title></head><body><div id="goal">Track the hidden ball and click the winning cup.</div></body></html>`,
      "utf8",
    );

    const byokPath = path.join(createTempDir("skydive-byok-int-"), "byok.json");

    // Task 1 (A1 / cups) running through real `LiveSkydiveHost` (`1280x800` pixels):
    //   Call 1 (Fast step 1): click 640 200 + type "cup-2" + press enter
    //   Call 2 (Fast step 2): drag 128 80 1152 720 + scroll 640 400 0 240
    //   Call 3 (Fast step 3): done "Clicked winning cup"
    //   Call 4 (Slow gear reflection): {"task_completed":true,"should_continue":false,"next_action_plan":""}
    // Task 2 (A2 / penguin):
    //   Call 5 (Fast step 1): HTTP 500 echoing secretKey -> error must be scrubbed!
    let slowVerifiedA1 = false;
    const mockServer = await startMockOpenAiServer((req, callIndex) => {
      const lastMsg = req.body.messages[req.body.messages.length - 1];
      const lastText =
        typeof lastMsg?.content === "string"
          ? lastMsg.content
          : JSON.stringify(lastMsg?.content ?? "");
      const isSlow = lastText.includes("[GEAR: ARBITER]");

      if (isSlow) {
        slowVerifiedA1 = true;
        return {
          body: {
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    task_completed: true,
                    should_continue: false,
                    next_action_plan: "",
                  }),
                },
              },
            ],
            usage: {
              prompt_tokens: 540,
              completion_tokens: 16,
              prompt_tokens_details: { cached_tokens: 420 },
            },
          },
        };
      }

      const fastReplies = [
        "click 640 200",
        'type "cup-2"',
        "press enter",
        "```text\ndrag 128 80 1152 720\n```",
        "scroll 640 400 0 240",
        '{"action":"done","summary":"Clicked winning cup"}',
      ];
      const stepReply = fastReplies[callIndex - 1];
      if (stepReply !== undefined) {
        return {
          body: {
            choices: [
              {
                message: {
                  content: stepReply,
                },
              },
            ],
            usage: {
              prompt_tokens: 420 + (callIndex - 1) * 30,
              completion_tokens: 16,
              prompt_tokens_details: {
                cached_tokens: callIndex === 1 ? 0 : 300 + (callIndex - 2) * 30,
              },
            },
          },
        };
      }
      return {
        status: 500,
        body: `Upstream gateway rejected Bearer ${secretKey} (${secretKey})`,
      };
    });

    try {
      writeFileSync(
        byokPath,
        JSON.stringify({
          schema: "localmodels.byok-credentials/v2",
          protocol: "openai-chat",
          base_url: mockServer.baseUrl,
          path: "/v1",
          endpoint: "/chat/completions",
          api_key: secretKey,
          model_id: "mock-vlm-vision-35b",
          context_window: 65536,
          coordinate_space: "pixels",
        }),
        "utf8",
      );

      const vlm = resolveVlmEndpointConfig({ byokConfigPath: byokPath });
      const recordedActions: RecordedPageAction[] = [];
      const visitedUrls: string[] = [];

      const frameInitial = new Uint8Array([
        0xff, 0xd8, 12, 34, 56, 78, 90, 11, 22, 33, 0xff, 0xd9,
      ]);
      const frameAfterDrag = new Uint8Array([
        0xff, 0xd8, 250, 240, 230, 220, 210, 200, 190, 180, 170, 160, 0xff,
        0xd9,
      ]);

      let pageCounter = 0;
      const browserFactory: LiveEvalBrowserFactory = {
        async createPage(allowedOrigin: string): Promise<LiveEvalPage> {
          pageCounter += 1;
          const isFirstTask = pageCounter === 1;
          let fetchedHtml = "";
          let didDrag = false;
          let didScroll = false;

          return {
            async goto(url: string): Promise<void> {
              expect(isAllowedLoopbackUrl(url, allowedOrigin)).toBe(true);
              visitedUrls.push(url);
              const resp = await fetch(url);
              expect(resp.status).toBe(200);
              fetchedHtml = await resp.text();
            },
            async setViewportSize(size): Promise<void> {
              expect(size).toEqual({ width: 1280, height: 800 });
            },
            async enterTaskStageIfLobby(): Promise<void> {
              // No-op in fixture
            },
            async dismissAgentGuide(): Promise<string> {
              return isFirstTask
                ? "Guide: track the ball under the three cups."
                : "Guide: follow the penguin.";
            },
            async extractPageContext(): Promise<ArenaPageContext> {
              const titleMatch = /<title>(.*?)<\/title>/i.exec(fetchedHtml);
              return {
                title: titleMatch?.[1] ?? "Arena Task",
                promptText: isFirstTask
                  ? "Track the hidden ball and click the winning cup."
                  : "Click the penguin target.",
                visibleText: isFirstTask
                  ? "Three cups ready. Start round."
                  : "Penguin moving across ice.",
                hasAgentGuide: true,
              };
            },
            async inspectCompletion(): Promise<ArenaCompletionSignal> {
              if (isFirstTask && didDrag && didScroll && slowVerifiedA1) {
                return {
                  finished: true,
                  passed: true,
                  statusText: "PASS (score=920)",
                  score: 920,
                  pageTextExcerpt: "PASS score 920 / 1000",
                };
              }
              return {
                finished: false,
                passed: "unknown",
                statusText: "",
                score: null,
                pageTextExcerpt: "In progress",
              };
            },
            async screenshotJpeg(): Promise<Uint8Array> {
              if (didDrag && didScroll) {
                return new Uint8Array(frameAfterDrag);
              }
              return new Uint8Array(frameInitial);
            },
            async mouseClick(x, y, button): Promise<void> {
              recordedActions.push({ kind: "click", args: [x, y, button] });
            },
            async mouseDblClick(x, y): Promise<void> {
              recordedActions.push({ kind: "dblclick", args: [x, y] });
            },
            async mouseMove(x, y): Promise<void> {
              recordedActions.push({ kind: "move", args: [x, y] });
            },
            async mouseDown(x, y, button): Promise<void> {
              recordedActions.push({
                kind: "mouse_down",
                args: [x, y, button],
              });
            },
            async mouseUp(x, y, button): Promise<void> {
              recordedActions.push({ kind: "mouse_up", args: [x, y, button] });
            },
            async mouseDrag(x1, y1, x2, y2): Promise<void> {
              didDrag = true;
              recordedActions.push({ kind: "drag", args: [x1, y1, x2, y2] });
            },
            async mouseWheel(x, y, dx, dy): Promise<void> {
              didScroll = true;
              recordedActions.push({ kind: "scroll", args: [x, y, dx, dy] });
            },
            async keyboardType(text): Promise<void> {
              recordedActions.push({ kind: "type", args: [text] });
            },
            async keyboardPress(key): Promise<void> {
              recordedActions.push({ kind: "press", args: [key] });
            },
            async waitForTimeout(): Promise<void> {
              // Instant in test
            },
            getExternalNetworkViolations(): readonly string[] {
              return [];
            },
            async close(): Promise<void> {
              // No-op
            },
          };
        },
      };

      const report = await runArenaLiveEval({
        arenaRoot: arenaDir,
        vlm,
        browserFactory,
        taskCodes: ["A1", "A2"],
        lang: "zh",
        seed: "live-01",
        maxSteps: 8,
        stepTimeoutMs: 5_000,
        taskTimeoutMs: 15_000,
      });

      // 1. Verify loopback Arena URLs were loaded with lang & seed.
      expect(visitedUrls[0]).toMatch(
        /^http:\/\/127\.0\.0\.1:\d+\/cups\.html\?lang=zh&seed=live-01$/,
      );
      expect(visitedUrls[1]).toMatch(
        /^http:\/\/127\.0\.0\.1:\d+\/index\.html\?lang=zh&seed=live-01#penguin$/,
      );

      // 2. Verify LiveModelClient streaming requests + SlowGear reflection call.
      expect(mockServer.requests).toHaveLength(8);
      const req1 = mockServer.requests[0]!;
      expect(req1.authorization).toBe(`Bearer ${secretKey}`);
      expect(req1.body.model).toBe("mock-vlm-vision-35b");
      expect(req1.body.stream).toBe(true);
      expect(req1.body.temperature).toBe(0);
      expect(req1.body.max_tokens).toBe(512);
      expect(req1.body.messages[0]?.role).toBe("system");
      const req1UserContent = req1.body.messages[1]?.content;
      expect(Array.isArray(req1UserContent)).toBe(true);
      const req1Parts = req1UserContent as {
        type: string;
        image_url?: { url: string };
      }[];
      expect(req1Parts.some((p) => p.type === "text")).toBe(true);
      expect(
        req1Parts.some(
          (p) =>
            p.type === "image_url" &&
            p.image_url?.url.startsWith("data:image/jpeg;base64,"),
        ),
      ).toBe(true);

      // 3. Verify CompanionExecutor UDS commands executed on LiveEvalPage in 1280x800 pixels.
      expect(recordedActions).toEqual([
        { kind: "click", args: [640, 200, "left"] },
        { kind: "type", args: ["cup-2"] },
        { kind: "press", args: ["Enter"] },
        { kind: "drag", args: [128, 80, 1152, 720] },
        { kind: "scroll", args: [640, 400, 0, 240] },
      ]);

      // 4. Verify per-task metrics, FullDuplexRuntimeSnapshot, and dimension/overall summary.
      expect(report.tasks).toHaveLength(2);
      const a1 = report.tasks[0]!;
      expect(a1.taskId).toBe("A1");
      expect(a1.dimension).toBe("A");
      expect(a1.title).toBe("A1 Cups Tracking");
      expect(a1.passed).toBe(true);
      expect(a1.score).toBe(920);
      expect(a1.actionsExecuted).toBe(5);
      expect(a1.dedupedFrames).toBeGreaterThanOrEqual(1);
      expect(a1.parseErrors).toBe(0);
      expect(a1.promptTokens).toBeGreaterThan(0);
      expect(a1.completionTokens).toBeGreaterThan(0);
      expect(a1.firstActionMs).not.toBeNull();
      expect(a1.error).toBeNull();
      expect(a1.runtimeSnapshot).toBeDefined();
      expect(a1.runtimeSnapshot?.activeProviderProfile).toBe("local-vllm");
      expect(a1.stepsTaken).toBe(6);
      expect(a1.runtimeSnapshot?.dualGearTurns).toBe(6);
      expect(a1.runtimeSnapshot?.slowGearCalls).toBe(1);
      expect(a1.runtimeSnapshot?.framesIngested).toBeGreaterThanOrEqual(2);

      const a2 = report.tasks[1]!;
      expect(a2.taskId).toBe("A2");
      expect(a2.passed).toBe("unknown");
      expect(a2.error).toContain("VLM HTTP 500");
      expect(a2.error).toContain("[REDACTED]");

      expect(report.summary.totalTasks).toBe(2);
      expect(report.summary.passedTasks).toBe(1);
      expect(report.summary.passRate).toBe(0.5);
      expect(report.summary.activeProviderProfile).toBe("local-vllm");
      expect(report.summary.totalDualGearTurns).toBeGreaterThanOrEqual(1);
      expect(report.summary.totalFramesIngested).toBeGreaterThanOrEqual(2);
      expect(report.summary.model).toBe("mock-vlm-vision-35b");
      expect(report.summary.lang).toBe("zh");
      expect(report.summary.seed).toBe("live-01");
      expect(report.dimensions).toHaveLength(5);
      expect(report.dimensions[0]?.dimension).toBe("A");
      expect(report.dimensions[0]?.passedTasks).toBe(1);
      expect(report.dimensions[0]?.totalTasks).toBe(2);

      // 5. Verify secret API key NEVER leaks into JSON or Markdown reports.
      const serializedJson = JSON.stringify(report);
      expect(serializedJson).not.toContain(secretKey);
      expect(report.markdown).not.toContain(secretKey);
      expect(report.markdown).toContain(
        "# Skydive-Arena Live VLM Evaluation Report",
      );
      expect(report.markdown).toContain("`local-vllm`");
      expect(report.markdown).toContain("A1 (`cups`)");
      expect(report.markdown).toContain("PASS");
    } finally {
      await mockServer.close();
    }
  });

  it("tails Linger desktop logs and runs --mode desktop-app end-to-end", async () => {
    const logDir = createTempDir("linger-logs-");
    const logPath = path.join(logDir, "desktop-2026-12-23.log");
    writeFileSync(
      logPath,
      '2026-12-23T14:00:00.000Z [INFO] [Skydive] boot {"ok":true}\n',
      "utf8",
    );

    expect(findLatestLingerDesktopLog(logDir)).toBe(logPath);

    const sampleLine =
      '2026-12-23T14:01:12.000Z [INFO] [Skydive] skydive.live.task_finished {"taskId":"t-1","status":"completed","steps":3,"firstActionMs":412,"totalMs":2180,"cacheHitRatio":0.76,"snapshot":{"dualGearTurns":3,"slowGearCalls":1,"framesIngested":42,"motionSamplesRecorded":6,"proactiveWatchChecks":0,"speculativePrefetches":0,"liveFramePushes":5,"toolRounds":0,"activeProviderProfile":"local-vllm","ledgerMessages":8,"ledgerTokensEstimate":2400,"lastTtftMs":395,"lastTaskTotalMs":2180,"cacheHitRatio":0.76,"evictions":0,"prefills":0}}';
    const parsed = parseDesktopLogLineForLiveTask(sampleLine);
    expect(parsed?.event).toBe("skydive.live.task_finished");
    expect(parsed?.steps).toBe(3);
    expect(parsed?.firstActionMs).toBe(412);
    expect(parsed?.snapshot?.activeProviderProfile).toBe("local-vllm");
    expect(parsed?.snapshot?.slowGearCalls).toBe(1);

    const initialOffset = readFileSync(logPath).byteLength;
    appendFileSync(logPath, sampleLine + "\n", "utf8");
    const tailRes = readLingerLogTailForLiveTask(logPath, initialOffset);
    expect(tailRes.matchedEvents).toHaveLength(1);
    expect(tailRes.matchedEvents[0]?.snapshot?.framesIngested).toBe(42);

    const arenaDir = createTempDir("skydive-desktop-arena-");
    writeFileSync(
      path.join(arenaDir, "cups.html"),
      `<!doctype html><html><head><title>A1 Desktop Cups</title></head><body><div id="goal">Click the winning cup</div></body></html>`,
      "utf8",
    );

    const submittedPrompts: string[] = [];
    let taskFinishedInBrowser = false;

    const browserFactory: LiveEvalBrowserFactory = {
      async createPage(): Promise<LiveEvalPage> {
        return {
          async goto(): Promise<void> {},
          async setViewportSize(): Promise<void> {},
          async enterTaskStageIfLobby(): Promise<void> {},
          async dismissAgentGuide(): Promise<string> {
            return "Click the winning cup.";
          },
          async extractPageContext(): Promise<ArenaPageContext> {
            return {
              title: "A1 Desktop Cups",
              promptText: "Click the winning cup.",
              visibleText: "Three cups ready",
              hasAgentGuide: false,
            };
          },
          async inspectCompletion(): Promise<ArenaCompletionSignal> {
            if (taskFinishedInBrowser) {
              return {
                finished: true,
                passed: true,
                statusText: "PASS (score=950)",
                score: 950,
                pageTextExcerpt: "PASS 950",
              };
            }
            return {
              finished: false,
              passed: "unknown",
              statusText: "",
              score: null,
              pageTextExcerpt: "Running",
            };
          },
          async screenshotJpeg(): Promise<Uint8Array> {
            return new Uint8Array([0xff, 0xd8, 0xff, 0xd9]);
          },
          async mouseClick(): Promise<void> {},
          async mouseDblClick(): Promise<void> {},
          async mouseMove(): Promise<void> {},
          async mouseDown(): Promise<void> {},
          async mouseUp(): Promise<void> {},
          async mouseDrag(): Promise<void> {},
          async mouseWheel(): Promise<void> {},
          async keyboardType(): Promise<void> {},
          async keyboardPress(): Promise<void> {},
          async waitForTimeout(): Promise<void> {},
          getExternalNetworkViolations(): readonly string[] {
            return [];
          },
          async close(): Promise<void> {},
        };
      },
    };

    const desktopReport = await runArenaDesktopAppEval({
      arenaRoot: arenaDir,
      browserFactory,
      taskCodes: ["A1"],
      lingerLogDir: logDir,
      pollIntervalMs: 50,
      taskTimeoutMs: 5_000,
      async submitPrompt(prompt) {
        submittedPrompts.push(prompt);
        taskFinishedInBrowser = true;
        appendFileSync(logPath, sampleLine + "\n", "utf8");
      },
      async cancelActiveTurn() {},
    });

    expect(submittedPrompts).toHaveLength(1);
    expect(submittedPrompts[0]).toContain("[Arena A1 / cups]");
    expect(desktopReport.mode).toBe("desktop-app");
    expect(desktopReport.lingerLogPath).toBe(logPath);
    expect(desktopReport.tasks[0]?.passed).toBe(true);
    expect(desktopReport.tasks[0]?.score).toBe(950);
    expect(desktopReport.tasks[0]?.stepsTaken).toBe(3);
    expect(desktopReport.tasks[0]?.firstActionMs).toBe(412);
    expect(desktopReport.tasks[0]?.runtimeSnapshot?.activeProviderProfile).toBe(
      "local-vllm",
    );
  });

  it("continues after premature done on Start button, forwards speechSynthesis cues without triggering user stop, and enforces uncached token budget", async () => {
    const arenaDir = createTempDir("skydive-continuation-arena-");
    writeFileSync(
      path.join(arenaDir, "index.html"),
      `<!doctype html><html><head><title>C1 Audio Stop</title></head><body><div id="goal">Click Start, wait for the spoken Stop cue, then click Stop.</div></body></html>`,
      "utf8",
    );

    let clickedStart = false;
    let clickedStopButton = false;
    let slowCalls = 0;
    const queuedSpokenCues: string[] = [];

    const mockServer = await startMockOpenAiServer((req) => {
      const lastMsg = req.body.messages[req.body.messages.length - 1];
      const lastText =
        typeof lastMsg?.content === "string"
          ? lastMsg.content
          : JSON.stringify(lastMsg?.content ?? "");
      const isSlow = lastText.includes("[GEAR: ARBITER]");

      if (isSlow) {
        slowCalls += 1;
        return {
          body: {
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    task_completed: true,
                    should_continue: false,
                    next_action_plan: "",
                  }),
                },
              },
            ],
            // High total prompt tokens (90k) with 85k KV-cached -> only 5,020 uncached!
            usage: {
              prompt_tokens: 90_000,
              completion_tokens: 20,
              prompt_tokens_details: { cached_tokens: 85_000 },
            },
          },
        };
      }

      if (!clickedStart) {
        // Round 1: model clicks Start and prematurely emits `done`!
        return {
          body: {
            choices: [
              {
                message: {
                  content: 'click 640 420\ndone "Clicked start button"',
                },
              },
            ],
            usage: {
              prompt_tokens: 80_000,
              completion_tokens: 25,
              prompt_tokens_details: { cached_tokens: 75_000 },
            },
          },
        };
      }

      // Round 2 (continuation on SAME LiveSkydiveHost): verify spoken cue arrived in prompt!
      expect(JSON.stringify(req.body.messages)).toContain(
        "[Arena spoken audio cue]: 停！",
      );
      return {
        body: {
          choices: [
            {
              message: {
                content: 'click 640 520\ndone "Clicked stop on spoken cue"',
              },
            },
          ],
          usage: {
            prompt_tokens: 95_000,
            completion_tokens: 30,
            prompt_tokens_details: { cached_tokens: 90_000 },
          },
        },
      };
    });

    try {
      const vlm = resolveVlmEndpointConfig({
        baseUrl: mockServer.baseUrl,
        model: "mock-vlm-audio-cont",
        coordinateSpace: "pixels",
      });

      const browserFactory: LiveEvalBrowserFactory = {
        async createPage(): Promise<LiveEvalPage> {
          return {
            async goto(): Promise<void> {},
            async setViewportSize(): Promise<void> {},
            async enterTaskStageIfLobby(): Promise<void> {},
            async dismissAgentGuide(): Promise<string> {
              return "Click Start, then click Stop when you hear the spoken cue.";
            },
            async extractPageContext(): Promise<ArenaPageContext> {
              return {
                title: "C1 Audio Stop",
                promptText:
                  "Click Start, then click Stop when you hear the spoken cue.",
                visibleText: clickedStart ? "Listening..." : "Start",
                hasAgentGuide: false,
              };
            },
            async inspectCompletion(): Promise<ArenaCompletionSignal> {
              if (clickedStart && clickedStopButton && slowCalls >= 2) {
                return {
                  finished: true,
                  passed: true,
                  statusText: "通过 940 / 1000",
                  score: 940,
                  pageTextExcerpt: "通过 940 / 1000",
                };
              }
              return {
                finished: false,
                passed: "unknown",
                statusText: "",
                score: null,
                pageTextExcerpt: clickedStart
                  ? "Playing..."
                  : "Waiting to start",
              };
            },
            async screenshotJpeg(): Promise<Uint8Array> {
              return new Uint8Array([
                0xff,
                0xd8,
                clickedStart ? 99 : 11,
                clickedStopButton ? 88 : 22,
                0xff,
                0xd9,
              ]);
            },
            async mouseClick(_x, y): Promise<void> {
              if (y === 420) {
                clickedStart = true;
                // Simulate window.speechSynthesis.speak("停！") after Start click!
                queuedSpokenCues.push("停！");
              } else if (y === 520) {
                clickedStopButton = true;
              }
            },
            async mouseDblClick(): Promise<void> {},
            async mouseMove(): Promise<void> {},
            async mouseDown(): Promise<void> {},
            async mouseUp(): Promise<void> {},
            async mouseDrag(): Promise<void> {},
            async mouseWheel(): Promise<void> {},
            async keyboardType(): Promise<void> {},
            async keyboardPress(): Promise<void> {},
            async drainSpokenCues(): Promise<readonly string[]> {
              return queuedSpokenCues.splice(0, queuedSpokenCues.length);
            },
            async waitForTimeout(): Promise<void> {},
            getExternalNetworkViolations(): readonly string[] {
              return [];
            },
            async close(): Promise<void> {},
          };
        },
      };

      // Total raw prompt tokens = 355,000 (> 50,000), while uncached tokens = ~20,095 (< 50,000)!
      const report = await runArenaLiveEval({
        arenaRoot: arenaDir,
        vlm,
        browserFactory,
        taskCodes: ["C1"],
        maxSteps: 8,
        taskTokenBudget: 50_000,
        stepTimeoutMs: 5_000,
        taskTimeoutMs: 15_000,
      });

      const c1 = report.tasks[0]!;
      expect(c1.error).toBeNull();
      expect(c1.passed).toBe(true);
      expect(c1.score).toBe(940);
      expect(c1.actionsExecuted).toBe(2);
      expect(c1.stepsTaken).toBeGreaterThanOrEqual(2);
      expect(c1.promptTokens).toBe(355_000);
      expect(c1.cachedTokens).toBe(335_000);
      expect(c1.runtimeSnapshot?.dualGearTurns).toBeGreaterThanOrEqual(2);
    } finally {
      await mockServer.close();
    }
  });

  it("exposes --mode live-eval|desktop-app and BYOK flags via cli.mjs --help", () => {
    const cliPath = path.resolve(
      import.meta.dirname,
      "../benchmarks/arena-harness/src/cli.mjs",
    );
    const out = execFileSync(process.execPath, [cliPath, "--help"], {
      encoding: "utf8",
    });
    expect(out).toContain("--mode <verify|run|live-eval|desktop-app>");
    expect(out).toContain("--audio-mode <acoustic-live|manifest-oracle>");
    expect(out).toContain("--arena-mode <ladder|single>");
    expect(out).toContain("--stt-base-url");
    expect(out).toContain("--linger-log-dir");
    expect(out).toContain("--capsule-shortcut");
    expect(out).toContain("--byok-config");
    expect(out).toContain("--base-url");
    expect(out).toContain("--api-key");
    expect(out).toContain("--max-steps");
    expect(out).toContain("--step-timeout-ms");
    expect(out).toContain("--task-timeout-ms");
    expect(out).toContain("--out-json");
    expect(out).toContain("--out-md");
  });

  it("avoids doubled system prompts, continues cleanly across Slow-gear paused rounds (B1), and resolves Web Audio PCM SHA-256 voice onset cues", async () => {
    const arenaDir = createTempDir("skydive-b1-webaudio-arena-");
    const voiceDir = path.join(arenaDir, "voice");
    mkdirSync(voiceDir, { recursive: true });
    const fakeClipSha =
      "4ce2fa2a80e6281c2c5048a2936b6813ef66e2c263523efcf51b6b64cc5159c8";
    writeFileSync(
      path.join(voiceDir, "manifest.json"),
      JSON.stringify({
        format: "PCM16 mono 24 kHz",
        // Mirrors upstream `skydive-arena/voice/manifest.json` (clips keyed by "<lang>.<clip>").
        clips: {
          "zh.that_prev_keep": {
            text: "上一张，帮我留下来。",
            asr: "上一张帮我留下来",
            ms: 1600,
            pcm_sha256: fakeClipSha,
          },
        },
      }),
      "utf8",
    );
    writeFileSync(
      path.join(arenaDir, "index.html"),
      `<!doctype html><html><head><title>B1 That Photo</title></head><body><div id="goal">Count from voice onset and pick the referenced photo.</div></body></html>`,
      "utf8",
    );

    let clickedStart = false;
    let selectedPhoto = false;
    let fastCalls = 0;
    let slowCalls = 0;
    const queuedCues: string[] = [];

    const mockServer = await startMockOpenAiServer((req) => {
      // System prompt MUST NOT be doubled: ARENA_CUSTOM_INSTRUCTIONS appears once,
      // and the core fast/slow system header appears once.
      const rawSysContent = req.body.messages[0]?.content;
      const sysText =
        typeof rawSysContent === "string"
          ? rawSysContent
          : JSON.stringify(rawSysContent ?? "");
      const arenaInstructionOccurrences =
        sysText.split(ARENA_CUSTOM_INSTRUCTIONS).length - 1;
      expect(arenaInstructionOccurrences).toBe(1);
      const userInstructionsHeaderCount =
        sysText.split("## User instructions").length - 1;
      expect(userInstructionsHeaderCount).toBe(1);

      const lastMsg = req.body.messages[req.body.messages.length - 1];
      const lastText =
        typeof lastMsg?.content === "string"
          ? lastMsg.content
          : JSON.stringify(lastMsg?.content ?? "");
      const isSlow = lastText.includes("[GEAR: ARBITER]");

      if (isSlow) {
        slowCalls += 1;
        if (!selectedPhoto) {
          // Round 1 Slow reflection yields status="paused" while waiting for slideshow + voice cue!
          return {
            body: {
              choices: [
                {
                  message: {
                    content: JSON.stringify({
                      task_completed: false,
                      should_continue: false,
                      next_action_plan: "Wait for spoken photo cue.",
                    }),
                  },
                },
              ],
              usage: { prompt_tokens: 1_200, completion_tokens: 20 },
            },
          };
        }
        return {
          body: {
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    task_completed: true,
                    should_continue: false,
                    next_action_plan: "",
                  }),
                },
              },
            ],
            usage: { prompt_tokens: 1_400, completion_tokens: 18 },
          },
        };
      }

      fastCalls += 1;
      if (fastCalls === 1) {
        return {
          body: {
            choices: [{ message: { content: "click 640 420" } }],
            usage: { prompt_tokens: 1_000, completion_tokens: 10 },
          },
        };
      }
      if (fastCalls === 2) {
        // Trigger Slow reflection so Round 1 ends with status === "paused".
        return {
          body: {
            choices: [{ message: { content: 'done "waiting for cue"' } }],
            usage: { prompt_tokens: 1_100, completion_tokens: 10 },
          },
        };
      }

      // Round 2 (after status === "paused"): verify Web Audio PCM SHA-256 cue + onset frame anchor arrived!
      const serialized = JSON.stringify(req.body.messages);
      expect(serialized).toContain("上一张，帮我留下来。");
      expect(serialized).toContain("voice_onset_frame=seq#");
      return {
        body: {
          choices: [
            {
              message: {
                content: 'click 420 360\ndone "Selected onset-anchored photo"',
              },
            },
          ],
          usage: { prompt_tokens: 1_300, completion_tokens: 16 },
        },
      };
    });

    try {
      const vlm = resolveVlmEndpointConfig({
        baseUrl: mockServer.baseUrl,
        model: "mock-vlm-b1-webaudio",
        coordinateSpace: "pixels",
      });

      // Synthesize a real 320ms 24kHz mono PCM16 voiced sine wave for acoustic-live VAD + STT!
      const pcmSamples = Math.floor(24_000 * 0.32);
      const pcmBytes = new Uint8Array(pcmSamples * 2);
      const pcmView = new DataView(pcmBytes.buffer);
      for (let i = 0; i < pcmSamples; i += 1) {
        const s16 = Math.round(
          12_000 * Math.sin((2 * Math.PI * 220 * i) / 24_000),
        );
        pcmView.setInt16(i * 2, s16, true);
      }
      const pcmB64 = Buffer.from(pcmBytes).toString("base64");
      let sttCalls = 0;
      let emittedClip = false;
      const sttAdapter = new FakeSttAdapter(() => {
        sttCalls += 1;
        return "上一张，帮我留下来。";
      });

      const browserFactory: LiveEvalBrowserFactory = {
        async createPage(): Promise<LiveEvalPage> {
          return {
            async goto(): Promise<void> {},
            async setViewportSize(): Promise<void> {},
            async enterTaskStageIfLobby(): Promise<void> {},
            async dismissAgentGuide(): Promise<string> {
              return "Count from voice onset and pick the referenced photo.";
            },
            async extractPageContext(): Promise<ArenaPageContext> {
              return {
                title: "B1 That Photo",
                promptText:
                  "Count from voice onset and pick the referenced photo.",
                visibleText: clickedStart ? "Slideshow" : "Start",
                hasAgentGuide: false,
              };
            },
            async inspectCompletion(): Promise<ArenaCompletionSignal> {
              if (clickedStart && selectedPhoto && slowCalls >= 2) {
                return {
                  finished: true,
                  passed: true,
                  statusText: "通过 820 / 1000",
                  score: 820,
                  pageTextExcerpt: "通过 820 / 1000",
                };
              }
              return {
                finished: false,
                passed: "unknown",
                statusText: "",
                score: null,
                pageTextExcerpt: clickedStart ? "Slideshow" : "Ready",
              };
            },
            async screenshotJpeg(): Promise<Uint8Array> {
              return new Uint8Array([
                0xff,
                0xd8,
                clickedStart ? 77 : 11,
                selectedPhoto ? 99 : 22,
                0xff,
                0xd9,
              ]);
            },
            async mouseClick(x, y): Promise<void> {
              if (y === 420) {
                clickedStart = true;
              } else if (x === 420 && y === 360) {
                selectedPhoto = true;
              }
            },
            async mouseDblClick(): Promise<void> {},
            async mouseMove(): Promise<void> {},
            async mouseDown(): Promise<void> {},
            async mouseUp(): Promise<void> {},
            async mouseDrag(): Promise<void> {},
            async mouseWheel(): Promise<void> {},
            async keyboardType(): Promise<void> {},
            async keyboardPress(): Promise<void> {},
            async drainSpokenCues(): Promise<readonly string[]> {
              if (
                clickedStart &&
                slowCalls >= 1 &&
                !selectedPhoto &&
                !emittedClip
              ) {
                emittedClip = true;
                // Push BOTH a manifest-oracle hash (MUST be ignored in default acoustic-live!)
                // AND a raw 24kHz PCM16 chunk (transcribed via real VoiceSessionController + sttAdapter!).
                queuedCues.push(`__pcm_sha256__:${fakeClipSha}@45ms`);
                queuedCues.push(`__pcm16_24k_b64__:${pcmB64}@45ms`);
              }
              return queuedCues.splice(0, queuedCues.length);
            },
            async waitForTimeout(): Promise<void> {},
            getExternalNetworkViolations(): readonly string[] {
              return [];
            },
            async close(): Promise<void> {},
          };
        },
      };

      const report = await runArenaLiveEval({
        arenaRoot: arenaDir,
        vlm,
        browserFactory,
        sttAdapter,
        taskCodes: ["B1"],
        maxSteps: 8,
        stepTimeoutMs: 5_000,
        taskTimeoutMs: 15_000,
      });

      const b1 = report.tasks[0]!;
      expect(b1.error).toBeNull();
      expect(b1.passed).toBe(true);
      expect(b1.score).toBe(820);
      expect(report.summary.avgScore).toBe(820);
      expect(report.summary.audioMode).toBe("acoustic-live");
      expect(sttCalls).toBe(1);
      expect(slowCalls).toBe(2);
      expect(fastCalls).toBe(3);
    } finally {
      await mockServer.close();
    }
  });

  it("does not leak byok.coordinate_space onto CLI-overridden model or baseUrl", () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), "arena-byok-coord-"));
    tempDirs.push(tmpDir);
    const byokPath = path.join(tmpDir, "byok.json");
    writeFileSync(
      byokPath,
      JSON.stringify({
        base_url: "https://opencode.ai",
        path: "/zen/v1",
        endpoint: "/chat/completions",
        model_id: "deepseek-v4.1-flash",
        coordinate_space: "norm1000",
      }),
      "utf8",
    );

    const inherited = resolveVlmEndpointConfig({ byokConfigPath: byokPath });
    expect(inherited.coordinateSpace).toBe("norm1000");

    const overriddenModel = resolveVlmEndpointConfig({
      byokConfigPath: byokPath,
      model: "openai/gpt-4.1",
    });
    expect(overriddenModel.coordinateSpace).toBeUndefined();

    const overriddenUrl = resolveVlmEndpointConfig({
      byokConfigPath: byokPath,
      baseUrl: "https://api.openai.com/v1",
    });
    expect(overriddenUrl.coordinateSpace).toBeUndefined();
  });
});
