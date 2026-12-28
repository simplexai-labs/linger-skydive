import { inflateSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import {
  applyHostProvisionPayload,
  parseHostProvisionPayload,
} from "../host-bridge/host-ipc.js";
import { parseLiveLine } from "../live/grammar.js";
import type { LiveSkydiveHost } from "../live/host.js";
import { LineParser } from "../parser/line-parser.js";
import { resolveEffectiveCoordinateSpace } from "./composition.js";
import {
  CALIBRATION_IMAGE_HEIGHT,
  CALIBRATION_IMAGE_WIDTH,
  CALIBRATION_TARGET_NORM1000,
  CALIBRATION_TARGET_PIXELS,
  buildCoordinateCalibrationPng,
  buildCoordinateCalibrationPngDataUrl,
  classifyCalibratedCoordinatePoint,
  extractCalibrationPoint,
  probeModelCoordinateSpace,
} from "./coordinate-calibration.js";

describe("coordinate-space auto-calibration and safe BYOK defaults (WHI-2009)", () => {
  it("builds a compact valid 1920x1080 PNG with the red target at (1536, 864)", () => {
    const png = buildCoordinateCalibrationPng();
    expect(
      png.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])),
    ).toBe(true);
    expect(png.byteLength).toBeLessThan(15_000);
    // IHDR starts at byte 8 (len=4, type=4, data=13)
    expect(png.subarray(12, 16).toString("ascii")).toBe("IHDR");
    expect(png.readUInt32BE(16)).toBe(CALIBRATION_IMAGE_WIDTH);
    expect(png.readUInt32BE(20)).toBe(CALIBRATION_IMAGE_HEIGHT);

    // Extract IDAT payload and verify target pixel (1536, 864) is red while (10, 10) is white.
    const idatStart = 8 + (4 + 4 + 13 + 4);
    const idatLen = png.readUInt32BE(idatStart);
    expect(png.subarray(idatStart + 4, idatStart + 8).toString("ascii")).toBe(
      "IDAT",
    );
    const raw = inflateSync(
      png.subarray(idatStart + 8, idatStart + 8 + idatLen),
    );
    const stride = 1 + CALIBRATION_IMAGE_WIDTH * 3;
    const pixelAt = (x: number, y: number): [number, number, number] => {
      const off = y * stride + 1 + x * 3;
      return [raw[off]!, raw[off + 1]!, raw[off + 2]!];
    };
    expect(pixelAt(10, 10)).toEqual([0xff, 0xff, 0xff]);
    expect(
      pixelAt(CALIBRATION_TARGET_PIXELS[0], CALIBRATION_TARGET_PIXELS[1]),
    ).toEqual([0xe6, 0x19, 0x19]);

    const dataUrl = buildCoordinateCalibrationPngDataUrl();
    expect(dataUrl.startsWith("data:image/png;base64,")).toBe(true);

    // Defensive copy: mutating returned bytes must not corrupt subsequent calls.
    png[0] = 0x00;
    const png2 = buildCoordinateCalibrationPng();
    expect(png2[0]).toBe(137);
  });

  it("extracts and classifies norm1000 vs pixel coordinates cleanly", () => {
    expect(extractCalibrationPoint("800 800")).toEqual([800, 800]);
    expect(extractCalibrationPoint("click 1536 864")).toEqual([1536, 864]);
    expect(extractCalibrationPoint("[798, 804]")).toEqual([798, 804]);
    expect(
      extractCalibrationPoint("<｜point｜>[[802,797]]<｜/point｜>"),
    ).toEqual([802, 797]);
    expect(
      extractCalibrationPoint("Image size 1920 1080, center at 800, 800"),
    ).toEqual([800, 800]);
    // Strips inline <think> reasoning and ignores leading [0, 1000] range mentions.
    expect(
      extractCalibrationPoint(
        "<think>In 1920x1080 pixels the square is at 1536, 864; in 0..1000 space it is 800, 800.</think>\n800 800",
      ),
    ).toEqual([800, 800]);
    expect(extractCalibrationPoint("In [0, 1000] space: 800 800")).toEqual([
      800, 800,
    ]);
    // Linear-time safety against adversarial whitespace input (no O(N^2) ReDoS).
    const t0 = performance.now();
    expect(extractCalibrationPoint(`1${" ".repeat(40_000)}a`)).toBeUndefined();
    expect(performance.now() - t0).toBeLessThan(50);
    expect(
      resolveEffectiveCoordinateSpace(
        "auto",
        "openai-compatible",
        "anthropic.claude-sonnet-4",
      ),
    ).toBe("pixels");
    expect(extractCalibrationPoint("no coordinates here")).toBeUndefined();

    expect(
      classifyCalibratedCoordinatePoint(
        CALIBRATION_TARGET_NORM1000[0],
        CALIBRATION_TARGET_NORM1000[1],
      ),
    ).toBe("norm1000");
    expect(classifyCalibratedCoordinatePoint(760, 820)).toBe("norm1000");
    expect(
      classifyCalibratedCoordinatePoint(
        CALIBRATION_TARGET_PIXELS[0],
        CALIBRATION_TARGET_PIXELS[1],
      ),
    ).toBe("pixels");
    expect(classifyCalibratedCoordinatePoint(1500, 890)).toBe("pixels");
    // Ambiguous mid-gap or origin should return undefined so fallback applies.
    expect(classifyCalibratedCoordinatePoint(1150, 800)).toBeUndefined();
    expect(classifyCalibratedCoordinatePoint(100, 100)).toBeUndefined();
  });

  it("probes OpenAI-compatible endpoints with 400 retry fallback and never throws", async () => {
    // 1. Detects norm1000 (including native DeepSeek point tags)
    let calls = 0;
    const normRes = await probeModelCoordinateSpace({
      baseUrl: "https://example.invalid/zen/v1",
      model: "deepseek-v4.1-flash",
      apiKey: "test-key",
      fetchFn: async (_url, init) => {
        calls += 1;
        const rawBody = typeof init?.body === "string" ? init.body : "{}";
        const body = JSON.parse(rawBody) as Record<string, unknown>;
        if (calls === 1) {
          expect(body.reasoning_effort).toBe("none");
          return new Response('{"error":"unsupported reasoning_effort"}', {
            status: 400,
          });
        }
        expect(body.reasoning_effort).toBeUndefined();
        return new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: "<｜point｜>[[796,804]]<｜/point｜>",
                },
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      },
    });
    expect(calls).toBe(2);
    expect(normRes.coordinateSpace).toBe("norm1000");
    expect(normRes.rawPoint).toEqual([796, 804]);

    // 2. Detects pixels for pixel-native VLM
    const pxRes = await probeModelCoordinateSpace({
      baseUrl: "https://example.invalid/v1/chat/completions",
      model: "custom-pixel-vlm",
      fetchFn: async () =>
        new Response(
          JSON.stringify({
            choices: [{ message: { content: "1540 860" } }],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
    });
    expect(pxRes.coordinateSpace).toBe("pixels");
    expect(
      resolveEffectiveCoordinateSpace(
        "auto",
        "openai-compatible",
        "custom-pixel-vlm",
        pxRes.coordinateSpace,
      ),
    ).toBe("pixels");

    // 3. Preserves query strings on Azure-style baseUrl, rejects non-HTTP schemes / invalid endpoints, and redacts apiKey from errors.
    let capturedAzureUrl = "";
    const azureRes = await probeModelCoordinateSpace({
      baseUrl:
        "https://res.openai.azure.com/openai/deployments/vlm?api-version=2024-10-21",
      model: "vlm",
      apiKey: "super-secret-token\r\n",
      fetchFn: async (input) => {
        capturedAzureUrl =
          typeof input === "string"
            ? input
            : input instanceof URL
              ? input.href
              : input.url;
        return new Response(
          JSON.stringify({ choices: [{ message: { content: "800 800" } }] }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      },
    });
    expect(capturedAzureUrl).toBe(
      "https://res.openai.azure.com/openai/deployments/vlm/chat/completions?api-version=2024-10-21",
    );
    expect(azureRes.coordinateSpace).toBe("norm1000");

    const badScheme = await probeModelCoordinateSpace({
      baseUrl: "file:///etc/passwd",
      model: "vlm",
    });
    expect(badScheme.coordinateSpace).toBeUndefined();
    expect(badScheme.error).toContain("Unsupported calibration URL scheme");

    const badEndpoint = await probeModelCoordinateSpace({
      baseUrl: "https://example.invalid/v1",
      endpoint: "//evil.example/steal",
      model: "vlm",
    });
    expect(badEndpoint.coordinateSpace).toBeUndefined();
    expect(badEndpoint.error).toContain("Invalid calibration endpoint path");

    // 4. Network failure degrades cleanly without throwing and redacts secrets.
    const errRes = await probeModelCoordinateSpace({
      baseUrl: "https://example.invalid/v1",
      model: "broken-vlm",
      apiKey: "sk-secret-calibration-key",
      fetchFn: async () => {
        throw new Error(
          "ECONNREFUSED with sk-secret-calibration-key and ?api_key=leak123",
        );
      },
    });
    expect(errRes.coordinateSpace).toBeUndefined();
    expect(errRes.error).toContain("ECONNREFUSED");
    expect(errRes.error).not.toContain("sk-secret-calibration-key");
    expect(errRes.error).not.toContain("leak123");
  });

  it("unwraps native point tags in both LiveLineParser (parseLiveLine) and LineParser while preserving quoted & string-verb text", () => {
    // 1. Live Fast-gear parser (`parseLiveLine` in grammar.ts)
    const liveFullwidth = parseLiveLine(
      "click <｜point｜>[[602,707]]<｜/point｜>",
    );
    expect(liveFullwidth.type).toBe("command");
    if (liveFullwidth.type === "command") {
      expect(liveFullwidth.command.verb).toBe("click");
      expect(liveFullwidth.command.args.x).toBe(602);
      expect(liveFullwidth.command.args.y).toBe(707);
    }

    const liveAscii = parseLiveLine("click <|point|>[[602, 707]]<|/point|>");
    expect(liveAscii.type).toBe("command");
    if (liveAscii.type === "command") {
      expect(liveAscii.command.verb).toBe("click");
      expect(liveAscii.command.args.x).toBe(602);
      expect(liveAscii.command.args.y).toBe(707);
    }

    const liveQuoted = parseLiveLine(
      'type "<｜point｜>[[602,707]]<｜/point｜>"',
    );
    expect(liveQuoted.type).toBe("command");
    if (liveQuoted.type === "command") {
      expect(liveQuoted.command.verb).toBe("type");
      expect(liveQuoted.command.args.text).toBe(
        "<｜point｜>[[602,707]]<｜/point｜>",
      );
    }

    const liveTypographicQuoted = parseLiveLine(
      "say \u201C<｜point｜>[[602,707]]<｜/point｜>\u201D",
    );
    expect(liveTypographicQuoted.type).toBe("command");
    if (liveTypographicQuoted.type === "command") {
      expect(liveTypographicQuoted.command.verb).toBe("say");
      expect(liveTypographicQuoted.command.args.text).toBe(
        "<｜point｜>[[602,707]]<｜/point｜>",
      );
    }

    const liveUnquotedType = parseLiveLine(
      "type <｜point｜>[[602,707]]<｜/point｜>",
    );
    expect(liveUnquotedType.type).toBe("command");
    if (liveUnquotedType.type === "command") {
      expect(liveUnquotedType.command.verb).toBe("type");
      expect(liveUnquotedType.command.args.text).toBe(
        "<｜point｜>[[602,707]]<｜/point｜>",
      );
    }

    // 2. Legacy LineParser
    const parser = new LineParser({ coordinateSpace: "norm1000" });
    const clickOutcome = parser.parseLine(
      "click <｜point｜>[[602,707]]<｜/point｜>",
    );
    expect(clickOutcome.ok).toBe(true);
    if (clickOutcome.ok) {
      expect(clickOutcome.command.verb).toBe("click");
      expect(clickOutcome.command.targetPoint).toEqual([602, 707]);
    }

    const asciiOutcome = parser.parseLine(
      "move <|point|>[[120, 340]]</|point|>",
    );
    expect(asciiOutcome.ok).toBe(true);
    if (asciiOutcome.ok) {
      expect(asciiOutcome.command.verb).toBe("move");
      expect(asciiOutcome.command.targetPoint).toEqual([120, 340]);
    }

    const quotedOutcome = parser.parseLine(
      'type "<｜point｜>[[602,707]]<｜/point｜>"',
    );
    expect(quotedOutcome.ok).toBe(true);
    if (quotedOutcome.ok) {
      expect(quotedOutcome.command.verb).toBe("type");
      expect(quotedOutcome.command.text).toBe(
        "<｜point｜>[[602,707]]<｜/point｜>",
      );
    }

    const typographicOutcome = parser.parseLine(
      "say \u201C<｜point｜>[[602,707]]<｜/point｜>\u201D",
    );
    expect(typographicOutcome.ok).toBe(true);
    if (typographicOutcome.ok) {
      expect(typographicOutcome.command.verb).toBe("say");
      expect(typographicOutcome.command.text).toBe(
        "<｜point｜>[[602,707]]<｜/point｜>",
      );
    }
  });

  it("parses optional coordinateSpace and resets to auto when reconfiguring to a model without coordinateSpace", async () => {
    const parsed = parseHostProvisionPayload({
      schemaVersion: 1,
      storageDir: "/tmp/skydive-coord-test",
      visionModel: {
        source: "byok",
        provider: "openai-compatible",
        baseUrl: "https://opencode.ai/zen/v1",
        model: "deepseek-v4.1-flash",
        supportsVision: true,
        coordinateSpace: "norm1000",
      },
      speech: { enabled: false },
      preferences: {
        mode: "drive",
        launcherShortcut: "Command+Shift+Space",
      },
    });
    expect(parsed.visionModel?.coordinateSpace).toBe("norm1000");

    const updatedSettings: Record<string, string> = {};
    const fakeEngine = {
      updateSetting: (key: string, value: string) => {
        updatedSettings[key] = value;
      },
      setIdleCaptureHibernateMs: () => {},
      setProactiveWatchEnabled: () => {},
      reconfigureModelAdapter: async () => {},
      reconfigureVoice: async () => {},
    } as unknown as LiveSkydiveHost;

    await applyHostProvisionPayload(fakeEngine, {
      ...parsed,
      visionModel: {
        ...parsed.visionModel!,
        coordinateSpace: "pixels",
      },
    });
    expect(updatedSettings.coordinateSpace).toBe("pixels");

    // Reconfiguring to a model without coordinateSpace must reset back to "auto".
    await applyHostProvisionPayload(fakeEngine, {
      ...parsed,
      visionModel: {
        source: "local-downloaded",
        provider: "openai-compatible",
        baseUrl: "http://127.0.0.1:18426/v1",
        model: "qwen4-35b-a3b",
        supportsVision: true,
      },
    });
    expect(updatedSettings.coordinateSpace).toBe("auto");
  });
});
