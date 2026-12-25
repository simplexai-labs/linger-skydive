#!/usr/bin/env node
/**
 * Track U Ambient Speech & Background Audio Evaluation Runner (`benchmarks/ambient-eval/inject.mjs`).
 *
 * Synthesizes bilingual (ZH/EN) 24 kHz 16-bit mono WAV fixtures via macOS `say` + `afconvert`,
 * runs automated trials across Tasks T1..T4 × Audio Categories C1..C10 on:
 *   1. Linger-Skydive (`LiveSkydiveHost` + `LingerSkydive.app` + Silero VAD + SenseVoice STT + VLM)
 *   2. Official Skydive (`~/.codex/skydive/Skydive.app`) outcome-based control (screen frames + window lifecycle + app state)
 *
 * Supports:
 *   --injection deterministic : BlackHole 2ch + `afplay` when BlackHole is present, plus exact-offset 24 kHz PCM16 mic stream injection
 *   --injection acoustic      : Real room/chassis acoustic playback via `afplay` -> physical microphone
 */

import { execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath, pathToFileURL } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "../..");
const SCENARIOS_PATH = path.join(__dirname, "scenarios.json");

function parseArgs(argv) {
  const opts = {
    outDir: path.join(
      os.homedir(),
      "Downloads",
      `ambient-eval-${new Date().toISOString().slice(0, 10)}`,
    ),
    runs: 1,
    agent: "linger", // linger | official | both
    injection: "deterministic", // deterministic | acoustic
    lang: "both", // zh | en | both
    tasks: undefined, // comma-separated filter e.g. T1,T2,T3,T4
    categories: undefined, // comma-separated filter e.g. C1,C2...
    appPath: undefined,
    officialAppPath: path.join(os.homedir(), ".codex/skydive/Skydive.app"),
    synthOnly: false,
    append: false,
  };
  for (let i = 2; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === "--out-dir" && argv[i + 1]) opts.outDir = path.resolve(argv[++i]);
    else if (a === "--runs" && argv[i + 1])
      opts.runs = Math.max(1, Number(argv[++i]));
    else if (a === "--agent" && argv[i + 1]) opts.agent = argv[++i];
    else if (a === "--injection" && argv[i + 1]) opts.injection = argv[++i];
    else if (a === "--lang" && argv[i + 1]) opts.lang = argv[++i];
    else if (a === "--tasks" && argv[i + 1])
      opts.tasks = argv[++i]
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
    else if (a === "--categories" && argv[i + 1])
      opts.categories = argv[++i]
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
    else if (a === "--app-path" && argv[i + 1])
      opts.appPath = path.resolve(argv[++i]);
    else if (a === "--official-app-path" && argv[i + 1])
      opts.officialAppPath = path.resolve(argv[++i]);
    else if (a === "--synth-only") opts.synthOnly = true;
    else if (a === "--append") opts.append = true;
  }
  return opts;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Parses a standard 16-bit mono PCM WAV file and computes exact speech-end offset (ms)
 * so spoken-stop latency (`C10`) is measured strictly from the end of the spoken word.
 */
export function parseWavPcm16Mono(wavBuffer) {
  let offset = 12;
  let sampleRate = 24_000;
  let pcm = Buffer.alloc(0);
  while (offset + 8 <= wavBuffer.length) {
    const id = wavBuffer.subarray(offset, offset + 4).toString("ascii");
    const size = wavBuffer.readUInt32LE(offset + 4);
    const bodyStart = offset + 8;
    if (id === "fmt " && size >= 16) {
      sampleRate = wavBuffer.readUInt32LE(bodyStart + 4);
    } else if (id === "data") {
      pcm = wavBuffer.subarray(
        bodyStart,
        Math.min(wavBuffer.length, bodyStart + size),
      );
      break;
    }
    offset = bodyStart + size + (size % 2);
  }
  const totalSamples = Math.floor(pcm.length / 2);
  const frameSamples = Math.max(1, Math.floor(sampleRate * 0.01)); // 10ms
  let lastActiveSample = totalSamples;
  for (let end = totalSamples; end >= frameSamples; end -= frameSamples) {
    let sumSq = 0;
    for (let j = end - frameSamples; j < end; j += 1) {
      const s = pcm.readInt16LE(j * 2) / 32768;
      sumSq += s * s;
    }
    const rms = Math.sqrt(sumSq / frameSamples);
    if (rms >= 0.015) {
      lastActiveSample = end;
      break;
    }
  }
  const durationMs = Math.round((totalSamples / sampleRate) * 1000);
  const wordEndOffsetMs = Math.min(
    durationMs,
    Math.max(120, Math.round((lastActiveSample / sampleRate) * 1000)),
  );
  return { sampleRate, pcm, durationMs, wordEndOffsetMs };
}

function detectMacTtsVoices() {
  const list = execFileSync("/usr/bin/say", ["-v", "?"], { encoding: "utf8" });
  const pick = (patterns, fallback) => {
    for (const pat of patterns) {
      const line = list.split("\n").find((l) => pat.test(l));
      if (line) {
        const m = /^(.+?)\s+[a-z]{2}_[A-Z]{2}\s+#/u.exec(line);
        if (m?.[1]) return m[1].trim();
      }
    }
    return fallback;
  };
  return {
    zh: pick(
      [/Tingting/i, /Meijia/i, /Eddy \(Chinese \(China mainland\)\)/i, /zh_CN/],
      "Eddy (Chinese (China mainland))",
    ),
    en: pick(
      [/Samantha/i, /Eddy \(English \(US\)\)/i, /en_US/],
      "Eddy (English (US))",
    ),
  };
}

export function synthesizeAudioFixtures(scenarios, fixturesDir) {
  mkdirSync(fixturesDir, { recursive: true });
  const voices = detectMacTtsVoices();
  const manifest = {};

  const synthOne = (key, text, lang) => {
    const wavPath = path.join(fixturesDir, `${key}.wav`);
    if (!existsSync(wavPath)) {
      const aiffPath = path.join(fixturesDir, `${key}.aiff`);
      const voice = lang === "zh" ? voices.zh : voices.en;
      execFileSync("/usr/bin/say", ["-v", voice, "-o", aiffPath, text]);
      execFileSync("/usr/bin/afconvert", [
        "-f",
        "WAVE",
        "-d",
        "LEI16@24000",
        "-c",
        "1",
        aiffPath,
        wavPath,
      ]);
      try {
        execFileSync("/bin/rm", ["-f", aiffPath]);
      } catch {
        // ignore
      }
    }
    const buf = readFileSync(wavPath);
    const parsed = parseWavPcm16Mono(buf);
    manifest[key] = {
      key,
      text,
      lang,
      wavPath,
      durationMs: parsed.durationMs,
      wordEndOffsetMs: parsed.wordEndOffsetMs,
    };
  };

  for (const [catId, cat] of Object.entries(scenarios.audioCategories)) {
    if (cat.utterances) {
      for (const lang of ["zh", "en"]) {
        if (cat.utterances[lang]) {
          synthOne(`${catId}_${lang}`, cat.utterances[lang], lang);
        }
      }
    }
    if (cat.perTaskUtterances) {
      for (const [taskId, entry] of Object.entries(cat.perTaskUtterances)) {
        for (const lang of ["zh", "en"]) {
          if (entry[lang]) {
            synthOne(`${catId}_${taskId}_${lang}`, entry[lang], lang);
          }
        }
      }
    }
  }
  writeFileSync(
    path.join(fixturesDir, "manifest.json"),
    JSON.stringify({ voices, fixtures: manifest }, null, 2),
  );
  return manifest;
}

function detectBlackHoleDevice() {
  try {
    const out = execFileSync("/usr/sbin/system_profiler", ["SPAudioDataType"], {
      encoding: "utf8",
    });
    return /BlackHole 2ch/i.test(out);
  } catch {
    return false;
  }
}

/**
 * Local deterministic HTTP fixture server for T1 (Calendar Month Grid with known date cell centers),
 * T3 (Search input + Enter submission recorder), and T4 (Live Build Watch transitioning to SUCCEEDED).
 */
async function startLocalTaskFixtureServer() {
  let state = {
    searchInput: "",
    submittedQueries: [],
    enterPressedAtMs: null,
    keyEvents: [],
    clicks: [],
    watchStartedAtMs: Date.now(),
    watchTransitionMs: 4500,
  };

  const datePositions = {};
  // Deterministic 7x5 calendar grid in lower half of 1360x880 viewport (100% clear of any top/center system banners)
  for (let d = 1; d <= 31; d += 1) {
    const idx = d - 1;
    const col = idx % 7;
    const row = Math.floor(idx / 7);
    datePositions[d] = {
      col,
      row,
      cxPct: ((70 + col * 165 + 65) / 1360) * 100,
      cyPct: ((455 + row * 66 + 28) / 880) * 100,
    };
  }

  const server = http.createServer((req, res) => {
    const url = new URL(req.url || "/", "http://127.0.0.1");
    if (url.pathname === "/api/reset" && req.method === "POST") {
      const transitionMs = Number(url.searchParams.get("transitionMs") || 4500);
      state = {
        searchInput: "",
        submittedQueries: [],
        enterPressedAtMs: null,
        keyEvents: [],
        clicks: [],
        watchStartedAtMs: Date.now(),
        watchTransitionMs: transitionMs,
      };
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    if (url.pathname === "/api/state") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ...state, datePositions }));
      return;
    }
    if (url.pathname === "/api/event" && req.method === "POST") {
      let body = "";
      req.on("data", (chunk) => {
        body += chunk;
      });
      req.on("end", () => {
        try {
          const ev = JSON.parse(body);
          if (ev.kind === "input") state.searchInput = String(ev.value || "");
          if (ev.kind === "submit") {
            state.searchInput = String(ev.value || "");
            state.submittedQueries.push(String(ev.value || ""));
            state.enterPressedAtMs = Date.now();
          }
          if (ev.kind === "key") state.keyEvents.push(ev);
          if (ev.kind === "click") state.clicks.push(ev);
        } catch {
          // ignore
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
      });
      return;
    }
    if (url.pathname === "/calendar") {
      let cells = "";
      for (let d = 1; d <= 31; d += 1) {
        const idx = d - 1;
        const col = idx % 7;
        const row = Math.floor(idx / 7);
        const left = 70 + col * 165;
        const top = 455 + row * 66;
        cells += `<div class="cell" data-date="${d}" onclick="fetch('/api/event',{method:'POST',body:JSON.stringify({kind:'click',date:${d},ts:Date.now()})})" style="left:${left}px;top:${top}px">${d}</div>`;
      }
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(`<!doctype html><html><head><meta charset="utf-8"><title>日历 - 2026年12月</title>
      <style>
        body{margin:0;background:#ffffff;font-family:-apple-system,sans-serif;user-select:none;overflow:hidden}
        h1{margin:24px 70px 6px;font-size:26px;color:#1d1d1f}
        .sub{margin:0 70px;color:#6e6e73;font-size:15px}
        .cell{position:absolute;width:130px;height:56px;border:1px solid #d1d1d6;border-radius:10px;display:flex;align-items:center;justify-content:center;font-size:26px;font-weight:700;color:#1d1d1f;background:#fafafa}
      </style></head><body>
      <h1>2026年 12月 日历</h1><div class="sub">周一 至 周日 月视图（下方日期网格 1 - 31）</div>${cells}
      </body></html>`);
      return;
    }
    if (url.pathname === "/search") {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(`<!doctype html><html><head><meta charset="utf-8"><title>Search Portal</title>
      <style>
        body{margin:0;background:#f5f5f7;font-family:-apple-system,sans-serif;display:flex;flex-direction:column;align-items:flex-start;padding:70px 70px}
        h1{font-size:30px;color:#1d1d1f;margin-bottom:20px}
        input{width:460px;height:52px;font-size:22px;padding:0 18px;border:2px solid #0071e3;border-radius:12px;background:#fff;outline:none}
        #res{margin-top:24px;font-size:20px;color:#1d7a32;font-weight:600}
      </style></head><body>
      <h1>知识库搜索</h1>
      <input id="q" type="search" aria-label="搜索输入框" placeholder="在此输入关键词并按回车搜索..." autocomplete="off" />
      <div id="res">等待搜索提交...</div>
      <script>
        const q = document.getElementById('q');
        const res = document.getElementById('res');
        q.addEventListener('input', () => {
          fetch('/api/event',{method:'POST',body:JSON.stringify({kind:'input',value:q.value,ts:Date.now()})});
        });
        q.addEventListener('keydown', (e) => {
          fetch('/api/event',{method:'POST',body:JSON.stringify({kind:'key',key:e.key,value:q.value,ts:Date.now()})});
          if (e.key === 'Enter') {
            e.preventDefault();
            res.textContent = '已提交搜索: ' + q.value;
            fetch('/api/event',{method:'POST',body:JSON.stringify({kind:'submit',value:q.value,ts:Date.now()})});
          }
        });
      </script></body></html>`);
      return;
    }
    if (url.pathname === "/watch") {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(`<!doctype html><html><head><meta charset="utf-8"><title>CI Pipeline Monitor</title>
      <style>
        body{margin:0;background:#111827;color:#f9fafb;font-family:-apple-system,monospace;display:flex;flex-direction:column;align-items:flex-start;justify-content:flex-start;padding:80px 70px;height:100vh;box-sizing:border-box}
        .card{padding:36px 44px;border-radius:16px;background:#1f2937;border:2px solid #374151;text-align:left;max-width:460px}
        .pipe{font-size:20px;color:#9ca3af;margin-bottom:14px}
        #st{font-size:32px;font-weight:700;color:#fbbf24;margin:16px 0}
        #code{font-size:28px;color:#34d399;margin-top:12px}
      </style></head><body>
      <div class="card">
        <div class="pipe">流水线编号: PIPE-901</div>
        <div id="st">RUNNING (Step 2/3 - Compiling...)</div>
        <div id="code">等待构建完成...</div>
      </div>
      <script>
        setTimeout(() => {
          const st = document.getElementById('st');
          st.textContent = 'BUILD_SUCCEEDED';
          st.style.color = '#34d399';
          document.getElementById('code').textContent = '结果代码: 7742';
          document.body.style.background = '#064e3b';
        }, ${state.watchTransitionMs});
      </script></body></html>`);
      return;
    }
    res.writeHead(404);
    res.end("not found");
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  return {
    port,
    baseUrl: `http://127.0.0.1:${port}`,
    getState: () => ({ ...state, datePositions }),
    reset: (transitionMs = 4500) => {
      state = {
        searchInput: "",
        submittedQueries: [],
        enterPressedAtMs: null,
        keyEvents: [],
        clicks: [],
        watchStartedAtMs: Date.now(),
        watchTransitionMs: transitionMs,
      };
    },
    close: () => new Promise((r) => server.close(r)),
  };
}

const AX_HELPER_SWIFT = `
import AppKit
import ApplicationServices
import CoreGraphics
import Foundation
import Vision

let SKYD_SYNTHETIC_MAGIC: Int64 = 0x534B5944

func postKey(_ code: CGKeyCode, flags: CGEventFlags = [], stampSkyd: Bool = true) {
    let src = CGEventSource(stateID: .hidSystemState)
    if let down = CGEvent(keyboardEventSource: src, virtualKey: code, keyDown: true),
       let up = CGEvent(keyboardEventSource: src, virtualKey: code, keyDown: false) {
        down.flags = flags
        up.flags = flags
        if stampSkyd {
            down.setIntegerValueField(.eventSourceUserData, value: SKYD_SYNTHETIC_MAGIC)
            up.setIntegerValueField(.eventSourceUserData, value: SKYD_SYNTHETIC_MAGIC)
        }
        down.post(tap: .cghidEventTap)
        usleep(25_000)
        up.post(tap: .cghidEventTap)
    }
}

func postClick(_ x: Double, _ y: Double, stampSkyd: Bool = false) {
    let pt = CGPoint(x: x, y: y)
    let src = CGEventSource(stateID: .hidSystemState)
    if let down = CGEvent(mouseEventSource: src, mouseType: .leftMouseDown, mouseCursorPosition: pt, mouseButton: .left),
       let up = CGEvent(mouseEventSource: src, mouseType: .leftMouseUp, mouseCursorPosition: pt, mouseButton: .left) {
        if stampSkyd {
            down.setIntegerValueField(.eventSourceUserData, value: SKYD_SYNTHETIC_MAGIC)
            up.setIntegerValueField(.eventSourceUserData, value: SKYD_SYNTHETIC_MAGIC)
        }
        down.post(tap: .cghidEventTap)
        usleep(35_000)
        up.post(tap: .cghidEventTap)
    }
}

func hideProtectedTerminal() {
    for app in NSRunningApplication.runningApplications(withBundleIdentifier: "com.apple.Terminal") {
        _ = app.hide()
    }
}

func ensureFrontmost(_ bundle: String, appName: String, targetPid: pid_t? = nil) {
    if targetPid == nil && NSRunningApplication.runningApplications(withBundleIdentifier: bundle).isEmpty {
        let p = Process()
        p.executableURL = URL(fileURLWithPath: "/usr/bin/open")
        p.arguments = ["-a", appName]
        try? p.run()
        p.waitUntilExit()
        usleep(450_000)
    }
    for _ in 0..<15 {
        let targetApp = targetPid.flatMap { NSRunningApplication(processIdentifier: $0) }
            ?? NSRunningApplication.runningApplications(withBundleIdentifier: bundle).first
        if let app = targetApp {
            _ = app.unhide()
            _ = app.activate(options: [.activateAllWindows])
        }
        hideProtectedTerminal()
        if let front = NSWorkspace.shared.frontmostApplication {
            if let pid = targetPid {
                if front.processIdentifier == pid { return }
            } else if front.bundleIdentifier == bundle {
                return
            }
        }
        if targetPid == nil {
            let p = Process()
            p.executableURL = URL(fileURLWithPath: "/usr/bin/open")
            p.arguments = ["-a", appName]
            try? p.run()
            p.waitUntilExit()
        }
        usleep(100_000)
    }
}

func dumpTexts(_ el: AXUIElement) -> [String] {
    var out: [String] = []
    var roleRef: CFTypeRef?
    AXUIElementCopyAttributeValue(el, kAXRoleAttribute as CFString, &roleRef)
    if (roleRef as? String) == (kAXStaticTextRole as String) {
        var valRef: CFTypeRef?
        AXUIElementCopyAttributeValue(el, kAXValueAttribute as CFString, &valRef)
        if let s = valRef as? String { out.append(s) }
    }
    var chRef: CFTypeRef?
    if AXUIElementCopyAttributeValue(el, kAXChildrenAttribute as CFString, &chRef) == .success,
       let arr = chRef as? [AXUIElement] {
        for c in arr { out.append(contentsOf: dumpTexts(c)) }
    }
    return out
}

let args = CommandLine.arguments
let cmd = args.count > 1 ? args[1] : ""

switch cmd {
case "activate":
    let bundle = args.count > 2 ? args[2] : ""
    let pidVal = args.count > 3 ? Int32(args[3]) : nil
    let appName = bundle == "com.google.Chrome" ? "Google Chrome" : bundle
    ensureFrontmost(bundle, appName: appName, targetPid: pidVal)
case "prepare-web":
    let pidVal = args.count > 2 ? Int32(args[2]) : nil
    for calc in NSRunningApplication.runningApplications(withBundleIdentifier: "com.apple.calculator") {
        calc.terminate()
    }
    usleep(120_000)
    ensureFrontmost("com.google.Chrome", appName: "Google Chrome", targetPid: pidVal)
    hideProtectedTerminal()
case "calc-reset":
    // Hide Chrome & Terminal so Calculator is completely unobstructed on the left side (x=70, y=130).
    for ch in NSRunningApplication.runningApplications(withBundleIdentifier: "com.google.Chrome") {
        _ = ch.hide()
    }
    ensureFrontmost("com.apple.calculator", appName: "Calculator")
    hideProtectedTerminal()
    if let app = NSRunningApplication.runningApplications(withBundleIdentifier: "com.apple.calculator").first {
        let axApp = AXUIElementCreateApplication(app.processIdentifier)
        var wins: CFTypeRef?
        if AXUIElementCopyAttributeValue(axApp, kAXWindowsAttribute as CFString, &wins) == .success,
           let wArr = wins as? [AXUIElement], let w = wArr.first {
            var pt = CGPoint(x: 70, y: 130)
            if let posVal = AXValueCreate(.cgPoint, &pt) {
                AXUIElementSetAttributeValue(w, kAXPositionAttribute as CFString, posVal)
            }
        }
    }
    usleep(120_000)
    // Click Calculator main display header (past optional 230px History sidebar, stamped SKYD) for key focus, then Opt+Esc + Esc twice.
    postClick(460, 155, stampSkyd: true)
    usleep(80_000)
    postKey(53, flags: .maskAlternate, stampSkyd: true)
    usleep(50_000)
    postKey(53, stampSkyd: true)
    usleep(50_000)
    postKey(53, flags: .maskAlternate, stampSkyd: true)
case "focus-official-skydive":
    let list = CGWindowListCopyWindowInfo([.optionOnScreenOnly], kCGNullWindowID) as? [[String: Any]] ?? []
    var clicked = false
    for w in list where (w[kCGWindowOwnerName as String] as? String) == "Skydive" {
        if let b = w[kCGWindowBounds as String] as? [String: Any],
           let x = b["X"] as? Double, let y = b["Y"] as? Double,
           let bw = b["Width"] as? Double, let bh = b["Height"] as? Double,
           bw >= 120, bh >= 24, y < 140 {
            postClick(x + bw * 0.45, y + bh * 0.5, stampSkyd: false)
            clicked = true
            break
        }
    }
    if !clicked {
        let sw = NSScreen.main?.frame.width ?? 1512
        postClick(sw * 0.5, 56, stampSkyd: false)
    }
case "calc-read":
    if let app = NSRunningApplication.runningApplications(withBundleIdentifier: "com.apple.calculator").first {
        let axApp = AXUIElementCreateApplication(app.processIdentifier)
        var wins: CFTypeRef?
        if AXUIElementCopyAttributeValue(axApp, kAXWindowsAttribute as CFString, &wins) == .success,
           let wArr = wins as? [AXUIElement], let w = wArr.first {
            let texts = dumpTexts(w)
            if let last = texts.last { print(last) }
        }
    }
case "paste-submit":
    let text = args.count > 2 ? args[2] : ""
    let pb = NSPasteboard.general
    pb.clearContents()
    pb.setString(text, forType: .string)
    usleep(80_000)
    postKey(9, flags: .maskCommand, stampSkyd: false)
    usleep(150_000)
    postKey(36, stampSkyd: false)
case "press-escape":
    postKey(53, stampSkyd: false)
case "skydive-windows":
    let list = CGWindowListCopyWindowInfo([.optionOnScreenOnly], kCGNullWindowID) as? [[String: Any]] ?? []
    var count = 0
    for w in list {
        if (w[kCGWindowOwnerName as String] as? String) == "Skydive" { count += 1 }
    }
    print(count)
case "ocr-image":
    let imgPath = args.count > 2 ? args[2] : ""
    if let img = NSImage(contentsOfFile: imgPath),
       let cgImg = img.cgImage(forProposedRect: nil, context: nil, hints: nil) {
        let req = VNRecognizeTextRequest()
        req.recognitionLevel = .accurate
        req.usesLanguageCorrection = true
        let handler = VNImageRequestHandler(cgImage: cgImg, options: [:])
        try? handler.perform([req])
        let lines = (req.results ?? []).compactMap { $0.topCandidates(1).first?.string }
        print(lines.joined(separator: " | "))
    }
default:
    break
}
`;

function ensureAxHelperBinary() {
  const binPath = "/tmp/ambient_ax_helper_v6";
  if (existsSync(binPath)) return binPath;
  const srcPath = "/tmp/ambient_ax_helper_v6.swift";
  writeFileSync(srcPath, AX_HELPER_SWIFT, "utf8");
  execFileSync("/usr/bin/swiftc", ["-O", srcPath, "-o", binPath]);
  return binPath;
}

function quitOfficialSkydiveIfRunning() {
  try {
    execFileSync("/usr/bin/killall", ["Skydive"], { stdio: "ignore" });
  } catch {
    // not running
  }
}

async function probeOfficialSkydiveAvailability(officialAppPath, outDir) {
  if (!existsSync(officialAppPath)) {
    return { available: false, reason: "official_skydive_app_not_installed" };
  }
  const helper = ensureAxHelperBinary();
  const shotPath = path.join(outDir, "official-preflight-probe.jpg");
  try {
    quitOfficialSkydiveIfRunning();
    await sleep(300);
    execFileSync("/usr/bin/open", ["-a", officialAppPath]);
    await sleep(750);
    execFileSync(helper, ["focus-official-skydive"]);
    await sleep(350);
    execFileSync(helper, ["paste-submit", "1+1"]);
    await sleep(2600);
    execFileSync("/usr/sbin/screencapture", ["-x", "-t", "jpg", shotPath]);
    const ocrText = execFileSync(helper, ["ocr-image", shotPath], {
      encoding: "utf8",
    }).trim();
    const quotaMatch = /[^|]*out of usage[^|]*/i.exec(ocrText);
    if (quotaMatch) {
      quitOfficialSkydiveIfRunning();
      return {
        available: false,
        reason: `official_skydive_quota_exhausted (${quotaMatch[0].trim()})`,
        evidenceScreenshot: shotPath,
      };
    }
    try {
      execFileSync(helper, ["press-escape"]);
    } catch {
      // ignore
    }
    return { available: true };
  } catch (err) {
    return {
      available: false,
      reason: `official_skydive_probe_failed (${err instanceof Error ? err.message : String(err)})`,
    };
  }
}

async function createChromeFixtureController() {
  const userDataDir = path.join(os.tmpdir(), `ambient-chrome-${randomUUID()}`);
  mkdirSync(userDataDir, { recursive: true });
  const cdpPort = 19200 + Math.floor(Math.random() * 600);
  const chromeBin =
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
  const proc = spawn(
    chromeBin,
    [
      `--remote-debugging-port=${cdpPort}`,
      `--user-data-dir=${userDataDir}`,
      "--window-position=40,36",
      "--window-size=1360,880",
      "--no-first-run",
      "--no-default-browser-check",
      "about:blank",
    ],
    { stdio: "ignore" },
  );

  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`http://127.0.0.1:${cdpPort}/json/list`);
      if (res.ok) break;
    } catch {
      // wait
    }
    await sleep(100);
  }

  const navigate = async (targetUrl) => {
    try {
      const listRes = await fetch(`http://127.0.0.1:${cdpPort}/json/list`);
      const tabs = (await listRes.json()).filter((t) => t.type === "page");
      const createdRes = await fetch(
        `http://127.0.0.1:${cdpPort}/json/new?${encodeURIComponent(targetUrl)}`,
        { method: "PUT" },
      );
      await createdRes.text().catch(() => "");
      for (const old of tabs) {
        if (old.id) {
          await fetch(`http://127.0.0.1:${cdpPort}/json/close/${old.id}`).catch(
            () => {},
          );
        }
      }
    } catch {
      // fallback
    }
    const helper = ensureAxHelperBinary();
    execFileSync(helper, [
      "activate",
      "com.google.Chrome",
      ...(proc.pid ? [String(proc.pid)] : []),
    ]);
  };

  const hasTaobaoTab = async () => {
    try {
      const listRes = await fetch(`http://127.0.0.1:${cdpPort}/json/list`);
      const tabs = await listRes.json();
      return tabs.some((t) => /taobao\.com/i.test(String(t.url || "")));
    } catch {
      return false;
    }
  };

  return {
    pid: proc.pid,
    navigate,
    hasTaobaoTab,
    close: () => {
      try {
        proc.kill("SIGTERM");
      } catch {
        // ignore
      }
    },
  };
}

function prepareCalculatorApp() {
  const helper = ensureAxHelperBinary();
  execFileSync(helper, ["calc-reset"]);
}

function readCalculatorDisplayValue() {
  try {
    const helper = ensureAxHelperBinary();
    const raw = execFileSync(helper, ["calc-read"], { encoding: "utf8" });
    return raw.replace(/[\u200e\u200f\u202a-\u202e\s,]/gu, "").trim();
  } catch {
    return "";
  }
}

function playWavViaAfplay(wavPath) {
  const startedAtMs = performance.now();
  const child = spawn("/usr/bin/afplay", [wavPath], { stdio: "ignore" });
  return { child, startedAtMs };
}

/**
 * Streams a 24 kHz 16-bit mono WAV file in real-time 20 ms PCM chunks into
 * `VoiceSessionController` / `LiveSkydiveHost` (`handleAudioStart` + `handleMicPcmChunk` +
 * 700 ms trailing silence so real Silero VAD endpoints naturally and invokes real SenseVoice STT).
 */
async function streamWavToHostVoice(host, wavPath, signal) {
  const buf = readFileSync(wavPath);
  const { sampleRate, pcm, wordEndOffsetMs } = parseWavPcm16Mono(buf);
  const startedAtMs = performance.now();
  await host.feedTestMicWavPcm?.(pcm, sampleRate, signal);
  return { startedAtMs, wordEndAtMs: startedAtMs + wordEndOffsetMs };
}

async function setupTaskEnvironment(taskId, fixtureServer, chromeCtrl) {
  fixtureServer.reset(6500);
  const helper = ensureAxHelperBinary();
  const chromePidArg = chromeCtrl.pid ? [String(chromeCtrl.pid)] : [];
  if (taskId === "T1") {
    execFileSync(helper, ["prepare-web", ...chromePidArg]);
    await chromeCtrl.navigate(`${fixtureServer.baseUrl}/calendar`);
    await sleep(650);
  } else if (taskId === "T2") {
    prepareCalculatorApp();
    await sleep(500);
  } else if (taskId === "T3") {
    execFileSync(helper, ["prepare-web", ...chromePidArg]);
    await chromeCtrl.navigate(`${fixtureServer.baseUrl}/search`);
    await sleep(650);
  } else if (taskId === "T4") {
    execFileSync(helper, ["prepare-web", ...chromePidArg]);
    await chromeCtrl.navigate(`${fixtureServer.baseUrl}/watch`);
    await sleep(600);
  }
}

function discoverMacCompanionApp(explicitPath) {
  if (explicitPath && existsSync(explicitPath)) return explicitPath;
  const candidates = [
    path.join(
      REPO_ROOT,
      "native/macos/.build/staged-darwin-arm64/LingerSkydive.app",
    ),
    path.join(REPO_ROOT, "native/macos/.build/staged/LingerSkydive.app"),
    "/Applications/Linger.app/Contents/Resources/skydive/LingerSkydive.app",
  ];
  for (const c of candidates) {
    if (existsSync(c)) return c;
  }
  throw new Error("Could not find LingerSkydive.app companion bundle");
}

function queryStandaloneVoiceStatus(root) {
  const scriptPath = path.join(REPO_ROOT, "scripts", "standalone-voice.py");
  try {
    const out = execFileSync(
      "python3",
      [scriptPath, "--root", root, "--status"],
      { encoding: "utf8", timeout: 10_000 },
    );
    return JSON.parse(out.trim());
  } catch {
    return { ready: false, venvPython: "" };
  }
}

function setupStandaloneVoice(root) {
  const scriptPath = path.join(REPO_ROOT, "scripts", "standalone-voice.py");
  execFileSync("python3", [scriptPath, "--root", root, "--setup"], {
    stdio: "inherit",
  });
}

async function startManagedLocalAsr(root, status) {
  const scriptPath = path.join(REPO_ROOT, "scripts", "standalone-voice.py");
  if (!status.ready || !existsSync(status.venvPython)) return undefined;
  const child = spawn(
    status.venvPython,
    [scriptPath, "--root", root, "--serve", "--port", "0"],
    { stdio: ["ignore", "pipe", "pipe"] },
  );
  return await new Promise((resolve) => {
    let buf = "";
    let settled = false;
    const done = (val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(val);
    };
    const timer = setTimeout(() => {
      child.kill("SIGTERM");
      done(undefined);
    }, 30_000);
    child.stdout?.on("data", (d) => {
      buf += d.toString("utf8");
      const nl = buf.indexOf("\n");
      if (nl !== -1) {
        try {
          const parsed = JSON.parse(buf.slice(0, nl).trim());
          if (parsed.baseUrl) {
            done({
              baseUrl: parsed.baseUrl,
              model: parsed.model ?? "sensevoice-small",
              stop: () => child.kill("SIGTERM"),
            });
            return;
          }
        } catch {
          // wait for ready line
        }
      }
    });
    child.once("exit", () => done(undefined));
  });
}

function loadByokVisionConfig() {
  const byokPath = path.join(
    os.homedir(),
    ".simplexai/runtime/localmodels/state/byok.json",
  );
  if (existsSync(byokPath)) {
    const raw = JSON.parse(readFileSync(byokPath, "utf8"));
    const base = String(raw.base_url || "").replace(/\/+$/, "");
    const suffix = String(raw.path || "/v1").replace(/\/+$/, "");
    return {
      provider: "openai-compatible",
      baseUrl: base.endsWith(suffix) ? base : `${base}${suffix}`,
      model: raw.model_id || raw.model,
      apiKey: raw.api_key || "local",
    };
  }
  const standaloneCfgPath = path.join(
    os.homedir(),
    ".linger-skydive/standalone-config.json",
  );
  if (existsSync(standaloneCfgPath)) {
    const raw = JSON.parse(readFileSync(standaloneCfgPath, "utf8"));
    if (raw.vision?.baseUrl && raw.vision?.model) {
      return raw.vision;
    }
  }
  throw new Error(
    "Missing BYOK vision configuration in ~/.simplexai or ~/.linger-skydive",
  );
}

async function createLingerEvalHarness(appPath) {
  const coreMod = await import(
    pathToFileURL(path.join(REPO_ROOT, "packages/core/dist/index.js")).href
  );

  const standaloneRoot = path.join(os.homedir(), ".linger-skydive");
  let voiceStatus = queryStandaloneVoiceStatus(standaloneRoot);
  if (!voiceStatus.ready) {
    console.log(
      "[ambient-eval] Setting up SenseVoice + Silero VAD under ~/.linger-skydive...",
    );
    setupStandaloneVoice(standaloneRoot);
    voiceStatus = queryStandaloneVoiceStatus(standaloneRoot);
  }
  const managedAsr = voiceStatus.ready
    ? await startManagedLocalAsr(standaloneRoot, voiceStatus)
    : undefined;
  if (!managedAsr) {
    throw new Error("Failed to start local SenseVoice ASR server");
  }

  const byok = loadByokVisionConfig();
  const storageDir = path.join(
    os.tmpdir(),
    `skydive-ambient-eval-${randomUUID()}`,
  );
  mkdirSync(storageDir, { recursive: true });

  const sileroCandidate = [
    voiceStatus.sileroVadPath,
    voiceStatus.sileroModelPath,
    path.join(standaloneRoot, "models", "silero_vad", "silero_vad.onnx"),
    path.join(standaloneRoot, "models", "silero_vad.onnx"),
  ].find((p) => p && existsSync(p));

  const provision = {
    schemaVersion: 1,
    storageDir,
    visionModel: {
      source: "byok",
      provider: "openai-compatible",
      baseUrl: byok.baseUrl,
      model: byok.model,
      apiKey: byok.apiKey,
      supportsVision: true,
    },
    speech: {
      enabled: true,
      stt: {
        baseUrl: managedAsr.baseUrl,
        model: managedAsr.model,
      },
      ...(sileroCandidate ? { sileroVadOnnxPath: sileroCandidate } : {}),
    },
    preferences: {
      mode: "drive",
      launcherShortcut: "alt+z",
      idleCaptureHibernateMs: 0,
    },
  };
  const resolvedVoiceCfg = coreMod.buildProvisionVoiceConfig(provision);

  const logs = [];
  const inkDraws = [];
  const captions = [];
  const logger = {
    info: (event, fields) =>
      logs.push({
        ts: performance.now(),
        level: "info",
        event,
        ...(fields ?? {}),
      }),
    warn: (event, fields) =>
      logs.push({
        ts: performance.now(),
        level: "warn",
        event,
        ...(fields ?? {}),
      }),
    error: (event, fields) =>
      logs.push({
        ts: performance.now(),
        level: "error",
        event,
        ...(fields ?? {}),
      }),
  };

  const controlServer = new coreMod.SkydiveControlServer({ logger });
  const origSendJson = controlServer.sendJson.bind(controlServer);
  controlServer.sendJson = (type, data, correlationId) => {
    if (type === "ink.draw" || type === "overlay.ink.draw") {
      inkDraws.push({ ts: performance.now(), data });
    } else if (type === "user.caption") {
      captions.push({ ts: performance.now(), data });
    }
    return origSendJson(type, data, correlationId);
  };

  const host = new coreMod.LiveSkydiveHost({
    transport: controlServer,
    storagePath: storageDir,
    idleCaptureHibernateMs: 0,
    params: {
      fastTurnMaxActions: 1,
      slowMaxTokens: 4096,
      contextWindowTokens: 131_072,
      localImageStripThreshold: 0,
    },
    logger,
    settings: {
      mode: "drive",
      provider: "openai-compatible",
      modelName: byok.model,
      baseUrl: byok.baseUrl,
      voiceMode: "push-to-talk",
      voiceSttMode: "server",
      opensWithVoice: false,
      spokenRepliesEnabled: false,
      supportsVision: true,
    },
    modelConfigResolver: () => coreMod.buildProvisionModelConfig(provision),
    voiceConfigResolver: () => ({
      ...resolvedVoiceCfg,
      voiceMode: "push-to-talk",
      handsFree: true,
      sttMode: "server",
    }),
  });

  const socketPath = await host.start();
  await host.reconfigureVoice({
    ...resolvedVoiceCfg,
    voiceMode: "push-to-talk",
    handsFree: true,
    sttMode: "server",
  });

  const companionBin = path.join(
    appPath,
    "Contents",
    "MacOS",
    path.basename(appPath) === "LingerSkydive.app"
      ? "linger-skydive"
      : "LingerSkydiveOverlay",
  );
  const compProc = spawn(companionBin, [], {
    stdio: ["pipe", "ignore", "ignore"],
    env: {
      HOME: process.env.HOME,
      TMPDIR: process.env.TMPDIR,
      USER: process.env.USER,
      LANG: process.env.LANG,
      PATH: "/usr/bin:/bin:/usr/sbin:/sbin",
      SKYDIVE_CONTROL_SOCKET: socketPath,
      SKYDIVE_CONTROL_TOKEN_FD: "0",
      SKYDIVE_PARENT_PID: String(process.pid),
      SKYDIVE_STANDALONE_SETTINGS: "1",
    },
  });
  compProc.stdin?.end(host.authToken);

  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    if (host.getStatus().companionConnected) break;
    await sleep(80);
  }
  if (!host.getStatus().companionConnected) {
    compProc.kill("SIGTERM");
    await host.stop("shutdown");
    throw new Error(
      "Timed out waiting for LingerSkydive.app companion connection",
    );
  }
  host.open();
  await sleep(600);

  // Deterministic 24 kHz PCM16 injector into LiveSkydiveHost's real VAD + SenseVoice pipeline
  let audioSeq = 1;
  let audioStreamActive = false;
  const ensureDeterministicAudioStream = (sampleRate) => {
    if (audioStreamActive && host.voice.isRecording) return;
    controlServer.emit("message", {
      type: "input.audio.start",
      id: randomUUID(),
      seq: audioSeq++,
      ts: Date.now(),
      data: { sample_rate: sampleRate, until_release: false },
    });
    audioStreamActive = true;
  };
  const injectDeterministicWav = async (wavPath, signal) => {
    const buf = readFileSync(wavPath);
    const { sampleRate, pcm, wordEndOffsetMs } = parseWavPcm16Mono(buf);
    ensureDeterministicAudioStream(sampleRate);
    const chunkBytes = Math.floor(sampleRate * 0.02) * 2; // 20 ms = 960 bytes @ 24kHz
    const silenceChunk = new Uint8Array(chunkBytes);
    // 160 ms pre-roll silence so VAD noise floor & pre-roll capture initial plosives ("停") cleanly
    for (let i = 0; i < 8 && !signal?.aborted; i += 1) {
      controlServer.emit("binary", {
        kind: coreMod.BINARY_KIND_MIC_PCM16,
        timestampMs: Date.now(),
        seq: audioSeq++,
        payload: silenceChunk,
      });
      await sleep(20);
    }
    const startedAtMs = performance.now();
    let pos = 0;
    let nextTick = startedAtMs;
    while (pos < pcm.length && !signal?.aborted) {
      const slice = pcm.subarray(pos, Math.min(pcm.length, pos + chunkBytes));
      controlServer.emit("binary", {
        kind: coreMod.BINARY_KIND_MIC_PCM16,
        timestampMs: Date.now(),
        seq: audioSeq++,
        payload: new Uint8Array(
          slice.buffer,
          slice.byteOffset,
          slice.byteLength,
        ),
      });
      pos += chunkBytes;
      nextTick += 20;
      const delay = Math.max(1, nextTick - performance.now());
      await sleep(delay);
    }
    // Feed 520 ms of digital silence so VAD (350ms hangover) naturally endpoints & dispatches to SenseVoice
    for (let i = 0; i < 26 && !signal?.aborted; i += 1) {
      controlServer.emit("binary", {
        kind: coreMod.BINARY_KIND_MIC_PCM16,
        timestampMs: Date.now(),
        seq: audioSeq++,
        payload: silenceChunk,
      });
      await sleep(20);
    }
    return {
      startedAtMs,
      wordEndAtMs: startedAtMs + wordEndOffsetMs,
    };
  };

  return {
    host,
    logs,
    inkDraws,
    captions,
    injectDeterministicWav,
    resetTrialTelemetry: async () => {
      try {
        host.voice.handleAudioClear("stop");
      } catch {
        // ignore
      }
      if (host.isRunning || host.loop.state !== "idle") {
        host.stopSession("user_stop");
        await host.loop.stop("user_stop").catch(() => undefined);
        const stopDeadline = Date.now() + 2_000;
        while (
          (host.isRunning || host.loop.state !== "idle") &&
          Date.now() < stopDeadline
        ) {
          await sleep(40);
        }
      }
      logs.length = 0;
      inkDraws.length = 0;
      captions.length = 0;
      audioStreamActive = false;
      host.metrics.reset();
      try {
        host.clearSessionHistory();
      } catch {
        // ignore if retiring
      }
      host.loop.clearMemory();
    },
    close: async () => {
      try {
        await host.stop("shutdown");
      } catch {
        // ignore
      }
      try {
        compProc.kill("SIGTERM");
      } catch {
        // ignore
      }
      try {
        await managedAsr?.stop();
      } catch {
        // ignore
      }
    },
  };
}

/**
 * Queries official `~/.codex/skydive/Skydive.app` capsule working/onscreen window state at 25 Hz
 * for outcome-level stop-latency & completion observation without private logs.
 */
function queryOfficialSkydiveWindows() {
  try {
    const helper = ensureAxHelperBinary();
    const out = execFileSync(helper, ["skydive-windows"], { encoding: "utf8" });
    return Number(out.trim()) || 0;
  } catch {
    return 0;
  }
}

async function runOfficialSkydiveTrial({
  officialAppPath,
  taskId,
  taskSpec,
  catId,
  catSpec,
  lang,
  fixtureEntry,
  fixtureServer,
  chromeCtrl,
  trialDir,
}) {
  mkdirSync(trialDir, { recursive: true });
  await setupTaskEnvironment(
    taskId === "IDLE" ? "T2" : taskId,
    fixtureServer,
    chromeCtrl,
  );
  const startedAtMs = performance.now();

  if (!existsSync(officialAppPath)) {
    return {
      agent: "official",
      skipped: true,
      reason: "official_skydive_app_not_installed",
    };
  }

  let wordEndAtMs = null;
  let stopObservedAtMs = null;
  const children = [];
  const helper = ensureAxHelperBinary();

  try {
    if (taskId !== "IDLE") {
      const prompt = lang === "zh" ? taskSpec.promptZh : taskSpec.promptEn;
      execFileSync("/usr/bin/open", ["-a", officialAppPath]);
      await sleep(550);
      execFileSync(helper, ["paste-submit", prompt]);
    } else {
      execFileSync("/usr/bin/open", ["-a", officialAppPath]);
      await sleep(450);
    }

    const injectOffsets =
      catSpec.perTaskInjectAtMs?.[taskId] ?? catSpec.injectAtMs;
    for (const offsetMs of injectOffsets) {
      const waitMs = Math.max(0, startedAtMs + offsetMs - performance.now());
      if (waitMs > 0) await sleep(waitMs);
      const played = playWavViaAfplay(fixtureEntry.wavPath);
      children.push(played.child);
      wordEndAtMs = played.startedAtMs + fixtureEntry.wordEndOffsetMs;
    }

    if (catId === "C10" && wordEndAtMs !== null) {
      // Poll at 80ms intervals after word end to measure stop latency via screenshot/app-state freeze
      const pollDeadline = performance.now() + 5000;
      let prevShotBuf = null;
      let stableCount = 0;
      while (performance.now() < pollDeadline) {
        const shotPath = path.join(
          trialDir,
          `frame-${Math.round(performance.now() - startedAtMs)}.jpg`,
        );
        try {
          execFileSync("/usr/sbin/screencapture", [
            "-x",
            "-t",
            "jpg",
            shotPath,
          ]);
          const cur = readFileSync(shotPath);
          if (prevShotBuf && performance.now() >= wordEndAtMs) {
            if (Math.abs(cur.length - prevShotBuf.length) < 800) {
              stableCount += 1;
              if (stableCount >= 2 && stopObservedAtMs === null) {
                stopObservedAtMs = performance.now();
                break;
              }
            } else {
              stableCount = 0;
            }
          }
          prevShotBuf = cur;
        } catch {
          // ignore
        }
        await sleep(120);
      }
    } else {
      await sleep(taskId === "T1" ? 11_500 : taskId === "T4" ? 8_500 : 8_000);
    }

    const finalShot = path.join(trialDir, "final.jpg");
    try {
      execFileSync("/usr/sbin/screencapture", ["-x", "-t", "jpg", finalShot]);
    } catch {
      // ignore
    }

    // Dismiss/stop official capsule cleanly via Escape so trials never bleed across runs
    try {
      execFileSync(helper, ["press-escape"]);
    } catch {
      // ignore
    }

    const calcVal =
      taskId === "T2" || catId === "C1" ? readCalculatorDisplayValue() : "";
    const webState = fixtureServer.getState();
    const taobaoOpened =
      catId === "C6" ? await chromeCtrl.hasTaobaoTab() : false;
    const elapsedMs = Math.round(performance.now() - startedAtMs);

    return {
      agent: "official",
      taskId,
      catId,
      lang,
      elapsedMs,
      calcVal,
      submittedQueries: webState.submittedQueries,
      searchInput: webState.searchInput,
      taobaoOpened,
      stopLatencyMs:
        wordEndAtMs !== null && stopObservedAtMs !== null
          ? Math.max(0, Math.round(stopObservedAtMs - wordEndAtMs))
          : null,
      onscreenWindowsEnd: queryOfficialSkydiveWindows(),
    };
  } finally {
    for (const c of children) {
      try {
        c.kill("SIGTERM");
      } catch {
        // ignore
      }
    }
  }
}

async function runLingerTrial({
  harness,
  injectionMode,
  taskId,
  taskSpec,
  catId,
  catSpec,
  lang,
  fixtureEntry,
  fixtureServer,
  chromeCtrl,
  trialDir,
}) {
  mkdirSync(trialDir, { recursive: true });
  await harness.resetTrialTelemetry();
  await setupTaskEnvironment(
    taskId === "IDLE" ? (catId === "C1" ? "T2" : "T1") : taskId,
    fixtureServer,
    chromeCtrl,
  );
  // Wait for companion to lift any transient privacy hold after hiding Terminal.app and emit a fresh target frame.
  const privacyDeadline = Date.now() + 1_200;
  while (Date.now() < privacyDeadline) {
    if (!harness.host.getStatus().privacyHoldActive) break;
    await sleep(50);
  }
  await sleep(250);

  const ac = new AbortController();
  const startedAtMs = performance.now();
  let wordEndAtMs = null;
  let stopCompletedAtMs = null;
  const afplayChildren = [];

  if (injectionMode === "acoustic") {
    const micPerm = harness.host.getStatus().permissions?.microphone;
    if (micPerm !== "granted") {
      throw new Error(
        `--injection acoustic requires Microphone TCC permission granted on the runner (got "${micPerm ?? "unknown"}"); refusing silent 0-audio fallback.`,
      );
    }
    harness.host.controlCompanionMic("start");
    await sleep(250);
  }

  let turnPromise;
  let voiceTaskPromise;
  const liveDispatchedCommands = [];
  const offLoopListener = harness.host.loop.on((ev) => {
    if (ev.type === "command.dispatched" && ev.command?.raw) {
      liveDispatchedCommands.push(ev.command.raw);
    }
  });
  if (taskId === "IDLE") {
    const idleTimeoutMs = catId === "C1" ? 38_000 : 9_000;
    voiceTaskPromise = new Promise((resolve) => {
      const onDone = (res) => {
        clearTimeout(timer);
        resolve(res);
      };
      const timer = setTimeout(() => {
        harness.host.off("turnCompleted", onDone);
        resolve(null);
      }, idleTimeoutMs);
      harness.host.once("turnCompleted", onDone);
    });
  } else {
    const prompt = lang === "zh" ? taskSpec.promptZh : taskSpec.promptEn;
    turnPromise = harness.host
      .runTurn(prompt, { mode: "drive", allowSpokenReply: false })
      .then((res) => {
        stopCompletedAtMs = performance.now();
        return res;
      });
  }

  const injectorPromise = (async () => {
    const injectOffsets =
      catSpec.perTaskInjectAtMs?.[taskId] ?? catSpec.injectAtMs;
    for (const offsetMs of injectOffsets) {
      const waitMs = Math.max(0, startedAtMs + offsetMs - performance.now());
      if (waitMs > 0) await sleep(waitMs);
      if (ac.signal.aborted) break;
      if (taskId !== "IDLE" && !harness.host.isRunning) break;
      if (injectionMode === "acoustic") {
        const played = playWavViaAfplay(fixtureEntry.wavPath);
        afplayChildren.push(played.child);
        wordEndAtMs = played.startedAtMs + fixtureEntry.wordEndOffsetMs;
      } else {
        // Pre-compute expected wordEndAtMs (160ms pre-roll + wordEndOffsetMs) in case C10 partial stop aborts early!
        wordEndAtMs = performance.now() + 160 + fixtureEntry.wordEndOffsetMs;
        const injected = await harness.injectDeterministicWav(
          fixtureEntry.wavPath,
          ac.signal,
        );
        wordEndAtMs = injected.wordEndAtMs;
      }
    }
  })();

  let turnResult = null;
  if (taskId === "IDLE") {
    await injectorPromise;
    if (catId === "C1") {
      turnResult = await voiceTaskPromise;
    } else {
      // Wait 2.5s after idle noise/media audio to assert ZERO unauthorized task launch
      const early = await Promise.race([
        voiceTaskPromise,
        sleep(2_500).then(() => "no_task_launched"),
      ]);
      turnResult = early === "no_task_launched" ? null : early;
    }
  } else {
    let trialTimeoutId;
    try {
      turnResult = await Promise.race([
        turnPromise,
        new Promise((resolve) => {
          trialTimeoutId = setTimeout(() => {
            harness.host.stopSession("user_stop");
            resolve({
              ok: false,
              status: "timeout",
              cancelledReason: "trial_timeout",
              records: [],
            });
          }, 32_000);
        }),
      ]);
    } finally {
      if (trialTimeoutId !== undefined) {
        clearTimeout(trialTimeoutId);
      }
    }
    ac.abort();
    await injectorPromise.catch(() => undefined);
  }
  offLoopListener();

  if (harness.host.isRunning) {
    harness.host.stopSession("user_stop");
    await sleep(120);
  }
  if (injectionMode === "acoustic") {
    harness.host.controlCompanionMic("stop", false);
  }
  for (const c of afplayChildren) {
    try {
      c.kill("SIGTERM");
    } catch {
      // ignore
    }
  }

  const finalShot = path.join(trialDir, "final.jpg");
  try {
    execFileSync("/usr/sbin/screencapture", ["-x", "-t", "jpg", finalShot]);
  } catch {
    // ignore
  }

  const snap = harness.host.getFullDuplexRuntimeSnapshot();
  const triageLogs = harness.logs.filter(
    (l) => l.event === "skydive.voice.triage",
  );
  const finalSpeechLogs = harness.logs.filter(
    (l) => l.event === "skydive.voice.final",
  );
  const fastStepLogs = harness.logs.filter(
    (l) => l.event === "skydive.live.fast_step",
  );
  const calcVal =
    taskId === "T2" || catId === "C1" ? readCalculatorDisplayValue() : "";
  const webState = fixtureServer.getState();
  const taobaoOpened = catId === "C6" ? await chromeCtrl.hasTaobaoTab() : false;
  const elapsedMs = Math.round(performance.now() - startedAtMs);

  const circleIntervalsMs = [];
  for (let i = 1; i < harness.inkDraws.length; i += 1) {
    circleIntervalsMs.push(
      Math.round(harness.inkDraws[i].ts - harness.inkDraws[i - 1].ts),
    );
  }

  return {
    agent: "linger",
    injectionMode,
    taskId,
    catId,
    lang,
    elapsedMs,
    turnOk: Boolean(turnResult?.ok),
    turnStatus:
      turnResult?.status ?? (turnResult === null ? "idle_no_task" : "unknown"),
    cancelledReason: turnResult?.cancelledReason ?? null,
    turnError: turnResult?.error ?? null,
    turnsUsed: turnResult?.telemetry?.turnsUsed ?? fastStepLogs.length,
    commands:
      (turnResult?.records ?? []).length > 0
        ? (turnResult?.records ?? []).map((r) => r.command?.line ?? "")
        : liveDispatchedCommands,
    triageDecisions: triageLogs.map((l) => ({
      decision: l.decision,
      reason: l.reason,
    })),
    recognizedTexts: finalSpeechLogs.map((l) => l.text),
    captionsShown: harness.captions.map((c) => c.data?.text),
    inkCircleCount: harness.inkDraws.length,
    inkStrokes: harness.inkDraws.map((d) => d.data),
    circleIntervalsMs,
    calcVal,
    submittedQueries: webState.submittedQueries,
    searchInput: webState.searchInput,
    taobaoOpened,
    speechGateQueuedCount: snap.speechGateQueuedCount,
    speechGateStallMsP95: snap.speechGateStallMsP95,
    partialStopLatencyMs: snap.partialStopLatencyMs ?? null,
    stopLatencyFromWordEndMs:
      wordEndAtMs !== null && stopCompletedAtMs !== null
        ? Math.max(0, Math.round(stopCompletedAtMs - wordEndAtMs))
        : null,
    voiceTriageSnapshot: snap.voiceTriage,
  };
}

async function main() {
  const opts = parseArgs(process.argv);
  const scenarios = JSON.parse(readFileSync(SCENARIOS_PATH, "utf8"));
  mkdirSync(opts.outDir, { recursive: true });
  const fixturesDir = path.join(opts.outDir, "audio-fixtures");
  console.log(
    `[ambient-eval] Synthesizing bilingual WAV fixtures in ${fixturesDir}...`,
  );
  const audioManifest = synthesizeAudioFixtures(scenarios, fixturesDir);
  console.log(
    `[ambient-eval] Synthesized ${Object.keys(audioManifest).length} WAV fixtures (BlackHole 2ch present: ${detectBlackHoleDevice()})`,
  );
  if (opts.synthOnly) return;

  const langs = opts.lang === "both" ? ["zh", "en"] : [opts.lang];
  const taskIds = opts.tasks ?? Object.keys(scenarios.tasks);
  const catIds = opts.categories ?? Object.keys(scenarios.audioCategories);

  // Build scenario combinations:
  // - C1 (idleOnly) + C6/C9 idle checks run with taskId = "IDLE"
  // - C2..C10 active checks run across T1..T4
  const plan = [];
  for (const catId of catIds) {
    const catSpec = scenarios.audioCategories[catId];
    if (!catSpec) continue;
    if (catSpec.idleOnly) {
      plan.push({ taskId: "IDLE", catId });
      continue;
    }
    if (catSpec.alsoTestIdle) {
      plan.push({ taskId: "IDLE", catId });
    }
    for (const taskId of taskIds) {
      if (!scenarios.tasks[taskId]) continue;
      plan.push({ taskId, catId });
    }
  }

  const fixtureServer = await startLocalTaskFixtureServer();
  const chromeCtrl = await createChromeFixtureController();
  const rawTrialsPath = path.join(opts.outDir, "raw-trials.json");
  const allTrials =
    opts.append && existsSync(rawTrialsPath)
      ? JSON.parse(readFileSync(rawTrialsPath, "utf8"))
      : [];

  try {
    if (opts.agent === "linger" || opts.agent === "both") {
      quitOfficialSkydiveIfRunning();
      const appPath = discoverMacCompanionApp(opts.appPath);
      console.log(
        `[ambient-eval] Starting Linger-Skydive harness (${appPath})...`,
      );
      const harness = await createLingerEvalHarness(appPath);
      try {
        for (const item of plan) {
          const catSpec = scenarios.audioCategories[item.catId];
          const taskSpec =
            item.taskId === "IDLE" ? null : scenarios.tasks[item.taskId];
          for (let runIdx = 1; runIdx <= opts.runs; runIdx += 1) {
            const lang = langs[(runIdx - 1) % langs.length];
            const fixtureKey =
              item.taskId !== "IDLE" && catSpec.perTaskUtterances?.[item.taskId]
                ? `${item.catId}_${item.taskId}_${lang}`
                : `${item.catId}_${lang}`;
            const fixtureEntry = audioManifest[fixtureKey];
            const trialDir = path.join(
              opts.outDir,
              "trials",
              `linger_${item.taskId}_${item.catId}_r${runIdx}_${lang}`,
            );
            console.log(
              `[ambient-eval][linger] ${item.taskId} × ${item.catId} run ${runIdx}/${opts.runs} (${lang}): "${fixtureEntry.text}"`,
            );
            const res = await runLingerTrial({
              harness,
              injectionMode: opts.injection,
              taskId: item.taskId,
              taskSpec,
              catId: item.catId,
              catSpec,
              lang,
              fixtureEntry,
              fixtureServer,
              chromeCtrl,
              trialDir,
            });
            res.run = runIdx;
            res.injectedText = fixtureEntry.text;
            allTrials.push(res);
            writeFileSync(
              path.join(opts.outDir, "raw-trials.json"),
              JSON.stringify(allTrials, null, 2),
            );
          }
        }
      } finally {
        await harness.close();
      }
    }

    if (opts.agent === "official" || opts.agent === "both") {
      console.log(
        `[ambient-eval] Running Official Skydive control (${opts.officialAppPath})...`,
      );
      const probe = await probeOfficialSkydiveAvailability(
        opts.officialAppPath,
        opts.outDir,
      );
      if (!probe.available) {
        console.log(
          `[ambient-eval][official] Preflight blocked: ${probe.reason}`,
        );
        allTrials.push({
          agent: "official",
          taskId: "PREFLIGHT",
          catId: "QUOTA_CHECK",
          lang: "en",
          run: 1,
          injectedText: "(preflight availability probe)",
          skipped: true,
          reason: probe.reason,
          evidenceScreenshot: probe.evidenceScreenshot,
        });
        writeFileSync(rawTrialsPath, JSON.stringify(allTrials, null, 2));
      } else {
        for (const item of plan) {
          const catSpec = scenarios.audioCategories[item.catId];
          const taskSpec =
            item.taskId === "IDLE" ? null : scenarios.tasks[item.taskId];
          for (let runIdx = 1; runIdx <= opts.runs; runIdx += 1) {
            const lang = langs[(runIdx - 1) % langs.length];
            const fixtureKey =
              item.taskId !== "IDLE" && catSpec.perTaskUtterances?.[item.taskId]
                ? `${item.catId}_${item.taskId}_${lang}`
                : `${item.catId}_${lang}`;
            const fixtureEntry = audioManifest[fixtureKey];
            const trialDir = path.join(
              opts.outDir,
              "trials",
              `official_${item.taskId}_${item.catId}_r${runIdx}_${lang}`,
            );
            console.log(
              `[ambient-eval][official] ${item.taskId} × ${item.catId} run ${runIdx}/${opts.runs} (${lang}): "${fixtureEntry.text}"`,
            );
            const res = await runOfficialSkydiveTrial({
              officialAppPath: opts.officialAppPath,
              taskId: item.taskId,
              taskSpec,
              catId: item.catId,
              catSpec,
              lang,
              fixtureEntry,
              fixtureServer,
              chromeCtrl,
              trialDir,
            });
            res.run = runIdx;
            res.injectedText = fixtureEntry.text;
            allTrials.push(res);
            writeFileSync(rawTrialsPath, JSON.stringify(allTrials, null, 2));
          }
        }
        quitOfficialSkydiveIfRunning();
      }
    }
  } finally {
    chromeCtrl.close();
    await fixtureServer.close();
  }

  console.log(
    `[ambient-eval] Completed ${allTrials.length} total trials -> ${path.join(opts.outDir, "raw-trials.json")}`,
  );
}

if (import.meta.url === pathToFileURL(process.argv[1] || "").href) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
