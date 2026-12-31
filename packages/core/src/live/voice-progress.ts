import type { IntentInput } from "../voice/jev-intent.js";
import type { LiveCommand, LiveLoopEvent } from "./types.js";

const RECENT_TASK_MS = 30_000;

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
    const r = t.receipt;
    if (!r?.button || !r.verb.includes("click") || r.outcome === "unknown")
      return;
    return r.outcome === "ok"
      ? `已点击「${r.button}」。`
      : `已找到「${r.button}」，点击没有成功。`;
  }
}

/** A local liveness signal only. Never quote the goal, plan or command arguments. */
export function processingStatus(elapsedMs: number): string {
  const seconds = Math.floor(elapsedMs / 1000);
  return seconds > 0 ? `仍在处理，已用时 ${seconds} 秒。` : "正在处理。";
}
