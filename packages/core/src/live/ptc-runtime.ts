/**
 * Hardened Programmatic Tool Calling (PTC) `run_code` sandbox runtime.
 *
 * Executes Arbiter-exclusive JavaScript inside an isolated `node:worker_threads`
 * V8 isolate (memory-bounded via `resourceLimits`) + `node:vm` context with
 * `codeGeneration: { strings: false, wasm: false }`, zero ambient filesystem,
 * process, or network globals, and deterministic built-in helpers (`math`,
 * `json`, `csv`, `dom`, `text`). Always resolves a structured
 * `{ ok, data, error }` object without throwing unhandled exceptions.
 */
import fsPromises from "node:fs/promises";
import path from "node:path";
import vm from "node:vm";
import { Worker } from "node:worker_threads";
import type { ParsedCommand } from "../parser/line-parser.js";
import type { SkydiveMode } from "../protocol/types.js";
import { SafetyGate } from "../safety/safety-gate.js";
import { checkDangerousShellCommand, redactShellSecrets } from "./safe-bash.js";

export const DEFAULT_PTC_TIMEOUT_MS = 2_000;
export const MAX_PTC_TIMEOUT_MS = 15_000;
export const DEFAULT_PTC_MAX_OUTPUT_BYTES = 32_768;
export const DEFAULT_PTC_MAX_OLD_GEN_MB = 64;
export const DEFAULT_PTC_MAX_YOUNG_GEN_MB = 16;
export const DEFAULT_PTC_MAX_READ_BYTES = 65_536;
const MAX_PTC_CONCURRENT_FS_READS = 8;
const MAX_PTC_TOTAL_FS_READS = 64;

export interface PtcExecutionResult {
  readonly ok: boolean;
  readonly data: unknown;
  readonly error: string | null;
  readonly logs?: readonly string[];
  readonly durationMs: number;
  readonly timedOut?: boolean;
}

export interface PtcRuntimeOptions {
  readonly timeoutMs?: number;
  readonly maxOutputBytes?: number;
  readonly maxOldGenMb?: number;
  readonly useWorker?: boolean;
  readonly safetyGate?: SafetyGate;
  readonly mode?: SkydiveMode;
  /**
   * Optional workspace root for explicit `SafetyGate`-gated `fs.readText(relPath)`
   * access. Disabled by default so the sandbox exposes zero filesystem APIs.
   */
  readonly allowedReadRoot?: string;
  readonly input?: unknown;
  readonly signal?: AbortSignal;
}

export type PtcCodeRunner = (
  code: string,
  options?: PtcRuntimeOptions,
) => Promise<PtcExecutionResult>;

const SENSITIVE_PATH_SEGMENT_RE =
  /^(?:\.ssh|\.aws|\.gnupg|\.kube|keychain|keychains|\.env(?:\..+)?|id_(?:rsa|ed25519|ecdsa|dsa)(?:\..+)?|\.netrc|\.git-credentials)$/i;
const SENSITIVE_FILE_EXT_RE = /\.(?:pem|p8|p12|pfx|key|jks|keystore|kdbx)$/i;

/**
 * Source compiled directly INSIDE the sandbox `vm` context so every helper
 * function's `.constructor` belongs to the sandbox realm (never the host
 * `Function` constructor), closing `.constructor.constructor` escapes.
 */
const SANDBOX_HELPERS_SOURCE = `
(function(__inputJson, __hasFsBridge, __fsBridgeFn) {
  "use strict";
  const __logs = [];
  const __MAX_LOGS = 64;
  const __MAX_LOG_CHARS = 4096;
  let __logChars = 0;

  function __pushLog(level, args) {
    if (__logs.length >= __MAX_LOGS || __logChars >= __MAX_LOG_CHARS) return;
    const msg = args.map((a) => {
      if (typeof a === "string") return a;
      try { return JSON.stringify(a); } catch { return String(a); }
    }).join(" ");
    const line = level === "log" ? msg : "[" + level + "] " + msg;
    const clipped = line.slice(0, Math.max(0, __MAX_LOG_CHARS - __logChars));
    if (clipped.length > 0) {
      __logs.push(clipped);
      __logChars += clipped.length;
    }
  }

  const sandboxConsole = Object.freeze({
    log: (...args) => __pushLog("log", args),
    info: (...args) => __pushLog("info", args),
    warn: (...args) => __pushLog("warn", args),
    error: (...args) => __pushLog("error", args),
  });

  function __toFiniteNumbers(values) {
    if (!Array.isArray(values)) return [];
    const out = [];
    for (let i = 0; i < values.length; i += 1) {
      const n = Number(values[i]);
      if (Number.isFinite(n)) out.push(n);
    }
    return out;
  }

  const math = Object.freeze({
    sum(values) {
      const nums = __toFiniteNumbers(values);
      let acc = 0;
      for (let i = 0; i < nums.length; i += 1) acc += nums[i];
      return acc;
    },
    mean(values) {
      const nums = __toFiniteNumbers(values);
      if (nums.length === 0) return null;
      return math.sum(nums) / nums.length;
    },
    avg(values) {
      return math.mean(values);
    },
    median(values) {
      const nums = __toFiniteNumbers(values).sort((a, b) => a - b);
      if (nums.length === 0) return null;
      const mid = Math.floor(nums.length / 2);
      return nums.length % 2 === 1 ? nums[mid] : (nums[mid - 1] + nums[mid]) / 2;
    },
    min(values) {
      const nums = __toFiniteNumbers(values);
      if (nums.length === 0) return null;
      let m = nums[0];
      for (let i = 1; i < nums.length; i += 1) if (nums[i] < m) m = nums[i];
      return m;
    },
    max(values) {
      const nums = __toFiniteNumbers(values);
      if (nums.length === 0) return null;
      let m = nums[0];
      for (let i = 1; i < nums.length; i += 1) if (nums[i] > m) m = nums[i];
      return m;
    },
    variance(values) {
      const nums = __toFiniteNumbers(values);
      if (nums.length === 0) return null;
      const m = math.sum(nums) / nums.length;
      let acc = 0;
      for (let i = 0; i < nums.length; i += 1) {
        const d = nums[i] - m;
        acc += d * d;
      }
      return acc / nums.length;
    },
    stddev(values) {
      const v = math.variance(values);
      return v === null ? null : Math.sqrt(v);
    },
    percentile(values, p) {
      const nums = __toFiniteNumbers(values).sort((a, b) => a - b);
      if (nums.length === 0) return null;
      const clampedP = Math.min(100, Math.max(0, Number(p) || 0));
      const idx = (clampedP / 100) * (nums.length - 1);
      const lo = Math.floor(idx);
      const hi = Math.ceil(idx);
      if (lo === hi) return nums[lo];
      return nums[lo] + (nums[hi] - nums[lo]) * (idx - lo);
    },
    round(value, decimals = 0) {
      const n = Number(value);
      if (!Number.isFinite(n)) return null;
      const factor = Math.pow(10, Math.max(0, Math.min(12, Math.floor(Number(decimals) || 0))));
      return Math.round(n * factor) / factor;
    },
    clamp(value, lo, hi) {
      const n = Number(value);
      if (!Number.isFinite(n)) return null;
      return Math.min(Number(hi), Math.max(Number(lo), n));
    },
    countBy(items, keyOrFn) {
      if (!Array.isArray(items)) return {};
      const counts = Object.create(null);
      for (let i = 0; i < items.length; i += 1) {
        const item = items[i];
        const rawKey = typeof keyOrFn === "function"
          ? keyOrFn(item, i)
          : (item && typeof item === "object" ? item[keyOrFn] : item);
        const key = String(rawKey);
        if (key === "__proto__" || key === "constructor" || key === "prototype") continue;
        counts[key] = (counts[key] || 0) + 1;
      }
      return { ...counts };
    },
    groupSum(items, keyField, valueField) {
      if (!Array.isArray(items)) return {};
      const sums = Object.create(null);
      for (let i = 0; i < items.length; i += 1) {
        const item = items[i];
        if (!item || typeof item !== "object") continue;
        const key = String(item[keyField]);
        if (key === "__proto__" || key === "constructor" || key === "prototype") continue;
        const val = Number(item[valueField]);
        if (Number.isFinite(val)) sums[key] = (sums[key] || 0) + val;
      }
      return { ...sums };
    },
  });

  const json = Object.freeze({
    parse(text, fallback) {
      try {
        return JSON.parse(String(text));
      } catch (err) {
        if (arguments.length >= 2) return fallback;
        throw err;
      }
    },
    tryParse(text) {
      try {
        return { ok: true, data: JSON.parse(String(text)), error: null };
      } catch (err) {
        return { ok: false, data: null, error: err && err.message ? err.message : String(err) };
      }
    },
    stringify(value, space) {
      return JSON.stringify(value, null, space);
    },
    pick(obj, keys) {
      if (!obj || typeof obj !== "object" || !Array.isArray(keys)) return {};
      const out = {};
      for (let i = 0; i < keys.length; i += 1) {
        const k = String(keys[i]);
        if (Object.prototype.hasOwnProperty.call(obj, k)) out[k] = obj[k];
      }
      return out;
    },
    omit(obj, keys) {
      if (!obj || typeof obj !== "object") return {};
      const drop = new Set(Array.isArray(keys) ? keys.map(String) : []);
      const out = {};
      for (const k of Object.keys(obj)) {
        if (!drop.has(k)) out[k] = obj[k];
      }
      return out;
    },
    flatten(obj, prefix = "") {
      const out = {};
      function walk(node, pathStr) {
        if (node === null || typeof node !== "object" || Array.isArray(node)) {
          if (pathStr) out[pathStr] = node;
          return;
        }
        const entries = Object.keys(node);
        if (entries.length === 0 && pathStr) {
          out[pathStr] = {};
          return;
        }
        for (const k of entries) {
          const next = pathStr ? pathStr + "." + k : k;
          walk(node[k], next);
        }
      }
      walk(obj, prefix);
      return out;
    },
    query(obj, expr) {
      if (!expr || typeof expr !== "string") return obj;
      const parts = expr.replace(/\\[(\\d+)\\]/g, ".$1").split(".").filter(Boolean);
      let cur = obj;
      for (let i = 0; i < parts.length; i += 1) {
        if (cur === null || cur === undefined) return undefined;
        const p = parts[i];
        if (p === "__proto__" || p === "constructor" || p === "prototype") return undefined;
        cur = cur[p];
      }
      return cur;
    },
  });

  function __parseCsvRows(rawText, delimiter) {
    const src = String(rawText ?? "");
    const delim = typeof delimiter === "string" && delimiter.length > 0 ? delimiter[0] : ",";
    const rows = [];
    let row = [];
    let field = "";
    let inQuotes = false;
    for (let i = 0; i < src.length; i += 1) {
      const ch = src[i];
      if (inQuotes) {
        if (ch === '"') {
          if (src[i + 1] === '"') {
            field += '"';
            i += 1;
          } else {
            inQuotes = false;
          }
        } else {
          field += ch;
        }
        continue;
      }
      if (ch === '"') {
        inQuotes = true;
        continue;
      }
      if (ch === delim) {
        row.push(field);
        field = "";
        continue;
      }
      if (ch === "\\r") {
        if (src[i + 1] === "\\n") i += 1;
        row.push(field);
        rows.push(row);
        row = [];
        field = "";
        continue;
      }
      if (ch === "\\n") {
        row.push(field);
        rows.push(row);
        row = [];
        field = "";
        continue;
      }
      field += ch;
    }
    if (field.length > 0 || row.length > 0) {
      row.push(field);
      rows.push(row);
    }
    return rows.filter((r) => !(r.length === 1 && r[0] === ""));
  }

  const csv = Object.freeze({
    parse(rawText, opts) {
      const delimiter = opts && opts.delimiter ? opts.delimiter : ",";
      const headersOpt = !opts || opts.headers !== false;
      const rows = __parseCsvRows(rawText, delimiter);
      if (!headersOpt || rows.length === 0) return rows;
      const headerRow = rows[0].map((h, idx) => (h && h.trim() ? h.trim() : "col_" + idx));
      const out = [];
      for (let r = 1; r < rows.length; r += 1) {
        const obj = {};
        const vals = rows[r];
        for (let c = 0; c < headerRow.length; c += 1) {
          const key = headerRow[c];
          if (key === "__proto__" || key === "constructor" || key === "prototype") continue;
          obj[key] = vals[c] !== undefined ? vals[c] : "";
        }
        out.push(obj);
      }
      return out;
    },
    stringify(rows, opts) {
      if (!Array.isArray(rows) || rows.length === 0) return "";
      const delim = opts && opts.delimiter ? String(opts.delimiter)[0] : ",";
      const esc = (v) => {
        const s = v === null || v === undefined ? "" : String(v);
        if (s.includes(delim) || s.includes('"') || s.includes("\\n") || s.includes("\\r")) {
          return '"' + s.replace(/"/g, '""') + '"';
        }
        return s;
      };
      if (Array.isArray(rows[0])) {
        return rows.map((r) => r.map(esc).join(delim)).join("\\n");
      }
      const headers = opts && Array.isArray(opts.headers) ? opts.headers : Object.keys(rows[0]);
      const lines = [headers.map(esc).join(delim)];
      for (const row of rows) {
        lines.push(headers.map((h) => esc(row ? row[h] : "")).join(delim));
      }
      return lines.join("\\n");
    },
    summarize(rawText, opts) {
      const parsed = csv.parse(rawText, { ...(opts || {}), headers: true });
      const columns = parsed.length > 0 ? Object.keys(parsed[0]) : [];
      const numericStats = {};
      for (const col of columns) {
        const nums = [];
        for (const row of parsed) {
          const raw = row[col];
          if (raw === "" || raw === undefined || raw === null) continue;
          const n = Number(raw);
          if (Number.isFinite(n)) nums.push(n);
        }
        if (nums.length > 0 && nums.length === parsed.length) {
          numericStats[col] = {
            count: nums.length,
            sum: math.sum(nums),
            mean: math.mean(nums),
            min: math.min(nums),
            max: math.max(nums),
          };
        }
      }
      return { rowCount: parsed.length, columns, numericStats };
    },
  });

  function __stripTags(html) {
    return String(html ?? "")
      .replace(/<script[\\s\\S]*?<\\/script>/gi, " ")
      .replace(/<style[\\s\\S]*?<\\/style>/gi, " ")
      .replace(/<[^>]+>/g, " ")
      .replace(/&nbsp;/gi, " ")
      .replace(/&amp;/gi, "&")
      .replace(/&lt;/gi, "<")
      .replace(/&gt;/gi, ">")
      .replace(/&quot;/gi, '"')
      .replace(/&#39;/gi, "'")
      .replace(/\\s+/g, " ")
      .trim();
  }

  function __parseAttrs(attrStr) {
    const attrs = {};
    const re = /([a-zA-Z0-9_:-]+)(?:\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+)))?/g;
    let m;
    while ((m = re.exec(attrStr || "")) !== null) {
      const k = m[1].toLowerCase();
      if (k === "__proto__" || k === "constructor" || k === "prototype") continue;
      attrs[k] = m[2] !== undefined ? m[2] : (m[3] !== undefined ? m[3] : (m[4] !== undefined ? m[4] : ""));
    }
    return attrs;
  }

  const dom = Object.freeze({
    extractLinks(html, maxLinks = 64) {
      const src = String(html ?? "");
      const links = [];
      const re = /<a\\b([^>]*)>([\\s\\S]*?)<\\/a>/gi;
      let m;
      while ((m = re.exec(src)) !== null && links.length < maxLinks) {
        const attrs = __parseAttrs(m[1]);
        links.push({ text: __stripTags(m[2]), href: attrs.href || "" });
      }
      return links;
    },
    extractTables(html, maxTables = 16) {
      const src = String(html ?? "");
      const tables = [];
      const tRe = /<table\\b[^>]*>([\\s\\S]*?)<\\/table>/gi;
      let tm;
      while ((tm = tRe.exec(src)) !== null && tables.length < maxTables) {
        const rows = [];
        const rRe = /<tr\\b[^>]*>([\\s\\S]*?)<\\/tr>/gi;
        let rm;
        while ((rm = rRe.exec(tm[1])) !== null) {
          const cells = [];
          const cRe = /<t[hd]\\b[^>]*>([\\s\\S]*?)<\\/t[hd]>/gi;
          let cm;
          while ((cm = cRe.exec(rm[1])) !== null) {
            cells.push(__stripTags(cm[1]));
          }
          if (cells.length > 0) rows.push(cells);
        }
        tables.push(rows);
      }
      return tables;
    },
    summarizeHtml(html, maxItems = 32) {
      const src = String(html ?? "");
      const titleMatch = /<title\\b[^>]*>([\\s\\S]*?)<\\/title>/i.exec(src);
      const headings = [];
      const hRe = /<h([1-6])\\b[^>]*>([\\s\\S]*?)<\\/h\\1>/gi;
      let hm;
      while ((hm = hRe.exec(src)) !== null && headings.length < maxItems) {
        headings.push({ level: Number(hm[1]), text: __stripTags(hm[2]) });
      }
      const inputs = [];
      const iRe = /<(input|textarea|select|button)\\b([^>]*)>(?:([\\s\\S]*?)<\\/\\1>)?/gi;
      let im;
      while ((im = iRe.exec(src)) !== null && inputs.length < maxItems) {
        const attrs = __parseAttrs(im[2]);
        inputs.push({
          tag: im[1].toLowerCase(),
          ...(attrs.type ? { type: attrs.type } : {}),
          ...(attrs.name ? { name: attrs.name } : {}),
          ...(attrs.id ? { id: attrs.id } : {}),
          ...(attrs.placeholder ? { placeholder: attrs.placeholder } : {}),
          ...(im[3] ? { text: __stripTags(im[3]) } : {}),
        });
      }
      const links = dom.extractLinks(src, maxItems);
      const textPreview = __stripTags(src).slice(0, 1200);
      return {
        title: titleMatch ? __stripTags(titleMatch[1]) : "",
        headings,
        inputs,
        links,
        textPreview,
      };
    },
    summarizeAx(elements, maxItems = 40) {
      const list = Array.isArray(elements) ? elements : [];
      const byRole = {};
      const actionable = [];
      const focused = [];
      const dialogs = [];
      for (const el of list) {
        if (!el || typeof el !== "object") continue;
        const role = String(el.role || "unknown");
        byRole[role] = (byRole[role] || 0) + 1;
        if (el.is_focused_editable) {
          focused.push({ n: el.n, role, name: el.name || "", value: el.value || "" });
        }
        if (el.in_dialog) {
          dialogs.push({ n: el.n, role, name: el.name || "" });
        }
        if (actionable.length < maxItems && el.enabled !== false) {
          actionable.push({ n: el.n, role, name: el.name || "", bounds: el.bounds });
        }
      }
      return { total: list.length, byRole, actionable, focused, dialogs };
    },
  });

  const text = Object.freeze({
    lines(str) {
      return String(str ?? "").split(/\\r?\\n/);
    },
    words(str) {
      return String(str ?? "").trim().split(/\\s+/).filter(Boolean);
    },
    grep(str, pattern, flags = "i") {
      const re = pattern instanceof RegExp ? pattern : new RegExp(String(pattern), String(flags || ""));
      const rows = String(str ?? "").split(/\\r?\\n/);
      const matches = [];
      for (let i = 0; i < rows.length; i += 1) {
        if (re.test(rows[i])) matches.push({ lineNumber: i + 1, text: rows[i] });
      }
      return matches;
    },
    numbers(str) {
      const hits = String(str ?? "").match(/[-+]?\\d+(?:\\.\\d+)?/g);
      return hits ? hits.map(Number).filter(Number.isFinite) : [];
    },
  });

  const parsedInput = __inputJson === undefined ? undefined : JSON.parse(__inputJson);

  globalThis.console = sandboxConsole;
  globalThis.math = math;
  globalThis.json = json;
  globalThis.csv = csv;
  globalThis.dom = dom;
  globalThis.text = text;
  globalThis.input = parsedInput;
  globalThis.data = parsedInput;

  if (__hasFsBridge && typeof __fsBridgeFn === "function") {
    const __hostReadText = __fsBridgeFn;
    globalThis.fs = Object.freeze({
      readText(relPath) {
        const pathStr = String(relPath ?? "");
        return new Promise((resolve, reject) => {
          try {
            __hostReadText(
              pathStr,
              (text) => resolve(String(text ?? "")),
              (errMsg) => reject(new Error(String(errMsg || "fs_read_denied"))),
            );
          } catch (_err) {
            reject(new Error("fs_read_denied"));
          }
        });
      },
    });
  }

  return function __collectLogs() {
    return __logs.slice();
  };
})
`;

const WORKER_BOOTSTRAP_SOURCE = `
"use strict";
const { parentPort, workerData } = require("node:worker_threads");
const vm = require("node:vm");

const { code, inputJson, timeoutMs, hasFsBridge, helpersSource } = workerData;

function compileUserScript(src) {
  const trimmed = String(src || "").trim();
  const wantsAsync = /\\bawait\\b/.test(trimmed);
  if (!wantsAsync) {
    try {
      return new vm.Script(trimmed, { filename: "ptc-run-code.js" });
    } catch {
      // Fall through to function wrapper for top-level \`return\`.
    }
  }
  const wrapped = wantsAsync
    ? "(async function() {\\n\\"use strict\\";\\n" + trimmed + "\\n})()"
    : "(function() {\\n\\"use strict\\";\\n" + trimmed + "\\n})()";
  return new vm.Script(wrapped, { filename: "ptc-run-code.js" });
}

function createRpcBridge() {
  let reqSeq = 0;
  const pending = new Map();
  parentPort.on("message", (msg) => {
    if (!msg || msg.kind !== "fs_read_reply") return;
    const entry = pending.get(msg.id);
    if (!entry) return;
    pending.delete(msg.id);
    try {
      if (msg.ok) entry.onOk(String(msg.text ?? ""));
      else entry.onErr(String(msg.error || "fs_read_denied"));
    } catch {
      // Never propagate sandbox callback faults into host listener.
    }
  });
  return Object.freeze(
    Object.setPrototypeOf((relPath, onOk, onErr) => {
      const id = ++reqSeq;
      pending.set(id, { onOk, onErr });
      parentPort.postMessage({ kind: "fs_read_req", id, relPath: String(relPath ?? "") });
    }, null),
  );
}

(async () => {
  const startedAt = performance.now();
  let collectLogs = () => [];
  try {
    const sandbox = Object.create(null);
    const context = vm.createContext(sandbox, {
      name: "ptc-sandbox",
      codeGeneration: { strings: false, wasm: false },
    });

    const helpersFactory = new vm.Script(helpersSource, {
      filename: "ptc-helpers.js",
    }).runInContext(context, { timeout: 500 });

    const bridge = hasFsBridge ? createRpcBridge() : undefined;
    collectLogs = helpersFactory(inputJson, Boolean(hasFsBridge), bridge);

    const script = compileUserScript(code);
    const raw = script.runInContext(context, {
      timeout: timeoutMs,
      breakOnSigint: true,
    });

    let resolved = raw;
    if (raw && typeof raw.then === "function") {
      let timer;
      resolved = await Promise.race([
        raw,
        new Promise((_, reject) => {
          timer = setTimeout(
            () => reject(new Error("Script execution timed out after " + timeoutMs + "ms")),
            timeoutMs,
          );
        }),
      ]).finally(() => {
        if (timer) clearTimeout(timer);
      });
    }

    const jsonText = JSON.stringify(resolved === undefined ? null : resolved);
    const data = jsonText === undefined ? null : JSON.parse(jsonText);
    parentPort.postMessage({
      kind: "result",
      ok: true,
      data,
      error: null,
      logs: collectLogs(),
      durationMs: Math.max(0, Math.round(performance.now() - startedAt)),
    });
  } catch (err) {
    const message = err && err.message ? String(err.message) : String(err);
    const timedOut = /timed out/i.test(message);
    let logs = [];
    try { logs = collectLogs(); } catch {}
    parentPort.postMessage({
      kind: "result",
      ok: false,
      data: null,
      error: message,
      logs,
      timedOut,
      durationMs: Math.max(0, Math.round(performance.now() - startedAt)),
    });
  }
})();
`;

const DANGEROUS_CODE_ESCAPE_PATTERNS: readonly (readonly [RegExp, string])[] = [
  [
    /\b(?:child_process|node:child_process|worker_threads|node:worker_threads)\b/i,
    "disallowed_process_module",
  ],
  [
    /\b(?:require\s*\(|process\.exit|process\.env|globalThis\.process)\b/,
    "disallowed_ambient_process",
  ],
  [
    /\bimport\s*\(/,
    "disallowed_dynamic_import",
  ],
];

/**
 * Deterministic preflight check on PTC code strings before SafetyGate & VM
 * execution. Blocks overt shell/process escape strings cleanly.
 */
export function checkDangerousPtcCode(code: string): string | undefined {
  const trimmed = code.trim();
  if (!trimmed) return "empty_code";
  for (const [pattern, reason] of DANGEROUS_CODE_ESCAPE_PATTERNS) {
    if (pattern.test(trimmed)) return reason;
  }
  const shellHit = checkDangerousShellCommand(trimmed, process.platform);
  if (shellHit) return `dangerous_shell_pattern:${shellHit}`;
  return undefined;
}

function normalizeJsonSafeValue(
  raw: unknown,
  maxOutputBytes: number,
): { readonly ok: true; readonly data: unknown } | { readonly ok: false; readonly error: string } {
  try {
    const serialized = JSON.stringify(raw === undefined ? null : raw);
    if (serialized === undefined) {
      return { ok: true, data: null };
    }
    const byteLen = Buffer.byteLength(serialized, "utf8");
    if (byteLen > maxOutputBytes) {
      return {
        ok: false,
        error: `output_too_large:${String(byteLen)}>${String(maxOutputBytes)}`,
      };
    }
    return { ok: true, data: JSON.parse(serialized) as unknown };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

async function readGatedFileForPtc(params: {
  readonly relPath: string;
  readonly allowedReadRoot: string;
  readonly safetyGate: SafetyGate;
  readonly mode: SkydiveMode;
}): Promise<{ readonly ok: true; readonly text: string } | { readonly ok: false; readonly error: string }> {
  const rawRel = params.relPath.trim();
  if (
    !rawRel ||
    rawRel.includes("\0") ||
    path.isAbsolute(rawRel) ||
    /^[a-zA-Z]:/.test(rawRel) ||
    rawRel.startsWith("/") ||
    rawRel.startsWith("\\")
  ) {
    return { ok: false, error: "safety_blocked:invalid_relative_path" };
  }
  const segments = rawRel.replace(/\\/g, "/").split("/").filter(Boolean);
  for (const seg of segments) {
    if (seg === "..") {
      return { ok: false, error: "safety_blocked:path_traversal" };
    }
    if (
      SENSITIVE_PATH_SEGMENT_RE.test(seg) ||
      SENSITIVE_FILE_EXT_RE.test(seg)
    ) {
      return { ok: false, error: `safety_blocked:sensitive_path:${seg}` };
    }
  }

  const parsedCmd: ParsedCommand = {
    line: `open ${rawRel}`,
    verb: "open",
    category: "acting",
    args: [rawRel],
    text: rawRel,
  };
  const verdict = await params.safetyGate.assess(parsedCmd, {
    mode: params.mode,
    provenance: "model_turn",
    userRequest: rawRel,
  });
  if (verdict.outcome === "block") {
    return { ok: false, error: `safety_blocked:${verdict.reason}` };
  }

  try {
    const realRoot = await fsPromises.realpath(params.allowedReadRoot);
    const candidate = path.resolve(realRoot, rawRel);
    const realTarget = await fsPromises.realpath(candidate);
    const rel = path.relative(realRoot, realTarget);
    if (rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
      return { ok: false, error: "safety_blocked:escaped_read_root" };
    }
    const resolvedSegments = rel.replace(/\\/g, "/").split("/").filter(Boolean);
    for (const seg of resolvedSegments) {
      if (
        seg === ".." ||
        SENSITIVE_PATH_SEGMENT_RE.test(seg) ||
        SENSITIVE_FILE_EXT_RE.test(seg)
      ) {
        return { ok: false, error: `safety_blocked:sensitive_path:${seg}` };
      }
    }
    const stat = await fsPromises.stat(realTarget);
    if (!stat.isFile()) {
      return { ok: false, error: "not_a_regular_file" };
    }
    if (stat.size > DEFAULT_PTC_MAX_READ_BYTES) {
      return { ok: false, error: `file_too_large:${String(stat.size)}` };
    }
    const text = await fsPromises.readFile(realTarget, "utf8");
    return { ok: true, text: redactShellSecrets(text) };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

async function runInProcessVm(params: {
  readonly code: string;
  readonly inputJson: string | undefined;
  readonly timeoutMs: number;
  readonly maxOutputBytes: number;
  readonly allowedReadRoot: string | undefined;
  readonly safetyGate: SafetyGate;
  readonly mode: SkydiveMode;
  readonly signal: AbortSignal | undefined;
}): Promise<PtcExecutionResult> {
  const startedAt = performance.now();
  let collectLogs: () => string[] = () => [];
  let disposed = false;
  try {
    const sandbox = Object.create(null) as Record<string, unknown>;
    const context = vm.createContext(sandbox, {
      name: "ptc-sandbox-vm",
      codeGeneration: { strings: false, wasm: false },
    });

    const helpersFactory = new vm.Script(SANDBOX_HELPERS_SOURCE, {
      filename: "ptc-helpers.js",
    }).runInContext(context, { timeout: 500 }) as (
      inputJson: string | undefined,
      hasFsBridge: boolean,
      fsBridgeFn?: (
        relPath: string,
        onOk: (text: string) => void,
        onErr: (error: string) => void,
      ) => void,
    ) => () => string[];

    const hasFsBridge = params.allowedReadRoot !== undefined;
    let inProcessActiveFsReads = 0;
    let inProcessTotalFsReads = 0;
    const bridge = hasFsBridge
      ? Object.freeze(
          Object.setPrototypeOf(
            (
              relPath: string,
              onOk: (text: string) => void,
              onErr: (error: string) => void,
            ): void => {
              if (disposed) return;
              if (
                inProcessActiveFsReads >= MAX_PTC_CONCURRENT_FS_READS ||
                inProcessTotalFsReads >= MAX_PTC_TOTAL_FS_READS
              ) {
                try {
                  onErr("safety_blocked:fs_rate_limited");
                } catch {
                  // Ignore sandbox callback errors.
                }
                return;
              }
              inProcessActiveFsReads += 1;
              inProcessTotalFsReads += 1;
              void readGatedFileForPtc({
                relPath,
                allowedReadRoot: params.allowedReadRoot!,
                safetyGate: params.safetyGate,
                mode: params.mode,
              })
                .then(
                  (res) => {
                    if (disposed) return;
                    try {
                      if (res.ok) {
                        onOk(String(res.text));
                      } else {
                        onErr(String(res.error));
                      }
                    } catch {
                      // Ignore sandbox callback disposal/errors.
                    }
                  },
                  (err: unknown) => {
                    if (disposed) return;
                    try {
                      onErr(err instanceof Error ? err.message : String(err));
                    } catch {
                      // Ignore sandbox callback disposal/errors.
                    }
                  },
                )
                .finally(() => {
                  inProcessActiveFsReads = Math.max(
                    0,
                    inProcessActiveFsReads - 1,
                  );
                });
            },
            null,
          ),
        )
      : undefined;

    collectLogs = helpersFactory(params.inputJson, hasFsBridge, bridge);

    const trimmed = params.code.trim();
    const wantsAsync = /\bawait\b/.test(trimmed);
    let script: vm.Script;
    if (!wantsAsync) {
      try {
        script = new vm.Script(trimmed, { filename: "ptc-run-code.js" });
      } catch {
        script = new vm.Script(
          `(function() {\n"use strict";\n${trimmed}\n})()`,
          { filename: "ptc-run-code.js" },
        );
      }
    } else {
      script = new vm.Script(
        `(async function() {\n"use strict";\n${trimmed}\n})()`,
        { filename: "ptc-run-code.js" },
      );
    }

    const raw = script.runInContext(context, {
      timeout: params.timeoutMs,
      breakOnSigint: true,
    }) as unknown;

    let resolved = raw;
    if (
      raw !== null &&
      (typeof raw === "object" || typeof raw === "function") &&
      typeof (raw as { then?: unknown }).then === "function"
    ) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      let onAbort: (() => void) | undefined;
      try {
        resolved = await Promise.race([
          raw as Promise<unknown>,
          new Promise<never>((_, reject) => {
            timer = setTimeout(
              () =>
                reject(
                  new Error(
                    `Script execution timed out after ${String(params.timeoutMs)}ms`,
                  ),
                ),
              params.timeoutMs,
            );
            timer.unref?.();
            if (params.signal) {
              onAbort = () => reject(new Error("aborted"));
              params.signal.addEventListener("abort", onAbort, { once: true });
            }
          }),
        ]);
      } finally {
        if (timer) clearTimeout(timer);
        if (onAbort && params.signal) {
          params.signal.removeEventListener("abort", onAbort);
        }
      }
    }

    const remainingTimeoutMs = Math.max(
      1,
      Math.ceil(params.timeoutMs - (performance.now() - startedAt)),
    );
    // Serialize result INSIDE the VM context under `timeout` so hostile objects
    // (e.g. `{ toJSON() { while (true) {} } }`) cannot escape the VM timeout and
    // freeze the host Node.js event loop in `JSON.stringify`.
    let serializedResult: string | undefined;
    try {
      sandbox.__ptc_raw_result = resolved;
      const serializeScript = new vm.Script(
        `(function() {
          "use strict";
          const v = __ptc_raw_result;
          if (v === undefined) return "null";
          const s = JSON.stringify(v);
          return s === undefined ? "null" : s;
        })()`,
        { filename: "ptc-serialize.js" },
      );
      serializedResult = serializeScript.runInContext(context, {
        timeout: remainingTimeoutMs,
        breakOnSigint: true,
      }) as string;
    } finally {
      delete sandbox.__ptc_raw_result;
    }
    const byteLen = Buffer.byteLength(serializedResult ?? "null", "utf8");
    const normalized:
      | { readonly ok: true; readonly data: unknown }
      | { readonly ok: false; readonly error: string } =
      byteLen > params.maxOutputBytes
        ? {
            ok: false,
            error: `output_too_large:${String(byteLen)}>${String(params.maxOutputBytes)}`,
          }
        : { ok: true, data: JSON.parse(serializedResult ?? "null") as unknown };
    const logs = collectLogs();
    const durationMs = Math.max(0, Math.round(performance.now() - startedAt));
    if (!normalized.ok) {
      return {
        ok: false,
        data: null,
        error: normalized.error,
        ...(logs.length > 0 ? { logs } : {}),
        durationMs,
      };
    }
    return {
      ok: true,
      data: normalized.data,
      error: null,
      ...(logs.length > 0 ? { logs } : {}),
      durationMs,
    };
  } catch (err) {
    // Extract error message without invoking hostile user-defined `.message` getters
    // or `.toString()` hooks on the host event loop outside VM timeout.
    let message: string;
    try {
      if (typeof err === "string") {
        message = err;
      } else if (err instanceof Error) {
        const desc = Object.getOwnPropertyDescriptor(err, "message");
        if (desc && typeof desc.value === "string") {
          message = desc.value;
        } else if (
          Object.getPrototypeOf(err) === Error.prototype ||
          Object.getPrototypeOf(err) === TypeError.prototype ||
          Object.getPrototypeOf(err) === SyntaxError.prototype ||
          Object.getPrototypeOf(err) === RangeError.prototype ||
          Object.getPrototypeOf(err) === ReferenceError.prototype
        ) {
          message = err.message;
        } else {
          message = err.name || "Error";
        }
      } else if (err !== null && typeof err === "object") {
        const desc = Object.getOwnPropertyDescriptor(err, "message");
        if (desc && typeof desc.value === "string") {
          message = desc.value;
        } else {
          message = Object.prototype.toString.call(err);
        }
      } else {
        message = String(err);
      }
    } catch {
      message = "sandbox_error";
    }
    const timedOut = /timed out/i.test(message);
    let logs: string[];
    try {
      logs = collectLogs();
    } catch {
      logs = [];
    }
    return {
      ok: false,
      data: null,
      error: message,
      ...(logs.length > 0 ? { logs } : {}),
      ...(timedOut ? { timedOut: true } : {}),
      durationMs: Math.max(0, Math.round(performance.now() - startedAt)),
    };
  } finally {
    disposed = true;
  }
}

async function runInWorkerIsolate(params: {
  readonly code: string;
  readonly inputJson: string | undefined;
  readonly timeoutMs: number;
  readonly maxOutputBytes: number;
  readonly maxOldGenMb: number;
  readonly allowedReadRoot: string | undefined;
  readonly safetyGate: SafetyGate;
  readonly mode: SkydiveMode;
  readonly signal: AbortSignal | undefined;
}): Promise<PtcExecutionResult> {
  const startedAt = performance.now();

  return await new Promise<PtcExecutionResult>((resolve) => {
    let settled = false;
    let worker: Worker | undefined;
    let hardTimer: ReturnType<typeof setTimeout> | undefined;

    const cleanup = (): void => {
      if (hardTimer) {
        clearTimeout(hardTimer);
        hardTimer = undefined;
      }
      if (params.signal) {
        params.signal.removeEventListener("abort", onAbort);
      }
    };

    const finish = (res: PtcExecutionResult): void => {
      if (settled) return;
      settled = true;
      cleanup();
      if (worker) {
        void worker.terminate().catch(() => {});
      }
      resolve(res);
    };

    const onAbort = (): void => {
      finish({
        ok: false,
        data: null,
        error: "aborted",
        durationMs: Math.max(0, Math.round(performance.now() - startedAt)),
      });
    };

    if (params.signal?.aborted) {
      onAbort();
      return;
    }

    try {
      worker = new Worker(WORKER_BOOTSTRAP_SOURCE, {
        eval: true,
        workerData: {
          code: params.code,
          inputJson: params.inputJson,
          timeoutMs: params.timeoutMs,
          hasFsBridge: params.allowedReadRoot !== undefined,
          helpersSource: SANDBOX_HELPERS_SOURCE,
        },
        resourceLimits: {
          maxOldGenerationSizeMb: params.maxOldGenMb,
          maxYoungGenerationSizeMb: DEFAULT_PTC_MAX_YOUNG_GEN_MB,
          codeRangeSizeMb: 16,
        },
      });
    } catch (err) {
      finish({
        ok: false,
        data: null,
        error: err instanceof Error ? err.message : String(err),
        durationMs: Math.max(0, Math.round(performance.now() - startedAt)),
      });
      return;
    }

    hardTimer = setTimeout(() => {
      finish({
        ok: false,
        data: null,
        error: `Script execution timed out after ${String(params.timeoutMs)}ms`,
        timedOut: true,
        durationMs: Math.max(0, Math.round(performance.now() - startedAt)),
      });
    }, params.timeoutMs + 250);
    hardTimer.unref?.();

    params.signal?.addEventListener("abort", onAbort, { once: true });

    let activeFsReads = 0;
    let totalFsReads = 0;

    worker.on("message", (msg: unknown) => {
      if (!msg || typeof msg !== "object") return;
      const rec = msg as Record<string, unknown>;
      if (rec.kind === "fs_read_req") {
        const reqId = rec.id;
        const relPath = typeof rec.relPath === "string" ? rec.relPath : "";
        if (!params.allowedReadRoot) {
          worker?.postMessage({
            kind: "fs_read_reply",
            id: reqId,
            ok: false,
            error: "fs_disabled",
          });
          return;
        }
        if (
          activeFsReads >= MAX_PTC_CONCURRENT_FS_READS ||
          totalFsReads >= MAX_PTC_TOTAL_FS_READS
        ) {
          worker?.postMessage({
            kind: "fs_read_reply",
            id: reqId,
            ok: false,
            error: "safety_blocked:fs_rate_limited",
          });
          return;
        }
        activeFsReads += 1;
        totalFsReads += 1;
        void readGatedFileForPtc({
          relPath,
          allowedReadRoot: params.allowedReadRoot,
          safetyGate: params.safetyGate,
          mode: params.mode,
        })
          .then((readRes) => {
            if (settled) return;
            worker?.postMessage({
              kind: "fs_read_reply",
              id: reqId,
              ok: readRes.ok,
              ...(readRes.ok
                ? { text: readRes.text }
                : { error: readRes.error }),
            });
          })
          .finally(() => {
            activeFsReads = Math.max(0, activeFsReads - 1);
          });
        return;
      }

      if (rec.kind === "result") {
        const ok = rec.ok === true;
        const logs = Array.isArray(rec.logs)
          ? rec.logs.filter((x): x is string => typeof x === "string")
          : [];
        const durationMs =
          typeof rec.durationMs === "number"
            ? rec.durationMs
            : Math.max(0, Math.round(performance.now() - startedAt));
        if (!ok) {
          finish({
            ok: false,
            data: null,
            error:
              typeof rec.error === "string" ? rec.error : "execution_failed",
            ...(logs.length > 0 ? { logs } : {}),
            ...(rec.timedOut === true ? { timedOut: true } : {}),
            durationMs,
          });
          return;
        }
        const normalized = normalizeJsonSafeValue(
          rec.data,
          params.maxOutputBytes,
        );
        if (!normalized.ok) {
          finish({
            ok: false,
            data: null,
            error: normalized.error,
            ...(logs.length > 0 ? { logs } : {}),
            durationMs,
          });
          return;
        }
        finish({
          ok: true,
          data: normalized.data,
          error: null,
          ...(logs.length > 0 ? { logs } : {}),
          durationMs,
        });
      }
    });

    worker.once("error", (err) => {
      finish({
        ok: false,
        data: null,
        error: err instanceof Error ? err.message : String(err),
        durationMs: Math.max(0, Math.round(performance.now() - startedAt)),
      });
    });

    worker.once("exit", (exitCode) => {
      if (!settled) {
        finish({
          ok: false,
          data: null,
          error: `worker_exited_unexpectedly:${String(exitCode)}`,
          durationMs: Math.max(0, Math.round(performance.now() - startedAt)),
        });
      }
    });
  });
}

/**
 * Evaluates JavaScript code inside an isolated PTC sandbox.
 * Enforces `SafetyGate` pre-checks, strict timeouts, heap memory caps,
 * and zero ambient FS/process globals. Never throws.
 */
export async function runPtcCode(
  code: string,
  options: PtcRuntimeOptions = {},
): Promise<PtcExecutionResult> {
  const startedAt = performance.now();
  const safetyGate = options.safetyGate ?? new SafetyGate();
  const mode = options.mode ?? "drive";

  if (options.signal?.aborted) {
    return {
      ok: false,
      data: null,
      error: "aborted",
      durationMs: 0,
    };
  }

  const trimmed = typeof code === "string" ? code.trim() : "";
  const preflightBlock = checkDangerousPtcCode(trimmed);
  if (preflightBlock) {
    return {
      ok: false,
      data: null,
      error: `safety_blocked:${preflightBlock}`,
      durationMs: Math.max(0, Math.round(performance.now() - startedAt)),
    };
  }

  const gateVerdict = await safetyGate.assess(
    {
      line: `run_code ${trimmed}`,
      verb: "inspect",
      category: "acting",
      args: [trimmed],
      text: trimmed,
    },
    {
      mode,
      provenance: "model_turn",
      userRequest: trimmed,
    },
    options.signal,
  );
  if (gateVerdict.outcome === "block" || gateVerdict.outcome === "confirm") {
    return {
      ok: false,
      data: null,
      error: `safety_blocked:${gateVerdict.reason}`,
      durationMs: Math.max(0, Math.round(performance.now() - startedAt)),
    };
  }

  let inputJson: string | undefined;
  if (options.input !== undefined) {
    try {
      inputJson = JSON.stringify(options.input);
    } catch (err) {
      return {
        ok: false,
        data: null,
        error: `invalid_input:${err instanceof Error ? err.message : String(err)}`,
        durationMs: Math.max(0, Math.round(performance.now() - startedAt)),
      };
    }
  }

  const timeoutMs = Math.max(
    50,
    Math.min(
      MAX_PTC_TIMEOUT_MS,
      Math.round(options.timeoutMs ?? DEFAULT_PTC_TIMEOUT_MS),
    ),
  );
  const maxOutputBytes = Math.max(
    512,
    Math.round(options.maxOutputBytes ?? DEFAULT_PTC_MAX_OUTPUT_BYTES),
  );
  const maxOldGenMb = Math.max(
    16,
    Math.min(256, Math.round(options.maxOldGenMb ?? DEFAULT_PTC_MAX_OLD_GEN_MB)),
  );

  if (options.useWorker === false) {
    return await runInProcessVm({
      code: trimmed,
      inputJson,
      timeoutMs,
      maxOutputBytes,
      allowedReadRoot: options.allowedReadRoot,
      safetyGate,
      mode,
      signal: options.signal,
    });
  }

  return await runInWorkerIsolate({
    code: trimmed,
    inputJson,
    timeoutMs,
    maxOutputBytes,
    maxOldGenMb,
    allowedReadRoot: options.allowedReadRoot,
    safetyGate,
    mode,
    signal: options.signal,
  });
}

export function createPtcCodeRunner(
  defaultOptions: PtcRuntimeOptions = {},
): PtcCodeRunner {
  return async (code, callOptions) =>
    await runPtcCode(code, { ...defaultOptions, ...callOptions });
}
