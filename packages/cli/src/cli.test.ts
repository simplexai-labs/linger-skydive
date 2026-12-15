import { describe, expect, it } from "vitest";
import { main } from "./cli.js";
import { parseServeOptions, runDoctor } from "./commands.js";

describe("@open-skydive/cli", () => {
  it("parses serve options from argv and env cleanly", () => {
    const opts = parseServeOptions(
      ["--provider", "openai", "--model", "gpt-4.1", "--mode", "guide"],
      { OPENAI_API_KEY: "sk-test" },
    );
    expect(opts.provider).toBe("openai");
    expect(opts.model).toBe("gpt-4.1");
    expect(opts.mode).toBe("guide");
    expect(opts.apiKey).toBe("sk-test");
  });

  it("runs doctor and help cleanly", async () => {
    const doctor = runDoctor({});
    expect(doctor.ok).toBe(true);
    expect(await main(["--help"], {})).toBe(0);
  });
});
