import type { ChatMessage, LiveModel } from "./types.js";
import { validDistribution, type JevScorer } from "./decision-cascade.js";

export const axes = ["up", "down", "left", "right"] as const;
export type Direction = (typeof axes)[number];
type Intent =
  | { kind: "directed" | "resume" | "auto" | "ignore" | "stop" }
  | { kind: "strategy"; text: string }
  | { kind: "handoff"; cue: string }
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
  if (score) {
    const criteria = {
      auto: "授权助手持续自主操控或移动",
      plan: "无持续控制授权，交还规划",
    };
    const budget = AbortSignal.any([signal, AbortSignal.timeout(450)]);
    try {
      const { choice, probabilities } = await score(
        { instructions, state: { app: "连续控制", goal: cue }, criteria },
        budget,
      );
      signal.throwIfAborted();
      if (!budget.aborted && validDistribution(criteria, probabilities)) {
        if (choice === "auto" && probabilities.auto! >= 0.9) return "jev";
        if (choice === "plan" && probabilities.plan! >= 0.9) return;
      }
    } catch {
      signal.throwIfAborted();
    }
  }
  const messages: ChatMessage[] = [
    { role: "system", content: instructions + "只输出 auto 或 plan。" },
    { role: "user", content: cue },
  ];
  for (const route of ["fast", "slow"] as const) {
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
      if (text.trim() === "plan") return;
      if (text.trim() === "auto") return route;
    } catch {
      signal.throwIfAborted();
    }
  }
}
