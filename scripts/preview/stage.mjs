// Local acceptance build. Loads the same Linger module and bridge as desktop.
// Only a separately copied, version-checked app under this directory is staged.
import {
  readFileSync,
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

const root = realpathSync(process.cwd());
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
  ![target, desktop, native].every((p) => realpathSync(p) === p) ||
  target.startsWith("/Applications/")
)
  throw Error("Expected an isolated copy of Linger 0.2.3");
const baseline = readFileSync(join(root, "host-baseline.mjs"), "utf8");
const digest = (str) => createHash("sha256").update(str).digest("hex");
const approvedBaseline =
  "421d6c2639cd67c0838cb388176f87cb1350e807ac303753478e5149660eda7e";
if (digest(baseline) !== approvedBaseline)
  throw Error("Verify the Linger source version before updating host anchors");
const staged = join(root, "staged/LingerSkydive.app");
execFileSync("codesign", ["--verify", "--deep", "--strict", staged]);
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
patch(
  "SKYDIVE_CONTROL_TOKEN_FILE: options.tokenFile",
  "SKYDIVE_CONTROL_TOKEN_FILE: options.tokenFile, ...options.settingsEnv",
);
patch(
  "child = this.#spawnCompanion({",
  "child = this.#spawnCompanion({settingsEnv:this.#channel?.environment,",
);
patch(
  "this.#offLocalServerChanged = void 0;\n    const deadline",
  "this.#offLocalServerChanged = void 0;\n    await this.#channel?.close(); this.#channel=undefined;\n    const deadline",
);
patch(
  "if (process.env.LINGER_DESKTOP_USER_DATA)\n  app4.setPath",
  `process.env.LINGER_DESKTOP_USER_DATA = path76.join(app4.getPath("appData"), "Linger Skydive Codex", process.argv.includes("--verify-skydive") ? "verification" : "interactive");
if (process.env.LINGER_DESKTOP_USER_DATA)
  app4.setPath`,
);
patch(
  "  void app4.whenReady().then(() => main(lifecycle));",
  `  void app4.whenReady().then(async () => {
    const {launchPreview} = await import("./preview.mjs");
    return launchPreview({SkydiveModule, SkydiveModelBridge, SkydiveSecretStore, ConfigStore, EventBus, skydiveCodexRuntime, PreviewCore});
  }).catch(error => { console.error("Preview start failed:", error.message); app4.exit(1); });`,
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
  hostVersion: version,
  hostDigest: approvedBaseline,
  shellDigest: digest(
    JSON.stringify([
      digest(source),
      ...["preview.mjs", "local-runtime.mjs"].map((name) =>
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
copyFileSync(
  fileURLToPath(new URL("./preview.mjs", import.meta.url)),
  join(desktop, "preview.mjs"),
);
copyFileSync(
  fileURLToPath(new URL("./local-runtime.mjs", import.meta.url)),
  join(desktop, "local-runtime.mjs"),
);
writeFileSync(join(desktop, "index.mjs"), source);
if (
  digest(
    JSON.stringify(
      ["index.mjs", "preview.mjs", "local-runtime.mjs"].map((name) =>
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
execFileSync("codesign", ["--force", "--sign", "-", target]);
execFileSync("codesign", ["--verify", "--deep", "--strict", target]);
if (
  digest(readFileSync(join(native, "Contents/MacOS/linger-skydive"))) !==
  nativeDigest
)
  throw Error("Staged companion differs from the signed build");
console.log(JSON.stringify(manifest));
