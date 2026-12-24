export interface TimelineProbe {
  readonly kind: "timeline";
  readonly start?: string;
  readonly end?: string;
  readonly lastSeconds?: number;
  readonly seqRange?: readonly [number, number];
  readonly entryRange?: readonly [number, number];
  readonly query?: string;
  readonly maxImages?: number;
}

export interface AxTreeProbe {
  readonly kind: "ax_tree";
  readonly query?: string;
  readonly maxDepth?: number;
}

export interface RoiZoomProbe {
  readonly kind: "roi_zoom";
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export interface FileStatProbe {
  readonly kind: "file_stat";
  readonly relativePath: string;
  readonly maxBytes?: number;
}

export interface ShellProbe {
  readonly kind: "shell";
  readonly command: string;
  readonly cwd?: string;
  readonly timeoutMs?: number;
}

export type ReadOnlyProbe =
  | TimelineProbe
  | AxTreeProbe
  | RoiZoomProbe
  | FileStatProbe
  | ShellProbe;

export type AllowedProbeKind = ReadOnlyProbe["kind"];

export const ALLOWED_PROBE_KINDS: ReadonlySet<AllowedProbeKind> = new Set([
  "timeline",
  "ax_tree",
  "roi_zoom",
  "file_stat",
  "shell",
]);

export interface ParseArbiterEnvelopeOptions {
  readonly allowShellProbe?: boolean;
}

export type ArbiterVerdict = "complete" | "continue" | "probe" | "blocked";

const ALLOWED_VERDICTS: ReadonlySet<ArbiterVerdict> = new Set([
  "complete",
  "continue",
  "probe",
  "blocked",
]);

export interface WatchPatch {
  readonly add?: readonly string[];
  readonly remove?: readonly string[];
  readonly resolve?: readonly string[];
  readonly keepWatching?: boolean;
}

export interface ArbiterEnvelope {
  readonly verdict: ArbiterVerdict;
  readonly milestones: readonly string[];
  readonly utterance?: string;
  readonly probe?: ReadOnlyProbe;
  readonly watchPatch?: WatchPatch;
}

export interface WatchCleanupEnvelope {
  readonly resolved: readonly string[];
  readonly active: readonly string[];
  readonly keepWatching: boolean;
}

export class UnsafeProbeError extends Error {
  readonly probeKind: string;

  constructor(probeKind: string, message?: string) {
    super(
      message ??
        `Unsafe or unsupported probe kind "${probeKind}". Only read-only probes (${[...ALLOWED_PROBE_KINDS].join(", ")}) are permitted.`,
    );
    this.name = "UnsafeProbeError";
    this.probeKind = probeKind;
  }
}

export class ArbiterParseError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "ArbiterParseError";
    this.code = code;
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stripThinkAndFences(raw: string): string {
  let cleaned = raw.replace(/<think>[\s\S]*?<\/think>/gi, "").trim();
  const fenced = /^```(?:json|jsonc)?\s*\n?([\s\S]*?)\n?```$/i.exec(cleaned);
  if (fenced?.[1] !== undefined) {
    cleaned = fenced[1].trim();
  } else {
    const innerFence = /```(?:json|jsonc)?\s*\n?([\s\S]*?)\n?```/i.exec(
      cleaned,
    );
    if (innerFence?.[1] !== undefined) {
      cleaned = innerFence[1].trim();
    }
  }
  return cleaned;
}

function extractBalancedJsonObjectText(text: string): string | undefined {
  let start = -1;
  let depth = 0;
  let inString = false;
  let escaped = false;

  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!;
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }

    if (ch === '"') {
      inString = true;
      continue;
    }

    if (ch === "{") {
      if (depth === 0) {
        start = i;
      }
      depth += 1;
    } else if (ch === "}") {
      if (depth > 0) {
        depth -= 1;
        if (depth === 0 && start !== -1) {
          return text.slice(start, i + 1);
        }
      }
    }
  }
  return undefined;
}

function extractJsonRecord(raw: string): Record<string, unknown> {
  const cleaned = stripThinkAndFences(raw);
  if (cleaned.length === 0) {
    throw new ArbiterParseError("EMPTY_OUTPUT", "Arbiter response is empty");
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(cleaned);
  } catch {
    const candidate = extractBalancedJsonObjectText(cleaned);
    if (!candidate) {
      throw new ArbiterParseError(
        "INVALID_JSON",
        "Could not extract a JSON object from Arbiter response",
      );
    }
    try {
      parsed = JSON.parse(candidate);
    } catch (error) {
      throw new ArbiterParseError(
        "INVALID_JSON",
        `Malformed JSON object in Arbiter response: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  if (!isPlainObject(parsed)) {
    throw new ArbiterParseError(
      "ROOT_NOT_OBJECT",
      "Arbiter JSON root must be an object",
    );
  }
  return parsed;
}

function parseOptionalString(
  value: unknown,
  field: string,
): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string") {
    throw new ArbiterParseError(
      "INVALID_FIELD_TYPE",
      `Field "${field}" must be a string`,
    );
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function parseStringArray(
  value: unknown,
  field: string,
  allowSingleString = false,
): readonly string[] {
  if (value === undefined || value === null) return [];
  if (allowSingleString && typeof value === "string") {
    const trimmed = value.trim();
    return trimmed.length > 0 ? [trimmed] : [];
  }
  if (!Array.isArray(value)) {
    throw new ArbiterParseError(
      "INVALID_FIELD_TYPE",
      `Field "${field}" must be an array of strings`,
    );
  }
  const out: string[] = [];
  for (const item of value) {
    if (typeof item !== "string") {
      throw new ArbiterParseError(
        "INVALID_FIELD_TYPE",
        `Every element of "${field}" must be a string`,
      );
    }
    const trimmed = item.trim();
    if (trimmed.length > 0) {
      out.push(trimmed);
    }
  }
  return out;
}

function parseFiniteNumberField(
  value: unknown,
  field: string,
  opts?: {
    readonly min?: number;
    readonly exclusiveMin?: number;
    readonly integer?: boolean;
  },
): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new ArbiterParseError(
      "INVALID_FIELD_TYPE",
      `Field "${field}" must be a finite number`,
    );
  }
  if (opts?.integer && !Number.isSafeInteger(value)) {
    throw new ArbiterParseError(
      "INVALID_FIELD_VALUE",
      `Field "${field}" must be an integer`,
    );
  }
  if (opts?.min !== undefined && value < opts.min) {
    throw new ArbiterParseError(
      "INVALID_FIELD_VALUE",
      `Field "${field}" must be >= ${opts.min}`,
    );
  }
  if (opts?.exclusiveMin !== undefined && value <= opts.exclusiveMin) {
    throw new ArbiterParseError(
      "INVALID_FIELD_VALUE",
      `Field "${field}" must be > ${opts.exclusiveMin}`,
    );
  }
  return value;
}

function parseOptionalNumberTuple(
  value: unknown,
  field: string,
): readonly [number, number] | undefined {
  if (value === undefined || value === null) return undefined;
  if (!Array.isArray(value) || value.length !== 2) {
    throw new ArbiterParseError(
      "INVALID_FIELD_TYPE",
      `Field "${field}" must be a [start, end] tuple of two numbers`,
    );
  }
  const first = parseFiniteNumberField(value[0], `${field}[0]`);
  const second = parseFiniteNumberField(value[1], `${field}[1]`);
  if (second < first) {
    throw new ArbiterParseError(
      "INVALID_FIELD_VALUE",
      `Field "${field}" end (${second}) must be >= start (${first})`,
    );
  }
  return [first, second];
}

export function isAllowedProbeKind(kind: string): kind is AllowedProbeKind {
  return (ALLOWED_PROBE_KINDS as ReadonlySet<string>).has(kind);
}

function parseProbe(
  rawProbe: unknown,
  options?: ParseArbiterEnvelopeOptions,
): ReadOnlyProbe {
  if (!isPlainObject(rawProbe)) {
    throw new ArbiterParseError(
      "INVALID_PROBE",
      "Probe must be a JSON object with a valid read-only kind",
    );
  }
  const rawKind = rawProbe.kind;
  if (typeof rawKind !== "string" || rawKind.trim().length === 0) {
    throw new UnsafeProbeError(
      typeof rawKind === "string" ? rawKind : String(rawKind),
    );
  }
  const kind = rawKind.trim();
  if (!isAllowedProbeKind(kind)) {
    throw new UnsafeProbeError(kind);
  }
  if (kind === "shell" && options?.allowShellProbe === false) {
    throw new UnsafeProbeError(kind);
  }

  switch (kind) {
    case "timeline": {
      const start = parseOptionalString(rawProbe.start, "probe.start");
      const end = parseOptionalString(rawProbe.end, "probe.end");
      const lastSeconds =
        rawProbe.lastSeconds !== undefined && rawProbe.lastSeconds !== null
          ? parseFiniteNumberField(rawProbe.lastSeconds, "probe.lastSeconds", {
              exclusiveMin: 0,
            })
          : undefined;
      const seqRange = parseOptionalNumberTuple(
        rawProbe.seqRange,
        "probe.seqRange",
      );
      const entryRange = parseOptionalNumberTuple(
        rawProbe.entryRange,
        "probe.entryRange",
      );
      const query = parseOptionalString(rawProbe.query, "probe.query");
      const maxImages =
        rawProbe.maxImages !== undefined && rawProbe.maxImages !== null
          ? parseFiniteNumberField(rawProbe.maxImages, "probe.maxImages", {
              min: 1,
              integer: true,
            })
          : undefined;
      return {
        kind: "timeline",
        ...(start !== undefined ? { start } : {}),
        ...(end !== undefined ? { end } : {}),
        ...(lastSeconds !== undefined ? { lastSeconds } : {}),
        ...(seqRange !== undefined ? { seqRange } : {}),
        ...(entryRange !== undefined ? { entryRange } : {}),
        ...(query !== undefined ? { query } : {}),
        ...(maxImages !== undefined ? { maxImages } : {}),
      };
    }

    case "ax_tree": {
      const query = parseOptionalString(rawProbe.query, "probe.query");
      const maxDepth =
        rawProbe.maxDepth !== undefined && rawProbe.maxDepth !== null
          ? parseFiniteNumberField(rawProbe.maxDepth, "probe.maxDepth", {
              min: 1,
              integer: true,
            })
          : undefined;
      return {
        kind: "ax_tree",
        ...(query !== undefined ? { query } : {}),
        ...(maxDepth !== undefined ? { maxDepth } : {}),
      };
    }

    case "roi_zoom": {
      const x = parseFiniteNumberField(rawProbe.x, "probe.x", { min: 0 });
      const y = parseFiniteNumberField(rawProbe.y, "probe.y", { min: 0 });
      const width = parseFiniteNumberField(rawProbe.width, "probe.width", {
        exclusiveMin: 0,
      });
      const height = parseFiniteNumberField(rawProbe.height, "probe.height", {
        exclusiveMin: 0,
      });
      return {
        kind: "roi_zoom",
        x,
        y,
        width,
        height,
      };
    }

    case "file_stat": {
      const relativePath = parseOptionalString(
        rawProbe.relativePath,
        "probe.relativePath",
      );
      if (!relativePath) {
        throw new ArbiterParseError(
          "INVALID_PROBE",
          'file_stat probe requires a non-empty "relativePath"',
        );
      }
      const maxBytes =
        rawProbe.maxBytes !== undefined && rawProbe.maxBytes !== null
          ? parseFiniteNumberField(rawProbe.maxBytes, "probe.maxBytes", {
              min: 1,
              integer: true,
            })
          : undefined;
      return {
        kind: "file_stat",
        relativePath,
        ...(maxBytes !== undefined ? { maxBytes } : {}),
      };
    }

    case "shell": {
      const command = parseOptionalString(rawProbe.command, "probe.command");
      if (!command) {
        throw new ArbiterParseError(
          "INVALID_PROBE",
          'shell probe requires a non-empty "command"',
        );
      }
      const cwd = parseOptionalString(rawProbe.cwd, "probe.cwd");
      const timeoutMs =
        rawProbe.timeoutMs !== undefined && rawProbe.timeoutMs !== null
          ? parseFiniteNumberField(rawProbe.timeoutMs, "probe.timeoutMs", {
              exclusiveMin: 0,
            })
          : undefined;
      return {
        kind: "shell",
        command,
        ...(cwd !== undefined ? { cwd } : {}),
        ...(timeoutMs !== undefined ? { timeoutMs } : {}),
      };
    }
  }
}

function parseOptionalWatchPatch(rawPatch: unknown): WatchPatch | undefined {
  if (rawPatch === undefined || rawPatch === null) return undefined;
  if (!isPlainObject(rawPatch)) {
    throw new ArbiterParseError(
      "INVALID_FIELD_TYPE",
      'Field "watchPatch" must be an object',
    );
  }
  const add =
    rawPatch.add !== undefined
      ? parseStringArray(rawPatch.add, "watchPatch.add")
      : undefined;
  const remove =
    rawPatch.remove !== undefined
      ? parseStringArray(rawPatch.remove, "watchPatch.remove")
      : undefined;
  const resolve =
    rawPatch.resolve !== undefined
      ? parseStringArray(rawPatch.resolve, "watchPatch.resolve")
      : undefined;
  let keepWatching: boolean | undefined;
  if (rawPatch.keepWatching !== undefined && rawPatch.keepWatching !== null) {
    if (typeof rawPatch.keepWatching !== "boolean") {
      throw new ArbiterParseError(
        "INVALID_FIELD_TYPE",
        'Field "watchPatch.keepWatching" must be a boolean',
      );
    }
    keepWatching = rawPatch.keepWatching;
  }
  return {
    ...(add !== undefined ? { add } : {}),
    ...(remove !== undefined ? { remove } : {}),
    ...(resolve !== undefined ? { resolve } : {}),
    ...(keepWatching !== undefined ? { keepWatching } : {}),
  };
}

/**
 * Strictly parses and validates an `<gear:arbiter>` JSON response.
 * Strips optional markdown code fences and rejects any non-allowlisted probe
 * kind with `UnsafeProbeError`.
 */
export function parseArbiterEnvelope(
  raw: string,
  options?: ParseArbiterEnvelopeOptions,
): ArbiterEnvelope {
  const record = extractJsonRecord(raw);

  const rawVerdict = record.verdict;
  if (
    typeof rawVerdict !== "string" ||
    !(ALLOWED_VERDICTS as ReadonlySet<string>).has(rawVerdict)
  ) {
    throw new ArbiterParseError(
      "INVALID_VERDICT",
      `Arbiter verdict must be one of "complete" | "continue" | "probe" | "blocked", got ${JSON.stringify(rawVerdict)}`,
    );
  }
  const verdict = rawVerdict as ArbiterVerdict;

  const milestones = parseStringArray(record.milestones, "milestones", true);
  const utterance = parseOptionalString(record.utterance, "utterance");
  const probe =
    record.probe !== undefined && record.probe !== null
      ? parseProbe(record.probe, options)
      : undefined;
  const watchPatch = parseOptionalWatchPatch(record.watchPatch);

  if (verdict === "probe" && probe === undefined) {
    throw new ArbiterParseError(
      "MISSING_PROBE",
      'Arbiter verdict "probe" requires a typed "probe" payload',
    );
  }

  return {
    verdict,
    milestones,
    ...(utterance !== undefined ? { utterance } : {}),
    ...(probe !== undefined ? { probe } : {}),
    ...(watchPatch !== undefined ? { watchPatch } : {}),
  };
}

/**
 * Strictly parses a post-proactive-alert watch-list cleanup JSON response.
 */
export function parseWatchCleanupEnvelope(raw: string): WatchCleanupEnvelope {
  const record = extractJsonRecord(raw);
  const resolved = parseStringArray(record.resolved, "resolved");
  const active = parseStringArray(record.active, "active");

  if (typeof record.keepWatching !== "boolean") {
    throw new ArbiterParseError(
      "INVALID_FIELD_TYPE",
      'Field "keepWatching" must be a boolean',
    );
  }

  return {
    resolved,
    active,
    keepWatching: record.keepWatching,
  };
}
