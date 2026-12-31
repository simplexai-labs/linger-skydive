import * as jpeg from "./jpeg-codec.js";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type {
  ComputerCommandsData,
  HostToCompanionMessage,
} from "../protocol/types.js";
import { createInMemoryCompanionTransportPair } from "../transport/companion-transport.js";
import { CompanionExecutor } from "./companion-executor.js";
import { matchStandaloneInstantCommand, parseLiveCommand } from "./grammar.js";
import { LiveSkydiveHost } from "./host.js";
import type { LiveActionResult } from "./types.js";

// Exercise the direct path without ever launching a process.
const launch = vi.hoisted(() =>
  vi.fn<(file: string, args: string[]) => void>(),
);
vi.mock("node:child_process", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:child_process")>()),
  execFile: (
    file: string,
    args: string[],
    _options: unknown,
    done: (error: Error | null) => void,
  ) => {
    launch(file, args);
    queueMicrotask(() => done(null));
    return { kill: vi.fn() };
  },
}));

function webReceipt(batch: ComputerCommandsData) {
  const target = String(batch.cmds[0]?.args[0] ?? "");
  const ok =
    /^https?:\/\//i.test(target) &&
    URL.canParse(target) &&
    Boolean(new URL(target).hostname);
  return {
    cmd_id: batch.cmd_id,
    ok,
    ...(ok
      ? { status: "succeeded" as const, code: "ok" as const }
      : { status: "error" as const, error: "invalid_url" }),
  };
}

async function openTarget(
  target: string,
  os: "macos" | "windows",
  direct = false,
) {
  const sent: ComputerCommandsData[] = [];
  const executor = new CompanionExecutor({
    enableHostDirectOpen: direct,
    targetOs: os,
    getMode: () => "drive",
    postOpenFreshMetaTimeoutMs: 0,
    transport: {
      isClientConnected: true,
      sendJson(type, data) {
        if (type === "computer.commands") {
          const batch = data as ComputerCommandsData;
          sent.push(batch);
          queueMicrotask(() => executor.onCommandResult(webReceipt(batch)));
        }
        return true;
      },
    },
  });
  executor.beginTask();
  try {
    const command = parseLiveCommand("open_url " + JSON.stringify(target))!;
    const result = await executor.execute(
      command,
      undefined,
      new AbortController().signal,
    );
    return { result, sent };
  } finally {
    await executor.endTask();
    executor.dispose();
  }
}

describe("open_url dispatch", () => {
  beforeEach(() => {
    launch.mockClear();
  });

  it.each([
    { os: "macos", direct: true },
    { os: "macos", direct: false },
    { os: "windows", direct: false },
  ] as const)(
    "requires explicit web URLs on $os (direct $direct)",
    async ({ os, direct }) => {
      for (const target of [
        "budget.csv",
        "annual budget.csv",
        "documents.example.org",
        "budget.csv/files",
        "//example.org",
        "https:example.org",
        "http:///path",
        "https://",
        "http://example.org:invalid",
        "https://example.org/a b",
      ]) {
        const { result, sent } = await openTarget(target, os, direct);
        expect(result, target).toMatchObject({
          ok: false,
          error: "invalid_open_url",
        });
        expect(sent, target).toHaveLength(0);
      }
      expect(launch).not.toHaveBeenCalled();

      const normalized = matchStandaloneInstantCommand("Open example.org", os);
      expect(normalized?.args.url).toBe("https://example.org");
      for (const url of [
        "https://budget.csv/",
        "http://example.org:8080/a?q=1#b",
        String(normalized!.args.url),
      ]) {
        const { result, sent } = await openTarget(url, os, direct);
        expect(result.ok, url).toBe(true);
        if (direct && process.platform === "darwin") {
          expect(launch).toHaveBeenCalledWith("open", [url]);
          expect(sent).toHaveLength(0);
        } else {
          expect(sent).toHaveLength(1);
          expect(sent[0]?.cmds[0]).toMatchObject({ verb: "open", args: [url] });
        }
      }
    },
  );

  it.each(["task", "partial"])(
    "blocks a bare filename through the real host wrapper (%s)",
    async (source) => {
      const pair = createInMemoryCompanionTransportPair();
      const sent: ComputerCommandsData[] = [];
      const results: LiveActionResult[] = [];
      const host = new LiveSkydiveHost({
        transport: pair.hostTransport,
        dbPath: ":memory:",
        targetOs: "macos",
        enableHostDirectOpen: false,
        enableLocalScreenCaptureFallback: false,
        settings: { mode: "drive", spokenRepliesEnabled: false },
        liveModel: {
          async *streamFast() {
            yield 'open_url "budget.csv"\n';
          },
          async completeSlow() {
            return {
              content:
                '{"goal_met":false,"keep_running":false,"next_plan":"","user_reply":""}',
              elapsedMs: 1,
            };
          },
          async prefill() {},
          async detectMaxModelLen() {
            return 8192;
          },
        },
      });
      host.loop.on((event) => {
        if (
          event.type === "command.result" &&
          event.result.command.verb === "open_url"
        )
          results.push(event.result);
      });
      try {
        await host.start();
        const client = pair.createCompanionClient();
        client.on("message", (message: HostToCompanionMessage) => {
          if (message.type === "computer.commands") {
            sent.push(message.data);
            client.sendEnvelope(
              "computer.command.results",
              webReceipt(message.data),
            );
          }
        });
        client.connect();
        client.sendEnvelope("auth", {
          token: host.authToken,
          protocol_version: 1,
          protocol_minor: 1,
          app_version: "1.0.0-test",
          pid: 4242,
          capabilities: ["capture", "input"],
        });
        host.frameStore.ingestCompanionFrame(
          {
            seq: 1,
            frame_gen: 1,
            display_id: 1,
            width: 64,
            height: 36,
            scale: 1,
            active_display_rect: [0, 0, 64, 36],
            displays: [],
            cursor: { x: 0, y: 0 },
          },
          jpeg.encode({
            width: 64,
            height: 36,
            data: Buffer.alloc(64 * 36 * 4),
          }).data,
        );
        if (source === "partial")
          await host.loop.submitPartial("Please open budget.csv in Numbers");
        else await host.runTurn("Open the file budget.csv", { maxTurns: 1 });
        expect(results).toHaveLength(1);
        expect(results[0]).toMatchObject({
          ok: false,
          error: "invalid_open_url",
        });
        expect(sent).toHaveLength(0);
        expect(launch).not.toHaveBeenCalled();
      } finally {
        await host.stop();
      }
    },
  );
});
