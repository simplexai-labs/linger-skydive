import { inflateSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { parseHostProvisionPayload } from "../host-bridge/host-ipc.js";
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
    expect(png.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))).toBe(
      true,
    );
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
    const raw = inflateSync(png.subarray(idatStart + 8, idatStart + 8 + idatLen));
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

    // 3. Network failure degrades cleanly without throwing
    const errRes = await probeModelCoordinateSpace({
      baseUrl: "https://example.invalid/v1",
      model: "broken-vlm",
      fetchFn: async () => {
        throw new Error("ECONNREFUSED");
      },
    });
    expect(errRes.coordinateSpace).toBeUndefined();
    expect(errRes.error).toContain("ECONNREFUSED");
  });

  it("unwraps native point tags outside quotes in LineParser while preserving quoted text", () => {
    const parser = new LineParser({ coordinateSpace: "norm1000" });
    const clickOutcome = parser.parseLine(
      "click <｜point｜>[[602,707]]<｜/point｜>",
    );
    expect(clickOutcome.ok).toBe(true);
    if (clickOutcome.ok) {
      expect(clickOutcome.command.verb).toBe("click");
      expect(clickOutcome.command.targetPoint).toEqual([602, 707]);
    }

    const asciiOutcome = parser.parseLine("move <|point|>[[120, 340]]</|point|>");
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
      expect(quotedOutcome.command.text).toBe("<｜point｜>[[602,707]]<｜/point｜>");
    }
  });

  it("parses optional calibrated coordinateSpace on host provision payload", () => {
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
  });
});
