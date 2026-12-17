/**
 * Stateful streaming PCM16 little-endian resampler, RIFF/WAVE decoder, and
 * 40 ms frame chunker. Preserves odd trailing bytes and fractional sample
 * phase across chunk boundaries so odd-byte streaming splits produce identical
 * samples to whole-buffer conversion.
 */

function clampInt16(value: number): number {
  if (value >= 32767) return 32767;
  if (value <= -32768) return -32768;
  return Math.round(value);
}

export function int16ToBytesLE(samples: Int16Array): Uint8Array {
  if (samples.length === 0) return new Uint8Array(0);
  const out = new Uint8Array(samples.length * 2);
  const view = new DataView(out.buffer);
  for (let i = 0; i < samples.length; i += 1) {
    view.setInt16(i * 2, samples[i] ?? 0, true);
  }
  return out;
}

function gcd(a: number, b: number): number {
  let x = Math.abs(Math.trunc(a));
  let y = Math.abs(Math.trunc(b));
  while (y !== 0) {
    const t = x % y;
    x = y;
    y = t;
  }
  return x || 1;
}

export class StreamingPcm16Resampler {
  readonly #fromRate: number;
  readonly #toRate: number;
  readonly #stepNum: number;
  readonly #stepDen: number;
  #carryByte: number | undefined;
  #prevSample: number | undefined;
  #phaseNum = 0;

  constructor(fromRate: number, toRate: number) {
    if (
      !Number.isFinite(fromRate) ||
      !Number.isFinite(toRate) ||
      fromRate <= 0 ||
      toRate <= 0
    ) {
      throw new RangeError(
        `Invalid sample rate conversion: ${fromRate} -> ${toRate}`,
      );
    }
    this.#fromRate = Math.round(fromRate);
    this.#toRate = Math.round(toRate);
    const divisor = gcd(this.#fromRate, this.#toRate);
    this.#stepNum = this.#fromRate / divisor;
    this.#stepDen = this.#toRate / divisor;
  }

  get fromRate(): number {
    return this.#fromRate;
  }

  get toRate(): number {
    return this.#toRate;
  }

  pushBytes(bytes: Uint8Array): Int16Array {
    if (bytes.byteLength === 0) return new Int16Array(0);
    let view: Uint8Array;
    if (this.#carryByte !== undefined) {
      view = new Uint8Array(bytes.byteLength + 1);
      view[0] = this.#carryByte;
      view.set(bytes, 1);
      this.#carryByte = undefined;
    } else {
      view = bytes;
    }
    const evenBytes = view.byteLength & ~1;
    if (evenBytes < view.byteLength) {
      this.#carryByte = view[evenBytes];
    }
    if (evenBytes === 0) return new Int16Array(0);

    const sampleCount = evenBytes >> 1;
    const samples = new Int16Array(sampleCount);
    const dv = new DataView(view.buffer, view.byteOffset, evenBytes);
    for (let i = 0; i < sampleCount; i += 1) {
      samples[i] = dv.getInt16(i * 2, true);
    }
    return this.pushSamples(samples);
  }

  pushSamples(samples: Int16Array): Int16Array {
    if (samples.length === 0) return new Int16Array(0);
    if (this.#stepNum === this.#stepDen) {
      const copy = new Int16Array(samples.length);
      copy.set(samples);
      return copy;
    }

    const stepNum = this.#stepNum;
    const stepDen = this.#stepDen;
    const out: number[] = [];

    for (;;) {
      if (this.#phaseNum < 0) {
        const rem = this.#phaseNum + stepDen;
        const s0 = this.#prevSample ?? samples[0] ?? 0;
        const s1 = samples[0] ?? s0;
        out.push(clampInt16(s0 + ((s1 - s0) * rem) / stepDen));
        this.#phaseNum += stepNum;
        continue;
      }
      const base = Math.floor(this.#phaseNum / stepDen);
      const rem = this.#phaseNum - base * stepDen;
      if (rem === 0) {
        if (base >= samples.length) break;
        out.push(samples[base] ?? 0);
        this.#phaseNum += stepNum;
      } else {
        if (base + 1 >= samples.length) break;
        const s0 = samples[base] ?? 0;
        const s1 = samples[base + 1] ?? s0;
        out.push(clampInt16(s0 + ((s1 - s0) * rem) / stepDen));
        this.#phaseNum += stepNum;
      }
    }

    this.#prevSample = samples[samples.length - 1] ?? this.#prevSample;
    this.#phaseNum -= samples.length * stepDen;
    return Int16Array.from(out);
  }

  flush(): Int16Array {
    this.#carryByte = undefined;
    if (
      this.#stepNum !== this.#stepDen &&
      this.#prevSample !== undefined &&
      this.#phaseNum < 0 &&
      this.#phaseNum * 2 >= -this.#stepDen
    ) {
      const last = this.#prevSample;
      this.reset();
      return new Int16Array([last]);
    }
    this.reset();
    return new Int16Array(0);
  }

  reset(): void {
    this.#carryByte = undefined;
    this.#prevSample = undefined;
    this.#phaseNum = 0;
  }
}

export function resamplePcm16Bytes(
  pcm16LE: Uint8Array,
  fromRate: number,
  toRate: number,
): Uint8Array {
  if (fromRate === toRate) {
    const evenLen = pcm16LE.byteLength & ~1;
    const copy = new Uint8Array(evenLen);
    copy.set(pcm16LE.subarray(0, evenLen));
    return copy;
  }
  const resampler = new StreamingPcm16Resampler(fromRate, toRate);
  const body = resampler.pushBytes(pcm16LE);
  const tail = resampler.flush();
  if (tail.length === 0) {
    return int16ToBytesLE(body);
  }
  const merged = new Int16Array(body.length + tail.length);
  merged.set(body, 0);
  merged.set(tail, body.length);
  return int16ToBytesLE(merged);
}

/**
 * Slices a stream of PCM16LE bytes into fixed `frameBytes` chunks (default
 * `1,920` bytes = `40 ms` at `24 kHz`), flushing any non-empty even-byte tail
 * on `flush()`.
 */
export class Pcm16FrameChunker {
  readonly #frameBytes: number;
  #buffer = Buffer.alloc(0);

  constructor(frameBytes = 1920) {
    this.#frameBytes = Math.max(2, frameBytes & ~1);
  }

  push(bytes: Uint8Array): Uint8Array[] {
    if (bytes.byteLength === 0) return [];
    const incoming = Buffer.from(
      bytes.buffer,
      bytes.byteOffset,
      bytes.byteLength,
    );
    this.#buffer =
      this.#buffer.byteLength === 0
        ? Buffer.from(incoming)
        : Buffer.concat([this.#buffer, incoming]);

    const frames: Uint8Array[] = [];
    while (this.#buffer.byteLength >= this.#frameBytes) {
      const slice = new Uint8Array(this.#frameBytes);
      slice.set(this.#buffer.subarray(0, this.#frameBytes));
      frames.push(slice);
      this.#buffer = this.#buffer.subarray(this.#frameBytes);
    }
    return frames;
  }

  flush(): Uint8Array | undefined {
    const evenBytes = this.#buffer.byteLength & ~1;
    this.#buffer = this.#buffer.subarray(0, evenBytes);
    if (evenBytes === 0) {
      this.#buffer = Buffer.alloc(0);
      return undefined;
    }
    const out = new Uint8Array(evenBytes);
    out.set(this.#buffer);
    this.#buffer = Buffer.alloc(0);
    return out;
  }

  reset(): void {
    this.#buffer = Buffer.alloc(0);
  }
}

/**
 * Incremental RIFF/WAVE stream decoder that handles headers split across
 * arbitrary chunk boundaries, extra RIFF chunks (`JUNK`, `LIST`, etc.),
 * 16-bit signed PCM (`format=1`) and 32-bit IEEE Float (`format=3`), and
 * multi-channel downmix to mono `Int16Array`.
 */
export class StreamingWavPcmDecoder {
  #headerBuf = Buffer.alloc(0);
  #dataCarry = Buffer.alloc(0);
  #parsedHeader = false;
  #audioFormat = 0;
  #numChannels = 0;
  #sampleRate = 0;
  #bitsPerSample = 0;
  #remainingDataBytes = Number.POSITIVE_INFINITY;

  get sampleRate(): number {
    return this.#sampleRate;
  }

  get isHeaderParsed(): boolean {
    return this.#parsedHeader;
  }

  push(chunk: Uint8Array): Int16Array {
    if (chunk.byteLength === 0) return new Int16Array(0);
    const incoming = Buffer.from(
      chunk.buffer,
      chunk.byteOffset,
      chunk.byteLength,
    );

    if (!this.#parsedHeader) {
      this.#headerBuf =
        this.#headerBuf.byteLength === 0
          ? Buffer.from(incoming)
          : Buffer.concat([this.#headerBuf, incoming]);
      if (!this.#tryParseHeader()) {
        if (this.#headerBuf.byteLength > 256 * 1024) {
          throw new Error("WAV header exceeds maximum 256 KiB bound");
        }
        return new Int16Array(0);
      }
      const initialBody = this.#headerBuf;
      this.#headerBuf = Buffer.alloc(0);
      return this.#decodeBody(initialBody);
    }

    return this.#decodeBody(incoming);
  }

  reset(): void {
    this.#headerBuf = Buffer.alloc(0);
    this.#dataCarry = Buffer.alloc(0);
    this.#parsedHeader = false;
    this.#audioFormat = 0;
    this.#numChannels = 0;
    this.#sampleRate = 0;
    this.#bitsPerSample = 0;
    this.#remainingDataBytes = Number.POSITIVE_INFINITY;
  }

  #tryParseHeader(): boolean {
    const buf = this.#headerBuf;
    if (buf.byteLength < 12) return false;
    if (
      buf.toString("ascii", 0, 4) !== "RIFF" ||
      buf.toString("ascii", 8, 12) !== "WAVE"
    ) {
      throw new Error("Invalid RIFF/WAVE header");
    }

    let offset = 12;
    let foundFmt = false;
    while (offset + 8 <= buf.byteLength) {
      const chunkId = buf.toString("ascii", offset, offset + 4);
      const chunkSize = buf.readUInt32LE(offset + 4);
      const bodyStart = offset + 8;

      if (chunkId === "data") {
        if (!foundFmt) {
          throw new Error("WAV data chunk encountered before fmt chunk");
        }
        this.#parsedHeader = true;
        // Streaming WAV generators often set data size to 0xffffffff or 0
        this.#remainingDataBytes =
          chunkSize === 0 || chunkSize === 0xffffffff
            ? Number.POSITIVE_INFINITY
            : chunkSize;
        this.#headerBuf = buf.subarray(bodyStart);
        return true;
      }

      const paddedEnd = bodyStart + chunkSize + (chunkSize & 1);
      if (paddedEnd > buf.byteLength) {
        return false; // Wait for full subchunk
      }

      if (chunkId === "fmt ") {
        if (chunkSize < 16) {
          throw new Error("WAV fmt chunk too short");
        }
        this.#audioFormat = buf.readUInt16LE(bodyStart);
        this.#numChannels = buf.readUInt16LE(bodyStart + 2);
        this.#sampleRate = buf.readUInt32LE(bodyStart + 4);
        this.#bitsPerSample = buf.readUInt16LE(bodyStart + 14);
        if (
          this.#numChannels < 1 ||
          this.#numChannels > 8 ||
          this.#sampleRate < 8000 ||
          this.#sampleRate > 192000 ||
          !(
            (this.#audioFormat === 1 && this.#bitsPerSample === 16) ||
            (this.#audioFormat === 3 && this.#bitsPerSample === 32)
          )
        ) {
          throw new Error("Unsupported WAV audio format");
        }
        foundFmt = true;
      }

      offset = paddedEnd;
    }

    return false;
  }

  #decodeBody(chunk: Buffer): Int16Array {
    if (this.#remainingDataBytes <= 0 || chunk.byteLength === 0) {
      return new Int16Array(0);
    }
    const usable =
      Number.isFinite(this.#remainingDataBytes) &&
      chunk.byteLength > this.#remainingDataBytes
        ? chunk.subarray(0, this.#remainingDataBytes)
        : chunk;
    if (Number.isFinite(this.#remainingDataBytes)) {
      this.#remainingDataBytes -= usable.byteLength;
    }

    const combined =
      this.#dataCarry.byteLength === 0
        ? usable
        : Buffer.concat([this.#dataCarry, usable]);

    const bytesPerSample = this.#bitsPerSample >> 3;
    const frameBytes = bytesPerSample * this.#numChannels;
    const frameCount = Math.floor(combined.byteLength / frameBytes);
    const consumedBytes = frameCount * frameBytes;
    this.#dataCarry = Buffer.from(combined.subarray(consumedBytes));

    if (frameCount === 0) return new Int16Array(0);
    const mono = new Int16Array(frameCount);
    const dv = new DataView(
      combined.buffer,
      combined.byteOffset,
      consumedBytes,
    );

    for (let f = 0; f < frameCount; f += 1) {
      let sum = 0;
      const base = f * frameBytes;
      for (let ch = 0; ch < this.#numChannels; ch += 1) {
        const off = base + ch * bytesPerSample;
        if (this.#audioFormat === 1) {
          sum += dv.getInt16(off, true);
        } else {
          const flt = dv.getFloat32(off, true);
          sum += Number.isFinite(flt) ? flt * 32768 : 0;
        }
      }
      mono[f] = clampInt16(sum / this.#numChannels);
    }
    return mono;
  }
}
