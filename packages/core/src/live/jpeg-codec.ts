import turbo from "@julusian/jpeg-turbo";

// libjpeg-turbo limits each axis independently of the total pixel count.
const maxDimension = 65_500;
const maxPixels = 64_000_000;

interface Rgba {
  readonly width: number;
  readonly height: number;
  readonly data: Uint8Array;
}

// Respect pooled Buffers and views into a larger transport packet.
function bytes(view: Uint8Array): Buffer {
  return Buffer.from(view.buffer, view.byteOffset, view.byteLength);
}

export function decode(jpeg: Uint8Array): Rgba {
  const { data, width, height } = turbo.decompressSync(bytes(jpeg), {
    format: turbo.FORMAT_RGBA,
    maxPixels,
  });
  // Buffer.slice() aliases the original bytes. The frame cache relies on
  // Uint8Array.slice() making an independent copy for pointer overlays.
  return {
    width,
    height,
    data: new Uint8Array(data.buffer, data.byteOffset, data.byteLength),
  };
}

export function encode({ width, height, data }: Rgba, quality = 50) {
  if (
    !Number.isSafeInteger(width) ||
    !Number.isSafeInteger(height) ||
    width <= 0 ||
    height <= 0 ||
    width > maxDimension ||
    height > maxDimension ||
    width * height > maxPixels ||
    data.byteLength !== width * height * 4 ||
    !Number.isFinite(quality)
  ) {
    throw new RangeError(
      "Invalid RGBA dimensions, byte length or JPEG quality",
    );
  }
  const encoded = turbo.compressSync(bytes(data), {
    width,
    height,
    format: turbo.FORMAT_RGBA,
    // Preserve colored text and thin UI edges at the original chroma resolution.
    subsampling: turbo.SAMP_444,
    quality: Math.max(1, Math.min(100, Math.round(quality))),
  });
  // The native encoder reserves worst-case space (about 6 bytes per pixel).
  // Keep only the payload in frame history and worker transfer lists.
  const payload = Buffer.allocUnsafeSlow(encoded.length);
  encoded.copy(payload);
  return { width, height, data: payload };
}
