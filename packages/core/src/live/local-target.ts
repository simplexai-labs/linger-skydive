import { execFile } from "node:child_process";
import { isAbsolute } from "node:path";
import { isSensitiveOperation } from "../safety/safety-gate.js";
import type { LiveFrame, LiveCommand } from "./types.js";
import { parseLiveCommand } from "./grammar.js";

interface LabelQuery {
  label: string;
  contact: boolean;
  overflow?: boolean;
}
interface Hit {
  x: number;
  y: number;
  alternative?: string;
}
export type LabelReader = (
  frame: LiveFrame,
  query: LabelQuery,
  signal: AbortSignal,
) => Promise<Hit[]>;

// The helper receives only an already admitted frame and the requested label.
// No full OCR transcript, window enumeration, temporary files or network calls.
export function nativeLabels(
  path = process.env.SKYDIVE_LOCAL_LABEL_HELPER,
): LabelReader | undefined {
  if (process.platform !== "darwin" || !path || !isAbsolute(path)) return;
  return (frame, query, signal) =>
    new Promise((resolve) => {
      if (signal.aborted || frame.secureInput || frame.jpeg.length > 8388608)
        return resolve([]);
      const child = execFile(
        path,
        [],
        {
          signal,
          timeout: 1800,
          maxBuffer: 4096,
          encoding: "utf8",
          env: { PATH: "/usr/bin:/bin" },
        },
        (err, out) => {
          if (err) return resolve([]);
          try {
            const hits = JSON.parse(out) as Hit[];
            if (!Array.isArray(hits) || hits.length > 12) return resolve([]);
            resolve(
              hits.filter(
                (h) =>
                  Number.isFinite(h?.x) &&
                  Number.isFinite(h.y) &&
                  h.x > 0 &&
                  h.y > 0 &&
                  h.x < 1 &&
                  h.y < 1 &&
                  (h.alternative === undefined ||
                    (query.contact &&
                      typeof h.alternative === "string" &&
                      /^\p{Script=Han}{2,6}$/u.test(h.alternative))),
              ),
            );
          } catch {
            resolve([]);
          }
        },
      );
      child.stdin?.on("error", () => resolve([]));
      child.stdin?.end(
        JSON.stringify({
          ...query,
          jpeg: Buffer.from(frame.jpeg).toString("base64"),
        }),
      );
    });
}

export function namedTarget(
  goal: string,
  app?: string,
): LabelQuery | undefined {
  const text = goal.normalize("NFKC").toLowerCase().trim();
  if (
    !app ||
    text.length > 180 ||
    isSensitiveOperation(text) ||
    /不要|别点|禁止|取消|发送|删除|付款|提交|登录|粘贴|输入|复制|(?:do not|don't|instead|send|delete|cancel|submit)\b/iu.test(
      text,
    )
  )
    return;
  if (/^(?:飞书|lark|feishu)$/iu.test(app)) {
    const label =
      /^(?:请|帮我|然后|你|现在)*(?:打开|点开|点击|找到|查找|搜索)(?:一下)?(?:我和|与)?\s*(\p{Script=Han}{2,6}?)(?:的聊天|的对话|的会话|聊天)?[。.!]?$/u.exec(
        text,
      )?.[1];
    if (label) return { label, contact: true };
    return;
  }
  if (
    !/^(?:google chrome|chrome|safari|microsoft edge|firefox|arc|brave browser|finder|访达)$/iu.test(
      app,
    )
  )
    return;
  const neighbor =
    /([a-z][\w-]{1,31})\s*(?:呃|那个|这个|的|文件夹)*右边的?(?:那个|这个)?更多/u.exec(
      text,
    );
  if (neighbor) return { label: neighbor[1]!, contact: false, overflow: true };
  // Only normalize a spoken digit after an alphanumeric label and whitespace.
  const digits = [
    "zero",
    "one",
    "two",
    "three",
    "four",
    "five",
    "six",
    "seven",
    "eight",
    "nine",
  ];
  const name = text.replace(
    /([a-z][a-z0-9_-]{1,15})\s+(zero|one|two|three|four|five|six|seven|eight|nine)\b/gu,
    (_match, prefix: string, num: string) =>
      prefix + String(digits.indexOf(num)),
  );
  const folder =
    /(?:找到|点击|点开|打开|选择|页面上的|下面的|菜单里的|(?:click|select|open)\s+)\s*([a-z][\w-]{1,31})\s*(?:(?:这个|那个|的)?文件夹|(?:啊|呀)?[,，]?(?:然后)?(?:点击|点开)它)?[啊呀。.!]?$/iu.exec(
      name,
    );
  if (folder) return { label: folder[1]!, contact: false };
  return;
}

export interface TargetEvidence {
  query: LabelQuery;
  hits: Hit[];
}

// Identical pixels may be recaptured with a new companion sequence.
export function sameLabelFrame(frame: LiveFrame, latest?: LiveFrame): boolean {
  return (
    !!latest &&
    !frame.secureInput &&
    !latest.secureInput &&
    frame.seq === latest.seq &&
    frame.frameGen === latest.frameGen &&
    frame.activeDisplayId === latest.activeDisplayId &&
    frame.frontmostApp === latest.frontmostApp &&
    frame.width === latest.width &&
    frame.height === latest.height
  );
}

export function contactClarification(
  evidence: TargetEvidence | undefined,
): LiveCommand | undefined {
  if (!evidence?.query.contact || !evidence.hits.length) return;
  if (evidence.hits.length > 1) {
    if (evidence.hits.every((h) => h.alternative === undefined)) return;
    return (
      parseLiveCommand(
        'ask "页面上有多个同音的名字。请告诉我要打开的联系人姓名怎么写。"',
      ) ?? undefined
    );
  }
  const name = evidence.hits[0]?.alternative;
  if (!name || !/^\p{Script=Han}{2,6}$/u.test(name)) return;
  return (
    parseLiveCommand(
      'ask "页面上有「' +
        name +
        "」，和我听到的「" +
        evidence.query.label +
        "」同音。你要打开的是「" +
        name +
        '」吗？"',
    ) ?? undefined
  );
}

// Only refine an existing unmodified left click. Selection is local to the
// original proposal so duplicate labels in other panes cannot pull a click.
export function alignLabel(
  cmd: LiveCommand,
  frame: LiveFrame,
  norm: boolean,
  evidence: TargetEvidence,
): LiveCommand | undefined {
  if (
    cmd.verb !== "click" ||
    cmd.exactControl ||
    frame.secureInput ||
    !/^click\s+[\d.]+\s+[\d.]+(?:\s+left)?$/i.test(cmd.raw.trim())
  )
    return;
  const sx = norm ? 1000 : frame.width,
    sy = norm ? 1000 : frame.height;
  const x = Number(cmd.args.x) / sx,
    y = Number(cmd.args.y) / sy;
  const candidates = evidence.hits.filter((h) => {
    if (h.alternative) return false;
    const dx = (x - h.x) * frame.width,
      dy = (y - h.y) * frame.height;
    if (evidence.query.overflow) return dx > 25 && dx < 90 && Math.abs(dy) < 22;
    return Math.abs(dx) <= 75 && Math.abs(dy) <= 86;
  });
  if (candidates.length !== 1) return;
  const target = candidates[0]!;
  const landingX = evidence.query.overflow ? x : target.x;
  return (
    parseLiveCommand(
      "click " + Math.round(landingX * sx) + " " + Math.round(target.y * sy),
    ) ?? undefined
  );
}
