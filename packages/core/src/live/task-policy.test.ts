import { describe, expect, it } from "vitest";
import {
  askForControl,
  goalRequirement,
  clarificationAnswer,
} from "./task-policy.js";

describe("user goal constraints", () => {
  it.each([
    ["Click Apply if enabled. Never click any other button.", "conditional"],
    ["如果有空位才点预约，别点其他选项", "conditional"],
    [
      "Click Apply if enabled. Never click any other button. | Live user updates: do not click",
      "read_only",
    ],
    ["Do not click any other icon if the button disappears", "read_only"],
    ["Click an item | Live user updates: 不要点，只告诉我在哪", "read_only"],
    ["Click Send | Live user updates: 先别点", "read_only"],
    ["Point to the button, then click it", "click"],
    ["点击页面上loin。", "click"],
    ["Login 是什么", "other"],
    ['Type "do not click"', "operation"],
    ["Highlight Save", "read_only"],
    ["Click Sav, do not click Cancel | Live user updates: Save", "click"],
    ["Click Sav, do not click Cancel | Live user updates: Cancel", "read_only"],
    [
      "Click Save | Live user updates: Wait, don't click Save, click Cancel instead",
      "click",
    ],
    ["点击保存 | Live user updates: 别点保存，改点取消", "click"],
    [
      "Click Save | Live user updates: don't click Save -> Click Cancel",
      "click",
    ],
    [
      "Click Save | Live user updates: click Cancel -> do not click",
      "read_only",
    ],
    ["Click Save | Live user updates: don't click -> Save", "read_only"],
    ["Click Save | Live user updates: just tell me where it is", "read_only"],
    ["Don't click Save, click Cancel instead", "click"],
    ["不要点击保存，点击取消", "click"],
    ["Don't click Save, click Save instead", "read_only"],
    ["Don't click Save or Cancel", "read_only"],
    ["Do not click Save or click Cancel", "read_only"],
    [
      "Click 'Deploy Release' ONLY if this dashboard is Production. If it says Staging, stop and do NOT click.",
      "conditional",
    ],
    ["Click Submit if valid; otherwise do not click.", "conditional"],
    ["如果可用就点击保存，否则不要点击。", "conditional"],
    ["If the button is disabled, do not click.", "read_only"],
    ["Open Settings and click Save, do not click Reset", "click"],
    ["Open Settings and click Save, do not click Save", "read_only"],
    ["Click Save, do not click Cancel or Delete", "click"],
    ["Click Save, do not click Cancel or Save", "read_only"],
    ["Click Save, do not click Cancel and do not click Delete", "click"],
    ["Click Save, do not click Cancel and do not click Save", "read_only"],
    ["Click 'Save', don't click 'Save As'", "click"],
    ["Click 'Save', don't click Save", "read_only"],
    ["Type 'do not click' into the search box", "operation"],
    ["Type ‘don’t click Save’ into the search box", "operation"],
    ["输入'不要点击'到搜索框", "operation"],
    ["Don't click 'Save', don't click 'Delete'", "read_only"],
    ["Don’t click Save. Don’t click Cancel.", "read_only"],
    ["If enabled, click Submit, otherwise do not click", "conditional"],
    [
      "Click Sav, do not click Cancel | Live user updates: 对，就是 Save",
      "click",
    ],
    [
      "Click Sav, do not click Cancel | Live user updates: Yes, Cancel",
      "read_only",
    ],
    ["Click Sav, do not click Cancel | Live user updates: Save As", "click"],
    ["Uncheck `Read-only` option in the file properties.", "operation"],
    ["Set 'Auto Save' to 'off'", "operation"],
    ["Type `do not click`", "operation"],
    ["Click Save, do not click Cancel, Reset or Save", "read_only"],
    ["Click Save, do not click Cancel, Reset or Delete", "click"],
    ["Do not click Save, Cancel or Delete", "read_only"],
    ["Look for Save, don't click Cancel", "read_only"],
    ["别点保存，改为点取消", "click"],
    ["Click Save | Live user updates: open Settings instead", "operation"],
    ["Click on Save, do not click the Save button", "read_only"],
    ["Please open Settings without clicking Reset", "operation"],
    ["Type ' | Live user updates: do not click' here", "operation"],
    [
      "Click Save | Live user updates: don't click Save -> Save As",
      "read_only",
    ],
    [
      "Click Save, do not click Cancel | Live user updates: Cancel.",
      "read_only",
    ],
    ["Click Settings and click Save, do not click Save", "read_only"],
    ["Click Save then click Close, do not click Save", "read_only"],
    ["Click 'Save and Close', do not click Save", "click"],
    ["Click Save | Live user updates: just point it out", "read_only"],
    ["Click Save | Live user updates: cancel the click", "read_only"],
    ["Click Save, don't click Save if disabled", "conditional"],
    ["不要点保存改点取消", "click"],
    ["Don't click Save click Cancel instead", "click"],
    ["WAIT, STOP! Do NOT click it. Click 'Cancel' instead!", "click"],
    ["Don't click that, click Cancel instead", "click"],
    [
      "Click Save | Live user updates: Wait, don't click that, click Cancel instead",
      "click",
    ],
    ["不要点击这个，点击取消", "click"],
    ["别点那个，改点取消", "click"],
    ["点击提交，不要点击任何其他按钮", "click"],
    ["点击保存，不要直接点击取消", "click"],
    ["Click Save, do not accidentally click Cancel", "click"],
    ["Click Save, do not accidentally click Save", "read_only"],
    ["Don't click Cancel and click Save", "click"],
    ["Click Save, do not click that button", "click"],
    ["Do not accidentally click Cancel", "read_only"],
    ["不要直接点击取消", "read_only"],
    ["Don't click it", "read_only"],
    [
      "Click Sav, do not click Cancel | Live user updates: Save Changes -> Cancel",
      "read_only",
    ],
    [
      'Click Sav, do not click Delete | Live user updates: "Save Changes" -> "Delete"',
      "read_only",
    ],
    [
      'Click Sav, do not click Delete | Live user updates: "Save Changes" -> do not click',
      "read_only",
    ],
    [
      'Click Sav, do not click Delete | Live user updates: "Save Changes" -> click Export',
      "click",
    ],
    ["Click the Read-Only Mode tab", "click"],
    ["Click Save in the read-only document", "click"],
    ["Click Save, don't click the Read-only field", "click"],
    ["点击只读文件的属性，不要点删除", "click"],
    ["Do not click Cancel, can you open Settings instead?", "operation"],
    ["别点这个，点‘取消’", "click"],
    ["不要点击取消，点击这个", "click"],
    ["点击那个，别点别的", "click"],
    [
      'Click Save, do not click Reset | Live user updates: "Reset"',
      "read_only",
    ],
    ["Click Save if enabled. Do not click anything.", "read_only"],
    ["Click Save if enabled. Do not click Save.", "read_only"],
    ["Click Save, never click it again", "read_only"],
    ["Click Save. Do NOT click anywhere on the page.", "read_only"],
    ["Click Save | Live user updates: Wait, stop clicking!", "read_only"],
    ["Click Submit, do not click anything else", "click"],
    ["Click Submit, do not click Cancel", "click"],
    ['Click "Submit", do not click "Cancel"', "click"],
    ['Click "Submit", do not click "Submit"', "read_only"],
    ['Click Submit, do not click "Submit"', "read_only"],
    ["Click Submit, do not click Submit", "read_only"],
    ["Click Submit, do not click anything", "read_only"],
    ["Click Submit, never click it", "read_only"],
    ["Drag the slider without clicking Reset", "operation"],
    ["Click Save, do not click Save As", "click"],
    ["Click Save As, do not click Save", "click"],
    ["Click Export, do not click Export All", "click"],
    ["Click Login, do not click Login History", "click"],
    ["点击保存，不要点击保存为", "click"],
    ["点击保存为，不要点击保存", "click"],
    ["Click Save twice, do not click Save", "read_only"],
    ["Click Save, do not click Save again", "read_only"],
    ["Click Save, do not click Save or Cancel", "read_only"],
    ["Turn off alerts, do not turn off alerts", "read_only"],
    ["Click the Save button, do not press Save", "read_only"],
    ["Click Submit, do not press Cancel", "click"],
    ["Select Submit, do not click Cancel", "operation"],
    ["Toggle Dark Mode, do not click Reset", "operation"],
    ["Toggle Dark Mode, do not toggle Dark Mode", "read_only"],
    ["Check the Archive checkbox, do not click Delete", "operation"],
    ["Disable Read-Only", "operation"],
    ["Disable Read-Only Mode in Settings", "operation"],
    ["Uncheck Read-Only", "operation"],
    ["关闭只读模式", "operation"],
    ["取消勾选只读，不要点击重置", "operation"],
    ["不要关闭只读模式", "read_only"],
    ["Read-only audit: Click Save, do not click Cancel", "read_only"],
    ["只读检查：点击保存，不要点击取消", "read_only"],
    ["Do not enable Read-Only", "read_only"],
    ["Toggle Dark Mode", "operation"],
    ["Press Enter", "operation"],
    ["Close Settings", "operation"],
    ["Select Downloads", "operation"],
    ["turn on autosave", "operation"],
    ["请点击保存，不要点击取消", "click"],
    ["请点击保存，不要点击保存", "read_only"],
  ])("recognizes %s as %s", (goal, expected) => {
    expect(goalRequirement(goal)).toBe(expected);
  });
  it.each(["Save", "Submit", "Close", "Delete", "Send", "Open", "OK", "登录"])(
    "matches the entire label %s",
    (name) => {
      expect(clarificationAnswer(name, "Which control?", [name])).toBe(
        "resume",
      );
      expect(
        clarificationAnswer(name, "Which control?", [name + "记录"]),
      ).not.toBe("resume");
    },
  );
  it("distinguishes open questions from candidate selection and prose", () => {
    expect(clarificationAnswer("Login", askForControl.en)).toBe("resume");
    expect(clarificationAnswer("登录", askForControl.zh)).toBe("resume");
    expect(clarificationAnswer("Yes, location", askForControl.en)).not.toBe(
      "resume",
    );
    expect(clarificationAnswer("OK", askForControl.en)).toBe("ambiguous");
    expect(clarificationAnswer("Yes", "Did you mean Yes?", ["Yes"])).toBe(
      "ambiguous",
    );
    expect(clarificationAnswer("登录", "你指登录记录吗？")).not.toBe("resume");
    expect(
      clarificationAnswer("Login", "Did you mean Login?", ["Logout"]),
    ).not.toBe("resume");
  });
  it("resumes only the named control", () => {
    expect(clarificationAnswer("对，就是 Login", "你指 Login 吗？")).toBe(
      "resume",
    );
    expect(
      clarificationAnswer("对，就是 Login", "你指 LoginHistory 吗？"),
    ).toBeUndefined();
    expect(clarificationAnswer("对", "你指 Login 吗？")).toBe("ambiguous");
    expect(clarificationAnswer("算了", "你指 Login 吗？")).toBe("cancel");
  });
});
