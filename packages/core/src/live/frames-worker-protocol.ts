export interface DownscaleWorkerItem {
  readonly jpeg: Uint8Array;
  readonly maxEdge: number;
  readonly quality: number;
  readonly width: number;
  readonly height: number;
}

export interface DownscaleWorkerResult {
  readonly jpeg: Uint8Array;
  readonly width: number;
  readonly height: number;
}

export type FramesWorkerRequest =
  | {
      readonly id: number;
      readonly op: "downscaleBatch";
      readonly items: readonly DownscaleWorkerItem[];
    }
  | {
      readonly id: number;
      readonly op: "lumaGridBatch";
      readonly items: readonly Uint8Array[];
    };

export type FramesWorkerResponse =
  | {
      readonly id: number;
      readonly op: "downscaleBatch";
      readonly results: readonly DownscaleWorkerResult[];
    }
  | {
      readonly id: number;
      readonly op: "lumaGridBatch";
      readonly results: readonly (Float32Array | undefined)[];
    }
  | {
      readonly id: number;
      readonly error: string;
    };
