import type { AxElementsData, MediaFrameMetaData } from "../protocol/types.js";
import { isInActiveImage } from "../display/composition.js";

export interface Calculation {
  expression: string;
  // Fractional or very long results need visual verification.
  result?: string;
}

// Accept a complete literal operation only. Never treat an equation in prose,
// a question, a correction or a partially dictated number as a keypad request.
function operand(value: string): string | undefined {
  if (/^(?:0|[1-9]\d{0,6})$/.test(value)) return value;
  const digits = "\u96f6\u4e00\u4e8c\u4e09\u56db\u4e94\u516d\u4e03\u516b\u4e5d";
  if (value.length === 1 && digits.includes(value))
    return String(digits.indexOf(value));
  const parts = value.split("\u5341");
  if (
    parts.length !== 2 ||
    parts.some((v) => v && (v.length > 1 || digits.indexOf(v) <= 0))
  )
    return;
  return String(
    (parts[0] ? digits.indexOf(parts[0]) : 1) * 10 +
      (parts[1] ? digits.indexOf(parts[1]) : 0),
  );
}

export function calculationRequest(request: string): Calculation | undefined {
  if (
    request.length > 140 ||
    /[\p{Cc}\p{Default_Ignorable_Code_Point}]/u.test(request)
  )
    return;
  const expression =
    /^(?:(?:please\s+)?(?:calculate|compute)\s+|(?:\u8bf7\s*)?(?:\u5e2e\u6211\s*)?(?:\u5728\u8ba1\u7b97\u5668[\u4e0a\u4e2d\u91cc]?\s*)?(?:\u8ba1\u7b97(?:\u4e00\u4e0b)?|\u7b97(?:\u4e00[\u4e0b\u7b97])?))\s*(.+?)\s*[.!\u3002]?$/iu.exec(
      request.normalize("NFKC").trim(),
    )?.[1];
  if (!expression) return;
  const match =
    /^(\S+?)\s*([+\-*/\u00d7\u2212\u00f7]|\u4e58\u4ee5?|\u52a0\u4e0a?|\u51cf\u53bb?|\u9664\u4ee5)\s*(\S+)$/u.exec(
      expression,
    );
  if (!match) return;
  const left = operand(match[1]!);
  const right = operand(match[3]!);
  if (!left || !right) return;
  const op = match[2]!
    .replace(/^(?:\u4e58\u4ee5?|\u00d7)$/u, "*")
    .replace(/^(?:\u52a0\u4e0a?)$/u, "+")
    .replace(/^(?:\u51cf\u53bb?|\u2212)$/u, "-")
    .replace(/^(?:\u9664\u4ee5|\u00f7)$/u, "/");
  const a = Number(left),
    b = Number(right);
  const value =
    op === "+" ? a + b : op === "-" ? a - b : op === "*" ? a * b : a / b;
  if (!Number.isSafeInteger(value) || Math.abs(value) > 999999999)
    return { expression: left + op + right };
  return { expression: left + op + right, result: String(value) };
}

function displayValue(s: string) {
  return s
    .replace(/[\u200e\u200f]/gu, "")
    .trim()
    .replaceAll("\u00d7", "*")
    .replaceAll("\u00f7", "/")
    .replaceAll("\u2212", "-")
    .replace(/(?<=\d),(?=\d{3}(?:,|\D|$))/g, "")
    .replace(/\s*([+*/-])\s*/g, "$1");
}

// A key acknowledgement only proves a press. The Calculator must also
// show the requested expression AND its result on the same fresh screen.
export function verifiedCalculation(
  request: Calculation,
  frame: MediaFrameMetaData,
  ax: AxElementsData | undefined,
  pid: number,
): boolean | undefined {
  if (
    request.result === undefined ||
    !ax ||
    ax.truncated ||
    ax.target_pid !== pid ||
    ax.frame_seq !== frame.seq ||
    frame.capture_pid !== pid ||
    frame.secure_input ||
    ax.target_bundle_id !== "com.apple.calculator" ||
    frame.capture_bundle_id !== ax.target_bundle_id ||
    frame.frontmost_bundle_id !== ax.target_bundle_id ||
    frame.tile_budget_tier === "inspect" ||
    ax.elements.some((el) => el.in_dialog)
  )
    return undefined;
  const lines = ax.elements
    .filter((el) => el.role === "AXStaticText" && isInActiveImage(el, frame))
    .map((el) => ({
      bounds: el.bounds,
      value: displayValue(el.value || el.name),
    }))
    .filter((el) => el.value.length);
  if (lines.length !== 2) return undefined;
  const [formula, result] = lines.sort((a, b) => a.bounds[1] - b.bounds[1]);
  return (
    !!formula &&
    !!result &&
    formula.value === request.expression &&
    result.value === request.result &&
    formula.bounds[1] < result.bounds[1]
  );
}
