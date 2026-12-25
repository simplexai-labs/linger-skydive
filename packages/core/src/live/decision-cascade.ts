import {
  projectActivePoint,
  type ResolvedCoordinateSpace,
} from "../display/composition.js";
import {
  buildAxCandidateTable,
  deterministicCandidatePermutation,
  verifyCandidateBinding,
  type AxCandidateTable,
} from "../engine/ax-candidate-selector.js";
import type {
  AxElementEntry,
  AxElementsData,
  MediaFrameMetaData,
} from "../protocol/types.js";
import {
  editorIdentity,
  nativeAddress,
  spokenOperation,
  valueGoal,
  valueStep,
} from "./value-actions.js";
import { sameSurface } from "./action-session.js";
import { estimateTranslation } from "./frames.js";
import { searchRequest, withoutFillers } from "./spoken-request.js";
import { matchStandaloneInstantCommand, parseLiveCommand } from "./grammar.js";
import type { LiveCommand, LiveFrame } from "./types.js";

import {
  directRequest,
  inside,
  gridIndex,
  imageTile,
  searchField,
  matchesDisplay,
  fromImage,
  markObject,
  maskedReference,
  normal,
  objectsInScope,
  resolveObject,
  screenObjects,
  type ScreenObject,
  type ScreenTextLookup,
} from "./screen-objects.js";
export type { ScreenTextLookup } from "./screen-objects.js";

interface Observation {
  meta: MediaFrameMetaData;
  ax: AxElementsData;
}

export interface JevQuestion {
  state: { app: string; goal: string };
  instructions: string;
  criteria: Record<string, string>;
}

export type JevScorer = (
  task: JevQuestion,
  signal: AbortSignal,
) => Promise<{
  choice: string;
  probabilities: Record<string, number>;
}>;

export interface CascadeProposal {
  // A value primitive must prove its own postcondition before another
  // capability can be selected. Absent on ordinary one-shot commands.
  continues?: boolean;
  stage:
    | "focus"
    | "insert"
    | "commit"
    | "search"
    | "peek"
    | "activate-browser"
    | "instant"
    | "ax"
    | "scroll"
    | "jev-ax"
    | "jev-scroll"
    | "mark-ax"
    | "mark-ocr"
    | "jev-mark"
    | "clarify";
  command: LiveCommand;
  requiresVisibleChange?: boolean;
  satisfied?: boolean;
  selection?: boolean;
  current(): boolean;
  verified(frame: LiveFrame): Promise<boolean>;
}

// Share only canonical navigation descriptions. Arbitrary AX labels, values,
// window titles, selected text and coordinates never enter the classifier.
const navigation = [
  ["日视图", "日", "day", "day view"],
  ["周视图", "周", "week", "week view"],
  ["月视图", "月", "month", "month view"],
  ["年视图", "年", "year", "year view"],
  ["今天", "today"],
  ["上一页", "previous page"],
  ["下一页", "next page"],
  ["返回", "后退", "back"],
  ["前进", "forward"],
  ["首页", "home"],
  ["列表视图", "列表", "list view"],
  ["网格视图", "网格", "grid view"],
  ["图标视图", "图标", "icon view"],
  ["显示边栏", "show sidebar"],
  ["隐藏边栏", "hide sidebar"],
  ["搜索", "search"],
  ["放大", "zoom in"],
  ["缩小", "zoom out"],
];
const directions = ["up", "down", "left", "right"] as const;
type Direction = (typeof directions)[number];
interface Button {
  name: string;
  element: AxElementEntry;
}
type Choice = { button: Button } | { direction: Direction };

function canonical(text: string, calendar: boolean) {
  const key = text.trim().toLowerCase();
  return navigation.find(
    (labels, i) => (calendar || i >= 5) && labels.includes(key),
  )?.[0];
}
function buttons(table: AxCandidateTable, calendar: boolean): Button[] {
  const out: Button[] = [];
  // This is the complete, display-filtered AX tree. The model token table
  // is intentionally capped at 51 and cannot prove uniqueness.
  for (const element of table.sanitizedAx.elements) {
    if (
      !["AXButton", "AXTab", "AXRadioButton"].includes(element.role) ||
      element.enabled === false ||
      element.in_dialog ||
      element.is_default ||
      element.is_cancel ||
      !element.actions.includes("AXPress")
    )
      continue;
    const name = canonical(element.name, calendar);
    if (name) out.push({ name, element });
  }
  return out;
}
// Decision mode accepts 16 alternatives including WAIT and PLAN. Let the
// provider select single-token vs. trie scoring. Never slice a positional prefix.
const MAX_ACTIONS = 14;
function navigationChoices(
  controls: Button[],
  text: string,
  calendar: boolean,
  style?: string,
): Choice[] {
  let pool = controls;
  if (
    calendar &&
    /日历|一天|七天|一周|整周|一个月|整个月|\b(?:week|day|month|year|calendar)\b/iu.test(
      style ?? text,
    )
  ) {
    pool = controls.filter((c) =>
      navigation.slice(0, 4).some((row) => row[0] === c.name),
    );
  } else if (style) {
    pool = controls.filter(
      (c) =>
        /视图$/u.test(c.name) &&
        (!/日历|calendar/iu.test(style) ||
          (calendar &&
            navigation.slice(0, 4).some((row) => row[0] === c.name))),
    );
  }
  if (pool.length > MAX_ACTIONS) {
    // Only narrow by a single unambiguous family. A mixed request or a missing
    // family gives up rather than letting a nearby button stand in for it.
    const families = [
      {
        matches:
          /视图|模式|一天|七天|一周|整周|一个月|整个月|网格|列表|图标|\b(?:view|week|day|month)\b/iu,
        names: /视图$/u,
      },
      { matches: /上页|下页|首页|\b(?:home|page)\b/iu, names: /页$/u },
      { matches: /侧栏|边栏|\bsidebar\b/iu, names: /边栏$/u },
      { matches: /放大|缩小|\bzoom\b/iu, names: /^(放大|缩小)$/u },
    ];
    const family = single(families.filter((f) => f.matches.test(text)));
    if (!family) return [];
    pool = pool.filter((c) => family.names.test(c.name));
  }
  if (
    pool.length < 2 ||
    pool.length > MAX_ACTIONS ||
    new Set(pool.map((c) => c.name)).size !== pool.length
  )
    return [];
  return pool.map((button) => ({ button }));
}

function single<T>(items: readonly T[]) {
  return items.length === 1 ? items[0] : undefined;
}
function region(table: AxCandidateTable) {
  const nodes = table.sanitizedAx.elements;
  const panes = nodes.filter(
    (e) => e.role === "AXScrollArea" && e.enabled !== false,
  );
  return panes.length
    ? single(panes)
    : single(
        nodes.filter((e) => e.role === "AXWebArea" && e.enabled !== false),
      );
}
function offset(table: AxCandidateTable, horizontal: boolean) {
  const bar = single(
    table.sanitizedAx.elements.filter(
      (e) =>
        e.role === "AXScrollBar" &&
        (horizontal ? e.bounds[2] > e.bounds[3] : e.bounds[3] > e.bounds[2]),
    ),
  );
  if (!bar?.value?.trim()) return;
  const n = Number(bar.value);
  return Number.isFinite(n) && n >= 0 && n <= 1 ? n : undefined;
}
function scroll(
  text: string,
): { direction: Direction; amount: number } | undefined {
  const zh =
    /^((?:往|向)?([上下左右])(?:滑动?|滚动?|翻)(一点点?|一下|半页)?)(?:[,\s]*\1){0,3}$/u.exec(
      text,
    );
  const en =
    /^scroll (up|down|left|right)( a bit| a little| half a page)?$/i.exec(text);
  const dir = zh
    ? directions["上下左右".indexOf(zh[2]!)]
    : (en?.[1] as Direction | undefined);
  if (!dir) return;
  return {
    direction: dir,
    amount: zh?.[3] === "半页" || en?.[2] === " half a page" ? 0.5 : 0.25,
  };
}
function wheelLine(
  coords: string,
  area: AxElementEntry,
  direction: Direction,
  amount: number,
) {
  const horizontal = direction === "left" || direction === "right";
  const sign = direction === "left" || direction === "up" ? -1 : 1;
  const distance = Math.round(area.bounds[horizontal ? 2 : 3] * amount);
  // Small values (1-20) are notches, not pixels, in the companion.
  if (!Number.isFinite(distance) || distance <= 20) return;
  const delta = distance * sign;
  return {
    line: [
      "scroll",
      coords,
      horizontal ? delta : 0,
      horizontal ? 0 : delta,
    ].join(" "),
    horizontal,
    sign,
  };
}

export function explicitScroll(goal: string) {
  if (/[\r\n]/u.test(goal) || goal.length > 96) return;
  return scroll(normal(withoutFillers(goal)))?.direction;
}

// A visual model supplies a point and magnitude. The signed axis belongs
// to the user's entire explicit request, even without a complete AX pane.
export function constrainScroll(cmd: LiveCommand, axis: Direction) {
  if (cmd.verb !== "scroll" || cmd.observation) return cmd;
  const { x, y, dx, dy } = cmd.args;
  const magnitude = Math.max(Math.abs(Number(dx)), Math.abs(Number(dy)));
  if (!magnitude || !Number.isFinite(magnitude)) return cmd;
  const delta = (axis === "up" || axis === "left" ? -1 : 1) * magnitude;
  const horizontal = axis === "left" || axis === "right";
  const args = {
    ...cmd.args,
    dx: horizontal ? delta : 0,
    dy: horizontal ? 0 : delta,
  };
  if (args.dx === dx && args.dy === dy) return cmd;
  return { ...cmd, args, raw: ["scroll", x, y, args.dx, args.dy].join(" ") };
}

function navigationText(goal: string) {
  return normal(searchRequest(goal)?.text ?? withoutFillers(goal)).replace(
    /\.$/u,
    "",
  );
}
// This path has authority for one reversible navigation action only.
// A closed vocabulary for presentation requests. Only these public words
// can relax the missing-literal guard. Document names, numbers, questions,
// application data and arbitrary AX labels never enter this path.
export function viewRequest(goal: string) {
  const text = navigationText(goal).replace(/^我说(?:的是)?[，, ]*/u, "");
  if (excluded.test(text)) return;
  const style =
    /^(?:点击|点一下|点|切换?[回到]|换[回成到]|回到|改回|显示|选择|看一下|show |switch (?:back )?to )\s*(?:那个|这个|原来的)?((?:[日周月年]|天|一天|一周|整周|一个月|整个月|列表|网格|图标|大图标|缩略图|day|week|month|year|grid|list)\s*(?:视图|日历|模式|形式|排列|显示|view|calendar)?)$/iu.exec(
      text,
    );
  if (style) return style[1]!.trim();
  return;
}

function isNavigationRequest(text: string) {
  if (!text || text.length > 64) return false;
  if (/^(?:点|切换?到|选择|click |select |switch to )/iu.test(text))
    return true;
  // A request to read content is not a request to change its presentation.
  if (
    /(?:安排|日程|会议|内容|邮件|消息|提醒|活动|总结|解释|schedule|appointment|meeting|message|email|describe|summari[sz]e)/iu.test(
      text,
    )
  )
    return false;
  if (/(?:滚|翻|滑|scroll)/iu.test(text)) return true;
  return (
    /^(?:切|换|显示|只显示|把|回到|想看|看一下|show |switch |go )/iu.test(
      text,
    ) &&
    /(?:视图|模式|一天|七天|整周|一周|一个月|整个月|日期|首页|列表|网格|侧栏|边栏|上页|下页|\b(?:week|day|month|today|view|home|page|sidebar)\b)/iu.test(
      text,
    )
  );
}

const excluded =
  /[\n,，;；。?!？！]|不|别|停|取消|算了|改成|直到|找到|为止|然后|之后|接着|再|并|同时|如果|两次|双击|右键|拖|删除|提交|发送|付款|输入|打开|什么|多少|告诉|\b(?:and|then|until|if|when|before|after|stop|cancel|don't|not|never|delete|send|submit|pay|type|drag|twice|double|right.click|what|how|why)\b/iu;

export interface ActivationRoute {
  goal: string;
  compound: boolean;
  via: "local" | "jev" | "visual";
}

// Only an operator and optional structural words can leave this process.
// The literal (including any scope or side) stays intact for local grounding.
function activationCue(text: string) {
  const operator =
    /点击|点一下|点开|点到|切换到|选中|选择|按一下|点|轻触|单击|\b(?:click on|click|select|tap)\s/iu.exec(
      text,
    );
  if (!operator) return;
  const lead = text.slice(0, operator.index);
  const fronted = /^(.*?)(?:把|将)(.+)$/u.exec(lead);
  const before = fronted?.[1] ?? lead;
  if (
    !/^(?:我说|我想|我的意思|的是|是|麻烦|帮我|帮忙|请|你|能否|能|可以|现在|直接|去|先|一下|i mean |could you |please |\s)*$/u.test(
      before,
    )
  )
    return;
  const tail = text.slice(operator.index + operator[0].length).trim();
  if (fronted && tail) return;
  const rest = fronted?.[2]?.trim() ?? tail;
  const relation = /^(?:这个)?(?:页面|网页|屏幕)上的/u.exec(rest)?.[0] ?? "";
  const literal = rest.slice(relation.length).trim();
  if (
    !literal ||
    literal.length > 64 ||
    /[?？]|吗$|哪[个里]|怎么|为什么|能否|能不能|要不要|是否|还是|或者|点击|点开|切换到|\b(?:or|click|select)\b/iu.test(
      literal,
    )
  )
    return;
  const goal = "点击" + relation + literal;
  const ref = directRequest(goal);
  if (!ref || ref.effect !== "activate" || gridIndex(ref.name)) return;
  const slot = relation + "【目标】";
  return {
    goal,
    masked: fronted
      ? before + "把" + slot + operator[0]
      : before + operator[0] + slot,
  };
}

function aligned(
  obs: Observation | undefined,
  frame: LiveFrame,
  userText = "",
) {
  if (!obs || frame.secureInput || !matchesDisplay(obs.meta, frame)) return;
  const { meta, ax } = obs;
  if (
    meta.seq !== frame.companionSeq ||
    meta.frame_gen !== frame.frameGen ||
    meta.capture_pid !== ax.target_pid ||
    meta.frontmost_bundle_id !== ax.target_bundle_id ||
    ax.truncated ||
    ax.elements.some((e) => e.in_dialog)
  )
    return;
  const table = buildAxCandidateTable({
    userText,
    frameMeta: meta,
    axElements: ax,
  });
  if (!table || table.strippedSecureCount) return;
  return table;
}

function point(
  element: AxElementEntry,
  meta: MediaFrameMetaData,
  frame: LiveFrame,
  space: ResolvedCoordinateSpace,
) {
  const [x, y, w, h] = element.bounds;
  const [rx, ry, rw, rh] = meta.active_display_rect;
  if (
    !(
      rw > 0 &&
      rh > 0 &&
      w > 0 &&
      h > 0 &&
      x >= rx &&
      y >= ry &&
      x + w <= rx + rw &&
      y + h <= ry + rh
    )
  )
    return;
  const [fx, fy] = projectActivePoint(
    frame,
    (x + w / 2 - rx) / rw,
    (y + h / 2 - ry) / rh,
    space,
  );
  return String(fx) + " " + String(fy);
}

const instructions =
  "根据最后一句话选择唯一明确的一步导航操作。控件不存在、任务复杂、需要读屏或不确定时交给规划器。没说完或叫停时等待。";

function question(
  goal: string,
  choices: Choice[],
  calendar: boolean,
): JevQuestion {
  const criteria: Record<string, string> = {
    wait: "等待，不操作",
    plan: "交给规划器",
  };
  const labels = {
    up: "向上滚动",
    down: "向下滚动",
    left: "向左滚动",
    right: "向右滚动",
  };
  choices.forEach((choice, i) => {
    criteria["c" + String(i)] =
      "button" in choice
        ? "点击" + choice.button.name + "按钮"
        : labels[choice.direction];
  });
  return {
    state: { app: calendar ? "日历" : "当前窗口", goal },
    instructions,
    criteria,
  };
}

// The provider already calibrates its probabilities. Never softmax its raw
// logits a second time. Reordering tests for slot bias, not label ambiguity.
export function validDistribution(
  criteria: Record<string, string>,
  p: Record<string, number>,
) {
  const keys = Object.keys(criteria);
  return (
    keys.length === Object.keys(p).length &&
    keys.every((k) => Number.isFinite(p[k]) && p[k]! >= 0 && p[k]! <= 1) &&
    Math.abs(keys.reduce((s, k) => s + p[k]!, 0) - 1) <= 0.001
  );
}
async function choose(
  score: JevScorer,
  task: JevQuestion,
  choices: Choice[],
  signal: AbortSignal,
) {
  const { choice, probabilities: p } = await score(task, signal);
  signal.throwIfAborted();
  const keys = Object.keys(task.criteria);
  if (
    !keys.includes(choice) ||
    !validDistribution(task.criteria, p) ||
    p[choice]! < 0.9
  )
    return;
  return choices[keys.indexOf(choice) - 2];
}

export function isBrowser(app: string) {
  return /^(?:Google Chrome(?: Canary)?|Safari(?: Technology Preview)?|Firefox|Arc|Brave Browser|Microsoft Edge|Chromium|Vivaldi)$/iu.test(
    app.trim(),
  );
}

// A peek is capture-only. Never press a thumbnail, reuse a previous table or
// switch to an arbitrary second monitor when the requested display disappears.
function browserDestination(text: string, frame: LiveFrame) {
  const req = directRequest(text);
  const pageGoal =
    req?.effect === "activate" &&
    (gridIndex(req.name) || /(?:网页|页面)上的/u.test(text));
  if (!pageGoal && !searchTerm(text)) return;
  if (!frame.frontmostApp || excluded.test(text)) return;
  const only = single(
    (frame.otherDisplayWindows ?? []).filter((w) => isBrowser(w.app)),
  );
  if (
    !only ||
    only.display_id === frame.activeDisplayId ||
    !frame.displays?.some((d) => d.display_id === only.display_id)
  )
    return;
  if (
    isBrowser(frame.frontmostApp) &&
    normal(frame.frontmostApp) !== normal(only.app)
  )
    return;
  return only;
}

function searchTerm(text: string) {
  const match =
    /^(?:重新)?(?:搜索|搜一下|搜一搜|search (?:for )?)(?:一下)?\s*(?:呃+|嗯+)?\s*(.*)$/iu.exec(
      text,
    );
  const term = match?.[1]
    ?.trim()
    .replace(/(?<!贴|网|酒|清|迪|书|氧|唱)吧$/u, "");
  if (
    !term ||
    term.length > 80 ||
    excluded.test(text) ||
    /^(?:一下|呃+|嗯+|框|栏|按钮|这个|它|刚才的)$/u.test(term) ||
    /(?:然后|并且|密码|验证码|密钥|口令|token|password|secret|key\b|https?:|@|[\r\n])/iu.test(
      term,
    )
  )
    return;
  return term;
}

function sameWindow(
  before: AxCandidateTable,
  after: AxCandidateTable,
  owner: number,
) {
  const find = (table: AxCandidateTable) =>
    table.sanitizedAx.elements.find(
      (e) => e.role === "AXWindow" && e.n === owner,
    );
  const a = find(before),
    b = find(after);
  return (
    !!a &&
    !!b &&
    a.ax_identifier === b.ax_identifier &&
    a.bounds.every((v, i) => Math.abs(v - b.bounds[i]!) <= 2)
  );
}

// Never forward a query to an arbitrary URL extracted from page content.
const engines = [
  {
    title: /(?:google (?:search|搜索)|^google$|google 图片)/iu,
    host: "www.google.com",
    path: "/search",
  },
  { title: /\bbing\b|必应/iu, host: "www.bing.com", path: "/search" },
  { title: /\bduckduckgo\b/iu, host: "duckduckgo.com", path: "/" },
];
// Document-independent fallback is limited to the existing provider set
// and a single exact requested value. A URL alone grants no authority.
export function exactDestination(command: LiveCommand, value: string) {
  if (command.verb !== "open_url") return false;
  const url = URL.parse(String(command.args.url));
  return (
    !!url &&
    url.protocol === "https:" &&
    !url.username &&
    !url.password &&
    !url.hash &&
    url.searchParams.size === 1 &&
    url.searchParams.get("q") === value &&
    engines.some((e) => url.host === e.host && url.pathname === e.path)
  );
}

// Recognize the active provider by both browser window and local link evidence.
function searchSurface(table: AxCandidateTable) {
  if (
    !/^(?:com\.google\.Chrome(?:\.canary)?|com\.apple\.Safari|org\.mozilla\.firefox|com\.microsoft\.edgemac|com\.brave\.Browser|company\.thebrowser\.Browser)$/iu.test(
      table.binding.targetBundleId,
    )
  )
    return;
  const nodes = table.sanitizedAx.elements;
  const field = single(
    nodes.filter((e) => searchField(e) && e.enabled !== false),
  );
  if (!field) return;
  const owner = single(
    nodes.filter(
      (e) => e.role === "AXWindow" && inside(field.bounds, e.bounds),
    ),
  );
  if (!owner) return;
  const engine = single(
    engines.filter(
      ({ title, host }) =>
        title.test(owner.name) &&
        nodes.some(
          (e) =>
            e.role === "AXLink" &&
            e.name.endsWith("](https://" + host + ")") &&
            inside(e.bounds, owner.bounds),
        ),
    ),
  );
  if (!engine) return;
  return { field, owner, engine };
}

export class DecisionCascade {
  constructor(
    private readonly read: () => Observation | undefined,
    readonly score?: JevScorer,
    private readonly align?: (
      frame: LiveFrame,
      signal: AbortSignal,
      budgetMs?: number,
      identityOnly?: boolean,
    ) => Promise<void>,
    private readonly lookup?: ScreenTextLookup,
  ) {}

  private scrollVerifier(
    frame: LiveFrame,
    area: AxElementEntry,
    axis: Direction,
    signal: AbortSignal,
  ) {
    const owner = this.windowIdentity("launch");
    return (after: LiveFrame) =>
      !!owner &&
      !signal.aborted &&
      sameSurface(frame, after) &&
      this.windowIdentity("launch") === owner &&
      estimateTranslation(frame, after, axis, area.bounds) === "progress";
  }

  // A wheel gesture can be addressed to the current pointer without
  // enumerating the full document. Never infer a unique control or a
  // coordinate from a truncated tree. Require actual content under the
  // pointer on this capture and keep normal lease and native hit checks.
  private pointerScroll(
    frame: LiveFrame,
    space: ResolvedCoordinateSpace,
    shift: NonNullable<ReturnType<typeof scroll>>,
    signal: AbortSignal,
  ): CascadeProposal | undefined {
    const obs = this.controlObservation(frame, true);
    if (
      !obs ||
      !frame.capturePid ||
      !frame.activeDisplayId ||
      !frame.activeDisplayRect ||
      !matchesDisplay(obs.meta, frame) ||
      obs.meta.seq !== frame.companionSeq ||
      obs.ax.frame_seq !== obs.meta.seq
    )
      return;
    const { ax, meta } = obs;
    const owner = this.windowIdentity("launch");
    if (!owner) return;
    const table = buildAxCandidateTable({
      userText: "",
      frameMeta: meta,
      axElements: ax,
    });
    if (!table || table.strippedSecureCount) return;
    const nodes = table.sanitizedAx.elements;
    const window = single(nodes.filter((e) => e.role === "AXWindow"));
    const { x, y } = meta.cursor;
    const spot = [x, y, 1, 1] as const;
    if (
      !window ||
      !inside(spot, window.bounds) ||
      !inside(spot, meta.active_display_rect)
    )
      return;
    const hits = nodes.filter((e) => inside(spot, e.bounds));
    if (
      hits.some((e) =>
        /^AX(?:Slider|Toolbar|ComboBox|TextField|TextArea|Incrementor|PopUpButton|ScrollBar)$/u.test(
          e.role,
        ),
      )
    )
      return;
    const area = single(
      hits.filter(
        (e) =>
          (e.role === "AXWebArea" || e.role === "AXScrollArea") &&
          e.enabled !== false &&
          (!e.window_id || e.window_id === window.window_id) &&
          inside(e.bounds, window.bounds),
      ),
    );
    if (!area) return;
    const [l, t, w, h] = meta.active_display_rect;
    const [px, py] = projectActivePoint(frame, (x - l) / w, (y - t) / h, space);
    const wheel = wheelLine(
      [px, py].join(" "),
      area,
      shift.direction,
      shift.amount,
    );
    const command = wheel && parseLiveCommand(wheel.line);
    if (!command) return;
    command.observation = {
      tableId: ax.table_id,
      seq: ax.frame_seq,
      pid: ax.target_pid,
      frameGen: meta.frame_gen,
    };
    const moved = this.scrollVerifier(frame, area, shift.direction, signal);
    return {
      stage: "scroll",
      command,
      current: () => {
        const live = this.controlObservation(frame, true);
        return (
          !!live &&
          !signal.aborted &&
          live.meta.cursor.x === x &&
          live.meta.cursor.y === y &&
          live.ax.table_id === ax.table_id &&
          this.windowIdentity("launch") === owner &&
          verifyCandidateBinding(table, live.meta, live.ax).valid
        );
      },
      verified: async (after) => moved(after),
    };
  }

  // A planner may locate the editor but cannot shorten the requested
  // value or substitute the browser address bar for a local destination.
  requestedValue(goal: string) {
    if (/[\r\n]/u.test(goal)) return;
    const operation = spokenOperation(withoutFillers(goal));
    const request = searchRequest(operation);
    const value = valueGoal(
      operation,
      request && searchTerm(request.text),
      request?.web,
    );
    if (value) return { ...value, local: !!request?.local };
  }

  // Even when a tree is incomplete, a native focus reference can impose
  // additional constraints on a proposed write. It never grants authority.
  restrictInput(command: LiveCommand) {
    if (command.observation || command.verb !== "type") return;
    const obs = this.read();
    if (!obs) return;
    const { ax, meta } = obs;
    const focused = single(ax.elements.filter((e) => e.is_focused_editable));
    if (focused && nativeAddress(ax.target_bundle_id, focused)) {
      command.observation = {
        tableId: ax.table_id,
        seq: ax.frame_seq,
        pid: ax.target_pid,
        frameGen: meta.frame_gen,
        inputIndex: focused.n,
      };
    }
  }

  // A planner can nominate a field. Only a new decision bound to the
  // current native editor may replace a deferred input proposal.
  editorAnchor(goal: string, frame: LiveFrame) {
    if (/[\r\n]/u.test(goal)) return;
    const operation = spokenOperation(withoutFillers(goal));
    const lookup = searchRequest(operation);
    if (lookup?.local) return;
    const value = valueGoal(
      operation,
      searchTerm(lookup?.text ?? operation),
      lookup?.web,
    );
    if (!value) return;
    const obs = this.read();
    const table = aligned(obs, frame);
    if (
      !obs ||
      !table ||
      !frame.capturePid ||
      frame.capturePid !== table.binding.capturePid
    )
      return;
    const step = valueStep(value, table, obs.meta.active_display_rect);
    if (!step || step.action === "commit") return;
    return editorIdentity(table);
  }

  // In-memory comparison only. Never append titles or values to model input.
  windowIdentity(
    scope: "window" | "document" | "launch" | "geometry" = "document",
  ): string | undefined {
    const obs = this.read();
    if (!obs || obs.ax.target_pid !== obs.meta.capture_pid) return;
    const win = single(obs.ax.elements.filter((e) => e.role === "AXWindow"));
    if (!win) return;
    const launch = scope === "launch";
    // Used to discard an unsent point and re-observe, never to authorize it.
    const geometry = scope === "geometry";
    if (
      geometry &&
      (obs.ax.truncated ||
        obs.ax.elements.some(
          (e) => e.role === "AXWebArea" || e.is_focused_editable,
        ))
    )
      return;
    const modal = obs.ax.elements.some(
      (e) =>
        e.in_dialog || /^(AXSheet|AXDialog|AXPopover|AXMenu)$/u.test(e.role),
    );
    if (
      (launch || geometry) &&
      (modal ||
        obs.meta.secure_input ||
        !obs.meta.capture_pid ||
        !obs.ax.target_bundle_id ||
        obs.meta.frontmost_bundle_id !== obs.ax.target_bundle_id ||
        (obs.meta.capture_bundle_id &&
          obs.meta.capture_bundle_id !== obs.ax.target_bundle_id) ||
        !win.window_id ||
        !Number.isSafeInteger(win.window_id) ||
        win.window_id < 1)
    )
      return;
    return JSON.stringify([
      obs.ax.target_pid,
      obs.meta.display_id,
      obs.meta.frame_gen,
      obs.meta.frontmost_bundle_id,
      obs.meta.secure_input,
      obs.meta.exclusion_epoch,
      win.window_id,
      ...(launch
        ? []
        : [win.ax_identifier, geometry ? undefined : win.name, win.bounds]),
      ...(scope !== "document"
        ? []
        : [
            obs.ax.elements
              .filter((e) => e.role === "AXWebArea")
              .map((e) => [e.ax_identifier, e.name, e.bounds]),
            modal,
          ]),
    ]);
  }

  private controlObservation(frame: LiveFrame, hintOnly = false) {
    const obs = this.read();
    if (
      !obs ||
      frame.secureInput ||
      obs.meta.secure_input ||
      obs.meta.capture_pid !== frame.capturePid ||
      obs.ax.target_pid !== frame.capturePid ||
      obs.meta.frontmost_bundle_id !== obs.ax.target_bundle_id ||
      obs.meta.display_id !== frame.activeDisplayId ||
      obs.meta.frame_gen !== frame.frameGen ||
      (obs.meta.capture_bundle_id &&
        obs.meta.capture_bundle_id !== obs.ax.target_bundle_id) ||
      (obs.ax.truncated && !hintOnly) ||
      (frame.activeDisplayRect &&
        frame.activeDisplayRect.some(
          (v, i) => v !== obs.meta.active_display_rect[i],
        )) ||
      obs.ax.elements.some(
        (e) =>
          e.in_dialog ||
          e.is_focused_editable ||
          /^(AXSheet|AXDialog|AXPopover|AXMenu)$/u.test(e.role),
      )
    )
      return;
    return obs;
  }

  // An AX snapshot of the *original* image remains useful for identity
  // comparison when capture overtakes the scan. It cannot authorize a key.
  private originalControlWindow(frame: LiveFrame) {
    const obs = this.controlObservation(frame);
    if (
      !obs ||
      !frame.capturePid ||
      obs.ax.frame_seq !== frame.companionSeq ||
      obs.meta.seq < frame.companionSeq
    )
      return;
    return this.controlWindow(frame, obs);
  }

  // A cached window can constrain a subsequent scan. It can never
  // authorize a key, click, display switch or transfer to a different owner.
  controlAnchor(frame: LiveFrame) {
    const exact = this.originalControlWindow(frame);
    if (exact)
      return exact.display === frame.activeDisplayId ? exact.scope : undefined;
    const obs = this.controlObservation(frame, true);
    if (
      !obs ||
      obs.meta.seq < frame.companionSeq ||
      obs.ax.frame_seq > frame.companionSeq ||
      !frame.capturePid
    )
      return;
    const win = single(obs.ax.elements.filter((e) => e.role === "AXWindow"));
    if (
      !win?.window_id ||
      !Number.isSafeInteger(win.window_id) ||
      win.window_id < 1
    )
      return;
    const target = this.controlWindow(frame, obs);
    return target && target.display === frame.activeDisplayId
      ? target.scope
      : undefined;
  }

  controlDiagnostics(frame: LiveFrame) {
    const obs = this.read();
    if (!obs || obs.meta.secure_input || frame.secureInput) return {};
    const windows = obs.ax.elements.filter((e) => e.role === "AXWindow");
    return {
      frameDelta: obs.meta.seq - frame.companionSeq,
      axDelta: obs.ax.frame_seq - frame.companionSeq,
      truncated: obs.ax.truncated,
      windows: windows.length,
      nativeWindow: windows.length === 1 && !!windows[0]?.window_id,
      editing: obs.ax.elements.some((e) => e.is_focused_editable),
      modal: obs.ax.elements.some(
        (e) =>
          e.in_dialog || /^(AXSheet|AXDialog|AXPopover|AXMenu)$/u.test(e.role),
      ),
      ownerMatches:
        obs.ax.target_pid === frame.capturePid &&
        obs.meta.capture_pid === frame.capturePid,
      displayMatches: obs.meta.display_id === frame.activeDisplayId,
      generationMatches: obs.meta.frame_gen === frame.frameGen,
    };
  }

  canRefreshControl(frame: LiveFrame, expected: string): boolean {
    const obs = this.controlObservation(frame, true);
    if (
      !obs ||
      obs.meta.seq <= frame.companionSeq ||
      obs.ax.frame_seq > obs.meta.seq
    )
      return false;
    const target = this.controlWindow(frame, obs);
    return (
      !!target &&
      target.display === frame.activeDisplayId &&
      target.scope === expected
    );
  }

  // Keep only an in-memory identity, never share titles or AX values with
  // the text scorer. A previously focused editable field is not a motion surface.
  async controlScope(frame: LiveFrame, signal: AbortSignal, expected?: string) {
    if (!frame.capturePid || frame.secureInput || !frame.activeDisplayId)
      return;
    // Capture the original native owner before awaiting a scan. Only a
    // fresh matching table may cross the capture boundary, never the hint.
    const initial = expected ?? this.controlAnchor(frame);
    await this.align?.(frame, signal, 240, true);
    if (signal.aborted) return;
    const bound = this.currentControlScope(
      frame,
      expected ?? (this.controlReference(frame, true) ? initial : undefined),
    );
    if (!initial || initial === bound) return bound;
  }

  // Repeat all focus and privacy checks after synchronous command listeners.
  // An editable field can gain focus without changing the window identity.
  currentControlScope(frame: LiveFrame, expected?: string) {
    const obs = this.controlObservation(frame);
    if (!obs || !frame.capturePid || !frame.activeDisplayId) return;
    // Geometry still needs an exact observation. A native window from the
    // requested scan remains identifiable across any number of newer frames
    // inside the capture budget. The actuator rechecks its AX reference.
    if (
      obs.meta.seq < frame.companionSeq ||
      obs.ax.frame_seq > obs.meta.seq ||
      obs.ax.frame_seq < frame.companionSeq
    )
      return;
    if (
      !expected &&
      (obs.ax.frame_seq !== frame.companionSeq ||
        (obs.meta.seq !== frame.companionSeq &&
          !this.controlReference(frame, true)))
    )
      return;
    const target = this.controlWindow(frame, obs);
    if (!target || target.display !== frame.activeDisplayId) return;
    return !expected || target.scope === expected ? target.scope : undefined;
  }

  controlReference(frame: LiveFrame, requireStableId = false) {
    const obs = this.controlObservation(frame);
    if (
      !obs ||
      obs.ax.frame_seq < frame.companionSeq ||
      obs.ax.frame_seq > obs.meta.seq
    )
      return;
    const win = single(obs.ax.elements.filter((e) => e.role === "AXWindow"));
    if (
      !win ||
      (requireStableId &&
        (!win.window_id ||
          !Number.isSafeInteger(win.window_id) ||
          win.window_id < 1))
    )
      return;
    return { table_id: obs.ax.table_id, index: win.n };
  }

  // The pointer can be on a different monitor from the focused window.
  // An AX PID alone is not evidence that the image contains the owner.
  controlDestination(frame: LiveFrame) {
    const target = this.originalControlWindow(frame);
    if (target && target.display !== frame.activeDisplayId) return target;
  }

  private controlWindow(frame: LiveFrame, obs: Observation) {
    const window = single(obs.ax.elements.filter((e) => e.role === "AXWindow"));
    if (!window) return;
    const rect = frame.activeDisplayRect ?? obs.meta.active_display_rect;
    let display = frame.activeDisplayId;
    if (rect && !inside(window.bounds, rect)) {
      const destination = single(
        (frame.displays ?? []).filter(
          (d) => d.rect && inside(window.bounds, d.rect),
        ),
      );
      if (!destination || destination.display_id === display) return;
      display = destination.display_id;
    }
    if (!display) return;
    const identity = JSON.stringify([
      display,
      frame.capturePid,
      obs.ax.target_bundle_id,
      obs.meta.exclusion_epoch,
      window.window_id ?? [window.ax_identifier, window.name, window.bounds],
      ...obs.ax.elements
        .filter((e) => e.role === "AXWebArea")
        .map((e) => [e.ax_identifier, e.name, e.bounds]),
    ]);
    return { display, scope: identity };
  }

  // A point predicted on a view toolbar must belong to that window, even
  // when the planner emitted it after an app switch, or AX is incomplete.
  windowGuard(frame: LiveFrame, space: ResolvedCoordinateSpace) {
    const initial = this.read();
    const owner = initial?.ax.elements.filter((e) => e.role === "AXWindow");
    const window = owner && single(owner);
    return (x: number, y: number) => {
      const now = this.read();
      if (
        !window ||
        !initial ||
        !now ||
        frame.secureInput ||
        now.meta.secure_input ||
        initial.meta.seq !== frame.companionSeq ||
        initial.meta.frame_gen !== frame.frameGen ||
        now.meta.frame_gen !== frame.frameGen ||
        initial.ax.frame_seq !== frame.companionSeq ||
        initial.ax.truncated ||
        initial.ax.elements.some((e) => e.in_dialog) ||
        initial.ax.target_bundle_id !== initial.meta.frontmost_bundle_id ||
        now.ax.target_bundle_id !== initial.ax.target_bundle_id ||
        now.meta.frontmost_bundle_id !== initial.ax.target_bundle_id ||
        initial.meta.display_id !== frame.activeDisplayId ||
        initial.ax.target_pid !== frame.capturePid ||
        (frame.activeDisplayRect &&
          frame.activeDisplayRect.some(
            (v, i) => v !== now.meta.active_display_rect[i],
          )) ||
        initial.meta.capture_pid !== frame.capturePid ||
        now.meta.capture_pid !== frame.capturePid ||
        now.meta.display_id !== frame.activeDisplayId ||
        now.ax.target_pid !== frame.capturePid ||
        now.ax.frame_seq !== now.meta.seq ||
        now.ax.truncated ||
        now.ax.elements.some((e) => e.in_dialog)
      )
        return false;
      const current = single(
        now.ax.elements.filter((e) => e.role === "AXWindow"),
      );
      if (
        !current ||
        current.name !== window.name ||
        current.ax_identifier !== window.ax_identifier ||
        current.bounds.some((v, i) => v !== window.bounds[i])
      )
        return false;
      const w = space === "norm1000" ? 1000 : frame.width,
        h = space === "norm1000" ? 1000 : frame.height;
      const hit = fromImage([x / w, y / h, 1 / w, 1 / h], initial.meta, frame);
      return !!hit && inside(hit, current.bounds);
    };
  }

  permitsLaunch(frame: LiveFrame) {
    const obs = this.read();
    return (
      !frame.secureInput &&
      (!obs ||
        (!obs.meta.secure_input &&
          obs.meta.capture_pid === frame.capturePid &&
          obs.meta.frame_gen === frame.frameGen &&
          !obs.ax.elements.some((e) => e.in_dialog)))
    );
  }

  // Diagnostics for fallbacks. Never log window titles, labels, queries or coordinates.
  observationStatus(frame: LiveFrame | undefined) {
    if (!frame || frame.secureInput) return "unavailable";
    const latest = this.read();
    if (!latest || latest.meta.secure_input) return "unavailable";
    if (
      latest.meta.seq !== frame.companionSeq ||
      latest.ax.frame_seq !== frame.companionSeq
    )
      return latest.meta.seq !== frame.companionSeq
        ? "newer_capture"
        : "ax_pending";
    if (latest.ax.truncated) return "incomplete";
    if (latest.ax.elements.some((e) => e.in_dialog)) return "dialog";
    if (!latest.ax.elements.length) return "empty";
    return "present";
  }

  // Resolve only the first navigation operation. This is never a new user
  // task: Fast and Slow retain the entire instruction and the action history.
  async routeActivation(
    goal: string,
    signal: AbortSignal,
  ): Promise<ActivationRoute | undefined> {
    if (signal.aborted || goal.length > 120 || /[\r\n]/u.test(goal)) return;
    const text = navigationText(spokenOperation(withoutFillers(goal)));
    const clauses = text.split(/\s*,?\s*(?:然后|接着|\bthen\b)\s*/iu);
    const first = clauses[0]!;
    const compound = clauses.length === 2;
    if (
      clauses.length > 2 ||
      clauses.some(
        (c) =>
          !c ||
          excluded.test(c) ||
          /购买|转账|支付|退出|移除|清空|重置|改为|换成|算啦|要是|除非|或是|(?:吗|呢)$|\b(?:buy|purchase|reset|erase|remove|quit|instead|unless)\b/iu.test(
            c,
          ),
      )
    )
      return;
    if (
      compound &&
      (/["'「」“”‘’]/u.test(text) ||
        directRequest(clauses[1]!)?.effect !== "activate")
    )
      return;
    const direct = directRequest(first);
    if (direct?.effect === "mark") return;
    // A short verb can consume only the start of a longer operation ("点到").
    // Such a parse must not turn the preposition into part of the label.
    if (!compound && direct && !/^(?:点到|click on )/u.test(first))
      return { goal, compound, via: "local" };
    const cue = activationCue(first);
    if (!cue) return;
    const accepted = await this.#acceptEffect(
      cue.masked,
      signal,
      "activate",
      "判断最后要求的动作。用户可能在纠正助手，仍以用户最后说的动作为准。目标名称已替换。",
      {
        activate: "点击目标、选择标签或进入链接",
        mark: "只标记位置",
        wait: "否定、撤回或还没说完",
        plan: "其他或不确定",
      },
    );
    if (signal.aborted) return;
    return { goal: cue.goal, compound, via: accepted ? "jev" : "visual" };
  }

  // A visual proposal belongs to a window and display. OCR is optional
  // evidence about the image Fast sees, never authority to dispatch input.
  async fastHint(
    goal: string,
    frame: LiveFrame,
    space: ResolvedCoordinateSpace,
    signal: AbortSignal,
  ): Promise<
    { text: string; accepts?: (x: number, y: number) => boolean } | undefined
  > {
    if (signal.aborted || frame.secureInput || /[\r\n]/u.test(goal)) return;
    goal = spokenOperation(withoutFillers(goal));
    const text = navigationText(goal);
    const snapshot = this.read();
    if (snapshot?.meta.secure_input || excluded.test(text)) return;
    const lookup = searchRequest(goal);
    if (lookup?.local && searchTerm(text))
      return {
        text: "Stay inside the current page or application. Use its own search control, preserve the entire query, submit once and verify visible results. Never switch to the address bar, a new tab or an external provider.",
      };
    if (lookup?.web && searchTerm(text)) {
      return {
        text: "Explicit web search. Preserve the user's query exactly. If a trusted provider is visible, open its verified HTTPS search URL with the encoded query. Otherwise bring the browser forward, open a new tab and verify address-bar focus before entering and submitting the query via the browser's default search. Never type in the current page or invent a host. Verify results before done.",
      };
    }
    const req = directRequest(text);
    const label =
      req?.effect === "activate" &&
      !req.side &&
      !req.scope &&
      frame.frontmostApp &&
      isBrowser(frame.frontmostApp) &&
      !gridIndex(req.name) &&
      req.name.length >= 2 &&
      req.name.length <= 64
        ? req.name
        : undefined;
    if (!snapshot) return;
    const { meta } = snapshot;
    const owner = this.windowIdentity("window");
    const current = () => {
      const live = this.read()?.meta;
      return (
        !signal.aborted &&
        !!live &&
        !live.secure_input &&
        live.display_id === frame.activeDisplayId &&
        live.frame_gen === frame.frameGen &&
        live.capture_pid === meta.capture_pid &&
        (frame.capturePid === undefined ||
          frame.capturePid === live.capture_pid) &&
        live.frontmost_bundle_id === meta.frontmost_bundle_id &&
        (!owner || this.windowIdentity("window") === owner) &&
        matchesDisplay(live, frame)
      );
    };
    if (searchTerm(text) && current())
      return {
        text: "For a web search, if you can identify the search provider on screen, use one open_url to its HTTPS search endpoint with the exact requested query URL-encoded. Do not navigate to an unverified host. Typing without submitting is not a completed search.",
      };
    if (!label) return;
    const w = space === "norm1000" ? 1000 : frame.width;
    const h = space === "norm1000" ? 1000 : frame.height;
    const window = owner
      ? single(snapshot.ax.elements.filter((e) => e.role === "AXWindow"))
      : undefined;
    const inWindow = (x: number, y: number) => {
      if (!current()) return false;
      const hit = fromImage([x / w, y / h, 1 / w, 1 / h], meta, frame);
      return !!hit && (!window || inside(hit, window.bounds));
    };
    const visual = {
      text: "Locate the requested control visually. For a list entry, target its clickable heading, thumbnail or button, avoiding plain descriptions and whitespace. If ambiguous, inspect the page or ask for clarification.",
      accepts: inWindow,
    };
    if (!this.lookup || !current()) return visual;
    try {
      const budget = AbortSignal.any([signal, AbortSignal.timeout(1100)]);
      const matches = await this.lookup(frame, label, budget, "label");
      if (signal.aborted) return;
      if (budget.aborted || !current() || matches.length !== 1) return visual;
      const b = matches[0]!;
      const bounds = fromImage(b, meta, frame);
      if (!bounds || (window && !inside(bounds, window.bounds))) return visual;
      const x = (b[0] + b[2] / 2) * w,
        y = (b[1] + b[3] / 2) * h;
      return {
        text:
          "The requested text is centered at " +
          Math.round(x) +
          " " +
          Math.round(y) +
          " in this image. Verify it is the requested clickable control before acting. Do not reuse old coordinates.",
        accepts: (px, py) => {
          if (!inWindow(px, py)) return false;
          // The proposal and this unique label refer to the same input
          // image, even as capture continues. Allow space around the text
          // for button padding, but reject points on a different row.
          const padding = (b[3] * h) / 2;
          return (
            Math.abs(px - x) <= (b[2] * w) / 2 + padding &&
            Math.abs(py - y) <= (b[3] * h) / 2 + padding
          );
        },
      };
    } catch {
      return signal.aborted ? undefined : visual;
    }
  }

  // No speech fragments or coordinates go to the helper during speculation.
  // An empty goal requests only a prefix prefill, never an action.
  async preparePartial(
    partial: string,
    frame: LiveFrame | undefined,
    signal: AbortSignal,
  ): Promise<boolean> {
    const text = navigationText(partial);
    // A spoken correction may arrive as a partial first. Warm local AX,
    // but wait for the final before classifying it or proposing a click.
    const spokenTarget =
      text.length <= 120 &&
      !isNavigationRequest(text) &&
      !!activationCue(text.split(/[,，]|然后|接着|\bthen\b/iu, 1)[0]!);
    // Start gathering evidence while the user is still speaking. No input,
    // request text, or screen data is sent to the scoring endpoint here.
    if (
      frame &&
      !frame.secureInput &&
      !signal.aborted &&
      (spokenTarget ||
        directRequest(text) ||
        searchTerm(text) ||
        isNavigationRequest(text))
    )
      void this.align?.(frame, signal, 80).catch(() => undefined);
    if (/^(?:重新)?(?:搜索|搜一下|搜一搜|search)(?:一下)?$/iu.test(text))
      return true;
    if (
      spokenTarget ||
      directRequest(text)?.effect === "mark" ||
      searchTerm(text) ||
      (frame && browserDestination(text, frame))
    )
      return true;
    if (!isNavigationRequest(text)) return false;
    if (
      !frame ||
      signal.aborted ||
      excluded.test(text) ||
      !this.score ||
      scroll(text)
    )
      return true;
    const obs = this.read();
    const table = aligned(obs, frame, text);
    if (!table || !obs) return true;
    const calendar = obs.ax.target_bundle_id === "com.apple.iCal";
    const choices: Choice[] = /(滚|翻|滑|scroll|page)/iu.test(text)
      ? directions.map((direction) => ({ direction }))
      : navigationChoices(
          buttons(table, calendar),
          text,
          calendar,
          viewRequest(partial),
        );
    if (choices.length && choices.length <= MAX_ACTIONS) {
      try {
        await this.score(
          question("", choices, calendar),
          AbortSignal.any([signal, AbortSignal.timeout(180)]),
        );
      } catch {
        /* optional prefill */
      }
    }
    return true;
  }

  // The same effect limit also applies to later visual and planner retries.
  annotationOnly(goal: string) {
    const text = navigationText(goal);
    if (/[;；,，]|然后|接着|再|同时|之后|并|\b(?:and|then)\b/iu.test(text))
      return false;
    return directRequest(text)?.effect === "mark";
  }

  // Scoring can veto a grounded activation. It cannot invent an object or
  // grant a non-actionable object click authority.
  async #classifyEffect(
    masked: string,
    signal: AbortSignal,
    effect: "activate" | "mark" = "mark",
  ) {
    const criteria: Record<string, string> =
      effect === "activate"
        ? {
            activate: "进入或查看目标页面，前往这个位置，点击链接或选择标签",
            defer: "否定、仅标注、取消或其他任务",
          }
        : {
            mark: "只在屏幕上指出或标注一个已有对象的位置，不操作它",
            activate: "实际点击一个控件或切换标签页",
            scroll: "滚动页面",
            defer: "否定、撤回、提问内容、多个步骤、其它或不确定",
          };
    const instructions =
      effect === "activate"
        ? "判断最后的请求。已有唯一匹配的可操作控件。请选择用户的意图。"
        : "选择用户要求的效果。只指示位置时不操作对象。";
    return this.#acceptEffect(masked, signal, effect, instructions, criteria);
  }

  async #acceptEffect(
    masked: string,
    signal: AbortSignal,
    effect: "activate" | "mark",
    instructions: string,
    criteria: Record<string, string>,
  ) {
    if (!this.score || signal.aborted) return false;
    try {
      const budget = AbortSignal.any([signal, AbortSignal.timeout(450)]);
      const result = await this.score(
        { state: { app: "当前窗口", goal: masked }, instructions, criteria },
        budget,
      );
      return (
        !budget.aborted &&
        result.choice === effect &&
        validDistribution(criteria, result.probabilities) &&
        result.probabilities[effect]! >= (effect === "mark" ? 0.8 : 0.9)
      );
    } catch {
      return false;
    }
  }

  async plan(
    goal: string,
    frame: LiveFrame | undefined,
    space: ResolvedCoordinateSpace,
    signal: AbortSignal,
  ): Promise<CascadeProposal | undefined> {
    if (!frame || signal.aborted || frame.secureInput) return;
    if (/[\r\n]/u.test(goal)) return;
    const plain = withoutFillers(goal);
    const operation = spokenOperation(plain);
    if (operation !== plain) goal = operation;
    const text = navigationText(goal);
    const instant = searchRequest(goal)
      ? undefined
      : matchStandaloneInstantCommand(goal, "macos");
    if (!text || text.length > 96 || /[\r\n]/u.test(goal)) return;
    const indirect =
      /^((?:带我去|带我到|我想进入|我想切换到|帮我进入|进入|take me to |go to )\s*)(.+?)(\s*看看)?$/u.exec(
        text,
      );
    const request = directRequest(indirect ? "点击" + indirect[2]! : text);
    const style = viewRequest(goal);
    const navigationEligible =
      (isNavigationRequest(text) || !!style) && !excluded.test(text);
    if (
      instant?.verb !== "open_app" &&
      /[;；。]|不要|取消|算了|先别|别再|改成|然后|接着|同时|如果|直到|两次|双击|右键|\b(?:and|then|until|if|stop|cancel|don't|not|never|twice|double)\b/iu.test(
        text,
      )
    )
      return;
    const shift = scroll(text);
    // Only a grounded request gets the longer native scan budget. Ordinary
    // conversation and complex plans must not wait for a slow browser tree.
    await this.align?.(
      frame,
      signal,
      !shift && (request || searchTerm(text) || indirect || navigationEligible)
        ? 240
        : 80,
    );
    if (signal.aborted) return;
    const obs = this.read();
    if (!obs) return;
    const table = aligned(obs, frame, request?.name ?? style ?? text);
    if (shift && (!table || !region(table)))
      return this.pointerScroll(frame, space, shift, signal);
    if (!table) return;
    const current = () => {
      const live = this.read();
      return (
        !signal.aborted &&
        live?.ax.table_id === table.binding.tableId &&
        !live.ax.truncated &&
        !live.ax.elements.some((e) => e.in_dialog) &&
        verifyCandidateBinding(table, live.meta, live.ax).valid
      );
    };

    const lookup = searchRequest(goal);
    const destination = lookup?.local
      ? undefined
      : browserDestination(text, frame);
    if (destination) {
      const { display_id: display, app } = destination;
      const target = frame.displays?.find((d) => d.display_id === display);
      const windows = obs.ax.elements.filter((e) => e.role === "AXWindow");
      const focused = normal(frame.frontmostApp ?? "") === normal(app);
      // A macOS peek only changes capture. It does not transfer focus or
      // change which app owns the AX tree. Activate a visible browser through
      // the existing launcher, which aligns capture to its window on macOS.
      const onOtherDisplay =
        !focused ||
        (target?.rect &&
          windows.length > 0 &&
          windows.every((w) => inside(w.bounds, target.rect!)));
      if (
        onOtherDisplay &&
        current() &&
        obs.meta.other_display_windows?.some(
          (w) => w.display_id === display && w.app === app,
        )
      ) {
        const command = parseLiveCommand(
          focused
            ? "switch_display " + String(display)
            : "open_app " + JSON.stringify(app),
        );
        if (!command) return;
        if (!focused) {
          command.observation = {
            tableId: obs.ax.table_id,
            seq: obs.meta.seq,
            pid: obs.ax.target_pid,
            frameGen: obs.meta.frame_gen,
            destinationDisplay: display,
          };
        }
        return {
          stage: focused ? "peek" : "activate-browser",
          command,
          current,
          verified: async (after) =>
            !signal.aborted &&
            !after.secureInput &&
            after.companionSeq > frame.companionSeq &&
            after.activeDisplayId === display &&
            normal(after.frontmostApp ?? "") === normal(app),
        };
      }
    }

    const freshTable = async (after: LiveFrame) => {
      if (
        signal.aborted ||
        after.companionSeq <= frame.companionSeq ||
        after.frameGen !== frame.frameGen
      )
        return;
      await this.align?.(after, signal, 240);
      const live = this.read();
      if (
        signal.aborted ||
        !live ||
        live.meta.display_id !== obs.meta.display_id ||
        live.ax.target_pid !== obs.ax.target_pid ||
        live.ax.target_bundle_id !== obs.ax.target_bundle_id
      )
        return;
      return aligned(live, after, request?.name ?? style ?? text);
    };
    const query = searchTerm(lookup?.text ?? operation);
    const surface = query && searchSurface(table);
    if (query && surface) {
      if (!current() || normal(surface.field.value ?? "") === normal(query))
        return;
      const url = new URL(
        "https://" + surface.engine.host + surface.engine.path,
      );
      url.searchParams.set("q", query);
      const command = parseLiveCommand("open_url " + JSON.stringify(url.href));
      if (!command) return;
      command.observation = {
        tableId: obs.ax.table_id,
        seq: obs.meta.seq,
        pid: obs.ax.target_pid,
        frameGen: obs.meta.frame_gen,
      };
      return {
        stage: "search",
        requiresVisibleChange: true,
        command,
        current,
        verified: async (after) => {
          const fresh = await freshTable(after);
          const next = fresh && searchSurface(fresh);
          return (
            !!fresh &&
            !!next &&
            sameWindow(table, fresh, surface.owner.n) &&
            next.owner.n === surface.owner.n &&
            next.engine.host === surface.engine.host &&
            normal(next.field.value ?? "") === normal(query)
          );
        },
      };
    }

    // An explicitly local target cannot be replaced by a browser address bar.
    if (lookup?.local) return;
    const value = valueGoal(operation, query, lookup?.web);
    if (value && current()) {
      const action = valueStep(value, table, obs.meta.active_display_rect);
      if (!action) return;
      const command = parseLiveCommand(action.line);
      if (
        !command ||
        (action.action === "insert" && command.args.text !== value.value)
      )
        return;
      command.observation = {
        tableId: obs.ax.table_id,
        seq: obs.meta.seq,
        pid: obs.ax.target_pid,
        frameGen: obs.meta.frame_gen,
        inputIndex: action.inputIndex,
      };
      return {
        stage: action.action,
        command,
        current,
        continues: action.continues,
        verified: async (after) => {
          const fresh = await freshTable(after);
          return !!fresh && action.verified(fresh);
        },
      };
    }
    if (query) return;
    if (indirect && (excluded.test(text) || !request)) return;
    if (instant?.verb === "open_app" && !request) {
      // LiveLoop already handles a successful standalone app launch.
      return {
        stage: "instant",
        command: instant,
        current,
        verified: async () => false,
      };
    }

    const calendar = obs.ax.target_bundle_id === "com.apple.iCal";
    const controls = buttons(table, calendar);
    const pane = region(table);
    const scene = screenObjects(table, obs.meta);
    const clarify = (question: string): CascadeProposal | undefined => {
      const command = parseLiveCommand("say " + JSON.stringify(question));
      return command && current()
        ? { stage: "clarify", command, current, verified: async () => false }
        : undefined;
    };
    // Scope narrows the object set before uniqueness is tested. Never
    // reinterpret a system bar hit as belonging to a named application.
    const candidates = () =>
      objectsInScope(
        scene.list,
        table.sanitizedAx.elements,
        request?.scope,
        obs.meta.frontmost_app ?? frame.frontmostApp ?? "",
      );
    const grid =
      request?.effect === "activate" && !request.side && !request.scope
        ? gridIndex(request.name)
        : undefined;
    let obj = grid
      ? imageTile(candidates(), grid)
      : request
        ? resolveObject(candidates(), request)
        : undefined;
    if (grid && !obj && scene.list.some((o) => o.element?.role === "AXImage"))
      return clarify("无法唯一确定这行的图片，请指明目标。");
    let scored = false;
    if (
      !obj &&
      request?.effect === "mark" &&
      this.lookup &&
      !scene.list.some((o) => o.label === request.name)
    ) {
      try {
        const budget = AbortSignal.any([signal, AbortSignal.timeout(1100)]);
        const hits = await this.lookup(frame, request.name, budget);
        if (!current() || budget.aborted) return;
        for (const hit of hits) {
          const bounds = fromImage(hit, obs.meta, frame);
          if (bounds) scene.add(request.name, bounds);
        }
        obj = resolveObject(candidates(), request);
      } catch {
        return;
      }
    }
    if (request && !obj && scene.list.some((o) => o.label === request.name)) {
      if (request.scope)
        return clarify("没有在指定窗口中确认目标，请指明所在区域。");
      return clarify("目标的位置不明确，请告诉我是哪个位置。");
    }
    if (!obj && request?.effect !== "activate" && !shift && !request?.scope) {
      const masked = maskedReference(text, scene.list);
      if (masked) {
        if (!(await this.#classifyEffect(masked.utterance, signal))) return;
        obj = masked.object;
        scored = true;
      }
    }
    if (obj && (scored || request?.effect === "mark")) {
      const command = markObject(obj, obs.meta, frame, space);
      if (!command || !current()) return;
      command.observation = {
        tableId: obs.ax.table_id,
        seq: obs.meta.seq,
        pid: obs.ax.target_pid,
        frameGen: obs.meta.frame_gen,
      };
      return {
        stage: scored
          ? "jev-mark"
          : obj.source === "ax"
            ? "mark-ax"
            : "mark-ocr",
        command,
        current,
        verified: async () => false,
      };
    }
    if (
      obj?.source === "ocr" &&
      request?.effect === "activate" &&
      obs.meta.visual_labels?.some(
        (v) => normal(v.text) === obj.label && v.ax_actionable !== true,
      )
    ) {
      return clarify("只看到文字，暂时无法确认可点击的控件。");
    }
    // Only grounded controls may grant an activation. Never press an OCR box.
    let selected: ScreenObject | undefined;
    if (
      obj?.canSelect &&
      request?.effect === "activate" &&
      !excluded.test(text.replace(/^打开/u, "")) &&
      !/(?:购买|转账|支付|退出|移除|清空|重置|buy|purchase|reset|erase|remove|sign out|quit)/iu.test(
        obj.label,
      )
    )
      selected = obj;
    if (indirect) {
      if (
        !selected ||
        !(await this.#classifyEffect(
          indirect[1]! + "【目标】" + (indirect[3] ?? ""),
          signal,
          "activate",
        ))
      )
        return;
      scored = true;
    }
    if (!selected && (!navigationEligible || request?.effect === "mark"))
      return;
    if (!selected && (request?.side || request?.scope)) return;
    const target = request?.effect === "activate" ? request.name : undefined;
    const requested = canonical(target ?? style ?? "", calendar);
    if (
      selected &&
      requested &&
      !request?.side &&
      !request?.scope &&
      controls.some(
        (c) => c.name === requested && c.element.n !== selected?.element?.n,
      )
    )
      return clarify("存在多个匹配项，请指明目标位置。");
    let pick: Choice | undefined;
    if (selected?.element)
      pick = { button: { name: selected.label, element: selected.element } };
    else if (shift && pane) pick = { direction: shift.direction };
    else if (requested) {
      const exact = single(controls.filter((c) => c.name === requested));
      if (!exact) return;
      pick = { button: exact };
    } else {
      // Missing literal targets (especially dates, images or custom controls)
      // require the full visual path. Never substitute the nearest button.
      if (
        !this.score ||
        shift ||
        (target && !style) ||
        /[0-9]|滚到|滑到|翻到|第|到底|顶部|底部|到头|\b(?:top|bottom|to the end)\b/iu.test(
          text,
        )
      )
        return;
      // A clear unit can veto a mismatch even when the full expression is
      // a paraphrase. A classifier may abstain but cannot invent a missing unit.
      const unit =
        style &&
        canonical(
          style
            .replace(/(?:日历|视图|模式|形式|排列|显示|view|calendar)$/iu, "")
            .trim(),
          calendar,
        );
      if (unit && !single(controls.filter((c) => c.name === unit))) return;
      const choices: Choice[] = [];
      if (pane && /(滚|翻|滑|scroll|page)/iu.test(text)) {
        if (
          !/(上|下|前|后|左|右|回|up|down|back|forward|left|right)/iu.test(text)
        )
          return;
        choices.push(...directions.map((direction) => ({ direction })));
      } else if (!/(滚|翻|滑|scroll)/iu.test(text)) {
        choices.push(...navigationChoices(controls, text, calendar, style));
      }
      if (!choices.length || choices.length > MAX_ACTIONS) return;
      const budget = AbortSignal.any([
        signal,
        AbortSignal.timeout(style || choices.length > 7 ? 820 : 500),
      ]);
      try {
        pick = await choose(
          this.score,
          question(style ? "切换到" + style : text, choices, calendar),
          choices,
          budget,
        );
        if (!pick || !current()) return;
        if ("button" in pick) {
          if (unit && unit !== pick.button.name) return;
          const reordered = deterministicCandidatePermutation(
            choices.length,
            table.binding.tableId,
          ).map((i) => choices[i]!);
          if (
            choices.length < 2 ||
            (await choose(
              this.score,
              question(style ? "切换到" + style : text, reordered, calendar),
              reordered,
              budget,
            )) !== pick
          )
            return;
        }
      } catch {
        return;
      }
      scored = true;
    }
    if (!current()) return;
    const button = "button" in pick ? pick.button : undefined;
    const el = button?.element ?? pane;
    if (!el) return;
    const windows = table.sanitizedAx.elements.filter(
      (e) => e.role === "AXWindow",
    );
    const multiDisplay =
      (frame.displays?.length ?? 0) > 1 || obs.meta.displays.length > 1;
    if (
      (multiDisplay || windows.length) &&
      windows.filter((w) => inside(el.bounds, w.bounds)).length !== 1
    )
      return;
    const coords = point(el, obs.meta, frame, space);
    if (!coords) return;
    let line = "click " + coords;
    let check: (after: AxCandidateTable) => boolean;
    let moved: ((after: LiveFrame) => boolean) | undefined;
    if ("direction" in pick) {
      const d = pick.direction;
      const wheel = wheelLine(coords, el, d, shift?.amount ?? 0.25);
      if (!wheel) return;
      const { horizontal, sign } = wheel;
      line = wheel.line;
      const before = offset(table, horizontal);
      if (shift && before === undefined && frame.capturePid)
        moved = this.scrollVerifier(frame, el, d, signal);
      check = (after) => {
        const next = offset(after, horizontal);
        const area = region(after);
        return (
          !!area &&
          area.bounds.every((v, i) => v === el.bounds[i]) &&
          before !== undefined &&
          next !== undefined &&
          (next - before) * sign > 0
        );
      };
    } else {
      const name = pick.button.name;
      check = (after) => {
        const next = selected
          ? single(
              after.sanitizedAx.elements.filter(
                (c) =>
                  c.role === el.role &&
                  normal(c.name) === name &&
                  c.bounds.every((v, i) => Math.abs(v - el.bounds[i]!) <= 2),
              ),
            )
          : single(buttons(after, calendar).filter((c) => c.name === name))
              ?.element;
        return (
          !!next &&
          next.role === el.role &&
          next.ax_identifier === el.ax_identifier &&
          next.bounds.every((v, i) => Math.abs(v - el.bounds[i]!) <= 2) &&
          (el.role === "AXRadioButton" || el.role === "AXTab") &&
          (el.value === "0" || el.value === "false") &&
          (next.value === "1" || next.value === "true")
        );
      };
    }
    const command = parseLiveCommand(line);
    if (!command) return;
    command.observation = {
      tableId: obs.ax.table_id,
      seq: obs.meta.seq,
      pid: obs.ax.target_pid,
      frameGen: obs.meta.frame_gen,
      index: button?.element.n,
    };
    return {
      selection:
        !!button &&
        ["AXTab", "AXRadioButton"].includes(el.role) &&
        el.value !== undefined,
      satisfied:
        !!button &&
        ["AXTab", "AXRadioButton"].includes(el.role) &&
        (el.value === "1" || el.value === "true"),
      requiresVisibleChange: el.role === "AXLink" || el.role === "AXImage",
      stage: button
        ? scored
          ? "jev-ax"
          : "ax"
        : scored
          ? "jev-scroll"
          : "scroll",
      command,
      current,
      verified: async (after) => {
        if (moved) return moved(after);
        const fresh = await freshTable(after);
        if (!fresh) return false;
        if (
          selected?.window !== undefined &&
          (el.role === "AXLink" || el.role === "AXImage" || searchField(el))
        ) {
          const owner = selected.window;
          if (!sameWindow(table, fresh, owner)) return false;
          const matched = (t: AxCandidateTable) => {
            const nodes = t.sanitizedAx.elements;
            const win = nodes.find(
              (e) => e.role === "AXWindow" && e.n === owner,
            );
            if (!win) return false;
            return nodes.some(
              (e) =>
                inside(e.bounds, win.bounds) &&
                (searchField(el)
                  ? e.n === el.n && searchField(e) && !!e.is_focused_editable
                  : (e.role === "AXHeading" ||
                      e.role === "AXWebArea" ||
                      e.role === "AXWindow") &&
                    normal(e.name) === selected.label),
            );
          };
          return !matched(table) && matched(fresh);
        }
        if (fresh.binding.windowIdentity !== table.binding.windowIdentity)
          return false;
        return check(fresh);
      },
    };
  }
}
