#!/usr/bin/env node
/**
 * Package a self-contained cross-platform Skydive prebuilt bundle:
 *
 *   <out>/
 *   ├── manifest.json
 *   ├── runtime/
 *   │   └── linger-skydive.mjs      # Self-contained ESM bundle (core + cli + jpeg-js)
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
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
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
    entryPoints: [path.join(ROOT, "packages/cli/src/cli.ts")],
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node22",
    outfile: outFile,
    external: ["node:*", "@livekit/*"],
    banner: {
      js: [
        "#!/usr/bin/env node",
        'import { createRequire as __skydiveCreateRequire } from "node:module";',
        "const require = __skydiveCreateRequire(import.meta.url);",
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
      // Prefer Node >= 22 (Linger bundled runtime first, then Program Files Node 22+, then PATH).
      'nodeExe = "node.exe"',
      'lingerNode = sh.ExpandEnvironmentStrings("%LOCALAPPDATA%\\Programs\\Linger\\resources\\runtime\\bin\\node.exe")',
      'pfNode = sh.ExpandEnvironmentStrings("%ProgramFiles%\\nodejs\\node.exe")',
      "If fso.FileExists(lingerNode) And IsNode22Plus(lingerNode) Then",
      "  nodeExe = lingerNode",
      "ElseIf fso.FileExists(pfNode) And IsNode22Plus(pfNode) Then",
      "  nodeExe = pfNode",
      "ElseIf fso.FileExists(lingerNode) Then",
      "  nodeExe = lingerNode",
      "ElseIf fso.FileExists(pfNode) Then",
      "  nodeExe = pfNode",
      "End If",
      // Invoke node directly (no cmd.exe /c shell expansion of %VAR%) with native --log-file sink.
      'cmd = """" & nodeExe & """ """ & root & "\\runtime\\linger-skydive.mjs"" standalone --log-file """ & logDir & "\\standalone.log"""',
      "sh.CurrentDirectory = root",
      "sh.Run cmd, 0, False",
      "",
      "Function IsNode22Plus(exePath)",
      "  IsNode22Plus = False",
      "  On Error Resume Next",
      '  rc = sh.Run("""" & exePath & """ -e ""process.exit(Number(process.versions.node.split(\x27.\x27)[0]) >= 22 ? 0 : 1)""", 0, True)',
      "  If Err.Number = 0 And rc = 0 Then IsNode22Plus = True",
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
  for (const cmd of ["doctor", "demo"]) {
    const raw = execFileSync(process.execPath, [bundleFile, cmd], {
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
