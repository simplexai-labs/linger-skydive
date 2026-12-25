import { matchStandaloneInstantCommand } from "./grammar.js";

export function withoutFillers(goal: string) {
  return goal
    .normalize("NFKC")
    .trim()
    .replace(
      /^(?:(?:呃+|嗯+|哦+|啊+|你现在|现在|然后|请|帮我|麻烦|你帮我|please )[,，\s]*)+/u,
      "",
    )
    .replace(/[。！!]+$/u, "")
    .trim();
}

// Resolve scope and operator once, before deciding if the object is complete.
// A location prefix is meaningful only when followed by a whole operator.
export function spokenRequest(goal: string) {
  if (/[\r\n]/u.test(goal) || goal.length > 120) return;
  // A restart is safe to collapse only when the first operator had no
  // operand and the second has exactly the same intent and scope.
  const text = withoutFillers(goal).replace(
    /^(?:你)?(?:先)?(搜索|查找|筛选|过滤|定位)(?:一下)?(?:吧|啊|呀)?[,，]\s*(?=(?:你)?(?:先)?\1)/u,
    "",
  );
  // A vocative and a discourse particle can frame a spoken operator.
  // Preserve literal dictation, quoted text and the rest of the operand.
  const command = text.replace(
    /^(?:你(?:先|快点?|赶紧)?(?:给我|帮我)?|快(?:点)?(?:给我|帮我)?)(?=(?:重新)?(?:搜|查找|筛选|过滤|定位))/u,
    "",
  );
  const match =
    /^(?:((?:打开|点开)(?:一下)?(?:我的)?(?:网页|浏览器)[,， ]*(?:(?:然后|并|再)[,， ]*){0,2}|在(?:网页|浏览器)(?:里|上|中)?\s*)|(在(?:里面|这里|当前(?:页面|窗口|应用)(?:里|中)?)\s*))?((?:重新)?(?:搜索(?:一下)?|搜一下|搜一搜)|(?:查找|筛选|过滤|定位)(?:一下)?)(.*)$/u.exec(
      command,
    );
  if (!match) return;
  const [, web, local, operator, rawRest] = match;
  const rest =
    command !== text
      ? rawRest!.replace(/^[呀啊][,， ]*(?=[\p{L}\p{N}])/u, "")
      : rawRest!;
  const search = operator!.includes("搜");
  if (web && !search) return;
  return {
    web: !!web,
    local: !!local,
    search,
    text: operator! + rest,
    object: rest.trim(),
    original: web || local ? text : operator! + rest,
  };
}

// An explicit request with a known application as its location. This
// only routes speech. It cannot open the application or authorize input.
export function addressedScope(raw: string) {
  if (raw.length > 120 || /[\r\n"'「」“”‘’《》]/u.test(raw)) return;
  const m =
    /^(?:然后|现在|请|麻烦|嗯|哦|呃|[,， ])*(?:你)?帮我在([\p{L}\p{N} ]{1,32}?)(?:里面|里|中|上)(.*)$/u.exec(
      raw.trim().replace(/[。.!！]+$/u, ""),
    );
  if (
    !m ||
    matchStandaloneInstantCommand("打开" + m[1]!, "macos")?.verb !== "open_app"
  )
    return;
  return { prefix: raw.trim().replace(/[。.!！]+$/u, ""), rest: m[2]!.trim() };
}

// No destination has been spoken. Use the same short-lived, local
// continuation as other incomplete operators. Never infer a destination.
export function unfinishedDirective(raw: string) {
  const location = addressedScope(raw);
  if (location && !location.rest) return location.prefix;
  if (raw.length > 80 || /[\r\n]/u.test(raw)) return;
  return /^(?:(?:然后|那个|嗯|呃|哦|你现在|现在|你先|请|帮我|你帮我)[,， ]*)*(打开|启动|进入)(?:一下)?(?:那个|这个|我的)?[。.!！]*$/u.exec(
    raw.trim(),
  )?.[1];
}

export function searchRequest(goal: string) {
  const request = spokenRequest(goal);
  return request?.search ? request : undefined;
}

// Keep a small, local, unfinished noun phrase. Never retain dictation,
// credentials, a URL or a second command. An explicit new operator wins.
export function unfinishedPrefix(request: ReturnType<typeof spokenRequest>) {
  if (!request) return;
  const { object, original, search, web, local } = request;
  if (!object)
    return !local && search ? (web ? "在浏览器里搜索" : "搜索") : original;
  if (
    /^[\p{L}\p{N}][\p{L}\p{N} _-]{1,60}的$/u.test(object) &&
    !/密码|口令|验证码|密钥|身份证|银行卡|电话|password|secret|token|api.?key|\d{6}|然后|并且|发送|确认|提交|取消|接着|改成/iu.test(
      object,
    )
  )
    return original;
}
