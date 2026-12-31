#!/usr/bin/env node
/**
 * Package a self-contained cross-platform Skydive prebuilt bundle:
 *
 *   <out>/
 *   ├── manifest.json
 *   ├── runtime/
 *   │   └── linger-skydive.mjs      # ESM entry, frame worker and target-specific JPEG and resize binaries
 *   └── native/
 *       ├── LingerSkydive.app/      # darwin-arm64 / darwin-x64
 *       └── skydive-helper.exe      # win32-x64
 *
 * Usage:
 *   node scripts/package-dist.mjs --target darwin-arm64 [--version 0.3.0] [--out DIR] [--archive]
 */
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "..");
const VALID_TARGETS = new Set([
  "darwin-arm64",
  "darwin-x64",
  "win32-x64",
  "linux-x64",
]);

function parseArgs(argv) {
  let target = `${process.platform}-${process.arch}`;
  let version;
  let outDir;
  let macAppPath;
  let winHelperPath;
  let skipNativeBuild = false;
  let makeArchive = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = argv[i + 1];
    if (arg === "--target" && next) {
      target = next;
      i += 1;
    } else if (arg === "--version" && next) {
      version = next;
      i += 1;
    } else if (arg === "--out" && next) {
      outDir = path.resolve(next);
      i += 1;
    } else if (arg === "--mac-app" && next) {
      macAppPath = path.resolve(next);
      i += 1;
    } else if (arg === "--win-helper" && next) {
      winHelperPath = path.resolve(next);
      i += 1;
    } else if (arg === "--skip-native-build") {
      skipNativeBuild = true;
    } else if (arg === "--archive") {
      makeArchive = true;
    }
  }

  if (!VALID_TARGETS.has(target)) {
    throw new Error(
      `Unsupported --target "${target}". Expected one of: ${[...VALID_TARGETS].join(", ")}`,
    );
  }
  const pkg = JSON.parse(readFileSync(path.join(ROOT, "package.json"), "utf8"));
  const resolvedVersion = version ?? pkg.version ?? "0.1.0";
  const resolvedOut =
    outDir ?? path.join(ROOT, "dist-bundles", `v${resolvedVersion}`, target);

  return {
    target,
    version: resolvedVersion,
    outDir: resolvedOut,
    macAppPath,
    winHelperPath,
    skipNativeBuild,
    makeArchive,
  };
}

function loadEsbuild() {
  const require = createRequire(import.meta.url);
  const candidates = [
    process.env.ESBUILD_PATH,
    "esbuild",
    path.resolve(ROOT, "../linger/apps/desktop/node_modules/esbuild"),
  ].filter(Boolean);

  for (const candidate of candidates) {
    try {
      return require(candidate);
    } catch {
      // Try next candidate
    }
  }
  throw new Error(
    "esbuild is required to bundle runtime/linger-skydive.mjs (install esbuild or set ESBUILD_PATH)",
  );
}

function gitCommit() {
  try {
    return execFileSync("git", ["rev-parse", "--short=12", "HEAD"], {
      cwd: ROOT,
      encoding: "utf8",
    }).trim();
  } catch {
    return "unknown";
  }
}

function sha256File(filePath) {
  const hash = createHash("sha256");
  hash.update(readFileSync(filePath));
  return hash.digest("hex");
}

async function bundleRuntime(runtimeDir) {
  mkdirSync(runtimeDir, { recursive: true });
  const esbuild = loadEsbuild();
  const outFile = path.join(runtimeDir, "linger-skydive.mjs");

  await esbuild.build({
    entryPoints: {
      "linger-skydive": path.join(ROOT, "packages/cli/src/cli.ts"),
      "frames-worker": path.join(
        ROOT,
        "packages/core/src/live/frames-worker.ts",
      ),
    },
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node22",
    outdir: runtimeDir,
    outExtension: { ".js": ".mjs" },
    external: ["node:*", "@livekit/*", "@napi-rs/image-*", "*.node"],
    banner: {
      js: [
        "#!/usr/bin/env node",
        'import { createRequire as __skydiveCreateRequire } from "node:module";',
        "const require = __skydiveCreateRequire(import.meta.url);",
        "const __dirname = import.meta.dirname;",
      ].join("\n"),
    },
    define: {
      "process.env.NODE_ENV": '"production"',
    },
    sourcemap: false,
    logLevel: "warning",
  });
  chmodSync(outFile, 0o755);
  return outFile;
}

function stageJpeg(runtimeDir, target) {
  const fromCore = createRequire(path.join(ROOT, "packages/core/package.json"));
  const source = path.dirname(fromCore.resolve("@julusian/jpeg-turbo"));
  const relative = `prebuilds/jpeg-turbo-${target}`;
  const dir = path.join(runtimeDir, relative);
  // Linux resolves libturbojpeg.so.0 next to the addon via $ORIGIN.
  cpSync(path.join(source, relative), dir, { recursive: true });
  const describe = (file) => ({
    relativePath: `runtime/${relative}/${file}`,
    sha256: sha256File(path.join(dir, file)),
  });
  const addon = "node-napi-v10.node";
  const companions = readdirSync(dir)
    .filter((file) => file !== addon)
    .sort()
    .map(describe);
  cpSync(
    path.join(source, "LICENSE"),
    path.join(runtimeDir, "jpeg-turbo-LICENSE"),
  );
  return { ...describe(addon), companions };
}

// Resolve from the binding package so pnpm's isolated optional dependencies work.
function stageResize(runtimeDir, target) {
  const core = createRequire(path.join(ROOT, "packages/core/package.json"));
  const binding = createRequire(core.resolve("@napi-rs/image"));
  const suffix = target.startsWith("win32-")
    ? "-msvc"
    : target.startsWith("linux-")
      ? "-gnu"
      : "";
  const name = "@napi-rs/image-" + target + suffix;
  const file = binding.resolve(name);
  if (
    binding(name + "/package.json").version !==
    binding("./package.json").version
  )
    throw new Error("Mismatched native resize package: " + name);
  const dest = path.join(runtimeDir, path.basename(file));
  cpSync(file, dest);
  cpSync(binding.resolve("./LICENSE"), path.join(runtimeDir, "image-LICENSE"));
  return {
    relativePath: "runtime/" + path.basename(dest),
    sha256: sha256File(dest),
  };
}

function smokeNativeWorker(workerFile, cwd) {
  const fromCore = createRequire(path.join(ROOT, "packages/core/package.json"));
  const turbo = fromCore("@julusian/jpeg-turbo");
  const w = 64;
  const h = 36;
  const rgba = Buffer.alloc(w * h * 4);
  for (let i = 0; i < rgba.length; i += 4) {
    rgba[i] = (i * 7) & 255;
    rgba[i + 1] = (i * 13) & 255;
    rgba[i + 2] = (i * 29) & 255;
    rgba[i + 3] = 255;
  }
  const sampleB64 = turbo
    .compressSync(rgba, {
      width: w,
      height: h,
      format: turbo.FORMAT_RGBA,
      subsampling: turbo.SAMP_444,
      quality: 85,
    })
    .toString("base64");
  const probe = [
    'import { Worker } from "node:worker_threads";',
    'import { pathToFileURL } from "node:url";',
    "const worker = new Worker(pathToFileURL(process.argv[1]), { execArgv: [] });",
    'const jpeg = Uint8Array.from(Buffer.from(process.argv[2], "base64"));',
    "const msg = await new Promise((resolve, reject) => {",
    '  worker.once("message", resolve);',
    '  worker.once("error", reject);',
    '  worker.once("exit", (c) => { if (c !== 0) reject(new Error("worker_exit_" + c)); });',
    '  worker.postMessage({ id: 1, op: "downscaleBatch", items: [{ jpeg, maxEdge: 32, quality: 75, width: 64, height: 36 }] }, [jpeg.buffer]);',
    "});",
    "await worker.terminate();",
    "if (msg.error) throw new Error(msg.error);",
    "const out = msg.results?.[0];",
    "if (!out || out.width !== 32 || out.height !== 18 || out.jpeg[0] !== 0xff || out.jpeg[1] !== 0xd8 || out.jpeg.byteLength < 100) {",
    '  throw new Error("Invalid worker output: " + JSON.stringify({ w: out?.width, h: out?.height, len: out?.jpeg?.byteLength }));',
    "}",
    'console.log(JSON.stringify({ ok: true, width: out.width, height: out.height, bytes: out.jpeg.byteLength }));',
  ].join("\n");
  const raw = execFileSync(
    process.execPath,
    ["--input-type=module", "-e", probe, "--", workerFile, sampleB64],
    { cwd, encoding: "utf8" },
  ).trim();
  const report = JSON.parse(raw);
  if (report.ok !== true || report.width !== 32 || report.height !== 18) {
    throw new Error(`Standalone frames-worker.mjs smoke failed: ${raw}`);
  }
  console.log(
    `[smoke] frames-worker.mjs downscaleBatch: ok (${report.width}x${report.height}, ${report.bytes} bytes)`,
  );
}

function stageNative(opts, nativeDir) {
  mkdirSync(nativeDir, { recursive: true });

  if (opts.target === "darwin-arm64" || opts.target === "darwin-x64") {
    let appSrc = opts.macAppPath;
    if (!appSrc) {
      const stagedOut = path.join(
        ROOT,
        "native/macos/.build",
        `staged-${opts.target}`,
      );
      if (!opts.skipNativeBuild) {
        const macArch = opts.target === "darwin-x64" ? "x86_64" : "arm64";
        execFileSync(
          "bash",
          [
            path.join(ROOT, "scripts/package-macos-app.sh"),
            "--profile",
            "linger",
            "--arch",
            macArch,
            "--out",
            stagedOut,
            "--verify",
          ],
          { cwd: ROOT, stdio: "inherit" },
        );
      }
      appSrc = path.join(stagedOut, "LingerSkydive.app");
    }
    if (!existsSync(appSrc)) {
      throw new Error(`Missing macOS companion bundle: ${appSrc}`);
    }
    const appDest = path.join(nativeDir, "LingerSkydive.app");
    rmSync(appDest, { recursive: true, force: true });
    cpSync(appSrc, appDest, { recursive: true, verbatimSymlinks: true });
    return {
      kind: "macos-app",
      relativePath: "native/LingerSkydive.app",
      executableRelativePath:
        "native/LingerSkydive.app/Contents/MacOS/linger-skydive",
    };
  }

  if (opts.target === "win32-x64") {
    let exeSrc = opts.winHelperPath;
    if (!exeSrc) {
      const manifest = path.join(ROOT, "native/windows/Cargo.toml");
      if (!opts.skipNativeBuild) {
        execFileSync(
          "cargo",
          [
            "build",
            "--manifest-path",
            manifest,
            "--release",
            "-p",
            "skydive-helper",
          ],
          { cwd: ROOT, stdio: "inherit" },
        );
      }
      const candidates = [
        path.join(
          ROOT,
          "native/windows/target/x86_64-pc-windows-msvc/release/skydive-helper.exe",
        ),
        path.join(ROOT, "native/windows/target/release/skydive-helper.exe"),
      ];
      exeSrc = candidates.find((p) => existsSync(p));
    }
    if (!exeSrc || !existsSync(exeSrc)) {
      throw new Error(
        `Missing Windows helper binary (pass --win-helper or build on Windows): ${exeSrc ?? "not found"}`,
      );
    }
    const exeDest = path.join(nativeDir, "skydive-helper.exe");
    cpSync(exeSrc, exeDest);
    return {
      kind: "windows-exe",
      relativePath: "native/skydive-helper.exe",
      executableRelativePath: "native/skydive-helper.exe",
    };
  }

  return {
    kind: "none",
    relativePath: null,
    executableRelativePath: null,
  };
}

function createArchive(opts) {
  const parentDir = path.dirname(opts.outDir);
  const archiveBase = `linger-skydive-v${opts.version}-${opts.target}`;
  if (opts.target.startsWith("win32-")) {
    const zipPath = path.join(parentDir, `${archiveBase}.zip`);
    rmSync(zipPath, { force: true });
    if (process.platform === "win32") {
      execFileSync(
        "powershell",
        [
          "-NoProfile",
          "-Command",
          `Compress-Archive -Path '${opts.outDir}\\*' -DestinationPath '${zipPath}' -Force`,
        ],
        { stdio: "inherit" },
      );
    } else {
      execFileSync("zip", ["-rq", zipPath, "."], {
        cwd: opts.outDir,
        stdio: "inherit",
      });
    }
    return zipPath;
  }
  const tarPath = path.join(parentDir, `${archiveBase}.tar.gz`);
  rmSync(tarPath, { force: true });
  execFileSync("tar", ["-czf", tarPath, "-C", opts.outDir, "."], {
    stdio: "inherit",
  });
  return tarPath;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  rmSync(opts.outDir, { recursive: true, force: true });
  mkdirSync(opts.outDir, { recursive: true });

  const runtimeDir = path.join(opts.outDir, "runtime");
  const nativeDir = path.join(opts.outDir, "native");

  const bundleFile = await bundleRuntime(runtimeDir);
  const nativeMeta = stageNative(opts, nativeDir);

  const voiceScriptSrc = path.join(ROOT, "scripts", "standalone-voice.py");
  if (existsSync(voiceScriptSrc)) {
    const scriptsOutDir = path.join(opts.outDir, "scripts");
    mkdirSync(scriptsOutDir, { recursive: true });
    cpSync(voiceScriptSrc, path.join(scriptsOutDir, "standalone-voice.py"));
  }

  if (opts.target === "win32-x64") {
    const vbs = [
      "On Error Resume Next",
      'Set fso = CreateObject("Scripting.FileSystemObject")',
      'Set sh = CreateObject("WScript.Shell")',
      "root = fso.GetParentFolderName(WScript.ScriptFullName)",
      'logDir = sh.ExpandEnvironmentStrings("%USERPROFILE%\\.linger-skydive")',
      "If Not fso.FolderExists(logDir) Then fso.CreateFolder(logDir)",
      'Set wmi = GetObject("winmgmts:\\\\.\\root\\cimv2")',
      // Stop only previous standalone instances owned by THIS install root (never kill cmd.exe or sibling Linger Desktop helpers).
      'pidFile = logDir & "\\standalone.pid"',
      "If fso.FileExists(pidFile) Then",
      "  Set tf = fso.OpenTextFile(pidFile, 1)",
      '  oldPid = ""',
      "  If Not tf.AtEndOfStream Then oldPid = Trim(tf.ReadAll)",
      "  tf.Close",
      "  If IsNumeric(oldPid) Then",
      '    Set pset = wmi.ExecQuery("SELECT ProcessId, CommandLine FROM Win32_Process WHERE ProcessId=" & CLng(oldPid))',
      "    For Each p In pset",
      '      If InStr(1, "" & p.CommandLine, root, 1) > 0 Then',
      '        sh.Run "taskkill.exe /T /PID " & p.ProcessId, 0, True',
      "        WScript.Sleep 300",
      "      End If",
      "    Next",
      "  End If",
      "End If",
      "Set procs = wmi.ExecQuery(\"SELECT ProcessId, CommandLine FROM Win32_Process WHERE Name='skydive-helper.exe' OR Name='node.exe' OR Name='python.exe'\")",
      "For Each p In procs",
      '  cl = "" & p.CommandLine',
      "  If InStr(1, cl, root, 1) > 0 Then",
      '    sh.Run "taskkill.exe /T /F /PID " & p.ProcessId, 0, True',
      "  End If",
      "Next",
      "On Error GoTo 0",
      "WScript.Sleep 250",
      // Prefer a Node 22+ runtime with Node-API 10 from Linger or Program Files, then try PATH.
      'nodeExe = "node.exe"',
      'lingerNode = sh.ExpandEnvironmentStrings("%LOCALAPPDATA%\\Programs\\Linger\\resources\\runtime\\bin\\node.exe")',
      'pfNode = sh.ExpandEnvironmentStrings("%ProgramFiles%\\nodejs\\node.exe")',
      "If fso.FileExists(lingerNode) And SupportsNativeJpeg(lingerNode) Then",
      "  nodeExe = lingerNode",
      "ElseIf fso.FileExists(pfNode) And SupportsNativeJpeg(pfNode) Then",
      "  nodeExe = pfNode",
      "End If",
      // Invoke node directly (no cmd.exe /c shell expansion of %VAR%) with native --log-file sink.
      'cmd = """" & nodeExe & """ """ & root & "\\runtime\\linger-skydive.mjs"" standalone --log-file """ & logDir & "\\standalone.log"""',
      "sh.CurrentDirectory = root",
      "sh.Run cmd, 0, False",
      "",
      "Function SupportsNativeJpeg(exePath)",
      "  SupportsNativeJpeg = False",
      "  On Error Resume Next",
      '  rc = sh.Run("""" & exePath & """ -e ""process.exit(parseInt(process.versions.node, 10) >= 22 && Number(process.versions.napi) >= 10 ? 0 : 1)""", 0, True)',
      "  If Err.Number = 0 And rc = 0 Then SupportsNativeJpeg = True",
      "  On Error GoTo 0",
      "End Function",
      "",
    ].join("\r\n");
    writeFileSync(path.join(opts.outDir, "LingerSkydive.vbs"), vbs, "utf8");
  }

  const manifest = {
    schemaVersion: 1,
    name: "linger-skydive",
    version: opts.version,
    gitCommit: gitCommit(),
    target: opts.target,
    builtAt: new Date().toISOString(),
    runtime: {
      entry: "runtime/linger-skydive.mjs",
      sha256: sha256File(bundleFile),
      worker: {
        relativePath: "runtime/frames-worker.mjs",
        sha256: sha256File(path.join(runtimeDir, "frames-worker.mjs")),
      },
      jpeg: stageJpeg(runtimeDir, opts.target),
      resize: stageResize(runtimeDir, opts.target),
    },
    native: nativeMeta,
  };

  writeFileSync(
    path.join(opts.outDir, "manifest.json"),
    `${JSON.stringify(manifest, null, 2)}\n`,
    "utf8",
  );

  // Smoke-verify the standalone bundle without any workspace node_modules,
  // asserting real JSON report output (never accept empty exit-0).
  const host = `${process.platform}-${process.arch}`;
  // Stage cross-build smoke tests outside the release tree, even on failure.
  const scratch =
    host === opts.target
      ? undefined
      : mkdtempSync(path.join(tmpdir(), "skydive-smoke-"));
  try {
    let entry = bundleFile;
    if (scratch) {
      entry = path.join(scratch, path.basename(bundleFile));
      cpSync(bundleFile, entry);
      cpSync(
        path.join(runtimeDir, "frames-worker.mjs"),
        path.join(scratch, "frames-worker.mjs"),
      );
      stageJpeg(scratch, host);
      stageResize(scratch, host);
    }
    for (const cmd of ["doctor", "demo"]) {
      const raw = execFileSync(process.execPath, [entry, cmd], {
        cwd: opts.outDir,
        encoding: "utf8",
      }).trim();
      if (!raw) {
        throw new Error(`Standalone bundle "${cmd}" produced empty stdout`);
      }
      const report = JSON.parse(raw);
      if (
        report.ok !== true ||
        !Array.isArray(report.checks) ||
        report.checks.length === 0
      ) {
        throw new Error(`Standalone bundle "${cmd}" failed: ${raw}`);
      }
      console.log(
        `[smoke] linger-skydive.mjs ${cmd}: ok (${report.checks.length} checks)`,
      );
    }
    smokeNativeWorker(
      path.join(path.dirname(entry), "frames-worker.mjs"),
      opts.outDir,
    );
  } finally {
    if (scratch) rmSync(scratch, { recursive: true, force: true });
  }
  if (opts.makeArchive) {
    const archivePath = createArchive(opts);
    const digest = sha256File(archivePath);
    const sumLine = `${digest}  ${path.basename(archivePath)}\n`;
    writeFileSync(`${archivePath}.sha256`, sumLine, "utf8");
    console.log(`Packaged ${archivePath} (sha256=${digest})`);
  } else {
    console.log(`Staged ${opts.outDir}`);
  }
}

await main();
