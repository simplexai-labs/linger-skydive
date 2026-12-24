// Only remove a browser lead-in immediately followed by an explicit search.
// Never reinterpret a launch, a vague "open it" or a correction as a query.
export function searchRequest(goal: string) {
  if (/[\r\n]/u.test(goal) || goal.length > 120) return;
  const text = goal
    .normalize("NFKC")
    .trim()
    .replace(
      /^(?:(?:呃+|嗯+|哦+|啊+|你现在|现在|然后|请|帮我|麻烦|你帮我)[,，\s]*)+/u,
      "",
    )
    .replace(/[。！!]+$/u, "")
    .trim();
  const match =
    /^((?:打开(?:一下)?(?:网页|浏览器)[,， ]*(?:(?:然后|并|再)[,， ]*)?|在(?:网页|浏览器)(?:里|上|中)?\s*))?((?:重新)?(?:搜索(?:一下)?|搜一下|搜一搜))(.*)$/u.exec(
      text,
    );
  if (!match) return;
  return {
    web: !!match[1],
    text: match[2]! + match[3]!,
    empty: !match[3]!.trim(),
  };
}
