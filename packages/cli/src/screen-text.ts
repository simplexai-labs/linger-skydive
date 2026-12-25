import { execFile } from "node:child_process";
import type { ScreenTextLookup } from "@linger-skydive/core";

// Same signed companion, no new capture. Input and output stay on local pipes.
// Never include a screenshot, user text, or OCR result in process arguments.
export function createScreenTextLookup(companion: string): ScreenTextLookup {
  return async (frame, literal, signal, match) => {
    if (
      frame.secureInput ||
      !literal.trim() ||
      /[\r\n]/u.test(literal) ||
      Buffer.byteLength(literal) > 512 ||
      !frame.jpeg.length ||
      frame.jpeg.length > 7 * 1024 * 1024
    )
      return [];
    signal.throwIfAborted();
    return new Promise((resolve, reject) => {
      const fail = () => reject(new Error("Local text lookup unavailable"));
      const child = execFile(
        companion,
        ["--lookup-screen-text"],
        {
          signal,
          timeout: 1050,
          maxBuffer: 32768,
          encoding: "utf8",
          env: { PATH: "/usr/bin:/bin" },
        },
        (err, stdout) => {
          if (err || signal.aborted) return fail();
          try {
            const data: unknown = JSON.parse(stdout);
            if (!Array.isArray(data) || data.length > 80) return fail();
            const hits: [number, number, number, number][] = [];
            for (const box of data) {
              if (
                !Array.isArray(box) ||
                box.length !== 4 ||
                !box.every(
                  (n) =>
                    typeof n === "number" &&
                    Number.isFinite(n) &&
                    n >= 0 &&
                    n <= 1,
                )
              )
                return fail();
              hits.push(box as [number, number, number, number]);
            }
            resolve(hits);
          } catch {
            fail();
          }
        },
      );
      child.stdin?.on("error", fail);
      child.stdin?.end(
        Buffer.concat([
          Buffer.from((match === "label" ? "\n" : "") + literal + "\n"),
          frame.jpeg,
        ]),
      );
    });
  };
}
