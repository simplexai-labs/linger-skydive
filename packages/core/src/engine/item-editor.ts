import type {
  MultiDisplayComposition,
  ResolvedCoordinateSpace,
} from "../display/composition.js";
import type { ParsedCommand } from "../parser/line-parser.js";
import type { AxElementEntry, AxElementsData } from "../protocol/types.js";
import { itemEditorAction } from "./single-activation.js";

interface Observation {
  readonly composition: MultiDisplayComposition;
  readonly ax?: AxElementsData;
}

const notes = "com.apple.Notes";
const calendar = "com.apple.iCal";
const reminders = "com.apple.reminders";
const itemRole =
  /^(?:AXRow|AXCell|AXButton|AXCheckBox|AXStaticText|AXListItem)$/;
const search = /search|find|filter|\u641c\u7d22|\u67e5\u627e|\u7b5b\u9009/iu;
const clean = (s: string) =>
  s.normalize("NFKC").trim().replace(/\s+/gu, " ").toLowerCase();

function visible(el: AxElementEntry, { activeRect }: MultiDisplayComposition) {
  const [left, top, width, height] = activeRect;
  const [x, y, w, h] = el.bounds;
  return (
    w > 0 &&
    h > 0 &&
    x + w / 2 >= left &&
    y + h / 2 >= top &&
    x + w / 2 < left + width &&
    y + h / 2 < top + height
  );
}

function sameControl(a: AxElementEntry, b: AxElementEntry, sameChain: boolean) {
  return (
    a.role === b.role &&
    a.ax_identifier === b.ax_identifier &&
    (sameChain ? a.n === b.n : !!a.ax_identifier) &&
    a.bounds.every(
      (v, i) => (i === 3 && a.role === "AXTextArea") || v === b.bounds[i],
    )
  );
}

function requestBody(request: string) {
  return clean(request)
    .replace(/[.!\u3002]$/u, "")
    .replace(/^(?:please\s+|(?:\u8bf7\s*)?(?:\u5e2e\u6211\s*)?)/u, "");
}

function matchesNote(request: string, text: string) {
  const body = request.replace(
    /^(?:(?:write|draft)\b|\u5199[\u4e0b\u5165]?|\u8bb0\u5f55)\s*/u,
    "",
  );
  if (!body || body === request) return false;
  // A composition request has no literal expected string. Reject a single
  // label or an echo, then leave semantic review to the planner.
  if (/^(?:an?\s|\u4e00[\u9996\u6bb5\u7bc7\u5c01\u5219])/u.test(body)) {
    const topic = /(?:\babout\s+|\u5173\u4e8e)(.+)$/u.exec(body)?.[1];
    return (
      clean(text) !== body &&
      clean(text) !== request &&
      (!topic || clean(text).includes(topic)) &&
      text
        .split(/[\n.!?\u3002\uff01\uff1f]/u)
        .filter((s) => /[\p{L}\p{N}]/u.test(s)).length > 1
    );
  }
  return clean(text) === body;
}

// Compare a single item's own title and schedule. A date elsewhere on the
// calendar or a query in the search field cannot supply missing evidence.
const months = "jan feb mar apr may jun jul aug sep oct nov dec".split(" ");
function itemParts(raw: string, now: Date, request = false) {
  let date: string | undefined,
    time: number | undefined,
    invalid = false;
  function day(month: number, d: number, year?: number) {
    const when = new Date(year ?? now.getFullYear(), month - 1, d);
    if (
      date ||
      when.getMonth() !== month - 1 ||
      when.getDate() !== d ||
      (year !== undefined && year !== when.getFullYear())
    )
      invalid = true;
    date = [month, d, year ?? ""].join("-");
    return " ";
  }
  function clock(h: number, m: number) {
    if (time !== undefined || h > 23 || m > 59) invalid = true;
    time = h * 60 + m;
    return " ";
  }
  let title = clean(raw)
    .replace(
      /\b(?:today|tomorrow)\b|\u4eca\u5929|\u660e\u5929|\u540e\u5929/gu,
      (word) => {
        const offset =
          word === "\u540e\u5929" ? 2 : /tomorrow|\u660e/u.test(word) ? 1 : 0;
        const target = new Date(
          now.getFullYear(),
          now.getMonth(),
          now.getDate() + offset,
        );
        return day(
          target.getMonth() + 1,
          target.getDate(),
          target.getFullYear(),
        );
      },
    )
    .replace(
      /(?:(\d{4})\s*\u5e74\s*)?(\d{1,2})\s*\u6708\s*(\d{1,2})\s*[\u65e5\u53f7]/gu,
      (_, y, m, d) => day(+m, +d, y ? +y : undefined),
    )
    .replace(
      /\b(?:(?:on|due)\s+)?(\d{4})-(\d{1,2})-(\d{1,2})\b/gu,
      (_, y, m, d) => day(+m, +d, +y),
    )
    .replace(
      /\b(?:(?:on|due)\s+)?(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:tember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\s+(\d{1,2})(?:st|nd|rd|th)?\b(?:,?\s+(\d{4})\b)?/gu,
      (_, m, d, y) =>
        day(months.indexOf(m.slice(0, 3)) + 1, +d, y ? +y : undefined),
    )
    .replace(
      /\b(?:at\s+)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)\b/gu,
      (_, h, m, period) => {
        if (+h < 1 || +h > 12) invalid = true;
        return clock((+h % 12) + (period === "pm" ? 12 : 0), +(m ?? 0));
      },
    )
    .replace(/\b(?:at\s+)?(\d{1,2}):(\d{2})\b/gu, (_, h, m) => clock(+h, +m));
  if (request)
    title = title
      .trim()
      .replace(
        /^(?:\u5728\s*)?(?:\u8bbe\u7f6e|\u6dfb\u52a0|\u65b0\u589e|\u521b\u5efa|\u65b0\u5efa|\u5b89\u6392|\u52a0)(?:\u4e00[\u4e2a\u6761\u573a])?\s*/u,
        "",
      )
      .replace(
        /^(?:(?:add|create|schedule|set)\s+(?:(?:a|an)\s+)?(?:new\s+)?|remind me to\s+)/u,
        "",
      )
      .replace(
        /^(?:reminder(?: to)?\s+|(?:event|\u4e8b\u4ef6|\u5907\u5fd8|\u65e5\u7a0b)?\s*\u63d0\u9192(?:\u4e8b\u9879|\u6211)?)\s*/u,
        "",
      );
  if (date || time !== undefined) title = title.replace(/,\s*$/u, "");
  return { title: clean(title), date, time, invalid };
}

/** One item in one turn. Only call record after an acknowledged action.
 * The native companion also checks the exact window and editor at dispatch. */
export class ItemEditor {
  readonly #app: string;
  readonly #request: string;
  readonly #now: Date;
  readonly #expected: ReturnType<typeof itemParts>;
  #before?: AxElementsData;
  #generation?: number;
  #write?: {
    editor: AxElementEntry;
    chain?: string;
    text: string;
    seq: number;
    table: string;
  };
  #submitted?: AxElementsData;
  #verified = false;

  constructor(bundleId: string, request: string, now = new Date()) {
    this.#app = bundleId;
    this.#request = requestBody(request);
    this.#now = now;
    this.#expected = itemParts(this.#request, now, true);
  }

  get pending() {
    return !this.#verified;
  }

  #snapshot({ composition, ax }: Observation) {
    if (
      !ax ||
      ax.truncated ||
      !ax.elements.length ||
      composition.secureInput ||
      ![notes, calendar, reminders].includes(this.#app) ||
      ax.frame_seq !== composition.frameSeq ||
      ax.target_bundle_id !== this.#app ||
      composition.frontmostBundleId !== this.#app ||
      ax.target_pid <= 1 ||
      ax.target_pid !== composition.capturePid ||
      ax.elements.some((e) => e.in_dialog)
    )
      return;
    const source = this.#before;
    if (source) {
      if (
        ax.frame_seq <= source.frame_seq ||
        ax.table_id === source.table_id ||
        this.#generation !== composition.frameGen ||
        ax.target_pid !== source.target_pid
      )
        return;
      // Native focus checks bind the actual window at input time. If the
      // table also exposes a window, reject contradictory window evidence.
      const windows = ax.elements.filter((e) => e.role === "AXWindow");
      const prior = source.elements.filter((e) => e.role === "AXWindow");
      if (
        windows.length !== prior.length ||
        windows.length > 1 ||
        (prior[0] &&
          !sameControl(
            prior[0],
            windows[0]!,
            !!source.chain_id && source.chain_id === ax.chain_id,
          ))
      )
        return;
    }
    return ax;
  }

  #matches(text: string, rendered = false) {
    if (this.#app === notes) return matchesNote(this.#request, text);
    const expected = this.#expected;
    const actual = itemParts(text, this.#now);
    if (
      expected.invalid ||
      actual.invalid ||
      !expected.title ||
      expected.title !== actual.title
    )
      return false;
    // Do not let a proposal silently add a year. A UI may expand an
    // unqualified date into a full date in the current local year.
    if (
      expected.date !== actual.date &&
      !(
        rendered &&
        expected.date?.endsWith("-") &&
        actual.date === expected.date + this.#now.getFullYear()
      )
    )
      return false;
    return (
      expected.time === actual.time || (rendered && expected.time === undefined)
    );
  }

  focusedEditor(frame: Observation) {
    const ax = this.#snapshot(frame);
    const before = this.#before;
    if (!ax || !before || this.#submitted || this.#verified) return;
    const focused = ax.elements.filter((e) => e.is_focused_editable);
    const editor = focused[0];
    if (
      !editor ||
      focused.length !== 1 ||
      editor.enabled === false ||
      !visible(editor, frame.composition) ||
      search.test(editor.name + " " + (editor.ax_identifier ?? "")) ||
      !(
        editor.role === "AXTextArea" ||
        (this.#app !== notes && editor.role === "AXTextField")
      )
    )
      return;
    const write = this.#write;
    if (write) {
      if (
        ax.frame_seq > write.seq &&
        ax.table_id !== write.table &&
        editor.value === write.text &&
        sameControl(
          write.editor,
          editor,
          !!write.chain && write.chain === ax.chain_id,
        )
      )
        return editor;
      return;
    }
    // A missing value can also mean redacted or unreadable. cmd+n alone
    // cannot authorize typing into an existing blank field.
    if (editor.value !== "") return;
    const old = before.elements.some(
      (e) =>
        e.role === editor.role &&
        ((before.chain_id &&
          before.chain_id === ax.chain_id &&
          e.n === editor.n) ||
          (e.ax_identifier && e.ax_identifier === editor.ax_identifier) ||
          e.bounds.every((v, i) => v === editor.bounds[i])),
    );
    if (!old) return editor;
  }

  issue(
    cmd: ParsedCommand,
    frame: Observation,
    space: ResolvedCoordinateSpace,
    held: readonly string[] = [],
  ) {
    if (
      cmd.category !== "acting" ||
      ["wait", "inspect", "release", "confirm"].includes(cmd.verb)
    )
      return;
    if (this.#verified || this.#submitted) return "save_complete";
    if (held.length || cmd.elementIndex !== undefined)
      return "wrong_entry_field";
    const action = itemEditorAction(cmd, frame, space, held);
    if (cmd.verb === "press" && action === "new") {
      if (this.#before) return "text_already_entered";
      if (!this.#snapshot(frame)) return "field_not_focused";
      return;
    }
    if (cmd.verb === "type") {
      if (this.#write) return "text_already_entered";
      const text = cmd.text ?? "";
      if (
        !text.trim() ||
        [...text].length > 160 ||
        /[\p{Cc}\p{Default_Ignorable_Code_Point}]/u.test(
          this.#app === notes ? text.replaceAll("\n", "") : text,
        ) ||
        !this.#matches(text)
      )
        return "wrong_entry_field";
    } else if (
      this.#app !== notes &&
      cmd.verb === "press" &&
      action === "commit" &&
      /^(?:return|enter)$/iu.test(cmd.keys?.join("+") ?? "")
    ) {
      if (!this.#write) return "replace_before_save";
    } else return "wrong_entry_field";
    if (!this.focusedEditor(frame)) return "field_not_focused";
  }

  record(
    cmd: ParsedCommand,
    frame: Observation,
    space: ResolvedCoordinateSpace,
    held: readonly string[] = [],
  ) {
    if (this.issue(cmd, frame, space, held)) return;
    if (cmd.verb === "type") {
      this.#write = {
        editor: this.focusedEditor(frame)!,
        chain: frame.ax?.chain_id,
        text: cmd.text!,
        seq: frame.composition.frameSeq,
        table: frame.ax!.table_id,
      };
    } else if (cmd.verb === "press") {
      if (this.#write) this.#submitted = frame.ax;
      else {
        this.#before = frame.ax;
        this.#generation = frame.composition.frameGen;
      }
    }
  }

  observe(frame: Observation) {
    if (this.#verified) return true;
    if (!this.#write || !this.#before) return false;
    if (this.#app === notes) {
      this.#verified = !!this.focusedEditor(frame);
      return this.#verified;
    }
    const ax = this.#snapshot(frame);
    if (
      !ax ||
      !this.#submitted ||
      ax.frame_seq <= this.#submitted.frame_seq ||
      ax.table_id === this.#submitted.table_id ||
      ax.elements.some(
        (e) =>
          (e.role === "AXTextField" || e.role === "AXTextArea") &&
          e.value === this.#write?.text,
      )
    )
      return false;
    const matches = (e: AxElementEntry) => {
      if (!itemRole.test(e.role)) return false;
      const value =
        e.role === "AXCheckBox" && /^[01]$/.test(e.value ?? "") ? "" : e.value;
      const label = value && e.name !== value ? e.name + " " + value : e.name;
      return this.#matches(label, true);
    };
    this.#verified =
      !this.#before.elements.some(matches) &&
      !this.#submitted.elements.some(matches) &&
      ax.elements.some((e) => visible(e, frame.composition) && matches(e));
    return this.#verified;
  }
}
