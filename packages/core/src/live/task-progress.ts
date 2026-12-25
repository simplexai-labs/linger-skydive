import { delivered, type IntentRoute } from "./intent-route.js";
import type { LiveFrame, LiveActionResult } from "./types.js";
import { withoutFillers, spokenRequest } from "./spoken-request.js";
import { spokenOperation } from "./value-actions.js";

// This is a proof for a local shortcut, not a second intent classifier.
// Keep free text local. Only split an unquoted operand followed by an
// explicit connector or a separately grounded ordinal operation.
export function operationBoundary(raw: string) {
  if (/[\r\n]/u.test(raw) || raw.length > 120) return;
  const text = spokenOperation(withoutFillers(raw));
  const object =
    spokenRequest(text)?.object ??
    /^(?:输入|填写|填入|键入|search (?:for )?|type |enter text )\s*(.+)$/iu.exec(
      text,
    )?.[1];
  if (!object) return;
  const match =
    /\s*(?:[,，]\s*)?(然后|再去|并且|接着|随后|再|\bthen\b)?\s*((?:点开|点击|选择|选中|打开|进入|切换到|click |open |select )\s*(.+))$/iu.exec(
      object,
    );
  if (!match) return;
  const operand = object.slice(0, match.index).trim();
  const target = match[3]!.trim();
  if (
    !operand ||
    /["'「」“”‘’《》\n]|(?:怎么|如何|为什么|教程|不要|不要再|别|如果|取消|改成|不是|然后|接着|并且|随后|或者|[?？])/u.test(
      operand,
    ) ||
    /["'「」“”‘’《》\n]|[?？]|(?:吗|呢)$/u.test(text) ||
    (!match[1] &&
      !/^(?:第[零一二三四五六七八九十百\d]+(?:个|条|项|行|列|张|页)|(?:the )?(?:first|second|third|last)\b)/iu.test(
        target,
      ))
  )
    return { plannerOnly: true } as const;
  return {
    plannerOnly: false,
    head: text.slice(0, text.length - object.length) + operand,
    tail: match[2]!,
  } as const;
}

// Own the lifetime of the request independently from any model's "done".
// A new user revision creates a new instance. A dispatched write is never
// replayed to repair missing evidence. A pending clause needs a later action.
export class TaskProgress {
  readonly boundary: ReturnType<typeof operationBoundary>;
  #stage: "initial" | "submitted" | "following" | "dispatched" | "acted" =
    "initial";
  #rechecks = 0;
  intent?: IntentRoute;
  effectFrame?: LiveFrame;
  challenged = false;
  // The frame immediately before delivery is a lower bound on what the
  // reviewer must see. Speech, failed commands and unrelated actions do
  // not satisfy an operation, even when followed by a model "done".
  observe(results: readonly LiveActionResult[], before?: LiveFrame) {
    const operation = this.intent;
    if (
      operation &&
      before &&
      results.some((r) => r.ok && delivered(operation.effect, r.command))
    )
      this.effectFrame = before;
  }
  confirmForeground() {
    if (this.intent?.effect === "open" && !this.intent.delegate)
      this.intent = undefined;
  }
  get missingAction() {
    return !!this.intent && !this.effectFrame;
  }
  constructor(
    readonly original: string,
    readonly revision: number,
    shortcuts: false | ((head: string) => boolean) = () => true,
  ) {
    const boundary = shortcuts ? operationBoundary(original) : undefined;
    // A syntactic boundary is insufficient when this executor has no
    // corresponding receipt. Delegate the full goal without a literal lock.
    this.boundary =
      boundary &&
      !boundary.plannerOnly &&
      shortcuts &&
      !shortcuts(boundary.head)
        ? { plannerOnly: true }
        : boundary;
  }
  get current() {
    const b = this.boundary;
    if (!b) return this.original;
    if (b.plannerOnly) return;
    return this.following ? b.tail : b.head;
  }
  get following() {
    return this.#stage !== "initial" && !this.submitted;
  }
  get pending() {
    return (
      !!this.boundary && !this.boundary.plannerOnly && this.#stage !== "acted"
    );
  }
  get submitted() {
    return this.#stage === "submitted";
  }
  record(issued: boolean, activated: boolean) {
    if (this.#stage === "following" && activated) this.#stage = "dispatched";
    if (this.#stage === "initial" && issued && this.pending)
      this.#stage = "submitted";
  }
  // A receipt establishes delivery only. Either the bound action's verifier
  // or a review of the post-action observation must establish its result.
  get awaitingResult() {
    return this.#stage === "dispatched";
  }
  confirm(revision: number) {
    if (this.awaitingResult && revision === this.revision)
      this.#stage = "acted";
  }
  advance() {
    if (!this.submitted) return false;
    this.#stage = "following";
    return true;
  }
  canFinish(revision: number, interrupted: boolean) {
    return (
      revision === this.revision &&
      !interrupted &&
      !this.pending &&
      !this.missingAction
    );
  }
  recheck() {
    return this.pending && ++this.#rechecks <= 2;
  }
}
