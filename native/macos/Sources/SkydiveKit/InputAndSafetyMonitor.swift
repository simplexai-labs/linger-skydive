import AppKit
import Carbon
import CoreGraphics
import Foundation

public enum EscapeAction: Equatable, Sendable {
    case none
    case singleEscapeInterrupt
    case doubleEscapeKillswitch
}

public final class EscKillswitchDetector: @unchecked Sendable {
    private let windowSeconds: TimeInterval
    private let lock = NSLock()
    private var lastEscapeAt: TimeInterval?

    public init(windowSeconds: TimeInterval = 1.0) {
        self.windowSeconds = windowSeconds
    }

    public func reset() {
        lock.lock()
        lastEscapeAt = nil
        lock.unlock()
    }

    public func recordEscape(at timestamp: TimeInterval, ttsSpeaking: Bool) -> EscapeAction {
        lock.lock()
        defer { lock.unlock() }
        if let prev = lastEscapeAt, (timestamp - prev) <= windowSeconds {
            lastEscapeAt = nil
            return .doubleEscapeKillswitch
        }
        lastEscapeAt = timestamp
        return ttsSpeaking ? .singleEscapeInterrupt : .none
    }
}

public enum InputChannel: String, Codable, Sendable, CaseIterable {
    case pointer
    case keyboard
    case click

    public var nackScope: InputNackScope {
        switch self {
        case .pointer: return .pointer
        case .keyboard: return .keyboard
        case .click: return .click
        }
    }
}

/// Tracks independent per-channel human activity timestamps and quiet periods
/// so pointer, keyboard, and click channels do not unnecessarily block each other.
public final class ChannelQuietTracker: @unchecked Sendable {
    public static let defaultPointerMs: Double = 600.0
    public static let defaultKeyboardMs: Double = 800.0
    public static let defaultClickMs: Double = 1_000.0

    private let lock = NSLock()
    private var quietPeriodMs: [InputChannel: Double]
    private var lastHumanEventMs: [InputChannel: Double] = [:]

    public init(
        pointerMs: Double = ChannelQuietTracker.defaultPointerMs,
        keyboardMs: Double = ChannelQuietTracker.defaultKeyboardMs,
        clickMs: Double = ChannelQuietTracker.defaultClickMs
    ) {
        self.quietPeriodMs = [
            .pointer: max(0.0, min(5_000.0, pointerMs)),
            .keyboard: max(0.0, min(5_000.0, keyboardMs)),
            .click: max(0.0, min(5_000.0, clickMs)),
        ]
    }

    public func updateQuietPeriods(pointerMs: Double? = nil, keyboardMs: Double? = nil, clickMs: Double? = nil) {
        lock.lock()
        if let p = pointerMs { quietPeriodMs[.pointer] = max(0.0, min(5_000.0, p)) }
        if let k = keyboardMs { quietPeriodMs[.keyboard] = max(0.0, min(5_000.0, k)) }
        if let c = clickMs { quietPeriodMs[.click] = max(0.0, min(5_000.0, c)) }
        lock.unlock()
    }

    public func currentPeriods() -> (pointerMs: Double, keyboardMs: Double, clickMs: Double) {
        lock.lock()
        defer { lock.unlock() }
        return (
            quietPeriodMs[.pointer] ?? Self.defaultPointerMs,
            quietPeriodMs[.keyboard] ?? Self.defaultKeyboardMs,
            quietPeriodMs[.click] ?? Self.defaultClickMs
        )
    }

    public func recordHumanEvent(
        channel: InputChannel,
        nowMs: Double = SkydiveProtocolConstants.monotonicNowMs()
    ) {
        lock.lock()
        lastHumanEventMs[channel] = nowMs
        lock.unlock()
    }

    public func remainingQuietMs(
        for channel: InputChannel,
        nowMs: Double = SkydiveProtocolConstants.monotonicNowMs()
    ) -> Double {
        lock.lock()
        defer { lock.unlock() }
        guard let last = lastHumanEventMs[channel] else { return 0.0 }
        let period = quietPeriodMs[channel] ?? 0.0
        guard period > 0 else { return 0.0 }
        let elapsed = nowMs - last
        if elapsed < 0 {
            return period
        }
        return max(0.0, period - elapsed)
    }

    public func isQuiet(
        for channel: InputChannel,
        nowMs: Double = SkydiveProtocolConstants.monotonicNowMs()
    ) -> Bool {
        remainingQuietMs(for: channel, nowMs: nowMs) <= 0.0
    }

    public func reset() {
        lock.lock()
        lastHumanEventMs.removeAll()
        lock.unlock()
    }
}

public enum HeldInputKind: Hashable, Sendable {
    case modifier(String)
    case key(String)
    case mouseButton(String)

    var label: String {
        switch self {
        case .modifier(let m): return m
        case .key(let k): return "key:\(k)"
        case .mouseButton(let b): return "mouse:\(b)"
        }
    }
}

/// Tracks exclusively modifiers, regular keys, and mouse buttons pressed by the AI so
/// emergency release never disturbs keys physically held by the human user.
public final class ModifierTracker: @unchecked Sendable {
    private let lock = NSLock()
    // A nil PID means this press was sent to HID. Never infer its destination
    // from the current mode or from the app that happens to be active at stop.
    struct Press {
        let kind: HeldInputKind
        let targetPID: pid_t?
        let code: CGKeyCode?
        let point: CGPoint?

        var releaseOrder: Int {
            switch kind {
            case .key: return 0
            case .modifier: return 1
            case .mouseButton: return 2
            }
        }
    }

    private var held: [Press] = []
    private let releaseSink: (CGEvent, pid_t?) -> Void

    public convenience init() {
        self.init { event, pid in
            if let pid { event.postToPid(pid) }
            else { event.post(tap: .cghidEventTap) }
        }
    }

    init(releaseSink: @escaping (CGEvent, pid_t?) -> Void) {
        self.releaseSink = releaseSink
    }

    public static func normalizeModifier(_ raw: String) -> String? {
        switch raw.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() {
        case "cmd", "command", "meta", "super":
            return "cmd"
        case "shift":
            return "shift"
        case "ctrl", "control":
            return "ctrl"
        case "opt", "option", "alt":
            return "option"
        case "fn", "function":
            return "fn"
        default:
            return nil
        }
    }

    public static func keyCodeForModifier(_ canonical: String) -> CGKeyCode? {
        switch canonical {
        case "cmd": return CGKeyCode(kVK_Command)
        case "shift": return CGKeyCode(kVK_Shift)
        case "ctrl": return CGKeyCode(kVK_Control)
        case "option": return CGKeyCode(kVK_Option)
        case "fn": return CGKeyCode(kVK_Function)
        default: return nil
        }
    }

    private func markDown(_ kind: HeldInputKind, targetPID: pid_t?, code: CGKeyCode? = nil, point: CGPoint? = nil) {
        lock.withLock {
            held.removeAll { $0.kind == kind && $0.targetPID == targetPID }
            held.append(Press(kind: kind, targetPID: targetPID, code: code, point: point))
        }
    }

    // A named release can arrive after the target changed. Prefer its matching
    // receiver when several apps hold the same key, otherwise use the original.
    func takePress(
        _ kind: HeldInputKind, code: CGKeyCode? = nil, preferredPID: pid_t? = nil,
        exactPID: Bool = false, consume: Bool = true
    ) -> Press? {
        lock.withLock {
            func matches(_ press: Press) -> Bool {
                if press.kind == kind { return true }
                if case .key = kind, case .key = press.kind, let code { return press.code == code }
                return false
            }
            let index = held.lastIndex { $0.targetPID == preferredPID && matches($0) }
                ?? (exactPID ? nil : held.lastIndex(where: matches))
            guard let index else { return nil }
            return consume ? held.remove(at: index) : held[index]
        }
    }

    public func markModifierDown(_ raw: String, targetPID: pid_t? = nil) {
        guard let canonical = Self.normalizeModifier(raw) else { return }
        markDown(.modifier(canonical), targetPID: targetPID, code: Self.keyCodeForModifier(canonical))
    }

    public func markModifierUp(_ raw: String, targetPID: pid_t? = nil) {
        guard let canonical = Self.normalizeModifier(raw) else { return }
        _ = takePress(.modifier(canonical), preferredPID: targetPID, exactPID: true)
    }

    public func markKeyDown(_ rawKey: String, code: CGKeyCode, targetPID: pid_t? = nil) {
        let canonical = rawKey.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        guard !canonical.isEmpty else { return }
        markDown(.key(canonical), targetPID: targetPID, code: code)
    }

    @discardableResult
    public func markKeyUp(_ rawKey: String, code: CGKeyCode? = nil) -> CGKeyCode? {
        let canonical = rawKey.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        guard !canonical.isEmpty else { return nil }
        return takePress(.key(canonical), code: code)?.code
    }

    public func markMouseDown(_ button: String, at point: CGPoint? = nil, targetPID: pid_t? = nil) {
        let normalized = button.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        markDown(.mouseButton(normalized), targetPID: targetPID, point: point)
    }

    public func markMouseUp(_ button: String, targetPID: pid_t? = nil) {
        let normalized = button.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        _ = takePress(.mouseButton(normalized), preferredPID: targetPID, exactPID: true)
    }

    public func snapshotHeld() -> [String] {
        lock.withLock { held.map { $0.kind.label }.sorted() }
    }

    public func snapshotAIHeldModifiers() -> [String] {
        lock.withLock {
            held.compactMap { press -> String? in
                if case .modifier(let name) = press.kind { return name }
                return nil
            }.sorted()
        }
    }

    public func snapshotAIHeldKeys() -> [String] {
        lock.withLock {
            held.compactMap { press -> String? in
                if case .key(let name) = press.kind { return name }
                return nil
            }.sorted()
        }
    }

    func activeModifiers(targetPID: pid_t?) -> [String] {
        lock.withLock {
            held.compactMap { press -> String? in
                if case .modifier(let name) = press.kind, press.targetPID == targetPID { return name }
                return nil
            }
        }
    }

    public func activeModifierFlags(targetPID: pid_t? = nil) -> CGEventFlags {
        let mods = activeModifiers(targetPID: targetPID)
        var flags: CGEventFlags = []
        if mods.contains("cmd") { flags.insert(.maskCommand) }
        if mods.contains("shift") { flags.insert(.maskShift) }
        if mods.contains("ctrl") { flags.insert(.maskControl) }
        if mods.contains("option") { flags.insert(.maskAlternate) }
        if mods.contains("fn") { flags.insert(.maskSecondaryFn) }
        return flags
    }

    public func currentMousePressedAt() -> CGPoint? {
        lock.withLock { held.last(where: { $0.point != nil })?.point }
    }

    @discardableResult
    public func releaseAIHeldOnly(
        postEvents: Bool = true,
        cursorPoint: CGPoint = .zero,
        targetPID _: pid_t? = nil,
        eventObserver: ((_ kind: String, _ point: CGPoint?) -> Void)? = nil
    ) -> [String] {
        // Drain once under the lock. A simultaneous disconnect and Escape
        // cannot send duplicate releases or substitute the new target PID.
        let presses = lock.withLock {
            let pending = held
            held.removeAll()
            return pending
        }.sorted { ($0.releaseOrder, $0.kind.label) < ($1.releaseOrder, $1.kind.label) }

        let source = postEvents ? CGEventSource(stateID: .privateState) : nil
        source?.localEventsSuppressionInterval = 0
        func post(_ event: CGEvent?, to pid: pid_t?) {
            guard let event else { return }
            event.setIntegerValueField(.eventSourceUserData, value: SkydiveProtocolConstants.syntheticEventMagic)
            releaseSink(event, pid)
        }
        for press in presses {
            switch press.kind {
            case .key, .modifier:
                if postEvents, let code = press.code {
                    post(CGEvent(keyboardEventSource: source, virtualKey: code, keyDown: false), to: press.targetPID)
                }
                eventObserver?("keyUp:\(press.kind.label)", nil)
            case .mouseButton(let button):
                let releasePoint = press.point ?? cursorPoint
                let type: CGEventType
                let cgButton: CGMouseButton
                switch button {
                case "right": type = .rightMouseUp; cgButton = .right
                case "middle": type = .otherMouseUp; cgButton = .center
                default: type = .leftMouseUp; cgButton = .left
                }
                if press.targetPID == nil {
                    if postEvents {
                        post(CGEvent(mouseEventSource: source, mouseType: .mouseMoved,
                                     mouseCursorPosition: releasePoint, mouseButton: .left), to: nil)
                    }
                    eventObserver?("dragRollback:\(button)", releasePoint)
                }
                if postEvents {
                    post(CGEvent(mouseEventSource: source, mouseType: type,
                                 mouseCursorPosition: releasePoint, mouseButton: cgButton), to: press.targetPID)
                }
                eventObserver?("mouseUp:\(button)", releasePoint)
            }
        }
        return presses.map { $0.kind.label }
    }

    @discardableResult
    public func releaseAllHeld(
        postEvents: Bool = true,
        cursorPoint: CGPoint = .zero,
        targetPID: pid_t? = nil
    ) -> [String] {
        releaseAIHeldOnly(postEvents: postEvents, cursorPoint: cursorPoint, targetPID: targetPID)
    }
}

public enum ModePolicy {
    public static let guideVerbs: Set<String> = [
        "say", "point", "circle", "arrow", "highlight", "box", "step", "label", "answer", "clear", "note", "done", "inspect",
    ]

    public static let actingVerbs: Set<String> = [
        "move", "click", "double", "drag", "scroll", "type", "press", "hold", "release", "wait", "sleep", "open", "focus", "inspect",
        "menu", "set_value", "select", "scroll_to",
    ]

    private static let backgroundBlockedCombos: Set<String> = [
        "cmd+space",
        "cmd+tab",
        "cmd+shift+tab",
        "ctrl+up",
        "ctrl+down",
        "ctrl+left",
        "ctrl+right",
        "cmd+option+escape",
        "cmd+option+esc",
    ]

    public static func validate(mode: SkydiveMode, command: ComputerCommand) -> String? {
        let verb = command.verb.lowercased()
        switch mode {
        case .guide:
            if !guideVerbs.contains(verb) {
                return "guide_mode_acting_denied"
            }
            return nil
        case .background:
            if verb == "press", command.element == nil, let raw = command.args.first?.stringValue {
                return backgroundShortcutError(raw)
            }
            return nil
        case .dryRun, .drive:
            return nil
        }
    }

    static func backgroundShortcutError(_ raw: String) -> String? {
        let parts = raw.split(separator: "+").map { $0.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() }
        var mods: [String] = []
        var keys: [String] = []
        for p in parts {
            if let m = ModifierTracker.normalizeModifier(p) {
                if !mods.contains(m) { mods.append(m) }
            } else {
                keys.append(p)
            }
        }
        let order = ["cmd", "ctrl", "option", "shift", "fn"]
        mods.sort { (order.firstIndex(of: $0) ?? 99) < (order.firstIndex(of: $1) ?? 99) }
        let combo = (mods + keys).joined(separator: "+")
        return backgroundBlockedCombos.contains(combo) ? "background_mode_global_shortcut_denied" : nil
    }
}

public enum VirtualKeyRoutingDecision: Equatable, Sendable {
    case passThrough
    case swallowOnly
    case routeToComposer
    case closeComposer
}

public final class UserInputTap: @unchecked Sendable {
    private let killswitch: EscKillswitchDetector
    public let quietTracker: ChannelQuietTracker
    private let secureInputChecker: @Sendable () -> Bool
    private let lock = NSLock()

    private final class WeakTapBox: @unchecked Sendable {
        let lock = NSLock()
        weak var owner: UserInputTap?
        init(owner: UserInputTap) { self.owner = owner }
    }

    private final class OnceTapBoxReleaser: @unchecked Sendable {
        private let lock = NSLock()
        private var unmanaged: Unmanaged<WeakTapBox>?

        init(_ unmanaged: Unmanaged<WeakTapBox>) {
            self.unmanaged = unmanaged
        }

        func releaseOnce() {
            let target = lock.withLock { () -> Unmanaged<WeakTapBox>? in
                let current = unmanaged
                unmanaged = nil
                return current
            }
            target?.release()
        }
    }

    private var eventTap: CFMachPort?
    private var runLoopSource: CFRunLoopSource?
    private var tapThread: Thread?
    private var tapRunLoop: CFRunLoop?
    private var tapBox: WeakTapBox?
    private var tapBoxReleaser: OnceTapBoxReleaser?
    private var activeTapEnabled = false
    private var activeMode: SkydiveMode = .dryRun
    private var isDrivingTurn = false
    private var isTTSSpeaking = false
    private var composerCapturingText = false
    private var lastSyntheticCursor: CGPoint?
    private var lastHumanPointerPoint: CGPoint?
    private var ignoreSyntheticMoveUntil: TimeInterval = 0
    private var recentMoves: [(time: TimeInterval, point: CGPoint)] = []
    private let pointerMoveTolerancePx: CGFloat = 12.0
    private let pointerMoveImmediatePx: CGFloat = 28.0
    private let pointerQuietThresholdPx: CGFloat = 10.0
    private let pointerMoveWindowSeconds: TimeInterval = 0.25
    private let pointerMoveMinEvents: Int = 2

    public var onEscapeKillswitch: (@Sendable () -> Void)?
    public var onSingleEscape: (@Sendable () -> Void)?
    public var onUserTakeover: (@Sendable () -> Void)?
    public var onScopedUserTakeover: (@Sendable (_ scope: InputNackScope, _ monoMs: Double, _ ntpMs: Double) -> Void)?
    public var onComposerVirtualKey: (@Sendable (_ keyCode: CGKeyCode, _ characters: String?, _ flags: CGEventFlags) -> Void)?
    public var onComposerEscape: (@Sendable () -> Void)?
    public var onComposerBlur: (@Sendable () -> Void)?
    public var isPointInsideComposer: (@Sendable (_ cgPoint: CGPoint) -> Bool)?
    public var onIdleEscape: (@Sendable () -> Void)?

    public init(
        killswitch: EscKillswitchDetector = EscKillswitchDetector(),
        quietTracker: ChannelQuietTracker = ChannelQuietTracker(),
        secureInputChecker: @escaping @Sendable () -> Bool = { IsSecureEventInputEnabled() }
    ) {
        self.killswitch = killswitch
        self.quietTracker = quietTracker
        self.secureInputChecker = secureInputChecker
    }

    deinit {
        stop()
    }

    public var isActiveTap: Bool {
        lock.withLock { activeTapEnabled }
    }

    public var isComposerCapturingText: Bool {
        lock.withLock { composerCapturingText }
    }

    public func setComposerCapturingText(_ capturing: Bool) {
        lock.withLock {
            composerCapturingText = capturing
        }
    }

    public func canUseReverseVirtualFocus() -> Bool {
        lock.withLock({ activeTapEnabled }) && !secureInputChecker()
    }

    public func setMode(_ mode: SkydiveMode) {
        lock.lock()
        activeMode = mode
        lock.unlock()
    }

    public func setDrivingTurn(_ driving: Bool, initialCursor: CGPoint? = nil) {
        let seededCursor = driving ? (initialCursor ?? CGEvent(source: nil)?.location) : nil
        lock.lock()
        isDrivingTurn = driving
        if driving {
            if lastSyntheticCursor == nil {
                lastSyntheticCursor = seededCursor
            }
            recentMoves.removeAll()
        } else {
            lastSyntheticCursor = nil
            recentMoves.removeAll()
        }
        lock.unlock()
    }

    public func setTTSSpeaking(_ speaking: Bool) {
        lock.lock()
        isTTSSpeaking = speaking
        lock.unlock()
    }

    public func noteSyntheticCursor(_ point: CGPoint) {
        lock.lock()
        lastSyntheticCursor = point
        ignoreSyntheticMoveUntil = Date().timeIntervalSinceReferenceDate + 0.18
        recentMoves.removeAll()
        lock.unlock()
    }

    public static func isSystemLevelShortcut(keyCode: CGKeyCode, flags: CGEventFlags) -> Bool {
        let hasCmd = flags.contains(.maskCommand)
        let hasOpt = flags.contains(.maskAlternate)
        let hasCtrl = flags.contains(.maskControl)
        if hasCmd {
            if keyCode == CGKeyCode(kVK_Tab) ||
                keyCode == CGKeyCode(kVK_Space) ||
                keyCode == CGKeyCode(kVK_ANSI_Q) {
                return true
            }
            if hasOpt && keyCode == CGKeyCode(kVK_Escape) {
                return true
            }
        }
        if hasCtrl && (
            keyCode == CGKeyCode(kVK_LeftArrow) ||
            keyCode == CGKeyCode(kVK_RightArrow) ||
            keyCode == CGKeyCode(kVK_UpArrow) ||
            keyCode == CGKeyCode(kVK_DownArrow) ||
            keyCode == CGKeyCode(kVK_Space)
        ) {
            return true
        }
        if hasOpt && keyCode == CGKeyCode(kVK_Space) {
            return true
        }
        return false
    }

    /// Pure decision helper for Reverse Virtual Focus Routing: determines whether
    /// a keyboard event should be swallowed and routed to the non-activating overlay composer.
    public static func evaluateVirtualComposerKeyEvent(
        type: CGEventType,
        keyCode: CGKeyCode,
        flags: CGEventFlags,
        isSynthetic: Bool,
        composerCapturing: Bool,
        secureInput: Bool,
        activeTap: Bool = true
    ) -> VirtualKeyRoutingDecision {
        guard !isSynthetic, composerCapturing, !secureInput, activeTap else {
            return .passThrough
        }
        guard type == .keyDown || type == .keyUp else {
            return .passThrough
        }
        if isSystemLevelShortcut(keyCode: keyCode, flags: flags) {
            return .passThrough
        }
        if keyCode == CGKeyCode(kVK_Escape) {
            return type == .keyDown ? .closeComposer : .swallowOnly
        }
        return type == .keyDown ? .routeToComposer : .swallowOnly
    }

    /// Returns `true` when a human click outside the capsule or an app-switching
    /// system shortcut should immediately release virtual composer keyboard capture
    /// so subsequent keystrokes go straight to the user's focused app.
    public static func shouldBlurVirtualComposer(
        type: CGEventType,
        point: CGPoint,
        keyCode: CGKeyCode,
        flags: CGEventFlags,
        isSynthetic: Bool,
        composerCapturing: Bool,
        isPointInsideComposer: ((CGPoint) -> Bool)?
    ) -> Bool {
        guard !isSynthetic, composerCapturing else { return false }
        switch type {
        case .leftMouseDown, .rightMouseDown, .otherMouseDown:
            return !(isPointInsideComposer?(point) ?? false)
        case .keyDown:
            return isSystemLevelShortcut(keyCode: keyCode, flags: flags)
        default:
            return false
        }
    }

    /// P1.8 mouse-jitter filter: uses `CGEventCopyIOHIDEvent` ONLY to ignore small
    /// untagged synthetic `.mouseMoved` jitter (`ioHIDType == 0` AND small distance).
    /// NEVER drops untagged `keyDown`, mouse clicks, scroll wheel, or drags so
    /// remote-desktop users (UU Remote / Screen Sharing) can ALWAYS take over.
    public static func shouldIgnoreNonHIDMouseJitter(
        type: CGEventType,
        ioHIDType: UInt32?,
        distanceFromLastSyntheticPx: CGFloat?,
        thresholdPx: CGFloat = 28.0
    ) -> Bool {
        guard type == .mouseMoved else { return false }
        guard let ioHIDType, ioHIDType == 0 else { return false }
        guard let dist = distanceFromLastSyntheticPx else { return false }
        return dist <= thresholdPx
    }

    public func evaluatePointerMove(
        at point: CGPoint,
        isDrag: Bool = false,
        now: TimeInterval = Date().timeIntervalSinceReferenceDate
    ) -> Bool {
        lock.lock()
        defer { lock.unlock() }
        guard activeMode == .drive && isDrivingTurn else { return false }
        if now < ignoreSyntheticMoveUntil {
            return false
        }
        if let lastPt = lastSyntheticCursor {
            let dist = hypot(point.x - lastPt.x, point.y - lastPt.y)
            if dist <= pointerMoveTolerancePx {
                return false
            }
            if !isDrag && dist <= pointerMoveImmediatePx {
                recentMoves = recentMoves.filter { (now - $0.time) <= pointerMoveWindowSeconds }
                recentMoves.append((now, point))
                if recentMoves.count < pointerMoveMinEvents {
                    return false
                }
            }
        }
        recentMoves.removeAll()
        return true
    }

    @discardableResult
    public func start() -> Bool {
        lock.lock()
        if eventTap != nil {
            lock.unlock()
            return true
        }
        lock.unlock()

        let eventTypes: [CGEventType] = [
            .leftMouseDown,
            .rightMouseDown,
            .otherMouseDown,
            .mouseMoved,
            .leftMouseDragged,
            .rightMouseDragged,
            .keyDown,
            .keyUp,
            .flagsChanged,
            .scrollWheel,
        ]
        let mask: CGEventMask = eventTypes.reduce(0) { acc, type in
            acc | (CGEventMask(1) << type.rawValue)
        }

        let box = WeakTapBox(owner: self)
        let retainedBox = Unmanaged.passRetained(box)
        let boxPtr = retainedBox.toOpaque()
        let releaser = OnceTapBoxReleaser(retainedBox)
        let callback: CGEventTapCallBack = { _, type, event, userInfo in
            guard let userInfo else { return Unmanaged.passUnretained(event) }
            let box = Unmanaged<WeakTapBox>.fromOpaque(userInfo).takeUnretainedValue()
            let owner = box.lock.withLock { box.owner }
            guard let monitor = owner else {
                return Unmanaged.passUnretained(event)
            }
            return monitor.handleTapEvent(type: type, event: event)
        }

        // Prefer active `.defaultTap` so Reverse Virtual Focus Routing can swallow
        // physical keystrokes while composer is open; gracefully fall back to `.listenOnly`.
        var usedActiveTap = true
        var createdTap = CGEvent.tapCreate(
            tap: .cgSessionEventTap,
            place: .headInsertEventTap,
            options: .defaultTap,
            eventsOfInterest: mask,
            callback: callback,
            userInfo: boxPtr
        )
        if createdTap == nil {
            usedActiveTap = false
            createdTap = CGEvent.tapCreate(
                tap: .cgSessionEventTap,
                place: .headInsertEventTap,
                options: .listenOnly,
                eventsOfInterest: mask,
                callback: callback,
                userInfo: boxPtr
            )
        }
        guard let tap = createdTap else {
            releaser.releaseOnce()
            return false
        }

        let source = CFMachPortCreateRunLoopSource(kCFAllocatorDefault, tap, 0)
        let ready = DispatchSemaphore(value: 0)
        let worker = Thread { [weak self] in
            defer {
                releaser.releaseOnce()
            }
            let rl = CFRunLoopGetCurrent()
            var ctx = CFRunLoopTimerContext()
            let keepAlive = CFRunLoopTimerCreate(
                kCFAllocatorDefault,
                CFAbsoluteTimeGetCurrent() + 3600.0 * 24.0 * 365.0,
                3600.0 * 24.0 * 365.0,
                0,
                0,
                { _, _ in },
                &ctx
            )
            if let keepAlive {
                CFRunLoopAddTimer(rl, keepAlive, .commonModes)
            }
            if let source {
                CFRunLoopAddSource(rl, source, .commonModes)
            }
            CGEvent.tapEnable(tap: tap, enable: true)
            self?.lock.withLock {
                self?.tapRunLoop = rl
            }
            ready.signal()
            CFRunLoopRun()
            if let keepAlive {
                CFRunLoopRemoveTimer(rl, keepAlive, .commonModes)
            }
        }
        worker.name = "com.heylinger.skydive.event-tap"
        worker.qualityOfService = .userInteractive

        lock.lock()
        eventTap = tap
        runLoopSource = source
        tapThread = worker
        tapBox = box
        tapBoxReleaser = releaser
        activeTapEnabled = usedActiveTap
        lock.unlock()

        worker.start()
        _ = ready.wait(timeout: .now() + .seconds(1))
        return true
    }

    public func stop() {
        lock.lock()
        let tap = eventTap
        let source = runLoopSource
        let rl = tapRunLoop
        let box = tapBox
        let releaser = tapBoxReleaser
        eventTap = nil
        runLoopSource = nil
        tapThread = nil
        tapRunLoop = nil
        tapBox = nil
        tapBoxReleaser = nil
        activeTapEnabled = false
        composerCapturingText = false
        lock.unlock()

        if let box {
            box.lock.withLock { box.owner = nil }
        }
        if let tap {
            CGEvent.tapEnable(tap: tap, enable: false)
            CFMachPortInvalidate(tap)
        }
        if let rl {
            let done = DispatchSemaphore(value: 0)
            CFRunLoopPerformBlock(rl, CFRunLoopMode.commonModes.rawValue) {
                if let source {
                    CFRunLoopRemoveSource(rl, source, .commonModes)
                }
                releaser?.releaseOnce()
                CFRunLoopStop(rl)
                done.signal()
            }
            CFRunLoopWakeUp(rl)
            // Never release `box` on timeout here: if a tap callback blocked >250 ms,
            // `worker`'s queued block / `defer` will execute `releaser.releaseOnce()`
            // strictly once after the callback returns, avoiding both UAF and double-release.
            _ = done.wait(timeout: .now() + .milliseconds(250))
        } else {
            releaser?.releaseOnce()
        }
    }

    public var isRunningOnDedicatedRunLoopForTesting: Bool {
        lock.withLock { tapRunLoop != nil && tapRunLoop !== CFRunLoopGetMain() }
    }

    private func handleTapEvent(type: CGEventType, event: CGEvent) -> Unmanaged<CGEvent>? {
        if type == .tapDisabledByTimeout || type == .tapDisabledByUserInput {
            let tap = lock.withLock { eventTap }
            if let tap {
                CGEvent.tapEnable(tap: tap, enable: true)
            }
            return Unmanaged.passUnretained(event)
        }

        let isSynthetic = event.getIntegerValueField(.eventSourceUserData) == SkydiveProtocolConstants.syntheticEventMagic
        if isSynthetic {
            return Unmanaged.passUnretained(event)
        }

        let (capturing, activeTap) = lock.withLock { (composerCapturingText, activeTapEnabled) }
        let keyCode = CGKeyCode(event.getIntegerValueField(.keyboardEventKeycode))

        if Self.shouldBlurVirtualComposer(
            type: type,
            point: event.location,
            keyCode: keyCode,
            flags: event.flags,
            isSynthetic: false,
            composerCapturing: capturing,
            isPointInsideComposer: isPointInsideComposer
        ) {
            lock.withLock { composerCapturingText = false }
            onComposerBlur?()
            return Unmanaged.passUnretained(event)
        }

        if type == .keyDown && keyCode == CGKeyCode(kVK_Escape) && !Self.isSystemLevelShortcut(keyCode: keyCode, flags: event.flags) {
            let speaking = lock.withLock { isTTSSpeaking }
            let action = killswitch.recordEscape(at: Date().timeIntervalSinceReferenceDate, ttsSpeaking: speaking)
            switch action {
            case .doubleEscapeKillswitch:
                onEscapeKillswitch?()
                return (capturing && activeTap) ? nil : Unmanaged.passUnretained(event)
            case .singleEscapeInterrupt:
                if capturing && activeTap && !secureInputChecker() {
                    onComposerEscape?()
                    return nil
                }
                onSingleEscape?()
                return Unmanaged.passUnretained(event)
            case .none:
                if capturing && activeTap && !secureInputChecker() {
                    onComposerEscape?()
                    return nil
                }
                onIdleEscape?()
            }
        }

        let routing = Self.evaluateVirtualComposerKeyEvent(
            type: type,
            keyCode: keyCode,
            flags: event.flags,
            isSynthetic: false,
            composerCapturing: capturing,
            secureInput: secureInputChecker(),
            activeTap: activeTap
        )
        switch routing {
        case .routeToComposer:
            let chars = KeyboardLayout.shared.translate(keyCode: keyCode, flags: event.flags)
            onComposerVirtualKey?(keyCode, chars, event.flags)
            return nil
        case .closeComposer:
            onComposerEscape?()
            return nil
        case .swallowOnly:
            return nil
        case .passThrough:
            break
        }

        let monoMs = SkydiveProtocolConstants.monotonicNowMs()
        let ntpMs = SkydiveProtocolConstants.ntpNowMs()

        // Record non-composer human input into 3-channel quiet tracker.
        switch type {
        case .leftMouseDown, .rightMouseDown, .otherMouseDown:
            quietTracker.recordHumanEvent(channel: .click, nowMs: monoMs)
        case .keyDown:
            quietTracker.recordHumanEvent(channel: .keyboard, nowMs: monoMs)
        case .scrollWheel:
            quietTracker.recordHumanEvent(channel: .pointer, nowMs: monoMs)
        case .leftMouseDragged, .rightMouseDragged:
            quietTracker.recordHumanEvent(channel: .pointer, nowMs: monoMs)
            lock.withLock { lastHumanPointerPoint = event.location }
        case .mouseMoved:
            let movedEnough = lock.withLock { () -> Bool in
                let pt = event.location
                defer { lastHumanPointerPoint = pt }
                guard let prev = lastHumanPointerPoint else { return true }
                return hypot(pt.x - prev.x, pt.y - prev.y) > pointerQuietThresholdPx
            }
            if movedEnough {
                quietTracker.recordHumanEvent(channel: .pointer, nowMs: monoMs)
            }
        default:
            break
        }

        let (mode, driving) = lock.withLock {
            (activeMode, isDrivingTurn)
        }
        guard mode == .drive && driving else { return Unmanaged.passUnretained(event) }

        switch type {
        case .mouseMoved, .leftMouseDragged, .rightMouseDragged:
            let isDrag = (type == .leftMouseDragged || type == .rightMouseDragged)
            if type == .mouseMoved {
                let ioHIDType = DynamicSPI.shared.ioHIDEventType(for: event)
                let distFromSynth: CGFloat? = lock.withLock {
                    guard let last = lastSyntheticCursor else { return nil }
                    return hypot(event.location.x - last.x, event.location.y - last.y)
                }
                if Self.shouldIgnoreNonHIDMouseJitter(
                    type: type,
                    ioHIDType: ioHIDType,
                    distanceFromLastSyntheticPx: distFromSynth,
                    thresholdPx: pointerMoveImmediatePx
                ) {
                    return Unmanaged.passUnretained(event)
                }
            }
            if evaluatePointerMove(at: event.location, isDrag: isDrag) {
                onScopedUserTakeover?(.pointer, monoMs, ntpMs)
                onUserTakeover?()
            }
        case .scrollWheel:
            onScopedUserTakeover?(.pointer, monoMs, ntpMs)
            onUserTakeover?()
        case .leftMouseDown, .rightMouseDown, .otherMouseDown:
            onScopedUserTakeover?(.click, monoMs, ntpMs)
            onUserTakeover?()
        case .keyDown:
            onScopedUserTakeover?(.keyboard, monoMs, ntpMs)
            onUserTakeover?()
        default:
            break
        }

        return Unmanaged.passUnretained(event)
    }
}

public protocol OverlayCommandVisuals: AnyObject {
    /// Return false when the user's overlay interaction takes priority over foreground input.
    func prepareForPointerInput(at point: CGPoint) -> Bool
    func animateCursorMove(to point: CGPoint, duration: TimeInterval)
    func animateCursorClick(at point: CGPoint)
    func drawInk(payload: InkDrawPayload)
    func clearInk()
    func speakText(_ text: String)
    func applyStreamingDelta(commandId: String, commandType: String, append: String?, points: [[Double]]?)
    func cancelStreamingAnnotation(commandId: String)
    func finalizeStreamingAnnotation(commandId: String)
}

public extension OverlayCommandVisuals {
    func prepareForPointerInput(at point: CGPoint) -> Bool { true }
    func applyStreamingDelta(commandId: String, commandType: String, append: String?, points: [[Double]]?) {}
    func cancelStreamingAnnotation(commandId: String) {}
    func finalizeStreamingAnnotation(commandId: String) {}
}

public struct CommandExecutionOutcome: Sendable {
    public let ok: Bool
    public let error: String?
    public let nackReason: String?
    public let observed: [String: String]
    public let cropJpegBase64: String?
    public let status: CommandResultStatus
    public let code: CommandResultCode
    public let heldModifiers: [String]
    public let completedMonotonicMs: Double
    public let abortedAt: Int?
    public let postState: CommandPostState?
    public let lastPointerPoint: CGPoint?

    public init(
        ok: Bool,
        error: String? = nil,
        nackReason: String? = nil,
        observed: [String: String] = [:],
        cropJpegBase64: String? = nil,
        status: CommandResultStatus? = nil,
        code: CommandResultCode? = nil,
        heldModifiers: [String] = [],
        completedMonotonicMs: Double = SkydiveProtocolConstants.monotonicNowMs(),
        abortedAt: Int? = nil,
        postState: CommandPostState? = nil,
        lastPointerPoint: CGPoint? = nil
    ) {
        self.ok = ok
        self.error = error
        self.nackReason = nackReason
        self.observed = observed
        self.cropJpegBase64 = cropJpegBase64
        self.status = status ?? (ok ? .succeeded : .error)
        self.code = code ?? Self.inferCode(ok: ok, error: error, nackReason: nackReason)
        self.heldModifiers = heldModifiers
        self.completedMonotonicMs = completedMonotonicMs
        self.abortedAt = abortedAt
        self.postState = postState
        self.lastPointerPoint = lastPointerPoint
    }

    private static func inferCode(ok: Bool, error: String?, nackReason: String?) -> CommandResultCode {
        if ok { return .ok }
        let key = error ?? nackReason ?? ""
        switch key {
        case "stale_context": return .staleContext
        case "stale_display_frame": return .staleDisplayFrame
        case "overlapping_live_typing": return .overlappingLiveTyping
        case "review_cancelled": return .reviewCancelled
        case "cancelled": return .cancelled
        case "tcc_denied": return .tccDenied
        case "protected_app": return .protectedApp
        case "secure_input": return .secureInput
        default: return .executionFailed
        }
    }
}

public enum WebURLValidationError: String, Error, Equatable, Sendable {
    case unsupportedScheme = "unsupported_url_scheme"
    case invalidURL = "invalid_url"
}

public enum OpenTargetKind: Equatable, Sendable {
    case app(URL)
    case folder(URL)
    case webURL(URL)
}

public final class CommandExecutor: @unchecked Sendable {
    private static let windowUnderPointerField = CGEventField(rawValue: 91)!
    private static let windowThatCanHandleField = CGEventField(rawValue: 92)!

    private let privacyPolicy: PrivacyPolicy
    private let frameFence: DisplayFrameFence
    private let axBuilder: AXSnapshotBuilder
    private let modifierTracker: ModifierTracker
    private let inputTap: UserInputTap
    private let frontmostBundleIDProvider: @Sendable () -> String?
    private let frontmostPIDProvider: @Sendable () -> pid_t?
    private let secureInputChecker: @Sendable () -> Bool
    private let ownPID: pid_t = ProcessInfo.processInfo.processIdentifier
    private weak var visuals: OverlayCommandVisuals?
    private let clickMatches: @Sendable (CGPoint, UInt64) -> Bool
    private let checkBeforeDown: @Sendable (CGPoint, UInt64) -> Bool
    private var cropProvider: (@Sendable (CGRect) -> Data?)?

    private var currentCursor: CGPoint = CGPoint(x: 400, y: 400)
    private let stateLock = NSLock()
    private var cancelGeneration: UInt64 = 0
    private var interruptionRev: UInt64 = 0
    private var holdEpoch: UInt64 = 0
    private var isHeldBySpeech: Bool = false
    private var lastInterruptMonotonicMs: Double = 0
    private var lastInterruptNtpMs: Double = 0
    private var activeTypingID: String?
    private var activeTypingRev: UInt64 = 0
    private var pointerSpeedMode: PointerSpeedMode = .balanced
    private var lastTargetPID: pid_t?
    private var lastTargetBundleID: String?
    private var lastActingCaptureMonotonicMs: Double?
    private var lastActingFrameSeq: UInt64?
    private var liveTypingSink: (@Sendable (_ chunk: String, _ targetPID: pid_t?) -> Void)?
    private let backgroundSecureFieldChecker: @Sendable (pid_t) -> Bool

    public init(
        privacyPolicy: PrivacyPolicy,
        frameFence: DisplayFrameFence,
        axBuilder: AXSnapshotBuilder,
        modifierTracker: ModifierTracker,
        inputTap: UserInputTap,
        visuals: OverlayCommandVisuals? = nil,
        frontmostBundleIDProvider: (@Sendable () -> String?)? = nil,
        frontmostPIDProvider: (@Sendable () -> pid_t?)? = nil,
        secureInputChecker: @escaping @Sendable () -> Bool = { IsSecureEventInputEnabled() },
        clickMatches: @escaping @Sendable (CGPoint, UInt64) -> Bool = { _, _ in true },
        checkBeforeDown: (@Sendable (CGPoint, UInt64) -> Bool)? = nil,
        cropProvider: (@Sendable (CGRect) -> Data?)? = nil,
        liveTypingSink: (@Sendable (_ chunk: String, _ targetPID: pid_t?) -> Void)? = nil,
        backgroundSecureFieldChecker: (@Sendable (pid_t) -> Bool)? = nil
    ) {
        self.privacyPolicy = privacyPolicy
        self.frameFence = frameFence
        self.axBuilder = axBuilder
        self.modifierTracker = modifierTracker
        self.inputTap = inputTap
        self.visuals = visuals
        self.frontmostBundleIDProvider = frontmostBundleIDProvider ?? { Self.frontApplication()?.bundleIdentifier }
        self.frontmostPIDProvider = frontmostPIDProvider ?? { Self.frontApplication()?.processIdentifier }
        self.secureInputChecker = secureInputChecker
        self.clickMatches = clickMatches
        self.checkBeforeDown = checkBeforeDown ?? clickMatches
        self.cropProvider = cropProvider
        self.liveTypingSink = liveTypingSink
        self.backgroundSecureFieldChecker = backgroundSecureFieldChecker ?? { [axBuilder] pid in
            axBuilder.isFocusedElementSecure(pid: pid)
        }
    }

    public func setVisuals(_ visuals: OverlayCommandVisuals?) {
        self.visuals = visuals
    }

    public func setCropProvider(_ provider: (@Sendable (CGRect) -> Data?)?) {
        stateLock.withLock { cropProvider = provider }
    }

    public func setPointerSpeedMode(_ mode: PointerSpeedMode) {
        stateLock.withLock { pointerSpeedMode = mode }
    }

    public func currentPointerSpeedMode() -> PointerSpeedMode {
        stateLock.withLock { pointerSpeedMode }
    }

    public func setBoundTarget(bundleID: String?, pid: pid_t? = nil) {
        stateLock.withLock {
            if let bundleID, !bundleID.isEmpty {
                if bundleID != lastTargetBundleID { lastTargetPID = nil }
                lastTargetBundleID = bundleID
            }
            if let pid, pid > 0 {
                lastTargetPID = pid
            }
        }
    }

    public func currentBackgroundTarget() -> (pid: pid_t?, bundleID: String?) {
        stateLock.withLock { (lastTargetPID, lastTargetBundleID) }
    }

    public func currentCancellationGeneration() -> UInt64 {
        stateLock.withLock { cancelGeneration }
    }

    public func currentInterruptionRevision() -> UInt64 {
        stateLock.withLock { interruptionRev }
    }

    public func currentHoldEpoch() -> UInt64 {
        stateLock.withLock { holdEpoch }
    }

    /// Updates `holdEpoch` from host `computer.hold` messages (P1.1).
    /// When `held == true`, increments `holdEpoch` (if higher) and cancels in-flight batches.
    @discardableResult
    public func setHoldEpoch(_ epoch: UInt64, held: Bool) -> UInt64 {
        stateLock.withLock {
            if epoch > holdEpoch {
                holdEpoch = epoch
            } else if held {
                holdEpoch &+= 1
            }
            isHeldBySpeech = held
            if held {
                activeTypingID = nil
                cancelGeneration &+= 1
            }
            return holdEpoch
        }
    }

    /// Local speech-onset hold bump so mid-batch items abort immediately at item `k`
    /// without waiting for a host round-trip (P1.1).
    @discardableResult
    public func bumpHoldEpochForSpeechOnset() -> UInt64 {
        stateLock.withLock {
            holdEpoch &+= 1
            isHeldBySpeech = true
            activeTypingID = nil
            cancelGeneration &+= 1
            return holdEpoch
        }
    }

    public func isHeldForVoice() -> Bool {
        stateLock.withLock { isHeldBySpeech }
    }

    public func currentActiveTypingID() -> String? {
        stateLock.withLock { activeTypingID }
    }

    /// Records a physical user interruption or display fence boundary so any
    /// in-flight commands captured before this timestamp are rejected as `stale_context`.
    @discardableResult
    public func recordInterruption(
        monotonicMs: Double = SkydiveProtocolConstants.monotonicNowMs(),
        ntpMs: Double = SkydiveProtocolConstants.ntpNowMs()
    ) -> UInt64 {
        stateLock.withLock {
            interruptionRev &+= 1
            if monotonicMs > lastInterruptMonotonicMs {
                lastInterruptMonotonicMs = monotonicMs
            }
            if ntpMs > lastInterruptNtpMs {
                lastInterruptNtpMs = ntpMs
            }
            activeTypingID = nil
            cancelGeneration &+= 1
            return interruptionRev
        }
    }

    public func isStaleContext(
        captureMonotonicMs: Double?,
        captureNtpMs: Double?
    ) -> Bool {
        let (lastMono, lastNtp) = stateLock.withLock {
            (lastInterruptMonotonicMs, lastInterruptNtpMs)
        }
        if let mono = captureMonotonicMs, lastMono > 0 {
            return mono < lastMono
        }
        if let ntp = captureNtpMs, lastNtp > 0 {
            return ntp < lastNtp
        }
        return false
    }

    @discardableResult
    public func cancelCurrentExecution() -> UInt64 {
        stateLock.withLock {
            activeTypingID = nil
            cancelGeneration &+= 1
            return cancelGeneration
        }
    }

    private func isCancelled(_ expectedGeneration: UInt64) -> Bool {
        stateLock.withLock { cancelGeneration != expectedGeneration }
    }

    public struct DragTrajectoryStep: Equatable, Sendable {
        public let point: CGPoint
        public let deltaX: Int64
        public let deltaY: Int64

        public init(point: CGPoint, deltaX: Int64, deltaY: Int64) {
            self.point = point
            self.deltaX = deltaX
            self.deltaY = deltaY
        }
    }

    /// Generates an ease-in-out drag trajectory with exact per-step pixel deltas
    /// so AppKit/OpenGL/SceneKit/WebGL drag recognizers receive authentic motion deltas.
    public static func buildDragTrajectory(
        from start: CGPoint,
        to end: CGPoint,
        steps: Int
    ) -> [DragTrajectoryStep] {
        let clampedSteps = max(1, steps)
        var result: [DragTrajectoryStep] = []
        result.reserveCapacity(clampedSteps)
        var prevX = start.x.rounded()
        var prevY = start.y.rounded()
        for i in 1...clampedSteps {
            let rawT = Double(i) / Double(clampedSteps)
            let eased: Double
            if i == clampedSteps {
                eased = 1.0
            } else if rawT < 0.5 {
                eased = 2.0 * rawT * rawT
            } else {
                let u = -2.0 * rawT + 2.0
                eased = 1.0 - (u * u) / 2.0
            }
            let px = start.x + (end.x - start.x) * CGFloat(eased)
            let py = start.y + (end.y - start.y) * CGFloat(eased)
            let curX = (i == clampedSteps) ? end.x.rounded() : px.rounded()
            let curY = (i == clampedSteps) ? end.y.rounded() : py.rounded()
            let dx = Int64(curX - prevX)
            let dy = Int64(curY - prevY)
            prevX = curX
            prevY = curY
            result.append(DragTrajectoryStep(
                point: (i == clampedSteps) ? end : CGPoint(x: px, y: py),
                deltaX: dx,
                deltaY: dy
            ))
        }
        return result
    }

    public static func computeRemainingSleepMs(
        requestedMs: Int,
        sleepMode: String?,
        captureMonotonicMs: Double?,
        nowMonotonicMs: Double = SkydiveProtocolConstants.monotonicNowMs(),
        captureNtpMs: Double? = nil,
        nowNtpMs: Double = SkydiveProtocolConstants.ntpNowMs(),
        relativeOnly: Bool = false
    ) -> Double {
        let clampedRequested = Double(max(0, min(10_000, requestedMs)))
        if relativeOnly {
            return clampedRequested
        }
        guard sleepMode?.lowercased() == "elapsed_credit" else {
            return clampedRequested
        }
        if let captureMono = captureMonotonicMs {
            let elapsed = max(0.0, nowMonotonicMs - captureMono)
            return max(0.0, clampedRequested - elapsed)
        }
        if let captureNtp = captureNtpMs {
            let elapsed = max(0.0, nowNtpMs - captureNtp)
            return max(0.0, clampedRequested - elapsed)
        }
        return clampedRequested
    }

    private func waitForChannelQuiet(_ channel: InputChannel, generation: UInt64) -> Bool {
        while true {
            if isCancelled(generation) {
                return false
            }
            let remainingMs = inputTap.quietTracker.remainingQuietMs(for: channel)
            if remainingMs <= 0.5 {
                return true
            }
            let sliceSec = min(remainingMs / 1000.0, 0.025)
            Thread.sleep(forTimeInterval: sliceSec)
        }
    }

    public func execute(
        payload: ComputerCommandsPayload,
        turnGeneration: UInt64? = nil
    ) -> CommandExecutionOutcome {
        let activeGen = turnGeneration ?? currentCancellationGeneration()
        let startHoldEpoch = currentHoldEpoch()
        let startInterruptRev = currentInterruptionRevision()
        if isCancelled(activeGen) {
            return CommandExecutionOutcome(
                ok: false,
                error: "cancelled",
                status: .skipped,
                code: .cancelled,
                heldModifiers: modifierTracker.snapshotAIHeldModifiers(),
                abortedAt: 0
            )
        }
        if !frameFence.validate(commandFrameGen: payload.frameGen) {
            return CommandExecutionOutcome(
                ok: false,
                error: "stale_display_frame",
                nackReason: "stale_display_frame",
                status: .skipped,
                code: .staleDisplayFrame,
                heldModifiers: modifierTracker.snapshotAIHeldModifiers()
            )
        }

        // A second process can own the same bundle. Check at dispatch, even when
        // no new screen pixels arrived during planning or user confirmation.
        let typingUpdate = payload.streamUpdates?.contains {
            $0.op != .cancelled && ($0.commandType == "type" || $0.commandId == currentActiveTypingID())
        } == true
        if let pid = payload.inputCapturePID, payload.needsPostActionFrame || typingUpdate {
            let valid: Bool
            if payload.mode == .background {
                if let app = NSRunningApplication(processIdentifier: pid), !app.isTerminated,
                   let bundle = app.bundleIdentifier, pid != ownPID,
                   payload.targetBundleId == nil || bundle == payload.targetBundleId {
                    valid = stateLock.withLock {
                        guard lastTargetPID == nil || lastTargetPID == pid,
                              lastTargetBundleID == nil || lastTargetBundleID == bundle else { return false }
                        lastTargetPID = pid
                        lastTargetBundleID = bundle
                        return true
                    }
                } else {
                    valid = false
                }
            } else {
                valid = frontmostPIDProvider() == pid
            }
            if !valid {
                return CommandExecutionOutcome(
                    ok: false, error: "stale_context", status: .skipped, code: .staleContext,
                    heldModifiers: modifierTracker.snapshotAIHeldModifiers()
                )
            }
        }

        if payload.mode == .background, !payload.isCleanupOnly,
           payload.inputCapturePID == nil, let tb = payload.targetBundleId, !tb.isEmpty {
            setBoundTarget(bundleID: tb)
        }

        let frontBundle = frontmostBundleIDProvider()
        let fenceSnapshot = frameFence.currentSnapshot()
        var lastOutcome = CommandExecutionOutcome(
            ok: true,
            heldModifiers: modifierTracker.snapshotAIHeldModifiers()
        )

        // Process streaming command updates (`begin / delta / ready / cancelled`) first.
        if let updates = payload.streamUpdates, !updates.isEmpty {
            for update in updates {
                let effMono = update.inputCaptureMonotonicMs ?? payload.inputCaptureMonotonicMs
                let effNtp = update.inputCaptureNtpMs ?? payload.inputCaptureNtpMs
                if update.op != .cancelled && isStaleContext(captureMonotonicMs: effMono, captureNtpMs: effNtp) {
                    stateLock.withLock {
                        if activeTypingID == update.commandId {
                            activeTypingID = nil
                        }
                    }
                    visuals?.cancelStreamingAnnotation(commandId: update.commandId)
                    return CommandExecutionOutcome(
                        ok: false,
                        error: "stale_context",
                        observed: ["via": "stale_context"],
                        status: .skipped,
                        code: .staleContext,
                        heldModifiers: modifierTracker.snapshotAIHeldModifiers()
                    )
                }
                let streamOutcome = executeStreamUpdate(
                    update,
                    payload: payload,
                    frontBundle: frontBundle,
                    snapshot: fenceSnapshot,
                    generation: activeGen
                )
                if !streamOutcome.ok {
                    return streamOutcome
                }
                lastOutcome = streamOutcome
            }
        }

        var didExecutePriorActingInBatch = false
        var accumulatedPostState = CommandPostState()
        var previousChangedSurface = false
        var batchLastPointerPoint: CGPoint?
        for (itemIndex, cmd) in payload.cmds.enumerated() {
            if isCancelled(activeGen) ||
                currentHoldEpoch() != startHoldEpoch ||
                currentInterruptionRevision() != startInterruptRev {
                let abortedReason = currentHoldEpoch() != startHoldEpoch ? "hold_epoch_changed" : "cancelled"
                return CommandExecutionOutcome(
                    ok: false,
                    error: abortedReason,
                    status: .skipped,
                    code: .cancelled,
                    heldModifiers: modifierTracker.snapshotAIHeldModifiers(),
                    abortedAt: itemIndex,
                    postState: accumulatedPostState.isEmpty ? nil : accumulatedPostState
                )
            }
            if let policyError = ModePolicy.validate(mode: payload.mode, command: cmd) {
                return CommandExecutionOutcome(
                    ok: false,
                    error: policyError,
                    status: .error,
                    code: .executionFailed,
                    heldModifiers: modifierTracker.snapshotAIHeldModifiers(),
                    abortedAt: itemIndex,
                    postState: accumulatedPostState.isEmpty ? nil : accumulatedPostState
                )
            }

            let verb = cmd.verb.lowercased()
            // P1.9 micro-batch guard: abort remaining items when a prior action opened a
            // new window/menu or switched apps, or when a subsequent element target is occluded.
            if itemIndex > 0 && ModePolicy.actingVerbs.contains(verb) &&
                verb != "wait" && verb != "sleep" && verb != "release" {
                if previousChangedSurface {
                    return CommandExecutionOutcome(
                        ok: false,
                        error: "surface_changed",
                        observed: ["via": "micro_batch_guard", "aborted_at": String(itemIndex)],
                        status: .skipped,
                        code: .staleContext,
                        heldModifiers: modifierTracker.snapshotAIHeldModifiers(),
                        abortedAt: itemIndex,
                        postState: accumulatedPostState.isEmpty ? nil : accumulatedPostState
                    )
                }
                if payload.mode == .drive,
                   (verb == "click" || verb == "double" || verb == "select"),
                   let elRef = cmd.element,
                   AXIsProcessTrusted(),
                   let info = axBuilder.elementTargetInfo(tableId: elRef.tableId, index: elRef.index),
                   !axBuilder.hitTestsToElement(tableId: elRef.tableId, index: elRef.index, at: info.center) {
                    return CommandExecutionOutcome(
                        ok: false,
                        error: "target_occluded",
                        observed: ["via": "micro_batch_occlusion", "aborted_at": String(itemIndex)],
                        status: .skipped,
                        code: .staleContext,
                        heldModifiers: modifierTracker.snapshotAIHeldModifiers(),
                        abortedAt: itemIndex,
                        postState: accumulatedPostState.isEmpty ? nil : accumulatedPostState
                    )
                }
            }

            if ModePolicy.actingVerbs.contains(verb) {
                if isStaleContext(
                    captureMonotonicMs: payload.inputCaptureMonotonicMs,
                    captureNtpMs: payload.inputCaptureNtpMs
                ) {
                    return CommandExecutionOutcome(
                        ok: false,
                        error: "stale_context",
                        observed: ["via": "stale_context"],
                        status: .skipped,
                        code: .staleContext,
                        heldModifiers: modifierTracker.snapshotAIHeldModifiers(),
                        abortedAt: itemIndex,
                        postState: accumulatedPostState.isEmpty ? nil : accumulatedPostState
                    )
                }
                let effectiveBundle = payload.mode == .background
                    ? (payload.targetBundleId ?? frontBundle)
                    : frontBundle
                if case .suppressed(let reason) = privacyPolicy.evaluate(
                    frontmostBundleID: effectiveBundle,
                    secureInputChecker: secureInputChecker
                ) {
                    return CommandExecutionOutcome(
                        ok: false,
                        error: reason.rawValue,
                        nackReason: reason.rawValue,
                        status: .error,
                        code: reason == .protectedApp ? .protectedApp : .secureInput,
                        heldModifiers: modifierTracker.snapshotAIHeldModifiers(),
                        abortedAt: itemIndex,
                        postState: accumulatedPostState.isEmpty ? nil : accumulatedPostState
                    )
                }
            }

            let forceRelativeWait = shouldForceRelativeWait(
                captureMonotonicMs: payload.inputCaptureMonotonicMs,
                frameSeq: payload.frameSeq,
                priorActingInBatch: didExecutePriorActingInBatch
            )

            let stepResult = executeSingle(
                cmd,
                mode: payload.mode,
                targetBundleId: payload.targetBundleId,
                inputPID: payload.inputCapturePID,
                frameSeq: payload.frameSeq,
                snapshot: fenceSnapshot,
                generation: activeGen,
                sleepMode: forceRelativeWait ? "fixed" : payload.sleepMode,
                captureMonotonicMs: payload.inputCaptureMonotonicMs,
                captureNtpMs: payload.inputCaptureNtpMs
            )
            if let ps = stepResult.postState {
                if let app = ps.appActivated { accumulatedPostState.appActivated = app }
                if let fc = ps.focusChanged { accumulatedPostState.focusChanged = fc }
                if let vc = ps.valueChanged { accumulatedPostState.valueChanged = vc }
                if let vr = ps.valueReadback { accumulatedPostState.valueReadback = vr }
                if let wo = ps.windowOpened { accumulatedPostState.windowOpened = wo }
                if let mi = ps.menuInvoked { accumulatedPostState.menuInvoked = mi }
                if let sf = ps.settledFrameSeq { accumulatedPostState.settledFrameSeq = sf }
                if let sm = ps.settleMs { accumulatedPostState.settleMs = sm }
                if let sr = ps.settleReason { accumulatedPostState.settleReason = sr }
                if ps.windowOpened == true || ps.menuInvoked == true || ps.appActivated != nil {
                    previousChangedSurface = true
                }
            }
            if let markerPt = stepResult.lastPointerPoint {
                batchLastPointerPoint = markerPt
            }
            if !stepResult.ok {
                return CommandExecutionOutcome(
                    ok: false,
                    error: stepResult.error,
                    nackReason: stepResult.nackReason,
                    observed: stepResult.observed,
                    cropJpegBase64: stepResult.cropJpegBase64,
                    status: stepResult.status,
                    code: stepResult.code,
                    heldModifiers: modifierTracker.snapshotAIHeldModifiers(),
                    completedMonotonicMs: stepResult.completedMonotonicMs,
                    abortedAt: stepResult.abortedAt ?? itemIndex,
                    postState: accumulatedPostState.isEmpty ? stepResult.postState : accumulatedPostState,
                    lastPointerPoint: batchLastPointerPoint
                )
            }
            if recordActingCommand(
                verb: verb,
                captureMonotonicMs: payload.inputCaptureMonotonicMs,
                frameSeq: payload.frameSeq
            ) {
                didExecutePriorActingInBatch = true
            }
            lastOutcome = stepResult
        }

        return CommandExecutionOutcome(
            ok: lastOutcome.ok,
            error: lastOutcome.error,
            nackReason: lastOutcome.nackReason,
            observed: lastOutcome.observed,
            cropJpegBase64: lastOutcome.cropJpegBase64,
            status: lastOutcome.status,
            code: lastOutcome.code,
            heldModifiers: modifierTracker.snapshotAIHeldModifiers(),
            completedMonotonicMs: SkydiveProtocolConstants.monotonicNowMs(),
            postState: accumulatedPostState.isEmpty ? lastOutcome.postState : accumulatedPostState,
            lastPointerPoint: batchLastPointerPoint ?? lastOutcome.lastPointerPoint
        )
    }

    private func executeStreamUpdate(
        _ update: StreamingCommandUpdate,
        payload: ComputerCommandsPayload,
        frontBundle: String?,
        snapshot: DisplayFrameSnapshot,
        generation: UInt64
    ) -> CommandExecutionOutcome {
        let cmdType = (update.commandType ?? "command").lowercased()
        let effectiveBundle = payload.mode == .background
            ? (payload.targetBundleId ?? frontBundle)
            : frontBundle

        switch update.op {
        case .begin:
            if cmdType == "type" {
                if payload.mode == .guide {
                    return CommandExecutionOutcome(
                        ok: false,
                        error: "guide_mode_acting_denied",
                        status: .error,
                        code: .executionFailed,
                        heldModifiers: modifierTracker.snapshotAIHeldModifiers()
                    )
                }
                if case .suppressed(let reason) = privacyPolicy.evaluate(
                    frontmostBundleID: effectiveBundle,
                    secureInputChecker: secureInputChecker
                ) {
                    return CommandExecutionOutcome(
                        ok: false,
                        error: reason.rawValue,
                        nackReason: reason.rawValue,
                        status: .error,
                        code: reason == .protectedApp ? .protectedApp : .secureInput,
                        heldModifiers: modifierTracker.snapshotAIHeldModifiers()
                    )
                }
                if payload.mode == .background,
                   let pid = resolveBackgroundPID(at: nil, preferredBundleID: payload.targetBundleId, capturePID: payload.inputCapturePID) {
                    if isPIDProtected(pid) {
                        return CommandExecutionOutcome(
                            ok: false,
                            error: "protected_app",
                            nackReason: "protected_app",
                            status: .error,
                            code: .protectedApp,
                            heldModifiers: modifierTracker.snapshotAIHeldModifiers()
                        )
                    }
                    if backgroundSecureFieldChecker(pid) {
                        return CommandExecutionOutcome(
                            ok: false,
                            error: "secure_input",
                            nackReason: "secure_input",
                            status: .error,
                            code: .secureInput,
                            heldModifiers: modifierTracker.snapshotAIHeldModifiers()
                        )
                    }
                }
                let acquired: Bool = stateLock.withLock {
                    if let current = activeTypingID, current != update.commandId {
                        return false
                    }
                    activeTypingID = update.commandId
                    activeTypingRev = interruptionRev
                    return true
                }
                guard acquired else {
                    return CommandExecutionOutcome(
                        ok: false,
                        error: "overlapping_live_typing",
                        status: .error,
                        code: .overlappingLiveTyping,
                        heldModifiers: modifierTracker.snapshotAIHeldModifiers()
                    )
                }
                return CommandExecutionOutcome(
                    ok: true,
                    observed: ["via": "live_typing_begin", "command_id": update.commandId],
                    status: .succeeded,
                    code: .ok,
                    heldModifiers: modifierTracker.snapshotAIHeldModifiers()
                )
            }
            if cmdType == "ink" || cmdType == "label" {
                visuals?.applyStreamingDelta(
                    commandId: update.commandId,
                    commandType: cmdType,
                    append: update.append,
                    points: update.points
                )
            }
            return CommandExecutionOutcome(
                ok: true,
                observed: ["via": "stream_begin", "command_id": update.commandId],
                status: .succeeded,
                code: .ok,
                heldModifiers: modifierTracker.snapshotAIHeldModifiers()
            )

        case .delta:
            let (isActiveTyping, expectedRev) = stateLock.withLock {
                (activeTypingID == update.commandId, activeTypingRev)
            }
            if isActiveTyping || cmdType == "type" {
                guard isActiveTyping else {
                    return CommandExecutionOutcome(
                        ok: false,
                        error: "live_typing_not_active",
                        status: .error,
                        code: .executionFailed,
                        heldModifiers: modifierTracker.snapshotAIHeldModifiers()
                    )
                }
                if currentInterruptionRevision() != expectedRev || isCancelled(generation) {
                    stateLock.withLock {
                        if activeTypingID == update.commandId { activeTypingID = nil }
                    }
                    return CommandExecutionOutcome(
                        ok: false,
                        error: "stale_context",
                        status: .skipped,
                        code: .staleContext,
                        heldModifiers: modifierTracker.snapshotAIHeldModifiers()
                    )
                }
                if case .suppressed(let reason) = privacyPolicy.evaluate(
                    frontmostBundleID: effectiveBundle,
                    secureInputChecker: secureInputChecker
                ) {
                    stateLock.withLock {
                        if activeTypingID == update.commandId { activeTypingID = nil }
                    }
                    return CommandExecutionOutcome(
                        ok: false,
                        error: reason.rawValue,
                        nackReason: reason.rawValue,
                        status: .error,
                        code: reason == .protectedApp ? .protectedApp : .secureInput,
                        heldModifiers: modifierTracker.snapshotAIHeldModifiers()
                    )
                }
                let chunk = update.append ?? ""
                if !chunk.isEmpty && payload.mode != .dryRun {
                    if !waitForChannelQuiet(.keyboard, generation: generation) {
                        stateLock.withLock {
                            if activeTypingID == update.commandId { activeTypingID = nil }
                        }
                        return CommandExecutionOutcome(
                            ok: false,
                            error: "cancelled",
                            status: .skipped,
                            code: .cancelled,
                            heldModifiers: modifierTracker.snapshotAIHeldModifiers()
                        )
                    }
                    let targetPID: pid_t?
                    if payload.mode == .background {
                        guard let pid = resolveBackgroundPID(at: nil, preferredBundleID: payload.targetBundleId, capturePID: payload.inputCapturePID) else {
                            stateLock.withLock {
                                if activeTypingID == update.commandId { activeTypingID = nil }
                            }
                            return CommandExecutionOutcome(ok: false, error: "no_target_app")
                        }
                        if isPIDProtected(pid) {
                            stateLock.withLock {
                                if activeTypingID == update.commandId { activeTypingID = nil }
                            }
                            return CommandExecutionOutcome(
                                ok: false,
                                error: "protected_app",
                                nackReason: "protected_app",
                                status: .error,
                                code: .protectedApp,
                                heldModifiers: modifierTracker.snapshotAIHeldModifiers()
                            )
                        }
                        if backgroundSecureFieldChecker(pid) {
                            stateLock.withLock {
                                if activeTypingID == update.commandId { activeTypingID = nil }
                            }
                            return CommandExecutionOutcome(
                                ok: false,
                                error: "secure_input",
                                nackReason: "secure_input",
                                status: .error,
                                code: .secureInput,
                                heldModifiers: modifierTracker.snapshotAIHeldModifiers()
                            )
                        }
                        targetPID = pid
                    } else {
                        targetPID = nil
                    }
                    let sink = stateLock.withLock { liveTypingSink }
                    if let sink {
                        if !canType(targetPID: targetPID, inputPID: payload.inputCapturePID, generation: generation, expectedRev: expectedRev) {
                            stateLock.withLock {
                                if activeTypingID == update.commandId { activeTypingID = nil }
                            }
                            return CommandExecutionOutcome(
                                ok: false,
                                error: "stale_context",
                                status: .skipped,
                                code: .staleContext,
                                heldModifiers: modifierTracker.snapshotAIHeldModifiers()
                            )
                        }
                        sink(chunk, targetPID)
                    } else {
                        guard AXIsProcessTrusted() else {
                            return CommandExecutionOutcome(ok: false, error: "tcc_denied", nackReason: "tcc_denied")
                        }
                        let typedOK = postUnicodeText(chunk, targetPID: targetPID, inputPID: payload.inputCapturePID, generation: generation, expectedRev: expectedRev)
                        if !typedOK {
                            stateLock.withLock {
                                if activeTypingID == update.commandId { activeTypingID = nil }
                            }
                            return CommandExecutionOutcome(
                                ok: false,
                                error: "stale_context",
                                status: .skipped,
                                code: .staleContext,
                                heldModifiers: modifierTracker.snapshotAIHeldModifiers()
                            )
                        }
                    }
                }
                return CommandExecutionOutcome(
                    ok: true,
                    observed: ["via": "live_typing_delta", "chars": String(chunk.count)],
                    status: .succeeded,
                    code: .ok,
                    heldModifiers: modifierTracker.snapshotAIHeldModifiers()
                )
            }
            if cmdType == "ink" || cmdType == "label" {
                visuals?.applyStreamingDelta(
                    commandId: update.commandId,
                    commandType: cmdType,
                    append: update.append,
                    points: update.points
                )
            }
            return CommandExecutionOutcome(
                ok: true,
                observed: ["via": "stream_delta", "command_id": update.commandId],
                status: .succeeded,
                code: .ok,
                heldModifiers: modifierTracker.snapshotAIHeldModifiers()
            )

        case .cancelled:
            stateLock.withLock {
                if activeTypingID == update.commandId {
                    activeTypingID = nil
                }
            }
            visuals?.cancelStreamingAnnotation(commandId: update.commandId)
            return CommandExecutionOutcome(
                ok: true,
                observed: ["via": "stream_cancelled", "command_id": update.commandId],
                status: .skipped,
                code: .cancelled,
                heldModifiers: modifierTracker.snapshotAIHeldModifiers()
            )

        case .ready:
            let wasTyping = stateLock.withLock { () -> Bool in
                if activeTypingID == update.commandId {
                    activeTypingID = nil
                    return true
                }
                return false
            }
            if wasTyping {
                return CommandExecutionOutcome(
                    ok: true,
                    observed: ["via": "live_typing_ready", "command_id": update.commandId],
                    status: .succeeded,
                    code: .ok,
                    heldModifiers: modifierTracker.snapshotAIHeldModifiers()
                )
            }
            if cmdType == "ink" || cmdType == "label" {
                visuals?.finalizeStreamingAnnotation(commandId: update.commandId)
            }
            if let cmd = update.command {
                if let policyError = ModePolicy.validate(mode: payload.mode, command: cmd) {
                    return CommandExecutionOutcome(ok: false, error: policyError)
                }
                let verb = cmd.verb.lowercased()
                if ModePolicy.actingVerbs.contains(verb) {
                    if case .suppressed(let reason) = privacyPolicy.evaluate(
                        frontmostBundleID: effectiveBundle,
                        secureInputChecker: secureInputChecker
                    ) {
                        return CommandExecutionOutcome(
                            ok: false,
                            error: reason.rawValue,
                            nackReason: reason.rawValue,
                            status: .error,
                            code: reason == .protectedApp ? .protectedApp : .secureInput,
                            heldModifiers: modifierTracker.snapshotAIHeldModifiers()
                        )
                    }
                }
                let captureMono = update.inputCaptureMonotonicMs ?? payload.inputCaptureMonotonicMs
                let forceRelativeWait = shouldForceRelativeWait(
                    captureMonotonicMs: captureMono,
                    frameSeq: payload.frameSeq,
                    priorActingInBatch: false
                )
                let outcome = executeSingle(
                    cmd,
                    mode: payload.mode,
                    targetBundleId: payload.targetBundleId,
                    inputPID: payload.inputCapturePID,
                    frameSeq: payload.frameSeq,
                    snapshot: snapshot,
                    generation: generation,
                    sleepMode: forceRelativeWait ? "fixed" : (update.sleepMode ?? payload.sleepMode),
                    captureMonotonicMs: captureMono,
                    captureNtpMs: update.inputCaptureNtpMs ?? payload.inputCaptureNtpMs
                )
                if outcome.ok {
                    _ = recordActingCommand(
                        verb: verb,
                        captureMonotonicMs: captureMono,
                        frameSeq: payload.frameSeq
                    )
                }
                return outcome
            }
            return CommandExecutionOutcome(
                ok: true,
                observed: ["via": "stream_ready", "command_id": update.commandId],
                status: .succeeded,
                code: .ok,
                heldModifiers: modifierTracker.snapshotAIHeldModifiers()
            )
        }
    }

    private func shouldForceRelativeWait(
        captureMonotonicMs: Double?,
        frameSeq: UInt64,
        priorActingInBatch: Bool
    ) -> Bool {
        if priorActingInBatch || !modifierTracker.snapshotHeld().isEmpty {
            return true
        }
        return stateLock.withLock {
            if let mono = captureMonotonicMs, let prevMono = lastActingCaptureMonotonicMs, mono == prevMono {
                return true
            }
            if frameSeq > 0, let prevSeq = lastActingFrameSeq, frameSeq == prevSeq {
                return true
            }
            return false
        }
    }

    @discardableResult
    private func recordActingCommand(
        verb: String,
        captureMonotonicMs: Double?,
        frameSeq: UInt64
    ) -> Bool {
        guard ModePolicy.actingVerbs.contains(verb),
              verb != "wait",
              verb != "sleep",
              verb != "inspect" else {
            return false
        }
        stateLock.withLock {
            lastActingCaptureMonotonicMs = captureMonotonicMs
            if frameSeq > 0 {
                lastActingFrameSeq = frameSeq
            }
        }
        return true
    }

    private func executeSingle(
        _ cmd: ComputerCommand,
        mode: SkydiveMode,
        targetBundleId: String?,
        inputPID: pid_t?,
        frameSeq: UInt64,
        snapshot: DisplayFrameSnapshot,
        generation: UInt64,
        sleepMode: String? = nil,
        captureMonotonicMs: Double? = nil,
        captureNtpMs: Double? = nil
    ) -> CommandExecutionOutcome {
        if isCancelled(generation) {
            return CommandExecutionOutcome(ok: false, error: "cancelled", status: .skipped, code: .cancelled)
        }
        func canAct() -> Bool { !isCancelled(generation) }
        let verb = cmd.verb.lowercased()
        if mode == .drive || mode == .background, let inputPID, let ref = cmd.element,
           !axBuilder.ownsElement(tableId: ref.tableId, index: ref.index, pid: inputPID) {
            return staleInput()
        }

        switch verb {
        case "say":
            let text = cmd.args.first?.stringValue ?? ""
            if !text.isEmpty {
                visuals?.speakText(text)
            }
            return CommandExecutionOutcome(ok: true, observed: ["via": "say"])

        case "note", "done", "answer":
            return CommandExecutionOutcome(ok: true, observed: ["via": "meta"])

        case "clear":
            visuals?.clearInk()
            return CommandExecutionOutcome(ok: true, observed: ["via": "overlay"])

        case "point", "circle", "arrow", "highlight", "box", "step", "label":
            if let draw = buildInkPayload(from: cmd, snapshot: snapshot) {
                visuals?.drawInk(payload: draw)
            }
            return CommandExecutionOutcome(ok: true, observed: ["via": "overlay"])

        case "wait", "sleep":
            let requestedMs = max(0, min(10_000, cmd.args.first?.intValue ?? 250))
            let remainingMs = Self.computeRemainingSleepMs(
                requestedMs: requestedMs,
                sleepMode: sleepMode,
                captureMonotonicMs: captureMonotonicMs,
                captureNtpMs: captureNtpMs
            )
            if mode != .dryRun {
                var remaining = remainingMs / 1000.0
                while remaining > 0 {
                    if isCancelled(generation) {
                        return CommandExecutionOutcome(ok: false, error: "cancelled", status: .skipped, code: .cancelled)
                    }
                    let slice = min(remaining, 0.025)
                    Thread.sleep(forTimeInterval: slice)
                    remaining -= slice
                }
                if isCancelled(generation) {
                    return CommandExecutionOutcome(ok: false, error: "cancelled", status: .skipped, code: .cancelled)
                }
            }
            return CommandExecutionOutcome(
                ok: true,
                observed: [
                    "via": verb,
                    "remaining_ms": String(Int(remainingMs.rounded())),
                ]
            )

        case "inspect":
            guard cmd.args.count >= 4,
                  let x = cmd.args[0].doubleValue,
                  let y = cmd.args[1].doubleValue,
                  let w = cmd.args[2].doubleValue,
                  let h = cmd.args[3].doubleValue else {
                return CommandExecutionOutcome(ok: true, observed: ["via": "inspect_noop"])
            }
            let rect = CGRect(x: x, y: y, width: max(1, w), height: max(1, h))
            let provider = stateLock.withLock { cropProvider }
            if let jpegData = provider?(rect) {
                return CommandExecutionOutcome(
                    ok: true,
                    observed: ["via": "inspect", "bytes": String(jpegData.count)],
                    cropJpegBase64: jpegData.base64EncodedString()
                )
            }
            return CommandExecutionOutcome(ok: true, observed: ["via": "inspect_unavailable"])

        case "open":
            guard let appName = cmd.args.first?.stringValue, !appName.isEmpty else {
                return CommandExecutionOutcome(ok: false, error: "missing_app_name")
            }
            if case .failure(let urlErr) = Self.parseAllowedWebURL(appName) {
                return CommandExecutionOutcome(ok: false, error: urlErr.rawValue)
            }
            let resolved = resolveOpenTarget(appName)
            if resolved.isProtected {
                return CommandExecutionOutcome(ok: false, error: "protected_app", nackReason: "protected_app")
            }
            guard mode != .dryRun else {
                return CommandExecutionOutcome(
                    ok: true,
                    observed: ["via": "dry-run"],
                    postState: CommandPostState(
                        appActivated: resolved.bundleID ?? appName,
                        focusChanged: true,
                        windowOpened: true
                    )
                )
            }
            guard let targetKind = resolved.kind else {
                return CommandExecutionOutcome(ok: false, error: "open_app_failed")
            }
            let activate = (mode == .drive)
            let openResult = openTargetSynchronously(targetKind, activate: activate)
            guard openResult.ok else {
                return CommandExecutionOutcome(ok: false, error: openResult.error ?? "open_app_failed")
            }
            if let pid = openResult.pid {
                stateLock.withLock {
                    lastTargetPID = pid
                    if let bid = openResult.bundleID ?? resolved.bundleID {
                        lastTargetBundleID = bid
                    }
                }
            }
            if activate {
                Thread.sleep(forTimeInterval: 0.25)
            }
            let activatedName = openResult.bundleID ?? resolved.bundleID ?? appName
            return CommandExecutionOutcome(
                ok: true,
                observed: ["via": "workspace", "open": activatedName],
                postState: CommandPostState(
                    appActivated: activatedName,
                    focusChanged: activate,
                    windowOpened: true
                )
            )

        case "menu":
            guard let menuPath = cmd.args.first?.stringValue, !menuPath.isEmpty else {
                return CommandExecutionOutcome(ok: false, error: "missing_menu_path")
            }
            if mode == .dryRun {
                return CommandExecutionOutcome(
                    ok: true,
                    observed: ["via": "dry-run", "menu": menuPath],
                    postState: CommandPostState(menuInvoked: true)
                )
            }
            let targetPID: pid_t?
            if mode == .background {
                targetPID = resolveBackgroundPID(at: nil, preferredBundleID: targetBundleId, capturePID: inputPID)
            } else {
                targetPID = inputPID ?? frontmostPIDProvider()
            }
            guard let pid = targetPID else {
                return missingBackgroundTarget(inputPID)
            }
            if isPIDProtected(pid) {
                return CommandExecutionOutcome(ok: false, error: "protected_app", nackReason: "protected_app")
            }
            let menuResult = axBuilder.performMenuPath(pid: pid, path: menuPath, canAct: canAct)
            guard canAct() else { return cancelledInput() }
            switch menuResult {
            case .success(let resolvedPath):
                return CommandExecutionOutcome(
                    ok: true,
                    observed: ["via": "ax-menu", "menu": resolvedPath],
                    postState: CommandPostState(menuInvoked: true)
                )
            case .failure(let err):
                return mapAXError(err)
            }

        case "set_value":
            guard let elRef = cmd.element else {
                return CommandExecutionOutcome(ok: false, error: "missing_element_ref")
            }
            let text: String
            if cmd.args.count >= 2, let second = cmd.args[1].stringValue {
                text = second
            } else {
                text = cmd.args.first?.stringValue ?? ""
            }
            if mode == .dryRun {
                return CommandExecutionOutcome(
                    ok: true,
                    observed: ["via": "dry-run"],
                    postState: CommandPostState(valueChanged: true, valueReadback: text)
                )
            }
            let elInfo = axBuilder.elementTargetInfo(tableId: elRef.tableId, index: elRef.index)
            let setResult = axBuilder.performSetValue(tableId: elRef.tableId, index: elRef.index, text: text, canAct: canAct)
            guard canAct() else { return cancelledInput() }
            switch setResult {
            case .success(let readback):
                if let elInfo {
                    setBoundTarget(bundleID: elInfo.bundleID, pid: elInfo.pid)
                }
                return CommandExecutionOutcome(
                    ok: true,
                    observed: ["via": "ax-set-value"],
                    postState: CommandPostState(valueChanged: true, valueReadback: readback)
                )
            case .failure(let err):
                return mapAXError(err)
            }

        case "select":
            guard let elRef = cmd.element else {
                return CommandExecutionOutcome(ok: false, error: "missing_element_ref")
            }
            if mode == .dryRun {
                return CommandExecutionOutcome(
                    ok: true,
                    observed: ["via": "dry-run"],
                    postState: CommandPostState(focusChanged: true, valueChanged: true)
                )
            }
            let elInfo = axBuilder.elementTargetInfo(tableId: elRef.tableId, index: elRef.index)
            let selResult = axBuilder.performSelect(tableId: elRef.tableId, index: elRef.index, canAct: canAct)
            guard canAct() else { return cancelledInput() }
            switch selResult {
            case .success:
                if let elInfo {
                    setBoundTarget(bundleID: elInfo.bundleID, pid: elInfo.pid)
                }
                return CommandExecutionOutcome(
                    ok: true,
                    observed: ["via": "ax-select"],
                    postState: CommandPostState(focusChanged: true, valueChanged: true)
                )
            case .failure(let err):
                return mapAXError(err)
            }

        case "scroll_to":
            guard let elRef = cmd.element else {
                return CommandExecutionOutcome(ok: false, error: "missing_element_ref")
            }
            if mode == .dryRun {
                return CommandExecutionOutcome(
                    ok: true,
                    observed: ["via": "dry-run"],
                    postState: CommandPostState(focusChanged: false)
                )
            }
            let elInfo = axBuilder.elementTargetInfo(tableId: elRef.tableId, index: elRef.index)
            let scrollResult = axBuilder.performScrollTo(tableId: elRef.tableId, index: elRef.index, canAct: canAct)
            guard canAct() else { return cancelledInput() }
            switch scrollResult {
            case .success:
                if let elInfo {
                    setBoundTarget(bundleID: elInfo.bundleID, pid: elInfo.pid)
                }
                return CommandExecutionOutcome(
                    ok: true,
                    observed: ["via": "ax-scroll-to"],
                    postState: CommandPostState(focusChanged: false)
                )
            case .failure(let err):
                return mapAXError(err)
            }

        case "move":
            guard let pt = resolvePoint(cmd: cmd, snapshot: snapshot) else {
                return CommandExecutionOutcome(ok: false, error: "missing_target_point")
            }
            let dist = PointerKinematics.distance(currentCursor, pt)
            let speedMode = currentPointerSpeedMode()
            let moveDur = PointerKinematics.durationSeconds(distancePt: dist, mode: speedMode)
            currentCursor = pt
            visuals?.animateCursorMove(to: pt, duration: moveDur)
            if mode == .dryRun {
                return CommandExecutionOutcome(ok: true, observed: ["via": "dry-run"])
            }
            if !waitForChannelQuiet(.pointer, generation: generation) {
                return CommandExecutionOutcome(ok: false, error: "cancelled", status: .skipped, code: .cancelled)
            }
            if mode == .background {
                guard let pid = resolveBackgroundPID(at: pt, preferredBundleID: targetBundleId, capturePID: inputPID) else {
                    return missingBackgroundTarget(inputPID)
                }
                if isPIDProtected(pid) {
                    return CommandExecutionOutcome(ok: false, error: "protected_app", nackReason: "protected_app")
                }
                postMouseMove(to: pt, targetPID: pid)
                return CommandExecutionOutcome(ok: true, observed: ["via": "pid-events", "pid": String(pid)])
            }
            guard AXIsProcessTrusted() else {
                return CommandExecutionOutcome(ok: false, error: "tcc_denied", nackReason: "tcc_denied")
            }
            if let blocked = preparePointer(at: pt, targetPID: nil, inputPID: inputPID, generation: generation) { return blocked }
            postMouseMove(to: pt, targetPID: nil)
            return CommandExecutionOutcome(ok: true, observed: ["via": "hid-events"])

        case "click", "double":
            let button = resolveClickButton(cmd)
            let clickCount = cmd.clickCount ?? (verb == "double" ? 2 : 1)

            // Element-targeted click (`click #N` / `double #N`):
            // In drive mode, prefer real HID click at validated element center so Chromium/Electron/web
            // controls receive genuine pointer coordinates; in background mode, keep AXPress first to
            // preserve zero cursor movement and zero focus steal.
            if let elRef = cmd.element {
                let elInfo = axBuilder.elementTargetInfo(tableId: elRef.tableId, index: elRef.index)
                let pt = elInfo?.center ?? resolvePoint(cmd: cmd, snapshot: snapshot)
                if let pt {
                    let moveDur = PointerKinematics.durationSeconds(
                        distancePt: PointerKinematics.distance(currentCursor, pt),
                        mode: currentPointerSpeedMode()
                    )
                    currentCursor = pt
                    visuals?.animateCursorMove(to: pt, duration: moveDur)
                    visuals?.animateCursorClick(at: pt)
                }
                if mode == .dryRun {
                    return CommandExecutionOutcome(ok: true, observed: ["via": "dry-run"])
                }
                if !waitForChannelQuiet(.click, generation: generation) {
                    return CommandExecutionOutcome(ok: false, error: "cancelled", status: .skipped, code: .cancelled)
                }
                if mode == .drive {
                    switch axBuilder.validateElementTarget(tableId: elRef.tableId, index: elRef.index) {
                    case .success(let validated):
                        if let clickPt = validated.center ?? pt {
                            return performCoordinateClick(
                                at: clickPt, button: button, clickCount: clickCount, mode: mode,
                                targetBundleId: targetBundleId, preferredPID: validated.pid, inputPID: inputPID, generation: generation
                            ) {
                                self.axBuilder.validatesChoice(elRef, at: clickPt)
                            }
                        }
                    case .failure(let err):
                        return mapAXError(err)
                    }
                }
                if clickCount == 1 && button == "left" {
                    let result = axBuilder.performPress(tableId: elRef.tableId, index: elRef.index, canAct: canAct)
                    guard canAct() else { return cancelledInput() }
                    switch result {
                    case .success:
                        if let elInfo {
                            setBoundTarget(bundleID: elInfo.bundleID, pid: elInfo.pid)
                        }
                        return CommandExecutionOutcome(ok: true, observed: ["via": "ax-press"])
                    case .failure(.actionUnsupported), .failure(.axFailure):
                        break
                    case .failure(let error):
                        return mapAXError(error)
                    }
                }
                if case .failure(let error) = axBuilder.validateElementTarget(tableId: elRef.tableId, index: elRef.index) {
                    return mapAXError(error)
                }
                guard let clickPt = pt else {
                    return CommandExecutionOutcome(ok: false, error: "unknown_element_ref")
                }
                return performCoordinateClick(at: clickPt, button: button, clickCount: clickCount, mode: mode, targetBundleId: targetBundleId, preferredPID: elInfo?.pid, inputPID: inputPID, generation: generation)
            }

            guard let pt = resolvePoint(cmd: cmd, snapshot: snapshot) else {
                return CommandExecutionOutcome(ok: false, error: "missing_target_point")
            }
            if mode != .dryRun {
                guard waitForChannelQuiet(.click, generation: generation) else { return cancelledInput() }
                guard clickMatches(pt, frameSeq) else { return supersededImage() }
            }
            let clickMoveDur = PointerKinematics.durationSeconds(
                distancePt: PointerKinematics.distance(currentCursor, pt),
                mode: currentPointerSpeedMode()
            )
            currentCursor = pt
            visuals?.animateCursorMove(to: pt, duration: clickMoveDur)
            visuals?.animateCursorClick(at: pt)
            if mode == .dryRun {
                return CommandExecutionOutcome(ok: true, observed: ["via": "dry-run"])
            }
            var superseded = false
            let outcome = performCoordinateClick(
                at: pt, button: button, clickCount: clickCount, mode: mode,
                targetBundleId: targetBundleId, preferredPID: nil, inputPID: inputPID, generation: generation
            ) {
                superseded = !self.checkBeforeDown(pt, frameSeq)
                return !superseded
            }
            return superseded && !isCancelled(generation) ? supersededImage() : outcome

        case "drag":
            guard let start = resolvePoint(cmd: cmd, snapshot: snapshot, argOffset: 0),
                  let end = resolveEndPoint(cmd: cmd, snapshot: snapshot) else {
                return CommandExecutionOutcome(ok: false, error: "missing_drag_points")
            }
            let speedMode = currentPointerSpeedMode()
            let approachDur = PointerKinematics.durationSeconds(
                distancePt: PointerKinematics.distance(currentCursor, start),
                mode: speedMode
            )
            let dragDur = PointerKinematics.durationSeconds(
                distancePt: PointerKinematics.distance(start, end),
                mode: speedMode
            )
            currentCursor = end
            visuals?.animateCursorMove(to: start, duration: approachDur)
            visuals?.animateCursorMove(to: end, duration: max(0.08, dragDur))
            if mode == .dryRun {
                return CommandExecutionOutcome(ok: true, observed: ["via": "dry-run"])
            }
            if !waitForChannelQuiet(.pointer, generation: generation) || !waitForChannelQuiet(.click, generation: generation) {
                return CommandExecutionOutcome(ok: false, error: "cancelled", status: .skipped, code: .cancelled)
            }
            guard AXIsProcessTrusted() else {
                return CommandExecutionOutcome(ok: false, error: "tcc_denied", nackReason: "tcc_denied")
            }
            let targetPID: pid_t?
            if mode == .background {
                guard let pid = resolveBackgroundPID(at: start, preferredBundleID: targetBundleId, capturePID: inputPID) else {
                    return missingBackgroundTarget(inputPID)
                }
                if isPIDProtected(pid) {
                    return CommandExecutionOutcome(ok: false, error: "protected_app", nackReason: "protected_app")
                }
                targetPID = pid
            } else {
                targetPID = nil
            }
            if let blocked = preparePointer(at: start, targetPID: targetPID, inputPID: inputPID, generation: generation) { return blocked }
            let dragCompleted = postMouseDrag(from: start, to: end, duration: dragDur, generation: generation, targetPID: targetPID)
            return dragCompleted
                ? CommandExecutionOutcome(
                    ok: true,
                    observed: ["via": targetPID == nil ? "hid-events" : "pid-events"],
                    lastPointerPoint: targetPID == nil ? end : nil
                )
                : CommandExecutionOutcome(ok: false, error: "cancelled", status: .skipped, code: .cancelled)

        case "scroll":
            guard let pt = resolvePoint(cmd: cmd, snapshot: snapshot) else {
                return CommandExecutionOutcome(ok: false, error: "missing_scroll_point")
            }
            let dx = Int32(cmd.args.count >= 3 ? (cmd.args[2].intValue ?? 0) : 0)
            let dy = Int32(cmd.args.count >= 4 ? (cmd.args[3].intValue ?? 0) : 0)
            let scrollMoveDur = PointerKinematics.durationSeconds(
                distancePt: PointerKinematics.distance(currentCursor, pt),
                mode: currentPointerSpeedMode()
            )
            currentCursor = pt
            visuals?.animateCursorMove(to: pt, duration: scrollMoveDur)
            if mode == .dryRun {
                return CommandExecutionOutcome(ok: true, observed: ["via": "dry-run"])
            }
            if !waitForChannelQuiet(.pointer, generation: generation) {
                return CommandExecutionOutcome(ok: false, error: "cancelled", status: .skipped, code: .cancelled)
            }
            guard AXIsProcessTrusted() else {
                return CommandExecutionOutcome(ok: false, error: "tcc_denied", nackReason: "tcc_denied")
            }
            let targetPID: pid_t?
            if mode == .background {
                guard let pid = resolveBackgroundPID(at: pt, preferredBundleID: targetBundleId, capturePID: inputPID) else {
                    return missingBackgroundTarget(inputPID)
                }
                if isPIDProtected(pid) {
                    return CommandExecutionOutcome(ok: false, error: "protected_app", nackReason: "protected_app")
                }
                targetPID = pid
            } else {
                targetPID = nil
            }
            if let blocked = preparePointer(at: pt, targetPID: targetPID, inputPID: inputPID, generation: generation) { return blocked }
            guard postScroll(at: pt, dx: dx, dy: dy, targetPID: targetPID, generation: generation) else {
                return CommandExecutionOutcome(ok: false, error: "cancelled", status: .skipped, code: .cancelled)
            }
            var observed = ["via": targetPID == nil ? "hid-events" : "pid-events"]
            if let targetPID { observed["pid"] = String(targetPID) }
            return CommandExecutionOutcome(ok: true, observed: observed)

        case "press":
            if let elRef = cmd.element {
                let elInfo = axBuilder.elementTargetInfo(tableId: elRef.tableId, index: elRef.index)
                if let pt = elInfo?.center {
                    currentCursor = pt
                    visuals?.animateCursorMove(to: pt, duration: 0.14)
                    visuals?.animateCursorClick(at: pt)
                }
                if mode == .dryRun {
                    return CommandExecutionOutcome(ok: true, observed: ["via": "dry-run"])
                }
                if !waitForChannelQuiet(.click, generation: generation) {
                    return CommandExecutionOutcome(ok: false, error: "cancelled", status: .skipped, code: .cancelled)
                }
                if mode == .drive {
                    switch axBuilder.validateElementTarget(tableId: elRef.tableId, index: elRef.index) {
                    case .success(let validated):
                        if let clickPt = validated.center {
                            return performCoordinateClick(at: clickPt, button: "left", clickCount: 1, mode: mode, targetBundleId: targetBundleId, preferredPID: validated.pid, inputPID: inputPID, generation: generation)
                        }
                    case .failure(let err):
                        return mapAXError(err)
                    }
                }
                let result = axBuilder.performPress(tableId: elRef.tableId, index: elRef.index, canAct: canAct)
                guard canAct() else { return cancelledInput() }
                switch result {
                case .success:
                    if let elInfo {
                        setBoundTarget(bundleID: elInfo.bundleID, pid: elInfo.pid)
                    }
                    return CommandExecutionOutcome(ok: true, observed: ["via": "ax-press"])
                case .failure(.actionUnsupported), .failure(.axFailure):
                    // Fallback to center click on non-AXPress controls (preserves background isolation via postToPid).
                    if let pt = elInfo?.center {
                        return performCoordinateClick(at: pt, button: "left", clickCount: 1, mode: mode, targetBundleId: targetBundleId, preferredPID: elInfo?.pid, inputPID: inputPID, generation: generation)
                    }
                    return CommandExecutionOutcome(ok: false, error: "ax_action_unsupported_AXPress")
                case .failure(let err):
                    return mapAXError(err)
                }
            }
            if mode == .dryRun {
                return CommandExecutionOutcome(ok: true, observed: ["via": "dry-run"])
            }
            if !waitForChannelQuiet(.keyboard, generation: generation) {
                return CommandExecutionOutcome(ok: false, error: "cancelled", status: .skipped, code: .cancelled)
            }
            guard AXIsProcessTrusted() else {
                return CommandExecutionOutcome(ok: false, error: "tcc_denied", nackReason: "tcc_denied")
            }
            guard let combo = cmd.args.first?.stringValue, !combo.isEmpty else {
                return CommandExecutionOutcome(ok: false, error: "missing_key_combo")
            }
            let targetPID: pid_t?
            if mode == .background {
                guard let pid = resolveBackgroundPID(at: nil, preferredBundleID: targetBundleId, capturePID: inputPID) else {
                    return missingBackgroundTarget(inputPID)
                }
                if isPIDProtected(pid) {
                    return CommandExecutionOutcome(ok: false, error: "protected_app", nackReason: "protected_app")
                }
                let effective = (modifierTracker.activeModifiers(targetPID: pid) + [combo]).joined(separator: "+")
                if let error = ModePolicy.backgroundShortcutError(effective) {
                    return CommandExecutionOutcome(ok: false, error: error)
                }
                let result = axBuilder.performAXKeyCombo(pid: pid, combo: effective, canAct: canAct)
                if let outcome = backgroundAXOutcome(result, pid: pid, generation: generation) { return outcome }
                targetPID = pid
            } else {
                if let inputPID, frontmostPIDProvider() != inputPID { return staleInput() }
                targetPID = nil
            }
            let posted = postKeyCombo(combo, targetPID: targetPID, generation: generation, send: postKey)
            guard canAct() else { return cancelledInput() }
            guard posted else { return CommandExecutionOutcome(ok: false, error: "unknown_key_combo") }
            if let targetPID {
                return CommandExecutionOutcome(ok: true, observed: ["via": "pid-events", "pid": String(targetPID)])
            }
            return CommandExecutionOutcome(ok: true, observed: ["via": "hid-events"])

        case "type":
            if let elRef = cmd.element {
                // `type #N "text"` sends args ["#N", "text"] from LineParser; also tolerate legacy ["text"].
                let text: String
                if cmd.args.count >= 2, let second = cmd.args[1].stringValue {
                    text = second
                } else {
                    text = cmd.args.first?.stringValue ?? ""
                }
                let elInfo = axBuilder.elementTargetInfo(tableId: elRef.tableId, index: elRef.index)
                if let pt = elInfo?.center {
                    currentCursor = pt
                    visuals?.animateCursorMove(to: pt, duration: 0.14)
                }
                if mode == .dryRun {
                    return CommandExecutionOutcome(ok: true, observed: ["via": "dry-run"])
                }
                let result = axBuilder.performType(tableId: elRef.tableId, index: elRef.index, text: text, canAct: canAct)
                guard canAct() else { return cancelledInput() }
                switch result {
                case .success:
                    if let elInfo {
                        setBoundTarget(bundleID: elInfo.bundleID, pid: elInfo.pid)
                    }
                    return CommandExecutionOutcome(
                        ok: true,
                        observed: ["via": "ax-insert"],
                        postState: CommandPostState(valueChanged: true)
                    )
                case .failure(.actionUnsupported), .failure(.axFailure):
                    // Never send text to whichever control inherited focus after a UI change.
                    guard let elInfo else { return staleInput() }
                    if !axBuilder.isFocusedTextTarget(tableId: elRef.tableId, index: elRef.index) {
                        guard case .success(let target) = axBuilder.validateElementTarget(tableId: elRef.tableId, index: elRef.index),
                              target.pid == elInfo.pid, let pt = target.center else { return staleInput() }
                        let clickRes = performCoordinateClick(at: pt, button: "left", clickCount: 1, mode: mode, targetBundleId: targetBundleId, preferredPID: target.pid, inputPID: inputPID, generation: generation)
                        guard clickRes.ok else { return clickRes }
                        guard sleepInterruptible(0.04, generation: generation) else { return cancelledInput() }
                        guard axBuilder.isFocusedTextTarget(tableId: elRef.tableId, index: elRef.index) else { return staleInput() }
                    }
                    let targetPID = mode == .background ? elInfo.pid : nil
                    guard canAct() else { return cancelledInput() }
                    guard postUnicodeText(text, targetPID: targetPID, inputPID: inputPID ?? elInfo.pid, generation: generation) else {
                        return canAct() ? staleInput() : cancelledInput()
                    }
                    return CommandExecutionOutcome(
                        ok: true,
                        observed: ["via": targetPID == nil ? "hid-events" : "pid-events"],
                        postState: CommandPostState(valueChanged: true)
                    )
                case .failure(let error):
                    return mapAXError(error)
                }
            }
            if mode == .dryRun {
                return CommandExecutionOutcome(ok: true, observed: ["via": "dry-run"])
            }
            if !waitForChannelQuiet(.keyboard, generation: generation) {
                return CommandExecutionOutcome(ok: false, error: "cancelled", status: .skipped, code: .cancelled)
            }
            guard AXIsProcessTrusted() else {
                return CommandExecutionOutcome(ok: false, error: "tcc_denied", nackReason: "tcc_denied")
            }
            let text = cmd.args.first?.stringValue ?? ""
            if mode == .background {
                guard let pid = resolveBackgroundPID(at: nil, preferredBundleID: targetBundleId, capturePID: inputPID) else {
                    return missingBackgroundTarget(inputPID)
                }
                if isPIDProtected(pid) {
                    return CommandExecutionOutcome(ok: false, error: "protected_app", nackReason: "protected_app")
                }
                let result = axBuilder.performAXTypeFocused(pid: pid, text: text, canAct: canAct)
                if let outcome = backgroundAXOutcome(result, pid: pid, generation: generation) { return outcome }
                guard postUnicodeText(text, targetPID: pid, inputPID: inputPID, generation: generation) else {
                    return CommandExecutionOutcome(ok: false, error: "stale_context", status: .skipped, code: .staleContext)
                }
                return CommandExecutionOutcome(
                    ok: true,
                    observed: ["via": "pid-events", "pid": String(pid)],
                    postState: CommandPostState(valueChanged: true)
                )
            }
            // When CJK/non-ASCII text or an active macOS IME (e.g. Simplified Chinese Pinyin SCIM)
            // is present in foreground Drive mode, prefer direct AX focused text insertion first
            // so phonetic IME candidate bars never swallow digits (e.g. "0") or ASCII runs.
            if !text.isEmpty,
               !text.contains("\n"), !text.contains("\r"), !text.contains("\t"),
               (text.unicodeScalars.contains(where: { !$0.isASCII }) || Self.isIMEInputModeActive()),
               let frontPID = frontmostPIDProvider(),
               frontPID > 0, frontPID != ownPID {
                if inputPID == nil || frontPID == inputPID {
                    if !isPIDProtected(frontPID) {
                        switch axBuilder.performAXTypeFocused(pid: frontPID, text: text, canAct: canAct) {
                        case .handled(let via):
                            return CommandExecutionOutcome(
                                ok: true,
                                observed: ["via": via],
                                postState: CommandPostState(valueChanged: true)
                            )
                        case .secureElement:
                            return CommandExecutionOutcome(
                                ok: false,
                                error: "secure_input",
                                nackReason: "secure_input",
                                status: .skipped,
                                code: .secureInput
                            )
                        case .unsupported, .failed:
                            break
                        }
                    }
                }
            }
            guard postUnicodeText(text, targetPID: nil, inputPID: inputPID, generation: generation) else {
                return CommandExecutionOutcome(ok: false, error: "stale_context", status: .skipped, code: .staleContext)
            }
            return CommandExecutionOutcome(
                ok: true,
                observed: ["via": "hid-events"],
                postState: CommandPostState(valueChanged: true)
            )

        case "focus":
            guard let elRef = cmd.element else {
                return CommandExecutionOutcome(ok: false, error: "missing_element_ref")
            }
            if mode == .dryRun {
                return CommandExecutionOutcome(ok: true, observed: ["via": "dry-run"])
            }
            let elInfo = axBuilder.elementTargetInfo(tableId: elRef.tableId, index: elRef.index)
            let result = axBuilder.performFocus(tableId: elRef.tableId, index: elRef.index, activateApp: mode == .drive, canAct: canAct)
            guard canAct() else { return cancelledInput() }
            switch result {
            case .success:
                if let elInfo {
                    setBoundTarget(bundleID: elInfo.bundleID, pid: elInfo.pid)
                }
                return CommandExecutionOutcome(
                    ok: true,
                    observed: ["via": "ax-focus"],
                    postState: CommandPostState(focusChanged: true)
                )
            case .failure(let err):
                return mapAXError(err)
            }

        case "hold":
            if mode == .dryRun { return CommandExecutionOutcome(ok: true, observed: ["via": "dry-run"]) }
            guard let key = cmd.args.first?.stringValue else {
                return CommandExecutionOutcome(ok: false, error: "missing_key")
            }
            let targetPID: pid_t?
            if mode == .background {
                guard let pid = resolveBackgroundPID(at: nil, preferredBundleID: targetBundleId, capturePID: inputPID) else {
                    return missingBackgroundTarget(inputPID)
                }
                if isPIDProtected(pid) {
                    return CommandExecutionOutcome(ok: false, error: "protected_app", nackReason: "protected_app")
                }
                targetPID = pid
            } else {
                targetPID = nil
            }
            guard AXIsProcessTrusted() else {
                return CommandExecutionOutcome(ok: false, error: "tcc_denied", nackReason: "tcc_denied")
            }
            if key.lowercased() == "mouse" {
                let btn = (cmd.args.count >= 2 ? cmd.args[1].stringValue : nil) ?? "left"
                if let blocked = preparePointer(at: currentCursor, targetPID: targetPID, inputPID: inputPID, generation: generation) { return blocked }
                postMouseButton(down: true, at: currentCursor, button: btn, targetPID: targetPID)
                return CommandExecutionOutcome(ok: true, observed: ["via": targetPID == nil ? "hid-events" : "pid-events"])
            }
            if !waitForChannelQuiet(.keyboard, generation: generation) {
                return CommandExecutionOutcome(ok: false, error: "cancelled", status: .skipped, code: .cancelled)
            }
            if let canonical = ModifierTracker.normalizeModifier(key),
               let code = ModifierTracker.keyCodeForModifier(canonical) {
                modifierTracker.markModifierDown(canonical, targetPID: targetPID)
                postKey(code: code, keyDown: true, flags: modifierTracker.activeModifierFlags(targetPID: targetPID), targetPID: targetPID)
                return CommandExecutionOutcome(ok: true, observed: ["via": targetPID == nil ? "hid-events" : "pid-events"])
            }
            let normalizedKey = key.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
            if let resolved = KeyboardLayout.shared.resolveStroke(normalizedKey) ?? KeyboardLayout.shared.resolveStroke(key) {
                modifierTracker.markKeyDown(normalizedKey, code: resolved.code, targetPID: targetPID)
                let flags = modifierTracker.activeModifierFlags(targetPID: targetPID).union(resolved.flags)
                postKey(code: resolved.code, keyDown: true, flags: flags, targetPID: targetPID)
                return CommandExecutionOutcome(ok: true, observed: ["via": targetPID == nil ? "hid-events" : "pid-events", "key": normalizedKey])
            }
            return CommandExecutionOutcome(ok: false, error: "unsupported_hold_key")

        case "release":
            if mode == .dryRun { return CommandExecutionOutcome(ok: true, observed: ["via": "dry-run"]) }
            guard let key = cmd.args.first?.stringValue else {
                return CommandExecutionOutcome(ok: false, error: "missing_key")
            }
            if key.lowercased() == "all" {
                _ = modifierTracker.releaseAllHeld(postEvents: AXIsProcessTrusted(), cursorPoint: currentCursor)
                return CommandExecutionOutcome(ok: true, observed: ["via": "release_all"])
            }
            let preferredPID = mode == .background
                ? inputPID ?? resolveBackgroundPID(at: nil, preferredBundleID: targetBundleId, capturePID: inputPID)
                : nil
            let kind: HeldInputKind
            var resolvedCode: CGKeyCode?
            if key.lowercased() == "mouse" {
                let btn = (cmd.args.count >= 2 ? cmd.args[1].stringValue : nil) ?? "left"
                kind = .mouseButton(btn.lowercased())
            } else if let canonical = ModifierTracker.normalizeModifier(key) {
                kind = .modifier(canonical)
            } else {
                let normalizedKey = key.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
                kind = .key(normalizedKey)
                resolvedCode = KeyboardLayout.shared.resolveStroke(normalizedKey)?.code
                    ?? KeyboardLayout.shared.resolveStroke(key)?.code
            }
            // Never post an unpaired up event. Keep a press tracked if permission
            // is unavailable so a later cleanup can still release its original owner.
            let trusted = AXIsProcessTrusted()
            guard let press = modifierTracker.takePress(
                kind, code: resolvedCode, preferredPID: preferredPID, consume: trusted
            ) else {
                if mode == .background, preferredPID == nil {
                    return missingBackgroundTarget(inputPID)
                }
                if case .key = kind, resolvedCode == nil {
                    return CommandExecutionOutcome(ok: false, error: "unsupported_release_key")
                }
                return CommandExecutionOutcome(ok: false, error: "input_not_held")
            }
            guard trusted else {
                return CommandExecutionOutcome(ok: false, error: "tcc_denied", nackReason: "tcc_denied")
            }
            var observed = ["via": press.targetPID == nil ? "hid-events" : "pid-events"]
            if case .mouseButton(let button) = press.kind {
                let point = preferredPID == press.targetPID ? currentCursor : press.point ?? currentCursor
                postMouseButton(down: false, at: point, button: button, targetPID: press.targetPID)
            } else if let code = press.code {
                if case .key(let name) = press.kind { observed["key"] = name }
                postKey(code: code, keyDown: false, flags: modifierTracker.activeModifierFlags(targetPID: press.targetPID), targetPID: press.targetPID)
            }
            return CommandExecutionOutcome(ok: true, observed: observed)

        default:
            return CommandExecutionOutcome(ok: false, error: "unknown_verb_\(verb)")
        }
    }

    private func resolveClickButton(_ cmd: ComputerCommand) -> String {
        if cmd.element != nil {
            if cmd.args.count >= 2, let b = cmd.args[1].stringValue {
                return b.lowercased()
            }
            return "left"
        }
        if cmd.args.count >= 3, let b = cmd.args[2].stringValue {
            return b.lowercased()
        }
        return "left"
    }

    private func performCoordinateClick(
        at pt: CGPoint,
        button: String,
        clickCount: Int,
        mode: SkydiveMode,
        targetBundleId: String?,
        preferredPID: pid_t?,
        inputPID: pid_t?,
        generation: UInt64,
        validate: () -> Bool = { true }
    ) -> CommandExecutionOutcome {
        guard !isCancelled(generation) else { return cancelledInput() }
        guard AXIsProcessTrusted() else {
            return CommandExecutionOutcome(ok: false, error: "tcc_denied", nackReason: "tcc_denied")
        }
        let targetPID: pid_t?
        if mode == .background {
            guard let pid = resolveBackgroundPID(at: pt, preferredBundleID: targetBundleId, capturePID: inputPID ?? preferredPID) else {
                return missingBackgroundTarget(inputPID)
            }
            if isPIDProtected(pid) {
                return CommandExecutionOutcome(ok: false, error: "protected_app", nackReason: "protected_app")
            }
            stateLock.withLock { lastTargetPID = pid }
            if button == "left" && clickCount == 1 {
                let result = axBuilder.performAXClick(pid: pid, at: pt, canAct: { !self.isCancelled(generation) })
                if let outcome = backgroundAXOutcome(result, pid: pid, generation: generation) { return outcome }
            }
            targetPID = pid
        } else {
            targetPID = nil
        }
        if let blocked = preparePointer(at: pt, targetPID: targetPID, inputPID: inputPID, generation: generation) { return blocked }
        guard postMouseClick(at: pt, button: button, clickCount: clickCount,
                             targetPID: targetPID, inputPID: inputPID, generation: generation, validate: validate) else {
            return isCancelled(generation) ? cancelledInput() : staleInput()
        }
        if let targetPID {
            return CommandExecutionOutcome(ok: true, observed: ["via": "pid-events", "pid": String(targetPID)])
        }
        return CommandExecutionOutcome(ok: true, observed: ["via": "hid-events"], lastPointerPoint: pt)
    }

    private func cancelledInput() -> CommandExecutionOutcome {
        CommandExecutionOutcome(ok: false, error: "cancelled", status: .skipped, code: .cancelled)
    }

    // Only issue this receipt before the first mouse-down. A generic
    // stale-context error cannot prove that a click never took effect.
    private func supersededImage() -> CommandExecutionOutcome {
        CommandExecutionOutcome(
            ok: false, error: "stale_context", observed: ["skipped_before_down": "image_superseded"],
            status: .skipped, code: .staleContext
        )
    }

    private func staleInput() -> CommandExecutionOutcome {
        CommandExecutionOutcome(ok: false, error: "stale_context", status: .skipped, code: .staleContext)
    }

    private func missingBackgroundTarget(_ inputPID: pid_t?) -> CommandExecutionOutcome {
        inputPID == nil ? CommandExecutionOutcome(ok: false, error: "no_target_app") : staleInput()
    }

    func resolveBackgroundPID(at point: CGPoint?, preferredBundleID: String?, capturePID: pid_t?) -> pid_t? {
        let (boundPID, boundBundle) = currentBackgroundTarget()
        let bundle = preferredBundleID ?? boundBundle
        if let pid = capturePID ?? boundPID {
            // Never substitute a different instance or the owner of an overlapping window.
            guard pid != ownPID, boundPID == nil || boundPID == pid,
                  let app = NSRunningApplication(processIdentifier: pid), !app.isTerminated,
                  bundle == nil || app.bundleIdentifier == bundle else { return nil }
            return pid
        }
        if let bundle, !bundle.isEmpty {
            guard let pid = runningPIDForNameOrBundle(bundle) else { return nil }
            setBoundTarget(bundleID: bundle, pid: pid)
            return pid
        }
        guard let point, let pid = windowOwnerPID(at: point) else { return nil }
        setBoundTarget(bundleID: nil, pid: pid)
        return pid
    }

    private func isPIDProtected(_ pid: pid_t) -> Bool {
        guard let app = NSRunningApplication(processIdentifier: pid) else { return false }
        return privacyPolicy.isProtectedBundleID(app.bundleIdentifier) ||
            privacyPolicy.isProtectedAppName(app.localizedName)
    }

    private func runningPIDForNameOrBundle(_ nameOrBundle: String) -> pid_t? {
        let q = nameOrBundle.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        guard !q.isEmpty else { return nil }
        let apps = NSWorkspace.shared.runningApplications
        if let match = apps.first(where: { $0.bundleIdentifier?.lowercased() == q }) ??
            apps.first(where: { $0.localizedName?.lowercased() == q }) ??
            apps.first(where: { $0.executableURL?.lastPathComponent.lowercased() == q }) {
            if match.processIdentifier != ownPID {
                return match.processIdentifier
            }
        }
        return nil
    }

    private func windowOwnerPID(at point: CGPoint) -> pid_t? {
        guard let info = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] else {
            return nil
        }
        for w in info {
            guard let layer = w[kCGWindowLayer as String] as? Int, layer == 0,
                  let pid = (w[kCGWindowOwnerPID as String] as? NSNumber)?.int32Value,
                  pid != ownPID,
                  let b = w[kCGWindowBounds as String] as? [String: CGFloat] else {
                continue
            }
            let r = CGRect(x: b["X"] ?? 0, y: b["Y"] ?? 0, width: b["Width"] ?? 0, height: b["Height"] ?? 0)
            if r.contains(point) {
                return pid
            }
        }
        return nil
    }

    private static func windowID(for pid: pid_t, at point: CGPoint) -> CGWindowID? {
        guard let info = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] else {
            return nil
        }
        var fallback: CGWindowID?
        for w in info {
            guard let owner = (w[kCGWindowOwnerPID as String] as? NSNumber)?.int32Value, owner == pid,
                  let layer = w[kCGWindowLayer as String] as? Int, layer == 0,
                  let wid = (w[kCGWindowNumber as String] as? NSNumber)?.uint32Value,
                  let b = w[kCGWindowBounds as String] as? [String: CGFloat] else {
                continue
            }
            let r = CGRect(x: b["X"] ?? 0, y: b["Y"] ?? 0, width: b["Width"] ?? 0, height: b["Height"] ?? 0)
            if r.contains(point) { return wid }
            if fallback == nil { fallback = wid }
        }
        return fallback
    }

    // An unsupported AX request can finish after a stop. Only an active
    // generation may fall back to synthetic input.
    func backgroundAXOutcome(
        _ result: AXBackgroundActionResult, pid: pid_t, generation: UInt64
    ) -> CommandExecutionOutcome? {
        guard !isCancelled(generation) else { return cancelledInput() }
        switch result {
        case .handled(let via):
            return CommandExecutionOutcome(ok: true, observed: ["via": via, "pid": String(pid)])
        case .secureElement:
            return CommandExecutionOutcome(ok: false, error: "secure_input", nackReason: "secure_input")
        case .failed(let error):
            return mapAXError(error)
        case .unsupported:
            return nil
        }
    }

    private func mapAXError(_ err: AXExecutionError) -> CommandExecutionOutcome {
        switch err {
        case .cancelled:
            return cancelledInput()
        case .accessibilityDenied:
            return CommandExecutionOutcome(ok: false, error: "tcc_denied", nackReason: "tcc_denied")
        case .protectedApp:
            return CommandExecutionOutcome(ok: false, error: "protected_app", nackReason: "protected_app")
        case .unknownElementRef:
            return CommandExecutionOutcome(ok: false, error: "unknown_element_ref", status: .skipped, code: .staleContext)
        case .effectUnknown:
            return CommandExecutionOutcome(ok: false, error: "effect_unknown", status: .error, code: .effectUnknown)
        case .staleTarget(let reason):
            return CommandExecutionOutcome(ok: false, error: "stale_target:\(reason)", status: .skipped, code: .staleContext)
        case .actionUnsupported(let name):
            return CommandExecutionOutcome(ok: false, error: "ax_action_unsupported_\(name)")
        case .axFailure(let code):
            return CommandExecutionOutcome(ok: false, error: "ax_error_\(code)")
        }
    }

    private static func frontApplication() -> NSRunningApplication? {
        if Thread.isMainThread {
            return NSWorkspace.shared.frontmostApplication
        }
        return DispatchQueue.main.sync {
            NSWorkspace.shared.frontmostApplication
        }
    }

    public func resolvePoint(
        cmd: ComputerCommand,
        snapshot: DisplayFrameSnapshot,
        argOffset: Int = 0
    ) -> CGPoint? {
        if argOffset == 0, let target = cmd.target {
            let space = CoordinateSpace(rawValue: target.space ?? "points") ?? .points
            return CoordinateMapper.toGlobalPoint(x: target.x, y: target.y, space: space, snapshot: snapshot)
        }
        if cmd.args.count > argOffset + 1,
           let x = cmd.args[argOffset].doubleValue,
           let y = cmd.args[argOffset + 1].doubleValue {
            let space = CoordinateSpace(rawValue: cmd.target?.space ?? "points") ?? .points
            return CoordinateMapper.toGlobalPoint(x: x, y: y, space: space, snapshot: snapshot)
        }
        return nil
    }

    public func resolveEndPoint(
        cmd: ComputerCommand,
        snapshot: DisplayFrameSnapshot
    ) -> CGPoint? {
        if let endTarget = cmd.endTarget {
            let space = CoordinateSpace(rawValue: endTarget.space ?? "points") ?? .points
            return CoordinateMapper.toGlobalPoint(x: endTarget.x, y: endTarget.y, space: space, snapshot: snapshot)
        }
        return resolvePoint(cmd: cmd, snapshot: snapshot, argOffset: 2)
    }

    private func buildInkPayload(from cmd: ComputerCommand, snapshot: DisplayFrameSnapshot) -> InkDrawPayload? {
        let verb = cmd.verb.lowercased()
        switch verb {
        case "point":
            guard let pt = resolvePoint(cmd: cmd, snapshot: snapshot) else { return nil }
            let label = cmd.args.last?.stringValue
            return InkDrawPayload(
                shape: "circle",
                rect: [Double(pt.x) - 14, Double(pt.y) - 14, 28, 28],
                end: nil,
                color: "#6E56CF",
                text: label,
                ttlMs: 3500,
                clip: nil
            )
        case "circle":
            guard let pt = resolvePoint(cmd: cmd, snapshot: snapshot) else { return nil }
            let r = max(12.0, cmd.args.count >= 3 ? (cmd.args[2].doubleValue ?? 32.0) : 32.0)
            return InkDrawPayload(
                shape: "circle",
                rect: [Double(pt.x) - r, Double(pt.y) - r, r * 2, r * 2],
                end: nil,
                color: "#6E56CF",
                text: nil,
                ttlMs: 3500,
                clip: nil
            )
        case "arrow":
            guard let start = resolvePoint(cmd: cmd, snapshot: snapshot, argOffset: 0),
                  let end = resolveEndPoint(cmd: cmd, snapshot: snapshot) else { return nil }
            return InkDrawPayload(
                shape: "arrow",
                rect: [Double(start.x), Double(start.y), 0, 0],
                end: [Double(end.x), Double(end.y)],
                color: "#6E56CF",
                text: nil,
                ttlMs: 3500,
                clip: nil
            )
        case "highlight", "box":
            guard let x = cmd.args.count > 0 ? cmd.args[0].doubleValue : nil,
                  let y = cmd.args.count > 1 ? cmd.args[1].doubleValue : nil,
                  let w = cmd.args.count > 2 ? cmd.args[2].doubleValue : nil,
                  let h = cmd.args.count > 3 ? cmd.args[3].doubleValue : nil else { return nil }
            let space = CoordinateSpace(rawValue: cmd.target?.space ?? "points") ?? .points
            let rect = CoordinateMapper.toGlobalRect(x: x, y: y, width: w, height: h, space: space, snapshot: snapshot)
            return InkDrawPayload(
                shape: "highlight",
                rect: [Double(rect.origin.x), Double(rect.origin.y), Double(rect.width), Double(rect.height)],
                end: nil,
                color: "#6E56CF",
                text: nil,
                ttlMs: 3500,
                clip: nil
            )
        default:
            return nil
        }
    }

    /// Classifies URL-scheme strings for `open`.
    /// Returns:
    /// - `nil` when `value` does not carry a URL scheme (normal app/folder/path target).
    /// - `.success(url)` for strict `http://` or `https://` URLs with a non-empty host.
    /// - `.failure(error)` for disallowed schemes (`javascript:`, `file:`, `ssh:`, `data:`, etc.)
    ///   or malformed `http`/`https` URLs (fail-closed).
    public static func parseAllowedWebURL(_ value: String) -> Result<URL, WebURLValidationError>? {
        let trimmed = value.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, !trimmed.hasPrefix("/"), !trimmed.hasPrefix("~") else {
            return nil
        }
        guard let colonIdx = trimmed.firstIndex(of: ":") else {
            return nil
        }
        let prefix = String(trimmed[..<colonIdx])
        // Match RFC 3986 scheme syntax: ALPHA *( ALPHA / DIGIT / "+" / "-" / "." )
        guard let first = prefix.unicodeScalars.first,
              CharacterSet.letters.contains(first),
              prefix.unicodeScalars.allSatisfy({
                  ($0.value >= 65 && $0.value <= 90) ||
                  ($0.value >= 97 && $0.value <= 122) ||
                  ($0.value >= 48 && $0.value <= 57) ||
                  $0 == "+" || $0 == "-" || $0 == "."
              }) else {
            return nil
        }
        let scheme = prefix.lowercased()
        guard scheme == "http" || scheme == "https" else {
            return .failure(.unsupportedScheme)
        }
        // Reject embedded whitespace or control characters in URLs.
        guard !trimmed.unicodeScalars.contains(where: { CharacterSet.whitespacesAndNewlines.contains($0) || CharacterSet.controlCharacters.contains($0) }),
              let comps = URLComponents(string: trimmed),
              let compsScheme = comps.scheme?.lowercased(),
              compsScheme == "http" || compsScheme == "https",
              let host = comps.host?.trimmingCharacters(in: .whitespacesAndNewlines),
              !host.isEmpty,
              let url = comps.url else {
            return .failure(.invalidURL)
        }
        return .success(url)
    }

    public func resolveOpenTarget(_ value: String) -> (url: URL?, bundleID: String?, isProtected: Bool, kind: OpenTargetKind?) {
        let trimmed = value.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else {
            return (nil, nil, false, nil)
        }
        if privacyPolicy.isProtectedBundleID(trimmed) || privacyPolicy.isProtectedAppName(trimmed) {
            return (nil, nil, true, nil)
        }

        // 0. Strict http/https web URLs; reject all other URL schemes fail-closed.
        if let urlDecision = Self.parseAllowedWebURL(trimmed) {
            switch urlDecision {
            case .failure:
                return (nil, nil, false, nil)
            case .success(let webURL):
                let browserURL = NSWorkspace.shared.urlForApplication(toOpen: webURL)
                let browserBundleID = browserURL.flatMap { Bundle(url: $0)?.bundleIdentifier }
                if privacyPolicy.isProtectedBundleID(browserBundleID) ||
                    (browserURL.map { privacyPolicy.isProtectedAppName($0.lastPathComponent) } == true) {
                    return (webURL, browserBundleID, true, nil)
                }
                return (webURL, browserBundleID, false, .webURL(webURL))
            }
        }

        let fm = FileManager.default
        let home = fm.homeDirectoryForCurrentUser.path

        // 1. Check well-known folder names and explicit filesystem directory paths.
        let namedFolders: [String: String] = [
            "home": home,
            "desktop": "\(home)/Desktop",
            "downloads": "\(home)/Downloads",
            "documents": "\(home)/Documents",
        ]
        var folderCandidate: String?
        if let mapped = namedFolders[trimmed.lowercased()] {
            folderCandidate = mapped
        } else if trimmed.hasPrefix("/") {
            folderCandidate = trimmed
        } else if trimmed == "~" || trimmed.hasPrefix("~/") {
            folderCandidate = (trimmed as NSString).expandingTildeInPath
        }

        if let folderPath = folderCandidate {
            var isDir: ObjCBool = false
            if fm.fileExists(atPath: folderPath, isDirectory: &isDir),
               isDir.boolValue,
               !folderPath.lowercased().hasSuffix(".app") {
                let url = URL(fileURLWithPath: folderPath, isDirectory: true)
                return (url, "com.apple.finder", false, .folder(url))
            }
        }

        // 2. Check bundle ID, running apps, and standard macOS app directories (including CoreServices for Finder).
        var candidateURL: URL?
        if let url = NSWorkspace.shared.urlForApplication(withBundleIdentifier: trimmed) {
            candidateURL = url
        } else if let running = NSWorkspace.shared.runningApplications.first(where: {
            $0.localizedName?.caseInsensitiveCompare(trimmed) == .orderedSame ||
            $0.bundleIdentifier?.caseInsensitiveCompare(trimmed) == .orderedSame ||
            $0.executableURL?.lastPathComponent.caseInsensitiveCompare(trimmed) == .orderedSame
        }), let bundleURL = running.bundleURL {
            candidateURL = bundleURL
        } else {
            let cleanName = trimmed.lowercased().hasSuffix(".app") ? String(trimmed.dropLast(4)) : trimmed
            let directCandidates = [
                "/Applications/\(cleanName).app",
                "/System/Applications/\(cleanName).app",
                "/System/Applications/Utilities/\(cleanName).app",
                "/System/Library/CoreServices/\(cleanName).app",
                "\(home)/Applications/\(cleanName).app",
                "/Applications/\(trimmed)",
                trimmed,
            ]
            for path in directCandidates where fm.fileExists(atPath: path) {
                candidateURL = URL(fileURLWithPath: path)
                break
            }
            if candidateURL == nil {
                let searchDirs = [
                    "/Applications",
                    "/System/Applications",
                    "/System/Applications/Utilities",
                    "/System/Library/CoreServices",
                    "\(home)/Applications",
                ]
                let expectedApp = "\(cleanName).app".lowercased()
                for dir in searchDirs {
                    if let items = try? fm.contentsOfDirectory(atPath: dir),
                       let match = items.first(where: { $0.lowercased() == expectedApp }) {
                        candidateURL = URL(fileURLWithPath: "\(dir)/\(match)")
                        break
                    }
                }
            }
        }

        if let url = candidateURL {
            let resolvedBundleID = Bundle(url: url)?.bundleIdentifier
            if privacyPolicy.isProtectedBundleID(resolvedBundleID) ||
                privacyPolicy.isProtectedAppName(url.lastPathComponent) {
                return (url, resolvedBundleID, true, nil)
            }
            return (url, resolvedBundleID, false, .app(url))
        }

        return (nil, nil, false, nil)
    }

    private func openTargetSynchronously(_ target: OpenTargetKind, activate: Bool) -> (ok: Bool, pid: pid_t?, bundleID: String?, error: String?) {
        let cfg = NSWorkspace.OpenConfiguration()
        cfg.activates = activate
        let done = DispatchSemaphore(value: 0)
        final class OpenBox: @unchecked Sendable {
            var pid: pid_t?
            var bundleID: String?
            var errorMessage: String?
        }
        let box = OpenBox()

        let launchWork = {
            let ws = NSWorkspace.shared
            switch target {
            case .app(let appURL):
                ws.openApplication(at: appURL, configuration: cfg) { app, err in
                    box.pid = app?.processIdentifier
                    box.bundleID = app?.bundleIdentifier
                    if let err {
                        box.errorMessage = err.localizedDescription
                    }
                    done.signal()
                }
            case .folder(let folderURL):
                guard let finderURL = ws.urlForApplication(withBundleIdentifier: "com.apple.finder") else {
                    box.errorMessage = "finder_not_found"
                    done.signal()
                    return
                }
                ws.open([folderURL], withApplicationAt: finderURL, configuration: cfg) { app, err in
                    box.pid = app?.processIdentifier
                    box.bundleID = app?.bundleIdentifier ?? "com.apple.finder"
                    if let err {
                        box.errorMessage = err.localizedDescription
                    }
                    done.signal()
                }
            case .webURL(let webURL):
                ws.open(webURL, configuration: cfg) { app, err in
                    box.pid = app?.processIdentifier
                    box.bundleID = app?.bundleIdentifier
                    if let err {
                        box.errorMessage = err.localizedDescription
                    }
                    done.signal()
                }
            }
        }

        if Thread.isMainThread {
            launchWork()
        } else {
            DispatchQueue.main.async(execute: launchWork)
        }

        if done.wait(timeout: .now() + 5.0) == .timedOut {
            return (false, nil, nil, "open_timeout")
        }
        if let err = box.errorMessage {
            return (false, nil, nil, err)
        }
        return (true, box.pid, box.bundleID, nil)
    }

    private func makeEventSource() -> CGEventSource? {
        let src = CGEventSource(stateID: .privateState)
        src?.userData = SkydiveProtocolConstants.syntheticEventMagic
        src?.localEventsSuppressionInterval = 0
        return src
    }

    private func deliver(_ event: CGEvent, to targetPID: pid_t?, at point: CGPoint? = nil) {
        event.setIntegerValueField(.eventSourceUserData, value: SkydiveProtocolConstants.syntheticEventMagic)
        if let pid = targetPID {
            if let pt = point, let wid = Self.windowID(for: pid, at: pt) {
                event.setIntegerValueField(Self.windowUnderPointerField, value: Int64(wid))
                event.setIntegerValueField(Self.windowThatCanHandleField, value: Int64(wid))
            }
            event.postToPid(pid)
        } else {
            event.post(tap: .cghidEventTap)
        }
    }

    func preparePointer(
        at point: CGPoint, targetPID: pid_t?, inputPID: pid_t?, generation: UInt64
    ) -> CommandExecutionOutcome? {
        guard !isCancelled(generation) else { return cancelledInput() }
        guard targetPID == nil else { return nil }
        guard visuals?.prepareForPointerInput(at: point) != false else { return staleInput() }
        if let inputPID, frontmostPIDProvider() != inputPID { return staleInput() }
        return isCancelled(generation) ? cancelledInput() : nil
    }

    private func postMouseMove(to point: CGPoint, targetPID: pid_t?) {
        if targetPID == nil {
            inputTap.noteSyntheticCursor(point)
        }
        let src = makeEventSource()
        if let ev = CGEvent(mouseEventSource: src, mouseType: .mouseMoved, mouseCursorPosition: point, mouseButton: .left) {
            deliver(ev, to: targetPID, at: point)
        }
    }

    private func postMouseButton(down: Bool, at point: CGPoint, button: String, targetPID: pid_t?) {
        if targetPID == nil {
            inputTap.noteSyntheticCursor(point)
        }
        let src = makeEventSource()
        let (downType, upType, cgBtn): (CGEventType, CGEventType, CGMouseButton) = {
            switch button.lowercased() {
            case "right": return (.rightMouseDown, .rightMouseUp, .right)
            case "middle": return (.otherMouseDown, .otherMouseUp, .center)
            default: return (.leftMouseDown, .leftMouseUp, .left)
            }
        }()
        let type = down ? downType : upType
        if let ev = CGEvent(mouseEventSource: src, mouseType: type, mouseCursorPosition: point, mouseButton: cgBtn) {
            if down {
                modifierTracker.markMouseDown(button, at: point, targetPID: targetPID)
            }
            deliver(ev, to: targetPID, at: point)
        }
    }

    private func postMouseClick(
        at point: CGPoint, button: String, clickCount: Int, targetPID: pid_t?,
        inputPID: pid_t?, generation: UInt64, validate: () -> Bool
    ) -> Bool {
        guard !isCancelled(generation) else { return false }
        if targetPID == nil {
            inputTap.noteSyntheticCursor(point)
        }
        let src = makeEventSource()
        let (downType, upType, cgBtn): (CGEventType, CGEventType, CGMouseButton) = {
            switch button.lowercased() {
            case "right": return (.rightMouseDown, .rightMouseUp, .right)
            case "middle": return (.otherMouseDown, .otherMouseUp, .center)
            default: return (.leftMouseDown, .leftMouseUp, .left)
            }
        }()

        // Move pointer to target before clicking for reliable hover/hit-test state.
        if let move = CGEvent(mouseEventSource: src, mouseType: .mouseMoved, mouseCursorPosition: point, mouseButton: .left) {
            deliver(move, to: targetPID, at: point)
            guard sleepInterruptible(0.008, generation: generation) else { return false }
        }

        return sendClickSteps(count: clickCount, generation: generation) { clickIdx in
            // Moving the pointer can reveal a different control before mouse-down.
            guard clickIdx != 1 || validate() else { return false }
            if let targetPID {
                guard resolveBackgroundPID(at: point, preferredBundleID: nil, capturePID: targetPID) == targetPID else { return false }
            } else if let inputPID, frontmostPIDProvider() != inputPID { return false }
            guard let down = CGEvent(mouseEventSource: src, mouseType: downType, mouseCursorPosition: point, mouseButton: cgBtn),
                  let up = CGEvent(mouseEventSource: src, mouseType: upType, mouseCursorPosition: point, mouseButton: cgBtn),
                  !isCancelled(generation) else { return false }
            down.setIntegerValueField(.mouseEventClickState, value: Int64(clickIdx))
            up.setIntegerValueField(.mouseEventClickState, value: Int64(clickIdx))
            modifierTracker.markMouseDown(button, at: point, targetPID: targetPID)
            deliver(down, to: targetPID, at: point)
            // Finish the matching release even if the user takes over mid-click.
            usleep(12_000)
            deliver(up, to: targetPID, at: point)
            modifierTracker.markMouseUp(button, targetPID: targetPID)
            return true
        }
    }

    func sendClickSteps(count: Int, generation: UInt64, send: (Int) -> Bool) -> Bool {
        for index in 1...max(1, count) {
            guard !isCancelled(generation), send(index) else { return false }
            if index < count && !sleepInterruptible(0.028, generation: generation) { return false }
        }
        return !isCancelled(generation)
    }

    private func sleepInterruptible(_ duration: TimeInterval, generation: UInt64) -> Bool {
        var remaining = duration
        while remaining > 0 {
            if isCancelled(generation) {
                return false
            }
            let slice = min(remaining, 0.020)
            Thread.sleep(forTimeInterval: slice)
            remaining -= slice
        }
        return !isCancelled(generation)
    }

    private func activateTargetWindowOwnerIfUnfocused(at point: CGPoint, generation: UInt64) -> Bool {
        guard let ownerPID = windowOwnerPID(at: point),
              ownerPID != ownPID,
              !isPIDProtected(ownerPID) else {
            return true
        }
        let frontPID: pid_t? = {
            if Thread.isMainThread {
                return NSWorkspace.shared.frontmostApplication?.processIdentifier
            }
            var pid: pid_t?
            DispatchQueue.main.sync {
                pid = NSWorkspace.shared.frontmostApplication?.processIdentifier
            }
            return pid
        }()
        guard frontPID != ownerPID else { return true }
        let activateWork: () -> Void = {
            _ = NSRunningApplication(processIdentifier: ownerPID)?.activate(options: [])
        }
        if Thread.isMainThread {
            activateWork()
        } else {
            DispatchQueue.main.sync(execute: activateWork)
        }
        return sleepInterruptible(0.050, generation: generation)
    }

    private func postMouseDrag(
        from start: CGPoint,
        to end: CGPoint,
        duration: TimeInterval = 0.22,
        generation: UInt64,
        targetPID: pid_t?
    ) -> Bool {
        let src = makeEventSource()
        if targetPID == nil {
            if !activateTargetWindowOwnerIfUnfocused(at: start, generation: generation) {
                return false
            }
            inputTap.noteSyntheticCursor(start)
        }
        if let move = CGEvent(mouseEventSource: src, mouseType: .mouseMoved, mouseCursorPosition: start, mouseButton: .left) {
            deliver(move, to: targetPID, at: start)
            if !sleepInterruptible(0.024, generation: generation) {
                return false
            }
        }
        if let down = CGEvent(mouseEventSource: src, mouseType: .leftMouseDown, mouseCursorPosition: start, mouseButton: .left) {
            down.setIntegerValueField(.mouseEventClickState, value: 1)
            modifierTracker.markMouseDown("left", at: start, targetPID: targetPID)
            deliver(down, to: targetPID, at: start)
        }
        // Pickup dwell so AppKit/OpenGL/SceneKit/WebGL drag recognizers register the grab before motion.
        if !sleepInterruptible(0.090, generation: generation) {
            if let up = CGEvent(mouseEventSource: src, mouseType: .leftMouseUp, mouseCursorPosition: start, mouseButton: .left) {
                up.setIntegerValueField(.mouseEventClickState, value: 1)
                deliver(up, to: targetPID, at: start)
            }
            modifierTracker.markMouseUp("left", targetPID: targetPID)
            return false
        }

        let effectiveDuration = max(0.18, duration)
        let steps = max(12, min(28, Int((effectiveDuration / 0.012).rounded())))
        let stepInterval = max(0.008, effectiveDuration / Double(steps))
        let trajectory = Self.buildDragTrajectory(from: start, to: end, steps: steps)

        for step in trajectory {
            if isCancelled(generation) {
                // Safe drag-abort: return to start before releasing.
                if let moveBack = CGEvent(mouseEventSource: src, mouseType: .leftMouseDragged, mouseCursorPosition: start, mouseButton: .left) {
                    moveBack.setIntegerValueField(.mouseEventClickState, value: 1)
                    deliver(moveBack, to: targetPID, at: start)
                }
                if let up = CGEvent(mouseEventSource: src, mouseType: .leftMouseUp, mouseCursorPosition: start, mouseButton: .left) {
                    up.setIntegerValueField(.mouseEventClickState, value: 1)
                    deliver(up, to: targetPID, at: start)
                }
                modifierTracker.markMouseUp("left", targetPID: targetPID)
                return false
            }
            let p = step.point
            if targetPID == nil {
                inputTap.noteSyntheticCursor(p)
            }
            if let drag = CGEvent(mouseEventSource: src, mouseType: .leftMouseDragged, mouseCursorPosition: p, mouseButton: .left) {
                drag.setIntegerValueField(.mouseEventClickState, value: 1)
                drag.setIntegerValueField(.mouseEventDeltaX, value: step.deltaX)
                drag.setIntegerValueField(.mouseEventDeltaY, value: step.deltaY)
                deliver(drag, to: targetPID, at: p)
            }
            Thread.sleep(forTimeInterval: stepInterval)
        }
        // Settle dwell at destination before releasing so drop zones / 3D snap targets lock on.
        if !sleepInterruptible(0.070, generation: generation) {
            if let moveBack = CGEvent(mouseEventSource: src, mouseType: .leftMouseDragged, mouseCursorPosition: start, mouseButton: .left) {
                moveBack.setIntegerValueField(.mouseEventClickState, value: 1)
                deliver(moveBack, to: targetPID, at: start)
            }
            if let up = CGEvent(mouseEventSource: src, mouseType: .leftMouseUp, mouseCursorPosition: start, mouseButton: .left) {
                up.setIntegerValueField(.mouseEventClickState, value: 1)
                deliver(up, to: targetPID, at: start)
            }
            modifierTracker.markMouseUp("left", targetPID: targetPID)
            return false
        }
        if targetPID == nil {
            inputTap.noteSyntheticCursor(end)
        }
        if let up = CGEvent(mouseEventSource: src, mouseType: .leftMouseUp, mouseCursorPosition: end, mouseButton: .left) {
            up.setIntegerValueField(.mouseEventClickState, value: 1)
            deliver(up, to: targetPID, at: end)
            modifierTracker.markMouseUp("left", targetPID: targetPID)
        }
        return true
    }

    private func postScroll(at point: CGPoint, dx: Int32, dy: Int32, targetPID: pid_t?, generation: UInt64) -> Bool {
        guard !isCancelled(generation) else { return false }
        if targetPID == nil {
            inputTap.noteSyntheticCursor(point)
        }
        let src = makeEventSource()
        if targetPID == nil,
           let move = CGEvent(mouseEventSource: src, mouseType: .mouseMoved, mouseCursorPosition: point, mouseButton: .left) {
            deliver(move, to: nil, at: point)
            guard sleepInterruptible(0.010, generation: generation) else { return false }
        }
        return sendScrollSteps(dx: dx, dy: dy, generation: generation) { stepX, stepY in
            if let ev = CGEvent(scrollWheelEvent2Source: src, units: .pixel, wheelCount: 2, wheel1: stepY, wheel2: stepX, wheel3: 0) {
                ev.location = point
                deliver(ev, to: targetPID, at: point)
            }
        }
    }

    func sendScrollSteps(dx: Int32, dy: Int32, generation: UInt64, send: (Int32, Int32) -> Void) -> Bool {
        // Prompt & DSL convention: DY > 0 scrolls down, DY < 0 scrolls up.
        // macOS Quartz positive wheel1 scrolls UP, so negate dy and dx.
        let totalY = -Int(dy)
        let totalX = -Int(dx)
        let maxStep = 120
        let chunks = max(1, max(abs(totalY), abs(totalX)) / maxStep + (max(abs(totalY), abs(totalX)) % maxStep == 0 ? 0 : 1))
        var remY = totalY
        var remX = totalX

        for i in 0..<chunks {
            guard !isCancelled(generation) else { return false }
            let remainingChunks = chunks - i
            let stepY = Int32(remY / remainingChunks)
            let stepX = Int32(remX / remainingChunks)
            remY -= Int(stepY)
            remX -= Int(stepX)
            send(stepX, stepY)
            if i + 1 < chunks && !sleepInterruptible(0.010, generation: generation) {
                return false
            }
        }
        return !isCancelled(generation)
    }

    private func canType(
        targetPID: pid_t?, inputPID: pid_t?, generation: UInt64, expectedRev: UInt64?
    ) -> Bool {
        guard !isCancelled(generation), !secureInputChecker() else { return false }
        if let expectedRev, expectedRev != currentInterruptionRevision() { return false }
        if let targetPID {
            guard inputPID == nil || targetPID == inputPID else { return false }
            return !isPIDProtected(targetPID) && !backgroundSecureFieldChecker(targetPID) && !isCancelled(generation)
        }
        if let inputPID, frontmostPIDProvider() != inputPID { return false }
        return !privacyPolicy.isProtectedBundleID(frontmostBundleIDProvider()) && !isCancelled(generation)
    }

    /// Unmapped virtual keycode (`0xFF`) used for `keyboardSetUnicodeString` injection so macOS
    /// phonetic IMEs (`SCIM` Pinyin / Japanese / Korean) never mistake virtualKey `0` (`kVK_ANSI_A`)
    /// for a physical `'a'` / candidate-selection keystroke.
    public static let unicodeInjectionVirtualKey: CGKeyCode = 0xFF

    public enum UnicodeInjectionPiece: Equatable, Sendable {
        case controlKey(Character)
        case utf16Chunk([UniChar])
    }

    /// Splits `text` into control keys (`\n`, `\r`, `\t`) and UTF-16 chunks capped at `maxUnits`
    /// (`<= 16` UTF-16 code units, never splitting UTF-16 surrogate pairs). Multi-unit chunks
    /// bypass macOS `IMK` single-key Pinyin composition while respecting `CGEvent` buffer limits.
    public static func chunkUnicodeForCGEvent(_ text: String, maxUnits: Int = 16) -> [UnicodeInjectionPiece] {
        let cap = max(1, min(20, maxUnits))
        var pieces: [UnicodeInjectionPiece] = []
        var buffer: [UniChar] = []
        for ch in text {
            if ch == "\n" || ch == "\r" || ch == "\t" {
                if !buffer.isEmpty {
                    pieces.append(.utf16Chunk(buffer))
                    buffer.removeAll(keepingCapacity: true)
                }
                pieces.append(.controlKey(ch))
                continue
            }
            let units = Array(String(ch).utf16)
            if !buffer.isEmpty && (buffer.count + units.count > cap) {
                pieces.append(.utf16Chunk(buffer))
                buffer.removeAll(keepingCapacity: true)
            }
            buffer.append(contentsOf: units)
            if buffer.count >= cap {
                pieces.append(.utf16Chunk(buffer))
                buffer.removeAll(keepingCapacity: true)
            }
        }
        if !buffer.isEmpty {
            pieces.append(.utf16Chunk(buffer))
        }
        return pieces
    }

    public static func isIMEInputModeActive() -> Bool {
        let query: () -> Bool = {
            guard let source = TISCopyCurrentKeyboardInputSource()?.takeRetainedValue() else {
                return false
            }
            if let rawType = TISGetInputSourceProperty(source, kTISPropertyInputSourceType) {
                let cfType = Unmanaged<CFString>.fromOpaque(rawType).takeUnretainedValue() as String
                if cfType == (kTISTypeKeyboardInputMode as String) || cfType == (kTISTypeKeyboardInputMethodWithoutModes as String) {
                    return true
                }
            }
            if let rawID = TISGetInputSourceProperty(source, kTISPropertyInputSourceID) {
                let sourceID = (Unmanaged<CFString>.fromOpaque(rawID).takeUnretainedValue() as String).lowercased()
                if sourceID.contains("inputmethod") || sourceID.contains("scim") || sourceID.contains("tcim") || sourceID.contains("kotoeri") {
                    return true
                }
            }
            return false
        }
        return Thread.isMainThread ? query() : DispatchQueue.main.sync(execute: query)
    }

    private func postUnicodeText(
        _ text: String, targetPID: pid_t?, inputPID: pid_t?, generation: UInt64, expectedRev: UInt64? = nil
    ) -> Bool {
        let src = makeEventSource()
        let maxChunk = (expectedRev == nil) ? 16 : 2
        let pieces = Self.chunkUnicodeForCGEvent(text, maxUnits: maxChunk)
        for piece in pieces {
            // Never split a down/up pair. Re-check ownership between pieces.
            guard canType(targetPID: targetPID, inputPID: inputPID, generation: generation, expectedRev: expectedRev) else {
                return false
            }
            switch piece {
            case .controlKey(let ch):
                let code = CGKeyCode(ch == "\t" ? kVK_Tab : kVK_Return)
                postKey(code: code, keyDown: true, flags: [], targetPID: targetPID)
                usleep(expectedRev == nil ? 6_000 : 250)
                postKey(code: code, keyDown: false, flags: [], targetPID: targetPID)
                usleep(expectedRev == nil ? 8_000 : 250)
            case .utf16Chunk(let units):
                guard let down = CGEvent(
                    keyboardEventSource: src,
                    virtualKey: Self.unicodeInjectionVirtualKey,
                    keyDown: true
                ),
                let up = CGEvent(
                    keyboardEventSource: src,
                    virtualKey: Self.unicodeInjectionVirtualKey,
                    keyDown: false
                ) else {
                    return false
                }
                down.flags = []
                up.flags = []
                units.withUnsafeBufferPointer { buf in
                    down.keyboardSetUnicodeString(stringLength: buf.count, unicodeString: buf.baseAddress)
                    up.keyboardSetUnicodeString(stringLength: buf.count, unicodeString: buf.baseAddress)
                }
                deliver(down, to: targetPID)
                deliver(up, to: targetPID)
                usleep(expectedRev == nil ? 4_000 : 250)
            }
        }
        return true
    }

    private func postKey(code: CGKeyCode, keyDown: Bool, flags: CGEventFlags, targetPID: pid_t?) {
        let src = makeEventSource()
        if let ev = CGEvent(keyboardEventSource: src, virtualKey: code, keyDown: keyDown) {
            ev.flags = flags
            deliver(ev, to: targetPID)
        }
    }

    func postKeyCombo(
        _ combo: String, targetPID: pid_t?, generation: UInt64,
        send: (CGKeyCode, Bool, CGEventFlags, pid_t?) -> Void
    ) -> Bool {
        let parts = combo.split(separator: "+").map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
        guard let mainKey = parts.last, let resolved = KeyboardLayout.shared.resolveStroke(mainKey) else {
            return false
        }
        var temporary: [String] = []
        defer {
            // An emergency drain may already have released a temporary key.
            for mod in temporary.reversed() {
                guard let press = modifierTracker.takePress(.modifier(mod), preferredPID: targetPID, exactPID: true),
                      let code = press.code else { continue }
                send(code, false, modifierTracker.activeModifierFlags(targetPID: targetPID), targetPID)
            }
        }
        for raw in parts.dropLast() {
            guard !isCancelled(generation), let mod = ModifierTracker.normalizeModifier(raw),
                  let code = ModifierTracker.keyCodeForModifier(mod) else { return false }
            if modifierTracker.activeModifiers(targetPID: targetPID).contains(mod) { continue }
            modifierTracker.markModifierDown(mod, targetPID: targetPID)
            temporary.append(mod)
            let flags = modifierTracker.activeModifierFlags(targetPID: targetPID)
            guard !isCancelled(generation) else { return false }
            send(code, true, flags, targetPID)
        }
        let flags = modifierTracker.activeModifierFlags(targetPID: targetPID).union(resolved.flags)
        guard !isCancelled(generation) else { return false }
        send(resolved.code, true, flags, targetPID)
        let completed = sleepInterruptible(0.010, generation: generation)
        send(resolved.code, false, completed ? flags : modifierTracker.activeModifierFlags(targetPID: targetPID), targetPID)
        return completed
    }
}

public struct WatchedProcessIdentity: Equatable, Sendable {
    public let pid: pid_t
    public let startTimeSec: Int
    public let startTimeUsec: Int32
    public let isZombie: Bool

    public init(pid: pid_t, startTimeSec: Int, startTimeUsec: Int32, isZombie: Bool) {
        self.pid = pid
        self.startTimeSec = startTimeSec
        self.startTimeUsec = startTimeUsec
        self.isZombie = isZombie
    }
}

/// `kqueue` (`EVFILT_PROC` / `NOTE_EXIT` via `DispatchSource.makeProcessSource`) parent-death
/// watchdog [D4-04]. Guarantees `<200ms` modifier-release & self-exit even if the parent
/// host process receives `SIGKILL` (`kill -9`), with `sysctl(KERN_PROC_PID)` start-time &
/// zombie verification before and after `kqueue` registration to defeat PID-reuse TOCTOU.
public final class ParentDeathWatchdog: @unchecked Sendable {
    private let lock = NSLock()
    private let queue = DispatchQueue(label: "com.heylinger.skydive.parent-watchdog", qos: .userInteractive)
    private var processSource: DispatchSourceProcess?
    private var hasFired = false
    private var isStopped = false

    public init() {}

    deinit {
        stop()
    }

    public static func queryProcessIdentity(pid: pid_t) -> WatchedProcessIdentity? {
        guard pid > 0 else { return nil }
        var mib: [Int32] = [CTL_KERN, KERN_PROC, KERN_PROC_PID, pid]
        var info = kinfo_proc()
        var size = MemoryLayout<kinfo_proc>.stride
        let rc = mib.withUnsafeMutableBufferPointer { mibPtr in
            Darwin.sysctl(mibPtr.baseAddress, UInt32(mibPtr.count), &info, &size, nil, 0)
        }
        guard rc == 0, size > 0, info.kp_proc.p_pid == pid else {
            return nil
        }
        let isZombie = Int32(info.kp_proc.p_stat) == SZOMB
        return WatchedProcessIdentity(
            pid: pid,
            startTimeSec: info.kp_proc.p_starttime.tv_sec,
            startTimeUsec: info.kp_proc.p_starttime.tv_usec,
            isZombie: isZombie
        )
    }

    /// Starts watching `parentPID` for exit. Validates `expectedIdentity` (process start
    /// timestamp + non-zombie status) both before and after `EVFILT_PROC` attachment.
    public func start(
        parentPID: pid_t,
        verifyDirectParent: Bool = false,
        expectedIdentity: WatchedProcessIdentity? = nil,
        onParentExited: @escaping @Sendable () -> Void
    ) {
        guard parentPID > 1 else { return }
        stop()
        lock.withLock {
            isStopped = false
            hasFired = false
        }

        let baselineIdentity = expectedIdentity ?? Self.queryProcessIdentity(pid: parentPID)
        let isAlreadyDead: () -> Bool = {
            if verifyDirectParent && Darwin.getppid() != parentPID {
                return true
            }
            guard let live = Self.queryProcessIdentity(pid: parentPID), !live.isZombie else {
                return true
            }
            if let expected = baselineIdentity {
                if expected.isZombie ||
                    live.startTimeSec != expected.startTimeSec ||
                    live.startTimeUsec != expected.startTimeUsec {
                    return true
                }
            }
            return false
        }

        if isAlreadyDead() {
            fireOnce(onParentExited)
            return
        }

        let src = DispatchSource.makeProcessSource(
            identifier: parentPID,
            eventMask: .exit,
            queue: queue
        )
        src.setEventHandler { [weak self] in
            self?.fireOnce(onParentExited)
        }
        lock.withLock {
            processSource = src
        }
        src.resume()

        // Post-registration TOCTOU check: close the microsecond window between initial
        // liveness check and `EVFILT_PROC` attachment in the kernel.
        if isAlreadyDead() {
            fireOnce(onParentExited)
        }
    }

    public func stop() {
        let src = lock.withLock { () -> DispatchSourceProcess? in
            isStopped = true
            let existing = processSource
            processSource = nil
            return existing
        }
        src?.cancel()
    }

    private func fireOnce(_ callback: @escaping @Sendable () -> Void) {
        let shouldInvoke = lock.withLock { () -> Bool in
            guard !isStopped, !hasFired else { return false }
            hasFired = true
            return true
        }
        guard shouldInvoke else { return }
        let src = lock.withLock { () -> DispatchSourceProcess? in
            let existing = processSource
            processSource = nil
            return existing
        }
        src?.cancel()
        queue.async {
            callback()
        }
    }
}

private extension NSLock {
    func withLock<T>(_ body: () -> T) -> T {
        lock()
        defer { unlock() }
        return body()
    }
}
