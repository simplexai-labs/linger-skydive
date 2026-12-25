import type { AxCandidateTable } from "../engine/ax-candidate-selector.js";
import type { AxElementEntry } from "../protocol/types.js";
import { inside, searchField } from "./screen-objects.js";

// Discard only an abandoned operator with no object. Do not "clean up"
// arbitrary words inside the payload, or join two complete instructions.
export function spokenOperation(text: string) {
  if (/[\r\n]/u.test(text) || text.length > 120) return text;
  return (
    text
      .replace(/^去(?=输入|填写|搜索|筛选|过滤|点击)/u, "")
      // A spoken connector following an explicit app lead-in belongs to
      // the operator, never to the payload. Keep the original scope.
      .replace(
        /^(打开(?:一下)?[^,，\s]{1,20}[,， ]+(?:然后|再)?)去(?=\p{L})/u,
        "$1",
      )
      .replace(
        /^(?:打开|输入|填写|搜索|点击)(?:一下)?(?:呃|嗯)+[,，]\s*(?:请|帮我|你帮我)(?=输入|填写|搜索|筛选|过滤|点击)/u,
        "",
      )
      .replace(
        /^((?:输入|填写|搜索|筛选|过滤)(?:一下)?)(?:那个|里面)(?:呃|嗯)+(?=\S)/u,
        "$1",
      )
  );
}

interface ValueGoal {
  value: string;
  commit: boolean;
  web: boolean;
}
export function valueGoal(
  text: string,
  query?: string,
  web = false,
): ValueGoal | undefined {
  const edit = /^(?:输入|填写|填入|键入|type |enter text )\s*(.+)$/iu.exec(
    text,
  );
  // Keep local edit payloads literal. Do not interpret extra commands,
  // shell fragments or ambiguous destinations as safe insertions.
  const value = (query ?? edit?.[1])?.trim();
  if (
    !value ||
    value.length > 80 ||
    /[\p{C}\u2028\u2029]|密码|口令|密钥|验证码|token|password|secret|然后|并且|回车|提交|发送|确认|之后|接着|取消|不要|别再|[，,;；。!?！？]|\b(?:and|then|submit|send)\b/iu.test(
      value,
    )
  )
    return;
  if (
    query &&
    /[.:/@\\。]|localhost|\b(?:intranet|file|javascript)\b/iu.test(value)
  )
    return;
  return { value, commit: !!query, web };
}

// Native isBoundInput checks these capabilities again at delivery. A page
// textbox with a toolbar-like name does not confer native editor authority.
const editors = new Set([
  "com.apple.Notes",
  "com.apple.reminders",
  "com.apple.iCal",
]);
const browsers = new Set(["com.google.Chrome", "com.apple.Safari"]);
export function nativeAddress(bundle: string, e: AxElementEntry) {
  return browsers.has(bundle) && e.is_focused_editable === true && address(e);
}

function address(e: AxElementEntry) {
  return (
    (e.role === "AXTextField" || e.role === "AXSearchField") &&
    (e.ax_identifier === "WEB_BROWSER_ADDRESS_AND_SEARCH_FIELD" ||
      /^(?:address and search(?: bar)?|地址栏和搜索栏|地址和搜索栏|smart search field|智能搜索栏|智能搜索字段)$/iu.test(
        e.name.trim(),
      ))
  );
}
function one<T>(list: T[]) {
  return list.length === 1 ? list[0] : undefined;
}
function surface(table: AxCandidateTable) {
  const nodes = table.sanitizedAx.elements;
  if (
    nodes.some(
      (e) =>
        e.in_dialog || /^(?:AXSheet|AXDialog|AXPopover|AXMenu)$/u.test(e.role),
    )
  )
    return;
  const win = one(nodes.filter((e) => e.role === "AXWindow"));
  if (!win) return;
  const fields = nodes.filter((e) => e.is_focused_editable);
  if (fields.length > 1) return;
  const local = nodes.filter(
    (e) =>
      e.enabled !== false &&
      e.bounds[2] > 0 &&
      e.bounds[3] > 0 &&
      inside(e.bounds, win.bounds),
  );
  const field = fields[0];
  if (field && (!local.includes(field) || field.is_default || field.is_cancel))
    return;
  const pages = local.filter((e) => e.role === "AXWebArea");
  const bar = one(
    local.filter(
      (e) => address(e) && pages.every((p) => !inside(e.bounds, p.bounds)),
    ),
  );
  return { win, field, bar, local };
}
function sameField(a: AxElementEntry, b: AxElementEntry | undefined) {
  return (
    !!b &&
    a.role === b.role &&
    a.name === b.name &&
    a.ax_identifier === b.ax_identifier &&
    a.bounds.every((v, i) => Math.abs(v - b.bounds[i]!) <= 2)
  );
}
// Local comparison only. A secondary web area (for example suggestions)
// can appear without changing the owner or the focused editor. Keep the
// primary document identity and the exact field evidence on both sides.
export function editorIdentity(table: AxCandidateTable) {
  const s = surface(table);
  if (!s?.field) return;
  const { field, win, local, bar } = s;
  if (browsers.has(table.binding.targetBundleId) && field !== bar) return;
  const area = (e: AxElementEntry) => e.bounds[2] * e.bounds[3];
  const pages = local
    .filter((e) => e.role === "AXWebArea")
    .sort((a, b) => area(b) - area(a));
  const primary = pages[0];
  if (primary && pages[1] && area(primary) === area(pages[1])) return;
  const identity = (e: AxElementEntry) => [
    e.role,
    e.name,
    e.ax_identifier,
    e.bounds,
  ];
  return JSON.stringify([
    table.binding.capturePid,
    table.binding.targetBundleId,
    table.binding.displayId,
    table.binding.frameGen,
    identity(win),
    primary && identity(primary),
    identity(field),
    field.value,
  ]);
}

export interface ValueStep {
  action: "focus" | "insert" | "commit";
  line: string;
  inputIndex?: number;
  continues: boolean;
  verified(after: AxCandidateTable): boolean;
}

// Select ONE previously authorized operation from the current state. No
// macro, cached coordinates or executable model output crosses an AX scan.
export function valueStep(
  goal: ValueGoal,
  table: AxCandidateTable,
  display: AxElementEntry["bounds"],
): ValueStep | undefined {
  const before = surface(table);
  if (!before) return;
  const { bar, field, win, local } = before;
  const bundle = table.binding.targetBundleId;
  const browser = browsers.has(bundle);
  const target = field ?? bar;
  if (!target || !inside(target.bounds, display)) return;
  const next = (after: AxCandidateTable) => {
    if (
      after.binding.targetBundleId !== bundle ||
      after.binding.capturePid !== table.binding.capturePid
    )
      return;
    const s = surface(after);
    if (
      s &&
      s.win.n === win.n &&
      s.win.ax_identifier === win.ax_identifier &&
      win.bounds.every((v, i) => Math.abs(v - s.win.bounds[i]!) <= 2)
    )
      return s;
  };
  const occupied =
    field &&
    field === bar &&
    field.value &&
    field.value !== goal.value &&
    goal.commit &&
    /^https?:\/\//iu.test(field.value);
  if (!field || occupied) {
    // Only a browser can expose a fresh native editor. Never move a local
    // lookup out of its application, or overwrite a populated field.
    if (
      !browser ||
      !bar ||
      !goal.commit ||
      (!goal.web && local.some((e) => e !== bar && searchField(e)))
    )
      return;
    return {
      action: "focus",
      line: "hotkey cmd+t",
      continues: true,
      verified: (after) => {
        const s = next(after);
        return (
          !!s?.field &&
          s.field === s.bar &&
          !s.field.value &&
          inside(s.field.bounds, display)
        );
      },
    };
  }
  if (browser ? field !== bar : !editors.has(bundle) || goal.commit) return;
  // Missing address values are ambiguous. The native input_focus guard
  // reads the live value and only accepts a proven empty editor in this case.
  if (field.value === "" || (browser && field.value === undefined)) {
    return {
      action: "insert",
      line: "type " + JSON.stringify(goal.value),
      inputIndex: field.n,
      continues: goal.commit,
      verified: (after) => {
        const s = next(after);
        return (
          !!s?.field &&
          sameField(field, s.field) &&
          s.field.value === goal.value &&
          (!browser || s.field === s.bar)
        );
      },
    };
  }
  if (!goal.commit || field.value !== goal.value) return;
  return {
    action: "commit",
    line: "press enter",
    inputIndex: field.n,
    continues: false,
    verified: (after) => {
      const s = next(after);
      if (
        !s?.bar ||
        !sameField(field, s.bar) ||
        s.win.name === win.name ||
        !s.win.name.includes(goal.value)
      )
        return false;
      const destination = URL.parse(s.bar.value ?? "");
      return (
        destination?.protocol === "https:" &&
        [...destination.searchParams.values()].includes(goal.value)
      );
    },
  };
}
