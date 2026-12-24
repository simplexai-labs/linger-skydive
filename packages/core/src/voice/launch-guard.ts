import {
  isDestructiveOrIrreversibleUtterance,
  matchSpeculativeTier0,
  type SpeculativePlatform,
} from "./speculative-preact.js";

// Adapted from #6. Resolve a complete launch clause using the existing OS
// catalog. Never choose an app by its position in a keyword table.
const reportedOrUnsafe =
  /[“”「」"'‘’]|不对劲|不要|禁止|不许|别|不用|如果|假如|取消|听写|输入|转述|写下|不是|等待|先等|他说|她说|举例|比如|怎么办|怎么样|会怎样|算了|还是|或者|\b(?:not|never|cancel|dictate|type|if|say|quote|or|instead of)\b/iu;
const hold =
  /^(?:请?(?:等等(?!等|看)|等一下|先停一下|先停|停一下|不对(?!劲))|(?:wait(?!\s+(?:for|until|to)\b)|hold on(?!\s+to\b))\b)[\s,，。.!！:：-]*/iu;
const revision =
  /[，,。\s]*(?:不对(?!劲)|说错了|改成|改为|换成|\b(?:actually|i meant|instead)\b)[，,。\s]*/iu;
const boundary =
  /[，,。；;、]+|然后|接着|再(?=帮|把|查|打|搜|点|找|看)|\b(?:and then|and|then)\b/iu;
const launchVerb =
  /打开|启动|调出来|调出|切换?到|进入|开一下|回到|\b(?:open|launch|start|switch to|bring up|pull up)\b/iu;
const withdraw = /^(?:停|停止|取消|算了|不用了|stop|cancel|abort)$/iu;

export function isVoiceInterruption(text: string): boolean {
  return withdraw.test(text) || hold.test(text);
}

export function blockVoicePartial(raw: string, cleaned: string): boolean {
  return (
    reportedOrUnsafe.test(raw) ||
    withdraw.test(cleaned) ||
    /[?？]/u.test(raw) ||
    isDestructiveOrIrreversibleUtterance(raw)
  );
}

export function isLaunchFragment(text: string): boolean {
  return (
    launchVerb.test(text) ||
    /^(?:你)?(?:可以|能不能)(?:帮我?)?(?:打|把)?$/u.test(text)
  );
}

function appInClause(
  head: string,
  platform: SpeculativePlatform,
  bare = false,
) {
  const text = head.trim();
  if (!text || text.length > 128) return;
  const prefix = text.replace(
    /^(?:(?:你好|请你?|麻烦你?|帮我|给我|先|你?可以|能不能)\s*){0,4}/u,
    "",
  );
  const name =
    /^(?:打开|启动|调出|切换?到|进入|开一下|回到)(?:一下)?\s*(?:我的)?\s*(.+?)(?:一下)?(?:吧|好吗|吗)?$/u.exec(
      prefix,
    )?.[1] ??
    /^(?:把|将)\s*(.+?)\s*(?:打开|启动|调出来|调到前台|切到前台)(?:一下)?(?:吧|好吗|吗)?$/u.exec(
      prefix,
    )?.[1] ??
    /^(?:(?:can|could|would) you )?(?:please )?(?:bring up|pull up)\s+(.+)$/iu.exec(
      prefix,
    )?.[1] ??
    (bare ? prefix : undefined);
  const match = matchSpeculativeTier0(
    name ? "open " + name.trim() : text,
    platform,
  );
  return match?.kind === "open_app" ? match.action.target : undefined;
}

export interface VoiceLaunch {
  app: string;
  rest: string;
  corrected: boolean;
}

export function readVoiceLaunch(
  cleaned: string,
  platform: SpeculativePlatform,
): VoiceLaunch | undefined {
  const text = cleaned.replace(hold, "").trim();
  const corrected = text !== cleaned;
  const split = boundary.exec(text);
  const head = split ? text.slice(0, split.index) : text;
  const tail = split
    ? text
        .slice(split.index + split[0].length)
        .trim()
        .replace(/^(?:然后|接着|and then\b|then\b)\s*/iu, "")
    : "";
  const app = appInClause(head, platform);
  if (app) {
    if (revision.test(tail)) {
      // Only replace the app if the edit directly follows its launch.
      // A correction to a date or a name needs the full original request.
      const edit = tail.split(revision);
      if (edit[0]?.trim()) return;
      const replacement = appInClause(edit.at(-1)!, platform, true);
      if (replacement) return { app: replacement, rest: "", corrected: true };
      return;
    }
    if (/^(?:或|暂停|等等|先停|停(?:一下|止)?$|stop\b|wait\b)/iu.test(tail)) return;
    return { app, rest: tail, corrected };
  }
  const embedded =
    /^(?:请|帮我|你需要)?在(.{1,32}?)打开(?:这个|当前|我的)?(?:文件|项目|文档|页面)$/u.exec(
      text,
    );
  if (embedded) {
    const app = appInClause(embedded[1]!, platform, true);
    // The project/file itself still needs to be opened.
    if (app) return { app, rest: cleaned, corrected };
  }
  const joined =
    /^(.+?)(帮我(?:查|找|搜|看)|查找|搜索|查看|找一下|看看|显示|算(?=一下|\s*[\d(（]))(.+)$/u.exec(
      text,
    );
  if (joined) {
    const first = appInClause(joined[1]!, platform);
    if (first) return { app: first, rest: joined[2]! + joined[3]!, corrected };
  }
  return;
}

// One pending, cancellable preparation per speaker. A longer transcript may
// shorten the original deadline but must never restart it for the same app.
export class VoiceLaunchGuard {
  #pending?: {
    app: string;
    start: number;
    timer: ReturnType<typeof setTimeout>;
    resolve: (allow: boolean) => void;
  };

  finish(confirmedApp?: string): boolean {
    const pending = this.#pending;
    if (!pending) return false;
    this.#pending = undefined;
    clearTimeout(pending.timer);
    const matched = pending.app === confirmedApp;
    pending.resolve(matched);
    return matched;
  }

  observe({ app, rest }: VoiceLaunch): Promise<boolean> {
    const previous = this.#pending?.app === app ? this.#pending : undefined;
    const start = previous?.start ?? performance.now();
    this.finish();
    return new Promise((resolve) => {
      // Give SenseVoice one sliding window (300ms plus scheduling slack)
      // to revise a bare target. A second observation or a developed
      // follow-up clause is stronger evidence than a single app mention.
      const guardMs = rest.length >= 2 ? 120 : previous ? 160 : 320;
      const wait = guardMs - (performance.now() - start);
      const timer = setTimeout(() => this.finish(app), Math.max(0, wait));
      timer.unref?.();
      this.#pending = { app, start, timer, resolve };
    });
  }
}
