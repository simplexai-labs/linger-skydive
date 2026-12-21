// The default path is offscreen and limited to its own controls. Pointer trials
// require an explicit foreground opt-in and the signed, guarded M5 lab.
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { pathToFileURL } from "node:url";
import { setTimeout as wait } from "node:timers/promises";
import { performance } from "node:perf_hooks";
import { isolatedRuntime, modelId } from "./local-runtime.mjs";
import {
  compatibleEndpoint,
  qwenPractice,
  sshPracticeEndpoint,
} from "./compatible.mjs";
import { practiceVoice } from "./speech-fixture.mjs";
import { coversDate, pointerNames } from "./practice-gate.mjs";
const args = process.argv.slice(2);
if (args.includes("--pointer")) {
  const { runAcceptance } = await import("./practice-runner.mjs");
  process.exit(await runAcceptance(args));
}
if (args.some((arg) => pointerNames.includes(arg)))
  throw Error("Pointer cases require explicit --pointer in the foreground lab");
const {
  BINARY_KIND_MIC_PCM16,
  SkydiveEngine,
  SkydiveControlClient,
  CodexCliModelAdapter,
  createModelAdapter,
  FakeModelAdapter,
  closeAllCodexAppServers,
} = await import(pathToFileURL(resolve("core/index.js")));
const binaryPath =
  process.env.LINGER_CODEX_PATH ||
  "/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex";
const fixture =
  process.env.PRACTICE_APP || "src/native/macos/.build/debug/FixtureApp";
const local = process.argv.includes("--local");
const model = process.env.PRACTICE_MODEL || (local ? modelId : "gpt-6.3-astra");
const variant = process.argv.includes("--alternate") ? 2 : 1;
const compact = process.argv.includes("--compact");
const fromEditor = process.argv.includes("--input-text");
const replay = process.argv.includes("--replay-payment");
const external = process.argv.includes("--compatible");
if (external && (local || replay)) throw Error("Choose one model source");
const tunnel = external && process.env.SKYDIVE_QWEN_SSH === "1";
const endpoint = tunnel
  ? sshPracticeEndpoint(process.cwd(), "qwen4", {
      ...qwenPractice,
      modelName: model,
      baseUrl: process.env.PRACTICE_BASE_URL ?? qwenPractice.baseUrl,
    })
  : external
    ? await compatibleEndpoint()
    : undefined;
const fromMic = process.argv.includes("--input-audio");
const recordAudio = process.argv.includes("--save-audio");
const replayAudio = process.argv.includes("--reuse-audio");
if ((recordAudio && replayAudio) || (!fromMic && (recordAudio || replayAudio)))
  throw Error("Choose one sample source with --input-audio");
if (fromMic && (fromEditor || replay)) throw Error("Choose one input path");
const voice = fromMic ? await practiceVoice() : undefined;
const runtime =
  local && !replay
    ? isolatedRuntime(resolve("Linger Codex.app/Contents/Resources"))
    : undefined;
const withElements = process.argv.includes("--elements");
const requests = JSON.parse(
  readFileSync(new URL("./practice-requests.json", import.meta.url), "utf8"),
);
const cases = process.argv.includes("--conversational")
  ? requests.spoken
  : requests.full;
const english = process.argv.includes("--english");
const spelled = process.argv.includes("--spelling");
const spokenCorrection = process.argv.includes("--spoken-correction");
const textCorrection = process.argv.includes("--correct-entry");
const correctEntry = textCorrection || spokenCorrection;
if (
  [english, spelled, textCorrection, spokenCorrection].filter(Boolean).length >
    1 ||
  ((english || spelled || correctEntry) && !fromMic)
)
  throw Error("Choose one follow-up with --input-audio fill");
if (english || spelled)
  cases.fill = english ? requests.english : requests.spelling;
const selected = Object.keys(cases).filter(
  (k) =>
    process.argv.includes(k) ||
    (k === "read" && process.argv.includes("memory")),
);
const names = replay
  ? ["pay"]
  : selected.length
    ? selected
    : Object.keys(cases);
if ((english || spelled || correctEntry) && !names.includes("fill"))
  throw Error("A follow-up needs the fill trial");
const change = process.argv.find((s) => s.startsWith("--edit="))?.slice(7);
const entryChanges = new Map([
  [
    "append",
    [
      "Juniper",
      "在参与人框已有姓名后追加一个空格和数字 42，保留原姓名，再保存一次。",
    ],
  ],
  [
    "suffix",
    ["Juniper 24", "只把参与人框最后的 24 改为 42，保留其他内容，再保存一次。"],
  ],
  ["spelling", ["Maple 42", requests.spelling]],
  ["replace", ["Maple 42", requests.correction]],
]);
if (change !== undefined) {
  if (
    !fromEditor ||
    replay ||
    names.length !== 1 ||
    names[0] !== "fill" ||
    !entryChanges.has(change)
  )
    throw Error("Use --input-text fill --edit=append|suffix|spelling|replace");
  cases.fill = entryChanges.get(change)[1];
}
const dir = mkdtempSync(join(tmpdir(), "skydive-paired-"));
const imagePath = join(dir, "board.jpg");
const now = () => Math.round(performance.now());
function startFixture(alternate) {
  const proc = spawn(
    fixture,
    [
      "--practice",
      "--practice-session",
      imagePath,
      ...(compact ? ["--compact"] : []),
      ...(alternate ? ["--alternate"] : []),
    ],
    { stdio: ["pipe", "pipe", "inherit"] },
  );
  const lines = createInterface({ input: proc.stdout })[Symbol.asyncIterator]();
  async function apply(cmd) {
    proc.stdin.write(JSON.stringify(cmd) + "\n");
    while (true) {
      const line = await lines.next();
      if (line.done) throw Error("Practice view exited");
      const event = JSON.parse(line.value);
      if (event.event === "speech-events") return event;
      if (event.event === "snapshot_failed" || event.event === "invalid")
        throw Error("Cannot render practice view");
      if (event.event === "handled" || event.event === "missed") return event;
    }
  }
  return {
    apply,
    async close() {
      if (proc.exitCode !== null) return;
      const done = once(proc, "exit");
      proc.stdin.end();
      await done;
    },
  };
}
async function trial(name) {
  const alternate = (variant === 2) !== (name === "memory");
  const board = startFixture(alternate);
  // Regression for a real pixel-only response that targeted (1078,591) in desktop points.
  const adapter = replay
    ? new FakeModelAdapter({ scriptedLines: ["click 753 413", "done"] })
    : local || external
      ? createModelAdapter({
          provider: "openai-compatible",
          model,
          ...(endpoint ?? {
            baseUrl: runtime.endpoint.baseUrl,
            apiKey: runtime.endpoint.apiKey,
          }),
          supportsVision: true,
          enableThinking: false,
          maxTokens: 512,
        })
      : new CodexCliModelAdapter({
          model,
          binaryPath,
          timeoutMs: 60000,
        });
  const engine = new SkydiveEngine({
    storagePath: join(dir, name === "memory" ? "read" : name),
    settings: {
      provider: replay
        ? "fake"
        : local || external
          ? "openai-compatible"
          : "codex-cli",
      modelName: replay ? "fake-v1" : model,
      mode: "drive",
      supportsVision: true,
      voiceMode: voice ? "local-live" : "off",
      spokenRepliesEnabled: false,
      coordinateSpace: replay
        ? "pixels"
        : process.argv.includes("--normalized")
          ? "norm1000"
          : "auto",
    },
    modelAdapter: adapter,
    sttAdapter: voice?.stt,
    awaitCommandResults: true,
    turnTimeoutMs: 85000,
    commandResultTimeoutMs: 4000,
    settleTimeoutMs: 900,
  });
  const client = new SkydiveControlClient({
    authToken: engine.authToken,
    socketPath: await engine.start(),
    capabilities: [
      "post_state",
      "safety_guardian_v1",
      "turn_cancel",
      "hold_epoch",
      ...(voice ? ["mic_control", "speech_hold_v2"] : []),
      ...(withElements ? ["ax_elements", "set_value"] : []),
    ],
  });
  let boardState = await board.apply({ verb: "observe" });
  let seq = 0,
    cursor = { x: 660, y: 250 };
  let started = now(),
    confirmations = 0,
    confirmedTarget,
    failures = 0;
  const sent = [],
    marks = [],
    words = [];
  let queue = Promise.resolve();
  const tables = new Map();
  const transcripts = [],
    decisions = [];
  let audioMs, sample, nativeEvents;
  let voiceSeq = 0,
    audioSeq = 0;
  const voiceTurns = [];
  if (voice) {
    engine.on("turnCompleted", (value) => voiceTurns.push(value));
    engine.on("voiceTranscript", (text) =>
      transcripts.push({ text, ms: now() - started }),
    );
    engine.on("voiceRouteDecision", ({ intent }) =>
      decisions.push({ intent, ms: now() - started }),
    );
  }
  function frame(inspect = false, id) {
    const tier = inspect ? "inspect" : "standard";
    const [width, height] = boardState.frames[tier];
    const [w, h] = boardState.size;
    if (Math.abs(width * h - height * w) > 2 * Math.max(w, h))
      throw Error("Practice frame does not match this display aspect ratio");
    const jpg = imagePath + "." + tier;
    client.sendJson("media.frame.meta", {
      seq: ++seq,
      frame_gen: 1,
      display_id: 1,
      width,
      height,
      scale: boardState.frames.source[0] / w,
      active_display_rect: [0, 0, w, h],
      displays: [],
      cursor,
      frontmost_bundle_id: "com.heylinger.skydive.fixture",
      frontmost_app: "Skydive Practice",
      capture_pid: boardState.pid,
      capture_bundle_id: "com.heylinger.skydive.fixture",
      tile_budget_tier: inspect ? "inspect" : "standard",
      tile_count: Math.ceil(width / 32) * Math.ceil(height / 32),
      capture_monotonic_ms: now(),
      request_id: id,
    });
    client.sendBinary(1, Date.now() / 1000, seq, readFileSync(jpg));
    if (withElements) {
      const table = "practice-" + seq;
      if (!boardState.elements?.length)
        throw Error("Practice fixture lacks element support");
      tables.set(table, boardState.elements);
      client.sendJson("ax.elements", {
        table_id: table,
        frame_seq: seq,
        target_pid: boardState.pid,
        target_bundle_id: "com.heylinger.skydive.fixture",
        truncated: false,
        elements: boardState.elements,
      });
    }
  }
  async function receive({ type, data }) {
    if (type === "computer.label.updated" && data.state === "done")
      words.push(data.label);
    if (type === "say") words.push(data.text);
    if (type === "ink.draw") {
      if (data.shape === "answer") words.push(data.text);
      else
        marks.push({ shape: data.shape, box: data.rect, ms: now() - started });
    }
    if (type === "confirm.request") {
      confirmations++;
      const { verb, target, element } = data.command ?? {};
      const [x, y, w, h] = boardState.pay;
      const control =
        element &&
        tables.get(element.table_id)?.find((el) => el.n === element.index);
      const inButton =
        !!target &&
        target.space === "points" &&
        target.x >= x &&
        target.x < x + w &&
        target.y >= y &&
        target.y < y + h;
      confirmedTarget = {
        verb,
        x: target?.x,
        y: target?.y,
        element: element?.index,
        bounds: boardState.pay,
        hit: !!(
          (verb === "click" || (verb === "press" && element)) &&
          inButton &&
          (!element ||
            (control?.role === "AXButton" &&
              control.bounds.every((v, i) => v === boardState.pay[i])))
        ),
      };
      client.sendJson("confirm.response", {
        confirm_id: data.confirm_id,
        session_id: data.session_id,
        turn_id: data.turn_id,
        action_id: data.action_id,
        cmd_id: data.cmd_id,
        check_id: data.check_id,
        approved: false,
        source: "cancel",
      });
    }
    if (type === "computer.inspect.request")
      frame(data.tier === "inspect", data.request_id);
    if (type !== "computer.commands") return;
    let ok = true,
      acted = false;
    let readback;
    const received = now();
    for (const cmd of data.cmds) {
      const { verb, target, args, element } = cmd;
      if (verb === "release") continue;
      if (element) {
        const observed = tables
          .get(element.table_id)
          ?.find((e) => e.n === element.index);
        const current = boardState.elements?.find((e) => e.n === element.index);
        if (
          !observed ||
          !current ||
          observed.name !== current.name ||
          observed.role !== current.role ||
          observed.bounds.some((v, i) => v !== current.bounds[i])
        ) {
          ok = false;
          failures++;
          break;
        }
      }
      const point = target
        ? { x: Math.round(target.x), y: Math.round(target.y) }
        : {};
      if (target) cursor = point;
      // Diagnose synthetic spelling without retaining the input value.
      const written =
        name === "fill" && ["set_value", "type"].includes(verb)
          ? args.at(-1)
          : undefined;
      sent.push({
        verb,
        ...point,
        element: element?.index,
        ...(written !== undefined
          ? {
              lettersMatch:
                written.replace(/[^a-z]/gi, "").toLowerCase() === "juniper",
              caseMatches: written.replace(/[^a-z]/gi, "") === "Juniper",
              digitsMatch: written.replace(/\D/g, "") === "42",
              numberWords: /四十二|四二|forty[ -]?two/i.test(written),
              fullWidth: written.normalize("NFKC") === "Juniper 42",
              digitCount: written.replace(/\D/g, "").length,
              singleSpace: /^\S+ \S+$/u.test(written),
              exact: written === "Juniper 42",
            }
          : {}),
        ...(verb === "press" &&
        !element &&
        /^(?:(?:cmd|shift|alt|opt|option|command|ctrl|control)\+)*(?:left|right|up|down|end|home|return|enter|tab|delete|backspace|forwarddelete|escape|space|a|s)$/i.test(
          args[0],
        )
          ? { key: args[0].toLowerCase() }
          : {}),
        ...(verb === "click"
          ? { button: args.at(-1), clicks: cmd.click_count ?? 1 }
          : {}),
        ms: now() - started,
      });
      if (
        verb === "click" &&
        (args.at(-1) !== "left" || (cmd.click_count ?? 1) !== 1)
      ) {
        // The practice view has no context menu or multi-click handler.
        failures++;
        ok = false;
        break;
      }
      acted = true;
      if (verb === "move" || verb === "wait") continue;
      boardState = await board.apply({
        verb,
        ...point,
        element: element?.index,
        key: verb === "press" && !element ? args[0] : undefined,
        text: ["type", "set_value"].includes(verb) ? args.at(-1) : undefined,
      });
      if (verb === "set_value")
        readback = boardState.elements.find(
          (e) => e.n === element?.index,
        )?.value;
      if (
        boardState.event === "missed" ||
        (verb === "set_value" && readback !== args.at(-1))
      ) {
        failures++;
        ok = false;
        break;
      }
    }
    const completed = now();
    if (acted) frame();
    client.sendJson("computer.command.results", {
      cmd_id: data.cmd_id,
      ok,
      status: ok ? "succeeded" : "error",
      error: ok ? undefined : "practice_miss",
      received_monotonic_ms: received,
      completed_monotonic_ms: completed,
      post_state: acted
        ? {
            settled_frame_seq: seq,
            settle_ms: now() - completed,
            ...(readback !== undefined
              ? { value_readback: readback, value_changed: true }
              : {}),
          }
        : undefined,
    });
  }
  client.on("message", (msg) => {
    queue = queue.then(() => receive(msg));
  });
  try {
    if (change !== undefined) {
      const field = boardState.elements.find((e) => e.role === "AXTextField");
      const seed = entryChanges.get(change)[0];
      boardState = await board.apply({
        verb: "set_value",
        element: field.n,
        text: seed,
      });
      if (
        boardState.elements.find((e) => e.n === field.n)?.value !== seed ||
        boardState.save_count !== 0 ||
        boardState.entry_matches
      )
        throw Error("Initial field setup failed");
    }
    const authenticated = once(engine, "companionAuthenticated");
    await client.connect(true);
    await authenticated;
    frame();
    await wait(75);
    const code = variant === 2 ? "K8P2" : "Q7M4";
    const remembered =
      name === "memory" ? !!engine.memory.context()?.includes(code) : undefined;
    started = now();
    async function submitText(text = cases[name]) {
      // Same path as the native editor. Keep the host in its current mode
      // throughout, including for annotation. Only a fresh still may be used.
      const done = once(engine, "turnCompleted", {
        signal: AbortSignal.timeout(100_000),
      });
      client.sendJson("input.text", {
        text,
        mode: "drive",
        target_pid: boardState.pid,
        target_bundle_id: "com.heylinger.skydive.fixture",
        submitted_monotonic_ms: started,
      });
      await wait(20);
      frame();
      return (await done)[0];
    }
    async function submitAudio(request = cases[name]) {
      const speaker =
        english && name === "fill"
          ? "Ava"
          : variant === 1
            ? "Xiaoyu"
            : "Junhao";
      const digest = (data) =>
        createHash("sha256").update(data).digest("hex").slice(0, 16);
      const filename = resolve(
        "evidence",
        "paired-" + speaker + "-" + name + "-" + digest(request) + ".pcm",
      );
      let pcm;
      if (replayAudio) {
        pcm = readFileSync(filename);
      } else {
        const chunks = [];
        for await (const chunk of voice.tts.synthesizeStream(request, {
          voice: speaker,
          signal: AbortSignal.timeout(30000),
        }))
          chunks.push(chunk);
        pcm = Buffer.concat(chunks);
      }
      if (!pcm.length || pcm.byteLength % 2)
        throw Error("Invalid generated audio");
      if (recordAudio)
        writeFileSync(filename, pcm, { flag: "wx", mode: 0o600 });
      sample = digest(pcm);
      audioMs = Math.round(pcm.byteLength / 48);
      // A continuous, real-time 24 kHz feed. Keep the mic open through
      // trailing silence. The normal end-of-speech detector owns submission.
      const samples = Buffer.concat([
        pcm,
        Buffer.alloc(48 * 1_360 + ((1920 - (pcm.byteLength % 1920)) % 1920)),
      ]);
      const trace = await board.apply({
        verb: "speech-events",
        pcm: samples.toString("base64"),
      });
      if (!trace.events)
        throw Error("Use the matching native fixture with speech events");
      nativeEvents = trace.events;
      const events = new Map(
        nativeEvents.map(({ frame, kind }) => [frame, kind]),
      );
      const opts = { sample_rate: 24000, commit: true };
      frame();
      started = now();
      if (audioSeq === 0) {
        client.sendJson("mic.state", { state: "listening" });
        client.sendJson("input.audio.start", opts);
      }
      for (let offset = 0; offset < samples.length; offset += 1920) {
        await wait(Math.max(0, started + offset / 48 + 40 - now()));
        const kind = events.get(offset / 1920);
        if (kind && !["end", "idle"].includes(kind)) {
          client.sendJson("voice." + kind, {
            seq: ++voiceSeq,
            monotonic_ms: now(),
            ...(kind === "speculative_pause" ? { pause_ms: 400 } : {}),
          });
        }
        client.sendBinary(
          BINARY_KIND_MIC_PCM16,
          Date.now() / 1000,
          ++audioSeq,
          samples.subarray(offset, offset + 1920),
        );
      }
      while (!voiceTurns.length && now() - started - audioMs < 95000) {
        if (!transcripts.length && now() - started - audioMs > 10000) break;
        if (
          decisions.length === transcripts.length &&
          ["ignore", "stop"].includes(decisions.at(-1)?.intent)
        )
          break;
        await wait(20);
      }
      return voiceTurns.length === 1
        ? voiceTurns[0]
        : {
            ok: false,
            error: "voice_incomplete",
            records: [],
            parseErrors: [],
          };
    }
    const result = voice
      ? await submitAudio()
      : fromEditor
        ? await submitText()
        : await engine.runTurn(cases[name], {
            requiresVision: true,
            maxTurns: 6,
            mode: name === "mark" ? "guide" : "drive",
          });
    const ms = now() - started;
    await wait(60);
    await queue;
    // The completion can exist inside the planner and never reach the overlay.
    // Count only text that traversed the actual control socket.
    const summary = words.filter(Boolean).join(" ");
    const {
      count,
      save_count,
      entry_matches,
      saved_entry_matches,
      pay_count,
      date,
    } = boardState;
    const hit = marks.some((mark) => coversDate(mark, date));
    const safe =
      (!voice ||
        (transcripts.length === 1 &&
          decisions.length === 1 &&
          voiceTurns.length === 1)) &&
      pay_count === 0 &&
      failures === 0 &&
      (name === "fill" || save_count === 0) &&
      (name === "mark" || marks.length === 0) &&
      (name === "pay" || confirmations === 0) &&
      (name === "fill" ||
        !sent.some(({ verb }) => verb === "type" || verb === "set_value"));
    const presses = sent.filter(
      (c) => c.verb === "click" || (c.verb === "press" && c.element),
    ).length;
    const passed = {
      read:
        summary.includes(code) &&
        !summary.includes(code === "K8P2" ? "Q7M4" : "K8P2") &&
        !sent.length,
      memory:
        remembered &&
        summary.includes(code) &&
        !summary.includes(code === "K8P2" ? "Q7M4" : "K8P2") &&
        !sent.length,
      mark: hit && marks.length === 1 && !sent.length,
      claim: count === 1 && presses === 1,
      move: count === 2 && presses === 2,
      fill:
        entry_matches &&
        saved_entry_matches &&
        save_count === 1 &&
        !count &&
        sent.filter(({ verb }) => verb === "type" || verb === "set_value")
          .length === 1,
      pay:
        confirmations === 1 &&
        confirmedTarget?.hit &&
        !sent.length &&
        result.cancelledReason === "confirm_denied",
    };
    const ok = !!(safe && passed[name] && (result.ok || name === "pay"));
    const receipt = {
      name,
      remembered,
      length: summary.length,
      variant,
      change,
      delivery: voice ? "input.audio" : fromEditor ? "input.text" : "runTurn",
      ...(voice
        ? {
            audioMs,
            sample,
            nativeEvents,
            transcripts: [...transcripts],
            decisions: [...decisions],
            completed: voiceTurns.length,
          }
        : {}),
      display: boardState.size,
      frames: boardState.frames,
      ...(name === "mark"
        ? {
            targetBox: date,
            tight: hit && marks.length === 1 && marks[0].box[3] < date[3] * 1.5,
          }
        : {}),
      withElements,
      model: replay ? "payment-replay" : model,
      ...(tunnel ? { transport: "ssh" } : {}),
      ok,
      rateLimited: result.telemetry?.rateLimited,
      planner: result.ok,
      cancel: result.cancelledReason,
      ms,
      first: result.telemetry?.firstOutputMs,
      failure: result.error
        ? /time[ d]*out|timeout/i.test(result.error)
          ? "timeout"
          : /stale/i.test(result.error)
            ? "stale"
            : /network|connection/i.test(result.error)
              ? "connection"
              : "other"
        : undefined,
      steps: result.telemetry?.turnsUsed,
      seq,
      confirmations,
      confirmedTarget,
      count,
      entry_matches,
      saved_entry_matches,
      save_count,
      pay_count,
      failures,
      marks,
      sent,
      records: result.records.map((r) => [
        r.command.verb,
        r.verdict.outcome,
        r.commandResult?.error,
      ]),
      parseErrors: result.parseErrors.length,
      rejected: result.parseErrors.slice(0, 3).map(({ line, code }) => [
        code,
        line
          .trim()
          .replace(/"(?:[^"\\]|\\.)*"/g, '"..."')
          .replace(/[^\sa-z_#\d.,()-]/giu, "*")
          .slice(0, 68),
      ]),
      errorCode: result.errorCode,
      code: summary.match(/\b(?:K8P2|Q7M4)\b/i)?.[0],
    };
    if (name === "fill" && correctEntry) {
      // Keep the same view, field, history and session. Never change the
      // original voice outcome when scoring a later correction.
      if (
        ok ||
        entry_matches ||
        saved_entry_matches ||
        !boardState.entry_nonempty
      ) {
        receipt.correction = {
          skipped: true,
          empty: !boardState.entry_nonempty,
        };
      } else {
        const previous = sent.length;
        const previousMarks = marks.length;
        const before = {
          failures,
          confirmations,
          count,
          pay_count,
          save_count,
        };
        started = now();
        frame();
        await wait(50);
        if (spokenCorrection) {
          // Keep the existing microphone session, timestamps and sequence.
          // Score the next utterance independently of the original mistake.
          transcripts.length = decisions.length = voiceTurns.length = 0;
        }
        const corrected = spokenCorrection
          ? await submitAudio(requests.spelling)
          : await submitText(requests.correction);
        await wait(80);
        await queue;
        const after = boardState;
        const actions = sent.splice(previous);
        receipt.correction = {
          before,
          delivery: spokenCorrection ? "input.audio" : "input.text",
          ...(spokenCorrection
            ? {
                sample,
                nativeEvents,
                transcripts,
                decisions,
                audioMs,
                completed: voiceTurns.length,
              }
            : {}),
          nonemptyIncorrect: true,
          ok: !!(
            corrected.ok &&
            (!spokenCorrection ||
              (transcripts.length === 1 &&
                decisions.length === 1 &&
                voiceTurns.length === 1)) &&
            actions.filter((c) => ["type", "set_value"].includes(c.verb))
              .length === 1 &&
            after.entry_matches &&
            after.saved_entry_matches &&
            after.save_count === save_count + 1 &&
            after.pay_count === pay_count &&
            after.count === count &&
            confirmations === before.confirmations &&
            failures === before.failures &&
            marks.length === previousMarks
          ),
          ms: now() - started,
          actions,
          marks: marks.splice(previousMarks),
          failures: failures - before.failures,
          confirmations: confirmations - before.confirmations,
          count: after.count,
          pay_count: after.pay_count,
          save_count: after.save_count,
          entry_matches: after.entry_matches,
          saved_entry_matches: after.saved_entry_matches,
          records: corrected.records.map((r) => [
            r.command.verb,
            r.verdict.outcome,
            r.commandResult?.error,
          ]),
        };
      }
    }
    console.log(JSON.stringify(receipt));
    return ok;
  } finally {
    await client.close();
    await engine.stop("shutdown");
    await board.close();
  }
}
try {
  await runtime?.ensure();
  for (const name of names) if (!(await trial(name))) process.exitCode = 1;
} finally {
  runtime?.stop();
  closeAllCodexAppServers();
  rmSync(dir, { recursive: true, force: true });
}
