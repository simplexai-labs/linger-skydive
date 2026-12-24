// Narrow M5 acceptance probe. No screen recording in the background. A capture
// is restricted to the practice sheet plus one named, visible Skydive surface.
// Activation, click targets and submission are separate, operator-checked steps.
import AppKit
import ApplicationServices
import Carbon.HIToolbox
import CryptoKit
import ScreenCaptureKit

private enum Surface: String, CaseIterable {
    case preview, official, practice, task
    var bundles: [String] {
        switch self {
        case .preview:
            return [
                "com.simplexai.linger.desktop.lingerskydivem5",
                "com.simplexai.linger.desktop.lingerskydivem5.companion",
                "com.simplexai.linger.desktop.skydivecodexm5.helper",
                "com.simplexai.linger.desktop.skydivecodexm5",
                "com.simplexai.linger.desktop.skydivecodexlab.helper",
                "com.simplexai.linger.desktop.skydivecodexlab.companion",
                "com.simplexai.linger.desktop.skydivecodexlab",
                "com.heylinger.skydive.codexpreviewlab",
                "com.heylinger.skydive.codexpreview",
            ]
        case .task:
            switch ProcessInfo.processInfo.environment["SKYDIVE_LIVE_TRIAL"] {
            case "calc": return ["com.apple.calculator"]
            case "web", "tiles", "chess", "survivor": return ["com.google.Chrome"]
            default: return []
            }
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
        case .task:
            guard labHost()?.processIdentifier == getppid(), !bundles.isEmpty else { return nil }
            path = URL(fileURLWithPath: bundles.first == "com.apple.calculator"
                       ? "/System/Applications/Calculator.app" : "/Applications/Google Chrome.app")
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
        if self != .official,
           let expected = ProcessInfo.processInfo.environment["SKYDIVE_EXPECT_\(rawValue.uppercased())_PID"],
           pid_t(expected) != instances[0].processIdentifier { return nil }
        return instances[0]
    }
    static func of(_ pid: pid_t) -> Surface? {
        allCases.first { $0.app?.processIdentifier == pid }
    }
}

private enum Check: Error {
    case locked, noPractice, missingPanel, invalidArguments, targetChanged, permission, capture
    case wrongForeground, wrongOwner, wrongWindow, unverifiedPage, missingWindow, systemAlert
    case multipleDisplays, secureInput, notEmpty, noEditor, unverifiedDraft, unavailable
}
private let hostBundle = "com.simplexai.linger.desktop.skydivecodex"
private func labHost() -> NSRunningApplication? {
    let path = URL(fileURLWithPath: "Linger Codex.app").resolvingSymlinksInPath().path
    let hosts = NSRunningApplication.runningApplications(withBundleIdentifier: hostBundle).filter {
        !$0.isTerminated && $0.bundleURL?.resolvingSymlinksInPath().path == path
    }
    return hosts.count == 1 ? hosts[0] : nil
}

// Only the runner which spawned this exact child may ask it to quit normally.
private func quitOwned(_ role: String) throws {
    guard ["host", "practice"].contains(role),
          let raw = ProcessInfo.processInfo.environment["SKYDIVE_EXPECT_\(role.uppercased())_PID"],
          let pid = pid_t(raw), pid > 0,
          let child = role == "host" ? labHost() : Surface.practice.app,
          child.processIdentifier == pid else { throw Check.targetChanged }
    var mib = [CTL_KERN, KERN_PROC, KERN_PROC_PID, pid]
    var info = kinfo_proc()
    var size = MemoryLayout<kinfo_proc>.size
    guard sysctl(&mib, 4, &info, &size, nil, 0) == 0, size > 0,
          info.kp_eproc.e_ppid == getppid(), !child.isTerminated, child.terminate() else {
        throw Check.targetChanged
    }
    emit(["ok": true, "requested": role, "pid": pid])
}
private func unlocked() -> Bool {
    guard let info = CGSessionCopyCurrentDictionary() as? [String: Any],
          (info[kCGSessionUserIDKey] as? NSNumber)?.uint32Value == getuid(),
          info[kCGSessionOnConsoleKey] as? Bool == true,
          info[kCGSessionLoginDoneKey] as? Bool == true else { return false }
    return info["CGSSessionScreenIsLocked"] as? Bool != true
}
// A system consent panel can cover the board without becoming frontmost.
// The window-filtered screenshots exclude it. Never dismiss or read its text.
private func systemAlertVisible() -> Bool {
    let owners = Set(NSRunningApplication.runningApplications(withBundleIdentifier: "com.apple.UserNotificationCenter")
        .map { $0.processIdentifier })
    if owners.isEmpty { return false }
    guard let windows = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements],
                                                  kCGNullWindowID) as? [[String: Any]] else { return true }
    return windows.contains {
        guard let pid = ($0[kCGWindowOwnerPID as String] as? NSNumber)?.int32Value, owners.contains(pid),
              let layer = $0[kCGWindowLayer as String] as? Int,
              let bounds = $0[kCGWindowBounds as String] as? [String: Double],
              let rect = CGRect(dictionaryRepresentation: bounds as CFDictionary) else { return false }
        return layer > 0 && ($0[kCGWindowAlpha as String] as? Double ?? 1) > 0.01 &&
            rect.intersects(CGDisplayBounds(CGMainDisplayID()))
    }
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
    var accessory = false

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
            var window = Window(id: id, pid: pid, level: level, rect: CGRect(x:x, y:y, width:width, height:height), surface:s)
            // A hovered link and the translation toolbar are transient
            // Chrome panels. Check the AX role, bounds and owner, not size alone.
            if s == .task, level == 0, height < 200,
               ProcessInfo.processInfo.environment["SKYDIVE_LIVE_TRIAL"] == "web" {
                let root = AXUIElementCreateApplication(pid)
                AXUIElementSetMessagingTimeout(root, 0.25)
                let children = attribute(root, kAXWindowsAttribute) as? [AXUIElement] ?? []
                if children.contains(where: { element in
                    guard window.matches(element) else { return false }
                    if attribute(element, kAXRoleAttribute) as? String == "AXHelpTag" { return true }
                    guard width < 500, attribute(element, kAXSubroleAttribute) as? String == "AXUnknown",
                          attribute(element, kAXMainAttribute) as? Bool == false,
                          (attribute(element, kAXDocumentAttribute) as? String ?? "").isEmpty,
                          attribute(element, kAXModalAttribute) as? Bool == false,
                          let title = attribute(element, kAXTitleAttribute) as? String,
                          ["Translate this page?", "翻译此页？", "翻譯這個網頁？"].contains(title) else { return false }
                    return (attribute(element, kAXChildrenAttribute) as? [AXUIElement] ?? []).contains {
                        attribute($0, kAXSubroleAttribute) as? String == "AXApplicationAlertDialog"
                    }
                }) { window.accessory = true }
            }
            return window
        }
    }
    func matches(_ item: AXUIElement) -> Bool {
        var point = CGPoint.zero, size = CGSize.zero
        guard let p = attribute(item, kAXPositionAttribute), CFGetTypeID(p) == AXValueGetTypeID(),
              let b = attribute(item, kAXSizeAttribute), CFGetTypeID(b) == AXValueGetTypeID(),
              AXValueGetValue(p as! AXValue, .cgPoint, &point), AXValueGetValue(b as! AXValue, .cgSize, &size),
              abs(point.x-rect.minX)<3, abs(point.y-rect.minY)<3,
              abs(size.width-rect.width)<3, abs(size.height-rect.height)<3 else { return false }
        return true
    }
    @MainActor static func practice(for target: Surface, capture: (([Window]) -> Void)? = nil) throws -> Window {
        guard unlocked() else { throw Check.locked }
        guard let front = NSWorkspace.shared.frontmostApplication?.processIdentifier,
              let surface = Surface.of(front) else { throw Check.targetChanged }
        if let expected = ProcessInfo.processInfo.environment["SKYDIVE_EXPECT_TASK_WINDOW"] {
            guard target == .preview, surface == .task || surface == target else { throw Check.wrongForeground }
            guard AXIsProcessTrusted() else { throw Check.permission }
            // Chrome briefly lists its translation panel before publishing
            // its AX role. Re-read only while the bound document is visible.
            for attempt in 0...5 {
                let all = visible()
                let windows = all.filter { $0.surface == .task && $0.level == 0 }
                guard let task = windows.first(where: { $0.id == CGWindowID(expected) && !$0.accessory }) else {
                    throw Check.missingWindow
                }
                guard ProcessInfo.processInfo.environment["SKYDIVE_EXPECT_TASK_PID"] == String(task.pid),
                      NSWorkspace.shared.frontmostApplication?.processIdentifier == front,
                      unlocked(), !IsSecureEventInputEnabled() else { throw Check.wrongOwner }
                guard let first = windows.first(where: { !$0.accessory }) else { throw Check.missingWindow }
                if first.id == task.id {
                    // A translation popover can temporarily clear Chrome's
                    // main AX window. Poll only the same bound trial. Never
                    // retry any input or accept an unverified destination.
                    guard taskMainWindow(task) != nil else {
                        guard attempt < 5, ProcessInfo.processInfo.environment["SKYDIVE_LIVE_TRIAL"] == "web"
                            else { throw Check.unverifiedPage }
                        Thread.sleep(forTimeInterval: 0.06)
                        continue
                    }
                    capture?(all)
                    return task
                }
                guard first.pid == task.pid, first.rect.height < 200, first.rect.width < 500,
                      ProcessInfo.processInfo.environment["SKYDIVE_LIVE_TRIAL"] == "web",
                      attempt < 5 else { throw Check.wrongWindow }
                Thread.sleep(forTimeInterval: 0.06)
            }
            throw Check.wrongWindow
        }
        guard surface == .practice || surface == target else { throw Check.targetChanged }
        var bounds = CGDisplayBounds(CGMainDisplayID())
        let all = visible()
        let env = ProcessInfo.processInfo.environment
        if env["SKYDIVE_LABEL_WINDOW"] == "1" {
            // Only the reserved menu strip may be uncovered by the titled
            // board. Keep the full display check for all other trials.
            guard target == .preview, NSScreen.screens.count == 1, let screen = NSScreen.screens.first,
                  let host = labHost(), host.processIdentifier == getppid(),
                  let owner = Surface.practice.app?.processIdentifier,
                  env["SKYDIVE_EXPECT_PRACTICE_PID"] == String(owner),
                  env["SKYDIVE_EXPECT_PRACTICE_WINDOW"] != nil else { throw Check.wrongOwner }
            let top = screen.frame.maxY - screen.visibleFrame.maxY
            guard top >= 0, top <= 64 else { throw Check.noPractice }
            bounds = bounds.divided(atDistance: top, from: .minYEdge).remainder
        }
        guard let board = all.first(where: {
            $0.surface == .practice && $0.level == 0 && $0.rect.contains(bounds.insetBy(dx: 2, dy: 2))
        }) else { throw Check.noPractice }
        if let expected = ProcessInfo.processInfo.environment["SKYDIVE_EXPECT_PRACTICE_WINDOW"],
           CGWindowID(expected) != board.id { throw Check.targetChanged }
        capture?(all)
        return board
    }
}

private func attribute(_ item: AXUIElement, _ key: String) -> CFTypeRef? {
    var value: CFTypeRef?
    guard AXUIElementCopyAttributeValue(item, key as CFString, &value) == .success else { return nil }
    return value
}
// Only the front window created for this trial is eligible. Check its
// identity and page again before input, a screenshot or closing that window.
private func taskMainWindow(_ window: Window) -> AXUIElement? {
    guard window.surface == .task, Surface.task.app?.processIdentifier == window.pid else { return nil }
    let root = AXUIElementCreateApplication(window.pid)
    AXUIElementSetMessagingTimeout(root, 0.25)
    guard let main = attribute(root, kAXMainWindowAttribute), CFGetTypeID(main) == AXUIElementGetTypeID() else { return nil }
    let item = main as! AXUIElement
    guard window.matches(item) else { return nil }
    let domains: [String]
    switch ProcessInfo.processInfo.environment["SKYDIVE_LIVE_TRIAL"] {
    case "calc": return item
    case "web": domains = ["google.com","google.com.hk","google.com.tw","wikipedia.org"]
    case "tiles": domains = ["play2048.co"]
    case "chess": domains = ["lichess.org"]
    case "survivor": domains = ["pokesurvivor.com"]
    default: return nil
    }
    func permitted(_ raw: CFTypeRef?) -> Bool {
        guard let url = raw as? URL ?? (raw as? String).flatMap(URL.init(string:)),
              url.scheme == "https", let host = url.host?.lowercased() else { return false }
        if ProcessInfo.processInfo.environment["SKYDIVE_LIVE_TRIAL"] == "web" {
            if let marker = ProcessInfo.processInfo.environment["SKYDIVE_BIND_FRAGMENT"] {
                guard !marker.isEmpty, url.fragment == marker else { return false }
            }
            if host.hasSuffix(".wikipedia.org") {
                return url.path.range(of: "[黄黃]仁[勋勳]|Jensen_Huang", options: .regularExpression) != nil
            }
            if ProcessInfo.processInfo.environment["SKYDIVE_LIVE_REQUEST"] == "paragraph" { return false }
            if url.path == "/search" {
                return URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems?.first(where: { $0.name == "q" })?.value == "黄仁勋"
                    && domains.prefix(3).contains { host == $0 || host.hasSuffix("." + $0) }
            }
            guard url.path == "/" || url.path.isEmpty else { return false }
        }
        return domains.contains { host == $0 || host.hasSuffix("." + $0) }
    }
    if permitted(attribute(item, kAXDocumentAttribute)) { return item }
    var budget = 300
    func webArea(_ node: AXUIElement, _ depth: Int) -> Bool {
        guard budget > 0, depth < 20 else { return false }
        budget -= 1
        if attribute(node,kAXRoleAttribute) as? String == "AXWebArea" {
            return permitted(attribute(node,kAXURLAttribute))
        }
        return (attribute(node,kAXChildrenAttribute) as? [AXUIElement] ?? []).contains { webArea($0,depth+1) }
    }
    return webArea(item,0) ? item : nil
}

// Bind the Chrome tab strip, never page content that looks like a tab.
// Return only node IDs. A second document must be the selected article
// beside the original Google search. A title alone cannot prove ownership.
private func browserTabIDs(_ window: AXUIElement) -> [String] {
    var budget = 1000
    var tabs = [(id: String, selected: Bool, google: Bool, wiki: Bool)]()
    var valid = true
    func visit(_ node: AXUIElement, depth: Int) {
        guard valid, budget > 0, depth < 24 else { return }
        budget -= 1
        let role = attribute(node, kAXRoleAttribute) as? String
        let subrole = attribute(node, kAXSubroleAttribute) as? String
        if role == "AXWebArea" || subrole == "AXApplicationAlertDialog" { return }
        if role == "AXTabGroup" {
            for tab in attribute(node, kAXChildrenAttribute) as? [AXUIElement] ?? [] where
                attribute(tab, kAXRoleAttribute) as? String == "AXRadioButton" {
                guard let id = attribute(tab, "ChromeAXNodeId") as? String, Int(id) != nil,
                      let selected = attribute(tab, kAXSelectedAttribute) as? Bool,
                      let label = attribute(tab, kAXTitleAttribute) as? String else { valid = false;return }
                let topic = label.range(of:"[黄黃]仁[勋勳]|Jensen Huang",options:.regularExpression) != nil
                let google = label == "Google" || (topic && label.contains("Google"))
                let wiki = topic && label.range(of:"维基百科|維基百科|Wikipedia",options:.regularExpression) != nil
                tabs.append((id,selected,google,wiki))
            }
            return
        }
        for child in attribute(node, kAXChildrenAttribute) as? [AXUIElement] ?? [] { visit(child, depth: depth + 1) }
    }
    visit(window, depth: 0)
    guard valid, budget > 0, (1...2).contains(tabs.count), let last = tabs.last,
          last.selected, last.google || last.wiki else { return [] }
    if tabs.count == 2 {
        guard !tabs[0].selected, tabs[0].google, last.wiki, tabs[0].id != last.id else { return [] }
    }
    return tabs.map(\.id)
}

private func ownedBrowserTabs(_ window: AXUIElement) -> Bool {
    let tabs = browserTabIDs(window)
    return !tabs.isEmpty && tabs.joined(separator:",") == ProcessInfo.processInfo.environment["SKYDIVE_BOUND_TABS"]
}

private func describeControls(_ surface: Surface, pid: pid_t, reply: String? = nil) {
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
            if let reply, surface == .preview, let id = attribute(item, kAXIdentifierAttribute) as? String {
                if id == "skydive.reply.more", role == "AXButton",
                   attribute(item, kAXTitleAttribute) as? String == "Show Full Reply" { row["expand"] = true }
                if ["skydive.reply.bubble", "skydive.reply.text"].contains(id),
                   let value = attribute(item, kAXValueAttribute) as? String {
                    let body = value.trimmingCharacters(in: .whitespacesAndNewlines).precomposedStringWithCanonicalMapping
                    row["digest"] = SHA256.hash(data: Data(body.utf8)).map { String(format: "%02x", $0) }.joined()
                    row["length"] = body.utf16.count
                    row["reply"] = reply
                    row["expanded"] = id == "skydive.reply.text"
                }
            }
            if role == "AXStaticText", let label = attribute(item, kAXValueAttribute) as? String {
                let hits = ["Q7M4","K8P2","7 月 16 日","8 月 23 日"].filter { label.contains($0) }
                if !hits.isEmpty { row["matches"] = hits }
                if surface == .preview && label == "Review this action" { row["review"] = true }
                if surface == .practice && attribute(item, kAXIdentifierAttribute) as? String == "pointer-drag" {
                    row["oneDrop"] = label == "已拖入 B 共 1 次"
                }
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

private func practiceText(_ name: String, board: Window, scrollAnchor: ((CGPoint) -> Void)? = nil) throws -> String {
    let data = try Data(contentsOf: URL(fileURLWithPath: "scripts/preview/practice-requests.json"))
    let checksum = SHA256.hash(data: data).map { String(format: "%02x", $0) }.joined()
    guard checksum == "0b12de4e222cfa67aad71a3c25d6331801399f22a632add46a64a76f6d032971",
          let requests = try JSONSerialization.jsonObject(with: data) as? [String: Any],
          let full = requests["full"] as? [String: String],
          let replies = requests["replies"] as? [String: String],
          let pointer = requests["pointer"] as? [String: String] else {
        throw Check.invalidArguments
    }
    if let task = ProcessInfo.processInfo.environment["SKYDIVE_LIVE_REQUEST"] {
        guard task == name, labHost()?.processIdentifier == getppid(),
              let live = requests["live"] as? [String:String], let prompt = live[name],
              (board.surface == .task || (name == "launch" && board.surface == .practice)) else { throw Check.targetChanged }
        return prompt
    }
    guard board.surface == .practice else { throw Check.noPractice }
    let root = AXUIElementCreateApplication(board.pid)
    AXUIElementSetMessagingTimeout(root, 0.15)
    var budget = 120
    var found = Set<String>()
    var scrollControls = [AXUIElement]()
    func visit(_ node: AXUIElement, _ depth: Int) {
        guard depth < 10, budget > 0 else { return }
        budget -= 1
        if let id = attribute(node, kAXIdentifierAttribute) as? String, id.hasPrefix("pointer-") {
            found.insert(id)
            if id == "pointer-scroll" { scrollControls.append(node) }
        }
        if attribute(node, kAXRoleAttribute) as? String == "AXButton",
           attribute(node, kAXTitleAttribute) as? String == "领取一张" { found.insert("badge") }
        for child in attribute(node, kAXChildrenAttribute) as? [AXUIElement] ?? [] { visit(child, depth + 1) }
    }
    for window in attribute(root, kAXWindowsAttribute) as? [AXUIElement] ?? [] { visit(window, 0) }
    let isPointer = found.isSuperset(of: ["pointer-source", "pointer-drag", "pointer-scroll", "pointer-keyboard"]) &&
        !found.contains("badge")
    if let tier0 = requests["tier0"] as? [String: String], let prompt = tier0[name] {
        guard labHost()?.processIdentifier == getppid(), budget > 0,
              ProcessInfo.processInfo.environment["SKYDIVE_EXPECT_PRACTICE_WINDOW"] == String(board.id),
              ProcessInfo.processInfo.environment["SKYDIVE_EXPECT_PRACTICE_PID"] == String(board.pid)
        else { throw Check.targetChanged }
        if ["zhscroll", "enscroll"].contains(name) {
            var point = CGPoint.zero, size = CGSize.zero
            var owner: pid_t = -1
            guard isPointer, scrollControls.count == 1, let pad = scrollControls.first,
                  AXUIElementGetPid(pad, &owner) == .success, owner == board.pid,
                  let p = attribute(pad, kAXPositionAttribute), CFGetTypeID(p) == AXValueGetTypeID(),
                  let s = attribute(pad, kAXSizeAttribute), CFGetTypeID(s) == AXValueGetTypeID(),
                  AXValueGetValue(p as! AXValue, .cgPoint, &point), AXValueGetValue(s as! AXValue, .cgSize, &size),
                  size.width > 0, size.height > 0, board.rect.contains(CGRect(origin: point, size: size))
            else { throw Check.noPractice }
            scrollAnchor?(CGPoint(x: point.x + size.width / 2, y: point.y + size.height / 2))
            return prompt
        }
        guard ["zhclaim", "enclaim", "zhmark", "enmark"].contains(name), found == ["badge"]
        else { throw Check.noPractice }
        return prompt
    }
    if found == ["badge"], let prompt = full[name] ?? replies[name] { return prompt }
    if isPointer, let prompt = pointer[name] { return prompt }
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
        if ["enter","submit","submit-reopen"].contains(args[0]), systemAlertVisible() { throw Check.systemAlert }
        guard !IsSecureEventInputEnabled() else { throw Check.secureInput }
        guard NSScreen.screens.count == 1 else { throw Check.multipleDisplays }
        guard try Window.practice(for: target).id == board.id, target.app?.processIdentifier == pid else {
            throw Check.targetChanged
        }
        if ["enter","submit","submit-reopen"].contains(args[0]),
           ProcessInfo.processInfo.environment["SKYDIVE_LIVE_TRIAL"] == "web" {
            guard let main = taskMainWindow(board), ownedBrowserTabs(main),
                  !systemAlertVisible(), unlocked(), !IsSecureEventInputEnabled() else { throw Check.unverifiedPage }
        }
        if launch {
            guard NSWorkspace.shared.frontmostApplication?.processIdentifier == board.pid else { throw Check.noPractice }
        } else if !Window.visible().contains(where: { $0.pid == pid && (board.surface == .task || $0.rect.intersects(board.rect)) }) {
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
    case "expand" where args.count == 3 && args[2] == "long" && target == .preview,
         "deny" where args.count == 3 && args[2] == "pay" && target == .preview:
        // A synthetic Escape also reports a takeover. Use only the exact
        // Cancel button on the visible review card for the fixed pay trial.
        _ = try practiceText(args[2], board: board)
        let deny = args[0] == "deny"
        var reviewCount = 0
        let root = AXUIElementCreateApplication(pid)
        AXUIElementSetMessagingTimeout(root, 0.15)
        var candidates = [AXUIElement]()
        var budget = 180
        func find(_ item: AXUIElement, depth: Int) {
            guard depth < 10, budget > 0 else { return }
            budget -= 1
            let role = attribute(item, kAXRoleAttribute) as? String
            if role == "AXStaticText", attribute(item, kAXValueAttribute) as? String == "Review this action" {
                reviewCount += 1
            }
            if role == "AXButton", attribute(item, kAXEnabledAttribute) as? Bool == true,
               attribute(item, kAXTitleAttribute) as? String == (deny ? "Cancel" : "Show Full Reply"),
               deny || attribute(item, kAXIdentifierAttribute) as? String == "skydive.reply.more" {
                candidates.append(item)
            }
            for child in attribute(item, kAXChildrenAttribute) as? [AXUIElement] ?? [] { find(child, depth: depth+1) }
        }
        for window in attribute(root, kAXWindowsAttribute) as? [AXUIElement] ?? [] { find(window, depth: 0) }
        try check()
        var owner: pid_t = -1
        guard budget > 0, candidates.count == 1, reviewCount == (deny ? 1 : 0),
              attribute(candidates[0], kAXTitleAttribute) as? String == (deny ? "Cancel" : "Show Full Reply"),
              AXUIElementGetPid(candidates[0], &owner) == .success, owner == pid,
              AXUIElementPerformAction(candidates[0], kAXPressAction as CFString) == .success
        else { throw Check.targetChanged }
        emit(["ok": true, "sent":args[0]])
        return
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
         "hover-scroll" where args.count == 3,
         "leave-editor" where args.count == 3, "hover-answer" where args.count == 3:
        let field = try editor(pid, requireFocus: false)
        var scrollPoint: CGPoint?
        let request = try practiceText(args[2], board: board) { scrollPoint = $0 }
        guard let value = attribute(field, kAXValueAttribute) as? String, value.isEmpty || value == request,
              let pos = attribute(field, kAXPositionAttribute), CFGetTypeID(pos) == AXValueGetTypeID() else { throw Check.unverifiedDraft }
        var point = CGPoint.zero
        guard AXValueGetValue(pos as! AXValue, .cgPoint, &point) else { throw Check.noEditor }
        point.x += 12
        point.y += 10
        if args[0] != "tap-editor" {
            if args[0] == "hover-scroll" {
                guard let scrollPoint, target == .preview, value == request, !systemAlertVisible()
                else { throw Check.unverifiedDraft }
                point = scrollPoint
            }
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
            if args[0] == "hover-scroll" {
                var hit: AXUIElement?
                var owner: pid_t = -1
                guard AXUIElementCopyElementAtPosition(AXUIElementCreateSystemWide(), Float(point.x), Float(point.y), &hit) == .success,
                      let hit, AXUIElementGetPid(hit, &owner) == .success, owner == board.pid
                else { throw Check.targetChanged }
            }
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
        var scrollPoint: CGPoint?
        let prompt = try practiceText(args[2], board: board) { scrollPoint = $0 }
        let field = try editor(pid)
        let draft = attribute(field, kAXValueAttribute) as? String
        if args[0] == "enter" {
            guard draft == "" else { throw Check.notEmpty }
            try check()
            guard AXUIElementSetAttributeValue(field, kAXSelectedTextAttribute as CFString, prompt as CFString) == .success,
                  attribute(field, kAXValueAttribute) as? String == prompt else { throw Check.unverifiedDraft }
            var result: [String: Any] = ["ok": true, "operation": "enter", "request": args[2], "target": target.rawValue]
            if board.surface == .practice && ["zhclaim", "enclaim", "zhmark", "enmark"].contains(args[2]) {
                let app = AXUIElementCreateApplication(board.pid)
                AXUIElementSetMessagingTimeout(app, 0.3)
                guard let wins = attribute(app, kAXWindowsAttribute) as? [AXUIElement],
                      wins.count == 1, let win = wins.first, board.matches(win) else { throw Check.noPractice }
                result["standard"] = attribute(win, kAXSubroleAttribute) as? String == "AXStandardWindow"
                result["nonModal"] = attribute(win, kAXModalAttribute) as? Bool == false
            }
            emit(result)
            return
        }
        guard draft == prompt, attribute(field, kAXFocusedAttribute) as? Bool == true else { throw Check.unverifiedDraft }
        if let scrollPoint {
            guard args[0] == "submit", target == .preview, let cursor = CGEvent(source: nil)?.location,
                  hypot(cursor.x - scrollPoint.x, cursor.y - scrollPoint.y) < 1
            else { throw Check.targetChanged }
        }
        if ProcessInfo.processInfo.environment["SKYDIVE_LIVE_REQUEST"] != nil {
            guard args[0] == "submit", target == .preview else { throw Check.invalidArguments }
            let root = AXUIElementCreateApplication(pid)
            var buttons = [AXUIElement]()
            var budget = 180
            func findSend(_ item: AXUIElement, _ depth: Int) {
                guard depth < 10, budget > 0 else { return }
                budget -= 1
                if attribute(item,kAXRoleAttribute) as? String == "AXButton",
                   [kAXTitleAttribute,kAXDescriptionAttribute].contains(where: { attribute(item,$0) as? String == "Send" }),
                   attribute(item,kAXEnabledAttribute) as? Bool == true { buttons.append(item) }
                for child in attribute(item,kAXChildrenAttribute) as? [AXUIElement] ?? [] { findSend(child,depth+1) }
            }
            for win in attribute(root,kAXWindowsAttribute) as? [AXUIElement] ?? [] { findSend(win,0) }
            try check()
            var owner: pid_t = -1
            guard buttons.count == 1, budget > 0, AXUIElementGetPid(buttons[0],&owner) == .success,
                  owner == pid, attribute(field,kAXValueAttribute) as? String == prompt else { throw Check.unverifiedDraft }
            let dispatch = ProcessInfo.processInfo.systemUptime * 1000
            let wall = Date().timeIntervalSince1970 * 1000
            guard AXUIElementPerformAction(buttons[0], kAXPressAction as CFString) == .success else {
                throw Check.targetChanged
            }
            emit(["sent":"submit","control":"Send","targetPid":pid,"boardPid":board.pid,"boardWindow":board.id,
                  "monotonicMs":dispatch,"wallMs":wall])
            return
        }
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
        guard !Window.visible().contains(where: { $0.surface != target && $0.surface != .practice && $0.surface != .task }),
              NSWorkspace.shared.frontmostApplication?.processIdentifier == board.pid else {
            throw Check.targetChanged
        }
    }
    let dispatch = Double(DispatchTime.now().uptimeNanoseconds) / 1_000_000
    let wall = Date().timeIntervalSince1970
    for event in [down, up] {
        if launch || virtual { event.post(tap: .cghidEventTap) } else { event.postToPid(pid) }
        usleep(event === down ? 32_000 : 45_000)
    }
    // This is a dispatch timestamp, not an acknowledgement from the app.
    emit(["sent": args[0], "target": target.rawValue, "boardPid": board.pid,
          "boardWindow": board.id, "targetPid": pid,
          "monotonicMs": dispatch, "wallMs": wall * 1_000])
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
            let host = labHost()?.processIdentifier ?? -1
            let selected = [host, Surface.preview.app?.processIdentifier, Surface.practice.app?.processIdentifier]
            let conflicting = (Surface.allCases.filter { $0 != .task }.flatMap(\.bundles) + [hostBundle]).contains { identifier in
                NSRunningApplication.runningApplications(withBundleIdentifier: identifier).contains {
                    !$0.isTerminated && !selected.contains($0.processIdentifier)
                }
            }
            let windows = Window.visible()
            let practice = windows.filter { $0.surface == .practice }
            var focusedPractice: CGWindowID = 0
            if practice.count == 1, let board = practice.first, board.level == 0,
               front == board.pid, AXIsProcessTrusted(), !conflicting {
                let root = AXUIElementCreateApplication(board.pid)
                AXUIElementSetMessagingTimeout(root, 0.2)
                if let focused = attribute(root, kAXFocusedWindowAttribute),
                   CFGetTypeID(focused) == AXUIElementGetTypeID(),
                   board.matches(focused as! AXUIElement),
                   NSWorkspace.shared.frontmostApplication?.processIdentifier == board.pid {
                    focusedPractice = board.id
                }
            }
            emit(["unlocked": unlocked(), "accessibility": AXIsProcessTrusted(),
                  "practiceWindow": focusedPractice,
                  "hostPid": host, "conflicting": conflicting, "systemAlert": systemAlertVisible(),
                  "previewPid": Surface.preview.app?.processIdentifier ?? -1,
                  "practicePid": Surface.practice.app?.processIdentifier ?? -1,
                  "taskPid": Surface.task.app?.processIdentifier ?? -1,
                  "displays": NSScreen.screens.count, "secure": IsSecureEventInputEnabled(),
                  "postEvents": CGPreflightPostEventAccess(),
                  "screen": CGPreflightScreenCaptureAccess(), "available": available,
                  "front": unlocked() ? Surface.of(front)?.rawValue ?? "other" : "locked"])
            for w in windows {
                let eligible = w.surface == .task && w.level == 0 && front == w.pid &&
                    ProcessInfo.processInfo.environment["SKYDIVE_EXPECT_TASK_WINDOW"] == String(w.id)
                let main = eligible ? taskMainWindow(w) : nil
                let web = ProcessInfo.processInfo.environment["SKYDIVE_LIVE_TRIAL"] == "web"
                let tabs = web ? main.map(browserTabIDs) ?? [] : []
                emit(["surface": w.surface.rawValue, "level": w.level, "id": w.id, "trial": main != nil, "accessory":w.accessory, "tabs":tabs,
                      "rect": [w.rect.minX, w.rect.minY, w.rect.width, w.rect.height]])
            }
            return
        }
        if args.first == "quit-owned", args.count == 2 {
            try quitOwned(args[1])
            return
        }
        guard unlocked() else { throw Check.locked }
        guard args.count >= 2, let target = Surface(rawValue: args[1]) else { throw Check.invalidArguments }
        guard target != .task else { throw Check.invalidArguments }
        if args == ["voice-start", "preview"] {
            guard labHost()?.processIdentifier == getppid(), AXIsProcessTrusted(), !systemAlertVisible(),
                  !IsSecureEventInputEnabled(), let pid = Surface.preview.app?.processIdentifier else { throw Check.targetChanged }
            let app = AXUIElementCreateApplication(pid)
            AXUIElementSetMessagingTimeout(app, 0.2)
            var buttons = [AXUIElement]()
            var budget = 180
            func isStart(_ item: AXUIElement) -> Bool {
                attribute(item, kAXRoleAttribute) as? String == "AXButton" &&
                attribute(item, kAXEnabledAttribute) as? Bool == true &&
                [kAXTitleAttribute, kAXDescriptionAttribute].contains { attribute(item, $0) as? String == "Speak to Skydive" }
            }
            func find(_ item: AXUIElement, _ depth: Int) {
                guard depth < 10, budget > 0 else { return }
                budget -= 1
                if isStart(item) { buttons.append(item) }
                for child in attribute(item, kAXChildrenAttribute) as? [AXUIElement] ?? [] { find(child, depth + 1) }
            }
            for window in attribute(app, kAXWindowsAttribute) as? [AXUIElement] ?? [] { find(window, 0) }
            var owner: pid_t = -1
            guard budget > 0, buttons.count == 1, isStart(buttons[0]),
                  AXUIElementGetPid(buttons[0], &owner) == .success, owner == pid,
                  Surface.preview.app?.processIdentifier == pid, labHost()?.processIdentifier == getppid(),
                  unlocked(), !systemAlertVisible(), !IsSecureEventInputEnabled(),
                  AXUIElementPerformAction(buttons[0], kAXPressAction as CFString) == .success else { throw Check.targetChanged }
            emit(["ok": true])
            return
        }
        let board = try Window.practice(for: target)
        if board.surface == .task {
            guard target == .preview, ["enter", "submit", "controls", "snapshot", "close-trial", "check-trial"].contains(args[0]),
                  AXIsProcessTrusted(), !IsSecureEventInputEnabled(), NSScreen.screens.count == 1 else {
                throw Check.invalidArguments
            }
            if args.first == "check-trial" {
                let root = AXUIElementCreateApplication(board.pid)
                AXUIElementSetMessagingTimeout(root, 0.25)
                guard front == board.pid, !systemAlertVisible(),
                      let focused = attribute(root,kAXFocusedWindowAttribute),
                      CFGetTypeID(focused) == AXUIElementGetTypeID(),
                      board.matches(focused as! AXUIElement),
                      let main = taskMainWindow(board),
                      ProcessInfo.processInfo.environment["SKYDIVE_LIVE_TRIAL"] != "web" || ownedBrowserTabs(main)
                else { throw Check.targetChanged }
                emit(["verified": board.id, "pid": board.pid])
                return
            }
            if args.first == "close-trial" {
                guard let main = taskMainWindow(board),
                      ProcessInfo.processInfo.environment["SKYDIVE_LIVE_TRIAL"] != "web" || ownedBrowserTabs(main),
                      let close = attribute(main, kAXCloseButtonAttribute), CFGetTypeID(close) == AXUIElementGetTypeID(),
                      try Window.practice(for: .preview).id == board.id,
                      AXUIElementPerformAction(close as! AXUIElement, kAXPressAction as CFString) == .success
                else { throw Check.targetChanged }
                emit(["closed":board.id])
                return
            }
        }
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
        if ["shortcut", "focus", "hover-editor", "leave-editor", "hover-answer", "hover-scroll", "tap-editor",
            "close-editor", "enter", "submit", "submit-reopen", "cancel", "expand", "deny"].contains(args[0]) {
            try operate(args, target: target, pid: process.processIdentifier, board: board)
            return
        }
        if args.first == "controls" {
            guard AXIsProcessTrusted() else { throw Check.permission }
            let reply = args.count == 3 && ["hi","math","long"].contains(args[2]) ? args[2] : nil
            if let reply { _ = try practiceText(reply, board: board) }
            describeControls(target, pid: process.processIdentifier, reply: reply)
            return
        }
        guard args.first == "snapshot", args.count == 3, args[2].range(of: "^[a-z0-9-]{1,48}$", options: .regularExpression) != nil else {
            throw Check.invalidArguments
        }
        guard CGPreflightScreenCaptureAccess() else { throw Check.permission }
        let content = try await SCShareableContent.excludingDesktopWindows(true, onScreenWindowsOnly: true)
        // Preserve real popovers in the proof. An accessory is never the
        // document, and no other Chrome document is included.
        // Reuse the enumeration that actually passed window validation.
        // A fresh AX enumeration may briefly omit the same visible panel.
        func checkedWindows() throws -> [Window] {
            var all = [Window]()
            let current = try Window.practice(for: target, capture: { all = $0 })
            guard current.id == board.id, current.pid == board.pid else { throw Check.targetChanged }
            return all
        }
        func accessories(_ visible: [Window]) -> [Window] {
            visible.prefix { $0.id != board.id }.filter { $0.pid == board.pid && $0.accessory && board.rect.intersects($0.rect) }
        }
        let visible = try checkedWindows()
        let panels = accessories(visible)
        let ids = Set(visible.filter {
            $0.id == board.id || ($0.surface == target && $0.pid == process.processIdentifier)
        }.map(\.id) + panels.map(\.id))
        let windows = content.windows.filter { ids.contains($0.windowID) }
        guard let display = content.displays.first(where: { $0.displayID == CGMainDisplayID() }),
              windows.contains(where: { $0.windowID == board.id }),
              panels.allSatisfy({ panel in windows.contains { $0.windowID == panel.id } }),
              windows.contains(where: { $0.owningApplication?.processID == process.processIdentifier }) else {
            throw Check.missingPanel
        }
        let conf = SCStreamConfiguration()
        conf.width = CGDisplayPixelsWide(display.displayID)
        conf.height = CGDisplayPixelsHigh(display.displayID)
        conf.showsCursor = true
        conf.capturesAudio = false
        let filter = SCContentFilter(display: display, including: windows)
        let panelIDs = Set(panels.map(\.id))
        guard try Set(accessories(checkedWindows()).map(\.id)) == panelIDs else { throw Check.unverifiedPage }
        let image = try await SCScreenshotManager.captureImage(contentFilter: filter, configuration: conf)
        guard try Set(accessories(checkedWindows()).map(\.id)) == panelIDs else { throw Check.unverifiedPage }
        let url = URL(fileURLWithPath: "evidence/ui-" + target.rawValue + "-" + args[2] + ".png")
        guard let png = NSBitmapImageRep(cgImage: image).representation(using: .png, properties: [:]) else { throw Check.capture }
        try png.write(to: url, options: [.withoutOverwriting])
        emit(["ok":true, "name":url.lastPathComponent, "width":image.width, "height":image.height, "windows":windows.count, "panels":panels.count])
    }
}
