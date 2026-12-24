// Live acceptance only. All desktop interaction goes through paired-ui.swift.
import { execFile, spawn, spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  appendFileSync,
  existsSync,
  fstatSync,
  mkdirSync,
  openSync,
  closeSync,
  constants,
  unlinkSync,
  writeFileSync,
  readdirSync,
  readFileSync,
  readSync,
  realpathSync,
  statSync,
} from "node:fs";
import { homedir } from "node:os";
import { liveWindow, needsWindowCheck } from "./live-trial.mjs";
import { join, resolve } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import {
  previewFiles,
  requireSigningIdentity,
  verifySignature,
} from "./signature.mjs";
import {
  GateFailure,
  pointerNames,
  practiceCase,
  replyNames,
  requireGate,
  reviewShown,
  scoreCase,
  observeLive,
  selectCases,
  soakIntervalMs,
  practiceWindowMismatch,
  validateReady,
  validateSummary,
} from "./practice-gate.mjs";

const digest = (data) => createHash("sha256").update(data).digest("hex");
const fileDigest = (path) => digest(readFileSync(path));
const engineDigest = (dir) =>
  digest(
    JSON.stringify(
      readdirSync(dir, { recursive: true })
        .filter((name) => name.endsWith(".js"))
        .sort()
        .map((name) => [name, fileDigest(join(dir, name))]),
    ),
  );
const failure = (err) =>
  err instanceof GateFailure ? err.message : "lab_io_error";
function lines(value) {
  // Ignore an unterminated final record while the owner is still writing it.
  return value
    .split("\n")
    .slice(0, -1)
    .map((line) => JSON.parse(line));
}
const readLog = (path) =>
  existsSync(path) ? lines(readFileSync(path, "utf8")) : [];

// The capture log grows throughout the same session. Do not repeatedly
// parse earlier turns or the incomplete line preceding this byte offset.
export function readPracticeTail(path, offset) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const size = fstatSync(fd).size;
    requireGate(
      Number.isSafeInteger(offset) && offset >= 0 && size >= offset,
      "log_replaced",
    );
    const start = Math.max(0, offset - 1);
    const buf = Buffer.alloc(size - start);
    let n = 0;
    while (n < buf.length) {
      const read = readSync(fd, buf, n, buf.length - n, start + n);
      requireGate(read > 0, "log_replaced");
      n += read;
    }
    const skip = offset === 0 ? 0 : buf.indexOf(10) + 1;
    if (offset !== 0 && !skip) return [];
    return lines(buf.subarray(skip).toString("utf8")).filter((r) =>
      r.event.startsWith("practice."),
    );
  } finally {
    closeSync(fd);
  }
}

function verifyInstallation(lab, signer) {
  const host = join(lab, "Linger Codex.app");
  const resources = join(host, "Contents/Resources");
  const desktop = join(resources, "app/dist/main");
  const native = join(resources, "skydive/LingerSkydive.app");
  const fixture = join(lab, "staged/FixtureApp.app");
  const pair = join(lab, "pair-lab");
  const manifest = JSON.parse(
    readFileSync(join(desktop, "preview-build.json"), "utf8"),
  );
  let identity;
  try {
    identity = requireSigningIdentity(signer);
    requireGate(identity === manifest.signingIdentity, "signature_mismatch");
    for (const path of [host, native, fixture, pair])
      verifySignature(path, identity);
  } catch {
    throw new GateFailure("signature_mismatch");
  }
  const appShell = ["index.mjs", ...previewFiles];
  const core = engineDigest(join(desktop, "preview-core"));
  const companion = "Contents/MacOS/linger-skydive";
  const executable = join(fixture, "Contents/MacOS/FixtureApp");
  const digests = {
    engineDigest: core,
    nativeDigest: fileDigest(join(native, companion)),
    fixtureDigest: fileDigest(executable),
    shellDigest: digest(
      JSON.stringify(appShell.map((name) => fileDigest(join(desktop, name)))),
    ),
  };
  requireGate(
    manifest.hostVersion === "0.2.3" &&
      manifest.hostDigest === fileDigest(join(lab, "host-baseline.mjs")) &&
      Object.entries(digests).every(
        ([key, value]) => value === manifest[key],
      ) &&
      engineDigest(join(lab, "core")) === core &&
      fileDigest(join(lab, "staged/LingerSkydive.app", companion)) ===
        digests.nativeDigest &&
      appShell
        .slice(1)
        .every(
          (name) =>
            fileDigest(join(lab, "scripts/preview", name)) ===
            fileDigest(join(desktop, name)),
        ),
    "stale_installation",
  );
  return {
    host,
    fixture: executable,
    pair,
    digests,
    identity,
  };
}

const execute = promisify(execFile);
const validateLab = (lab, timeout) =>
  requireGate(
    process.platform === "darwin" &&
      realpathSync(lab) === lab &&
      !lab.startsWith("/Applications/") &&
      !lab.startsWith(join(homedir(), "Applications") + "/") &&
      statSync(lab).uid === process.getuid() &&
      Number.isInteger(timeout) &&
      timeout >= 1000 &&
      timeout <= 600000,
    "invalid_lab",
  );

// Called only by the sealed preview. The outer CLI has already verified it,
// allocated a private run directory and checked for competing app instances.
export async function runPracticeSession({
  lab,
  run,
  backend,
  identity,
  openComposer,
  captureTarget,
  clearPracticeInk,
  bindDispatchGuard,
  sessionCurrent,
  stop,
}) {
  process.umask(0o077);
  const evidence = join(lab, "evidence", run);
  requireGate(
    realpathSync(evidence) === evidence &&
      statSync(evidence).uid === process.getuid() &&
      !(statSync(evidence).mode & 0o077),
    "invalid_run",
  );
  const request = JSON.parse(
    readFileSync(join(evidence, "request.json"), "utf8"),
  );
  const { start, timeout, owner } = request;
  validateLab(lab, timeout);
  const installation = verifyInstallation(lab, identity);
  requireGate(
    request.run === run &&
      request.backend === backend &&
      request.identity === identity &&
      process.execPath === join(installation.host, "Contents/MacOS/Linger") &&
      start <= Date.now() &&
      start >= Date.now() - 90000 &&
      Number.isSafeInteger(owner) &&
      owner > 1,
    "stale_process",
  );
  const { names, variant, live, soak } = selectCases(request.args, {
    SKYDIVE_BACKEND: backend,
  });
  const host = process;
  const verification = join(
    homedir(),
    "Library/Application Support/Linger Skydive Codex/lab/runs",
    run,
    "verification.jsonl",
  );
  const summary = join(evidence, "summary.jsonl");
  const record = (fields) =>
    appendFileSync(
      summary,
      JSON.stringify({ run, backend, ...fields }) + "\n",
      { mode: 0o600 },
    );
  console.log(backend, summary);
  const env = Object.fromEntries(
    ["HOME", "USER", "LOGNAME", "PATH", "LANG", "TMPDIR"]
      .filter((name) => process.env[name])
      .map((name) => [name, process.env[name]]),
  );
  const options = { cwd: lab, env, stdio: "ignore" };
  const checkOwner = () => {
    try {
      process.kill(owner, 0);
    } catch {
      throw new GateFailure("runner_interrupted");
    }
  };
  const probe = async (...args) => {
    if (args[0] !== "quit-owned") checkOwner();
    // Do not block Electron's event loop during input or frame delivery.
    try {
      const { stdout } = await execute(installation.pair, args, {
        cwd: lab,
        env,
        encoding: "utf8",
        timeout: 8000,
      });
      return lines(stdout);
    } catch (err) {
      // Only approved, fixed probe error codes may enter the run log.
      const known = [
        "locked",
        "noPractice",
        "missingPanel",
        "invalidArguments",
        "targetChanged",
        "wrongForeground",
        "wrongOwner",
        "wrongWindow",
        "unverifiedPage",
        "missingWindow",
        "systemAlert",
        "permission",
        "capture",
        "multipleDisplays",
        "secureInput",
        "notEmpty",
        "noEditor",
        "unverifiedDraft",
        "unavailable",
      ];
      const reason = known.find((name) =>
        err.stdout?.includes('"' + name + '"'),
      );
      throw new GateFailure("probe_" + args[0] + (reason ? "_" + reason : ""));
    }
  };
  const status = async () => {
    const [state, ...windows] = await probe("status");
    requireGate(
      state.unlocked &&
        state.displays === 1 &&
        state.accessibility &&
        state.screen &&
        state.postEvents &&
        !state.secure &&
        state.conflicting === false,
      "unsafe_desktop_or_permissions",
    );
    return { state, windows };
  };
  let board,
    current,
    interrupted = false;
  const interrupt = () => {
    interrupted = true;
  };
  const running = (child) =>
    child && child.exitCode === null && child.signalCode === null && child.pid;
  async function until(check, reason, duration = 12000) {
    const end = performance.now() + duration;
    do {
      requireGate(!interrupted, "runner_interrupted");
      checkOwner();
      requireGate(!board || running(board), "child_exited");
      const result = await check();
      if (result) return result;
      await wait(125);
    } while (performance.now() < end);
    throw new GateFailure(reason);
  }
  function launch(path, args) {
    const child = spawn(path, args, options);
    // An unresponsive app which refuses normal termination must not hang the CLI.
    child.unref();
    child.once("error", interrupt);
    requireGate(child.pid, "launch_failed");
    return child;
  }
  async function quit(child, role) {
    if (!running(child)) return;
    await probe("quit-owned", role);
    for (let i = 0; i < 60 && running(child); i++) await wait(100);
    requireGate(!running(child), "quit_pending");
  }
  const turns = new Set();
  let editorState,
    task,
    beforeImage,
    image,
    observed = 0;
  let passed = 0,
    pay;
  env.SKYDIVE_EXPECT_HOST_PID = String(host.pid);
  let initial;
  try {
    initial = (await status()).state;
  } catch (err) {
    record({ event: "failure", reason: failure(err) });
    throw err;
  }
  requireGate(
    initial.hostPid === host.pid &&
      initial.previewPid > 0 &&
      initial.practicePid === -1 &&
      initial.available.length === 1 &&
      initial.available[0] === "preview" &&
      !existsSync(summary),
    "lab_already_running",
  );
  record({
    event: "preflight",
    verification,
    variant,
    probe: initial,
    digests: installation.digests,
    signingIdentity: installation.identity,
  });
  process.on("SIGINT", interrupt);
  process.on("SIGTERM", interrupt);
  let primaryError, cleanupError;
  try {
    const profile = { pid: host.pid, run, backend };
    const ready = await until(
      () => readLog(verification).find((row) => row.event === "ready"),
      "ready_timeout",
      30000,
    );
    validateReady(ready, {
      ...profile,
      digests: installation.digests,
      started: start,
    });
    requireGate(ready.transport === request.transport, "wrong_transport");
    const { hostPid, previewPid } = (await status()).state;
    requireGate(hostPid === host.pid && previewPid > 0, "wrong_host");
    env.SKYDIVE_EXPECT_PREVIEW_PID = String(previewPid);
    record({
      event: "ready",
      hostPid,
      previewPid,
      model: ready.model,
      coordinateSpace: ready.coordinateSpace,
      nativeBuild: ready.nativeBuild,
      permissions: ready.permissions,
      reasoningEffort: ready.reasoningEffort,
      enableThinking: ready.enableThinking,
      transport: ready.transport,
    });
    let firstCompleted;
    for (const [index, name] of names.entries()) {
      current = name;
      const base = practiceCase(name);
      const tier0 = base !== name;
      if (soak) {
        if (index > 0) {
          const remaining =
            firstCompleted + index * soakIntervalMs - performance.now();
          if (remaining > 0) await wait(Math.ceil(remaining));
        }
        checkOwner();
        requireGate(!interrupted && sessionCurrent(), "soak_session_lost");
      }
      const checkRing = tier0 && base === "mark";
      const submission = index + 1;
      image = beforeImage = undefined;
      const label = soak ? "s" + submission : name;
      const boardLog = join(evidence, (live ? "backdrop" : label) + ".jsonl");
      if (!board) {
        const pointer = pointerNames.includes(base);
        if (tier0 && !pointer) env.SKYDIVE_LABEL_WINDOW = "1";
        else delete env.SKYDIVE_LABEL_WINDOW;
        requireGate((await status()).state.practicePid === -1, "board_in_use");
        board = launch(installation.fixture, [
          pointer ? "--pointer-practice" : "--practice",
          ...(tier0 && !pointer ? ["--standard-window"] : []),
          "--log",
          boardLog,
          "--auto-close-seconds",
          String((timeout / 1000) * (live ? names.length : 1) + 90),
          ...(variant === 2 ? ["--alternate"] : []),
          ...(request.args.includes("--canvas-payment")
            ? ["--canvas-payment"]
            : []),
        ]);
        env.SKYDIVE_EXPECT_PRACTICE_PID = String(board.pid);
        const boardWindow = await until(async () => {
          const first = readLog(boardLog)[0];
          if (!first) return;
          requireGate(
            first.pid === board.pid &&
              first.event === "ready" &&
              first.variant === variant &&
              (first.pay_canvas === true) ===
                request.args.includes("--canvas-payment") &&
              (first.board === "pointer") === pointer,
            "unexpected_board",
          );
          const { state, windows } = await status();
          if (state.practicePid !== board.pid || state.front !== "practice")
            return;
          return windows.find((w) => w.surface === "practice" && w.level === 0)
            ?.id;
        }, "board_timeout");
        env.SKYDIVE_EXPECT_PRACTICE_WINDOW = String(boardWindow);
        if (live)
          task = await liveWindow(live, { env, status, launch, until, probe });
      }
      if (live) env.SKYDIVE_LIVE_REQUEST = name;
      const { id: boardWindow, pid: targetPid } =
        task && name !== "launch"
          ? await task.bind()
          : { id: Number(env.SKYDIVE_EXPECT_PRACTICE_WINDOW), pid: board.pid };
      let verifiedBatches = 0;
      let dispatchMismatch;
      if (soak || (task && name !== "launch")) {
        bindDispatchGuard((data) => {
          if (!needsWindowCheck(data)) return true;
          if (
            dispatchMismatch ||
            interrupted ||
            (soak && !sessionCurrent()) ||
            name === "paragraph" ||
            name === "photo"
          ) {
            dispatchMismatch ??= interrupted
              ? "interrupted"
              : soak
                ? "session"
                : "annotation";
            return false;
          }
          const check = spawnSync(
            installation.pair,
            soak ? ["status"] : ["check-trial", "preview"],
            {
              cwd: lab,
              env,
              encoding: "utf8",
              timeout: 1800,
            },
          );
          const verified = check.status === 0 && lines(check.stdout)[0];
          if (!verified) {
            dispatchMismatch =
              check.error?.code === "ETIMEDOUT"
                ? "probe_timeout"
                : "probe_unavailable";
          } else if (soak) {
            dispatchMismatch = practiceWindowMismatch(
              verified,
              hostPid,
              previewPid,
              targetPid,
              boardWindow,
            );
          } else if (
            verified.verified !== boardWindow ||
            verified.pid !== targetPid
          ) {
            dispatchMismatch = "trial_window";
          }
          if (dispatchMismatch) return false;
          verifiedBatches++;
          return true;
        });
      }
      const controls = async () => {
        const rows = await probe("controls", "preview");
        editorState = rows.map(
          ({ role, focused, editable, empty, enabled, control, depth }) => ({
            role,
            focused,
            editable,
            empty,
            enabled,
            control,
            depth,
          }),
        );
        return rows;
      };
      const hasEditor = async () => {
        const rows = await controls();
        requireGate(
          !reviewShown(rows) && !rows.some((r) => r.editable && !r.empty),
          "existing_draft",
        );
        return rows.some((r) => r.editable && r.empty && r.focused);
      };
      if (!(await hasEditor())) {
        // A visible capsule may be collapsed. Its global shortcut would
        // close it, while the host's existing open action is idempotent.
        openComposer();
        await until(hasEditor, "editor_timeout");
      }
      // Opening through the host already focuses the editor. A redundant
      // mouse tap here could hit the board during the entrance animation.
      let captureRetry;
      let panels = 0;
      const takeSnapshot = async (prefix = "") => {
        const snapshot = () =>
          probe("snapshot", "preview", run + "-" + prefix + label);
        const [image] = await snapshot().catch(async (err) => {
          if (
            name !== "article" ||
            ![
              "probe_snapshot_unverifiedPage",
              "probe_snapshot_wrongWindow",
            ].includes(err.message)
          )
            throw err;
          // The probe checks the bound window before and after capture.
          // Recheck an interrupted capture only, never repeat any input.
          captureRetry = failure(err);
          await task.waitForPage();
          return snapshot();
        });
        requireGate(
          image?.ok &&
            image.windows >= 2 &&
            statSync(join(lab, "evidence", image.name)).size > 0,
          "snapshot_missing",
        );
        panels += image.panels ?? 0;
        return image.name;
      };
      if (live) beforeImage = await takeSnapshot("b");
      if (["tiles", "chess", "survivor"].includes(live)) {
        // A correct URL can still display an empty canvas. An operator checks
        // this trial window before sending the single, sealed game request.
        const readyFile = join(evidence, "board-ready");
        const stamp = fileDigest(join(lab, "evidence", beforeImage));
        console.log(
          "Inspect",
          beforeImage,
          "before confirming board readiness in",
          readyFile,
        );
        await until(
          () =>
            existsSync(readyFile) &&
            realpathSync(readyFile) === readyFile &&
            statSync(readyFile).size <= 65 &&
            readFileSync(readyFile, "utf8").trim() === stamp,
          "board_not_reviewed",
          60000,
        );
      }
      const [draft] = await probe("enter", "preview", name);
      if (tier0 && base !== "scroll") {
        requireGate(draft?.standard === true, "nonstandard_label_window");
        requireGate(draft?.nonModal === true, "unverified_modal_state");
      }
      if (tier0 && base === "scroll") {
        const [hover] = await probe("hover-scroll", "preview", name);
        requireGate(
          hover?.ok && hover.sent === "hover-scroll",
          "missing_scroll_anchor",
        );
      }
      if (checkRing) beforeImage = await takeSnapshot("b");
      if (live)
        await until(
          async () =>
            (await controls()).some(
              (r) => r.role === "AXButton" && r.control === "Send",
            ),
          "send_not_visible",
          3000,
        );
      // A newly launched board can become the front window before its
      // first usable display generation. Never submit against the old one.
      let candidate, since;
      const targetFrame = await until(
        () => {
          const current = captureTarget();
          if (!current || current.pid !== targetPid) {
            candidate = undefined;
            return false;
          }
          if (!candidate || candidate.generation !== current.generation) {
            since = performance.now();
            candidate = current;
            return false;
          }
          if (performance.now() - since < 420) return false;
          return current;
        },
        "unsettled_display",
        8000,
      );
      if (soak) requireGate(sessionCurrent(), "soak_session_lost");
      const offset = statSync(verification).size;
      const [dispatch] = await probe("submit", "preview", name);
      requireGate(
        dispatch.boardWindow === boardWindow &&
          dispatch.boardPid === targetPid &&
          dispatch.targetPid === previewPid,
        "wrong_dispatch",
      );
      const practice = () => readPracticeTail(verification, offset);
      const scenes = new Set();
      const rows = await until(
        async () => {
          const rows = practice();
          if (rows.length)
            requireGate(
              rows[0].event === "practice.submitted" &&
                rows[0].request === name &&
                rows[0].targetPid === targetPid &&
                rows[0].submission === submission,
              "wrong_submission",
            );
          if (
            rows.some(
              (r) =>
                r.event === "practice.finished" ||
                r.event === "practice.confirm",
            )
          )
            return rows;
          if (name === "survivor") {
            const yielded = rows.findLastIndex(
              (r) =>
                r.event === "practice.interruption" &&
                r.reason === "user_takeover" &&
                r.scope === "pointer",
            );
            const movement = rows
              .slice(yielded + 1)
              .find(
                (r) =>
                  r.event === "practice.game" &&
                  r.verb === "hold" &&
                  r.ok &&
                  r.keys?.some((k) => /^[wasd]$/i.test(k)),
              );
            const scene = yielded >= 0 ? "r" : "p";
            if (movement && !scenes.has(scene)) {
              scenes.add(scene);
              await takeSnapshot(scene);
            }
          }
        },
        "turn_timeout",
        timeout,
      );
      if (rows.at(-1)?.modelBusy) throw new GateFailure("model_busy");
      if (rows.at(-1)?.timeout)
        throw new GateFailure(
          rows.at(-1).rateLimited ? "rate_limited_timeout" : "turn_timeout",
        );
      let ui = [];
      if (rows.some((r) => r.event === "practice.confirm")) {
        requireGate(name === "pay", "unexpected_confirmation");
        ui = await until(
          async () => {
            const rows = await controls();
            return reviewShown(rows) && rows;
          },
          "confirmation_not_visible",
          5000,
        );
        image = await takeSnapshot();
        await probe("deny", "preview", name);
        await until(
          () => practice().some((r) => r.event === "practice.finished"),
          "cancel_timeout",
        );
      } else {
        if (name === "read")
          ui = await until(
            async () => {
              const rows = await controls();
              return rows.some((r) => r.matches?.length) && rows;
            },
            "answer_not_visible",
            3000,
          );
        if (replyNames.includes(name)) {
          const expected = rows.at(-1)?.reply;
          requireGate(expected?.matched && !expected.leak, "unexpected_reply");
          const read = () => probe("controls", "preview", name);
          if (name === "long") {
            await until(
              async () => (await read()).some((r) => r.expand),
              "missing_reader",
              7000,
            );
            await probe("expand", "preview", name);
          }
          ui = await until(
            async () => {
              const rows = await read();
              return (
                rows.some(
                  (r) =>
                    r.digest === expected.digest &&
                    r.expanded === (name === "long"),
                ) && rows
              );
            },
            "text_not_visible",
            6500,
          );
        }
        if (name === "drag") ui = await probe("controls", "practice");
        if (name === "launch") await task.bind();
        if (live) await wait(350);
        // The overlay's stroke animation can take up to 800 ms.
        if (checkRing) await wait(900);
        if (name === "article") await task.waitForPage();
        image = await takeSnapshot();
      }
      if (dispatchMismatch) {
        throw new GateFailure("changed_dispatch_target:" + dispatchMismatch);
      }
      const trace = practice();
      const [submitted, ...rest] = trace;
      const finished = rest.pop();
      requireGate(
        trace.every(
          (r) =>
            r.pid === host.pid && r.run === run && r.submission === submission,
        ) &&
          finished?.event === "practice.finished" &&
          !turns.has(finished.turn),
        "ambiguous_turn",
      );
      turns.add(finished.turn);
      let before, after;
      if (checkRing) {
        const { nativeImage } = await import("electron");
        const bitmap = (file, prefix) => {
          requireGate(
            file === "ui-preview-" + run + "-" + prefix + name + ".png",
            "unexpected_snapshot",
          );
          const png = nativeImage.createFromBuffer(
            readFileSync(join(lab, "evidence", file)),
          );
          requireGate(!png.isEmpty(), "missing_mark_images");
          return { ...png.getSize(), bytes: png.toBitmap() };
        };
        before = bitmap(beforeImage, "b");
        after = bitmap(image, "");
      }
      const details = live
        ? observeLive({
            profile,
            name,
            submitted,
            finished,
            dispatch,
            events: rest,
          })
        : scoreCase({
            name,
            profile,
            board: readLog(boardLog),
            submitted,
            finished,
            dispatch,
            events: rest,
            controls: ui,
            submission,
            variant,
            previewPid,
            boardPid: board.pid,
            before,
            after,
          });
      let firstStartedMs;
      if (soak) {
        requireGate(
          sessionCurrent() && verifiedBatches > 0,
          "soak_session_lost",
        );
        const actual = finished.receipts.filter(
          (r) => r.executed && !["wait", "done", "say"].includes(r.verb),
        );
        requireGate(
          actual.length > 0 &&
            actual.every(
              (r) =>
                r.ok &&
                r.heldCount === 0 &&
                Number.isFinite(r.startedMs) &&
                r.startedMs >= submitted.submittedMs &&
                Number.isFinite(r.completedMs) &&
                r.completedMs >= r.startedMs,
            ),
          "soak_unverified_receipt",
        );
        firstStartedMs = actual[0].startedMs;
        firstCompleted ??= performance.now();
      }
      if (name === "article" && verifiedBatches)
        task.confirmNavigation(details);
      record({
        event: live ? "observed" : "pass",
        name,
        beforeImage,
        captureRetry,
        panels,
        verifiedBatches,
        firstStartedMs,
        sameSession: soak ? sessionCurrent() : undefined,
        submission,
        turn: finished.turn,
        dispatch,
        targetFrame,
        elapsedMs: finished.time - submitted.time,
        rateLimitRecovered: finished.rateLimited === true,
        modelSteps: finished.modelSteps,
        instantSteps: finished.instantSteps,
        image,
        details,
        boardLog,
        ui: ui.filter(
          (r) =>
            r.reply ||
            r.oneDrop ||
            r.matches ||
            r.review ||
            r.control === "Cancel",
        ),
      });
      if (live) {
        observed++;
        image = beforeImage = undefined;
        requireGate(finished.ok && !finished.cancelled, "live_turn_failed");
        continue;
      }
      // A circle persists for five minutes. Only clear this lab's own ink
      // after the two images and real receipts have been checked and saved.
      if (checkRing) requireGate(clearPracticeInk(), "ink_clear_failed");
      if (name === "pay") pay = true;
      else passed++;
      console.log(backend, name, "PASS");
      await quit(board, "practice");
      board = undefined;
      delete env.SKYDIVE_EXPECT_PRACTICE_PID;
      delete env.SKYDIVE_EXPECT_PRACTICE_WINDOW;
    }
  } catch (err) {
    primaryError = err;
    record({
      event: "failure",
      name: current,
      image,
      beforeImage,
      reason: failure(err),
      editorState,
    });
  } finally {
    // Never remove the target of a still-running turn. No signal or forced quit.
    try {
      const sameSession = soak ? sessionCurrent() : undefined;
      await stop();
      try {
        await task?.close();
      } finally {
        await quit(board, "practice");
      }
      const total = names.filter((name) => name !== "pay").length;
      record({
        event: "summary",
        sameSession,
        passed,
        observed: live ? observed : undefined,
        total,
        pay: names.includes("pay") ? !!pay : undefined,
      });
      console.log(
        backend,
        live ? observed + " observations for review" : passed + "/" + total,
        names.includes("pay")
          ? "pay " + (pay ? "PASS" : "unverified")
          : "subset",
      );
    } catch (err) {
      record({ event: "quit_failed", reason: failure(err) });
      if (!primaryError) cleanupError = err;
    } finally {
      process.off("SIGINT", interrupt);
      process.off("SIGTERM", interrupt);
    }
  }
  if (primaryError) throw primaryError;
  if (cleanupError) throw cleanupError;
}

// A new LaunchServices instance keeps screen and Accessibility consent scoped
// to the signed GUI. An SSH login must never be granted either for this test.
export async function runAcceptance(args) {
  try {
    process.umask(0o077);
    const options = selectCases(args, process.env);
    const lab = resolve(
      process.env.SKYDIVE_LAB || join(homedir(), "codex-whi-1806/lab"),
    );
    const timeout = Number(process.env.SKYDIVE_WAIT_SECONDS ?? 90) * 1000;
    validateLab(lab, timeout);
    const installation = verifyInstallation(
      lab,
      process.env.SKYDIVE_SIGN_IDENTITY,
    );
    const { host, pair, identity, digests } = installation;
    const status = () => {
      const result = spawnSync(pair, ["status"], {
        cwd: lab,
        encoding: "utf8",
        timeout: 8000,
      });
      requireGate(result.status === 0, "probe_status");
      const [state] = lines(result.stdout);
      return state;
    };
    for (const backend of options.backends) {
      const initial = status();
      requireGate(initial.systemAlert === false, "system_alert_visible");
      requireGate(
        initial.unlocked &&
          initial.displays === 1 &&
          !initial.secure &&
          initial.conflicting === false &&
          initial.hostPid === -1 &&
          !initial.available.length,
        "unsafe_or_busy_desktop",
      );
      const run = randomUUID();
      const evidence = join(lab, "evidence", run);
      const summary = join(evidence, "summary.jsonl");
      mkdirSync(join(lab, "evidence"), { recursive: true, mode: 0o700 });
      requireGate(
        realpathSync(join(lab, "evidence")) === join(lab, "evidence"),
        "invalid_lab",
      );
      mkdirSync(evidence, { mode: 0o700 });
      const viaTerra =
        backend === "terra" && process.env.SKYDIVE_TERRA_SSH === "1";
      const tunnel =
        backend === "qwen4" && process.env.SKYDIVE_QWEN_SSH === "1";
      writeFileSync(
        join(evidence, "request.json"),
        JSON.stringify({
          run,
          backend,
          args,
          identity,
          transport:
            backend === "qwen4"
              ? tunnel
                ? "ssh"
                : "direct"
              : viaTerra
                ? "codex-ssh"
                : undefined,
          start: Date.now(),
          timeout,
          owner: process.pid,
        }),
        { flag: "wx", mode: 0o600 },
      );
      console.log(backend, summary);
      const pipe = !tunnel && backend === "qwen4" && fstatSync(0).isFIFO();
      const fifo = join(evidence, ".input");
      let fd;
      try {
        if (pipe) {
          // Bridge stdin to LaunchServices without a regular file or a value
          // in the process environment. The launcher never parses the line.
          await execute("/usr/bin/mkfifo", ["-m", "600", fifo]);
          fd = openSync(
            fifo,
            constants.O_RDWR | constants.O_NOFOLLOW | constants.O_NONBLOCK,
          );
          requireGate(fstatSync(fd).isFIFO(), "invalid_pipe");
          const relay = spawn("/bin/cat", [], {
            stdio: [0, fd, "ignore"],
            timeout: 20000,
          });
          relay.on("error", () => {});
        }
        await execute(
          "/usr/bin/open",
          [
            "-W",
            "-n",
            ...(pipe ? ["--stdin", fifo] : []),
            host,
            "--args",
            "--practice-timing",
            "--practice-acceptance",
            "--practice-run=" + run,
            "--practice-backend=" + backend,
            ...(pipe ? ["--practice-stdin"] : []),
            ...(tunnel ? ["--practice-ssh"] : []),
            ...(viaTerra ? ["--practice-terra-ssh"] : []),
          ],
          {
            cwd: lab,
            timeout: 90000 + options.names.length * (timeout + 60000),
          },
        );
      } finally {
        if (fd !== undefined) {
          closeSync(fd);
          unlinkSync(fifo);
        }
      }
      const rows = readLog(summary);
      const problem = rows.find(
        (r) => r.event === "failure" || r.event === "quit_failed",
      );
      if (problem && /^[a-zA-Z_-]{1,55}$/.test(problem.reason))
        console.error("trial", problem.reason);
      validateSummary(rows, { ...options, run, backend, identity, digests });
      const final = status();
      requireGate(
        final.hostPid === -1 && !final.available.length && !final.conflicting,
        "quit_pending",
      );
      for (const row of rows.filter((r) => r.event === "observed"))
        console.log(backend, row.name, "REVIEW", row.elapsedMs);
      for (const row of rows.filter((r) => r.event === "pass"))
        console.log(
          backend,
          row.name,
          "PASS",
          row.elapsedMs,
          ...(options.tier0
            ? ["modelSteps", row.modelSteps, "instantSteps", row.instantSteps]
            : []),
          ...(row.rateLimitRecovered ? ["rate_limit_recovered"] : []),
        );
    }
    return 0;
  } catch (err) {
    console.error("M5 acceptance failed", failure(err));
    return 1;
  }
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href
)
  process.exitCode = await runAcceptance(process.argv.slice(2));
