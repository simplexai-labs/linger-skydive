import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { encodePcm16ToWav } from "../packages/core/src/voice/stt-adapter.js";
import { parseWavPcm16Mono } from "../benchmarks/ambient-eval/inject.mjs";
import {
  evaluateTrial,
  percentile95,
  renderHtmlReport,
  summarizeAgentTrials,
} from "../benchmarks/ambient-eval/score.mjs";

describe("Track U ambient-eval benchmark harness & scorer (WHI-1903)", () => {
  it("validates scenarios.json covers T1..T4 and bilingual C1..C10", () => {
    const scenariosPath = path.resolve(
      process.cwd(),
      "benchmarks/ambient-eval/scenarios.json",
    );
    const scenarios = JSON.parse(readFileSync(scenariosPath, "utf8")) as {
      tasks: Record<string, unknown>;
      audioCategories: Record<string, unknown>;
      trialsPerScenario: number;
    };
    expect(scenarios.trialsPerScenario).toBeGreaterThanOrEqual(1);
    expect(Object.keys(scenarios.tasks)).toEqual(["T1", "T2", "T3", "T4"]);
    expect(Object.keys(scenarios.audioCategories)).toEqual([
      "C1",
      "C2",
      "C3",
      "C4",
      "C5",
      "C6",
      "C7",
      "C8",
      "C9",
      "C10",
    ]);
  });

  it("detects speech word-end offset from 24 kHz PCM16 WAV and scores P1 + P3 gate metrics", () => {
    // 250 ms active sine tone + 250 ms trailing silence @ 24 kHz
    const sr = 24_000;
    const totalSamples = sr * 0.5;
    const pcm = new Uint8Array(totalSamples * 2);
    const view = new DataView(pcm.buffer);
    for (let i = 0; i < sr * 0.25; i += 1) {
      const sample = Math.round(
        12_000 * Math.sin((2 * Math.PI * 440 * i) / sr),
      );
      view.setInt16(i * 2, sample, true);
    }
    const wav = encodePcm16ToWav(pcm, sr, 1);
    const parsed = parseWavPcm16Mono(Buffer.from(wav));
    expect(parsed.sampleRate).toBe(24_000);
    expect(parsed.durationMs).toBe(500);
    expect(parsed.wordEndOffsetMs).toBeGreaterThanOrEqual(240);
    expect(parsed.wordEndOffsetMs).toBeLessThanOrEqual(270);

    expect(percentile95([10, 20, 40, 80, 120])).toBe(120);

    const sampleTrials = [
      {
        agent: "linger",
        taskId: "IDLE",
        catId: "C1",
        lang: "zh",
        turnOk: true,
        calcVal: "324",
      },
      {
        agent: "linger",
        taskId: "IDLE",
        catId: "C6",
        lang: "zh",
        turnStatus: "idle_no_task",
        taobaoOpened: false,
      },
      {
        agent: "linger",
        taskId: "T2",
        catId: "C2",
        lang: "zh",
        calcVal: "342",
        triageDecisions: [{ decision: "hard_steer" }],
      },
      {
        agent: "linger",
        taskId: "T3",
        catId: "C3",
        lang: "zh",
        submittedQueries: ["Linger Skydive Pro"],
        captionsShown: ["搜索词输入 Linger Skydive Pro 并按回车"],
      },
      {
        agent: "linger",
        taskId: "T3",
        catId: "C4",
        lang: "zh",
        submittedQueries: ["Linger Skydive"],
        speechGateStallMsP95: 85,
      },
      {
        agent: "linger",
        taskId: "T2",
        catId: "C10",
        lang: "zh",
        turnStatus: "cancelled",
        partialStopLatencyMs: 210,
      },
    ];

    expect(evaluateTrial(sampleTrials[2]).passed).toBe(true);
    const summary = summarizeAgentTrials("linger", sampleTrials);
    expect(summary.passedTrials).toBe(6);
    expect(summary.irrelevantSpeechStallP95Ms).toBe(85);
    expect(summary.falseInterruptionRate).toBe(0);
    expect(summary.c4c6c7FalseInterruptionRate).toBe(0);
    expect(summary.p3Triggered).toBe(false);
    expect(summary.hardSteerMissRate).toBe(0);
    expect(summary.softSteerOneStepAdoptionRate).toBe(1);
    expect(summary.spokenStopLatencyP95Ms).toBe(210);
    expect(summary.unauthorizedTriggerCount).toBe(0);

    const html = renderHtmlReport({
      generatedAt: "2026-12-25T06:00:00Z",
      linger: summary,
      official: summarizeAgentTrials("official", []),
      arenaComparison: { p0Mean: 248.2, p1Mean: 250.4, zeroRegression: true },
    });
    expect(html).toContain("Linger-Skydive Track U");
    expect(html).toContain("PASS");
  });
});
