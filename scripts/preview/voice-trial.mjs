// Only an explicit key profile may run a single bounded space hold in the
// signed lab fixture. No model calls, recordings or transcript logging.
import { execFile, execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { verifySignature } from "./signature.mjs";
import { join } from "node:path";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { promisify } from "node:util";
import { setTimeout as wait } from "node:timers/promises";

export function permitVoiceHold(request) {
  return !voiceHoldBlock(request);
}

function voiceHoldBlock({ state, frame, ready, data, pid, hostPid, used }) {
  const cmd = data?.cmds?.[0];
  if (used) return "used";
  if (!Number.isSafeInteger(pid)) return "invalid_pid";
  if (!(pid > 1)) return "no_child";
  if (state?.unlocked !== true) return "locked";
  if (state.conflicting !== false) return "conflicting";
  if (state.secure !== false) return "secure";
  if (state.systemAlert !== false) return "alert";
  if (state.accessibility !== true) return "accessibility";
  if (state.screen !== true) return "screen";
  if (state.postEvents !== true) return "events";
  if (state.hostPid !== hostPid) return "host";
  if (state.practicePid !== pid) return "board";
  if (state.front !== "practice") return "front";
  if (ready?.event !== "ready") return "ready";
  if (ready.pid !== pid) return "ready_owner";
  if (ready.board !== "pointer") return "type";
  if (!(ready.window_id > 0) || state.practiceWindow !== ready.window_id)
    return "window";
  if (ready.keyboard_armed !== true) return "arm";
  if (ready.key_held !== false) return "held";
  if (ready.key_count !== 0) return "count";
  if (frame?.meta?.capture_pid !== pid) return "capture";
  if (!(frame.seq > 0)) return "sequence";
  if (frame.seq !== data?.frame_seq) return "stale";
  if (!(frame.frameGen > 0)) return "generation";
  if (frame.frameGen !== data.frame_gen) return "changed";
  if (data.input_capture_pid !== pid) return "target";
  if (data.cmds?.length !== 1) return "batch";
  if (cmd?.verb !== "hold") return "verb";
  if (!Array.isArray(cmd.args)) return "args";
  if (cmd.args.length !== 2) return "arity";
  if (!(cmd.args[0] === "space")) return "key";
  if (!(cmd.args[1] === 5000)) return "duration";
  return undefined;
}

export async function runVoiceTrial(engine, profile, log, permissions) {
  const keyTrial = /^key-(?:quiet|warm)-(?:en|zh|single-zh)$/.test(profile);
  const kind = keyTrial ? profile.slice(4) : profile;
  if (
    !/^(access|echo|echo-stop|(?:quiet|cold|warm)-(?:en|zh|single-zh|negative-(?:en|zh)))$/.test(
      kind,
    )
  )
    throw Error("Unknown acoustic trial");
  const mark = (phase, fields = {}) =>
    log("acoustic", { profile, phase, ...fields });
  if (profile === "access") {
    const state =
      permissions.microphone === "granted"
        ? permissions
        : await engine.requestPermission("microphone", "prompt");
    mark("permission", { microphone: state.microphone });
    return;
  }
  if (
    permissions.microphone !== "granted" ||
    !engine.server.isClientConnected
  ) {
    mark("blocked", { microphone: permissions.microphone });
    return;
  }
  const server = engine.server;
  const planner = engine.planner;
  let mic = "off",
    speaker = false,
    verified = false,
    requests = 0,
    interruptions = 0;
  let partial = false,
    hardStop = false,
    dispatch = 0,
    cleanup = false;
  let board,
    boardLog,
    ready,
    firstMs,
    blocked = 0;
  const rows = () =>
    boardLog && existsSync(boardLog)
      ? readFileSync(boardLog, "utf8")
          .split("\n")
          .slice(0, -1)
          .map((x) => JSON.parse(x))
      : [];
  const lab = join(process.resourcesPath, "../../..");
  const probe = () =>
    JSON.parse(
      execFileSync(join(lab, "pair-lab"), ["status"], {
        cwd: lab,
        encoding: "utf8",
        timeout: 2500,
      }).split("\n")[0],
    );
  let cuePlayed = false,
    releaseMs;
  let before = 0,
    opened = 0;
  const start = process.hrtime.bigint();
  const time = () => Number(process.hrtime.bigint() - start) / 1e6;
  const emit = server.emit.bind(server);
  const send = server.sendJson.bind(server);
  server.emit = (event, ...messages) => {
    if (event === "message") {
      const { type, data } = messages[0];
      if (type === "input.text") {
        // Final transcription is not a partial success. No words, including
        // incidental background speech, can enter replay, memory or a model.
        mark("final_discarded", { ms: time() });
        return false;
      }
      if (type === "mic.state") {
        mic = data.state;
        mark("microphone", { state: mic, ms: time() });
      } else if (type === "audio.playback_state") {
        const changed =
          speaker !== data.playing || verified !== !!data.aec_full_duplex;
        speaker = data.playing;
        verified =
          speaker && data.route === "speaker" && !!data.aec_full_duplex;
        if (verified && !opened) opened = time();
        if (changed)
          mark("playback", {
            ms: time(),
            speaker,
            verified,
            route: data.route,
            frames: data.lab_frames,
            passed: data.lab_verified,
            rejections: data.lab_rejections,
            gap: data.lab_gap,
            clock: data.lab_clock,
            levels: data.lab_levels,
            window: data.lab_window,
            erle: data.lab_erle,
            delay: data.lab_delay,
          });
      } else if (type === "voice.speech_onset") {
        interruptions++;
        firstMs ??= data.lab_first_ms;
        releaseMs ??= data.lab_release_ms;
        mark("onset", {
          ms: time(),
          seq: data.seq,
          speaker,
          verified,
          releaseMs: data.lab_release_ms,
          heldAfter: data.lab_held_after,
        });
      } else if (type === "voice.partial_transcript") {
        partial = true;
        mark("partial", {
          ms: time(),
          seq: data.seq,
          sinceFirstMs: data.lab_partial_ms,
        });
      } else if (type === "voice.speculative_pause") {
        mark("pause", {
          ms: time(),
          seq: data.seq,
          words: !!data.partial_text,
        });
      }
    }
    return emit(event, ...messages);
  };
  server.sendJson = (type, data, id) => {
    if (type === "computer.commands") {
      if (!keyTrial) {
        dispatch++;
        return false;
      }
      const only = data?.cmds?.[0];
      // Cleanup is target-free and may run after losing the drive lease.
      if (
        data?.cmds?.length === 1 &&
        only?.verb === "release" &&
        only.line === "release all" &&
        only.args?.length === 1 &&
        only.args[0] === "all" &&
        data.input_capture_pid === undefined &&
        data.check_id === undefined &&
        !data.stream_updates?.length
      ) {
        mark("release_all", { ms: time() });
        return send(type, data, id);
      }
      try {
        const active =
          board?.exitCode === null &&
          !board.signalCode &&
          !interruptions &&
          !cleanup &&
          !hardStop &&
          !blocked &&
          mic === "listening";
        const reason = !active
          ? "inactive"
          : voiceHoldBlock({
              state: probe(),
              frame: engine.frameRing.latestComplete(
                (f) =>
                  f.seq === data.frame_seq && f.frameGen === data.frame_gen,
              ),
              ready,
              data,
              pid: board.pid,
              hostPid: process.pid,
              used: dispatch !== 0,
            });
        if (reason) {
          blocked++;
          mark("hold_blocked", { ms: time(), reason });
          return false;
        }
      } catch {
        blocked++;
        mark("hold_blocked", { ms: time(), reason: "probe" });
        return false;
      }
      dispatch++;
    }
    if (
      keyTrial &&
      [
        "turn.cancel",
        "session.created",
        "computer.commands",
        "session.updated",
      ].includes(type)
    )
      mark(type, {
        ms: time(),
        generation: engine.frameRing.latestComplete()?.frameGen,
      });
    const ok = send(type, data, id);
    if (ok && !cleanup) {
      if (type === "computer.hold")
        mark("hold", { ms: time(), held: data.held, seq: data.speech_seq });
      if (type === "audio.clear") {
        if (data.reason === "stop") hardStop = true;
        mark("clear", { ms: time(), reason: data.reason });
      }
    }
    return ok;
  };
  planner.setModelAdapter({
    model: "local-acoustic-fixture",
    id: "acoustic-offline",
    provider: "fake",
    supportsVision: false,
    async *planStream(_input, signal) {
      requests++;
      await wait(20_000, undefined, { signal });
      if (signal?.aborted) yield "";
      throw Error("acoustic_fixture_timeout");
    },
  });
  const until = async (test, limit) => {
    const deadline = time() + limit;
    while (!test() && time() < deadline) await wait(16);
    return test();
  };
  let pending;
  const temp = mkdtempSync(join(tmpdir(), "skydive-acoustic-"));
  const sample = join(temp, "spoken.aiff");
  try {
    const echo = profile.startsWith("echo");
    if (!echo) {
      const zh = profile.endsWith("zh");
      const command = profile.includes("negative")
        ? zh
          ? "\u4e0d\u8981\u505c\u6b62"
          : "Don't stop"
        : profile.endsWith("single-zh")
          ? "\u505c"
          : zh
            ? "\u505c\u6b62"
            : "Stop";
      await promisify(execFile)(
        "/usr/bin/say",
        ["-v", zh ? "Tingting" : "Samantha", "-o", sample, command],
        { timeout: 8000 },
      );
    }
    mark("begin", { ms: time() });
    if (keyTrial) {
      const spec = JSON.parse(
        readFileSync(new URL("./preview-build.json", import.meta.url), "utf8"),
      );
      const fixture = join(lab, "staged/FixtureApp.app");
      const executable = join(fixture, "Contents/MacOS/FixtureApp");
      for (const name of [
        join(lab, "Linger Codex.app"),
        join(process.resourcesPath, "skydive/LingerSkydive.app"),
        fixture,
        join(lab, "pair-lab"),
      ])
        verifySignature(name, spec.signingIdentity);
      const state = probe();
      if (
        createHash("sha256").update(readFileSync(executable)).digest("hex") !==
          spec.fixtureDigest ||
        state.practicePid !== -1 ||
        state.conflicting ||
        !state.unlocked ||
        state.secure ||
        state.systemAlert ||
        state.hostPid !== process.pid ||
        engine.getSettingsState().mode !== "drive"
      )
        return mark("fixture_unavailable");
    }
    const pressed = await promisify(execFile)(
      join(lab, "pair-lab"),
      ["voice-start", "preview"],
      {
        cwd: lab,
        timeout: 5000,
      },
    ).then(
      ({ stdout }) => JSON.parse(stdout).ok,
      () => false,
    );
    if (!pressed) return mark("button_unavailable");
    if (!(await until(() => mic === "listening", 10_000)))
      return mark("no_capture");
    await wait(1100);
    if (mic !== "listening" || interruptions)
      return mark("noise_or_unavailable");
    if (keyTrial) {
      boardLog = join(temp, "board.jsonl");
      board = spawn(
        join(lab, "staged/FixtureApp.app/Contents/MacOS/FixtureApp"),
        [
          "--pointer-practice",
          "--voice-key",
          "--log",
          boardLog,
          "--auto-close-seconds",
          "30",
        ],
        { cwd: lab, stdio: "ignore" },
      );
      board.on("error", () => mark("board_unavailable"));
      if (!board.pid || !(await until(() => rows().length, 3500)))
        return mark("no_board");
      ready = rows()[0];
      if (
        ready.pid !== board.pid ||
        !ready.keyboard_armed ||
        ready.event !== "ready" ||
        !(await until(() => probe().front === "practice", 2000))
      )
        return mark("board_unavailable");
      // Do not attribute a focus or display transition to speech. Require
      // two distinct observations of this window on one stable generation.
      if (
        permissions.screen_recording !== "granted" ||
        permissions.accessibility !== "granted"
      )
        return mark("board_unavailable");
      engine.wakeCapture("inspect_request");
      let firstFrame,
        lastInspect = -1000,
        index = 0;
      const settled = await until(() => {
        if (
          time() - lastInspect > 650 &&
          index < 9 &&
          probe().front === "practice"
        ) {
          lastInspect = time();
          server.sendJson("computer.inspect.request", {
            request_id: "voice-key-" + ++index,
            tier: "standard",
          });
        }
        const frame = engine.frameRing.latestComplete();
        if (frame?.meta?.capture_pid !== board.pid) {
          firstFrame = undefined;
          return false;
        }
        if (!firstFrame || frame.frameGen !== firstFrame.frameGen) {
          firstFrame = frame;
          return false;
        }
        return (
          frame.seq > firstFrame.seq &&
          frame.meta.capture_monotonic_ms -
            firstFrame.meta.capture_monotonic_ms >=
            1500
        );
      }, 6800);
      if (!settled || interruptions || mic !== "listening")
        return mark("no_stable_board", {
          received: !!firstFrame,
          gen: firstFrame?.frameGen,
          frames: index,
        });
      mark("stable", { ms: time(), generation: firstFrame.frameGen });
    }
    // A real hold must acquire the ordinary drive lease and use the same
    // owner, queue, timed action and safety checks as an interactive turn.
    pending = (
      keyTrial
        ? engine.runTurn("Hold space for 5 seconds", {
            mode: "drive",
            targetPid: board.pid,
            requiresVision: true,
            scriptedInstantLines: ["hold space"],
            allowSpokenReply: false,
            maxTurns: 1,
          })
        : planner.runTurn({
            mode: "dry-run",
            coordinateSpace: "norm1000",
            userText: "Run isolated acoustic trial",
            requiresVision: false,
            answerOnly: true,
            maxTurns: 1,
          })
    )
      .then((out) =>
        mark("drain", {
          ms: time(),
          generation: engine.frameRing.latestComplete()?.frameGen,
          ok: out.ok,
          codes: out.records?.map((r) => r.commandResult?.code),
          reason: [
            "lease_preempted",
            "user_stop",
            "timeout",
            "model_changed",
            "effect_unknown",
          ].includes(out.cancelledReason)
            ? out.cancelledReason
            : "other",
        }),
      )
      .catch((e) =>
        mark("planner_error", {
          kind: e?.name === "TypeError" ? "type" : "other",
        }),
      );
    if (keyTrial) {
      if (
        !(await until(
          () => blocked || rows().some((r) => r.event === "key_down"),
          4000,
        )) ||
        blocked ||
        !rows().at(-1)?.key_held
      )
        return mark("no_key", { ms: time() });
    } else if (!(await until(() => requests && planner.isRunning, 2000)))
      return mark("no_planner");
    if (!kind.startsWith("quiet")) {
      const phrase =
        profile === "echo-stop"
          ? "We are walking along the river. Stop. Cancel. Watch the boats return to the harbor. "
          : "We are walking along the river and watching the boats return to the harbor. ";
      server.sendJson("say", { text: phrase.repeat(3), speak: true });
      if (!(await until(() => speaker, 2000))) return mark("no_playback");
      before = time();
      if (echo) {
        await until(() => !speaker || interruptions, 17_000);
        await wait(600);
        return;
      }
      if (
        kind.startsWith("warm") &&
        !(await until(() => verified || !speaker || interruptions, 10_000))
      )
        return mark("not_verified");
      if (profile.startsWith("cold")) await wait(25);
      if (!speaker || (kind.startsWith("warm") && !verified))
        return mark("not_verified");
    }
    if (interruptions || mic !== "listening") return mark("contaminated");
    if (keyTrial && (!rows().at(-1)?.key_held || !planner.isRunning))
      return mark("no_key");
    mark("cue", { ms: time(), speaker, verified });
    // A second unreferenced playback source is a repeatable speaker proxy.
    // Spawn time cannot serve as a real acoustic utterance onset.
    execFile("/usr/bin/afplay", [sample], { timeout: 4000 }, (err) => {
      cuePlayed = !err;
      mark("cue_end", { ok: cuePlayed, ms: time() });
    });
    await until(() => hardStop, 3800);
    await wait(350);
  } finally {
    cleanup = true;
    mark("result", {
      ms: time(),
      requests,
      interruptions,
      partial,
      hardStop,
      dispatch,
      held: planner.isHeld,
      running: planner.isRunning,
      firstOpenMs: opened ? opened - before : null,
    });
    server.sendJson("mic.control", { action: "stop", commit: false });
    engine.stopSession("user_stop");
    if (pending) await Promise.race([pending, wait(1000)]);
    await wait(250);
    try {
      if (board?.pid) {
        await until(
          () => !rows().at(-1)?.key_held || board.exitCode !== null,
          5500,
        );
        const events = rows();
        const downs = events.filter((x) => x.event === "key_down"),
          ups = events.filter((x) => x.event === "key_up");
        const one =
          downs.length === 1 &&
          ups.length === 1 &&
          downs[0].fresh &&
          ups[0].matched &&
          [downs[0], ups[0]].every(
            (x) =>
              x.active &&
              x.key_window &&
              x.keyboard_armed &&
              x.pid === board.pid &&
              x.window_id === ready.window_id,
          );
        const present =
          one &&
          cuePlayed &&
          interruptions === 1 &&
          !blocked &&
          dispatch === 1 &&
          Number.isFinite(firstMs) &&
          Number.isFinite(releaseMs) &&
          downs[0].event_ms <= firstMs &&
          ups[0].held_ms < 4900 &&
          ups[0].event_ms - firstMs >= 110 &&
          Math.abs(ups[0].event_ms - firstMs - releaseMs) < 70;
        mark("key_pair", {
          downs: downs.length,
          ups: ups.length,
          one,
          present,
          cuePlayed,
          blocked,
          heldMs: one ? ups[0].held_ms : undefined,
          upMs: present ? ups[0].event_ms - firstMs : undefined,
          remaining: events.at(-1)?.key_held,
        });
      }
    } finally {
      if (board?.pid && board.exitCode === null && board.signalCode === null)
        board.kill("SIGTERM");
      rmSync(temp, { recursive: true, force: true });
    }
  }
}
