import { runDemo, runDoctor, runServe } from "./commands.js";
import { runDedupGateway } from "./dedup-gateway.js";
import { runMcpServer } from "./mcp.js";
import { runSetupStandaloneVoice, runStandalone } from "./standalone.js";

function printUsage(): void {
  process.stdout.write(
    [
      "Usage: linger-skydive <command> [options]",
      "",
      "Commands:",
      "  demo                 Run headless fake-brain UDS + safety verification",
      "  logits [options]     Score text candidates with PolyStrata Decision Mode (experimental)",
      "  doctor               Verify Node runtime, 0700 UDS dir, and companion path",
      "  serve [options]      Start Skydive control socket server",
      "  standalone [options] Auto-detect ~/.simplexai or download local voice & run Skydive",
      "  setup-voice          Download standalone SenseVoice + Silero VAD models",
      "  dedup-gateway        Start session-isolated linger-blob:// frame deduplication gateway",
      "  mcp [options]        Start Stdio JSON-RPC 2.0 MCP server (5 desktop/memory tools)",
      "",
      "Standalone options:",
      "  --jev                       Opt into local navigation and PolyStrata text scoring",
      "  --autoplay-pid <pid>      Start one bounded play session for the foreground app (macOS Drive with --jev)",
      "  --start-hidden            Start without opening the capsule or activating the microphone",
      "  --configure               Interactive CLI setup for BYOK & optional cloud voice",
      "  --linger-home [dir]       Explicit ~/.simplexai directory to reuse models/BYOK",
      "  --no-linger               Ignore ~/.simplexai and run standalone local mode",
      "  --base-url <url>          BYOK endpoint base URL",
      "  --model <id>              BYOK vision model ID",
      "  --api-key <key>           BYOK API key",
      "  --voice-mode <mode>       local-live (default) | xai-live | gpt-live | gemini-live | off",
      "  --launch <path.app>       Explicit macOS companion .app path",
      "  --launch-win <exe>        Explicit Windows companion skydive-helper.exe path",
      "",
      "Serve options:",
      "  --socket <path>      Custom UDS socket path (<104 bytes)",
      "  --token <hex>        Custom auth token (default: random 32-byte hex)",
      "  --provider <name>    fake | openai | anthropic | gemini | openai-compatible | codex-cli",
      "  --model <name>       Model identifier",
      "  --base-url <url>     Custom endpoint base URL",
      "  --mode <mode>        dry-run | background | drive | guide",
      "  --launcher-shortcut <keys>     e.g. Command+Shift+Space",
      "  --launch <path.app>   Start the macOS companion with this server",
      "  --launch-win <exe>    Start the Windows stdio helper with this server",
      "  --provision-stdin     Read SkydiveHostProvisionPayload JSON from stdin",
      "  --host-ipc            Start thin-host NDJSON control socket",
      "  --vision / --no-vision",
      "  --review-pending     Review prior unverified actions at startup",
      "  --print-token        Print generated token to stdout (dev only)",
      "",
      "Session memory:",
      "  Defaults to skydive-account under LingerSkydive's user data directory.",
      "  Set SKYDIVE_STORAGE_PATH to a private directory, or :memory: to disable persistence.",
      "",
    ].join("\n"),
  );
}

export async function main(
  argv: readonly string[] = process.argv.slice(2),
  env: NodeJS.ProcessEnv = process.env,
): Promise<number> {
  const command = argv[0];
  const rest = argv.slice(1);

  if (!command || command === "--help" || command === "-h") {
    printUsage();
    return 0;
  }

  if (command === "logits") {
    const { runLogits } = await import("./logits.js");
    process.stdout.write(await runLogits(rest));
    return 0;
  }

  if (command === "demo") {
    const verbose = rest.includes("--verbose");
    const report = await runDemo({ verbose });
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    return report.ok ? 0 : 1;
  }

  if (command === "doctor") {
    const report = runDoctor(env);
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    return report.ok ? 0 : 1;
  }

  if (command === "serve") {
    await runServe(rest, env);
    return 0;
  }

  if (command === "standalone") {
    await runStandalone(rest, env);
    return 0;
  }

  if (command === "setup-voice") {
    const res = await runSetupStandaloneVoice();
    process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
    return res.ok ? 0 : 1;
  }

  if (command === "dedup-gateway") {
    await runDedupGateway(rest, env);
    return 0;
  }

  if (command === "mcp") {
    await runMcpServer(rest, env);
    return 0;
  }

  process.stderr.write(`Unknown command: ${command}\n`);
  printUsage();
  return 1;
}

const isMain =
  process.argv[1]?.endsWith("cli.js") ||
  process.argv[1]?.endsWith("cli.ts") ||
  process.argv[1]?.endsWith("linger-skydive.mjs") ||
  process.argv[1]?.endsWith("linger-skydive.js");
if (isMain) {
  main().then(
    (code) => {
      process.exitCode = code;
      setImmediate(() => process.exit(code));
    },
    (error) => {
      process.stderr.write(
        `${error instanceof Error ? error.message : String(error)}\n`,
      );
      process.exitCode = 1;
      setImmediate(() => process.exit(1));
    },
  );
}
