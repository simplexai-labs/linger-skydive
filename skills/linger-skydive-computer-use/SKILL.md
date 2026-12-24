---
name: linger-skydive-computer-use
description: Operate macOS and Windows 11 desktops safely via Linger-Skydive's native MCP server (`linger-skydive mcp`) with AX/UIA snapping, password masking, Catmull-Rom continuous drawing, Guide overlay annotations, and <10ms AES-256-GCM cross-app memory recall.
---

# Linger-Skydive Computer Use (`linger-skydive mcp`)

Use `linger-skydive mcp` to inspect and operate a live macOS or Windows 11 desktop with full hardware safety guardrails (`SafetyGate`, `< 0.5ms` `AXSecureTextField` / `UIA_IsPassword` masking, protected credential-window suppression, and `"SKYD"` physical human takeover).

## MCP Server Configuration

Add `linger-skydive mcp` to Claude Code, Codex CLI, Cursor, or Antigravity MCP configuration:

```json
{
  "mcpServers": {
    "linger-skydive": {
      "command": "npx",
      "args": [
        "linger-skydive",
        "mcp",
        "--mode",
        "drive"
      ]
    }
  }
}
```

- On **macOS**, pass `--launch /Applications/LingerSkydive.app` to auto-spawn the native Swift companion, or `--socket /path/to/control.sock` to attach to an existing companion socket.
- On **Windows 11**, pass `--launch-win C:\path\to\skydive-helper.exe` to spawn the native Win32/WGC/WASAPI/Layered-HUD helper over private stdio.
- Switch `--mode guide` for strictly read-only visual guidance (zero physical mouse/keyboard injection; screen overlay annotations remain enabled).

## Available MCP Tools

1. **`computer_screenshot`**
   - Captures the current privacy-sanitized desktop frame (`image/jpeg`) plus active app, cursor coordinates, and AX/UIA element count.
   - Pass `roi: [x, y, width, height]` (`0..1000` `norm1000` space by default) to inspect dense 4K UI controls at 1:1 native detail.

2. **`computer_action`**
   - Pass `command` for a single deterministic Skydive DSL command in `norm1000` (`0..1000`) coordinates:
     - Pointer: `click X Y`, `double_click X Y`, `right_click X Y`, `move X Y`, `drag X1 Y1 X2 Y2`, `scroll X Y DX DY`
     - Keyboard: `type "text"`, `press "ctrl+s"`, `wait 500`
     - Zero-click HUD overlays (safe in both `Drive` and `Guide` modes): `circle X Y R cyan`, `ellipse X Y RX RY amber`, `pen X1 Y1 X2 Y2`, `marker X1 Y1 X2 Y2`, `label X Y "note"`, `clear` (omit color on `circle X Y R` in `Drive` mode to draw a physical Catmull-Rom canvas drag inside Paint/Freeform)
   - Or pass `goal` to delegate a multi-step objective to Linger-Skydive's dual-gear `[GEAR: REFLEX]` + `[GEAR: ARBITER]` VLM loop.

3. **`computer_open`**
   - Launches or focuses an installed desktop application (`target: "Calculator"`, `"Notepad"`, `"Paint"`, `"Google Chrome"`) or opens an `https://` URL.

4. **`computer_recall`**
   - Searches Linger-Skydive's AES-256-GCM `EpisodicTimelineVault` in `< 10ms` (`query: "overview"`, `"14:00-15:00"`, `"today"`, or any keyword; set `include_frames: true` to attach up to 6 matched keyframe thumbnails).

5. **`computer_delegate`**
   - Executes a bounded background CLI/shell command (`script`) via `createSafeBashRunner` without stealing foreground GUI focus.

## Recommended Workflow

1. Call `computer_screenshot` first to inspect the live screen and verify the active application.
2. Prefer `computer_delegate` for file/CLI lookups that do not require GUI clicks, and `computer_open` to launch applications cleanly.
3. For dense 4K toolbars or tiny icons, call `computer_screenshot` with `roi: [x, y, w, h]` before clicking.
4. Execute one GUI `computer_action` at a time and re-verify on a fresh `computer_screenshot` before irreversible submissions.
