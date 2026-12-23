import { describe, expect, it } from "vitest";
import {
  InstantCommandMatcher,
  requestedAppLaunch,
  requestsConversationalAnswer,
} from "./instant-commands.js";

describe("explicit app launches", () => {
  const context = new Set(["browser.chrome"]);
  const matcher = new InstantCommandMatcher(() => context);
  it("resolves generic browser only from the local HTTPS handler", () => {
    expect(requestedAppLaunch("open the browser")).toBeUndefined();
    expect(
      requestedAppLaunch(
        "open the browser",
        new Set(["browser.safari", "browser.chrome"]),
      ),
    ).toBeUndefined();
    expect(
      requestedAppLaunch("open the browser", new Set(["browser.safari"])),
    ).toMatchObject({ app: "Safari", bundleId: "com.apple.Safari" });
  });

  it.each([
    ["\u6253\u5f00\u6d4f\u89c8\u5668", "Google Chrome", "com.google.Chrome"],
    ["open the browser", "Google Chrome", "com.google.Chrome"],
    ["please open Chrome", "Google Chrome", "com.google.Chrome"],
    [
      "\u6253\u5f00\u8c37\u6b4c\u6d4f\u89c8\u5668",
      "Google Chrome",
      "com.google.Chrome",
    ],
    ["\u6253\u5f00\u8ba1\u7b97\u5668", "Calculator", "com.apple.calculator"],
    ["\u6253\u5f00\u5907\u5fd8\u5f55", "Notes", "com.apple.Notes"],
    ["open Calendar", "Calendar", "com.apple.iCal"],
    [
      "\u6253\u5f00\u63d0\u9192\u4e8b\u9879",
      "Reminders",
      "com.apple.reminders",
    ],
  ])(
    "keeps standalone launches on the existing instant route: %s",
    (text, app, bundleId) => {
      expect(matcher.prepare(text, "norm1000")?.scriptedInstantLines).toEqual([
        'open "' + app + '"',
        'done "Opened ' + app + '"',
      ]);
      expect(requestedAppLaunch(text, context)).toEqual({
        app,
        bundleId,
        remainder: "",
      });
    },
  );

  it.each([
    [
      "\u5e2e\u6211\u6253\u5f00\u8ba1\u7b97\u5668\u8ba1\u7b97 98*98",
      "Calculator",
      "com.apple.calculator",
      "\u8ba1\u7b97 98*98",
    ],
    [
      "\u8bf7\u6253\u5f00\u8ba1\u7b97\u5668\uff0c\u7136\u540e\u7b97\u4e00\u4e0b 78 \u00d7 9\u3002",
      "Calculator",
      "com.apple.calculator",
      "\u7b97\u4e00\u4e0b 78 \u00d7 9\u3002",
    ],
    [
      "\u6253\u5f00\u8ba1\u7b97\u5668\u7b97 98 \u00d7 98",
      "Calculator",
      "com.apple.calculator",
      "\u7b97 98 \u00d7 98",
    ],
    [
      "\u6253\u5f00\u8ba1\u7b97\u5668\u5e2e\u6211\u7b97 98 \u00d7 98",
      "Calculator",
      "com.apple.calculator",
      "\u5e2e\u6211\u7b97 98 \u00d7 98",
    ],
    [
      "\u6253\u5f00\u8ba1\u7b97\u5668\u7136\u540e\u7b97 98 \u00d7 98",
      "Calculator",
      "com.apple.calculator",
      "\u7b97 98 \u00d7 98",
    ],
    [
      "\u6253\u5f00\u8ba1\u7b97\u5668\u7b9798\u4e58\u4ee598",
      "Calculator",
      "com.apple.calculator",
      "\u7b9798\u4e58\u4ee598",
    ],
    [
      "\u6253\u5f00\u6d4f\u89c8\u5668\u641c\u7d22\u4e00\u4e0b\u9ec4\u4ec1\u52cb",
      "Google Chrome",
      "com.google.Chrome",
      "\u641c\u7d22\u4e00\u4e0b\u9ec4\u4ec1\u52cb",
    ],
    [
      "\u6253\u5f00 Chrome\uff0c\u641c\u7d22 OpenAI",
      "Google Chrome",
      "com.google.Chrome",
      "\u641c\u7d22 OpenAI",
    ],
    [
      "\u6253\u5f00\u65e5\u5386\u5e2e\u6211\u5728 12 \u6708 23 \u65e5\u8bbe\u7f6e\u4e00\u4e2a event \u63d0\u9192\u6211\u5f00\u4f1a",
      "Calendar",
      "com.apple.iCal",
      "\u5e2e\u6211\u5728 12 \u6708 23 \u65e5\u8bbe\u7f6e\u4e00\u4e2a event \u63d0\u9192\u6211\u5f00\u4f1a",
    ],
    [
      "\u6253\u5f00\u65e5\u5386\u5728 12 \u6708 23 \u65e5\u52a0\u4e00\u4e2a\u5907\u5fd8\u63d0\u9192\u6211\u5f00\u4f1a",
      "Calendar",
      "com.apple.iCal",
      "\u5728 12 \u6708 23 \u65e5\u52a0\u4e00\u4e2a\u5907\u5fd8\u63d0\u9192\u6211\u5f00\u4f1a",
    ],
    [
      "\u6253\u5f00\u5907\u5fd8\u5f55\u5199\u4e00\u9996\u5c0f\u8bd7",
      "Notes",
      "com.apple.Notes",
      "\u5199\u4e00\u9996\u5c0f\u8bd7",
    ],
    [
      "\u6253\u5f00\u63d0\u9192\u4e8b\u9879\u5e76\u65b0\u5efa\u4e00\u4e2a\u63d0\u9192\u660e\u5929\u5f00\u4f1a",
      "Reminders",
      "com.apple.reminders",
      "\u65b0\u5efa\u4e00\u4e2a\u63d0\u9192\u660e\u5929\u5f00\u4f1a",
    ],
    [
      "\u8bf7\u5e2e\u6211\u6253\u5f00\u63d0\u9192\u4e8b\u9879\u63d0\u9192\u6211\u660e\u5929\u5f00\u4f1a",
      "Reminders",
      "com.apple.reminders",
      "\u63d0\u9192\u6211\u660e\u5929\u5f00\u4f1a",
    ],
    [
      "Open Reminders and remind me to read",
      "Reminders",
      "com.apple.reminders",
      "remind me to read",
    ],
    [
      "Open Calculator and compute 98 * 98",
      "Calculator",
      "com.apple.calculator",
      "compute 98 * 98",
    ],
    [
      "Please open the browser and search for Ada Lovelace",
      "Google Chrome",
      "com.google.Chrome",
      "search for Ada Lovelace",
    ],
    [
      "open Google Chrome, then search for Rocket Science.",
      "Google Chrome",
      "com.google.Chrome",
      "search for Rocket Science.",
    ],
    [
      "open Calendar and create a meeting on December 23",
      "Calendar",
      "com.apple.iCal",
      "create a meeting on December 23",
    ],
    [
      "open Notes and write a short poem",
      "Notes",
      "com.apple.Notes",
      "write a short poem",
    ],
    [
      "open Reminders and add a reminder to call Pat",
      "Reminders",
      "com.apple.reminders",
      "add a reminder to call Pat",
    ],
  ])(
    "keeps the rest of the assignment on the planner path: %s",
    (text, app, bundleId, remainder) => {
      expect(matcher.prepare(text, "norm1000")).toBeUndefined();
      expect(requestedAppLaunch(text, context)).toEqual({
        app,
        bundleId,
        remainder,
      });
    },
  );

  it.each([
    "open Calculator and compute 5/2",
    "\u6253\u5f00\u8ba1\u7b97\u5668\u8ba1\u7b975/2",
    "calculate 5/2",
  ])("keeps an operational calculation quiet: %s", (text) => {
    expect(requestsConversationalAnswer(text, false)).toBe(false);
  });
  it.each([
    "\u6253\u5f00\u6d4f\u89c8\u5668\u641c\u7d22\u5929\u6c14\u544a\u8bc9\u6211\u7ed3\u679c",
    "\u6253\u5f00\u6d4f\u89c8\u5668\u641c\u7d22\u9ec4\u4ec1\u52cb\u5708\u9009\u5934\u50cf",
    "open Chrome and search for news tell me more",
    "open Chrome and search for cats summarize results",
    "\u4e0d\u8981\u6253\u5f00\u6d4f\u89c8\u5668",
    "\u6253\u5f00\u6d4f\u89c8\u5668\uff0c\u4e0d\uff0c\u522b\u6253\u5f00",
    "\u6253\u5f00\u6d4f\u89c8\u5668\u641c\u7d22\u5929\u6c14\u4e0d\u8981\u6253\u5f00",
    "\u6253\u5f00\u8ba1\u7b97\u5668\u8ba1\u7b97 1+2 \u5417",
    "\u6253\u5f00\u8ba1\u7b97\u5668\u7b97\u4e86",
    "\u6253\u5f00\u65e5\u5386\u5417",
    "\u6253\u5f00\u6d4f\u89c8\u5668\u641c\u7d22\u5929\u6c14\uff1f",
    "\u6253\u5f00\u6d4f\u89c8\u5668\u641c\u7d22\u680f",
    "\u6253\u5f00\u6d4f\u89c8\u5668\u641c\u7d22\u7ed3\u679c",
    "\u6253\u5f00\u6d4f\u89c8\u5668\u641c\u7d22\u5929\u6c14\u7136\u540e\u6253\u5f00\u7b2c\u4e00\u4e2a\u7ed3\u679c",
    "\u6253\u5f00\u6d4f\u89c8\u5668\u641c\u7d22\u5929\u6c14\u5982\u679c\u6709\u7f51\u7edc",
    "\u6253\u5f00\u6d4f\u89c8\u5668\u641c\u7d22\u5929\u6c14\u6539\u6210\u660e\u5929",
    "\u6253\u5f00\u5907\u5fd8\u5f55\u5199\u4e00\u9996\u8bd7\u5e76\u53d1\u9001",
    "\u6253\u5f00\u65e5\u5386\u5220\u9664\u4e8b\u9879",
    "\u6253\u5f00\u65e5\u5386\u5728\u540e\u53f0\u8bbe\u7f6e\u4e00\u4e2a\u4f1a\u8bae",
    "\u628a\u6253\u5f00\u65e5\u5386\u8f93\u5165\u5230\u641c\u7d22\u6846",
    "\u8f93\u5165\u4e00\u6bb5\u2018\u6253\u5f00\u6d4f\u89c8\u5668\u2019\u6587\u672c",
    "\u6253\u5f00\u201c\u6d4f\u89c8\u5668\u201d\u641c\u7d22\u65b0\u95fb",
    "\u6253\u5f00\u8ba1\u7b97\u5668\u4e13\u4e1a\u7248\u8ba1\u7b971+2",
    "\u6253\u5f00\u8ba1\u7b97\u5668\u8ba1\u7b97\u5668",
    "\u6253\u5f00\u65e5\u5386\u6216\u63d0\u9192\u4e8b\u9879",
    "\u6253\u5f00\u6d4f\u89c8\u5668\u641c\u7d22\u4e00\u4e0b",
    "\u6253\u5f00\u6d4f\u89c8\u5668\u641c\u7d22\u4e00\u4e0b\u7ed3\u679c",
    "\u6253\u5f00\u5907\u5fd8\u5f55\u5199\u4e0b",
    "\u6253\u5f00\u6d4f\u89c8\u5668\u641c\u7d22\u65b0\u95fb\u5047\u5982\u6709\u7f51\u7edc",
    "\u6253\u5f00\u6d4f\u89c8\u5668\u641c\u7d22\u5929\u6c14\u662f\u5426\u53ef\u4ee5",
    "\u6253\u5f00\u5907\u5fd8\u5f55\u5199\u4e00\u9996\u8bd7\u53d1\u7ed9\u6211",
    "\u6253\u5f00\u5907\u5fd8\u5f55\u5199\u4e00\u9996\u8bd7\u4e4b\u540e\u5173\u673a",
    "\u6253\u5f00\u65e5\u5386\u8bbe\u7f6e\u4e00\u4e2a\u4f1a\u8bae\u524d\u63d0\u662f\u6211\u6709\u7a7a",
    "\u6253\u5f00\u6d4f\u89c8\u5668\u641c\u7d22\u5929\u6c14\u6539\u7528\u5176\u4ed6\u5e94\u7528",
    "open Notes and write a poem before calling Sam",
    "open Chrome and search for news provided I am online",
    "open Chrome and search for news without logging in",
    "open Calendar and add an event also invite Pat",
    "open Calendar and schedule a meeting unless I say otherwise",
    "open Notepad and write hello",
    "open Chrome Canary and search for news",
    "open ChromeBeta and search for news",
    "open Calculator.app and compute 3+4",
    "open the browser in the background",
    "open Notes and write a poem in the background",
    "open Notes and write a poem if you can",
    "open Notes and write a poem instead",
    "open Chrome and search for cats or open Notes",
    "open Chrome and search for cats and click a link",
    "open Chrome and search for cats, no wait",
    "open Chrome and search for cats then delete history",
    "open Chrome and search for cats?",
    "open Chrome and search for",
    "open Chrome and search for delete",
    "open Calendar and add a reminder then send it",
    "open Notes and write a poem and publish it",
    "open Notes and write a poem\nopen Calendar",
    "Open Notes and write 'open Calendar'",
    'type "open Calendar"',
    'open "Notes"',
    "could you open Notes?",
    "do not open the browser",
    "open Calculator and compute hello",
    "open Terminal",
    "open https://example.test",
    "open Notes\u200b and write a poem",
  ])("does not split ambiguous or unsupported input: %s", (text) => {
    expect(requestedAppLaunch(text, context)).toBeUndefined();
  });
});
