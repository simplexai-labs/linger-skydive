import { matchStandaloneInstantCommand } from "./grammar.js";
import type { ChatMessage, LiveModel } from "./types.js";
import { validDistribution, type JevScorer } from "./decision-cascade.js";

export const axes = ["up", "down", "left", "right"] as const;
export type Direction = (typeof axes)[number];
type Intent =
  | { kind: "directed" | "resume" | "auto" | "ignore" | "stop" }
  | { kind: "strategy"; text: string }
  | { kind: "handoff"; cue: string }
  | { kind: "choose"; manual: boolean }
  | {
      kind: "semantic";
      cue: string;
      allowAuto: boolean;
      allowChoice: boolean;
      axis?: Direction;
      entry?: boolean;
      app?: string;
    }
  | { kind: "layout"; keys: string; auto: boolean }
  | {
      kind: "move";
      directions: Direction[];
      keys?: string;
      auto?: boolean;
      sustained: boolean;
      ms: number;
    }
  | { kind: "key"; key: string; ms: number };

export const direction = (name: string): Direction | undefined =>
  axes.find((v, i) => v === name || "上下左右"[i] === name);

// Parse explicit control requests only. A quoted key, a negation or words like
// "move the window left" must not acquire keyboard authority.
export function controlIntent(raw: string, active = false): Intent | undefined {
  if (raw.length > 160 || /[\r\n]/u.test(raw)) return;
  const text = raw
    .normalize("NFKC")
    .trim()
    .toLowerCase()
    .replace(/[。！!.]+$/u, "")
    .replace(/^(?:(?:哦|好的?|呃|啊|然后|请|帮我|你帮我|可以)[,， ]*)+/u, "");
  if (active && !text && raw.trim()) return { kind: "ignore" };
  if (
    active &&
    /^(?:停+|停下|别动了?|暂停|停止|取消|算了|不用了|我来|让我来|我接管|我自己来|stop|pause)$/u.test(
      text,
    )
  )
    return { kind: "stop" };
  if (
    /^(?:(?:你)?(?:听我指挥|听我指令|让我指挥|切换到指挥模式)[,，。 ]*)+$|^follow my lead$/u.test(
      text,
    )
  )
    return { kind: "directed" };
  if (
    /^(?:你)?(?:(?:继续|接着|恢复)(?:自己|自主|自动)(?:操作|控制|玩|执行|移动)?|(?:继续|接着)(?:玩|自主操作|自主控制))(?:吧|下去)?$|^resume autonomous control$/u.test(
      text,
    )
  )
    return { kind: "resume" };
  if (
    /^(?:(?:你)?(?:直接)?开始玩(?:吧|游戏)?|take over|play on your own|autonomous control)$/u.test(
      text,
    )
  )
    return { kind: "auto" };
  if (active && /^(?:优先|尽量|目标是|prefer ).{1,60}$/u.test(text))
    return { kind: "strategy", text };
  if (
    active &&
    /^(?:嗯+|哦+|啊+|好的|好吧|对|谢谢|可以|不错|好|ok|okay|yeah|nice)$/u.test(
      text,
    )
  )
    return { kind: "ignore" };
  // Only whole clauses made of delegation, manner and an intransitive
  // activity are eligible. Never send the transcript, a name, or an object
  // ("choose an item", "move the window") to the authority scorer.
  const delegation =
    /^(?:你)?(自己|自主|自动)(?:开始)?(主动|直接|自由|灵活|随意|慢慢|来回|持续|开着)(?:地|的)?(移动|走位|走动|操作|控制|玩|行驶|前进)(?:吧|起来|下去)?$/u.exec(
      text,
    );
  if (delegation)
    return {
      kind: "handoff",
      cue: "你" + delegation[1]! + delegation[2]! + delegation[3]!,
    };
  const key =
    /^(?:按住|长按|hold )\s*([a-z0-9]|space|up|down|left|right)(?:键)?(?:\s*(\d(?:\.\d+)?)\s*(?:秒|s))?$/u.exec(
      text,
    );
  if (key)
    return {
      kind: "key",
      key: key[1]!,
      ms: Math.min(
        2000,
        Math.max(80, Math.round(Number(key[2] ?? 0.55) * 1000)),
      ),
    };
  const prefix = /^(?:按|用|使用)\s*([a-z]{4})(?:键)?[,， ]*/u.exec(text);
  const keys = prefix?.[1];
  if (keys && new Set(keys).size !== 4) return;
  // A handoff must be a complete trailing command. Consume repetitions
  // once, and require the entire preceding clause to parse as movement.
  const rawRest = text.slice(prefix?.[0].length ?? 0);
  const handoff =
    /(?:[,，。、 ]*(?:(?:然后|接着|再)[,，。、 ]*)?(?:你)?(?:开始)?(?:自己|自主|自动)(?:开始)?(?:操作|控制|玩|移动|执行|走动|走位|行驶|前进)(?:一下|一会儿|吧|下去|起来)?){1,4}$/u.exec(
      rawRest,
    );
  const rest = handoff ? rawRest.slice(0, handoff.index).trim() : rawRest;
  if (handoff && !rest)
    return keys ? { kind: "layout", keys, auto: true } : { kind: "auto" };
  if (keys && !handoff && /^(?:来)?(?:控制|移动|操作)(?:吧)?$/u.test(rest))
    return { kind: "layout", keys, auto: false };
  if (handoff && /^(?:一直|持续)/u.test(rest)) return;
  const words = rest
    .split(/[,，。、 ]*(?:然后|再|接着)[,，。、 ]*|[,，。、]+/u)
    .map((s) => s.trim())
    .filter(Boolean);
  if (!words.length || words.length > 4) return;
  const directions: Direction[] = [];
  for (const word of words) {
    if ((active || keys) && /^[上下左右]{2,4}$/u.test(word)) {
      directions.push(...Array.from(word, (c) => direction(c)!));
      continue;
    }
    const m =
      /^(?:一直|持续)?(?:往|向|朝)([上下左右])(?:边|面|方)?(?:走|移动|跑|前进)(?:一下|一点点?|一会儿)?$/u.exec(
        word,
      ) ??
      /^(?:move|go|walk) (up|down|left|right)$/u.exec(word) ??
      (active || directions.length || keys
        ? /^(?:往|向|朝)?([上下左右]|up|down|left|right)(?:边|面|方)?(?:一点|一下)?$/u.exec(
            word,
          )
        : null);
    if (!m) {
      // ASR often omits separators. Keep changes in direction and treat
      // immediate repetitions of the same phrase as emphasis.
      const tokens = [
        ...word.matchAll(
          /(?:往|向|朝)([上下左右])(?:边|面|方)?(?:走|移动|跑|前进)?(?:一下|一点点?|一会儿)?/gu,
        ),
      ];
      if (
        tokens.length < 2 ||
        tokens.length > 5 ||
        tokens.map((m) => m[0]).join("") !== word
      )
        return;
      for (const [i, token] of tokens.entries())
        if (token[1] !== tokens[i - 1]?.[1])
          directions.push(direction(token[1]!)!);
    } else directions.push(direction(m[1]!)!);
  }
  if (directions.length > 4) return;
  return {
    kind: "move",
    ...(handoff ? { auto: true } : {}),
    directions,
    keys,
    sustained: /^(一直|持续)/u.test(rest),
    ms: /一点|一下/u.test(rest) ? 220 : 550,
  };
}

// Local words describe capabilities, never an application or a script.
// Order and repetitions are preserved for semantic disambiguation. Unknown
// nouns are not sent to the scorer or treated as permission to drive.
const vocabulary = [
  "往 向 朝 左 右 上 下 边 方向 走 去 挪",
  "移 一点点 一点 一下子 稍微 再来 能不能帮忙 先 要 可以帮忙 交由 接手",
  "处理 自个儿 任意 任意一个 继续下去 你能不能 可不可以 能否 能不能 请问 可以 请",
  "帮我 麻烦 现在 然后 接下来 接着 再 继续 恢复 开始 由 交给",
  "负责 全程 全部 全都 都 来 让 我来 我 你 自己 自主",
  "自动 主动 独立 直接 随便 随意 自由 灵活 持续 一直 慢慢 帮忙",
  "一下 一个 一项 这个 那个 当前 游戏 场景 界面 模拟 任务 操作",
  "操控 控制 接管 执行 移动 走动 走位 驾驶 行驶 前进 玩 选择",
  "挑选 决定 选 挑 选项 奖励 的 地 吧 啊 呀 呢",
  "了 下去 起来 好 吗",
]
  .join(" ")
  .split(" ")
  .sort((a, b) => b.length - a.length);

// Parse the scope and authority separately. A destination is resolved only
// against the existing desktop allowlist. Neither it nor a named activity
// is included in the closed vocabulary sent to the intent scorer.
function scopedRequest(text: string): Intent | undefined {
  let clause = text.replace(
    /^(?:不用|不必|不要|不)(?:说话|出声|讲解|解释)[,，]\s*/u,
    "",
  );
  let app: string | undefined;
  const switchTo =
    /^(?:(?:你)?(?:给我)?(?:回|切|开)(?:的|到)?[,，])?(?:现在)?(?:请)?(?:你)?(?:帮我)?(?:返回到?|回到|切回|切换到|打开)(?:原来的?)?(?:这个|那个)?(?:呃)?([\p{L}0-9 ]{1,32}?)(?:上|里)?[,，]?\s*(?:然后|再|接着)(.+)$/u.exec(
      clause,
    );
  if (switchTo) {
    const name = switchTo[1]!
      .trim()
      .replace(/(?<=[a-z])(?:浏览器|应用)$/iu, "");
    const cmd = matchStandaloneInstantCommand("打开" + name, "macos");
    if (cmd?.verb !== "open_app" || typeof cmd.args.app !== "string") return;
    app = cmd.args.app;
    clause = switchTo[2]!;
  }
  // Keep affirmative verbs, manner and duration. Allow an opaque activity
  // name only as a noun, never a second instruction or a negated delegation.
  const compact = clause.replace(/[ \t呃嗯哦]/gu, "");
  const match =
    /^((?:我就(?=你)|请|麻烦|现在|你|帮我|直接|开始|继续|接着|自己|自主|自动|来){0,10})(操作|操控|控制|驾驶|移动|走动|接管|接手|玩)(一把|一轮|一局|一段|一会儿?)?(?:这个|那个|当前的?)?(?:([\p{L}\d]{0,24}?)(活动|场景|练习|模拟|游戏))?(?:吧|啊)?$/u.exec(
      compact,
    );
  if (!match) return;
  const [, prefix = "", verb, duration, name, activity] = match;
  // A short movement is steering, not authority to launch an activity.
  const round = !!duration && /^(?:一把|一轮|一局)$/u.test(duration);
  if (!activity && !round && !/自己|自主|自动|帮我|你来/u.test(prefix)) return;
  if (
    !duration &&
    !prefix.includes("开始") &&
    !(activity && /自主|自己|自动|帮我|你来/u.test(prefix))
  )
    return;
  if (
    name &&
    (!prefix.includes("开始") ||
      /[不没别勿停取消问我你]|如果|要是|然后|再|并|点击|打开|输入|搜索|下载|发送|支付|购买|删除|切换|退出|关闭|登录|确认|授权|https?/iu.test(
        name,
      ))
  )
    return;
  const cue =
    prefix.replace(/^我就/u, "") +
    verb! +
    (duration ?? "") +
    (activity ? "当前活动" : "");
  return {
    kind: "semantic",
    cue,
    allowAuto: true,
    allowChoice: false,
    entry: round || (!!activity && prefix.includes("开始")),
    app,
  };
}

export function controlRequest(
  raw: string,
  active = false,
): Intent | undefined {
  const explicit = controlIntent(raw, active);
  if (explicit || raw.length > 120 || /[\r\n]/u.test(raw)) return explicit;
  const text = raw
    .normalize("NFKC")
    .trim()
    .replace(/[。!！]+$/u, "");
  // A choice followed by an independently explicit delegation retains
  // the continuing goal. A choice alone can never grant that authority.
  const split =
    /^(?:请)?(?:你)?(?:自己|随意|随便)(?:选择|决定|挑选|选)[,，] *(?:然后)?(.+)$/u.exec(
      text,
    );
  const scoped = scopedRequest(split?.[1] ?? text);
  if (scoped) return scoped;
  const question =
    text.startsWith("你能不能") ||
    text.startsWith("能不能") ||
    text.startsWith("可不可以");
  const compact = (question ? text.replace(/[?？]$/u, "") : text).replace(
    /[，, \t呃嗯哦]/gu,
    "",
  );
  if (!compact) return;
  // Treat a continuation between direction tokens as a connector. Never
  // infer a direction from a homophone or an unparsed trailing clause.
  const gesture = compact.replace(/([上下左右])继续(?=[往向朝])/gu, "$1");
  if (gesture !== text) {
    const move = controlIntent(gesture, active);
    if (move?.kind === "move") return move;
  }
  const tokens: string[] = [];
  for (let i = 0; i < compact.length; ) {
    const term = vocabulary.find((t) => compact.startsWith(t, i));
    if (!term) return;
    tokens.push(term);
    i += term.length;
  }
  const has = (...terms: string[]) => terms.some((t) => tokens.includes(t));
  const manual = has("我", "我来");
  const directions = tokens.map(direction).filter((d): d is Direction => !!d);
  const axis =
    directions.length === 1 &&
    (active || has("走", "移动", "挪", "移")) &&
    has("往", "向", "朝")
      ? directions[0]
      : undefined;
  if (directions.length && !axis) return;
  const allowChoice =
    has("选择", "选", "决定", "挑", "挑选") &&
    (active || has("你", "随便", "随意"));
  const allowAuto =
    !manual &&
    !allowChoice &&
    !axis &&
    has(
      "操作",
      "操控",
      "控制",
      "移动",
      "走动",
      "走位",
      "行驶",
      "驾驶",
      "玩",
      "执行",
      "接管",
      "接手",
      "前进",
    ) &&
    (has("自主", "自动", "全程", "交由") ||
      (has("你", "你能不能") &&
        has(
          "自己",
          "由",
          "交给",
          "负责",
          "来",
          "继续",
          "接管",
          "独立",
          "全都",
        )) ||
      (active && has("继续", "接着", "恢复")));
  if ((!allowAuto && !allowChoice && !axis) || (axis && allowChoice)) return;
  if (!question && has("吗", "呢", "请问")) return;
  // A one-off selection never grants a continuing goal. A speaker handing
  // the controls back to themselves may delegate just this one choice.
  if (
    allowChoice &&
    manual &&
    !has("我") &&
    tokens.includes("我来") &&
    tokens.lastIndexOf("你") > tokens.lastIndexOf("我来") &&
    !has("自主", "自动")
  )
    return { kind: "choose", manual: true };
  if (manual) return;
  const cue = tokens
    .map((t) =>
      t === "你能不能"
        ? "请你"
        : t === "游戏"
          ? "场景"
          : t === "奖励"
            ? "选项"
            : t,
    )
    .join("");
  return {
    kind: "semantic",
    cue,
    allowAuto,
    allowChoice,
    axis,
    entry: allowAuto && has("开始") && has("游戏", "模拟", "场景"),
  };
}

// Called only for the closed, whole-clause auto grammar above. Project
// the user's actual manner and verb instead of preselecting a class.
export function delegationCue(raw: string): string {
  const tokens = raw
    .normalize("NFKC")
    .toLowerCase()
    .match(
      /take over|play on your own|autonomous control|请|你|帮我|自己|自主|自动|开始|直接|操作|控制|玩|移动|执行|走动|走位|行驶|前进|一会儿|一下|吧/gu,
    );
  return tokens?.join("") ?? "";
}

export async function resolveOperator(
  intent: Extract<Intent, { kind: "semantic" }>,
  score: JevScorer | undefined,
  model: LiveModel,
  signal: AbortSignal,
) {
  const choices: Record<string, string> = {};
  if (intent.allowAuto) choices.auto = "让你自己控制，接管，继续操作或移动";
  if (intent.axis) choices.move = "用户要求往指定方向移动一次";
  if (intent.allowChoice)
    choices.choose = "让你自己挑选，代替用户做一次选择或决定";
  choices.plan = "用户明确不要你操作、取消或缺少意图";
  const instructions =
    "判断这句话表达的意图，不需要知道具体环境。请求、祈使句以及委托都算明确要求。只有没说完、否定、用户要自己操作时选 plan。";
  const result = await classify(
    intent.cue,
    choices,
    instructions,
    score,
    model,
    signal,
    "助手",
  );
  if (result?.choice === "move" && intent.axis)
    return { kind: "move", axis: intent.axis, route: result.route } as const;
  if (result?.choice === "auto" && intent.allowAuto)
    return { kind: "auto", route: result.route } as const;
  if (result?.choice === "choose" && intent.allowChoice)
    return { kind: "choose", route: result.route } as const;
}

// A possible handoff has already passed the local grammar. The only
// available capability is a bounded, visually verified control session.
// No classifier response is a command or a source of key names.
export async function confirmHandoff(
  cue: string,
  score: JevScorer | undefined,
  model: LiveModel,
  signal: AbortSignal,
): Promise<"jev" | "fast" | "slow" | undefined> {
  const instructions =
    "仅判断明确的操作意图。用户把持续操控或移动交给助手时选 auto。单次操作、其他请求、不确定时选 plan。";
  const result = await classify(
    cue,
    { auto: "授权助手持续自主操控或移动", plan: "无持续控制授权，交还规划" },
    instructions,
    score,
    model,
    signal,
  );
  return result?.choice === "auto" ? result.route : undefined;
}

export async function classify(
  cue: string,
  criteria: Record<string, string>,
  instructions: string,
  score: JevScorer | undefined,
  model: LiveModel,
  signal: AbortSignal,
  app = "连续控制",
) {
  if (score) {
    const budget = AbortSignal.any([signal, AbortSignal.timeout(450)]);
    try {
      const { choice, probabilities } = await score(
        { instructions, state: { app, goal: cue }, criteria },
        budget,
      );
      signal.throwIfAborted();
      if (!budget.aborted && validDistribution(criteria, probabilities)) {
        if (Object.hasOwn(criteria, choice) && probabilities[choice]! >= 0.9)
          return { choice, route: "jev" as const };
      }
    } catch {
      signal.throwIfAborted();
    }
  }
  const messages: ChatMessage[] = [
    {
      role: "system",
      content:
        instructions + JSON.stringify(criteria) + "只输出所选的英文键名。",
    },
    { role: "user", content: cue },
  ];
  for (const route of ["fast", "slow"] as const) {
    signal.throwIfAborted();
    const budget = AbortSignal.any([
      signal,
      AbortSignal.timeout(route === "fast" ? 1200 : 2000),
    ]);
    try {
      let text = "";
      if (route === "fast") {
        for await (const chunk of model.streamFast(messages, budget)) {
          text += chunk;
          if (text.length > 20) {
            text = "";
            break;
          }
        }
      } else text = (await model.completeSlow(messages, budget)).content;
      signal.throwIfAborted();
      if (budget.aborted) continue;
      if (Object.hasOwn(criteria, text.trim()))
        return { choice: text.trim(), route };
    } catch {
      signal.throwIfAborted();
    }
  }
}
