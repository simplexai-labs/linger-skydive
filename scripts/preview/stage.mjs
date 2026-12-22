// Local acceptance build. Loads the same Linger module and bridge as desktop.
// Only a separately copied, version-checked app under this directory is staged.
import {
  readFileSync,
  lstatSync,
  writeFileSync,
  copyFileSync,
  cpSync,
  rmSync,
  realpathSync,
  readdirSync,
  statSync,
  existsSync,
} from "node:fs";
import { createHash } from "node:crypto";
import { join, resolve, basename } from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import {
  previewFiles as extraFiles,
  requireSigningIdentity,
  verifySignature,
} from "./signature.mjs";

const signingIdentity = requireSigningIdentity(
  process.env.SKYDIVE_SIGN_IDENTITY,
);
const root = realpathSync(process.cwd());
function sign(file, ...args) {
  const keychain = process.env.SKYDIVE_SIGN_KEYCHAIN;
  const signer = process.env.SKYDIVE_PREVIEW_SIGNER || "/usr/bin/codesign";
  if (
    signer !== "/usr/bin/codesign" &&
    (!keychain ||
      realpathSync(signer) !== signer ||
      statSync(signer).uid !== process.getuid() ||
      statSync(signer).mode & 0o022)
  )
    throw Error("Expected a private lab signer and keychain");
  execFileSync(signer, [
    "--force",
    "--sign",
    signingIdentity,
    ...(keychain ? ["--keychain", keychain] : []),
    ...args,
    file,
  ]);
  verifySignature(file, signingIdentity);
}
const target = join(root, "Linger Codex.app");
const resources = join(target, "Contents/Resources");
const desktop = join(resources, "app/dist/main");
const native = join(resources, "skydive/LingerSkydive.app");
const plist = join(target, "Contents/Info.plist");
const version = execFileSync(
  "plutil",
  ["-extract", "CFBundleShortVersionString", "raw", "-o", "-", plist],
  { encoding: "utf8" },
).trim();
if (
  version !== "0.2.3" ||
  ![target, desktop, native, plist].every((p) => realpathSync(p) === p) ||
  target.startsWith("/Applications/") ||
  target.startsWith(join(process.env.HOME, "Applications") + "/") ||
  (process.env.SKYDIVE_LAB && root !== realpathSync(process.env.SKYDIVE_LAB))
)
  throw Error("Expected an isolated copy of Linger 0.2.3");
const baseline = readFileSync(join(root, "host-baseline.mjs"), "utf8");
const digest = (str) => createHash("sha256").update(str).digest("hex");
const approvedBaseline =
  "421d6c2639cd67c0838cb388176f87cb1350e807ac303753478e5149660eda7e";
if (digest(baseline) !== approvedBaseline)
  throw Error("Verify the Linger source version before updating host anchors");
const staged = join(root, "staged/LingerSkydive.app");
for (const file of [staged, join(root, "staged/FixtureApp.app")])
  verifySignature(file, signingIdentity);
execFileSync("/usr/bin/codesign", ["--verify", "--deep", "--strict", target]);
if (!existsSync("core/index.js"))
  throw Error("Build and stage packages/core/dist first");
let source = baseline;
function patch(from, to) {
  if (source.split(from).length !== 2)
    throw Error("Expected one host anchor: " + from.slice(0, 60));
  source = source.replace(from, () => to);
}
patch(
  "var SkydiveModule = class {",
  `var SkydiveModule = class {
  #channel;
  get verificationEngine() {return this.#engine;}
  get verificationChannel() {return this.#channel;}`,
);
patch(
  "const engine = new SkydiveEngine({",
  `const engine = new PreviewCore.SkydiveEngine({
      allowHardwareVerifiedSpeakerFullDuplex: true,
      storagePath: this.#options.storagePath,`,
);
patch(
  "const rawInitialSettings = createSkydiveSettingsState({",
  "const rawInitialSettings = PreviewCore.createSkydiveSettingsState({",
);
patch(
  "return createModelAdapter(config2);",
  "return PreviewCore.createModelAdapter(config2);",
);
patch(
  'if (error51 instanceof SkydiveModelError && error51.code === "MODEL_CONFIG_ERROR")',
  'if (error51 instanceof PreviewCore.SkydiveModelError && error51.code === "MODEL_CONFIG_ERROR")',
);
source = source
  .replaceAll(
    "new OpenAiCompatibleSttAdapter(",
    "new PreviewCore.OpenAiCompatibleSttAdapter(",
  )
  .replaceAll(
    "new OpenAiCompatibleTtsAdapter(",
    "new PreviewCore.OpenAiCompatibleTtsAdapter(",
  );
patch(
  "this.#socketPath = await engine.start();",
  `this.#socketPath = await engine.start();
      this.#channel = await PreviewCore.startSettingsSocket(engine, {
        openSettings:this.#options.onOpenSettings,
        onReady:this.#options.onPreviewReady,
        onState:this.#options.onPreviewState,
        measureLauncher:this.#options.measureLauncher,
        relaunchAfterPermissions:this.#options.relaunchAfterPermissions,
      });`,
);
// The pinned acceptance host predates the FD-only control channel. Replace
// both the old writer and the child launcher, never leave a token on disk.
patch(
  `function defaultCompanionSpawner(options) {
  return spawn13(
    options.executablePath,
    ["--control-socket", options.socketPath],
    {
      env: {
        ...process.env,
        SKYDIVE_CONTROL_SOCKET: options.socketPath,
        SKYDIVE_CONTROL_TOKEN_FILE: options.tokenFile
      },
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true
    }
  );
}`,
  `function defaultCompanionSpawner(options) {
  const child = spawn13(
    options.executablePath,
    ["--control-socket", options.socketPath, "--parent-pid", String(process.pid)],
    {
      env: {
        HOME:process.env.HOME, TMPDIR:process.env.TMPDIR,
        USER:process.env.USER, LANG:process.env.LANG,
        PATH:"/usr/bin:/bin:/usr/sbin:/sbin",
        SKYDIVE_CONTROL_SOCKET: options.socketPath,
        SKYDIVE_CONTROL_TOKEN_FD:"3",
        ...options.settingsEnv
      },
      stdio: ["ignore", "pipe", "pipe", "pipe"],
      windowsHide: true
    }
  );
  const pipe = child.stdio[3];
  if (!pipe) throw Error("Companion pipe unavailable");
  pipe.on("error", () => child.kill("SIGTERM"));
  pipe.end(options.authToken, "utf8");
  return child;
}`,
);
patch(
  '    const tokenFile = path70.join(path70.dirname(socketPath), "control.token");\n' +
    "    mkdirSync11(path70.dirname(tokenFile), { recursive: true, mode: 448 });\n" +
    "    writeFileSync9(tokenFile, `${engine.authToken}\n`, { mode: 384 });\n" +
    "    this.#tokenFile = tokenFile;",
  "",
);
patch(
  "        authToken: engine.authToken,\n        tokenFile",
  "        authToken: engine.authToken,\n        settingsEnv: this.#channel?.environment",
);
patch(
  "this.#offLocalServerChanged = void 0;\n    const deadline",
  "this.#offLocalServerChanged = void 0;\n    await this.#channel?.close(); this.#channel=undefined;\n    const deadline",
);
patch(
  "if (process.env.LINGER_DESKTOP_USER_DATA)\n  app4.setPath",
  `process.env.LINGER_DESKTOP_USER_DATA = path76.join(app4.getPath("appData"), "Linger Skydive Codex", process.argv.includes("--verify-skydive") ? "verification" : process.argv.includes("--practice-timing") ? "lab" : "interactive");
if (process.env.LINGER_DESKTOP_USER_DATA)
  app4.setPath`,
);
patch(
  "  void app4.whenReady().then(() => main(lifecycle));",
  `  void app4.whenReady().then(async () => {
    const {launchPreview} = await import("./preview.mjs");
    return launchPreview({SkydiveModule, SkydiveModelBridge, SkydiveSecretStore, ConfigStore, EventBus, skydiveCodexRuntime, PreviewCore});
  }).catch(error => { console.error("Preview start failed"); app4.exit(1); });`,
);
source = 'import * as PreviewCore from "./preview-core/index.js";\n' + source;
const core = join(desktop, "preview-core");
// The planner and adapters can change without a change to skydive-engine.js.
function engineFingerprint(directory) {
  const modules = readdirSync(directory, { recursive: true })
    .filter((p) => p.endsWith(".js"))
    .sort()
    .map((p) => [p, digest(readFileSync(join(directory, p)))]);
  if (!modules.some(([p]) => p === "engine/skydive-engine.js"))
    throw Error("Missing engine module");
  return digest(JSON.stringify(modules));
}
const engineDigest = engineFingerprint("core");
const nativeDigest = digest(
  readFileSync(join(staged, "Contents/MacOS/linger-skydive")),
);
// Pin the same installed local-model kit that was exercised offline on M5.
const tools = join(process.env.HOME, ".simplexai", "tools", "localmodels");
const installed = (base, prefix, file) => {
  if (!existsSync(base)) return;
  const version = readdirSync(base).find((v) => v.startsWith(prefix));
  if (version && existsSync(join(base, version, file)))
    return realpathSync(join(base, version, file));
};
const kitPath = installed(tools, "6e78bff121cf", "kit.py");
const python = installed(
  join(tools, "python"),
  "cc6c29d6a057",
  "python/bin/python3.12",
);
const manifest = {
  ...(kitPath && python ? { kit: { path: kitPath, python } } : {}),
  signingIdentity,
  hostVersion: version,
  hostDigest: approvedBaseline,
  shellDigest: digest(
    JSON.stringify([
      digest(source),
      ...extraFiles.map((name) =>
        digest(readFileSync(new URL("./" + name, import.meta.url))),
      ),
    ]),
  ),
  fixtureDigest: digest(
    readFileSync(join(root, "staged/FixtureApp.app/Contents/MacOS/FixtureApp")),
  ),
  engineDigest,
  nativeDigest,
};
if (
  statSync(target).uid !== process.getuid() ||
  basename(target) !== "Linger Codex.app"
)
  throw Error("Not a staging app");
const pair = join(root, "pair-lab");
if (existsSync(pair)) verifySignature(pair, signingIdentity);
for (const file of [
  core,
  ...["index.mjs", "preview-build.json", ...extraFiles].map((name) =>
    join(desktop, name),
  ),
]) {
  const info = lstatSync(file, { throwIfNoEntry: false });
  if (info && (info.isSymbolicLink() || (info.isFile() && info.nlink !== 1)))
    throw Error("Unsafe staging input");
}
execFileSync("/usr/bin/swiftc", [
  "-parse-as-library",
  "-j",
  "1",
  "-O",
  fileURLToPath(new URL("./paired-ui.swift", import.meta.url)),
  "-o",
  pair,
]);
sign(pair, "--identifier", "com.heylinger.skydive.codexpreview.probe");
rmSync(core, { recursive: true, force: true });
cpSync(resolve("core"), core, {
  recursive: true,
  filter: (p) => !p.endsWith(".d.ts"),
});
writeFileSync(join(core, "package.json"), '{"type":"module"}\n');
if (engineFingerprint(core) !== engineDigest)
  throw Error("Staged engine files differ from the tested modules");
writeFileSync(
  join(desktop, "preview-build.json"),
  JSON.stringify(manifest, null, 2),
);
for (const name of extraFiles)
  copyFileSync(
    fileURLToPath(new URL("./" + name, import.meta.url)),
    join(desktop, name),
  );
writeFileSync(join(desktop, "index.mjs"), source);
if (
  digest(
    JSON.stringify(
      ["index.mjs", ...extraFiles].map((name) =>
        digest(readFileSync(join(desktop, name))),
      ),
    ),
  ) !== manifest.shellDigest
)
  throw Error("Staged host files differ from the selected source");
execFileSync(process.execPath, ["--check", join(desktop, "index.mjs")]);
rmSync(native, { recursive: true });
cpSync(staged, native, { recursive: true });
for (const [key, value] of Object.entries({
  CFBundleIdentifier: "com.simplexai.linger.desktop.skydivecodex",
  CFBundleName: "Linger",
  CFBundleDisplayName: "Linger Codex",
}))
  execFileSync("plutil", ["-replace", key, "-string", value, plist]);
verifySignature(native, signingIdentity);
sign(target);
if (
  digest(readFileSync(join(native, "Contents/MacOS/linger-skydive"))) !==
  nativeDigest
)
  throw Error("Staged companion differs from the signed build");
console.log(JSON.stringify(manifest));
