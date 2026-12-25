import { matchStandaloneInstantCommand } from "./grammar.js";
import type { ChatMessage, LiveModel } from "./types.js";
import { validDistribution, type JevScorer } from "./decision-cascade.js";

export const axes = ["up", "down", "left", "right"] as const;
export type Direction = (typeof axes)[number];
type Intent =
  | { kind: "directed" | "resume" | "auto" | "ignore" | "stop" }
  | { kind: "toward"; axes: Direction[] }
  | { kind: "strategy"; text: string }
  | { kind: "handoff"; cue: string }
  | { kind: "choose"; manual: boolean }
  | {
      kind: "semantic";
      // What the speaker mentioned is independent of what the execution
      // layer is allowed to do with the answer.
      question: "auto" | "choose" | "compound" | "move";
      cue: string;
      allowAuto: boolean;
      allowChoice: boolean;
      axes?: Direction[];
      verifyMotion?: boolean;
      entry?: boolean | "restart";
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
const activityNames = new Set(["场景", "游戏", "模拟", "活动", "练习"]);
const operations = new Set(
  "操作 操控 控制 移动 走动 走位 行驶 驾驶 玩 执行 接管 接手 前进 运行".split(
    " ",
  ),
);
const vocabulary = [
  "往 向 朝 左 右 上 下 边 角 方 侧 方向 走 去 挪 跑 前往 靠近 走向 过去",
  "移 一点点 一点 一下子 稍微 再来 能不能帮忙 先 要 可以帮忙 交由 接手",
  "处理 自个儿 任意 任意一个 继续下去 你能不能 可不可以 能否 能不能 请问 可以 请",
  "帮我 麻烦 现在 然后 接下来 接着 再 继续 恢复 开始 由 交给",
  "负责 全程 全部 全都 都 来 让 我来 我 你 自己 自主",
  "自动 主动 独立 直接 随便 随意 自由 灵活 持续 一直 慢慢 帮忙",
  "一下 一个 一项 这个 那个 当前 界面 任务 选择",
  ...activityNames,
  ...operations,
  "挑选 决定 选 挑 选项 奖励 的 地 吧 啊 呀 呢",
  "了 下去 起来 好 吗 对 重新 打开 再次 下来 自行",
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
  // A spoken repair must replace the entire clause. Keep the same
  // affirmative grammar below, including negation and quotation rejection.
  clause = clause
    .replace(/^(?:不是){2,}[,，]\s*/u, "")
    .replace(/[,，]\s*你(?:直接)?帮我$/u, "");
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
    /^((?:我就(?=你)|请|麻烦|现在|你|帮我|直接|开始|继续|接着|自己|自主|自动|来){0,10})(操作|操控|控制|驾驶|移动|走动|接管|接手|玩|打(?!开)|进行|参加)(一把|一轮|一局|一段|一会儿?)?(?:这个|那个|当前的?)?(?:([\p{L}\d]{0,24}?)(活动|场景|练习|模拟|游戏))?(?:吧|啊)?$/u.exec(
      compact,
    );
  if (!match) return;
  const [, prefix = "", verb, duration, name, activity] = match;
  // Transitive verbs on their own can mean an unrelated desktop action.
  // Require an explicit delegated start and an activity noun.
  const transitive = /^(?:打|进行|参加)$/u.test(verb!);
  if (
    transitive &&
    (!activity ||
      !prefix.includes("开始") ||
      !/帮我|自己|自主|自动|你来/u.test(prefix))
  )
    return;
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
    (transitive ? "操作" : verb!) +
    (duration ?? "") +
    (activity ? "当前活动" : "");
  return {
    kind: "semantic",
    question: "auto",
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
  continuing = false,
): Intent | undefined {
  const explicit = controlIntent(raw, active);
  // Without a bound session, a resume alone confers no authority. A
  // self-contained delegation can still request a fresh, verified session.
  const unboundResume = !active && explicit?.kind === "resume";
  if ((explicit && !unboundResume) || raw.length > 120 || /[\r\n]/u.test(raw))
    return explicit;
  const text = raw
    .normalize("NFKC")
    .trim()
    .replace(/[。!！]+$/u, "");
  const scoped = scopedRequest(text);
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
  return (
    projectedRequest(compact, question, active, continuing, text) ?? explicit
  );
}

// Never send ASR spans outside the control vocabulary. Preserve gaps so
// the classifier can still see the order of verbs and their arguments.
function project(compact: string) {
  const tokens: string[] = [];
  for (let i = 0; i < compact.length; ) {
    const term = vocabulary.find((t) => compact.startsWith(t, i));
    if (term) tokens.push(term);
    else if (tokens.at(-1) !== "…") tokens.push("…");
    i += term?.length ?? 1;
  }
  return tokens;
}

// The scorer disambiguates a request, but cannot bind an unknown object,
// add a direction, choose an application or promote selection to autonomy.
function projectedRequest(
  compact: string,
  question: boolean,
  active: boolean,
  continuing: boolean,
  raw: string,
): Intent | undefined {
  const clause = question ? compact.replace(/能不能|可不可以/u, "请") : compact;
  const nonCommand =
    /[?!？;；。"'“”「」]|不|别|没|勿|停|取消|算了|如果|假如|要是|是否|怎么|什么|我想|想要|他说|说你|说我|听说|告诉|举例|例如|假装|建议/u;
  const desktop =
    /搜索|查找|输入|发送|支付|购买|删除|转账|退出|关闭|保存|登录|授权|复制|下载|窗口|滚动|滑动|点击|按下|切换|确认|同意|充值|密码|验证码|密钥|联系人|文档|文件|邮件|账号|帐号|安装|网页|页面|链接|标签|按钮|菜单|拖|翻页|应用|https?/iu;
  if (nonCommand.test(clause) || desktop.test(clause)) return;
  // Separate a direction from a following light verb before greedy
  // tokenization ("下来" also occurs in the general vocabulary).
  const tokens = project(
    compact.replace(/([往向朝][上下左右])来(?=一点|一下)/gu, "$1挪"),
  );
  const has = (...terms: string[]) => terms.some((t) => tokens.includes(t));
  if (!question && has("吗", "呢", "请问")) return;
  const manual = has("我", "我来");
  const choice = has("选择", "选", "决定", "挑", "挑选");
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
  const directions = tokens.map(direction).filter((d): d is Direction => !!d);
  if (directions.length) {
    // Repetition is not a second axis. When an opaque ASR span sits
    // between two agreeing directed phrases, only explicit direction
    // markers count. A vote still cannot turn this into a delegation.
    const marked = [...clause.matchAll(/[往向朝]([上下左右])/gu)].map(
      (m) => direction(m[1]!)!,
    );
    const repeated =
      marked.length >= 2 &&
      marked.length <= 5 &&
      marked.every((d) => d === marked[0]) &&
      /^[往向朝]/u.test(clause) &&
      /[往向朝][上下左右](?:来|移|挪|走|移动)?(?:一点点?|一下)?$/u.test(clause);
    if (
      repeated &&
      !manual &&
      !choice &&
      !has("打开", "接着", "再") &&
      (active || has("走", "跑", "移", "移动", "挪", "前进"))
    ) {
      return {
        kind: "semantic",
        question: "move",
        cue,
        axes: [marked[0]!],
        verifyMotion: !active || has("…"),
        allowAuto: false,
        allowChoice: false,
      };
    }
    // Give the text model one motion vote. The visual reader may choose
    // one of the spoken axes only, never infer a key from an object name.
    const horizontal = directions.some((d) => d === "left" || d === "right");
    const vertical = directions.some((d) => d === "up" || d === "down");
    const spatial = has("去", "前往", "靠近", "走向", "过去");
    const steering =
      has("向", "朝", "往") &&
      (active || has("走", "跑", "移", "移动", "挪", "前进"));
    if (
      manual ||
      choice ||
      has("打开", "接着", "再") ||
      directions.length !== Number(horizontal) + Number(vertical) ||
      (!spatial && !steering)
    )
      return;
    return {
      kind: "semantic",
      question: "move",
      cue,
      allowAuto: false,
      allowChoice: false,
      axes: directions,
    };
  }
  const ongoing = has("继续", "接着", "恢复", "继续下去");
  const allowChoice =
    choice && (active || has("你", "随便", "随意", "自己") || ongoing);
  const operation = tokens.some((t) => operations.has(t));
  const implicitSubject = has("自己") && !has("你", "你能不能");
  const agency =
    has("自主", "自动", "全程", "交由", "自行", "自己") ||
    (has("你", "你能不能") &&
      has("由", "交给", "负责", "来", "继续", "接管", "独立", "全都"));
  // A name can describe the current activity and a modifier can qualify
  // the verb. Neither can authorize acting on an arbitrary object.
  const activity = tokens.some((t) => activityNames.has(t));
  if (
    has("打开") &&
    !(agency && operation && has("这个", "当前") && activity && has("开始"))
  )
    return;
  const bound = tokens.every((token, i) => {
    if (token !== "…") return true;
    const next = tokens[i + 1] ?? "";
    const verb = tokens
      .slice(i + 1)
      .find((t) => !["一点", "一点点", "一下", "地", "的"].includes(t));
    const prefix = tokens.slice(0, i);
    return (
      (activityNames.has(next) &&
        (prefix.includes("这个") || prefix.includes("当前"))) ||
      (verb &&
        operations.has(verb) &&
        (prefix.some((t) =>
          ["自己", "自主", "自动", "自行", "你", "交给", "全程"].includes(t),
        ) ||
          (continuing && i === 0 && tokens.length === 2)))
    );
  });
  // A previous manual command does not grant ongoing authority.
  // A complete delegation stands on its own. Qualifying clauses can narrow
  // the activity, never name a different target or add executable verbs.
  // Check the entire utterance for exclusion/negation before projecting it.
  const clauses = raw
    .normalize("NFKC")
    .trim()
    .replace(/[。!！]+$/u, "")
    .split(/[,，、]/u)
    .map((s) => s.replace(/^[呃嗯哦\s]+/u, "").trim())
    .filter(Boolean);
  const [first, ...qualifiers] = clauses;
  const explicitGrant =
    !!first &&
    qualifiers.length > 0 &&
    qualifiers.length <= 4 &&
    controlIntent(first)?.kind === "auto" &&
    qualifiers.every((q) =>
      /^(?:你)?(?:自己|自主|自动)[\p{L}]{1,18}$/u.test(q),
    );
  const directedStart =
    bound &&
    !choice &&
    has("你") &&
    has("开始") &&
    !has("打开", "再", "重新") &&
    tokens.every(
      (t) =>
        operations.has(t) ||
        ["你", "开始", "请", "啊", "呀", "吧", "一下", "现在", "直接"].includes(
          t,
        ),
    );
  const delegated =
    operation &&
    (agency || directedStart || (continuing && (ongoing || bound)));
  const grant = (bound && delegated) || (explicitGrant && !choice);
  // Keep ordinary named selections in navigation. Do not require a
  // complete local parse to score a request that addresses the assistant.
  if (!allowChoice && !(operation && (delegated || has("你", "请", "帮我"))))
    return;
  // A one-off selection never grants a continuing goal. A speaker handing
  // the controls back to themselves may delegate just this one choice.
  if (
    allowChoice &&
    bound &&
    manual &&
    !has("我") &&
    tokens.includes("我来") &&
    tokens.lastIndexOf("你") > tokens.lastIndexOf("我来") &&
    !has("自主", "自动")
  )
    return { kind: "choose", manual: true };
  if (manual) return;
  const entry = bound && delegated && !choice && has("开始") && !directedStart;
  return {
    kind: "semantic",
    question: choice ? (operation ? "compound" : "choose") : "auto",
    // In a subjectless imperative, give the classifier the conversational
    // role rather than inserting a pronoun, a command or a missing verb.
    cue:
      bound && !choice && (implicitSubject || (continuing && !agency))
        ? "对你说：" + cue
        : cue,
    allowAuto: grant,
    allowChoice: bound && allowChoice,
    entry: entry && has("重新", "再次") ? "restart" : entry,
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
  // Ask about both intents in a compound command, even when local
  // authorization permits only one. Apply permission checks after the vote.
  let instructions: string;
  let choices: Record<string, string>;
  if (intent.question === "move") {
    instructions =
      "判断说话者是否要求向某处移动。方位与目标可能在动词前，省略号代表隐去的对象。";
    choices = { move: "明确指定了移动方向或目的地", plan: "不是移动或不确定" };
  } else if (intent.question === "compound") {
    instructions =
      "用户是否要求助手自主操作？只判断话语意图。要求自己做、继续执行、全程代操作时为自主；仅选一次为选择。其余或不明确时交还规划。";
    choices = {
      auto: "是，助手自己操作",
      choose: "只选择一次",
      plan: "否或不确定",
    };
  } else if (intent.question === "choose") {
    instructions = "判断是否要帮用户做选择。";
    choices = { choose: "用户明确希望你替他选择", plan: "不用选择或没说完" };
  } else {
    instructions =
      "判断这句话表达的意图，不需要知道具体环境。请求、祈使句以及委托都算明确要求。只有没说完、否定、用户要自己操作时选 plan。";
    choices = {
      auto: "让你自己控制，接管，继续操作或移动",
      plan: "用户明确不要你操作、取消或缺少意图",
    };
  }
  const result = await classify(
    intent.cue,
    choices,
    instructions,
    score,
    model,
    signal,
    "助手",
  );
  // A plan vote for an unbound object returns to ordinary navigation.
  // A classifier cannot turn that object into a control grant.
  if (
    result?.choice === "plan" &&
    !intent.allowAuto &&
    !intent.allowChoice &&
    !intent.axes
  )
    return { kind: "plan", route: result.route } as const;
  if (result?.choice === "move" && intent.axes) {
    if (
      !intent.verifyMotion &&
      intent.axes.length === 1 &&
      !intent.cue.includes("…")
    )
      return {
        kind: "move",
        directions: intent.axes,
        sustained: false,
        ms: 220,
        route: result.route,
      } as const;
    return { kind: "toward", axes: intent.axes, route: result.route } as const;
  }
  if (result?.choice === "auto" && intent.allowAuto)
    return { kind: "auto", route: result.route } as const;
  if (result?.choice === "choose" && intent.allowChoice)
    return { kind: "choose", manual: false, route: result.route } as const;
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

export async function voteIntent(
  cue: string,
  criteria: Record<string, string>,
  instructions: string,
  score: JevScorer | undefined,
  signal: AbortSignal,
  app = "连续控制",
) {
  if (score) {
    const budget = AbortSignal.any([signal, AbortSignal.timeout(450)]);
    try {
      budget.throwIfAborted();
      // Some external scorers ignore AbortSignal. A late vote must never
      // hang a turn or race the planner that took over after its deadline.
      const { choice, probabilities } = await new Promise<
        Awaited<ReturnType<JevScorer>>
      >((resolve, reject) => {
        const abort = () => reject(budget.reason);
        budget.addEventListener("abort", abort, { once: true });
        void score(
          { instructions, state: { app, goal: cue }, criteria },
          budget,
        )
          .then(resolve, reject)
          .finally(() => budget.removeEventListener("abort", abort));
      });
      signal.throwIfAborted();
      if (!budget.aborted && validDistribution(criteria, probabilities)) {
        if (Object.hasOwn(criteria, choice) && probabilities[choice]! >= 0.9)
          return { choice, route: "jev" as const };
      }
    } catch {
      signal.throwIfAborted();
    }
  }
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
  const vote = await voteIntent(
    cue,
    criteria,
    instructions,
    score,
    signal,
    app,
  );
  if (vote) return vote;
  const messages: ChatMessage[] = [
    {
      role: "system",
      content:
        "你是文本分类器。只分类，不对话，不追问，不执行任务。" +
        instructions +
        "\n" +
        Object.entries(criteria)
          .map(([id, label]) => id + " = " + label)
          .join("\n"),
    },
    {
      role: "user",
      content:
        "待分类文本「" +
        cue +
        "」\n严格输出一个标签（" +
        Object.keys(criteria).join(" / ") +
        "），禁止解释或 JSON。",
    },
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
