import { createRequire } from "node:module";
import { describe, expect, it } from "vitest";
import {
  PlaywrightBackgroundWorkerPool,
  createPtcBackgroundWorkerExecutor,
  validateBackgroundBrowserUrl,
  type PlaywrightBrowserContextLike,
  type PlaywrightBrowserLike,
  type PlaywrightModuleLike,
  type PlaywrightPageLike,
  type PlaywrightRouteLike,
} from "../packages/core/src/live/background-workers.js";
import { DualTrackScheduler } from "../packages/core/src/live/dual-track-scheduler.js";
import { computeFrameLumaDiffRatio } from "../packages/core/src/live/frames.js";
import { LiveLoop } from "../packages/core/src/live/loop.js";
import { LiveModelClient } from "../packages/core/src/live/model-client.js";
import type {
  ChatMessage,
  LiveCommand,
  LiveFrame,
  LiveFrameSource,
} from "../packages/core/src/live/types.js";

const requireFromCore = createRequire(
  new URL("../packages/core/package.json", import.meta.url),
);
const jpegJs = requireFromCore("jpeg-js") as {
  encode: (
    img: { width: number; height: number; data: Uint8Array },
    quality: number,
  ) => { data: Uint8Array };
};

function encodeSolidJpeg(
  width: number,
  height: number,
  rgb: readonly [number, number, number],
  box?: {
    readonly x: number;
    readonly y: number;
    readonly w: number;
    readonly h: number;
    readonly rgb: readonly [number, number, number];
  },
): Uint8Array {
  const data = Buffer.alloc(width * height * 4);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const i = (y * width + x) * 4;
      const inBox =
        box !== undefined &&
        x >= box.x &&
        x < box.x + box.w &&
        y >= box.y &&
        y < box.y + box.h;
      const c = inBox ? box.rgb : rgb;
      data[i] = c[0];
      data[i + 1] = c[1];
      data[i + 2] = c[2];
      data[i + 3] = 255;
    }
  }
  return new Uint8Array(jpegJs.encode({ data, width, height }, 85).data);
}

function createSseResponse(
  text: string,
  usage = {
    prompt_tokens: 60,
    completion_tokens: 10,
    prompt_tokens_details: { cached_tokens: 40 },
  },
): Response {
  const payload =
    `data: {"choices":[{"delta":{"content":${JSON.stringify(text)}},"finish_reason":"stop"}],"usage":${JSON.stringify(usage)}}\n\n` +
    "data: [DONE]\n\n";
  return new Response(payload, {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  });
}

function createMockPlaywright(options?: {
  readonly redirectMap?: Readonly<Record<string, string>>;
}): {
  readonly pw: PlaywrightModuleLike;
  readonly events: string[];
  readonly getOpenContexts: () => number;
  readonly getMaxOpenContexts: () => number;
  readonly getLaunchCount: () => number;
  readonly disconnectBrowser: () => void;
  readonly getRouteHandler: () =>
    | ((route: PlaywrightRouteLike) => Promise<void> | void)
    | undefined;
} {
  const events: string[] = [];
  let openContexts = 0;
  let maxOpenContexts = 0;
  let launchCount = 0;
  let browserAlive = true;
  let ctxId = 0;
  let lastRouteHandler:
    | ((route: PlaywrightRouteLike) => Promise<void> | void)
    | undefined;
  const jpegA = encodeSolidJpeg(160, 90, [24, 32, 48]);
  const jpegB = encodeSolidJpeg(160, 90, [18, 60, 42]);

  const pw: PlaywrightModuleLike = {
    chromium: {
      launch: () => {
        launchCount += 1;
        browserAlive = true;
        const browser: PlaywrightBrowserLike = {
          isConnected: () => browserAlive,
          close: () => {
            browserAlive = false;
            events.push("browser.close");
            return Promise.resolve();
          },
          newContext: () => {
            const id = ++ctxId;
            const idStr = String(id);
            const jpeg = id % 2 === 1 ? jpegA : jpegB;
            openContexts += 1;
            maxOpenContexts = Math.max(maxOpenContexts, openContexts);
            events.push(`ctx${idStr}.open`);
            let currentUrl = "about:blank";
            let currentTitle = "Mock Page";
            const page: PlaywrightPageLike = {
              url: () => currentUrl,
              goto: (url) => {
                const redirected = options?.redirectMap?.[url];
                currentUrl = redirected ?? url;
                events.push(`ctx${idStr}.goto:${url}`);
                return Promise.resolve();
              },
              setContent: (html) => {
                const m = /<title>(.*?)<\/title>/i.exec(html);
                currentTitle = m?.[1] ?? "HTML";
                events.push(`ctx${idStr}.setContent`);
                return Promise.resolve();
              },
              screenshot: () => Promise.resolve(jpeg),
              evaluate: () =>
                Promise.resolve({
                  title: currentTitle,
                  textPreview: `mock body ${currentUrl}`,
                }) as never,
              waitForTimeout: (ms) => {
                events.push(`ctx${idStr}.wait:${String(ms)}`);
                return Promise.resolve();
              },
              close: () => {
                events.push(`ctx${idStr}.closePage`);
                return Promise.resolve();
              },
              mouse: {
                move: (x, y) => {
                  events.push(`ctx${idStr}.move:${String(x)},${String(y)}`);
                  return Promise.resolve();
                },
                click: (x, y, opts) => {
                  events.push(
                    `ctx${idStr}.click:${String(x)},${String(y)},${opts?.button ?? "left"}`,
                  );
                  return Promise.resolve();
                },
                dblclick: (x, y) => {
                  events.push(`ctx${idStr}.dblclick:${String(x)},${String(y)}`);
                  return Promise.resolve();
                },
                down: (opts) => {
                  events.push(`ctx${idStr}.down:${opts?.button ?? "left"}`);
                  return Promise.resolve();
                },
                up: (opts) => {
                  events.push(`ctx${idStr}.up:${opts?.button ?? "left"}`);
                  return Promise.resolve();
                },
                wheel: (dx, dy) => {
                  events.push(`ctx${idStr}.wheel:${String(dx)},${String(dy)}`);
                  return Promise.resolve();
                },
              },
              keyboard: {
                type: (t) => {
                  events.push(`ctx${idStr}.type:${t}`);
                  return Promise.resolve();
                },
                press: (k) => {
                  events.push(`ctx${idStr}.press:${k}`);
                  return Promise.resolve();
                },
                down: (k) => {
                  events.push(`ctx${idStr}.kdown:${k}`);
                  return Promise.resolve();
                },
                up: (k) => {
                  events.push(`ctx${idStr}.kup:${k}`);
                  return Promise.resolve();
                },
              },
            };
            const ctx: PlaywrightBrowserContextLike = {
              newPage: () => Promise.resolve(page),
              route: (_pattern, handler) => {
                lastRouteHandler = handler;
                return Promise.resolve();
              },
              close: () => {
                openContexts -= 1;
                events.push(`ctx${idStr}.close`);
                return Promise.resolve();
              },
            };
            return Promise.resolve(ctx);
          },
        };
        return Promise.resolve(browser);
      },
    },
  };
  return {
    pw,
    events,
    getOpenContexts: () => openContexts,
    getMaxOpenContexts: () => maxOpenContexts,
    getLaunchCount: () => launchCount,
    disconnectBrowser: () => {
      browserAlive = false;
    },
    getRouteHandler: () => lastRouteHandler,
  };
}

describe("Round 9: Production Playwright Background Worker Pool, PTC Worker & No-Effect Drag Recovery", () => {
  it("validates background Playwright URLs, blocks dangerous schemes & private SSRF hosts by default, and enforces allowlists", () => {
    expect(validateBackgroundBrowserUrl("https://example.com/app")).toEqual({
      ok: true,
      url: "https://example.com/app",
    });
    expect(
      validateBackgroundBrowserUrl("http://127.0.0.1:4321/index.html", {
        allowedOrigins: ["http://127.0.0.1:4321"],
      }).ok,
    ).toBe(true);
    expect(
      validateBackgroundBrowserUrl("http://evil.example/steal", {
        allowedOrigins: ["http://127.0.0.1:4321"],
      }),
    ).toMatchObject({
      ok: false,
      error: "disallowed_origin:http://evil.example",
    });
    for (const bad of [
      "file:///etc/passwd",
      "javascript:alert(1)",
      "chrome://settings",
      "data:text/html,<h1>x</h1>",
      "http://127.0.0.1:9222/json",
      "http://localhost:8080/",
      "http://169.254.169.254/latest/meta-data/",
      "http://10.0.0.1/admin",
      "http://192.168.1.1/",
      "http://[::1]:8080/",
      "http://[::ffff:127.0.0.1]:9222/json",
      "http://[::ffff:169.254.169.254]/latest/meta-data/",
      "http://localhost.:8080/v1/status",
      "http://api.localhost.:8080/",
      "http://[::127.0.0.1]:8080/",
      "http://[::7f00:1]:8080/",
      "http://[::10]:8080/",
      "http://[64:ff9b::127.0.0.1]:8080/",
      "http://[64:ff9b:1::1]:8080/",
      "http://[2002:7f00:1::]:8080/",
      "http://[febf::1]:8080/",
      "http://[fc00::1]:8080/",
      "http://[fd12:3456::1]:8080/",
      "http://198.18.0.1/",
      "http://224.0.0.1/",
    ]) {
      expect(validateBackgroundBrowserUrl(bad).ok).toBe(false);
    }
    // Public domains starting with fc/fd must NOT be falsely blocked as IPv6 ULA.
    expect(validateBackgroundBrowserUrl("https://fdic.gov/resources").ok).toBe(
      true,
    );
    expect(
      validateBackgroundBrowserUrl("data:text/html,<h1>ok</h1>", {
        allowDataUrls: true,
      }).ok,
    ).toBe(true);
  });

  it("blocks DNS rebinding and wildcard loopback domains in default private-network mode", async () => {
    const mock = createMockPlaywright();
    const pool = new PlaywrightBackgroundWorkerPool({
      playwright: mock.pw,
      maxContexts: 1,
      dnsLookup: (host) => {
        if (host === "127.0.0.1.nip.io") {
          return Promise.resolve([{ address: "127.0.0.1" }]);
        }
        if (host === "dual.rebind.example") {
          return Promise.resolve([
            { address: "93.184.216.34" },
            { address: "::ffff:169.254.169.254" },
          ]);
        }
        if (host === "v6full.rebind.example") {
          return Promise.resolve([{ address: "0:0:0:0:0:0:0:1" }]);
        }
        if (host === "v6zone.rebind.example") {
          return Promise.resolve([{ address: "fe80::1%en0" }]);
        }
        if (host === "missing.invalid") {
          return Promise.reject(new Error("ENOTFOUND"));
        }
        return Promise.resolve([{ address: "93.184.216.34" }]);
      },
    });
    await expect(
      pool.acquireWorker({ initialUrl: "http://127.0.0.1.nip.io:8080/" }),
    ).rejects.toThrow(/blocked_resolved_private_host/);
    await expect(
      pool.acquireWorker({ initialUrl: "http://dual.rebind.example/" }),
    ).rejects.toThrow(/blocked_resolved_private_host/);
    await expect(
      pool.acquireWorker({ initialUrl: "http://v6full.rebind.example/" }),
    ).rejects.toThrow(/blocked_resolved_private_host/);
    await expect(
      pool.acquireWorker({ initialUrl: "http://v6zone.rebind.example/" }),
    ).rejects.toThrow(/blocked_resolved_private_host/);
    await expect(
      pool.acquireWorker({ initialUrl: "http://missing.invalid/" }),
    ).rejects.toThrow(/unresolvable_host/);

    const w = await pool.acquireWorker({
      initialUrl: "https://public.example/",
    });
    const handler = mock.getRouteHandler();
    let aborted = false;
    await handler!({
      request: () => ({ url: () => "http://127.0.0.1.nip.io:9222/json" }),
      abort: () => {
        aborted = true;
        return Promise.resolve();
      },
      continue: () => Promise.resolve(),
    });
    expect(aborted).toBe(true);
    await w.close();
    await pool.close();
  });

  it("enforces route interception, post-goto redirect blocking, non-left mouse release, scroll norm1000 center, and dead-browser relaunch", async () => {
    const mock = createMockPlaywright({
      redirectMap: {
        "http://127.0.0.1:9999/redir":
          "http://169.254.169.254/latest/meta-data/",
      },
    });
    const pool = new PlaywrightBackgroundWorkerPool({
      playwright: mock.pw,
      maxContexts: 2,
      allowedOrigins: ["http://127.0.0.1:9999"],
      coordinateSpace: "norm1000",
    });

    // 1. Redirect to disallowed origin fails closed on initialUrl.
    await expect(
      pool.acquireWorker({ initialUrl: "http://127.0.0.1:9999/redir" }),
    ).rejects.toThrow(/PLAYWRIGHT_URL_BLOCKED/);

    // 2. Context route handler aborts disallowed origins.
    const w1 = await pool.acquireWorker({
      initialUrl: "http://127.0.0.1:9999/ok",
    });
    const handler = mock.getRouteHandler();
    expect(handler).toBeDefined();
    let aborted = false;
    let continued = false;
    await handler!({
      request: () => ({ url: () => "http://evil.example/payload" }),
      abort: () => {
        aborted = true;
        return Promise.resolve();
      },
      continue: () => {
        continued = true;
        return Promise.resolve();
      },
    });
    expect(aborted).toBe(true);
    expect(continued).toBe(false);

    // 3. Default scroll center in norm1000 maps to (640, 360), not (819, 259).
    await w1.executor.execute(
      { verb: "scroll", kind: "gui", args: { dy: 240 }, raw: "scroll" },
      w1.frames.latest(),
      new AbortController().signal,
    );
    expect(mock.events).toContain("ctx2.move:640,360");

    // 4. Non-left held mouse button ("right") + key are released cleanly on close().
    await w1.executor.execute(
      {
        verb: "mouse_down",
        kind: "gui",
        args: { x: 500, y: 500, button: "right" },
        raw: "mouse_down 500 500 right",
      },
      w1.frames.latest(),
      new AbortController().signal,
    );
    await w1.executor.execute(
      {
        verb: "key_down",
        kind: "gui",
        args: { key: "shift" },
        raw: "key_down shift",
      },
      w1.frames.latest(),
      new AbortController().signal,
    );
    expect(w1.executor.hasActiveHeldInput).toBe(true);
    expect(w1.executor.isMouseHeld).toBe(true);
    await w1.close();
    expect(mock.events).toContain("ctx2.up:right");
    expect(mock.events).toContain("ctx2.kup:Shift");

    // 5. Dead browser is relaunched cleanly on next acquireWorker().
    expect(mock.getLaunchCount()).toBe(1);
    mock.disconnectBrowser();
    const w2 = await pool.acquireWorker({
      initialUrl: "http://127.0.0.1:9999/relaunch",
    });
    expect(mock.getLaunchCount()).toBe(2);
    // setContent works even when acquireWorker originally used initialUrl.
    await w2.setContent("<title>Offline Doc</title>");
    await w2.close();

    // 6. acquireWorker() with no initialUrl/initialHtml starts cleanly on about:blank.
    const wBlank = await pool.acquireWorker();
    await wBlank.setContent("<title>Blank OK</title>");
    await wBlank.close();
    await pool.close();
  });

  it("bounds contexts, executes Playwright+PTC via DualTrackScheduler with pipelined session reuse, and keeps X-Skydive-Priority isolated", async () => {
    const mock = createMockPlaywright();
    const pool = new PlaywrightBackgroundWorkerPool({
      playwright: mock.pw,
      maxContexts: 2,
      allowedOrigins: ["http://127.0.0.1:9999"],
    });

    const headersSeen: Array<{
      readonly url: string;
      readonly sessionId: string | null;
      readonly priority: string | null;
      readonly body: string;
    }> = [];
    const model = new LiveModelClient({
      baseUrl: "http://127.0.0.1:19999/v1",
      model: "qwen4-test",
      fetchFn: (url, init) => {
        const headers = new Headers(init?.headers);
        const body = typeof init?.body === "string" ? init.body : "";
        const urlStr =
          typeof url === "string"
            ? url
            : url instanceof URL
              ? url.toString()
              : url.url;
        headersSeen.push({
          url: urlStr,
          sessionId: headers.get("x-linger-skydive-session-id"),
          priority: headers.get("x-skydive-priority"),
          body,
        });
        const parsed = body.includes('"messages"')
          ? (JSON.parse(body) as {
              readonly response_format?: { readonly type?: string };
              readonly chat_template_kwargs?: {
                readonly enable_thinking?: boolean;
              };
            })
          : {};
        const isSlow =
          parsed.response_format?.type === "json_object" ||
          parsed.chat_template_kwargs?.enable_thinking === true;
        if (isSlow) {
          return Promise.resolve(
            createSseResponse(
              '{"goal_met":true,"keep_running":false,"next_plan":"","user_reply":"ok"}',
            ),
          );
        }
        if (headers.get("x-linger-skydive-session-id")?.startsWith("bg_pw_")) {
          return Promise.resolve(
            createSseResponse('click 500 500\ndone "clicked"\n'),
          );
        }
        return Promise.resolve(
          createSseResponse('say "ptc-done"\ndone "computed"\n'),
        );
      },
    });
    const scheduler = new DualTrackScheduler({
      model,
      playwrightPool: pool,
      maxBackgroundWorkers: 2,
    });
    try {
      // Pipelined same-sessionId Playwright tasks must delegate frames to each active worker
      // without reusing closed workerA.frames, alongside a PTC task.
      const [pw1, pw2, ptcRes] = await Promise.all([
        scheduler.submitPlaywrightBackgroundTask({
          sessionId: "bg_pw_pipe",
          initialUrl: "http://127.0.0.1:9999/step1",
          prompt: "Click step 1 button",
          loopOptions: { params: { reflectMode: "smart" } },
        }),
        scheduler.submitPlaywrightBackgroundTask({
          sessionId: "bg_pw_pipe",
          initialUrl: "http://127.0.0.1:9999/step2",
          prompt: "Click step 2 button",
          loopOptions: { params: { reflectMode: "smart" } },
        }),
        scheduler.submitPtcBackgroundTask({
          sessionId: "bg_ptc_e2e",
          prompt: "Summarize metrics",
          initialCode: "return math.sum([10, 20, 30]) + 12;",
          loopOptions: { params: { reflectMode: "smart" } },
        }),
      ]);

      expect(pw1.event.status).toBe("completed");
      expect(pw2.event.status).toBe("completed");
      expect(pw1.priority).toBe("background");
      expect(pw2.priority).toBe("background");
      expect(pw1.pageSummary?.url).toBe("http://127.0.0.1:9999/step1");
      expect(pw2.pageSummary?.url).toBe("http://127.0.0.1:9999/step2");
      expect(pw1.actionLog).toContain("click(640,360,left)");
      expect(pw2.actionLog).toContain("click(640,360,left)");
      expect(mock.getMaxOpenContexts()).toBeLessThanOrEqual(2);
      expect(mock.getOpenContexts()).toBe(0);

      expect(ptcRes.event.status).toBe("completed");
      expect(ptcRes.priority).toBe("background");
      expect(ptcRes.ptcResults).toHaveLength(1);
      expect(ptcRes.ptcResults?.[0]).toMatchObject({ ok: true, data: 72 });
      expect(
        headersSeen.find((h) => h.sessionId === "bg_ptc_e2e")?.body,
      ).toContain("72");

      const chatHeaders = headersSeen.filter((h) =>
        h.url.endsWith("/chat/completions"),
      );
      expect(chatHeaders.length).toBeGreaterThanOrEqual(3);
      expect(chatHeaders.every((h) => h.priority === "background")).toBe(true);

      // PTC executor directly forbids physical GUI verbs.
      const ptcExec = createPtcBackgroundWorkerExecutor();
      const guiRes = await ptcExec.execute(
        {
          verb: "click",
          kind: "gui",
          args: { x: 10, y: 10 },
          raw: "click 10 10",
        },
        undefined,
        new AbortController().signal,
      );
      expect(guiRes.ok).toBe(false);
      expect(guiRes.error).toContain("BACKGROUND_PHYSICAL_LOCK_FORBIDDEN");
    } finally {
      await scheduler.close();
      await pool.close();
    }
  });

  it("masks BOTH executionFrame and postFrame crosshairs in computeFrameLumaDiffRatio and escalates repeated no-effect drags", async () => {
    const baseJpeg = encodeSolidJpeg(320, 180, [20, 30, 50]);
    const cross1Jpeg = encodeSolidJpeg(320, 180, [20, 30, 50], {
      x: 224,
      y: 62,
      w: 14,
      h: 14,
      rgb: [255, 0, 0],
    });
    const cross2Jpeg = encodeSolidJpeg(320, 180, [20, 30, 50], {
      x: 224,
      y: 98,
      w: 14,
      h: 14,
      rgb: [255, 0, 0],
    });
    const cardMovedJpeg = encodeSolidJpeg(320, 180, [20, 30, 50], {
      x: 180,
      y: 60,
      w: 80,
      h: 40,
      rgb: [34, 197, 94],
    });

    const fBase: LiveFrame = {
      seq: 1,
      ts: 1000,
      jpeg: baseJpeg,
      width: 320,
      height: 180,
      companionSeq: 1,
      frameGen: 1,
    };
    const fCross1: LiveFrame = {
      ...fBase,
      seq: 2,
      ts: 1100,
      jpeg: cross1Jpeg,
      pointerMarker: [231, 69],
    };
    const fCross2: LiveFrame = {
      ...fBase,
      seq: 3,
      ts: 1200,
      jpeg: cross2Jpeg,
      pointerMarker: [231, 105],
    };
    const fMoved: LiveFrame = {
      ...fBase,
      seq: 4,
      ts: 1300,
      jpeg: cardMovedJpeg,
    };

    expect(
      computeFrameLumaDiffRatio(fCross1, fCross2, {
        excludePoints: [fCross1.pointerMarker, fCross2.pointerMarker],
        excludeRadiusCells: 2,
      }),
    ).toBe(0);
    expect(computeFrameLumaDiffRatio(fBase, fMoved)).toBeGreaterThan(0.05);

    // Run LiveLoop with two consecutive no-effect drags where Step 1 stamps a crosshair
    // at (720, 270) and Step 2 stamps at (720, 420) — must still escalate to Slow gear!
    let seq = 1;
    const makeFrame = (
      jpeg: Uint8Array,
      pointerMarker?: readonly [number, number],
    ): LiveFrame => ({
      seq,
      ts: Date.now() + seq * 10,
      jpeg,
      width: 1280,
      height: 720,
      companionSeq: seq,
      frameGen: 1,
      ...(pointerMarker ? { pointerMarker } : {}),
    });
    let latestFrame: LiveFrame = makeFrame(baseJpeg);
    const frames: LiveFrameSource = {
      latest: () => latestFrame,
      waitFresh: () => {
        seq += 1;
        latestFrame =
          seq === 2
            ? makeFrame(cross1Jpeg, [922, 276])
            : makeFrame(cross2Jpeg, [922, 420]);
        return Promise.resolve({ frame: latestFrame, fresh: true });
      },
      capture: () => Promise.resolve(latestFrame),
    };

    let fastStep = 0;
    let slowCalled = false;
    const fastPrompts: string[] = [];
    const slowPrompts: string[] = [];

    const model = new LiveModelClient({
      baseUrl: "http://127.0.0.1:19998/v1",
      model: "qwen4-test",
      fetchFn: (_url, init) => {
        const rawBody = typeof init?.body === "string" ? init.body : "{}";
        const body = JSON.parse(rawBody) as {
          readonly messages: ChatMessage[];
          readonly response_format?: { readonly type?: string };
          readonly chat_template_kwargs?: {
            readonly enable_thinking?: boolean;
          };
        };
        const isSlow =
          body.response_format?.type === "json_object" ||
          body.chat_template_kwargs?.enable_thinking === true;
        const last = body.messages[body.messages.length - 1];
        const txt =
          typeof last?.content === "string"
            ? last.content
            : (last?.content
                .filter(
                  (p): p is { type: "text"; text: string } => p.type === "text",
                )
                .map((p) => p.text)
                .join("\n") ?? "");
        if (isSlow) {
          slowCalled = true;
          slowPrompts.push(txt);
          return Promise.resolve(
            createSseResponse(
              '{"goal_met":true,"keep_running":false,"next_plan":"","user_reply":"re-located"}',
            ),
          );
        }
        fastPrompts.push(txt);
        fastStep += 1;
        if (fastStep === 1) {
          return Promise.resolve(createSseResponse("drag 200 226 720 383\n"));
        }
        if (fastStep === 2) {
          return Promise.resolve(createSseResponse("drag 202 226 720 583\n"));
        }
        return Promise.resolve(createSseResponse('done "fixed"\n'));
      },
    });

    const loop = new LiveLoop({
      model,
      frames,
      executor: {
        beginTask() {},
        endTask: () => Promise.resolve(),
        releaseAll: () => Promise.resolve(),
        execute: (cmd: LiveCommand) =>
          Promise.resolve({
            command: cmd,
            ok: true,
            startedAt: Date.now(),
            finishedAt: Date.now(),
          }),
      },
      getCoordinateSpace: () => "norm1000",
      params: {
        reflectMode: "smart",
        postActionSettleMs: 0,
        postActionFreshTimeoutMs: 50,
        fastBurstMaxSteps: 6,
      },
    });
    try {
      const event = await loop.submitTask("Drag card to Done", "text");
      expect(event.status).toBe("completed");
      expect(fastPrompts[1]).toContain("No-effect drag detected");
      expect(slowCalled).toBe(true);
      expect(slowPrompts[0]).toContain("No-effect drag detected");
    } finally {
      await loop.close();
    }
  });
});
