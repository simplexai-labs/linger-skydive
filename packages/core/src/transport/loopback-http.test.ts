import { EventEmitter, getEventListeners } from "node:events";
import http from "node:http";
import { Socket } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { OpenAiCompatibleSttAdapter } from "../voice/stt-adapter.js";
import { VoiceSessionController } from "../voice/voice-session.js";
import { loopbackFetch } from "./loopback-http.js";

const url = "http://127.0.0.1:18370/v1/audio/transcriptions";

function pendingResponse() {
  let deliver!: (res: http.IncomingMessage) => void;
  const req = Object.assign(new EventEmitter(), {
    end: vi.fn(),
    destroy: vi.fn(),
  });
  vi.spyOn(http, "request").mockImplementation((...args) => {
    deliver = args.at(-1) as typeof deliver;
    return req as unknown as http.ClientRequest;
  });
  const res = new http.IncomingMessage(new Socket());
  res.statusCode = 200;
  return { req, res, respond: () => deliver(res) };
}

describe("loopback response lifetime", () => {
  afterEach(() => vi.restoreAllMocks());

  it("does not send a multipart request cancelled while encoding", async () => {
    const { req } = pendingResponse();
    const controller = new AbortController();
    const body = new FormData();
    body.append("file", new Blob(["pcm"]), "input.wav");
    const request = loopbackFetch(url, {
      method: "POST",
      body,
      signal: controller.signal,
    });
    controller.abort();
    await expect(request).rejects.toMatchObject({ code: "LOOPBACK_ABORTED" });
    expect(req.end).not.toHaveBeenCalled();
    expect(getEventListeners(controller.signal, "abort")).toHaveLength(0);
  });

  it("discards late headers after cancellation without constructing a body", async () => {
    const { req, res, respond } = pendingResponse();
    const controller = new AbortController();
    const request = loopbackFetch(url, { signal: controller.signal });
    await Promise.resolve();
    expect(req.end).toHaveBeenCalledOnce();
    controller.abort();
    expect(respond).not.toThrow();
    expect(res.destroyed).toBe(true);
    await expect(request).rejects.toMatchObject({ code: "LOOPBACK_ABORTED" });
    expect(getEventListeners(controller.signal, "abort")).toHaveLength(0);
  });

  it("rejects response construction errors instead of escaping the callback", async () => {
    const { res, respond } = pendingResponse();
    const controller = new AbortController();
    const request = loopbackFetch(url, { signal: controller.signal });
    await Promise.resolve();
    res.statusCode = 600;
    expect(respond).not.toThrow();
    await expect(request).rejects.toMatchObject({
      code: "LOOPBACK_REQUEST_FAILED",
    });
    expect(res.destroyed).toBe(true);
    expect(getEventListeners(controller.signal, "abort")).toHaveLength(0);
  });

  it("aborts an in-flight body after headers and releases its listener", async () => {
    const { res, respond } = pendingResponse();
    const controller = new AbortController();
    const request = loopbackFetch(url, { signal: controller.signal });
    await Promise.resolve();
    respond();
    const body = (await request).text();
    controller.abort();
    await expect(body).rejects.toMatchObject({ code: "LOOPBACK_ABORTED" });
    expect(res.destroyed).toBe(true);
    expect(getEventListeners(controller.signal, "abort")).toHaveLength(0);
  });
});

it("can mute during transcription and recognize again after reopening", async () => {
  let partial = false;
  let headers!: () => void;
  const server = http.createServer((req, res) => {
    req.resume();
    res.setHeader("content-type", "application/json");
    if (partial) res.write('{"text":"pending');
    else res.end('{"text":"ready"}');
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  if (!addr || typeof addr === "string") throw Error("missing test server");
  const received: string[] = [];
  const errors: string[] = [];
  const mic = new VoiceSessionController({
    voiceMode: "local-live",
    handsFree: true,
    minVoicedMs: 120,
    vadOptions: { startMs: 80, speculativePauseMs: 0 },
    sttAdapter: new OpenAiCompatibleSttAdapter({
      loopbackOnly: true,
      baseUrl: `http://127.0.0.1:${addr.port}`,
      async fetchFn(input, init) {
        const response = await loopbackFetch(input, init);
        if (partial) headers();
        return response;
      },
    }),
    getUserMode: () => "drive",
    isMicSuppressed: () => false,
    isAgentBusy: () => false,
    onSendAudioClear() {},
    onStopRequested() {},
    onTranscript: (text) => received.push(text),
    onVoiceError: (error) => errors.push(error),
  });
  let seq = 0;
  const record = () => {
    mic.handleAudioStart(16000);
    for (let i = 0; i < 6; i++) {
      const samples = Int16Array.from(
        { length: 640 },
        (_, j) => 8000 * Math.sin(j / 5),
      );
      mic.handleMicPcm16(new Uint8Array(samples.buffer), ++seq);
    }
    return mic.handleAudioEnd(true);
  };
  try {
    for (let i = 0; i < 12; i++) {
      partial = i % 2 === 1;
      const reading = new Promise<void>((resolve) => {
        headers = resolve;
      });
      const transcription = record();
      if (partial) await reading;
      else expect(mic.hasInFlightStt).toBe(true);
      await mic.handleAudioEnd(false);
      expect(await transcription).toBeUndefined();
      expect(mic.hasInFlightStt).toBe(false);
    }
    partial = false;
    expect(await record()).toBe("ready");
    expect(received).toEqual(["ready"]);
    expect(errors).toEqual([]);
  } finally {
    mic.dispose();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
