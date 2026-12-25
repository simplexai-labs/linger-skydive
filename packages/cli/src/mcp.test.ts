import { PassThrough } from "node:stream";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import {
  BINARY_KIND_JPEG,
  LiveSkydiveHost,
  SkydiveControlClient,
  type HostToCompanionMessage,
} from "@linger-skydive/core";
import {
  SKYDIVE_MCP_TOOLS,
  SkydiveMcpSession,
  attachMcpStdioStream,
  type JsonRpcResponse,
} from "./mcp.js";

const TEST_JPEG_32X32_B64 =
  "/9j/4AAQSkZJRgABAQAAAQABAAD/2wCEAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDIBCQkJDAsMGA0NGDIhHCEyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMv/AABEIACAAIAMBEQACEQEDEQH/xAGiAAABBQEBAQEBAQAAAAAAAAAAAQIDBAUGBwgJCgsQAAIBAwMCBAMFBQQEAAABfQECAwAEEQUSITFBBhNRYQcicRQygZGhCCNCscEVUtHwJDNicoIJChYXGBkaJSYnKCkqNDU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6g4SFhoeIiYqSk5SVlpeYmZqio6Slpqeoqaqys7S1tre4ubrCw8TFxsfIycrS09TV1tfY2drh4uPk5ebn6Onq8fLz9PX29/j5+gEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoLEQACAQIEBAMEBwUEBAABAncAAQIDEQQFITEGEkFRB2FxEyIygQgUQpGhscEJIzNS8BVictEKFiQ04SXxFxgZGiYnKCkqNTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqCg4SFhoeIiYqSk5SVlpeYmZqio6Slpqeoqaqys7S1tre4ubrCw8TFxsfIycrS09TV1tfY2dri4+Tl5ufo6ery8/T19vf4+fr/2gAMAwEAAhEDEQA/AOQr6g8MKACgAoAKACgAoAKACgAoAKACgAoAKACgAoA//9k=";

function makeTestJpeg(): Uint8Array {
  return new Uint8Array(Buffer.from(TEST_JPEG_32X32_B64, "base64"));
}

describe("linger-skydive mcp server", () => {
  it("serves initialize, tools/list, and all 5 computer_* tools end-to-end with SafetyGate, Guide fence & encrypted recall", async () => {
    const host = new LiveSkydiveHost({
      dbPath: ":memory:",
      enableHostDirectOpen: false,
      settings: {
        mode: "drive",
        coordinateSpace: "norm1000",
        provider: "fake",
        modelName: "fake-v1",
      },
    });
    const socketPath = await host.start();
    onTestFinished(() => host.stop());

    const client = new SkydiveControlClient({
      socketPath,
      authToken: host.authToken,
      appVersion: "0.2.0-test",
      capabilities: ["safety_guardian_v1"],
    });
    let frameSeq = 1;
    const emitMockFrame = (seq: number): void => {
      client.sendJson("media.frame.meta", {
        seq,
        frame_gen: 0,
        display_id: 1,
        width: 32,
        height: 32,
        scale: 1,
        active_display_rect: [0, 0, 1280, 720],
        displays: [
          { display_id: 1, rect: [0, 0, 1280, 720], scale: 1, is_active: true },
        ],
        frontmost_bundle_id: "com.example.notepad",
        frontmost_app: "Notepad",
        cursor: { x: 200, y: 150 },
      });
      client.sendBinary(BINARY_KIND_JPEG, Date.now(), seq, makeTestJpeg());
      client.sendJson("ax.elements", {
        table_id: `ax-${String(seq)}`,
        frame_seq: seq,
        target_bundle_id: "com.example.notepad",
        target_pid: 9001,
        truncated: false,
        elements: [
          {
            n: 1,
            role: "AXButton",
            name: "Format",
            bounds: [600, 320, 80, 36],
            actions: ["AXPress"],
          },
        ],
      });
    };

    const dispatchedCommands: HostToCompanionMessage[] = [];
    client.on("message", (msg: HostToCompanionMessage) => {
      dispatchedCommands.push(msg);
      if (msg.type === "confirm.request") {
        client.sendJson("confirm.response", {
          confirm_id: msg.data.confirm_id,
          cmd_id: msg.data.cmd_id,
          check_id: msg.data.check_id,
          approved: true,
          source: "tab",
          ...(msg.data.session_id && msg.data.turn_id && msg.data.action_id
            ? {
                session_id: msg.data.session_id,
                turn_id: msg.data.turn_id,
                action_id: msg.data.action_id,
              }
            : {}),
        });
        return;
      }
      if (msg.type === "computer.commands") {
        frameSeq += 1;
        client.sendJson("computer.command.results", {
          cmd_id: msg.data.cmd_id,
          ok: true,
          status: "succeeded",
          code: "ok",
          post_state: { settled_frame_seq: frameSeq },
        });
        emitMockFrame(frameSeq);
      }
    });
    await client.connect(true);
    onTestFinished(() => client.close());

    client.sendJson("permissions.status", {
      screen_recording: "granted",
      accessibility: "granted",
      microphone: "granted",
      relaunch_required: false,
    });
    emitMockFrame(frameSeq);
    await new Promise((r) => setTimeout(r, 40));

    const session = new SkydiveMcpSession({ host });

    // 1. initialize + tools/list
    const initResp = await session.handleRequest({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
    });
    expect(initResp?.result).toMatchObject({
      protocolVersion: "2024-11-05",
      serverInfo: { name: "linger-skydive" },
    });

    const listResp = await session.handleRequest({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/list",
    });
    expect(SKYDIVE_MCP_TOOLS.map((t) => t.name)).toEqual([
      "computer_screenshot",
      "computer_action",
      "computer_open",
      "computer_recall",
      "computer_delegate",
    ]);
    expect(listResp?.result).toEqual({ tools: SKYDIVE_MCP_TOOLS });

    // 2. computer_screenshot (full frame + ROI crop)
    const shotResp = await session.handleRequest({
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: "computer_screenshot", arguments: {} },
    });
    const shotResult = shotResp?.result as {
      content: Array<{ type: string; text?: string; data?: string }>;
      isError?: boolean;
    };
    expect(shotResult.isError).toBeUndefined();
    expect(shotResult.content).toHaveLength(2);
    const parsedShot = JSON.parse(shotResult.content[0]!.text!) as {
      ok: boolean;
      seq: number;
      frontmostBundleId: string;
      axElementCount: number;
    };
    expect(parsedShot).toMatchObject({
      ok: true,
      frontmostBundleId: "com.example.notepad",
      axElementCount: 1,
    });
    expect(parsedShot.seq).toBeGreaterThanOrEqual(1);
    expect(shotResult.content[1]!.type).toBe("image");

    const roiResp = await session.handleRequest({
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: {
        name: "computer_screenshot",
        arguments: { roi: [250, 250, 500, 500] },
      },
    });
    const roiResult = roiResp?.result as {
      content: Array<{ type: string; text?: string }>;
      isError?: boolean;
    };
    expect(roiResult.isError).toBeUndefined();
    expect(JSON.parse(roiResult.content[0]!.text!)).toMatchObject({
      ok: true,
      source: "frame_crop",
    });

    // 3. computer_action + computer_open + computer_recall
    const actResp = await session.handleRequest({
      jsonrpc: "2.0",
      id: 5,
      method: "tools/call",
      params: {
        name: "computer_action",
        arguments: { command: "click 500 470" },
      },
    });
    expect(
      JSON.parse(
        (actResp?.result as { content: Array<{ text: string }> }).content[0]!
          .text,
      ),
    ).toMatchObject({ ok: true, verb: "click" });

    const openResp = await session.handleRequest({
      jsonrpc: "2.0",
      id: 6,
      method: "tools/call",
      params: {
        name: "computer_open",
        arguments: { target: "https://example.com" },
      },
    });
    expect(
      JSON.parse(
        (openResp?.result as { content: Array<{ text: string }> }).content[0]!
          .text,
      ),
    ).toMatchObject({ ok: true, verb: "open_url" });
    expect(dispatchedCommands.some((m) => m.type === "computer.commands")).toBe(
      true,
    );

    const recallResp = await session.handleRequest({
      jsonrpc: "2.0",
      id: 7,
      method: "tools/call",
      params: {
        name: "computer_recall",
        arguments: { query: "click" },
      },
    });
    const recallPayload = JSON.parse(
      (recallResp?.result as { content: Array<{ text: string }> }).content[0]!
        .text,
    ) as { ok: boolean; totalMatchedEntries: number };
    expect(recallPayload.ok).toBe(true);
    expect(recallPayload.totalMatchedEntries).toBeGreaterThanOrEqual(1);

    // 4. Guide mode blocks GUI clicks while allowing overlay annotations
    host.updateSetting("mode", "guide");
    const blockedInGuide = await session.handleRequest({
      jsonrpc: "2.0",
      id: 8,
      method: "tools/call",
      params: {
        name: "computer_action",
        arguments: { command: "click 500 470" },
      },
    });
    expect((blockedInGuide?.result as { isError?: boolean }).isError).toBe(
      true,
    );
    expect(
      JSON.parse(
        (blockedInGuide?.result as { content: Array<{ text: string }> })
          .content[0]!.text,
      ),
    ).toMatchObject({ ok: false, error: "guide_mode_readonly" });

    const allowedOverlayInGuide = await session.handleRequest({
      jsonrpc: "2.0",
      id: 9,
      method: "tools/call",
      params: {
        name: "computer_action",
        arguments: { command: "circle 500 470 60 cyan" },
      },
    });
    expect(
      (allowedOverlayInGuide?.result as { isError?: boolean }).isError,
    ).toBeUndefined();

    // 5. computer_delegate executes bounded background probe
    const delegateResp = await session.handleRequest({
      jsonrpc: "2.0",
      id: 10,
      method: "tools/call",
      params: {
        name: "computer_delegate",
        arguments: { script: "printf 'mcp-probe-ok'" },
      },
    });
    expect(
      (delegateResp?.result as { content: Array<{ text: string }> }).content[0]!
        .text,
    ).toContain("mcp-probe-ok");
  });

  it("supports both newline-delimited JSON and Content-Length stdio framing", async () => {
    const host = new LiveSkydiveHost({ dbPath: ":memory:" });
    onTestFinished(() => host.stop());
    const session = new SkydiveMcpSession({ host });
    const input = new PassThrough();
    const output = new PassThrough();
    const binding = attachMcpStdioStream(session, input, output);
    onTestFinished(() => binding.close());

    const chunks: Buffer[] = [];
    output.on("data", (c: Buffer) => chunks.push(c));

    // 1. NDJSON line
    input.write('{"jsonrpc":"2.0","id":"nd-1","method":"ping"}\n');
    await new Promise((r) => setTimeout(r, 25));
    const ndText = Buffer.concat(chunks).toString("utf8");
    expect(ndText.trim()).toBe('{"jsonrpc":"2.0","id":"nd-1","result":{}}');
    chunks.length = 0;

    // 2. Content-Length framed request
    const body = JSON.stringify({
      jsonrpc: "2.0",
      id: "cl-1",
      method: "tools/list",
    });
    input.write(
      `Content-Length: ${String(Buffer.byteLength(body, "utf8"))}\r\n\r\n${body}`,
    );
    await new Promise((r) => setTimeout(r, 25));
    const clRaw = Buffer.concat(chunks).toString("utf8");
    expect(clRaw.startsWith("Content-Length: ")).toBe(true);
    const jsonPart = clRaw.split("\r\n\r\n")[1]!;
    const parsed = JSON.parse(jsonPart) as JsonRpcResponse;
    expect(parsed.id).toBe("cl-1");
  });

  it("serializes computer_action against active proactive watch turns without lease_preempted races", async () => {
    const host = new LiveSkydiveHost({
      dbPath: ":memory:",
      enableHostDirectOpen: false,
      settings: {
        mode: "drive",
        coordinateSpace: "norm1000",
        provider: "fake",
        modelName: "fake-v1",
      },
      liveModel: {
        async *streamFast(_messages: readonly unknown[], signal?: AbortSignal) {
          await new Promise<void>((resolve) => {
            const timer = setTimeout(resolve, 160);
            signal?.addEventListener(
              "abort",
              () => {
                clearTimeout(timer);
                resolve();
              },
              { once: true },
            );
          });
          yield "noop\n";
        },
        async completeSlow() {
          return {
            content:
              '{"goal_met":true,"keep_running":false,"next_plan":"","user_reply":""}',
            elapsedMs: 1,
          };
        },
        async prefill() {},
        async detectMaxModelLen() {
          return 65536;
        },
      },
    });
    host.addProactiveWatch("notify when upload dialog finishes");
    const socketPath = await host.start();
    onTestFinished(() => host.stop());

    const client = new SkydiveControlClient({
      socketPath,
      authToken: host.authToken,
      appVersion: "0.2.0-test",
      capabilities: ["safety_guardian_v1"],
    });
    let seq = 1;
    const pushFrame = (): void => {
      client.sendJson("media.frame.meta", {
        seq,
        frame_gen: 0,
        display_id: 1,
        width: 32,
        height: 32,
        scale: 1,
        active_display_rect: [0, 0, 1280, 720],
        displays: [
          { display_id: 1, rect: [0, 0, 1280, 720], scale: 1, is_active: true },
        ],
        frontmost_bundle_id: "com.example.notepad",
        frontmost_app: "Notepad",
        cursor: { x: 100, y: 100 },
      });
      client.sendBinary(BINARY_KIND_JPEG, Date.now(), seq, makeTestJpeg());
    };
    client.on("message", (msg: HostToCompanionMessage) => {
      if (msg.type === "computer.commands") {
        seq += 1;
        client.sendJson("computer.command.results", {
          cmd_id: msg.data.cmd_id,
          ok: true,
          status: "succeeded",
          code: "ok",
          post_state: { settled_frame_seq: seq },
        });
        pushFrame();
      }
    });
    await client.connect(true);
    onTestFinished(() => client.close());
    client.sendJson("permissions.status", {
      screen_recording: "granted",
      accessibility: "granted",
      microphone: "granted",
      relaunch_required: false,
    });
    pushFrame();
    await vi.waitFor(
      () => {
        expect(host.frameStore.latest()).toBeDefined();
      },
      { timeout: 2_000 },
    );

    // Kick off an active background loop turn (`wait 400`) and immediately call MCP computer_action
    const bgTurn = host.runTurn("wait briefly");
    await new Promise((r) => setTimeout(r, 25));

    const session = new SkydiveMcpSession({ host });
    const [r1, r2] = await Promise.all([
      session.handleRequest({
        jsonrpc: "2.0",
        id: "race-1",
        method: "tools/call",
        params: {
          name: "computer_action",
          arguments: { command: "click 500 470" },
        },
      }),
      session.handleRequest({
        jsonrpc: "2.0",
        id: "race-2",
        method: "tools/call",
        params: {
          name: "computer_action",
          arguments: { command: "move 300 300" },
        },
      }),
    ]);
    await bgTurn.catch(() => undefined);

    const p1 = JSON.parse(
      (r1?.result as { content: Array<{ text: string }> }).content[0]!.text,
    ) as { ok: boolean; error?: string };
    const p2 = JSON.parse(
      (r2?.result as { content: Array<{ text: string }> }).content[0]!.text,
    ) as { ok: boolean; error?: string };
    expect(p1).toMatchObject({ ok: true });
    expect(p2).toMatchObject({ ok: true });
  });
});
