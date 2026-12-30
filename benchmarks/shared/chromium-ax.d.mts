import type {
  AxElementsData,
  ComputerCommandItem,
  ComputerInspectRequestData,
  FullDuplexRuntimeSnapshot,
  MediaFrameMetaData,
} from "../../packages/core/dist/index.js";

export function parseAx(input: string): "on" | "off";
export function axPolicy(
  mode: "on" | "off",
  os: string,
  params: { macosAxOnDemand: boolean; fastAxHints: boolean | "auto" },
): string;
export function webCapabilities(
  defaults: readonly string[],
  ax?: ChromiumAx,
): string[];
export class AxSetupError extends Error {}
export class ChromiumAx {
  static connect(page: unknown): Promise<ChromiumAx>;
  private constructor();
  readonly pid: number;
  frame(meta: MediaFrameMetaData): Promise<AxElementsData | undefined>;
  request(
    request: ComputerInspectRequestData,
  ): Promise<AxElementsData | undefined>;
  negotiate(
    data: { readonly negotiated_capabilities?: readonly string[] },
    mode: string,
  ): void;
  checkDelivery(policy: string, mode: string): void;
  verify(
    item: ComputerCommandItem,
  ): Promise<NonNullable<ComputerCommandItem["target"]>>;
  report(snapshot?: FullDuplexRuntimeSnapshot): {
    readonly delivery: "demand" | "frame";
    readonly requests: number;
    readonly scans: number;
    readonly nonempty: number;
    readonly controls: number;
    readonly truncated: number;
    readonly failures: number;
    readonly stale: number;
    readonly bound: number;
    readonly rejected: number;
    readonly recentered: number;
    readonly scanMs: number;
    readonly maxScanMs: number;
    readonly accepted: number;
    readonly consulted: number;
    readonly effective: number;
    readonly late: number;
    readonly hints: number;
  };
}
