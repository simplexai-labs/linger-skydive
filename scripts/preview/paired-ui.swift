// Narrow M5 acceptance probe. No screen recording in the background. A capture
// is restricted to the practice sheet plus one named, visible Skydive surface.
// Activation, click targets and submission are separate, operator-checked steps.
import AppKit
import ApplicationServices
import Carbon.HIToolbox
import CryptoKit
import ScreenCaptureKit

private enum Surface: String, CaseIterable {
    case preview, official, practice
    var bundles: [String] {
        switch self {
        case .preview:
            return [
                "com.simplexai.linger.desktop.skydivecodexm5.helper",
                "com.simplexai.linger.desktop.skydivecodexm5",
                "com.simplexai.linger.desktop.skydivecodexlab.helper",
                "com.simplexai.linger.desktop.skydivecodexlab.companion",
                "com.simplexai.linger.desktop.skydivecodexlab",
                "com.heylinger.skydive.codexpreviewlab",
                "com.heylinger.skydive.codexpreview",
            ]
        case .official:
            return ["com.openai.sky.dive"]
        case .practice:
            return [
                "com.simplexai.linger.desktop.skydivecodexlab.fixture",
                "com.heylinger.skydive.codexpreview.fixture",
            ]
        }
    }
    var app: NSRunningApplication? {
        let path: URL
        switch self {
        case .official:
            path = FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent(".codex/skydive/Skydive.app")
        case .preview:
            path = URL(fileURLWithPath: "Linger Codex.app/Contents/Resources/skydive/LingerSkydive.app")
        case .practice:
            path = URL(fileURLWithPath: "staged/FixtureApp.app")
        }
        let expectedPath = path.resolvingSymlinksInPath().path
        let instances = bundles.flatMap {
            NSRunningApplication.runningApplications(withBundleIdentifier: $0)
        }.filter {
            !$0.isTerminated &&
              $0.bundleURL?.resolvingSymlinksInPath().path == expectedPath
        }
        guard instances.count == 1 else { return nil }
        return instances[0]
    }
    static func of(_ pid: pid_t) -> Surface? {
        allCases.first { $0.app?.processIdentifier == pid }
    }
}

private enum Check: Error {
    case locked, noPractice, missingPanel, invalidArguments, targetChanged, permission, capture
    case multipleDisplays, secureInput, notEmpty, noEditor, unverifiedDraft, unavailable
}
private func unlocked() -> Bool {
    guard let info = CGSessionCopyCurrentDictionary() as? [String: Any],
          (info[kCGSessionUserIDKey] as? NSNumber)?.uint32Value == getuid(),
          info[kCGSessionOnConsoleKey] as? Bool == true,
          info[kCGSessionLoginDoneKey] as? Bool == true else { return false }
    return info["CGSSessionScreenIsLocked"] as? Bool != true
}
private func emit(_ entry: [String: Any]) {
    if let data = try? JSONSerialization.data(withJSONObject: entry, options: [.sortedKeys]) {
        print(String(decoding: data, as: UTF8.self))
    }
}

private struct Window {
    let id: CGWindowID
    let pid: pid_t
    let level: Int
    let rect: CGRect
    let surface: Surface

    static func visible() -> [Window] {
        guard unlocked(), let source = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements],
                                                                  kCGNullWindowID) as? [[String: Any]] else { return [] }
        let owners: [pid_t: Surface] = Dictionary(uniqueKeysWithValues: Surface.allCases.compactMap { role in
            role.app.map { ($0.processIdentifier, role) }
        })
        return source.compactMap { w in
            guard let pid = (w[kCGWindowOwnerPID as String] as? NSNumber)?.int32Value, let s = owners[pid],
                  let id = (w[kCGWindowNumber as String] as? NSNumber)?.uint32Value,
                  let level = w[kCGWindowLayer as String] as? Int,
                  (w[kCGWindowAlpha as String] as? Double ?? 1) > 0.01,
                  let b = w[kCGWindowBounds as String] as? [String: Double],
                  let x = b["X"], let y = b["Y"], let width = b["Width"], let height = b["Height"],
                  width > 8, height > 8 else { return nil }
            return Window(id: id, pid: pid, level: level, rect: CGRect(x:x, y:y, width:width, height:height), surface:s)
        }
    }
    static func practice(for target: Surface) throws -> Window {
        guard unlocked() else { throw Check.locked }
        guard let front = NSWorkspace.shared.frontmostApplication?.processIdentifier,
              let surface = Surface.of(front), surface == .practice || surface == target else { throw Check.targetChanged }
        let bounds = CGDisplayBounds(CGMainDisplayID())
        guard let board = visible().first(where: {
            $0.surface == .practice && $0.level == 0 && $0.rect.contains(bounds.insetBy(dx: 2, dy: 2))
        }) else { throw Check.noPractice }
        return board
    }
}

private func attribute(_ item: AXUIElement, _ key: String) -> CFTypeRef? {
    var value: CFTypeRef?
    guard AXUIElementCopyAttributeValue(item, key as CFString, &value) == .success else { return nil }
    return value
}
private func describeControls(_ surface: Surface, pid: pid_t) {
    let root = AXUIElementCreateApplication(pid)
    AXUIElementSetMessagingTimeout(root, 0.15)
    var budget = 180
    let allowed = ["Skydive", "Listening", "Stop", "Send", "Microphone", "Cancel", "Working", "Ready",
                   "Turn on microphone", "Stop task", "Skydive Practice", "领取一张", "保存姓名", "模拟支付 ¥88"]
    func visit(_ item: AXUIElement, _ depth: Int) {
        guard depth < 10, budget > 0, unlocked() else { return }
        budget -= 1
        let role = attribute(item, kAXRoleAttribute) as? String ?? ""
        guard attribute(item, kAXSubroleAttribute) as? String != "AXSecureTextField" else { return }
        if ["AXWindow", "AXButton", "AXTextArea", "AXTextField", "AXStaticText", "AXMenuButton"].contains(role) {
            var row: [String: Any] = ["role":role, "depth":depth, "surface":surface.rawValue]
            if let tag = [kAXTitleAttribute, kAXDescriptionAttribute, kAXPlaceholderValueAttribute]
                .compactMap({ attribute(item, $0) as? String }).first(where: { allowed.contains($0) }) { row["control"] = tag }
            if attribute(item, kAXFocusedAttribute) as? Bool == true { row["focused"] = true }
            if role == "AXTextArea" || role == "AXTextField" {
                row["enabled"] = (attribute(item, kAXEnabledAttribute) as? Bool).map(String.init) ?? "none"
                row["empty"] = (attribute(item, kAXValueAttribute) as? String) == ""
                var writable = DarwinBoolean(false)
                row["editable"] = AXUIElementIsAttributeSettable(item, kAXSelectedTextAttribute as CFString, &writable) == .success && writable.boolValue
            }
            if role == "AXStaticText", let label = attribute(item, kAXValueAttribute) as? String {
                let hits = ["Q7M4","K8P2","7 月 16 日","8 月 23 日"].filter { label.contains($0) }
                if !hits.isEmpty { row["matches"] = hits }
            }
            var origin = CGPoint.zero, size = CGSize.zero
            if let pt = attribute(item,kAXPositionAttribute), CFGetTypeID(pt) == AXValueGetTypeID(),
               AXValueGetValue(pt as! AXValue, .cgPoint, &origin),
               let wh = attribute(item,kAXSizeAttribute), CFGetTypeID(wh) == AXValueGetTypeID(),
               AXValueGetValue(wh as! AXValue, .cgSize, &size) {
                row["rect"] = [origin.x, origin.y, size.width, size.height]
            }
            emit(row)
        }
        for child in attribute(item, kAXChildrenAttribute) as? [AXUIElement] ?? [] { visit(child, depth + 1) }
    }
    for window in attribute(root, kAXWindowsAttribute) as? [AXUIElement] ?? [] { visit(window, 0) }
}

// This runner can only enter the shared synthetic practice requests. It has
// no arbitrary keyboard, mouse or approval command. Never read the clipboard.
@MainActor private func guide(_ pid: pid_t, step: String) throws {
    guard try Window.practice(for: .preview).surface == .practice,
          let windows = attribute(AXUIElementCreateApplication(pid), kAXWindowsAttribute) as? [AXUIElement],
          let window = windows.first(where: { item in
              var size = CGSize.zero
              guard let box = attribute(item, kAXSizeAttribute), CFGetTypeID(box) == AXValueGetTypeID() else { return false }
              return attribute(item, kAXTitleAttribute) as? String == "Skydive" &&
                  AXValueGetValue(box as! AXValue, .cgSize, &size) && size == CGSize(width: 620, height: 530)
          }) else { throw Check.missingPanel }
    var nodes: [AXUIElement] = []
    func visit(_ item: AXUIElement, _ depth: Int) {
        guard depth < 10, nodes.count < 160 else { return }
        nodes.append(item)
        for child in attribute(item, kAXChildrenAttribute) as? [AXUIElement] ?? [] { visit(child, depth + 1) }
    }
    visit(window, 0)
    func find(_ role: String, _ label: String? = nil) -> [AXUIElement] {
        nodes.filter { item in
            guard attribute(item, kAXRoleAttribute) as? String == role,
                  attribute(item, kAXEnabledAttribute) as? Bool != false else { return false }
            guard let label else { return true }
            return [kAXTitleAttribute, kAXDescriptionAttribute, kAXIdentifierAttribute].contains {
                attribute(item, $0) as? String == label
            }
        }
    }
    func single(_ list: [AXUIElement]) throws -> AXUIElement {
        guard list.count == 1 else { throw Check.targetChanged }
        return list[0]
    }
    let result: AXError
    switch step {
    case "front":
        guard Surface.preview.app?.activate(options: []) == true else { throw Check.targetChanged }
        result = AXUIElementPerformAction(window, kAXRaiseAction as CFString)
    case "next":
        let button = try single(find("AXButton", "guide.continue"))
        result = AXUIElementPerformAction(button, kAXPressAction as CFString)
    case "amount":
        let field = try single(find("AXTextField"))
        guard attribute(field, kAXValueAttribute) as? String == "" else { throw Check.notEmpty }
        _ = AXUIElementSetAttributeValue(field, kAXFocusedAttribute as CFString, kCFBooleanTrue)
        result = AXUIElementSetAttributeValue(field, kAXSelectedTextAttribute as CFString, "86.50" as CFString)
    case "slot":
        let list = find("AXButton", "选择")
        guard list.count == 3 else { throw Check.targetChanged }
        result = AXUIElementPerformAction(list[2], kAXPressAction as CFString)
    case "trim":
        let slider = try single(find("AXSlider"))
        guard let position = attribute(slider, kAXValueAttribute) as? NSNumber,
              let limit = attribute(slider, kAXMaxValueAttribute) as? NSNumber,
              position.doubleValue < limit.doubleValue / 4 else { throw Check.targetChanged }
        result = AXUIElementPerformAction(slider, kAXIncrementAction as CFString)
        emit(["position":position.doubleValue, "limit":limit.doubleValue, "result":result.rawValue])
    case "row5", "row3":
        let rows = find("AXButton", "移除")
        guard rows.count == (step == "row5" ? 5 : 4) else { throw Check.targetChanged }
        result = AXUIElementPerformAction(rows[step == "row5" ? 4 : 2], kAXPressAction as CFString)
    case "status":
        emit(["next":find("AXButton", "guide.continue").count, "slots":find("AXButton", "选择").count,
              "amount":find("AXTextField").count, "trims":find("AXSlider").count,"rows":find("AXButton", "移除").count])
        return
    default: throw Check.invalidArguments
    }
    guard result == .success else { throw Check.targetChanged }
    emit(["ok":true, "step":step])
}

private func practiceText(_ name: String, board: Window) throws -> String {
    let data = try Data(contentsOf: URL(fileURLWithPath: "scripts/preview/practice-requests.json"))
    let checksum = SHA256.hash(data: data).map { String(format: "%02x", $0) }.joined()
    guard checksum == "1b6e6d052f0cbf504d0c8514f10f1529c791abab5bae1aeb4d4ba0b53ac1ae82",
          let requests = try JSONSerialization.jsonObject(with: data) as? [String: Any],
          let full = requests["full"] as? [String: String],
          let pointer = requests["pointer"] as? [String: String] else {
        throw Check.invalidArguments
    }
    let root = AXUIElementCreateApplication(board.pid)
    AXUIElementSetMessagingTimeout(root, 0.15)
    var budget = 120
    var found = Set<String>()
    func visit(_ node: AXUIElement, _ depth: Int) {
        guard depth < 10, budget > 0 else { return }
        budget -= 1
        if let id = attribute(node, kAXIdentifierAttribute) as? String, id.hasPrefix("pointer-") {
            found.insert(id)
        }
        if attribute(node, kAXRoleAttribute) as? String == "AXButton",
           attribute(node, kAXTitleAttribute) as? String == "领取一张" { found.insert("badge") }
        for child in attribute(node, kAXChildrenAttribute) as? [AXUIElement] ?? [] { visit(child, depth + 1) }
    }
    for window in attribute(root, kAXWindowsAttribute) as? [AXUIElement] ?? [] { visit(window, 0) }
    if found == ["badge"], let prompt = full[name] { return prompt }
    if found.isSuperset(of: ["pointer-source", "pointer-scroll", "pointer-keyboard"]),
       !found.contains("badge"), let prompt = pointer[name] { return prompt }
    throw Check.noPractice
}

private func editor(_ pid: pid_t, requireFocus: Bool = true) throws -> AXUIElement {
    let root = AXUIElementCreateApplication(pid)
    AXUIElementSetMessagingTimeout(root, 0.15)
    var candidates = [AXUIElement]()
    var budget = 160
    func visit(_ element: AXUIElement, _ depth: Int) {
        guard depth < 11, budget > 0, unlocked() else { return }
        budget -= 1
        let role = attribute(element, kAXRoleAttribute) as? String
        guard attribute(element, kAXSubroleAttribute) as? String != "AXSecureTextField" else { return }
        if role == "AXTextArea" || role == "AXTextField" {
            var writable = DarwinBoolean(false)
            if attribute(element, kAXEnabledAttribute) as? Bool != false,
               (!requireFocus || attribute(element, kAXFocusedAttribute) as? Bool == true),
               AXUIElementIsAttributeSettable(element, kAXSelectedTextAttribute as CFString, &writable) == .success,
               writable.boolValue {
                candidates.append(element)
            }
            return
        }
        for child in attribute(element, kAXChildrenAttribute) as? [AXUIElement] ?? [] {
            visit(child, depth + 1)
        }
    }
    for window in attribute(root, kAXWindowsAttribute) as? [AXUIElement] ?? [] {
        visit(window, 0)
    }
    guard budget > 0, candidates.count == 1 else { throw Check.noEditor }
    var owner: pid_t = -1
    guard AXUIElementGetPid(candidates[0], &owner) == .success, owner == pid else {
        throw Check.targetChanged
    }
    return candidates[0]
}

@MainActor private func operate(_ args: [String], target: Surface, pid: pid_t, board: Window) throws {
    guard target != .practice, AXIsProcessTrusted(), CGPreflightPostEventAccess() else { throw Check.permission }
    let launch = args[0] == "shortcut"
    func check() throws {
        guard !IsSecureEventInputEnabled() else { throw Check.secureInput }
        guard NSScreen.screens.count == 1 else { throw Check.multipleDisplays }
        guard try Window.practice(for: target).id == board.id, target.app?.processIdentifier == pid else {
            throw Check.targetChanged
        }
        if launch {
            guard NSWorkspace.shared.frontmostApplication?.processIdentifier == board.pid else { throw Check.noPractice }
        } else if !Window.visible().contains(where: { $0.pid == pid && $0.rect.intersects(board.rect) }) {
            throw Check.missingPanel
        }
    }
    try check()
    let code: CGKeyCode
    var flags: CGEventFlags = []
    switch args[0] {
    case "shortcut" where args.count == 2:
        code = CGKeyCode(kVK_Space)
        flags = target == .official ? .maskAlternate : [.maskCommand, .maskShift]
    case "cancel" where args.count == 2:
        code = CGKeyCode(kVK_Escape)
    case "focus" where args.count == 2:
        let field = try editor(pid, requireFocus: false)
        guard (attribute(field, kAXValueAttribute) as? String) == "" else { throw Check.notEmpty }
        try check()
        let result = AXUIElementSetAttributeValue(field, kAXFocusedAttribute as CFString, kCFBooleanTrue)
        emit(["ok": result == .success, "focus": result.rawValue])
        return
    case "close-editor" where args.count == 2:
        let field = try editor(pid, requireFocus: false)
        guard (attribute(field, kAXValueAttribute) as? String) == "",
              let pos = attribute(field, kAXPositionAttribute), CFGetTypeID(pos) == AXValueGetTypeID() else { throw Check.unverifiedDraft }
        var origin = CGPoint.zero, size = CGSize.zero
        var hit: AXUIElement?
        var owner: pid_t = -1
        guard AXValueGetValue(pos as! AXValue, .cgPoint, &origin),
              AXUIElementCopyElementAtPosition(AXUIElementCreateSystemWide(), Float(origin.x-7), Float(origin.y-3), &hit) == .success,
              let hit, AXUIElementGetPid(hit, &owner) == .success, owner == pid,
              attribute(hit, kAXRoleAttribute) as? String == "AXButton",
              let box = attribute(hit, kAXSizeAttribute), CFGetTypeID(box) == AXValueGetTypeID(),
              AXValueGetValue(box as! AXValue, .cgSize, &size), size == CGSize(width: 20, height: 20) else {
            throw Check.targetChanged
        }
        try check()
        let result = AXUIElementPerformAction(hit, kAXPressAction as CFString)
        emit(["ok": result == .success, "close": result.rawValue])
        return
    case "hover-editor" where args.count == 3, "tap-editor" where args.count == 3,
         "leave-editor" where args.count == 3, "hover-answer" where args.count == 3:
        let field = try editor(pid, requireFocus: false)
        let request = try practiceText(args[2], board: board)
        guard let value = attribute(field, kAXValueAttribute) as? String, value.isEmpty || value == request,
              let pos = attribute(field, kAXPositionAttribute), CFGetTypeID(pos) == AXValueGetTypeID() else { throw Check.unverifiedDraft }
        var point = CGPoint.zero
        guard AXValueGetValue(pos as! AXValue, .cgPoint, &point) else { throw Check.noEditor }
        point.x += 12
        point.y += 10
        if args[0] != "tap-editor" {
            if args[0] == "leave-editor" { point = CGPoint(x: board.rect.midX - 200, y: board.rect.minY + 265) }
            if args[0] == "hover-answer" { point = CGPoint(x: board.rect.midX, y: board.rect.minY + 145) }
            NSApplication.shared.setActivationPolicy(.prohibited)
            guard let height = NSScreen.screens.first?.frame.height, board.rect.contains(point),
                  let move = CGEvent(mouseEventSource: nil, mouseType: .mouseMoved,
                                     mouseCursorPosition: point, mouseButton: .left) else { throw Check.targetChanged }
            try check()
            let windowID = NSWindow.windowNumber(at: CGPoint(x: point.x, y: height - point.y), belowWindowWithWindowNumber: 0)
            guard Window.visible().contains(where: {
                Int($0.id) == windowID && ($0.pid == pid || $0.id == board.id) && $0.rect.contains(point)
            }) else { throw Check.targetChanged }
            move.post(tap: .cghidEventTap)
            usleep(90_000)
            guard let hit = CGEvent(source: nil)?.location, hypot(hit.x - point.x, hit.y - point.y) < 1
            else { throw Check.targetChanged }
            emit(["ok": true, "sent": args[0]])
            return
        }
        var hit: AXUIElement?
        var hitPID: pid_t = -1
        guard board.rect.contains(point),
              Window.visible().first(where: { $0.rect.contains(point) })?.pid == pid,
              AXUIElementCopyElementAtPosition(AXUIElementCreateSystemWide(), Float(point.x), Float(point.y), &hit) == .success,
              let hit, AXUIElementGetPid(hit, &hitPID) == .success, hitPID == pid,
              let role = attribute(hit, kAXRoleAttribute) as? String,
              ["AXGroup", "AXWindow", "AXStaticText", "AXTextArea", "AXTextField", "AXScrollArea"].contains(role),
              let down = CGEvent(mouseEventSource: nil, mouseType: .leftMouseDown, mouseCursorPosition: point, mouseButton: .left),
              let up = CGEvent(mouseEventSource: nil, mouseType: .leftMouseUp, mouseCursorPosition: point, mouseButton: .left) else {
            throw Check.targetChanged
        }
        try check()
        for e in [down, up] {
            e.setIntegerValueField(.mouseEventClickState, value: 1)
            e.post(tap: .cghidEventTap)
            usleep(22_000)
        }
        emit(["ok": true, "sent": "tap-editor"])
        return
    case "enter", "submit", "submit-reopen":
        guard args.count == 3 else { throw Check.invalidArguments }
        let prompt = try practiceText(args[2], board: board)
        let field = try editor(pid)
        let draft = attribute(field, kAXValueAttribute) as? String
        if args[0] == "enter" {
            guard draft == "" else { throw Check.notEmpty }
            try check()
            guard AXUIElementSetAttributeValue(field, kAXSelectedTextAttribute as CFString, prompt as CFString) == .success,
                  attribute(field, kAXValueAttribute) as? String == prompt else { throw Check.unverifiedDraft }
            emit(["ok": true, "operation": "enter", "request": args[2], "target": target.rawValue])
            return
        }
        guard draft == prompt, attribute(field, kAXFocusedAttribute) as? Bool == true else { throw Check.unverifiedDraft }
        code = CGKeyCode(kVK_Return)
        if args[0] == "submit-reopen" { flags = .maskCommand }
    default:
        throw Check.invalidArguments
    }
    guard let down = CGEvent(keyboardEventSource: nil, virtualKey: code, keyDown: true),
          let up = CGEvent(keyboardEventSource: nil, virtualKey: code, keyDown: false) else { throw Check.unavailable }
    down.flags = flags
    up.flags = flags
    try check()
    // With a nonactivating editor, the foreground app is still the practice
    // board. These keys must travel through the editor's keyboard monitor.
    let virtual = NSWorkspace.shared.frontmostApplication?.processIdentifier == board.pid
    if launch || virtual {
        guard !Window.visible().contains(where: { $0.surface != target && $0.surface != .practice }),
              NSWorkspace.shared.frontmostApplication?.processIdentifier == board.pid else {
            throw Check.targetChanged
        }
    }
    let dispatch = ProcessInfo.processInfo.systemUptime
    let wall = Date().timeIntervalSince1970
    for event in [down, up] {
        if launch || virtual { event.post(tap: .cghidEventTap) } else { event.postToPid(pid) }
        usleep(event === down ? 32_000 : 45_000)
    }
    // This is a dispatch timestamp, not an acknowledgement from the app.
    emit(["sent": args[0], "target": target.rawValue,
          "monotonicMs": dispatch * 1_000, "wallMs": wall * 1_000])
}

@main struct Probe {
    static func main() async {
        do { try await run(Array(CommandLine.arguments.dropFirst())) }
        catch {
            emit(["ok": false, "reason": (error as? Check).map(String.init(describing:)) ?? "unavailable"])
            exit(1)
        }
    }

    @MainActor private static func run(_ args: [String]) async throws {
        let available = Surface.allCases.filter { $0.app != nil }.map(\.rawValue)
        let front = NSWorkspace.shared.frontmostApplication?.processIdentifier ?? -1
        if args.first == "status" {
            emit(["unlocked": unlocked(), "accessibility": AXIsProcessTrusted(),
                  "screen": CGPreflightScreenCaptureAccess(), "available": available,
                  "front": unlocked() ? Surface.of(front)?.rawValue ?? "other" : "locked"])
            for w in Window.visible() {
                emit(["surface": w.surface.rawValue, "level": w.level, "id": w.id,
                      "rect": [w.rect.minX, w.rect.minY, w.rect.width, w.rect.height]])
            }
            return
        }
        guard unlocked() else { throw Check.locked }
        guard args.count >= 2, let target = Surface(rawValue: args[1]) else { throw Check.invalidArguments }
        let board = try Window.practice(for: target)
        guard let process = target.app else { throw Check.missingPanel }
        if args.first == "cursor", args.count == 3, let seconds = Int(args[2]), (1...30).contains(seconds) {
            // Sample displacement only. Do not save global cursor coordinates.
            guard let origin = CGEvent(source: nil)?.location else { throw Check.unavailable }
            let start = ProcessInfo.processInfo.systemUptime
            var maximum = 0.0, last = 0.0, samples = 0
            var transitions = [[String: Double]]()
            while ProcessInfo.processInfo.systemUptime - start < Double(seconds) {
                guard try Window.practice(for: target).id == board.id,
                      target.app?.processIdentifier == process.processIdentifier,
                      let point = CGEvent(source: nil)?.location else { throw Check.targetChanged }
                let offset = hypot(point.x - origin.x, point.y - origin.y)
                if (offset > 2) != (last > 2), transitions.count < 40 {
                    transitions.append(["timeMs": ProcessInfo.processInfo.systemUptime * 1000, "away": offset > 2 ? 1 : 0])
                }
                last = offset
                maximum = max(maximum, last)
                samples += 1
                try await Task.sleep(nanoseconds: 20_000_000)
            }
            emit(["startMs": start * 1000, "endMs": ProcessInfo.processInfo.systemUptime * 1000,
                  "samples": samples, "maxPt": maximum, "endPt": last, "transitions": transitions])
            return
        }
        if args.first == "guide", target == .preview, args.count == 3, AXIsProcessTrusted() {
            try guide(process.processIdentifier, step: args[2])
            return
        }
        if ["shortcut", "focus", "hover-editor", "leave-editor", "hover-answer", "tap-editor",
            "close-editor", "enter", "submit", "submit-reopen", "cancel"].contains(args[0]) {
            try operate(args, target: target, pid: process.processIdentifier, board: board)
            return
        }
        if args.first == "controls" {
            guard AXIsProcessTrusted() else { throw Check.permission }
            describeControls(target, pid: process.processIdentifier)
            return
        }
        guard args.first == "snapshot", args.count == 3, args[2].range(of: "^[a-z0-9-]{1,48}$", options: .regularExpression) != nil else {
            throw Check.invalidArguments
        }
        guard CGPreflightScreenCaptureAccess() else { throw Check.permission }
        let content = try await SCShareableContent.excludingDesktopWindows(true, onScreenWindowsOnly: true)
        let ids = Set(Window.visible().filter {
            $0.id == board.id || ($0.surface == target && $0.pid == process.processIdentifier)
        }.map(\.id))
        let windows = content.windows.filter { ids.contains($0.windowID) }
        guard let display = content.displays.first(where: { $0.displayID == CGMainDisplayID() }),
              windows.contains(where: { $0.windowID == board.id }),
              windows.contains(where: { $0.owningApplication?.processID == process.processIdentifier }) else {
            throw Check.missingPanel
        }
        let conf = SCStreamConfiguration()
        conf.width = CGDisplayPixelsWide(display.displayID)
        conf.height = CGDisplayPixelsHigh(display.displayID)
        conf.showsCursor = true
        conf.capturesAudio = false
        let filter = SCContentFilter(display: display, including: windows)
        guard try Window.practice(for: target).id == board.id else { throw Check.targetChanged }
        let image = try await SCScreenshotManager.captureImage(contentFilter: filter, configuration: conf)
        guard try Window.practice(for: target).id == board.id else { throw Check.targetChanged }
        let url = URL(fileURLWithPath: "evidence/ui-" + target.rawValue + "-" + args[2] + ".png")
        guard let png = NSBitmapImageRep(cgImage: image).representation(using: .png, properties: [:]) else { throw Check.capture }
        try png.write(to: url, options: [.withoutOverwriting])
        emit(["ok":true, "name":url.lastPathComponent, "width":image.width, "height":image.height, "windows":windows.count])
    }
}
