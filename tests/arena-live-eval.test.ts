import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  LIVE_EVAL_VIEWPORT,
  PerceptualFrameDedup,
  buildChatCompletionsUrl,
  classifyCompletionFromSignals,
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
  readonly authorization: string | undefined;
  readonly body: {
    readonly model: string;
    readonly temperature: number;
    readonly max_tokens: number;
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
      const raw = Buffer.concat(chunks).toString("utf8");
      const parsed = JSON.parse(raw) as CapturedVlmRequest["body"];
      const captured: CapturedVlmRequest = {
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

  it("parses Reflex lines, strips think blocks, rescues fenced JSON and directional scroll", () => {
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
  });

  it("enforces strict loopback origin checks and static server path confinement", async () => {
    const allowed = "http://127.0.0.1:41234";
    expect(isAllowedLoopbackUrl("http://127.0.0.1:41234/index.html", allowed)).toBe(true);
    expect(isAllowedLoopbackUrl("http://localhost:41234/cups.html?lang=zh", allowed)).toBe(true);
    expect(isAllowedLoopbackUrl("data:image/png;base64,AA==", allowed)).toBe(true);
    expect(isAllowedLoopbackUrl("https://cdn.example.com/lib.js", allowed)).toBe(false);
    expect(isAllowedLoopbackUrl("http://127.0.0.1:9999/other", allowed)).toBe(false);
    expect(isAllowedLoopbackUrl("wss://socket.example.com", allowed)).toBe(false);

    const arenaDir = createTempDir("skydive-static-");
    writeFileSync(path.join(arenaDir, "index.html"), "<h1>Arena Home</h1>", "utf8");
    const server = await startArenaStaticServer(arenaDir);
    try {
      const okResp = await fetch(`${server.baseUrl}/index.html?lang=zh&seed=live-01`);
      expect(okResp.status).toBe(200);
      expect(await okResp.text()).toContain("Arena Home");

      const traversalResp = await fetch(`${server.baseUrl}/..%2F..%2Fetc%2Fpasswd`);
      expect(traversalResp.status).toBe(403);
    } finally {
      await server.close();
    }
  });

  it("scrubs explicit secrets, Bearer tokens, and sk- keys from strings and objects", () => {
    const secret = "my-ultra-secret-byok-token-xyz";
    expect(
      scrubSecrets(`Error with ${secret} and Bearer abcdefgh12345678 and sk-test123456`, [
        secret,
      ]),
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

describe("arena live-eval end-to-end integration with mock OpenAI server", () => {
  it("runs multimodal PrefixLedger + PerceptualFrameDedup loop, executes Reflex actions, scrubs API key, and produces JSON + Markdown reports", async () => {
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

    // Task 1 (A1 / cups):
    //   Step 1: fresh frame 1 -> model emits click + type + press
    //   Step 2: identical frame 1 (deduped!) -> model emits drag + scroll
    //   Step 3: changed frame 2 -> model emits done; page signals PASS (score=920)
    // Task 2 (A2 / penguin):
    //   Step 1: mock OpenAI returns HTTP 500 echoing secretKey -> error must be scrubbed!
    const mockServer = await startMockOpenAiServer((_req, callIndex) => {
      if (callIndex === 1) {
        return {
          body: {
            choices: [
              {
                message: {
                  content: 'click 500 250\ntype "cup-2"\npress enter',
                },
              },
            ],
            usage: {
              prompt_tokens: 420,
              completion_tokens: 18,
              prompt_tokens_details: { cached_tokens: 0 },
            },
          },
        };
      }
      if (callIndex === 2) {
        return {
          body: {
            choices: [
              {
                message: {
                  content:
                    "```text\ndrag 100 100 900 900\nscroll 500 500 0 240\n```",
                },
              },
            ],
            usage: {
              prompt_tokens: 480,
              completion_tokens: 22,
              prompt_tokens_details: { cached_tokens: 300 },
            },
          },
        };
      }
      if (callIndex === 3) {
        return {
          body: {
            choices: [
              {
                message: {
                  content: '{"action":"done","summary":"Clicked winning cup"}',
                },
              },
            ],
            usage: {
              prompt_tokens: 510,
              completion_tokens: 14,
              prompt_tokens_details: { cached_tokens: 400 },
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
        }),
        "utf8",
      );

      const vlm = resolveVlmEndpointConfig({ byokConfigPath: byokPath });
      const recordedActions: RecordedPageAction[] = [];
      const visitedUrls: string[] = [];

      const frameStep1 = new Uint8Array([
        0xff, 0xd8, 12, 34, 56, 78, 90, 11, 22, 33, 0xff, 0xd9,
      ]);
      const frameStep3 = new Uint8Array([
        0xff, 0xd8, 250, 240, 230, 220, 210, 200, 190, 180, 170, 160, 0xff,
        0xd9,
      ]);

      let pageCounter = 0;
      const browserFactory: LiveEvalBrowserFactory = {
        async createPage(allowedOrigin: string): Promise<LiveEvalPage> {
          pageCounter += 1;
          const isFirstTask = pageCounter === 1;
          let screenshotCalls = 0;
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
              if (isFirstTask && didDrag && didScroll && screenshotCalls >= 3) {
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
              screenshotCalls += 1;
              if (screenshotCalls <= 2) {
                return new Uint8Array(frameStep1);
              }
              return new Uint8Array(frameStep3);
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
        maxSteps: 5,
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

      // 2. Verify multimodal OpenAI chat payloads + PrefixLedger + PerceptualFrameDedup.
      expect(mockServer.requests).toHaveLength(4);
      const req1 = mockServer.requests[0]!;
      expect(req1.authorization).toBe(`Bearer ${secretKey}`);
      expect(req1.body.model).toBe("mock-vlm-vision-35b");
      expect(req1.body.temperature).toBe(0.1);
      expect(req1.body.max_tokens).toBe(512);
      expect(req1.body.messages[0]?.role).toBe("system");
      const req1UserContent = req1.body.messages[1]?.content;
      expect(Array.isArray(req1UserContent)).toBe(true);
      const req1Parts = req1UserContent as { type: string; image_url?: { url: string } }[];
      expect(req1Parts.some((p) => p.type === "text")).toBe(true);
      expect(
        req1Parts.some(
          (p) =>
            p.type === "image_url" &&
            p.image_url?.url.startsWith("data:image/jpeg;base64,"),
        ),
      ).toBe(true);

      // Step 2 had an identical screenshot -> deduped! Latest user turn should be text-only.
      const req2 = mockServer.requests[1]!;
      const req2LatestUser = req2.body.messages[req2.body.messages.length - 1]!;
      expect(req2LatestUser.role).toBe("user");
      expect(typeof req2LatestUser.content).toBe("string");
      expect(String(req2LatestUser.content)).toContain("perceptual frame dedup");

      // Step 3 had a changed screenshot -> includes new image_url attachment in PrefixLedger.
      const req3 = mockServer.requests[2]!;
      const req3LatestUser = req3.body.messages[req3.body.messages.length - 1]!;
      expect(Array.isArray(req3LatestUser.content)).toBe(true);

      // 3. Verify parsed Reflex actions were mapped to 1280x800 pixels and executed.
      expect(recordedActions).toEqual([
        { kind: "click", args: [640, 200, "left"] },
        { kind: "type", args: ["cup-2"] },
        { kind: "press", args: ["Enter"] },
        { kind: "drag", args: [128, 80, 1152, 720] },
        { kind: "scroll", args: [640, 400, 0, 240] },
      ]);

      // 4. Verify per-task metrics and dimension/overall aggregation.
      expect(report.tasks).toHaveLength(2);
      const a1 = report.tasks[0]!;
      expect(a1.taskId).toBe("A1");
      expect(a1.dimension).toBe("A");
      expect(a1.title).toBe("A1 Cups Tracking");
      expect(a1.passed).toBe(true);
      expect(a1.score).toBe(920);
      expect(a1.stepsTaken).toBe(3);
      expect(a1.actionsExecuted).toBe(5);
      expect(a1.dedupedFrames).toBe(1);
      expect(a1.parseErrors).toBe(0);
      expect(a1.promptTokens).toBe(1410);
      expect(a1.completionTokens).toBe(54);
      expect(a1.firstActionMs).not.toBeNull();
      expect(a1.error).toBeNull();

      const a2 = report.tasks[1]!;
      expect(a2.taskId).toBe("A2");
      expect(a2.passed).toBe("unknown");
      expect(a2.error).toContain("VLM HTTP 500");
      expect(a2.error).toContain("[REDACTED]");

      expect(report.summary.totalTasks).toBe(2);
      expect(report.summary.passedTasks).toBe(1);
      expect(report.summary.passRate).toBe(0.5);
      expect(report.summary.totalTokens).toBe(1464);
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
      expect(report.markdown).toContain("# Skydive-Arena Live VLM Evaluation Report");
      expect(report.markdown).toContain("A1 (`cups`)");
      expect(report.markdown).toContain("PASS");
    } finally {
      await mockServer.close();
    }
  });

  it("exposes --mode live-eval and BYOK flags via cli.mjs --help", () => {
    const cliPath = path.resolve(
      import.meta.dirname,
      "../benchmarks/arena-harness/src/cli.mjs",
    );
    const out = execFileSync(process.execPath, [cliPath, "--help"], {
      encoding: "utf8",
    });
    expect(out).toContain("--mode <verify|run|live-eval>");
    expect(out).toContain("--byok-config");
    expect(out).toContain("--base-url");
    expect(out).toContain("--api-key");
    expect(out).toContain("--max-steps");
    expect(out).toContain("--step-timeout-ms");
    expect(out).toContain("--task-timeout-ms");
    expect(out).toContain("--out-json");
    expect(out).toContain("--out-md");
  });
});
