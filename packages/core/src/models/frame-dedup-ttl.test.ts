import { describe, expect, it } from "vitest";
import type { ChatWireMessage } from "../context/prefix-ledger.js";
import {
  computeFrameBlobKey,
  DEFAULT_FRAME_DEDUP_MAX_BYTES,
  DEFAULT_FRAME_DEDUP_MAX_ENTRIES,
  DEFAULT_FRAME_DEDUP_TTL_MS,
  FrameDedupClient,
  LINGER_BLOB_PREFIX,
} from "./frame-dedup.js";

function makeImageMsg(dataUrl: string): ChatWireMessage[] {
  return [
    {
      role: "user",
      content: [
        { type: "text", text: "frame" },
        { type: "image_url", image_url: { url: dataUrl } },
      ],
    },
  ];
}

function makeFakeDataUrl(tag: string, totalLen = 64): string {
  const prefix = `data:image/jpeg;base64,${tag}_`;
  const padLen = Math.max(0, totalLen - prefix.length);
  return prefix + "A".repeat(padLen);
}

describe("FrameDedupClient sliding TTL, maxBytes, and maxEntries eviction", () => {
  it("exposes M0A-1 safety limit defaults (24 MiB, 128 entries, 105s sliding TTL)", () => {
    expect(DEFAULT_FRAME_DEDUP_MAX_BYTES).toBe(24 * 1024 * 1024);
    expect(DEFAULT_FRAME_DEDUP_MAX_ENTRIES).toBe(128);
    expect(DEFAULT_FRAME_DEDUP_TTL_MS).toBe(105_000);
  });

  it("expires keys after sliding ttlMs and refreshes TTL on both uploadedKeys and reusedKeys hits", () => {
    let now = 1_000_000;
    const client = new FrameDedupClient({
      ttlMs: 105_000,
      nowMs: () => now,
    });

    const imgA = makeFakeDataUrl("A", 128);
    const imgB = makeFakeDataUrl("B", 128);
    const keyA = computeFrameBlobKey(imgA);
    const keyB = computeFrameBlobKey(imgB);

    const first = client.compressMessages(makeImageMsg(imgA));
    expect(first.uploadedKeys).toEqual([keyA]);
    client.confirmUploaded(first.uploadedKeys);
    expect(client.hasKey(keyA)).toBe(true);

    // Confirm B at t + 50_000
    now += 50_000;
    const second = client.compressMessages(makeImageMsg(imgB));
    expect(second.uploadedKeys).toEqual([keyB]);
    client.confirmUploaded(second.uploadedKeys);

    // Reuse A at t + 80_000 -> refreshes A's sliding TTL to expire at t + 185_000
    now += 30_000;
    const hitA = client.compressMessages(makeImageMsg(imgA));
    expect(hitA.reusedKeys).toEqual([keyA]);
    expect(hitA.uploadedKeys).toEqual([]);

    // At t + 160_000 (110s after B confirmed, 80s after A reused):
    // B MUST be expired and re-inlined, while A MUST still be reused!
    now += 80_000;
    expect(client.hasKey(keyB)).toBe(false);
    expect(client.hasKey(keyA)).toBe(true);

    const check = client.compressMessages([
      ...makeImageMsg(imgA),
      ...makeImageMsg(imgB),
    ]);
    expect(check.reusedKeys).toEqual([keyA]);
    expect(check.uploadedKeys).toEqual([keyB]);

    // Advance past A's refreshed TTL (t + 185_000 + 80_000 > 105_000 since check)
    now += 105_000;
    expect(client.hasKey(keyA)).toBe(false);
    expect(client.confirmedCount).toBe(0);
    expect(client.confirmedBytes).toBe(0);

    const afterExpire = client.compressMessages(makeImageMsg(imgA));
    expect(afterExpire.uploadedKeys).toEqual([keyA]);
    expect(afterExpire.reusedKeys).toEqual([]);
  });

  it("evicts oldest LRU entries when exceeding maxEntries and re-inlines evicted keys", () => {
    let now = 10_000;
    const client = new FrameDedupClient({
      maxEntries: 3,
      nowMs: () => now,
    });

    const imgs = ["1", "2", "3", "4"].map((id) => makeFakeDataUrl(id, 100));
    const keys = imgs.map((u) => computeFrameBlobKey(u));

    for (const img of imgs.slice(0, 3)) {
      now += 10;
      const res = client.compressMessages(makeImageMsg(img));
      client.confirmUploaded(res.uploadedKeys);
    }
    expect(client.confirmedCount).toBe(3);

    // Touch key[0] via cache hit so key[1] becomes the LRU entry.
    now += 10;
    const hit0 = client.compressMessages(makeImageMsg(imgs[0]!));
    expect(hit0.reusedKeys).toEqual([keys[0]]);

    // Confirming img[3] must evict key[1] (LRU), keeping key[0], key[2], key[3].
    now += 10;
    const up3 = client.compressMessages(makeImageMsg(imgs[3]!));
    client.confirmUploaded(up3.uploadedKeys);

    expect(client.confirmedCount).toBe(3);
    expect(client.hasKey(keys[0]!)).toBe(true);
    expect(client.hasKey(keys[1]!)).toBe(false);
    expect(client.hasKey(keys[2]!)).toBe(true);
    expect(client.hasKey(keys[3]!)).toBe(true);

    // Sending img[1] again automatically re-inlines it with blob_key.
    const reinlined = client.compressMessages(makeImageMsg(imgs[1]!));
    expect(reinlined.uploadedKeys).toEqual([keys[1]]);
    expect(reinlined.reusedKeys).toEqual([]);
    const parts = reinlined.messages[0]?.content;
    expect(Array.isArray(parts)).toBe(true);
    if (Array.isArray(parts) && parts[1]?.type === "image_url") {
      expect(parts[1].image_url.url).toBe(imgs[1]);
      expect(parts[1].image_url.blob_key).toBe(keys[1]);
    }
  });

  it("evicts oldest entries when exceeding maxBytes (counting ASCII url.length) and never caches oversized frames", () => {
    let now = 5_000;
    const client = new FrameDedupClient({
      maxBytes: 250,
      maxEntries: 128,
      nowMs: () => now,
    });

    const imgA = makeFakeDataUrl("A", 100);
    const imgB = makeFakeDataUrl("B", 100);
    const imgC = makeFakeDataUrl("C", 100);
    const imgHuge = makeFakeDataUrl("HUGE", 300);

    const keyA = computeFrameBlobKey(imgA);
    const keyB = computeFrameBlobKey(imgB);
    const keyC = computeFrameBlobKey(imgC);
    const keyHuge = computeFrameBlobKey(imgHuge);

    client.recordConfirmed(keyA, imgA.length);
    now += 10;
    client.recordConfirmed(keyB, imgB.length);
    expect(client.confirmedBytes).toBe(200);
    expect(client.confirmedCount).toBe(2);

    // Refresh A so B is LRU, then confirm C (100 bytes -> 300 > 250, must evict B).
    now += 10;
    const hitA = client.compressMessages(makeImageMsg(imgA));
    expect(hitA.reusedKeys).toEqual([keyA]);

    now += 10;
    const compC = client.compressMessages(makeImageMsg(imgC));
    client.confirmUploaded(compC.uploadedKeys);

    expect(client.confirmedBytes).toBe(200);
    expect(client.hasKey(keyA)).toBe(true);
    expect(client.hasKey(keyB)).toBe(false);
    expect(client.hasKey(keyC)).toBe(true);

    // Single frame larger than maxBytes cannot be cached (must remain inline).
    expect(client.recordConfirmed(keyHuge, imgHuge.length)).toBe(false);
    expect(client.hasKey(keyHuge)).toBe(false);
    expect(client.confirmedBytes).toBe(200);

    // Valid keys still use linger-blob:// while evicted keyB is re-inlined.
    const mixed = client.compressMessages([
      ...makeImageMsg(imgA),
      ...makeImageMsg(imgB),
    ]);
    expect(mixed.reusedKeys).toEqual([keyA]);
    expect(mixed.uploadedKeys).toEqual([keyB]);
    const partA = mixed.messages[0]?.content;
    if (Array.isArray(partA) && partA[1]?.type === "image_url") {
      expect(partA[1].image_url.url).toBe(`${LINGER_BLOB_PREFIX}${keyA}`);
    }
  });
});
