import type { IntentInput } from "../voice/jev-intent.js";
import type {
  LiveCommand,
  LiveLoopEvent,
  LiveTaskCompletedEvent,
} from "./types.js";

const RECENT_TASK_MS = 30_000;

// Only interpret standalone follow-ups. Quoted questions and dictated text
// must not be promoted to instructions or invalidate a pending confirmation.
export function followUpKind(text: string) {
  if (
    text.length > 96 ||
    /[“”"'‘’「」]|搜索|发送|输入|写下|复制|粘贴|翻译|告诉他|查一下|\b(?:type|search|send|write)\b/iu.test(
      text,
    )
  )
    return;
  if (
    /^(?:你再?看|现在|这个?|那个?|当前|在|就|明明|不是|[，,\s])*(?:页面|屏幕|界面|列表|这里|这儿|上面|眼前)/u.test(
      text,
    ) &&
    /(?:有|看得?见|看到|显示)(?:了|的|着)?(?:吗|嘛|么|吧|呢|呀|啊|[?？])[?？。!！]*$/u.test(
      text,
    ) &&
    !/打开|点|可不可以|能不能|如果|然后|再去|选择/u.test(text)
  )
    return "visible";
  if (
    /^(?:说是|我是说|我说的是|应该|请|帮我|然后|你|要|[，,\s])*(?:点击|点开|打开|选择).+$/u.test(
      text,
    ) &&
    !/[?？]|吗|为什么|怎么/.test(text)
  )
    return "target";
  if (
    /策略|思路|打算怎么|准备怎么|为什么|为啥|怎么想|\b(?:strategy|why|what.s your plan)\b/iu.test(
      text,
    )
  )
    return "explain";
}

// Report only what the foreground host could verify. Never surface raw
// tool errors, command arguments, or a planner's proposed success message.
export function interruptionNotice(
  event: LiveTaskCompletedEvent,
  goal: string,
): string | undefined {
  if (event.kind !== "task") return;
  const zh = /[\u4e00-\u9fff]/.test(goal);
  if (event.status === "stuck") {
    switch (event.stuckSignal) {
      case "action_cycle":
        return zh
          ? "重复操作后仍未看到进展，已停止。"
          : "I stopped because the same actions kept repeating without progress.";
      case "no_effect_drag":
        return zh
          ? "拖动后没看到目标移动，已停止。"
          : "I stopped because dragging did not visibly move the target.";
      case "post_roi_miss":
        return zh
          ? "放大检查后仍无法确认操作生效，已停止。"
          : "I stopped because I couldn't verify the action even after zooming in.";
      case "static_no_progress":
        return zh
          ? "连续操作后画面没有明显变化，已停止。"
          : "I stopped because the screen didn't change after several actions.";
      default:
        return zh
          ? "无法确认上一步生效，也没找到可靠的下一步，已停止。"
          : "I stopped because I couldn't verify progress or find a reliable next step.";
    }
  }
  if (event.status === "max_steps")
    return zh
      ? "已达到操作步数上限，任务还没完成。"
      : "I reached the step limit before finishing.";
  if (event.status !== "paused" && event.status !== "failed") return;
  switch (event.reason) {
    case "observation_invalidated":
    case "stale_context":
    case "stale_display_frame":
    case "no_frame_mapping":
      // A provider exception with the same string isn't an input receipt.
      if (event.status === "failed") {
        if (!event.hadGuiAttempt) return;
        return zh
          ? "操作时窗口或焦点状态已变化，系统拒绝了这次操作，任务已停止。"
          : "I stopped because the app rejected the action after its screen or focus context changed.";
      }
      return zh
        ? "没能获取当前窗口的最新画面，已暂停，以免误操作。"
        : "I paused because I couldn't get a current view of the window.";
    case "type_effect_unknown":
      return zh
        ? "无法确认文字是否已输入，为避免重复输入，已停止。"
        : "I stopped to avoid typing twice because I couldn't verify the input.";
    case "repeated_roi":
      return zh
        ? "反复放大检查后仍无法确定目标位置，已暂停。"
        : "I paused because I couldn't locate the target after zooming in.";
    case "scroll_unconfirmed":
      return zh
        ? "无法确认页面是否已滚动，已暂停。"
        : "I paused because I couldn't confirm whether the page scrolled.";
    case "budget_exceeded":
      return zh
        ? "已达到模型用量上限，任务还没完成。"
        : "I reached the model usage limit before finishing.";
    default:
      return undefined;
  }
}

interface Task {
  id: string;
  startedAt: number;
  goal: string;
  status: IntentInput["status"];
  lastUser: string;
  plan: string;
  priorSteps: string[];
  pending?: LiveCommand;
  observed?: { outcome: "ok" | "failed" | "unknown"; button?: string };
  receipt?: {
    verb: string;
    outcome: "ok" | "failed" | "unknown";
    button?: string;
  };
  ended?: number;
  notice?: string;
}

/** Ephemeral, foreground-only evidence. Never persist the mic, action args,
 * clipboard, raw errors, screenshots or AX tree in the classifier context. */
export class VoiceProgress {
  #task?: Task;

  get taskId(): string | undefined {
    return this.#task?.id;
  }

  get status(): IntentInput["status"] {
    return this.#task?.status ?? "idle";
  }

  clear(): void {
    this.#task = undefined;
  }

  #recent(now: number): Task | undefined {
    if (
      this.#task?.ended !== undefined &&
      now - this.#task.ended > RECENT_TASK_MS
    )
      this.clear();
    return this.#task;
  }

  observeReceipt(
    command: LiveCommand,
    outcome: "ok" | "failed" | "unknown",
    button?: string,
  ): void {
    if (this.#task?.pending === command)
      this.#task.observed = { outcome, button };
  }

  update(text: string, correction: boolean): void {
    const t = this.#task;
    if (!t || t.ended !== undefined) return;
    t.lastUser = text.slice(0, 160);
    if (correction) {
      t.pending = t.receipt = undefined;
      t.plan = "";
      t.priorSteps = [];
      t.status = "running";
    }
  }

  observe(event: LiveLoopEvent, now: number): void {
    if (event.type === "task.started" && event.kind === "task") {
      this.#task = {
        id: event.taskId,
        startedAt: now,
        goal: event.text.slice(0, 240),
        lastUser: "",
        status: "running",
        plan: "",
        priorSteps: [],
      };
      return;
    }
    const t = this.#task;
    if (
      !t ||
      t.ended !== undefined ||
      !("taskId" in event) ||
      event.taskId !== t.id
    )
      return;
    switch (event.type) {
      case "slow_decision":
        // Plans are context for intent only. They never count as evidence.
        t.plan = event.decision.nextActionPlan.slice(0, 120);
        break;
      case "command.dispatched":
        if (event.command.kind === "gui" && event.command.verb !== "move") {
          t.pending = event.command;
          t.observed = undefined;
        }
        break;
      case "command.result": {
        const r = event.result;
        if (r.command !== t.pending) break; // stale result after a correction
        t.pending = undefined;
        if (
          r.preempted ||
          r.error?.startsWith("preempted:") ||
          r.verdict?.outcome === "would_confirm"
        )
          break;
        const unknown =
          r.error === "effect_unknown" || r.error === "command_result_timeout";
        // Store the same limited receipt fields already used in last_result.
        // Never forward typed text, action arguments or unverified plans.
        if (t.receipt?.outcome === "ok") {
          t.priorSteps = [
            ...t.priorSteps.slice(-1),
            [t.receipt.verb, t.receipt.outcome, t.receipt.button]
              .filter(Boolean)
              .join(" "),
          ];
        }
        t.receipt = {
          verb: r.command.verb,
          outcome:
            t.observed?.outcome ??
            (unknown ? "unknown" : r.ok ? "ok" : "failed"),
          button: t.observed?.button,
        };
        t.status = t.receipt.outcome === "ok" ? "running" : "blocked";
        break;
      }
      case "task.completed":
        if (event.status === "superseded") {
          this.clear();
          break;
        }
        t.ended = now;
        t.notice =
          event.reason === "confirm_contact_name"
            ? "刚才页面上有同音但写法不同的联系人，还需要你确认姓名。"
            : interruptionNotice(event, t.goal);
        t.pending = undefined;
        t.plan = "";
        t.status =
          event.status === "cancelled"
            ? "stopped"
            : event.status === "paused"
              ? "waiting"
              : event.status === "completed" &&
                  (!t.receipt || t.receipt.outcome === "ok")
                ? "completed"
                : "blocked";
        break;
    }
  }

  input(
    utterance: string,
    now: number,
    amendments: readonly string[],
    lastAssistant: string,
    pendingConfirm: boolean,
  ): IntentInput {
    const t = this.#recent(now);
    const r = t?.receipt;
    return {
      goal: t?.goal ?? "",
      amendments: t ? amendments : [],
      status: pendingConfirm ? "waiting" : (t?.status ?? "idle"),
      ...(t?.ended !== undefined &&
        t.status !== "completed" && { task_ended: true }),
      current_action: [t?.pending?.verb, t?.plan].filter(Boolean).join(" "),
      last_result: r
        ? [r.verb, r.outcome, r.button].filter(Boolean).join(" ")
        : "",
      last_assistant: t ? lastAssistant : "",
      prior_steps: t?.priorSteps,
      pending_confirmation: pendingConfirm,
      last_user: t?.lastUser ?? "",
      utterance,
    };
  }

  // Task status guides routing. It is never evidence of a user-visible effect.
  activity(now: number): string | undefined {
    const t = this.#task;
    if (!t || t.ended !== undefined) return;
    if (t.pending) return "正在等待操作回执。";
    if (t.receipt?.outcome === "failed") return "上一步未成功，正在处理。";
    if (t.receipt?.outcome === "unknown") return "上一步的结果还没有确认。";
    return processingStatus(now - t.startedAt);
  }

  answer(now: number, pendingConfirm: boolean): string | undefined {
    const t = this.#recent(now);
    if (pendingConfirm || !t || t.pending || t.status === "stopped") return;
    if (t.notice) return t.notice;
    const r = t.receipt;
    if (!r?.button || !r.verb.includes("click") || r.outcome === "unknown")
      return;
    return r.outcome === "ok"
      ? `已点击「${r.button}」。`
      : `已找到「${r.button}」，点击没有成功。`;
  }
}

/** A local liveness signal only. Never quote the goal, plan or command arguments. */
function processingStatus(elapsedMs: number): string {
  const seconds = Math.floor(elapsedMs / 1000);
  return seconds > 0 ? `仍在处理，已用时 ${seconds} 秒。` : "正在处理。";
}
