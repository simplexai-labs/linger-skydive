import AppKit
import Carbon

final class ComposerMenu: NSObject, NSMenuDelegate {
    let menu = NSMenu()
    var settings: (() -> Void)?
    var guide: (() -> Void)?
    var shortcutLink: ShortcutLink?
    var resetPosition: (() -> Void)?
    var stop: (() -> Void)?
    var onEscape: ((TimeInterval) -> Void)?
    var changed: ((Bool) -> Void)?
    var updateSetting: (@MainActor (String, String) -> Void)?
    private var openMenus: [ObjectIdentifier: DispatchTime] = [:]
    private var menuTap: CFMachPort?
    private var escapeObserver: CFRunLoopObserver?
    private var lastMenuEscape: TimeInterval?
    static let pauseCheckDelay = DispatchTimeInterval.milliseconds(1500)
    private var hostSequence = 0
    var refreshHostUI: (() -> Void)?
    private var pending: (id: String, session: String, deadline: TimeInterval)?
    private var pendingCheck: (id: String, session: String)?
    private var stopShortcutAvailable: Bool?
    private var reportedStopConflict = false

    // A diagnostic reply contains a settings snapshot for display only.
    // Mark its request so even late replies bypass live settings application.
    static let checkPrefix = "dry-run:"

    @MainActor func requestCheck(session: String) -> String {
        let id = Self.checkPrefix + UUID().uuidString
        pendingCheck = (id, session)
        return id
    }

    @MainActor func finishCheck(for id: String, session: String?, response: [String: JSONValue]?) -> String? {
        guard let request = pendingCheck, request.id == id else { return nil }
        pendingCheck = nil
        guard request.session == session else { return nil }
        guard let response else { return "Dry-run check timed out." }
        let sections = response["sections"]?.arrayValue ?? []
        let control = sections
            .flatMap { $0["controls"]?.arrayValue ?? [] }
            .first { $0["id"]?.stringValue == "runDryRunCheck" }
        guard response["error"]?.stringValue == nil, control?["value"]?.stringValue == "passed" else {
            return "Dry-run check failed."
        }
        return "Dry-run check passed."
    }

    // The registration is refreshed on every launcher state change. Warn once
    // per conflict, and only after the launcher can actually show a banner.
    func updateStopShortcut(available: Bool, conflict: Bool, visible: Bool) -> String? {
        stopShortcutAvailable = available
        if available { reportedStopConflict = false }
        guard !available, conflict, visible, !reportedStopConflict else { return nil }
        reportedStopConflict = true
        return "Stop shortcut in use. Press Esc twice."
    }

    func menuWillOpen(_ menu: NSMenu) {
        let wasEmpty = openMenus.isEmpty
        openMenus[ObjectIdentifier(menu)] = .now() + Self.pauseCheckDelay
        guard wasEmpty else { return }
        beginEscapeTracking()
        changed?(true)
    }

    private func beginEscapeTracking() {
        guard onEscape != nil else { return }
        let mode = CFRunLoopMode(rawValue: RunLoop.Mode.eventTracking.rawValue as CFString)
        // A fast down/up pair can be consumed in one AppKit iteration. Watch
        // only this app's deliveries, only on the main menu tracking loop.
        // The port is invalidated on last close or before the owner goes away.
        if CGPreflightListenEventAccess(), let tap = CGEvent.tapCreateForPid(
            pid: getpid(), place: .headInsertEventTap, options: .listenOnly,
            eventsOfInterest: 1 << CGEventType.keyDown.rawValue,
            callback: { _, type, event, context in
                if type == .keyDown, let context {
                    let owner = Unmanaged<ComposerMenu>.fromOpaque(context).takeUnretainedValue()
                    owner.forwardMenuEscape(event)
                }
                return Unmanaged.passUnretained(event)
            }, userInfo: Unmanaged.passUnretained(self).toOpaque()
        ), let source = CFMachPortCreateRunLoopSource(nil, tap, 0) {
            menuTap = tap
            CFRunLoopAddSource(CFRunLoopGetMain(), source, mode)
            return
        }
        // Without listen access, use AppKit's own event while the menu is
        // tracking. By menuDidClose the current event may already be key-up.
        if let observer = CFRunLoopObserverCreateWithHandler(
            nil, CFRunLoopActivity.beforeSources.rawValue, true, 0, { [weak self] _, _ in
                guard let event = NSApp?.currentEvent, event.type == .keyDown else { return }
                self?.forwardMenuEscape(event.cgEvent)
            }
        ) {
            escapeObserver = observer
            CFRunLoopAddObserver(CFRunLoopGetMain(), observer, mode)
        }
    }

    // Only the host can confirm that its own UI is closed. Recheck an
    // outstanding pause via the authenticated settings channel.
    func acceptHostUI(_ open: Bool, sequence: Int) -> Bool {
        guard sequence > hostSequence else { return false }
        hostSequence = sequence
        if open { scheduleHostCheck(sequence) }
        return true
    }

    private func scheduleHostCheck(_ sequence: Int) {
        DispatchQueue.main.asyncAfter(deadline: .now() + Self.pauseCheckDelay) { [weak self] in
            guard let self, self.hostSequence == sequence, let refresh = self.refreshHostUI else { return }
            refresh()
            self.scheduleHostCheck(sequence)
        }
    }

    static func escapeClosingMenu(_ event: CGEvent?, openedAt: DispatchTime) -> TimeInterval? {
        guard let event, event.type == .keyDown, event.timestamp >= openedAt.uptimeNanoseconds,
              event.getIntegerValueField(.keyboardEventKeycode) == kVK_Escape,
              event.getIntegerValueField(.keyboardEventAutorepeat) == 0,
              event.getIntegerValueField(.eventSourceUserData) != SkydiveProtocolConstants.syntheticEventMagic,
              event.flags.intersection([.maskCommand, .maskAlternate, .maskControl, .maskShift]).isEmpty
        else { return nil }
        return TimeInterval(event.timestamp) / 1_000_000_000
    }

    func forwardMenuEscape(_ event: CGEvent?) {
        guard let deadline = openMenus.values.min(),
              let timestamp = Self.escapeClosingMenu(event, openedAt: deadline - Self.pauseCheckDelay),
              lastMenuEscape.map({ timestamp > $0 }) ?? true else { return }
        lastMenuEscape = timestamp
        onEscape?(timestamp)
    }

    func menuDidClose(_ menu: NSMenu) {
        let id = ObjectIdentifier(menu)
        guard openMenus[id] != nil else { return }
        forwardMenuEscape(NSApp?.currentEvent?.cgEvent)
        finishMenu(id)
    }

    private func finishMenu(_ id: ObjectIdentifier) {
        guard openMenus.removeValue(forKey: id) != nil, openMenus.isEmpty else { return }
        endEscapeTracking()
        changed?(false)
    }

    private func endEscapeTracking() {
        if let menuTap { CFMachPortInvalidate(menuTap) }
        menuTap = nil
        if let escapeObserver { CFRunLoopObserverInvalidate(escapeObserver) }
        escapeObserver = nil
        lastMenuEscape = nil
    }

    deinit { endEscapeTracking() }

    // Tracking can end without a delegate close. Never infer a close from
    // elapsed time alone, or let a delayed close affect a reopened menu.
    @objc private func trackingEnded(_ notification: Notification) {
        guard let menu = notification.object as? NSMenu else { return }
        let id = ObjectIdentifier(menu)
        guard let deadline = openMenus[id] else { return }
        DispatchQueue.main.asyncAfter(deadline: deadline) { [weak self] in
            guard let self, self.openMenus[id] == deadline else { return }
            self.finishMenu(id)
        }
    }

    override init() {
        super.init()
        menu.delegate = self
        NotificationCenter.default.addObserver(self, selector: #selector(trackingEnded(_:)),
                                               name: NSMenu.didEndTrackingNotification, object: nil)
    }

    func menuNeedsUpdate(_ menu: NSMenu) {
        guard menu === self.menu else { return }
        menu.removeAllItems()
        func add(_ title: String, _ action: Selector) -> NSMenuItem {
            let item = menu.addItem(withTitle: title, action: action, keyEquivalent: "")
            item.target = self
            return item
        }
        _ = add("Skydive Settings…", #selector(configure))
        _ = add("Getting Started…", #selector(onboard))
        if let shortcutLink, shortcutLink.available {
            let item = add("Keep Shortcut After Quitting", #selector(background))
            shortcutLink.refreshService()
            item.state = shortcutLink.backgroundState
        }
        menu.addItem(.separator())
        _ = add("Return to Top Center", #selector(reset))
        _ = add("Stop Task", #selector(cancel))
    }

    // A host with a window handles the original click. CLI sessions answer it
    // over the control channel. Never show a menu on an unsolicited snapshot.
    @MainActor func requestSettings(session: String) -> String {
        let id = UUID().uuidString
        pending = (id, session, ProcessInfo.processInfo.systemUptime + 3)
        return id
    }

    @MainActor func settingsMenu(for id: String, session: String?, sections: [JSONValue]) -> NSMenu? {
        guard let request = pending, request.id == id else { return nil }
        pending = nil
        guard request.session == session, ProcessInfo.processInfo.systemUptime <= request.deadline else { return nil }
        let result = NSMenu(title: "Skydive Settings")
        result.delegate = self
        result.autoenablesItems = false
        for control in sections.flatMap({ $0["controls"]?.arrayValue ?? [] }) {
            guard let key = control["id"]?.stringValue, let label = control["label"]?.stringValue,
                  let value = control["value"]?.stringValue else { continue }
            let enabled = control["enabled"]?.boolValue == true
            func option(_ menu: NSMenu, title: String, next: String, checked: Bool) {
                let item = menu.addItem(withTitle: title, action: #selector(selectSetting(_:)), keyEquivalent: "")
                item.target = self
                item.representedObject = [key, next]
                item.isEnabled = enabled
                item.state = checked ? .on : .off
            }
            switch key {
            case "mode", "pointerSpeedMode", "launcherShortcut":
                let submenu = NSMenu(title: label)
                submenu.autoenablesItems = false
                if key == "launcherShortcut" {
                    let reserved = HotKeySpec.enabledSystemShortcuts() ?? []
                    var values = ["Option+Space", "Command+Shift+Space", "Control+Option+S",
                                  "Control+Option+Space", "Command+Option+Space"]
                    if !values.contains(value) { values.insert(value, at: 0) }
                    for next in values {
                        option(submenu, title: next, next: next, checked: next == value)
                        if let spec = HotKeySpec.launcher(next), reserved.contains(spec) {
                            submenu.items.last?.isEnabled = false
                            submenu.items.last?.toolTip = "Already in use by macOS"
                        }
                    }
                } else {
                    for choice in control["choices"]?.arrayValue ?? [] {
                        guard let next = choice["value"]?.stringValue, let title = choice["label"]?.stringValue else { continue }
                        option(submenu, title: title, next: next, checked: next == value)
                        submenu.items.last?.toolTip = choice["caption"]?.stringValue
                    }
                }
                if !submenu.items.isEmpty {
                    let item = result.addItem(withTitle: label, action: nil, keyEquivalent: "")
                    item.submenu = submenu
                    item.isEnabled = enabled
                }
            case "compositeVideoCursor":
                option(result, title: label, next: value == "true" ? "false" : "true", checked: value == "true")
            case "runDryRunCheck":
                guard control["kind"]?.stringValue == "action" else { continue }
                option(result, title: label, next: "ready", checked: false)
                result.items.last?.toolTip = control["hint"]?.stringValue
                if pendingCheck?.session == session { result.items.last?.isEnabled = false }
            case "modelName", "voiceMode", "stopShortcut", "showInputStatusHUD":
                let detail = key == "stopShortcut" && stopShortcutAvailable == false ? "Press Esc twice" : value
                let item = result.addItem(withTitle: "\(label)   \(detail)", action: nil, keyEquivalent: "")
                item.isEnabled = false
                item.toolTip = control["hint"]?.stringValue
            default:
                continue
            }
        }
        return result.items.isEmpty ? nil : result
    }

    @MainActor @objc private func selectSetting(_ sender: NSMenuItem) {
        guard let pair = sender.representedObject as? [String], pair.count == 2, sender.isEnabled else { return }
        updateSetting?(pair[0], pair[1])
    }

    @objc private func configure() { settings?() }
    @objc private func onboard() { guide?() }
    @objc private func background() { shortcutLink?.toggle() }
    @objc private func reset() { resetPosition?() }
    @objc private func cancel() { stop?() }
}
