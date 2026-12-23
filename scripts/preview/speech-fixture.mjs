// Generated samples only. This profile has no microphone or speaker.
import { readFileSync, realpathSync } from "node:fs";
import { resolve, join } from "node:path";
import { pathToFileURL } from "node:url";
import { speechServices, isolatedRuntime } from "./local-runtime.mjs";

export async function practiceVoice() {
  const { OpenAiCompatibleSttAdapter, OpenAiCompatibleTtsAdapter } =
    await import(pathToFileURL(resolve("core/index.js")));
  const resources = resolve("Linger Codex.app/Contents/Resources");
  const { kit } = JSON.parse(
    readFileSync(join(resources, "app/dist/main/preview-build.json"), "utf8"),
  );
  await isolatedRuntime(resources, kit).speech();
  function isolated(kind) {
    const path = resolve(
      "speech-eval/home/.local/state/localmodels",
      kind,
      "api-key",
    );
    if (
      realpathSync(path) !== path ||
      !path.startsWith(join(realpathSync("."), "speech-eval/"))
    )
      throw Error("Expected a dedicated acceptance profile");
    return readFileSync(path, "utf8").trim();
  }
  const tts = new OpenAiCompatibleTtsAdapter({
    baseUrl: "http://127.0.0.1:" + speechServices.tts.port,
    model: speechServices.tts.model,
    loopbackOnly: true,
    apiKey: isolated("tts"),
  });
  const stt = new OpenAiCompatibleSttAdapter({
    baseUrl: "http://127.0.0.1:" + speechServices.speech.port,
    model: speechServices.speech.model,
    loopbackOnly: true,
    apiKey: isolated("speech"),
  });

  return { stt, tts };
}
