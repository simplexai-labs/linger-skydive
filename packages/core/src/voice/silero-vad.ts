import { existsSync, readdirSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import type { EnergyVadOptions, VadEvent } from "./energy-vad.js";
import { StreamingPcm16Resampler } from "./resampler.js";

export const SILERO_VAD_SAMPLE_RATE = 16_000;
export const SILERO_VAD_WINDOW_SAMPLES = 512; // 32 ms @ 16 kHz
export const SILERO_VAD_WINDOW_MS =
  (SILERO_VAD_WINDOW_SAMPLES / SILERO_VAD_SAMPLE_RATE) * 1000;
export const SILERO_VAD_ONSET_PROBABILITY = 0.5;
export const SILERO_VAD_OFFSET_PROBABILITY = 0.35;
export const SILERO_VAD_DEFAULT_SPEECH_DBFS = -50.0;

export interface NeuralVadModel {
  predict(window16k512: Int16Array): Promise<number> | number;
  reset(): void;
  close?(): void;
}

export type NeuralVadFactory = () =>
  | NeuralVadModel
  | Promise<NeuralVadModel | undefined>
  | undefined;

export interface TryLoadSileroVadOptions {
  readonly extraPaths?: readonly string[];
  readonly env?: NodeJS.ProcessEnv;
  /** Optional active local installation home (e.g. `~/.simplexai` or custom install dir). */
  readonly simplexHome?: string;
  /** Defaults to `true`; set `false` in isolated temp-home tests to skip `os.homedir()` scan. */
  readonly includeDefaultUserHomes?: boolean;
  readonly platform?: NodeJS.Platform;
  readonly arch?: string;
}

interface PlatformBindingTarget {
  readonly subpkg: string;
  readonly nodeFile: string;
}

const PLATFORM_BINDING_MAP: Readonly<Record<string, PlatformBindingTarget>> = {
  "darwin-arm64": {
    subpkg: "@livekit/local-inference-darwin-arm64",
    nodeFile: "local-inference.darwin-arm64.node",
  },
  "darwin-x64": {
    subpkg: "@livekit/local-inference-darwin-x64",
    nodeFile: "local-inference.darwin-x64.node",
  },
  "win32-x64": {
    subpkg: "@livekit/local-inference-win32-x64-msvc",
    nodeFile: "local-inference.win32-x64-msvc.node",
  },
  "linux-x64": {
    subpkg: "@livekit/local-inference-linux-x64-gnu",
    nodeFile: "local-inference.linux-x64-gnu.node",
  },
  "linux-arm64": {
    subpkg: "@livekit/local-inference-linux-arm64-gnu",
    nodeFile: "local-inference.linux-arm64-gnu.node",
  },
};

const requireFromHere = createRequire(import.meta.url);

function expandSimplexHomeCandidates(
  homeBase: string,
  target: PlatformBindingTarget,
): string[] {
  const subpkgParts = target.subpkg.split("/");
  const modelsPkgDir = path.join(
    homeBase,
    "models",
    "node_modules",
    ...subpkgParts,
  );
  const desktopAgentPkgDir = path.join(
    homeBase,
    "instances",
    "desktop",
    "data",
    "agent",
    "models",
    "node_modules",
    ...subpkgParts,
  );
  const out = [
    desktopAgentPkgDir,
    path.join(desktopAgentPkgDir, target.nodeFile),
    modelsPkgDir,
    path.join(modelsPkgDir, target.nodeFile),
  ];
  const nodeDepsRoot = path.join(homeBase, "infra", "node-deps");
  if (existsSync(nodeDepsRoot)) {
    try {
      for (const entry of readdirSync(nodeDepsRoot)) {
        const pkgDir = path.join(
          nodeDepsRoot,
          entry,
          "node_modules",
          ...subpkgParts,
        );
        out.push(pkgDir, path.join(pkgDir, target.nodeFile));
      }
    } catch {
      // Ignore unreadable infra directory.
    }
  }
  return out;
}

function resolveUserHomeDir(
  env: NodeJS.ProcessEnv | undefined,
): string | undefined {
  const envHome = env?.HOME?.trim() || env?.USERPROFILE?.trim();
  if (envHome) return envHome;
  try {
    const sysHome = os.homedir().trim();
    return sysHome || undefined;
  } catch {
    return undefined;
  }
}

function wrapLoadedBinding(loaded: unknown): NeuralVadModel | undefined {
  if (!loaded || typeof loaded !== "object") return undefined;
  const candidate = loaded as {
    createVad?: unknown;
    VAD_WINDOW_SAMPLES?: unknown;
  };
  if (
    typeof candidate.createVad !== "function" ||
    candidate.VAD_WINDOW_SAMPLES !== SILERO_VAD_WINDOW_SAMPLES
  ) {
    return undefined;
  }
  const rawVad = (candidate.createVad as () => unknown)();
  if (!rawVad || typeof rawVad !== "object") return undefined;
  const vadObj = rawVad as {
    predict?: unknown;
    reset?: unknown;
    close?: unknown;
  };
  if (
    typeof vadObj.predict !== "function" ||
    typeof vadObj.reset !== "function"
  ) {
    return undefined;
  }

  return {
    predict(window16k512: Int16Array): Promise<number> | number {
      return (
        vadObj.predict as (pcm: Int16Array) => Promise<number> | number
      ).call(rawVad, window16k512);
    },
    reset(): void {
      (vadObj.reset as () => void).call(rawVad);
    },
    close(): void {
      if (typeof vadObj.close === "function") {
        (vadObj.close as () => void).call(rawVad);
      } else {
        (vadObj.reset as () => void).call(rawVad);
      }
    },
  };
}

/**
 * Discovers and instantiates Linger's ABI-stable N-API `@livekit/local-inference`
 * Silero VAD model without ever throwing on absent or incompatible modules.
 */
export function tryLoadSileroVadBinding(
  options: TryLoadSileroVadOptions = {},
): NeuralVadModel | undefined {
  const platform = options.platform ?? process.platform;
  const arch = options.arch ?? process.arch;
  const env = options.env;
  const includeDefaultUserHomes = options.includeDefaultUserHomes ?? true;
  const target = PLATFORM_BINDING_MAP[`${platform}-${arch}`];

  const candidates: string[] = [];
  const seen = new Set<string>();
  const pushCandidate = (specifier: string | undefined): void => {
    const trimmed = specifier?.trim();
    if (!trimmed || seen.has(trimmed)) return;
    const ext = path.extname(trimmed).toLowerCase();
    if (
      ext === ".onnx" ||
      ext === ".ort" ||
      ext === ".bin" ||
      ext === ".json" ||
      ext === ".wasm" ||
      ext === ".mjs"
    ) {
      return;
    }
    seen.add(trimmed);
    candidates.push(trimmed);
  };

  // 1. Standard Node module resolution (workspace or bundled node_modules).
  if (includeDefaultUserHomes) {
    pushCandidate("@livekit/local-inference");
    if (target) {
      pushCandidate(target.subpkg);
    }
  }

  // 2. Caller-provided extraPaths (may point to `.node`, subpackage dir, or `node_modules`).
  if (options.extraPaths) {
    for (const rawExtra of options.extraPaths) {
      const extra = rawExtra?.trim();
      if (!extra) continue;
      const ext = path.extname(extra).toLowerCase();
      if (
        ext === ".onnx" ||
        ext === ".ort" ||
        ext === ".bin" ||
        ext === ".json" ||
        ext === ".wasm" ||
        ext === ".mjs"
      ) {
        continue;
      }
      pushCandidate(extra);
      if (target && ext !== ".node" && ext !== ".js" && ext !== ".cjs") {
        const subpkgParts = target.subpkg.split("/");
        pushCandidate(path.join(extra, target.nodeFile));
        pushCandidate(path.join(extra, ...subpkgParts));
        pushCandidate(path.join(extra, ...subpkgParts, target.nodeFile));
      }
    }
  }

  // 3. Linger installed model-package directories.
  if (target) {
    const explicitSimplexHome = options.simplexHome?.trim();
    if (explicitSimplexHome) {
      for (const p of expandSimplexHomeCandidates(
        explicitSimplexHome,
        target,
      )) {
        pushCandidate(p);
      }
    }

    const envSimplexHome = env?.SIMPLEXAI_HOME?.trim();
    if (envSimplexHome) {
      const subpkgParts = target.subpkg.split("/");
      const envModelsDir = path.join(
        envSimplexHome,
        "models",
        "node_modules",
        ...subpkgParts,
      );
      const envDesktopDir = path.join(
        envSimplexHome,
        "instances",
        "desktop",
        "data",
        "agent",
        "models",
        "node_modules",
        ...subpkgParts,
      );
      pushCandidate(envModelsDir);
      pushCandidate(path.join(envModelsDir, target.nodeFile));
      pushCandidate(envDesktopDir);
      pushCandidate(path.join(envDesktopDir, target.nodeFile));
    }

    if (includeDefaultUserHomes) {
      const userHome = resolveUserHomeDir(env);
      if (userHome) {
        for (const folder of [".simplexai", ".linger-canary"]) {
          const base = path.join(userHome, folder);
          for (const p of expandSimplexHomeCandidates(base, target)) {
            pushCandidate(p);
          }
        }
      }
    }
  }

  for (const specifier of candidates) {
    try {
      const loaded: unknown = requireFromHere(specifier);
      const model = wrapLoadedBinding(loaded);
      if (model) {
        return model;
      }
    } catch {
      // Ignore missing or incompatible candidate and continue probing.
    }
  }

  return undefined;
}

// ---------------------------------------------------------------------------
// Stateful anti-aliased 24 kHz -> 16 kHz 25-tap Blackman-windowed sinc FIR
// ---------------------------------------------------------------------------

const RESAMPLE_24K_TO_16K_CUTOFF = 0.29;
const RESAMPLE_24K_TO_16K_HALF_WIDTH = 12;
const RESAMPLE_24K_TO_16K_OVERLAP = RESAMPLE_24K_TO_16K_HALF_WIDTH * 2;

function buildBlackmanSincKernel(
  offset: number,
  halfWidth: number,
): Float64Array {
  const length = halfWidth * 2 + 1;
  const kernel = new Float64Array(length);
  let sum = 0;
  for (let i = 0; i < length; i += 1) {
    const t = i - halfWidth - offset;
    const sinc =
      Math.abs(t) < 1e-9
        ? 2 * RESAMPLE_24K_TO_16K_CUTOFF
        : Math.sin(2 * Math.PI * RESAMPLE_24K_TO_16K_CUTOFF * t) /
          (Math.PI * t);
    const n = i - offset;
    const clamped = Math.max(0, Math.min(length - 1, n));
    const win =
      0.42 -
      0.5 * Math.cos((2 * Math.PI * clamped) / (length - 1)) +
      0.08 * Math.cos((4 * Math.PI * clamped) / (length - 1));
    const tapVal = sinc * win;
    kernel[i] = tapVal;
    sum += tapVal;
  }
  for (let i = 0; i < length; i += 1) {
    kernel[i] = (kernel[i] ?? 0) / sum;
  }
  return kernel;
}

const SINC_24K_16K_PHASE_0 = buildBlackmanSincKernel(
  0,
  RESAMPLE_24K_TO_16K_HALF_WIDTH,
);
const SINC_24K_16K_PHASE_HALF = buildBlackmanSincKernel(
  0.5,
  RESAMPLE_24K_TO_16K_HALF_WIDTH,
);

interface Stateful16kResampler {
  pushBytes(pcmBytes: Uint8Array): Int16Array;
  reset(): void;
}

function decodePcm16WithCarry(
  bytes: Uint8Array,
  state: { carryByte: number | undefined },
): Int16Array {
  if (bytes.byteLength === 0) return new Int16Array(0);
  let view: Uint8Array;
  if (state.carryByte !== undefined) {
    view = new Uint8Array(bytes.byteLength + 1);
    view[0] = state.carryByte;
    view.set(bytes, 1);
    state.carryByte = undefined;
  } else {
    view = bytes;
  }
  const evenBytes = view.byteLength & ~1;
  if (evenBytes < view.byteLength) {
    state.carryByte = view[evenBytes];
  }
  if (evenBytes === 0) return new Int16Array(0);
  const sampleCount = evenBytes >> 1;
  const out = new Int16Array(sampleCount);
  const dv = new DataView(view.buffer, view.byteOffset, evenBytes);
  for (let i = 0; i < sampleCount; i += 1) {
    out[i] = dv.getInt16(i * 2, true);
  }
  return out;
}

function createDirect16kDecoder(): Stateful16kResampler {
  const byteState: { carryByte: number | undefined } = { carryByte: undefined };
  return {
    pushBytes(pcmBytes: Uint8Array): Int16Array {
      return decodePcm16WithCarry(pcmBytes, byteState);
    },
    reset(): void {
      byteState.carryByte = undefined;
    },
  };
}

function createSinc24kTo16kResampler(): Stateful16kResampler {
  const byteState: { carryByte: number | undefined } = { carryByte: undefined };
  const history = new Int16Array(RESAMPLE_24K_TO_16K_OVERLAP);
  let carrySamples = new Int16Array(0);

  return {
    pushBytes(pcmBytes: Uint8Array): Int16Array {
      const decoded = decodePcm16WithCarry(pcmBytes, byteState);
      if (decoded.length === 0) return new Int16Array(0);

      let combined: Int16Array;
      if (carrySamples.length > 0) {
        combined = new Int16Array(carrySamples.length + decoded.length);
        combined.set(carrySamples, 0);
        combined.set(decoded, carrySamples.length);
      } else {
        combined = decoded;
      }

      // Every 3 input samples @ 24 kHz produce 2 output samples @ 16 kHz.
      const triplets = Math.floor(combined.length / 3);
      const consumed = triplets * 3;
      carrySamples =
        consumed < combined.length
          ? combined.slice(consumed)
          : new Int16Array(0);
      if (consumed === 0) return new Int16Array(0);

      const outLen = triplets * 2;
      const out = new Int16Array(outLen);
      const buf = new Int16Array(RESAMPLE_24K_TO_16K_OVERLAP + consumed);
      buf.set(history, 0);
      buf.set(combined.subarray(0, consumed), RESAMPLE_24K_TO_16K_OVERLAP);

      for (let idx = 0; idx < outLen; idx += 1) {
        const at = RESAMPLE_24K_TO_16K_HALF_WIDTH + (idx * 3) / 2;
        const low = Math.floor(at);
        const kernel =
          at === low ? SINC_24K_16K_PHASE_0 : SINC_24K_16K_PHASE_HALF;
        let acc = 0;
        for (let tap = 0; tap < kernel.length; tap += 1) {
          acc +=
            (buf[low + tap - RESAMPLE_24K_TO_16K_HALF_WIDTH] ?? 0) *
            (kernel[tap] ?? 0);
        }
        out[idx] = Math.max(-32_768, Math.min(32_767, Math.round(acc)));
      }

      history.set(buf.subarray(buf.length - RESAMPLE_24K_TO_16K_OVERLAP));
      return out;
    },
    reset(): void {
      byteState.carryByte = undefined;
      history.fill(0);
      carrySamples = new Int16Array(0);
    },
  };
}

function createDetector16kResampler(sampleRate: number): Stateful16kResampler {
  const rounded = Math.round(sampleRate);
  if (rounded === SILERO_VAD_SAMPLE_RATE) {
    return createDirect16kDecoder();
  }
  if (rounded === 24_000) {
    return createSinc24kTo16kResampler();
  }
  const generic = new StreamingPcm16Resampler(rounded, SILERO_VAD_SAMPLE_RATE);
  return {
    pushBytes(pcmBytes: Uint8Array): Int16Array {
      return generic.pushBytes(pcmBytes);
    },
    reset(): void {
      generic.reset();
    },
  };
}

function concatChunks(chunks: readonly Uint8Array[]): Uint8Array {
  let total = 0;
  for (const c of chunks) total += c.byteLength;
  if (total === 0) return new Uint8Array(0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.byteLength;
  }
  return out;
}

function computeWindowRmsDbfs(samples: Int16Array): number {
  if (samples.length <= 0) return -120;
  let sumSq = 0;
  for (let i = 0; i < samples.length; i += 1) {
    const s = samples[i] ?? 0;
    sumSq += s * s;
  }
  const rms = Math.sqrt(sumSq / samples.length) / 32768.0;
  if (rms <= 1e-6) return -120;
  return Math.max(-120, 20 * Math.log10(rms));
}

export class SileroVadInferenceError extends Error {
  constructor(message: string, options?: { readonly cause?: unknown }) {
    super(message, options);
    this.name = "SileroVadInferenceError";
  }
}

export interface SileroVadOptions extends EnergyVadOptions {
  readonly onsetProbability?: number;
  readonly offsetProbability?: number;
  /**
   * Near-field RMS energy floor in dBFS required to gate speech onset
   * (defaults to `-50.0` dBFS; pass `false` or `-Infinity` to disable).
   */
  readonly speechDbfs?: number | false;
  /** Set `true` when the caller already warm-checked this `NeuralVadModel` instance. */
  readonly prewarmed?: boolean;
}

export interface SileroVadPushResult {
  readonly events: VadEvent[];
  readonly voicedWindows: number;
  readonly totalWindows: number;
  readonly voicedInputSamples: number;
  readonly maxProbability: number;
}

export class SileroVAD {
  readonly #model: NeuralVadModel;
  readonly #sampleRate: number;
  readonly #startMs: number;
  readonly #speculativePauseMs: number;
  readonly #hangoverMs: number;
  readonly #maxUtteranceMs: number;
  readonly #preRollLimit: number;
  readonly #onsetProb: number;
  readonly #offsetProb: number;
  readonly #speechDbfs: number | undefined;
  readonly #resampler: Stateful16kResampler;

  #warmed = false;
  #healthy = true;
  #closed = false;
  #resetEpoch = 0;
  #queue: Promise<void> = Promise.resolve();

  #inSpeech = false;
  #active = false;
  #speculativeEmitted = false;
  #voicedMs = 0;
  #silenceMs = 0;
  #utteranceMs = 0;
  #lastProbability = 0;

  #pending16k = new Int16Array(SILERO_VAD_WINDOW_SAMPLES);
  #pending16kCount = 0;
  #origBytesPending: Uint8Array<ArrayBufferLike> = new Uint8Array(0);
  #origSamplesFracCarry = 0;

  #preRoll: Uint8Array[] = [];
  #utteranceChunks: Uint8Array[] = [];

  constructor(model: NeuralVadModel, options: SileroVadOptions = {}) {
    this.#model = model;
    this.#sampleRate = options.sampleRate ?? 24_000;
    this.#startMs = options.startMs ?? 90;
    this.#hangoverMs = options.hangoverMs ?? 500;
    const rawSpec = options.speculativePauseMs ?? 380;
    this.#speculativePauseMs =
      rawSpec > 0 && rawSpec < this.#hangoverMs ? rawSpec : 0;
    this.#maxUtteranceMs = (options.maxUtteranceS ?? 20.0) * 1000;
    this.#preRollLimit = Math.max(1, options.preRollChunks ?? 10);
    this.#onsetProb = options.onsetProbability ?? SILERO_VAD_ONSET_PROBABILITY;
    this.#offsetProb =
      options.offsetProbability ?? SILERO_VAD_OFFSET_PROBABILITY;
    const rawSpeechDbfs =
      options.speechDbfs === undefined
        ? SILERO_VAD_DEFAULT_SPEECH_DBFS
        : options.speechDbfs;
    this.#speechDbfs =
      rawSpeechDbfs !== false && Number.isFinite(rawSpeechDbfs)
        ? rawSpeechDbfs
        : undefined;
    this.#warmed = options.prewarmed === true;
    this.#resampler = createDetector16kResampler(this.#sampleRate);
  }

  get isActive(): boolean {
    return this.#active;
  }

  get isHealthy(): boolean {
    return this.#healthy && !this.#closed;
  }

  get lastProbability(): number {
    return this.#lastProbability;
  }

  currentUtterancePcm(): Uint8Array {
    if (!this.#active || this.#utteranceChunks.length === 0) {
      return new Uint8Array(0);
    }
    return concatChunks(this.#utteranceChunks);
  }

  currentVoicedMs(): number {
    return this.#active ? this.#voicedMs : 0;
  }

  currentUtteranceMs(): number {
    return this.#active ? this.#utteranceMs : 0;
  }

  currentSilenceMs(): number {
    return this.#active ? this.#silenceMs : 0;
  }

  waitIdle(): Promise<void> {
    return this.#queue;
  }

  /**
   * Runs a one-shot silent 512-sample warm-check on the underlying neural VAD
   * binding (`predict(new Int16Array(512))` + `reset()`). Marks unhealthy and
   * returns `false` (never throws) when prediction fails or returns out-of-range.
   */
  async warmCheck(): Promise<boolean> {
    if (this.#closed || !this.#healthy) return false;
    if (this.#warmed) return true;
    const run = async (): Promise<boolean> => {
      if (this.#closed || !this.#healthy) return false;
      if (this.#warmed) return true;
      try {
        await this.#ensureWarmedInternal();
        return true;
      } catch {
        return false;
      }
    };
    const p = this.#queue.then(run, run);
    this.#queue = p.then(
      () => undefined,
      () => undefined,
    );
    return p;
  }

  /**
   * Drains any buffered pre-roll, active utterance, and pending window bytes at
   * the session's original `#sampleRate` so `VoiceSessionController` can replay
   * them seamlessly into `EnergyVAD` if `predict()` fails mid-utterance.
   */
  drainBufferedPcm(): Uint8Array[] {
    const out: Uint8Array[] = [];
    for (const c of this.#preRoll) {
      if (c.byteLength >= 2) out.push(c);
    }
    for (const c of this.#utteranceChunks) {
      if (c.byteLength >= 2) out.push(c);
    }
    const evenPending = this.#origBytesPending.byteLength & ~1;
    if (evenPending >= 2) {
      const tail = new Uint8Array(evenPending);
      tail.set(this.#origBytesPending.subarray(0, evenPending));
      out.push(tail);
    }
    this.#clearBuffersOnly();
    return out;
  }

  reset(): void {
    this.#resetEpoch += 1;
    this.#clearBuffersOnly();
    try {
      this.#model.reset();
    } catch {
      this.#healthy = false;
    }
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#resetEpoch += 1;
    this.#clearBuffersOnly();
    try {
      if (this.#model.close) {
        this.#model.close();
      } else {
        this.#model.reset();
      }
    } catch {
      // Ignore close errors during teardown.
    }
  }

  async pushAsync(pcmBytes: Uint8Array): Promise<VadEvent[]> {
    const detailed = await this.pushAsyncDetailed(pcmBytes);
    return detailed.events;
  }

  pushAsyncDetailed(pcmBytes: Uint8Array): Promise<SileroVadPushResult> {
    if (this.#closed || pcmBytes.byteLength < 2) {
      return Promise.resolve({
        events: [],
        voicedWindows: 0,
        totalWindows: 0,
        voicedInputSamples: 0,
        maxProbability: 0,
      });
    }
    if (!this.#healthy) {
      return Promise.reject(
        new SileroVadInferenceError("Silero VAD is marked unhealthy"),
      );
    }

    const copy = new Uint8Array(pcmBytes.byteLength);
    copy.set(pcmBytes);
    const epoch = this.#resetEpoch;

    const run = async (): Promise<SileroVadPushResult> => {
      if (this.#closed || epoch !== this.#resetEpoch) {
        return {
          events: [],
          voicedWindows: 0,
          totalWindows: 0,
          voicedInputSamples: 0,
          maxProbability: 0,
        };
      }
      if (!this.#healthy) {
        throw new SileroVadInferenceError("Silero VAD is marked unhealthy");
      }
      return this.#processChunkInternal(copy, epoch);
    };

    const resultPromise = this.#queue.then(run, run);
    this.#queue = resultPromise.then(
      () => undefined,
      () => undefined,
    );
    return resultPromise;
  }

  flush(): VadEvent | undefined {
    const evenTail = this.#origBytesPending.byteLength & ~1;
    if (!this.#active && this.#utteranceChunks.length === 0) {
      this.#clearBuffersOnly();
      return undefined;
    }
    if (evenTail >= 2) {
      const tail = new Uint8Array(evenTail);
      tail.set(this.#origBytesPending.subarray(0, evenTail));
      this.#utteranceChunks.push(tail);
    }
    this.#origBytesPending = new Uint8Array(0);
    return this.#finish("flush");
  }

  async #ensureWarmedInternal(): Promise<void> {
    if (this.#warmed) return;
    try {
      const silentWindow = new Int16Array(SILERO_VAD_WINDOW_SAMPLES);
      const prob = await this.#model.predict(silentWindow);
      if (
        typeof prob !== "number" ||
        !Number.isFinite(prob) ||
        prob < 0 ||
        prob > 1
      ) {
        throw new SileroVadInferenceError(
          `Invalid Silero warm-check probability: ${String(prob)}`,
        );
      }
      this.#model.reset();
      this.#warmed = true;
    } catch (err) {
      this.#healthy = false;
      if (err instanceof SileroVadInferenceError) throw err;
      throw new SileroVadInferenceError("Silero warm-check failed", {
        cause: err,
      });
    }
  }

  async #processChunkInternal(
    pcmBytes: Uint8Array,
    epoch: number,
  ): Promise<SileroVadPushResult> {
    await this.#ensureWarmedInternal();
    if (this.#closed || epoch !== this.#resetEpoch) {
      return {
        events: [],
        voicedWindows: 0,
        totalWindows: 0,
        voicedInputSamples: 0,
        maxProbability: 0,
      };
    }

    // Append raw original-rate bytes before resampling so we can slice out
    // matching 32 ms chunks at `#sampleRate` for every 512-sample 16 kHz window.
    this.#appendOrigBytes(pcmBytes);
    const samples16k = this.#resampler.pushBytes(pcmBytes);

    const events: VadEvent[] = [];
    let voicedWindows = 0;
    let totalWindows = 0;
    let voicedInputSamples = 0;
    let maxProbability = 0;
    let offset = 0;

    while (offset < samples16k.length) {
      if (this.#closed || epoch !== this.#resetEpoch) {
        return {
          events: [],
          voicedWindows: 0,
          totalWindows: 0,
          voicedInputSamples: 0,
          maxProbability: 0,
        };
      }

      const take = Math.min(
        samples16k.length - offset,
        SILERO_VAD_WINDOW_SAMPLES - this.#pending16kCount,
      );
      this.#pending16k.set(
        samples16k.subarray(offset, offset + take),
        this.#pending16kCount,
      );
      this.#pending16kCount += take;
      offset += take;

      if (this.#pending16kCount < SILERO_VAD_WINDOW_SAMPLES) {
        continue;
      }

      // Copy the 512-sample window before async N-API prediction so concurrent
      // reset/close can never race with worker-thread memory reads.
      const windowCopy = new Int16Array(SILERO_VAD_WINDOW_SAMPLES);
      windowCopy.set(this.#pending16k);
      this.#pending16kCount = 0;

      const origChunk = this.#consumeOrigWindowBytes();

      let prob: number;
      try {
        prob = await this.#model.predict(windowCopy);
      } catch (err) {
        // Put `origChunk` back at the front so `drainBufferedPcm()` preserves it.
        this.#prependOrigBytes(origChunk);
        this.#healthy = false;
        throw new SileroVadInferenceError("Silero predict() rejected", {
          cause: err,
        });
      }

      if (this.#closed || epoch !== this.#resetEpoch) {
        return {
          events: [],
          voicedWindows: 0,
          totalWindows: 0,
          voicedInputSamples: 0,
          maxProbability: 0,
        };
      }

      if (
        typeof prob !== "number" ||
        !Number.isFinite(prob) ||
        prob < 0 ||
        prob > 1
      ) {
        this.#prependOrigBytes(origChunk);
        this.#healthy = false;
        throw new SileroVadInferenceError(
          `Invalid Silero speech probability: ${String(prob)}`,
        );
      }

      this.#lastProbability = prob;
      if (prob > maxProbability) maxProbability = prob;
      totalWindows += 1;

      const windowDbfs =
        this.#speechDbfs !== undefined
          ? computeWindowRmsDbfs(windowCopy)
          : 0;
      const passesEnergyFloor =
        this.#speechDbfs === undefined ||
        windowDbfs >=
          (this.#inSpeech ? this.#speechDbfs - 6.0 : this.#speechDbfs);
      const voiced =
        passesEnergyFloor &&
        prob >= (this.#inSpeech ? this.#offsetProb : this.#onsetProb);
      this.#inSpeech = voiced;
      if (voiced) {
        voicedWindows += 1;
        voicedInputSamples += origChunk.byteLength >> 1;
      }

      this.#advanceStateMachine(origChunk, voiced, events);
    }

    return {
      events,
      voicedWindows,
      totalWindows,
      voicedInputSamples,
      maxProbability,
    };
  }

  #advanceStateMachine(
    origChunk: Uint8Array,
    voiced: boolean,
    events: VadEvent[],
  ): void {
    const chunkMs = SILERO_VAD_WINDOW_MS;

    if (!this.#active) {
      if (!voiced) {
        this.#voicedMs = 0;
        this.#pushPreRoll(origChunk);
        return;
      }

      this.#pushPreRoll(origChunk);
      this.#voicedMs += chunkMs;
      if (this.#voicedMs >= this.#startMs) {
        this.#active = true;
        this.#speculativeEmitted = false;
        this.#silenceMs = 0;
        this.#utteranceMs = this.#voicedMs;
        this.#utteranceChunks = [...this.#preRoll];
        this.#preRoll = [];
        events.push({ kind: "start" });
        events.push({
          kind: "speech",
          pcm: concatChunks(this.#utteranceChunks),
        });
      }
      return;
    }

    this.#utteranceChunks.push(origChunk);
    this.#utteranceMs += chunkMs;
    events.push({ kind: "speech", pcm: origChunk });

    if (voiced) {
      this.#voicedMs += chunkMs;
      if (this.#speculativeEmitted) {
        this.#speculativeEmitted = false;
        events.push({ kind: "speech_resumed" });
      }
      this.#silenceMs = 0;
    } else {
      this.#silenceMs += chunkMs;
      if (
        this.#speculativePauseMs > 0 &&
        !this.#speculativeEmitted &&
        this.#silenceMs >= this.#speculativePauseMs &&
        this.#silenceMs < this.#hangoverMs
      ) {
        this.#speculativeEmitted = true;
        events.push({
          kind: "speculative_pause",
          pcm: concatChunks(this.#utteranceChunks),
          pauseMs: Math.round(this.#silenceMs),
          voicedMs: this.#voicedMs,
        });
      }
    }

    if (
      this.#silenceMs >= this.#hangoverMs ||
      this.#utteranceMs >= this.#maxUtteranceMs
    ) {
      events.push(
        this.#finish(this.#silenceMs >= this.#hangoverMs ? "silence" : "limit"),
      );
    }
  }

  #finish(reason: "silence" | "limit" | "flush"): VadEvent {
    const pcm = concatChunks(this.#utteranceChunks);
    const voicedMs = this.#voicedMs;
    this.#active = false;
    this.#inSpeech = false;
    this.#speculativeEmitted = false;
    this.#voicedMs = 0;
    this.#silenceMs = 0;
    this.#utteranceMs = 0;
    this.#utteranceChunks = [];
    this.#preRoll = [];
    return { kind: "end", pcm, reason, voicedMs };
  }

  #pushPreRoll(chunk: Uint8Array): void {
    this.#preRoll.push(chunk);
    if (this.#preRoll.length > this.#preRollLimit) {
      this.#preRoll.shift();
    }
  }

  #appendOrigBytes(bytes: Uint8Array): void {
    if (bytes.byteLength === 0) return;
    if (this.#origBytesPending.byteLength === 0) {
      const copy = new Uint8Array(bytes.byteLength);
      copy.set(bytes);
      this.#origBytesPending = copy;
      return;
    }
    const merged = new Uint8Array(
      this.#origBytesPending.byteLength + bytes.byteLength,
    );
    merged.set(this.#origBytesPending, 0);
    merged.set(bytes, this.#origBytesPending.byteLength);
    this.#origBytesPending = merged;
  }

  #prependOrigBytes(bytes: Uint8Array): void {
    if (bytes.byteLength === 0) return;
    if (this.#origBytesPending.byteLength === 0) {
      const copy = new Uint8Array(bytes.byteLength);
      copy.set(bytes);
      this.#origBytesPending = copy;
      return;
    }
    const merged = new Uint8Array(
      bytes.byteLength + this.#origBytesPending.byteLength,
    );
    merged.set(bytes, 0);
    merged.set(this.#origBytesPending, bytes.byteLength);
    this.#origBytesPending = merged;
  }

  #consumeOrigWindowBytes(): Uint8Array {
    const exactSamples =
      (SILERO_VAD_WINDOW_SAMPLES * this.#sampleRate) / SILERO_VAD_SAMPLE_RATE +
      this.#origSamplesFracCarry;
    const wholeSamples = Math.max(1, Math.round(exactSamples));
    this.#origSamplesFracCarry = exactSamples - wholeSamples;

    const availableEven = this.#origBytesPending.byteLength & ~1;
    const takeBytes = Math.min(availableEven, wholeSamples * 2);
    if (takeBytes <= 0) {
      return new Uint8Array(0);
    }
    const slice = new Uint8Array(takeBytes);
    slice.set(this.#origBytesPending.subarray(0, takeBytes));
    this.#origBytesPending = this.#origBytesPending.subarray(takeBytes);
    return slice;
  }

  #clearBuffersOnly(): void {
    this.#active = false;
    this.#inSpeech = false;
    this.#speculativeEmitted = false;
    this.#voicedMs = 0;
    this.#silenceMs = 0;
    this.#utteranceMs = 0;
    this.#pending16k.fill(0);
    this.#pending16kCount = 0;
    this.#origBytesPending = new Uint8Array(0);
    this.#origSamplesFracCarry = 0;
    this.#preRoll = [];
    this.#utteranceChunks = [];
    this.#resampler.reset();
  }
}
