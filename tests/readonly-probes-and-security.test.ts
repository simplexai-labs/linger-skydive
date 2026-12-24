import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  ArbiterParseError,
  parseArbiterEnvelope,
  parseWatchCleanupEnvelope,
  UnsafeProbeError,
  type ReadOnlyProbe,
} from "../packages/core/src/engine/arbiter-types.js";
import {
  buildSharedDualGearSystemPrompt,
  resolvePlatformAppAlias,
  UNTRUSTED_CONTEXT_OPEN_FENCE,
} from "../packages/core/src/engine/prompt-composer.js";
import {
  MAX_FILE_STAT_BYTES,
  ReadOnlyProbeExecutor,
  decodeShellOutputBytes,
  findDangerousShellPattern,
  normalizeShellCommandForPlatform,
} from "../packages/core/src/engine/readonly-probes.js";

describe("Arbiter envelope parser & unsafe probe rejection", () => {
  it("rejects bash, exec, cmd, powershell, eval always, and rejects shell when allowShellProbe is false", () => {
    for (const badKind of ["bash", "exec", "cmd", "powershell", "eval"]) {
      const raw = JSON.stringify({
        verdict: "probe",
        milestones: ["attempting unsafe probe"],
        probe: { kind: badKind, command: "whoami" },
      });
      expect(() => parseArbiterEnvelope(raw)).toThrow(UnsafeProbeError);
      try {
        parseArbiterEnvelope(raw);
      } catch (err) {
        expect(err).toBeInstanceOf(UnsafeProbeError);
        expect((err as UnsafeProbeError).probeKind).toBe(badKind);
      }
    }

    const shellRaw = JSON.stringify({
      verdict: "probe",
      milestones: ["running shell check"],
      probe: { kind: "shell", command: "echo ok", timeoutMs: 2500 },
    });
    expect(() =>
      parseArbiterEnvelope(shellRaw, { allowShellProbe: false }),
    ).toThrow(UnsafeProbeError);
    expect(parseArbiterEnvelope(shellRaw)).toEqual({
      verdict: "probe",
      milestones: ["running shell check"],
      probe: { kind: "shell", command: "echo ok", timeoutMs: 2500 },
    });
  });

  it("strips markdown fences and parses valid typed envelopes and watch cleanup", () => {
    const fenced = [
      "```json",
      JSON.stringify({
        verdict: "probe",
        milestones: ["Need closer view of button"],
        probe: { kind: "roi_zoom", x: 120, y: 240, width: 300, height: 180 },
      }),
      "```",
    ].join("\n");

    const parsed = parseArbiterEnvelope(fenced);
    expect(parsed).toEqual({
      verdict: "probe",
      milestones: ["Need closer view of button"],
      probe: { kind: "roi_zoom", x: 120, y: 240, width: 300, height: 180 },
    });

    const cleanup = parseWatchCleanupEnvelope(
      '```json\n{"resolved":["Build finished"],"active":["Deploy approval"],"keepWatching":true}\n```',
    );
    expect(cleanup).toEqual({
      resolved: ["Build finished"],
      active: ["Deploy approval"],
      keepWatching: true,
    });

    expect(() =>
      parseArbiterEnvelope(
        JSON.stringify({ verdict: "probe", milestones: [] }),
      ),
    ).toThrow(ArbiterParseError);
  });
});

describe("ReadOnlyProbeExecutor security invariants", () => {
  let tmpBase: string;
  let workspaceDir: string;
  let outsideDir: string;

  beforeEach(() => {
    tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), "skydive-probe-sec-"));
    workspaceDir = path.join(tmpBase, "workspace");
    outsideDir = path.join(tmpBase, "outside");
    fs.mkdirSync(workspaceDir, { recursive: true });
    fs.mkdirSync(outsideDir, { recursive: true });

    fs.writeFileSync(
      path.join(workspaceDir, "README.md"),
      "Hello Linger Skydive workspace\n",
      "utf8",
    );
    fs.writeFileSync(
      path.join(workspaceDir, "large.txt"),
      "A".repeat(MAX_FILE_STAT_BYTES + 4096),
      "utf8",
    );
    fs.writeFileSync(
      path.join(workspaceDir, ".env"),
      "SECRET_TOKEN=top_secret\n",
      "utf8",
    );
    fs.writeFileSync(
      path.join(workspaceDir, ".env.local"),
      "API_KEY=local_secret\n",
      "utf8",
    );
    fs.mkdirSync(path.join(workspaceDir, ".ssh"), { recursive: true });
    fs.writeFileSync(
      path.join(workspaceDir, ".ssh", "id_rsa"),
      "PRIVATE KEY",
      "utf8",
    );
    fs.writeFileSync(
      path.join(workspaceDir, ".ssh", "id_ed25519"),
      "PRIVATE KEY",
      "utf8",
    );
    fs.writeFileSync(
      path.join(workspaceDir, "AuthKey_TEST.p8"),
      "PRIVATE KEY",
      "utf8",
    );
    fs.writeFileSync(path.join(workspaceDir, "cert.pem"), "PEM DATA", "utf8");
    fs.writeFileSync(path.join(workspaceDir, "bundle.p12"), "P12 DATA", "utf8");
    fs.writeFileSync(
      path.join(workspaceDir, "credentials.json"),
      '{"secret":"nope"}',
      "utf8",
    );
    fs.writeFileSync(
      path.join(workspaceDir, "login.keychain-db"),
      "KEYCHAIN",
      "utf8",
    );
    fs.writeFileSync(
      path.join(outsideDir, "secret.txt"),
      "OUTSIDE_SECRET_DATA",
      "utf8",
    );

    // Symlink inside workspace escaping to outsideDir
    fs.symlinkSync(
      path.join(outsideDir, "secret.txt"),
      path.join(workspaceDir, "escape-link.txt"),
    );
    // Symlink inside workspace aliasing .env under an innocent filename
    fs.symlinkSync(
      path.join(workspaceDir, ".env"),
      path.join(workspaceDir, "innocent-notes.txt"),
    );
  });

  afterEach(() => {
    fs.rmSync(tmpBase, { recursive: true, force: true });
  });

  it("reads normal workspace files and caps truncation at MAX_FILE_STAT_BYTES (16_384)", async () => {
    const executor = new ReadOnlyProbeExecutor({ workspaceRoot: workspaceDir });

    const readme = await executor.execute({
      kind: "file_stat",
      relativePath: "README.md",
    });
    expect(readme.ok).toBe(true);
    expect(readme.data?.content).toBe("Hello Linger Skydive workspace\n");
    expect(readme.data?.truncated).toBe(false);

    const large = await executor.execute({
      kind: "file_stat",
      relativePath: "large.txt",
      maxBytes: 999_999,
    });
    expect(large.ok).toBe(true);
    expect(large.data?.bytesRead).toBe(MAX_FILE_STAT_BYTES);
    expect(large.data?.truncated).toBe(true);
    expect((large.data?.content as string).length).toBe(MAX_FILE_STAT_BYTES);
  });

  it("blocks ../ path traversal, Windows-style traversal, absolute paths, and symlink escapes outside workspace", async () => {
    const executor = new ReadOnlyProbeExecutor({ workspaceRoot: workspaceDir });

    for (const traversalPath of [
      "../outside/secret.txt",
      "..\\outside\\secret.txt",
      "sub/../../outside/secret.txt",
      path.join(outsideDir, "secret.txt"),
      "/etc/passwd",
      "C:\\Windows\\System32\\drivers\\etc\\hosts",
    ]) {
      const res = await executor.execute({
        kind: "file_stat",
        relativePath: traversalPath,
      });
      expect(res.ok).toBe(false);
      expect(res.blocked).toBe(true);
      expect(res.reason).toBe("path_traversal_blocked");
    }

    const symlinkEscape = await executor.execute({
      kind: "file_stat",
      relativePath: "escape-link.txt",
    });
    expect(symlinkEscape.ok).toBe(false);
    expect(symlinkEscape.blocked).toBe(true);
    expect(symlinkEscape.reason).toBe("symlink_escape_blocked");
  });

  it("blocks .env, .ssh, id_rsa, id_ed25519, *.p8, *.pem, *.p12, keychain, credentials, and symlinks to secrets", async () => {
    const executor = new ReadOnlyProbeExecutor({ workspaceRoot: workspaceDir });

    for (const secretPath of [
      ".env",
      ".env.local",
      ".ssh/id_rsa",
      ".ssh/id_ed25519",
      "AuthKey_TEST.p8",
      "cert.pem",
      "bundle.p12",
      "credentials.json",
      "login.keychain-db",
      "innocent-notes.txt", // symlink pointing to .env
    ]) {
      const res = await executor.execute({
        kind: "file_stat",
        relativePath: secretPath,
      });
      expect(res.ok).toBe(false);
      expect(res.blocked).toBe(true);
      expect(res.reason).toBe("sensitive_path_blocked");
    }
  });

  it("always refuses file_stat during proactive watch turns", async () => {
    const executor = new ReadOnlyProbeExecutor({ workspaceRoot: workspaceDir });

    const res = await executor.execute(
      { kind: "file_stat", relativePath: "README.md" },
      { isProactiveWatchTurn: true },
    );
    expect(res.ok).toBe(false);
    expect(res.blocked).toBe(true);
    expect(res.reason).toBe("probes_disabled_in_watch_mode");
  });

  it("blocks non-allowlisted probe kinds and enforces allowShellProbe false vs true with timeout and truncation", async () => {
    const restricted = new ReadOnlyProbeExecutor({
      workspaceRoot: workspaceDir,
      allowShellProbe: false,
    });
    const fakeProbe = {
      kind: "bash",
      command: "ls",
    } as unknown as ReadOnlyProbe;

    const disallowed = await restricted.execute(fakeProbe);
    expect(disallowed.ok).toBe(false);
    expect(disallowed.blocked).toBe(true);
    expect(disallowed.reason).toBe("disallowed_probe_kind");

    const disabledShell = await restricted.execute({
      kind: "shell",
      command: "echo should_not_run",
    });
    expect(disabledShell.ok).toBe(false);
    expect(disabledShell.blocked).toBe(true);
    expect(disabledShell.reason).toBe("shell_probe_disabled");

    const isWin = process.platform === "win32";
    const enabled = new ReadOnlyProbeExecutor({
      workspaceRoot: workspaceDir,
      allowShellProbe: true,
      shellTimeoutMs: isWin ? 10_000 : 5_000,
      maxShellOutputChars: 64,
    });

    const watchBlocked = await enabled.execute(
      { kind: "shell", command: "echo nope" },
      { isProactiveWatchTurn: true },
    );
    expect(watchBlocked.ok).toBe(false);
    expect(watchBlocked.blocked).toBe(true);
    expect(watchBlocked.reason).toBe("probes_disabled_in_watch_mode");

    const okRes = await enabled.execute({
      kind: "shell",
      command: isWin
        ? "[Console]::Write('hello_shell_probe')"
        : "printf 'hello_shell_probe'",
    });
    expect(okRes.ok).toBe(true);
    expect(okRes.data?.exitCode).toBe(0);
    expect(okRes.data?.stdout).toBe("hello_shell_probe");
    expect(okRes.data?.truncated).toBe(false);

    const truncRes = await enabled.execute({
      kind: "shell",
      command: isWin
        ? "[Console]::Write('0' * 200)"
        : "printf '%0200d' 0",
    });
    expect(truncRes.ok).toBe(true);
    expect(truncRes.data?.truncated).toBe(true);
    expect((truncRes.data?.stdout as string).length).toBe(64);

    const timeoutExec = new ReadOnlyProbeExecutor({
      workspaceRoot: workspaceDir,
      allowShellProbe: true,
      shellTimeoutMs: 120,
    });
    const timedOut = await timeoutExec.execute({
      kind: "shell",
      command: isWin ? "Start-Sleep -Seconds 2" : "sleep 2",
      timeoutMs: 10_000,
    });
    expect(timedOut.ok).toBe(false);
    expect(timedOut.reason).toBe("shell_timeout");
    expect(timedOut.data?.timedOut).toBe(true);
  });

  it("unwraps Windows cmd /c wrappers, blocks Windows destructive shell commands, and decodes cp936/GBK fallback cleanly", async () => {
    // 1. Windows cmd /c unwrapping (only on win32; preserved verbatim on POSIX).
    expect(
      normalizeShellCommandForPlatform('cmd /c "dir C:\\Users"', "win32"),
    ).toBe("dir C:\\Users");
    expect(
      normalizeShellCommandForPlatform(
        "cmd.exe /d /s /c Get-ChildItem",
        "win32",
      ),
    ).toBe("Get-ChildItem");
    expect(
      normalizeShellCommandForPlatform('cmd /c "dir C:\\Users"', "darwin"),
    ).toBe('cmd /c "dir C:\\Users"');

    // 2. Windows cmd.exe & PowerShell catastrophic destructive patterns MUST be blocked.
    const dangerousWindowsCommands = [
      "rd /s /q C:\\Users",
      "rmdir C:\\Users\\Alice /s /q",
      'rd /s /q "C:\\"',
      "del /s /q %USERPROFILE%",
      "erase /f /s /q $env:USERPROFILE",
      "format C: /q",
      "format.com D: /fs:NTFS",
      "Remove-Item -Recurse -Force C:\\Users",
      "Remove-Item -Path C:\\Windows -Recurse",
      "ri C:\\ -r",
      'powershell -NoProfile -Command "rm -rec ~"',
      'cmd.exe /c "rd /s /q C:\\Windows"',
    ];
    for (const badCmd of dangerousWindowsCommands) {
      expect(
        findDangerousShellPattern(badCmd),
        `expected dangerous pattern for: ${badCmd}`,
      ).toBeDefined();
    }

    // Safe read-only Windows inspection commands MUST NOT be false-positived.
    for (const safeCmd of [
      "dir C:\\Users",
      "Get-ChildItem C:\\Users\\Alice\\Desktop",
      'cmd /c "dir /b C:\\Users"',
      "Remove-Item C:\\Users\\Alice\\AppData\\Local\\Temp\\scratch.tmp",
    ]) {
      expect(
        findDangerousShellPattern(safeCmd),
        `expected safe command: ${safeCmd}`,
      ).toBeUndefined();
    }

    const executor = new ReadOnlyProbeExecutor({
      workspaceRoot: workspaceDir,
      allowShellProbe: true,
    });
    const blockedWin = await executor.execute({
      kind: "shell",
      command: 'cmd /c "rd /s /q C:\\Users"',
    });
    expect(blockedWin.ok).toBe(false);
    expect(blockedWin.blocked).toBe(true);
    expect(blockedWin.reason).toBe("dangerous_shell_command");

    // 3. UTF-8 first + GBK (cp936) fallback decoding on Windows.
    const utf8Bytes = Buffer.from("UTF-8 正常输出", "utf8");
    expect(decodeShellOutputBytes(utf8Bytes, "win32")).toBe("UTF-8 正常输出");
    // "中文目录" in GBK / CP936: D6 D0 CE C4 C4 BF C2 BC (invalid UTF-8 sequence).
    const gbkBytes = Buffer.from([
      0xd6, 0xd0, 0xce, 0xc4, 0xc4, 0xbf, 0xc2, 0xbc,
    ]);
    expect(decodeShellOutputBytes(gbkBytes, "win32")).toBe("中文目录");
  });
});

describe("Shared Dual-Gear System Prompt Composer & Platform App Aliases", () => {
  it("builds deterministic, OS-tailored macOS vs Windows prompts with untrusted fence and zero Android/demo leakage", () => {
    const macNormA = buildSharedDualGearSystemPrompt({
      targetOs: "macos",
      coordSpace: "normalized",
    });
    const macNormB = buildSharedDualGearSystemPrompt({
      targetOs: "macos",
      coordSpace: "normalized",
    });
    const winPixel = buildSharedDualGearSystemPrompt({
      targetOs: "windows",
      coordSpace: "pixel",
    });

    // Deterministic byte-identical prompt for KV cache sharing across Reflex & Arbiter.
    expect(macNormA).toBe(macNormB);
    expect(macNormA).not.toBe(winPixel);

    // macOS vs Windows specific guidance.
    expect(macNormA).toContain("Target Operating System: macOS");
    expect(macNormA).toContain("cmd+...");
    expect(macNormA).toContain("Avoid `cmd+space`");
    expect(macNormA).toContain("0..1000");

    expect(winPixel).toContain("Target Operating System: Windows");
    expect(winPixel).toContain("ctrl+...");
    expect(winPixel).toContain("win+...");
    expect(winPixel).toContain("Pixel Space WxH");

    // Shared grammar, Arbiter rules, HUD vs OS drag separation, and security fence.
    for (const prompt of [macNormA, winPixel]) {
      expect(prompt).toContain("<gear:reflex>");
      expect(prompt).toContain("<gear:arbiter>");
      expect(prompt).toContain(UNTRUSTED_CONTEXT_OPEN_FENCE);
      expect(prompt).toContain("overlay_circle");
      expect(prompt).toContain("stroke");
      expect(prompt).toContain("ok=true");
      // Strictly no Android references and no hardcoded drawing-demo heuristics.
      expect(prompt).not.toMatch(/android|adb|apk/i);
      expect(prompt).not.toMatch(/flower|petal|daisy/i);
    }
  });

  it("resolves OS-tailored platform aliases and blocks destructive utterances", () => {
    // OS-specific targets
    expect(resolvePlatformAppAlias("open terminal", "macos")).toEqual({
      kind: "app",
      target: "Terminal",
    });
    expect(resolvePlatformAppAlias("open terminal", "windows")).toEqual({
      kind: "app",
      target: "Windows Terminal",
    });
    expect(resolvePlatformAppAlias("open Finder", "macos")).toEqual({
      kind: "app",
      target: "Finder",
    });
    expect(resolvePlatformAppAlias("open Finder", "windows")).toBeUndefined();
    expect(resolvePlatformAppAlias("open File Explorer", "windows")).toEqual({
      kind: "app",
      target: "File Explorer",
    });
    expect(resolvePlatformAppAlias("open Notes", "macos")).toEqual({
      kind: "app",
      target: "Notes",
    });
    expect(resolvePlatformAppAlias("open Notepad", "windows")).toEqual({
      kind: "app",
      target: "Notepad",
    });

    // Cross-platform apps & sites
    expect(resolvePlatformAppAlias("打开微信", "macos")).toEqual({
      kind: "app",
      target: "WeChat",
    });
    expect(resolvePlatformAppAlias("打开飞书", "windows")).toEqual({
      kind: "app",
      target: "Lark",
    });
    expect(resolvePlatformAppAlias("open VS Code", "macos")).toEqual({
      kind: "app",
      target: "Visual Studio Code",
    });
    expect(resolvePlatformAppAlias("open Chrome", "windows")).toEqual({
      kind: "app",
      target: "Google Chrome",
    });
    expect(resolvePlatformAppAlias("go to GitHub", "macos")).toEqual({
      kind: "url",
      target: "https://github.com",
    });
    expect(resolvePlatformAppAlias("open arXiv", "windows")).toEqual({
      kind: "url",
      target: "https://arxiv.org",
    });

    // Destructive English & Chinese utterances MUST be blocked.
    for (const destructive of [
      "delete Chrome",
      "remove VS Code",
      "open WeChat and send message",
      "pay in Chrome",
      "submit on GitHub",
      "quit Terminal",
      "close Finder",
      "删除微信",
      "打开飞书并发送消息",
      "支付订单",
      "退出终端",
      "关闭记事本",
    ]) {
      expect(resolvePlatformAppAlias(destructive, "macos")).toBeUndefined();
      expect(resolvePlatformAppAlias(destructive, "windows")).toBeUndefined();
    }
  });
});
