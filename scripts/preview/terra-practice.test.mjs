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
      input.onUsage({ inputTokens: 33, outputTokens: 7, cachedInputTokens: 0 });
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
  assert.deepEqual(events, [
    1,
    2,
    { inputTokens: 33, outputTokens: 7, cachedInputTokens: 0 },
  ]);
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
test("A thread restart forwards one bounded history prefix before the frame and optional crop", async (t) => {
  const image = { type: "image", url: "data:image/jpeg;base64,/9j/2Q==" };
  const prefix = { type: "text", text: "Earlier actions" };
  const observed = [];
  const { client } = await lab(t, {
    async *runTurn(input) {
      observed.push(input.inputItems);
      yield "done";
    },
  });
  const submit = (inputItems) =>
    Array.fromAsync(client.runTurn({ ...base, inputItems }));
  for (const images of [[], [image], [image, image]]) {
    assert.deepEqual(
      await submit([{ ...prefix, path: "excluded" }, ...images, text]),
      ["done"],
    );
    assert.deepEqual(observed.at(-1), [
      { ...prefix, text_elements: [] },
      ...images,
      { ...text, text_elements: [] },
    ]);
  }
  for (const rejected of [
    [prefix, prefix, text],
    [image, prefix, text],
    [prefix, image, image, image, text],
    [{ ...prefix, text: "x".repeat(512 * 1024) }, text],
    [prefix, { type: "localImage", path: "excluded" }, text],
  ]) {
    await assert.rejects(submit(rejected), /invalid_terra_trial/);
  }
  assert.equal(observed.length, 3);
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

test("Terra command streams accept visual turns, retain the task and release the private thread", async (t) => {
  const image = { type: "image", url: "data:image/jpeg;base64,/9j/2Q==" };
  const started = [],
    turns = [],
    released = [];
  const { client } = await lab(t, {
    async startThread(input, commands) {
      assert.equal(commands, true);
      assert.equal(input.instructions, base.instructions);
      assert.equal(input.effort, "low");
      assert.equal(input.tools, undefined);
      started.push(input.model);
      return "pinned-" + started.length;
    },
    async *runTurn(input) {
      assert.equal(input.instructions, base.instructions);
      assert.deepEqual(input.inputItems.slice(0, -1), [image]);
      turns.push(input.textThreadId);
      yield "done";
    },
    releaseThread(id) {
      released.push(id);
    },
  });
  const submit = (key) =>
    Array.fromAsync(
      client.runTurn({
        ...base,
        textThreadId: key,
        instructions: "unused generic prompt for tool-backed mode",
        inputItems: [image, text],
      }),
    );
  const key = await client.startThread(base, true);
  try {
    assert.deepEqual(await submit(key), ["done"]);
    assert.deepEqual(await submit(key), ["done"]);
    await assert.rejects(
      Array.fromAsync(
        client.runTurn({
          ...base,
          textThreadId: key,
          inputItems: [{ type: "localImage", path: "private" }, text],
        }),
      ),
      /invalid_terra_trial/,
    );
    assert.deepEqual(turns, ["pinned-1", "pinned-1"]);
  } finally {
    client.releaseThread(key);
  }
  await assert.rejects(submit(key), /invalid_terra_trial/);
  const next = await client.startThread(base, true);
  try {
    await submit(next);
  } finally {
    client.releaseThread(next);
  }
  assert.deepEqual(turns, ["pinned-1", "pinned-1", "pinned-2"]);
  for (let i = 0; i < 40 && released.length < 2; i++)
    await new Promise((resolve) => setTimeout(resolve, 5));
  assert.deepEqual(released.sort(), ["pinned-1", "pinned-2"]);
});
