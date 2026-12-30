import { describe, expect, it, onTestFinished, vi } from "vitest";
import {
  PlaywrightBackgroundWorkerPool,
  type PlaywrightBrowserContextLike,
  type PlaywrightPageLike,
} from "./background-workers.js";
import { DualTrackScheduler } from "./dual-track-scheduler.js";
import type { ExecutionGate } from "./types.js";

function pause() {
  let resume!: () => void;
  const done = new Promise<void>((resolve) => {
    resume = resolve;
  });
  return { done, resume };
}

function browserFixture(executionGate?: ExecutionGate) {
  const noop = () => Promise.resolve();
  const page = {
    url: vi.fn(() => "about:blank"),
    goto: vi.fn(noop),
    setContent: vi.fn(noop),
    screenshot: vi.fn(async () => new Uint8Array([1])),
    evaluate: vi.fn(),
    close: vi.fn(noop),
    waitForTimeout: vi.fn(noop),
    mouse: {
      move: vi.fn(noop),
      click: vi.fn(noop),
      dblclick: vi.fn(noop),
      down: vi.fn(noop),
      up: vi.fn(noop),
      wheel: vi.fn(noop),
    },
    keyboard: { down: noop, up: noop, press: noop, type: noop },
  } satisfies PlaywrightPageLike;
  const context = {
    newPage: vi.fn(async () => page),
    route: vi.fn<NonNullable<PlaywrightBrowserContextLike["route"]>>(noop),
    close: vi.fn(noop),
  };
  const browser = { newContext: vi.fn(async () => context), close: noop };
  const dnsLookup = vi.fn(async () => [{ address: "93.184.216.34" }]);
  const pool = new PlaywrightBackgroundWorkerPool({
    playwright: { chromium: { launch: async () => browser } },
    dnsLookup,
    maxContexts: 1,
  });
  onTestFinished(() => pool.close());
  const scheduler = new DualTrackScheduler({
    executionGate,
    model: {
      async *streamFast() {
        yield 'done "ok"\n';
      },
      async completeSlow() {
        return {
          content:
            '{"goal_met":true,"keep_running":false,"next_plan":"","user_reply":"ok"}',
          elapsedMs: 1,
        };
      },
      async prefill() {},
      async detectMaxModelLen() {
        return undefined;
      },
    },
    playwrightPool: pool,
  });
  onTestFinished(() => scheduler.close());
  return { browser, pool, context, page, dnsLookup, scheduler };
}

describe("background browser cancellation", () => {
  it("keeps an independent browser task running during a foreground-only Escape", async () => {
    const foreground = new AbortController();
    const gate = {
      executionSignal: foreground.signal,
      executionBlockedReason: undefined as string | undefined,
    };
    const { page, scheduler } = browserFixture(gate);
    const reading = pause();
    page.evaluate.mockReturnValueOnce(
      reading.done.then(() => ({ title: "active", textPreview: "content" })),
    );
    const task = scheduler.submitPlaywrightBackgroundTask({
      prompt: "read the page",
    });
    await vi.waitFor(() => expect(page.evaluate).toHaveBeenCalledOnce());
    gate.executionBlockedReason = "input_cleanup_pending";
    foreground.abort("user_esc");
    await scheduler.stopForeground("user_esc");
    reading.resume();
    await expect(task).resolves.toMatchObject({
      event: { status: "completed" },
      pageSummary: { title: "active" },
    });
  });

  it("closes a late context without creating a page and restores pool capacity", async () => {
    const { browser, pool, context } = browserFixture();
    const creating = pause();
    browser.newContext.mockReturnValueOnce(creating.done.then(() => context));
    const owner = new AbortController();
    const old = pool.acquireWorker({ signal: owner.signal });
    await vi.waitFor(() => expect(browser.newContext).toHaveBeenCalledOnce());
    const fresh = pool.acquireWorker();
    expect(pool.waitingCount).toBe(1);
    owner.abort();
    creating.resume();
    await expect(old).rejects.toThrow(/aborted/);
    const next = await fresh;
    expect(context.close).toHaveBeenCalledOnce();
    expect(context.newPage).toHaveBeenCalledOnce();
    expect(pool.activeContextCount).toBe(1);
    await next.close();
    expect(pool.activeContextCount).toBe(0);
  });

  it("closes the context on abort even while normal input release is blocked", async () => {
    const { page, context, pool } = browserFixture();
    const owner = new AbortController();
    const worker = await pool.acquireWorker({ signal: owner.signal });
    const releasing = pause();
    await worker.executor.execute(
      {
        verb: "mouse_down",
        kind: "gui",
        args: { x: 10, y: 20 },
        raw: "mouse_down 10 20",
      },
      worker.frames.latest(),
      new AbortController().signal,
    );
    page.mouse.up.mockReturnValueOnce(releasing.done);
    const closing = worker.close();
    expect(page.mouse.up).toHaveBeenCalledOnce();
    owner.abort();
    expect.soft(context.close).toHaveBeenCalledOnce();
    releasing.resume();
    await closing;
    expect(context.close).toHaveBeenCalledOnce();
    expect(pool.activeContextCount).toBe(0);
  });

  it("does not report success for an old task stopped while reading the final page summary", async () => {
    const { page, scheduler } = browserFixture();
    const reading = pause();
    page.evaluate.mockReturnValueOnce(
      reading.done.then(() => ({ title: "old", textPreview: "old" })),
    );
    const task = scheduler
      .submitPlaywrightBackgroundTask({ prompt: "read the page" })
      .then((result) => result.event.status);
    await vi.waitFor(() => expect(page.evaluate).toHaveBeenCalledOnce());
    await scheduler.stopAll("disabled");
    reading.resume();
    await expect(task).rejects.toThrow(/cancelled/);
    expect(scheduler.activeBackgroundCount).toBe(0);
  });

  it("discards the old page and in-flight reads when the worker is revoked", async () => {
    const { pool, page } = browserFixture();
    const abort = new AbortController();
    const worker = await pool.acquireWorker({ signal: abort.signal });
    const reading = pause();
    page.evaluate.mockReturnValueOnce(
      reading.done.then(() => ({ title: "old", textPreview: "" })),
    );
    page.screenshot.mockReturnValueOnce(
      reading.done.then(() => new Uint8Array([2])),
    );
    const summary = worker.readPageSummary();
    const frame = worker.captureFrame();
    await vi.waitFor(() => expect(page.evaluate).toHaveBeenCalledOnce());
    expect(page.screenshot).toHaveBeenCalledTimes(2);
    abort.abort();
    reading.resume();
    const reads = await Promise.allSettled([summary, frame]);
    expect(reads[0]?.status).toBe("rejected");
    expect(reads[1]).toEqual({ status: "fulfilled", value: undefined });
    expect(worker.frames.latest()).toBeUndefined();
    page.url.mockClear();
    await expect(worker.readPageSummary()).rejects.toThrow(/aborted/);
    expect(page.url).not.toHaveBeenCalled();
    await expect(worker.frames.waitFresh(0, 1000)).resolves.toMatchObject({
      fresh: false,
    });
  });

  it.each(["worker", "command"])(
    "prevents a click after a %s abort during the pointer move",
    async (source) => {
      const { pool, page, context } = browserFixture();
      const owner = new AbortController();
      const command = new AbortController();
      const worker = await pool.acquireWorker({ signal: owner.signal });
      const moving = pause();
      page.mouse.move.mockReturnValueOnce(moving.done);
      const result = worker.executor.execute(
        {
          verb: "click",
          kind: "gui",
          args: { x: 100, y: 200 },
          raw: "click 100 200",
        },
        worker.frames.latest(),
        command.signal,
      );
      expect(page.mouse.move).toHaveBeenCalledOnce();
      (source === "command" ? command : owner).abort();
      moving.resume();
      await expect(result).resolves.toMatchObject({
        ok: false,
        error: "aborted",
      });
      expect(page.mouse.click).not.toHaveBeenCalled();
      expect(page.screenshot).toHaveBeenCalledOnce();
      await worker.close();
      expect(context.close).toHaveBeenCalledOnce();
    },
  );

  it("drops a late DNS result before initial navigation", async () => {
    const { pool, context, page, dnsLookup } = browserFixture();
    const loading = pause();
    const abort = new AbortController();
    page.url.mockReturnValue("https://public.example/");
    dnsLookup.mockReturnValueOnce(
      loading.done.then(() => [{ address: "93.184.216.34" }]),
    );
    const task = pool.acquireWorker({
      signal: abort.signal,
      initialUrl: "https://public.example/",
    });
    const rejected = expect(task).rejects.toThrow(/aborted/);
    await vi.waitFor(() => expect(dnsLookup).toHaveBeenCalled());
    abort.abort();
    loading.resume();
    await rejected;
    expect(page.goto).not.toHaveBeenCalled();
    expect(page.url).not.toHaveBeenCalled();
    expect(context.close).toHaveBeenCalledOnce();
  });

  it("closes the context immediately on stopAll during setup and never creates its page", async () => {
    const { pool, context, page, scheduler } = browserFixture();
    const routing = pause();
    context.route.mockReturnValueOnce(routing.done);
    const task = scheduler.submitPlaywrightBackgroundTask({
      prompt: "read the page",
      initialHtml: "<title>Test</title>",
    });
    const rejected = expect(task).rejects.toThrow(/cancelled|aborted/);
    await vi.waitFor(() => expect(context.route).toHaveBeenCalled());
    await scheduler.stopAll("disabled");
    expect.soft(context.close).toHaveBeenCalledOnce();
    routing.resume();
    await rejected;
    expect(context.newPage).not.toHaveBeenCalled();
    expect(page.setContent).not.toHaveBeenCalled();
    expect(context.close).toHaveBeenCalledOnce();
    expect(pool.activeContextCount).toBe(0);
  });
});
