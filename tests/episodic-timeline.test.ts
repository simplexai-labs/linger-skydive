import {
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";
import type { CapturedFrame } from "../packages/core/src/perception/temporal-frame-pipeline.js";
import {
  DEFAULT_TIMELINE_RETENTION_MS,
  EpisodicTimelineVault,
  isProtectedDesktopTarget,
} from "../packages/core/src/storage/episodic-timeline.js";

function makeFakeJpeg(size: number, seed: number): Uint8Array {
  const buf = new Uint8Array(Math.max(16, size));
  // Valid JPEG SOI + APP0 JFIF header (ff d8 ff e0 00 10 4a 46 49 46)
  buf[0] = 0xff;
  buf[1] = 0xd8;
  buf[2] = 0xff;
  buf[3] = 0xe0;
  buf[4] = 0x00;
  buf[5] = 0x10;
  buf[6] = 0x4a; // J
  buf[7] = 0x46; // F
  buf[8] = 0x49; // I
  buf[9] = 0x46; // F
  for (let i = 10; i < buf.length - 2; i++) {
    buf[i] = (seed + i * 31) & 0xff;
  }
  buf[buf.length - 2] = 0xff;
  buf[buf.length - 1] = 0xd9; // EOI
  return buf;
}

function makeFrame(
  seq: number,
  timestampMs: number,
  size = 128,
): CapturedFrame {
  return {
    seq,
    timestampMs,
    width: 1280,
    height: 720,
    mimeType: "image/jpeg",
    bytes: makeFakeJpeg(size, seq),
  };
}

function createTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  onTestFinished(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

describe("EpisodicTimelineVault persistence, encryption, and zero-plaintext invariant", () => {
  it("persists entries across close + reopen and produces a cross-restart startup digest without loading frames", () => {
    const dir = createTempDir("skydive-timeline-restart-");
    const t0 = Date.UTC(2026, 5, 10, 12, 0, 0);

    const vault1 = new EpisodicTimelineVault({
      storagePath: dir,
      now: () => t0,
    });
    vault1.recordUserInput("open quarterly budget", "typed", t0 + 1000);
    // Partial voice transcript MUST be omitted from startup digest
    vault1.recordUserInput("open quarter...", "voice_partial", t0 + 1500);
    vault1.recordActions(
      1,
      ["click 500 300"],
      "Clicked Budget sheet",
      t0 + 2000,
    );
    vault1.recordFrame(makeFrame(10, t0 + 2500, 256), "budget sheet opened");
    vault1.recordArbiterDecision(
      1,
      "done",
      "Opened the quarterly budget spreadsheet.",
      t0 + 3000,
    );
    vault1.recordProbe("ax_tree", "Found 42 controls", t0 + 3500);
    vault1.close();

    // Verify owner-only 0600 permissions on POSIX
    if (process.platform !== "win32") {
      const dbPath = path.join(dir, "episodic-timeline.sqlite3");
      const keyPath = `${dbPath}.key`;
      expect(statSync(dbPath).mode & 0o077).toBe(0);
      expect(statSync(keyPath).mode & 0o077).toBe(0);
    }

    // Reopen as a new session (simulating app restart)
    const vault2 = new EpisodicTimelineVault({
      storagePath: dir,
      now: () => t0 + 60_000,
    });
    onTestFinished(() => vault2.close());

    vault2.recordUserInput("export pdf summary", "voice", t0 + 61_000);
    vault2.recordArbiterDecision(
      2,
      "done",
      "Exported quarterly summary PDF.",
      t0 + 63_000,
    );

    const digest = vault2.buildStartupDigest({ maxTurns: 12, maxChars: 2400 });
    expect(digest).toContain("open quarterly budget");
    expect(digest).toContain("Opened the quarterly budget spreadsheet.");
    expect(digest).toContain("export pdf summary");
    expect(digest).toContain("Exported quarterly summary PDF.");
    expect(digest).not.toContain("open quarter...");

    // Cross-restart recall recovers full decrypted entries and frame bytes
    const recall = vault2.recallWindow({ seqRange: [10, 10] });
    expect(recall.totalMatchedFrames).toBe(1);
    expect(recall.frames).toHaveLength(1);
    expect(Buffer.from(recall.frames[0]!.bytes)).toEqual(
      Buffer.from(makeFakeJpeg(256, 10)),
    );

    // Respects maxChars cap strictly
    const shortDigest = vault2.buildStartupDigest({
      maxTurns: 12,
      maxChars: 90,
    });
    expect(shortDigest.length).toBeLessThanOrEqual(90);
    expect(shortDigest.length).toBeGreaterThan(0);
  });

  it("writes ZERO plaintext user text and ZERO raw JPEG magic bytes anywhere in the SQLite file on disk", () => {
    const dir = createTempDir("skydive-timeline-cipher-");
    const dbPath = path.join(dir, "timeline.sqlite3");
    const t0 = Date.UTC(2026, 5, 10, 14, 0, 0);

    const secretInput = "SUPER_SECRET_WIRE_TRANSFER_ACCOUNT_84920173";
    const secretAction = "type SECRET_PASSWORD_ALPHA_999";
    const secretDecision = "Completed confidential payroll approval";
    const secretLabel = "PRIVATE_TAX_RETURN_SCREENSHOT_2026";
    const secretProbe = "SECRET_PROBE_WINDOW_TITLE_XYZ";

    const vault = new EpisodicTimelineVault({ dbPath, now: () => t0 });
    vault.recordUserInput(secretInput, "typed", t0 + 100);
    vault.recordActions(
      1,
      [secretAction],
      "Typed secret credentials",
      t0 + 200,
    );
    vault.recordArbiterDecision(1, "done", secretDecision, t0 + 300);
    vault.recordProbe("window_probe", secretProbe, t0 + 400);

    const jpegBytes = makeFakeJpeg(2048, 42);
    // Embed a plaintext marker inside the fake JPEG too
    const jpegMarker = Buffer.from("RAW_JPEG_MARKER_UNENCRYPTED");
    jpegBytes.set(jpegMarker, 32);
    vault.recordFrame(
      {
        seq: 1,
        timestampMs: t0 + 500,
        width: 1920,
        height: 1080,
        mimeType: "image/jpeg",
        bytes: jpegBytes,
      },
      secretLabel,
    );
    vault.close();

    // Scan every SQLite artifact file (db, wal, shm) on disk
    const sqliteFiles = readdirSync(dir).filter(
      (name) => name.startsWith("timeline.sqlite3") && !name.endsWith(".key"),
    );
    expect(sqliteFiles.length).toBeGreaterThanOrEqual(1);

    const jpegSoiApp0 = Buffer.from([
      0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46,
    ]);
    const jpegThreeByteMagic = Buffer.from([0xff, 0xd8, 0xff]);

    for (const fileName of sqliteFiles) {
      const rawDiskBytes = readFileSync(path.join(dir, fileName));
      for (const secret of [
        secretInput,
        secretAction,
        secretDecision,
        secretLabel,
        secretProbe,
        "RAW_JPEG_MARKER_UNENCRYPTED",
      ]) {
        expect(rawDiskBytes.includes(Buffer.from(secret, "utf8"))).toBe(false);
      }
      expect(rawDiskBytes.includes(jpegSoiApp0)).toBe(false);
      expect(rawDiskBytes.includes(jpegThreeByteMagic)).toBe(false);
    }

    // Tampering with the key file MUST fail fast on reopen
    const keyPath = `${dbPath}.key`;
    const originalKey = readFileSync(keyPath);
    const badKey = Buffer.from(originalKey);
    badKey[0] = (badKey[0]! ^ 0xff) & 0xff;
    writeFileSync(keyPath, badKey, { mode: 0o600 });

    expect(() => new EpisodicTimelineVault({ dbPath })).toThrow();

    // Restore original key and verify exact decryption still works
    writeFileSync(keyPath, originalKey, { mode: 0o600 });
    const reopened = new EpisodicTimelineVault({ dbPath });
    onTestFinished(() => reopened.close());
    const recalled = reopened.recallWindow({});
    expect(recalled.frames).toHaveLength(1);
    expect(Buffer.from(recalled.frames[0]!.bytes)).toEqual(
      Buffer.from(jpegBytes),
    );
  });
});

describe("EpisodicTimelineVault pre-persist privacy redaction gate", () => {
  it("identifies protected macOS bundle IDs, Windows credential/password processes, and secure text fields", () => {
    expect(
      isProtectedDesktopTarget({ bundleId: "com.apple.keychainaccess" }),
    ).toBe(true);
    expect(
      isProtectedDesktopTarget({ bundleId: "COM.APPLE.SECURITYAGENT" }),
    ).toBe(true);
    expect(
      isProtectedDesktopTarget({ processName: "CredentialUIBroker.exe" }),
    ).toBe(true);
    expect(
      isProtectedDesktopTarget({
        processName: "C:\\Windows\\System32\\consent.exe",
      }),
    ).toBe(true);
    expect(isProtectedDesktopTarget({ processName: "LogonUI.exe" })).toBe(true);
    expect(isProtectedDesktopTarget({ processName: "1Password.exe" })).toBe(
      true,
    );
    expect(isProtectedDesktopTarget({ processName: "KeePass.exe" })).toBe(true);
    expect(isProtectedDesktopTarget({ processName: "Bitwarden.exe" })).toBe(
      true,
    );
    expect(isProtectedDesktopTarget({ hasSecureTextField: true })).toBe(true);

    expect(
      isProtectedDesktopTarget({
        bundleId: "com.apple.Safari",
        processName: "Safari",
        hasSecureTextField: false,
      }),
    ).toBe(false);
    expect(isProtectedDesktopTarget(undefined)).toBe(false);
  });

  it("refuses to persist image bytes for protected macOS, Windows, and secure-field frames", () => {
    const dir = createTempDir("skydive-timeline-redact-");
    const dbPath = path.join(dir, "redact.sqlite3");
    const t0 = Date.UTC(2026, 5, 10, 15, 0, 0);

    const vault = new EpisodicTimelineVault({ dbPath, now: () => t0 });
    onTestFinished(() => vault.close());

    const r1 = vault.recordFrame(makeFrame(1, t0 + 100, 512), "keychain", {
      bundleId: "com.apple.keychainaccess",
    });
    const r2 = vault.recordFrame(makeFrame(2, t0 + 200, 512), "uac prompt", {
      processName: "CredentialUIBroker.exe",
    });
    const r3 = vault.recordFrame(makeFrame(3, t0 + 300, 512), "password box", {
      bundleId: "com.apple.Safari",
      hasSecureTextField: true,
    });

    for (const res of [r1, r2, r3]) {
      expect(res.redacted).toBe(true);
      expect(res.byteCount).toBe(0);
    }

    // Zero image blobs stored in SQLite
    expect(vault.getStats()).toEqual({
      entryCount: 3,
      blobCount: 0,
      totalBlobBytes: 0,
    });

    const recall = vault.recallWindow({});
    expect(recall.totalMatchedEntries).toBe(3);
    expect(recall.totalMatchedFrames).toBe(0);
    expect(recall.frames).toHaveLength(0);
    for (const entry of recall.entries) {
      expect(entry.redacted).toBe(true);
      expect(entry.byteCount).toBe(0);
      expect(entry.details.kind).toBe("frame");
      if (entry.details.kind === "frame") {
        expect(entry.details.redacted).toBe(true);
        expect(entry.details.byteCount).toBe(0);
      }
    }
  });
});

describe("EpisodicTimelineVault recallWindow queries and evenly sampled frames", () => {
  it("supports time ranges (ISO, YYYY-MM-DD HH:MM:SS, HH:MM:SS, today, yesterday), lastSeconds, entryRange, and seqRange", () => {
    // Use local-time base so HH:MM:SS / today / yesterday match deterministically
    const base = new Date(2026, 5, 15, 10, 30, 0, 0).getTime();
    const yesterdayTs = new Date(2026, 5, 14, 16, 0, 0, 0).getTime();
    const todayEarlyTs = new Date(2026, 5, 15, 9, 15, 0, 0).getTime();
    const todayMidTs = new Date(2026, 5, 15, 10, 29, 30, 0).getTime();
    const todayLateTs = new Date(2026, 5, 15, 10, 29, 55, 0).getTime();

    const vault = new EpisodicTimelineVault({ now: () => base });
    onTestFinished(() => vault.close());

    const id1 = vault.recordUserInput("yesterday task", "typed", yesterdayTs);
    const id2 = vault.recordFrame(
      makeFrame(101, todayEarlyTs),
      "morning screen",
    ).entryId;
    const id3 = vault.recordUserInput("mid task", "typed", todayMidTs);
    const id4 = vault.recordFrame(
      makeFrame(102, todayLateTs),
      "latest screen",
    ).entryId;

    // yesterday
    const yest = vault.recallWindow({
      start: "yesterday",
      end: "yesterday",
      nowMs: base,
    });
    expect(yest.entries.map((e) => e.id)).toEqual([id1]);

    // today
    const today = vault.recallWindow({
      start: "today",
      end: "today",
      nowMs: base,
    });
    expect(today.entries.map((e) => e.id)).toEqual([id2, id3, id4]);

    // HH:MM:SS
    const hms = vault.recallWindow({
      start: "10:29:00",
      end: "10:29:45",
      nowMs: base,
    });
    expect(hms.entries.map((e) => e.id)).toEqual([id3]);

    // YYYY-MM-DD HH:MM:SS
    const ymdHms = vault.recallWindow({
      start: "2026-06-15 09:00:00",
      end: "2026-06-15 09:30:00",
      nowMs: base,
    });
    expect(ymdHms.entries.map((e) => e.id)).toEqual([id2]);

    // ISO
    const iso = vault.recallWindow({
      start: new Date(todayMidTs).toISOString(),
      end: new Date(todayLateTs).toISOString(),
    });
    expect(iso.entries.map((e) => e.id)).toEqual([id3, id4]);

    // lastSeconds
    const recent = vault.recallWindow({ lastSeconds: 45, nowMs: base });
    expect(recent.entries.map((e) => e.id)).toEqual([id3, id4]);

    // entryRange
    const byEntry = vault.recallWindow({ entryRange: [id2, id3] });
    expect(byEntry.entries.map((e) => e.id)).toEqual([id2, id3]);

    // seqRange
    const bySeq = vault.recallWindow({ seqRange: [101, 102] });
    expect(bySeq.entries.map((e) => e.seq)).toEqual([101, 102]);
    expect(bySeq.frames.map((f) => f.seq)).toEqual([101, 102]);
  });

  it("supports multi-token keyword AND search with OR fallback and automatic neighboring screenshot expansion", () => {
    const t0 = Date.UTC(2026, 5, 15, 12, 0, 0);
    const vault = new EpisodicTimelineVault({ now: () => t0 });
    onTestFinished(() => vault.close());

    vault.recordFrame(makeFrame(1, t0 + 1000), "desktop before invoice");
    vault.recordUserInput("download invoice for acme corp", "typed", t0 + 2000);
    vault.recordFrame(makeFrame(2, t0 + 3000), "invoice downloaded");

    // Unrelated episode far later
    vault.recordFrame(makeFrame(3, t0 + 120_000), "music player idle");
    vault.recordUserInput("play jazz playlist", "voice", t0 + 121_000);
    vault.recordFrame(makeFrame(4, t0 + 122_000), "jazz playing");

    // Multi-token AND match -> matches entry 2 AND auto-expands to neighbor frames 1 & 2
    const andResult = vault.recallWindow({ keyword: "invoice acme" });
    expect(andResult.entries.map((e) => e.kind)).toEqual([
      "frame",
      "user_input",
      "frame",
    ]);
    expect(andResult.frames.map((f) => f.seq)).toEqual([1, 2]);
    expect(andResult.formatText(500)).toContain(
      "download invoice for acme corp",
    );

    // Multi-token OR fallback when no single entry matches all tokens
    const orResult = vault.recallWindow({ keyword: "acme jazz" });
    expect(orResult.entries.some((e) => e.summary.includes("acme"))).toBe(true);
    expect(orResult.entries.some((e) => e.summary.includes("jazz"))).toBe(true);
    expect(orResult.frames.map((f) => f.seq)).toEqual([1, 2, 3, 4]);
  });

  it("evenly samples decrypted frames up to maxImages", () => {
    const t0 = Date.UTC(2026, 5, 15, 13, 0, 0);
    const vault = new EpisodicTimelineVault({ now: () => t0 });
    onTestFinished(() => vault.close());

    for (let seq = 1; seq <= 10; seq++) {
      vault.recordFrame(makeFrame(seq, t0 + seq * 1000, 64), `step-${seq}`);
    }

    const recalled = vault.recallWindow({ maxImages: 4 });
    expect(recalled.totalMatchedFrames).toBe(10);
    expect(recalled.frames).toHaveLength(4);
    // Evenly sampled indices over 0..9 for 4 items: 0, 3, 6, 9 -> seqs 1, 4, 7, 10
    expect(recalled.frames.map((f) => f.seq)).toEqual([1, 4, 7, 10]);
    for (const frame of recalled.frames) {
      expect(Buffer.from(frame.bytes)).toEqual(
        Buffer.from(makeFakeJpeg(64, frame.seq)),
      );
    }
  });
});

describe("EpisodicTimelineVault retention (72h TTL), byte cap, and clearAll", () => {
  it("prunes entries and cascading blobs older than the 72h TTL", () => {
    const t0 = Date.UTC(2026, 5, 1, 0, 0, 0);
    let now = t0;
    const vault = new EpisodicTimelineVault({ now: () => now });
    onTestFinished(() => vault.close());

    vault.recordUserInput("expired prompt", "typed", t0);
    vault.recordFrame(makeFrame(1, t0 + 1000, 200), "expired frame");

    const recentTs = t0 + 48 * 60 * 60 * 1000; // +48h
    vault.recordUserInput("recent prompt", "typed", recentTs);
    vault.recordFrame(makeFrame(2, recentTs + 1000, 200), "recent frame");

    // Advance to t0 + 72h + 2s: first two entries expired, last two within 72h
    now = t0 + DEFAULT_TIMELINE_RETENTION_MS + 2000;
    const pruned = vault.pruneExpired();

    expect(pruned.expiredEntriesDeleted).toBe(2);
    expect(pruned.remainingBlobBytes).toBe(200);
    expect(vault.getStats()).toEqual({
      entryCount: 2,
      blobCount: 1,
      totalBlobBytes: 200,
    });

    const recall = vault.recallWindow({});
    expect(recall.frames.map((f) => f.seq)).toEqual([2]);
  });

  it("enforces maxTotalBlobBytes by evicting oldest blobs first and supports clearAll()", () => {
    const t0 = Date.UTC(2026, 5, 1, 0, 0, 0);
    const vault = new EpisodicTimelineVault({
      maxTotalBlobBytes: 500,
      now: () => t0,
    });
    onTestFinished(() => vault.close());

    // Record four 200-byte frames (800 bytes total > 500-byte cap)
    for (let seq = 1; seq <= 4; seq++) {
      vault.recordFrame(makeFrame(seq, t0 + seq * 1000, 200), `frame-${seq}`);
    }

    // Oldest two blobs (seq 1, seq 2) must be evicted; newest two (seq 3, seq 4) kept (400 <= 500)
    expect(vault.getStats().blobCount).toBe(2);
    expect(vault.getStats().totalBlobBytes).toBe(400);

    const recall = vault.recallWindow({ maxImages: 10 });
    expect(recall.frames.map((f) => f.seq)).toEqual([3, 4]);

    // pruneExpired is idempotent after automatic eviction
    const pruneResult = vault.pruneExpired(t0 + 10_000);
    expect(pruneResult.remainingBlobBytes).toBe(400);

    // clearAll wipes everything
    vault.clearAll();
    expect(vault.getStats()).toEqual({
      entryCount: 0,
      blobCount: 0,
      totalBlobBytes: 0,
    });
  });
});
