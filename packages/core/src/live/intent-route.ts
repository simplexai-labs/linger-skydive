import { controlIntent, voteIntent } from "./control-intent.js";
import { explicitScroll, type JevScorer } from "./decision-cascade.js";
import { matchStandaloneInstantCommand } from "./grammar.js";
import { directRequest } from "./screen-objects.js";
import { addressedScope, withoutFillers } from "./spoken-request.js";
import type { LiveCommand } from "./types.js";

// This vote only selects what evidence to look for. It has no authority to
// invent a target, dispatch input, or transfer control.
const choices = {
  open: "打开或进入目标",
  activate: "点击或选择控件",
  control: "进入目标并持续操作",
  answer: "只回答问题",
  plan: "其他或不确定",
};

type Effect = "input" | "mark" | "open" | "activate" | "control";
export interface IntentRoute {
  effect: Effect;
  via: "local" | "jev" | "visual";
  delegate?: string;
}

// Only positive whole directives can carry a subsequent delegation. Keep
// operators separate from opaque names, quoted instructions and questions.
export function destinationRequest(raw: string) {
  if (raw.length > 120 || /[\r\n"'「」“”‘’《》?？]/u.test(raw)) return;
  const text = withoutFillers(raw);
  const fronted =
    /^(?:你)?(?:把|将)([\p{L}\p{N} ._-]{1,40}?)(调出来|切到前台)$/u.exec(text);
  if (fronted)
    return {
      cue: "把【目标】" + fronted[2]!,
      target: fronted[1]!,
      delegate: undefined,
    };
  const m =
    /^(?:你)?(打开|点开|启动|进入|调出|带我去|带我到|我想进入|切换到|前往|open |launch |go to )\s*([\p{L}\p{N} ._-]{1,52}?)(?:\s*(?:,\s*(?:然后|接着)?|然后|接着)\s*(.+))?$/iu.exec(
      text,
    );
  if (
    !m ||
    /不要|别|取消|如果|改成|不必|然后|接着|并且|或者|再去|(?:吗|呢)$/u.test(
      m[2]!,
    )
  )
    return;
  const tail = m[3];
  if (tail && controlIntent(tail)?.kind !== "auto") return;
  return {
    target: m[2]!,
    cue: m[1]!.toLowerCase() + "【目标】" + (tail ? "，开始自主操作" : ""),
    delegate: tail,
  };
}

// Reuse whole-command recognizers for final speech. A qualifier or
// an unverified fragment must not revoke an unrelated desktop task.
export function independentDirective(raw: string) {
  const scoped = addressedScope(raw);
  if (
    scoped?.rest &&
    !/^(?:不要|不必|别|取消|如果|假如|等一下|停)/u.test(scoped.rest)
  )
    return true;
  if (
    raw.length > 120 ||
    /[\r\n"'「」“”‘’《》?？]|(?:吗|呢)[。.!！]*$/u.test(raw)
  )
    return false;
  const text = withoutFillers(raw).replace(/^直接(?:帮我)?/u, "");
  if (/^(?:不要|不必|别|取消|如果|假如)/u.test(text)) return false;
  return (
    !!explicitScroll(text) ||
    !!destinationRequest(text) ||
    !!directRequest(text) ||
    /^(?:回到|返回|退出|切回)(?:另一个|上一个|当前的?|现在的?|这个|那个)?(?:页面|窗口|应用|标签页)$/u.test(
      text,
    )
  );
}

// Only an existing desktop alias may become a launch. Never manufacture
// a shell command, URL or app name from a label, a title or a model vote.
export function launchCandidate(raw: string) {
  const request = destinationRequest(raw);
  if (
    !request ||
    request.delegate ||
    !/^(?:把|调出|我想进入|前往)/u.test(request.cue)
  )
    return;
  const cmd = matchStandaloneInstantCommand("打开" + request.target, "macos");
  if (cmd?.verb === "open_app") return cmd;
}

export async function routeIntent(
  raw: string,
  score: JevScorer | undefined,
  signal: AbortSignal,
): Promise<IntentRoute | undefined> {
  const destination = destinationRequest(raw);
  if (!destination) return;
  const vote = await voteIntent(
    destination.cue,
    choices,
    "按用户要求选择操作类型。目标名称已隐藏，只判断需要的动作，不判断动作是否成功。",
    score,
    signal,
    "当前界面",
  );
  // Abstention cannot make a positive request into a question. Conversely
  // a vote cannot add a delegation that the speaker did not give.
  const effect = destination.delegate
    ? "control"
    : vote?.choice === "activate"
      ? "activate"
      : "open";
  return {
    effect,
    via: vote?.choice === effect ? "jev" : "visual",
    delegate: destination.delegate,
  };
}

export function delivered(effect: Effect, command: LiveCommand) {
  if (effect === "mark") return command.kind === "overlay";
  if (command.kind !== "gui") return false;
  if (effect === "input")
    return command.verb === "type" || command.verb === "open_url";
  if (
    command.verb === "click" ||
    (command.verb === "press" &&
      /^(enter|return|space)$/iu.test(String(command.args.key)))
  )
    return true;
  return (
    effect !== "activate" &&
    (command.verb === "open_app" || command.verb === "open_url")
  );
}
