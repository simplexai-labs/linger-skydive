import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, realpathSync, chmodSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { once } from "node:events";
import { serveTerra, terraPracticeClient } from "./terra-practice.mjs";

const text = { type: "text", text: "Add two numbers" };
const base = {
  model: "gpt-6.1-terra",
  effort: "low",
  instructions: "test",
  inputItems: [text],
};
async function lab(t, upstream) {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), "trial-"));
  const server = serveTerra(dir, upstream);
  t.after(async () => {
    await new Promise((resolve) => {
      server.close(resolve);
      server.closeAllConnections();
    });
    rmSync(dir, { recursive: true, force: true });
  });
  await once(server, "listening");
  const socket = join(dir, "terra.sock");
  chmodSync(socket, 0o600);
  return { client: terraPracticeClient(dir), dir, socket };
}

test("Only pinned low-effort inputs cross the lab socket. No paths or other tools.", async (t) => {
  let calls = 0;
  const { client, dir, socket } = await lab(t, {
    async *runTurn(input) {
      calls++;
      assert.equal(input.model, base.model);
      assert.equal(input.effort, "low");
      assert.equal(input.textThreadId, undefined);
      assert.deepEqual(input.inputItems, [
        { type: "image", url: "data:image/jpeg;base64,/9j/2Q==" },
        { ...text, text_elements: [] },
      ]);
      assert.equal(input.tools, undefined);
      input.onRateLimited();
      input.onProviderRetry();
      input.onUsage({ inputTokens: 33, outputTokens: 7 });
      yield "done";
      yield " OK";
    },
  });
  const msg = {
    ...base,
    tools: ["bad"],
    inputItems: [
      { type: "image", url: "data:image/jpeg;base64,/9j/2Q==", path: "denied" },
      text,
    ],
  };
  const events = [];
  const pieces = await Array.fromAsync(
    client.runTurn({
      ...msg,
      onRateLimited: () => events.push(1),
      onProviderRetry: () => events.push(2),
      onUsage: (u) => events.push(u),
    }),
  );
  assert.deepEqual(pieces, ["done", " OK"]);
  assert.deepEqual(events, [1, 2, { inputTokens: 33, outputTokens: 7 }]);
  for (const change of [
    { model: "auto" },
    { effort: "high" },
    { textThreadId: "forged" },
    { inputItems: [{ type: "image", url: "file:///tmp/unrelated" }, text] },
    { inputItems: [{ type: "localImage", path: "elsewhere" }, text] },
  ]) {
    await assert.rejects(
      Array.fromAsync(client.runTurn({ ...msg, ...change })),
      /invalid_terra_trial/,
    );
  }
  assert.equal(calls, 1);
  chmodSync(socket, 0o640);
  await assert.rejects(
    Array.fromAsync(client.runTurn(msg)),
    /invalid_terra_trial/,
  );
  chmodSync(socket, 0o600);
  chmodSync(dir, 0o750);
  assert.throws(() => terraPracticeClient(dir), /invalid_terra_trial/);
});
test(
  "An interrupted text trial cancels only its own no-tools thread",
  { timeout: 4000 },
  async (t) => {
    const ended = Promise.withResolvers();
    const { client } = await lab(t, {
      async startThread(p, isolated) {
        assert.equal(isolated, true);
        return "no-tools";
      },
      async *runTurn(p, signal) {
        assert.equal(p.textThreadId, "no-tools");
        yield "one";
        if (!signal.aborted) await once(signal, "abort");
      },
      releaseThread(id) {
        ended.resolve(id);
      },
    });
    const id = await client.startThread(base, true);
    for await (const piece of client.runTurn({ ...base, textThreadId: id })) {
      assert.equal(piece, "one");
      break;
    }
    assert.equal(await ended.promise, "no-tools");
    client.releaseThread(id);
    await assert.rejects(
      Array.fromAsync(client.runTurn({ ...base, textThreadId: id })),
      /invalid_terra_trial/,
    );
  },
);

test(
  "Cancellation discards already buffered command lines",
  { timeout: 4000 },
  async (t) => {
    const { client } = await lab(t, {
      async *runTurn() {
        yield "wait 1";
        yield "click 4 8";
      },
    });
    const controller = new AbortController();
    const iterator = client.runTurn(base, controller.signal);
    assert.equal((await iterator.next()).value, "wait 1");
    controller.abort();
    assert.equal((await iterator.next()).done, true);
  },
);
