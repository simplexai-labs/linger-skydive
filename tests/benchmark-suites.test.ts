import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const repoRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
);

interface SuiteEntry {
  readonly id: string;
  readonly canonicalSet?: string;
  readonly name: string;
  readonly role: string;
  readonly itemCount: number;
  readonly runnerKind?: "in-repo" | "external-host-smoke";
  readonly runnerHint?: string;
  readonly coordinateSanityCheck?: {
    readonly sampleIds: readonly string[];
    readonly referenceClicksPx: Readonly<Record<string, readonly number[]>>;
  };
  readonly statistics: {
    readonly wilsonCi95: boolean;
    readonly pairedMcNemar: boolean;
  };
}

interface SuiteManifest {
  readonly schemaVersion: number;
  readonly suites: readonly SuiteEntry[];
  readonly referenceBaselines: ReadonlyArray<{
    readonly agent: string;
    readonly release: string;
    readonly evaluatedSuites: readonly string[];
    readonly results: Readonly<Record<string, unknown>>;
  }>;
}

describe("authoritative benchmark suite manifest & public hygiene", () => {
  const suitesJsonPath = path.join(repoRoot, "benchmarks", "suites.json");
  const benchReadmePath = path.join(repoRoot, "benchmarks", "README.md");
  const rootReadmePath = path.join(repoRoot, "README.md");

  it("registers the 4 core skydive-691-v1 suites totaling 691 items while supporting extensible additions", () => {
    const manifest = JSON.parse(
      readFileSync(suitesJsonPath, "utf8"),
    ) as SuiteManifest;

    expect(manifest.schemaVersion).toBe(1);
    const ids = manifest.suites.map((suite) => suite.id);
    expect(new Set(ids).size).toBe(ids.length);

    for (const suite of manifest.suites) {
      expect(suite.itemCount).toBeGreaterThan(0);
      expect(typeof suite.statistics.wilsonCi95).toBe("boolean");
      expect(typeof suite.statistics.pairedMcNemar).toBe("boolean");
      if (suite.runnerKind === "in-repo") {
        expect(suite.runnerHint).toBeTruthy();
        expect(existsSync(path.join(repoRoot, suite.runnerHint!))).toBe(true);
      }
    }

    const coreSuites = manifest.suites.filter(
      (suite) => suite.canonicalSet === "skydive-691-v1",
    );
    expect(coreSuites.map((s) => s.id)).toEqual([
      "skydive-capbench-v0.1",
      "osworld-g-full-564",
      "screenspot-pro-4k-97",
      "skydive-arena-13",
    ]);

    const coreTotalItems = coreSuites.reduce(
      (sum, suite) => sum + suite.itemCount,
      0,
    );
    expect(coreTotalItems).toBe(691);

    const osworld = coreSuites.find((s) => s.id === "osworld-g-full-564");
    expect(osworld?.statistics).toEqual({
      wilsonCi95: true,
      pairedMcNemar: true,
    });
    expect(osworld?.coordinateSanityCheck?.sampleIds).toEqual([
      "0FOB4CLBT2-0",
      "0FOB4CLBT2-1",
      "0FOB4CLBT2-2",
    ]);

    const screenspot = coreSuites.find((s) => s.id === "screenspot-pro-4k-97");
    expect(screenspot?.statistics).toEqual({
      wilsonCi95: true,
      pairedMcNemar: true,
    });

    const registeredIdSet = new Set(ids);
    const lingerV031 = manifest.referenceBaselines.find(
      (entry) => entry.agent === "Linger Skydive" && entry.release === "v0.3.1",
    );
    expect(lingerV031).toBeDefined();
    for (const baseline of manifest.referenceBaselines) {
      expect(baseline.evaluatedSuites.length).toBeGreaterThan(0);
      for (const suiteId of baseline.evaluatedSuites) {
        expect(registeredIdSet.has(suiteId)).toBe(true);
        expect(baseline.results[suiteId]).toBeDefined();
      }
    }
  });

  it("keeps public benchmark docs and README free of private LAN IPs, personal user paths, SSH targets, and internal links", () => {
    const files = [
      {
        name: "benchmarks/suites.json",
        text: readFileSync(suitesJsonPath, "utf8"),
      },
      {
        name: "benchmarks/README.md",
        text: readFileSync(benchReadmePath, "utf8"),
      },
      { name: "README.md", text: readFileSync(rootReadmePath, "utf8") },
      ...[
        "benchmarks/run-all.mjs",
        "benchmarks/run-all.d.mts",
        "benchmarks/shared/runtime-config.mjs",
        "benchmarks/shared/runtime-config.d.mts",
        "benchmarks/capbench/run.mjs",
        "benchmarks/capbench/tasks-v0.1.json",
        "benchmarks/grounding/run-live-uds.mjs",
      ].map((rel) => ({
        name: rel,
        text: readFileSync(path.join(repoRoot, rel), "utf8"),
      })),
    ];
    const forbiddenPatterns = [
      /\b192\.168\.\d+\.\d+\b/,
      /\b10\.\d+\.\d+\.\d+\b/,
      /\b172\.(?:1[6-9]|2\d|3[01])\.\d+\.\d+\b/,
      /\/Users\/[a-zA-Z0-9._-]+/,
      /[A-Za-z]:\\Users\\[A-Za-z0-9._-]+/,
      /\bssh\s+[a-zA-Z0-9._-]+@/,
      /\b[a-zA-Z0-9._-]+@[a-zA-Z0-9.-]+\.local\b/i,
      /lingerdeMacBook-Pro\.local/i,
      /feishu\.cn/i,
    ];
    for (const file of files) {
      for (const pattern of forbiddenPatterns) {
        expect(
          file.text,
          `${file.name} matched ${String(pattern)}`,
        ).not.toMatch(pattern);
      }
    }
  });
});
