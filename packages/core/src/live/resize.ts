import { FastResizeFilter, ResizeFit, Transformer } from "@napi-rs/image";

interface Rgba {
  readonly width: number;
  readonly height: number;
  readonly data: Uint8Array;
}

/** Opaque JPEG pixels only. Callers have already rounded both target axes. */
export function resizeRgbaLanczos3(
  src: Rgba,
  width: number,
  height: number,
): Rgba {
  if (
    ![src.width, src.height, width, height].every(
      (n) => Number.isSafeInteger(n) && n > 0,
    ) ||
    src.width * src.height > 64_000_000 ||
    src.data.byteLength !== src.width * src.height * 4 ||
    width > src.width ||
    height > src.height
  ) {
    throw new RangeError("Invalid RGBA downscale dimensions");
  }
  if (width === src.width && height === src.height) return src;
  // Synchronous consumption keeps the backing buffer alive for the native call.
  // Fill avoids a second aspect-ratio rounding or an implicit centre crop.
  const data = Transformer.fromRgbaPixels(src.data, src.width, src.height)
    .fastResize({
      width,
      height,
      fit: ResizeFit.Fill,
      filter: FastResizeFilter.Lanczos3,
    })
    .rawPixelsSync();
  if (data.byteLength !== width * height * 4)
    throw new Error("Unexpected native resize output");
  return {
    width,
    height,
    data: new Uint8Array(data.buffer, data.byteOffset, data.byteLength),
  };
}
