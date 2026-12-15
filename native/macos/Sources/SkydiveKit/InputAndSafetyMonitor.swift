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

public enum HeldInputKind: Hashable, Sendable {
    case modifier(String)
    case mouseButton(String)

    var label: String {
        switch self {
        case .modifier(let m): return m
        case .mouseButton(let b): return "mouse:\(b)"
        }
    }
}

public final class ModifierTracker: @unchecked Sendable {
    private let lock = NSLock()
    private var heldModifiers: Set<String> = []
    private var heldMouseButtons: Set<String> = []

    public init() {}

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

    public func markModifierDown(_ raw: String) {
        guard let canonical = Self.normalizeModifier(raw) else { return }
        lock.lock()
        heldModifiers.insert(canonical)
        lock.unlock()
    }

    public func markModifierUp(_ raw: String) {
        guard let canonical = Self.normalizeModifier(raw) else { return }
        lock.lock()
        heldModifiers.remove(canonical)
        lock.unlock()
    }

    public func markMouseDown(_ button: String) {
        let normalized = button.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        lock.lock()
        heldMouseButtons.insert(normalized)
        lock.unlock()
    }

    public func markMouseUp(_ button: String) {
        let normalized = button.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        lock.lock()
        heldMouseButtons.remove(normalized)
        lock.unlock()
    }

    public func snapshotHeld() -> [String] {
        lock.lock()
        defer { lock.unlock() }
        return (heldModifiers + heldMouseButtons.map { "mouse:\($0)" }).sorted()
    }

    @discardableResult
    public func releaseAllHeld(postEvents: Bool = true, cursorPoint: CGPoint = .zero) -> [String] {
        lock.lock()
        let mods = Array(heldModifiers).sorted()
        let buttons = Array(heldMouseButtons).sorted()
        heldModifiers.removeAll()
        heldMouseButtons.removeAll()
        lock.unlock()

        var released: [String] = []
        if postEvents {
            let source = CGEventSource(stateID: .hidSystemState)
            for mod in mods {
                if let code = Self.keyCodeForModifier(mod),
                   let ev = CGEvent(keyboardEventSource: source, virtualKey: code, keyDown: false) {
                    ev.setIntegerValueField(.eventSourceUserData, value: SkydiveProtocolConstants.syntheticEventMagic)
                    ev.post(tap: .cghidEventTap)
                }
                released.append(mod)
            }
            for btn in buttons {
                let type: CGEventType
                let cgButton: CGMouseButton
                switch btn {
                case "right":
                    type = .rightMouseUp
                    cgButton = .right
                case "middle":
                    type = .otherMouseUp
                    cgButton = .center
                default:
                    type = .leftMouseUp
                    cgButton = .left
                }
                if let ev = CGEvent(mouseEventSource: source, mouseType: type, mouseCursorPosition: cursorPoint, mouseButton: cgButton) {
                    ev.setIntegerValueField(.eventSourceUserData, value: SkydiveProtocolConstants.syntheticEventMagic)
                    ev.post(tap: .cghidEventTap)
                }
                released.append("mouse:\(btn)")
            }
        } else {
            released.append(contentsOf: mods)
            released.append(contentsOf: buttons.map { "mouse:\($0)" })
        }

        return released
    }
}

public enum ModePolicy {
    public static let guideVerbs: Set<String> = [
        "say", "point", "circle", "arrow", "highlight", "clear", "note", "done",
    ]

    public static let actingVerbs: Set<String> = [
        "move", "click", "double", "drag", "scroll", "type", "press", "hold", "release", "wait", "open", "focus", "inspect",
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
            if guideVerbs.contains(verb) || verb == "wait" || verb == "open" || verb == "inspect" {
                return nil
            }
            if (verb == "press" || verb == "type" || verb == "focus") && command.element != nil {
                return nil
            }
            return "background_mode_requires_ax_target"
        case .dryRun, .drive:
            return nil
        }
    }
}

public final class UserInputTap: @unchecked Sendable {
    private let killswitch: EscKillswitchDetector
    private let lock = NSLock()

    private var eventTap: CFMachPort?
    private var runLoopSource: CFRunLoopSource?
    private var activeMode: SkydiveMode = .dryRun
    private var isDrivingTurn = false
    private var isTTSSpeaking = false
    private var lastSyntheticCursor: CGPoint?
    private var ignoreSyntheticMoveUntil: TimeInterval = 0
    private let pointerMoveTolerancePx: CGFloat = 10.0

    public var onEscapeKillswitch: (@Sendable () -> Void)?
    public var onSingleEscape: (@Sendable () -> Void)?
    public var onUserTakeover: (@Sendable () -> Void)?

    public init(killswitch: EscKillswitchDetector = EscKillswitchDetector()) {
        self.killswitch = killswitch
    }

    public func setMode(_ mode: SkydiveMode) {
        lock.lock()
        activeMode = mode
        lock.unlock()
    }

    public func setDrivingTurn(_ driving: Bool) {
        lock.lock()
        isDrivingTurn = driving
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
        ignoreSyntheticMoveUntil = Date().timeIntervalSinceReferenceDate + 0.15
        lock.unlock()
    }

    @discardableResult
    public func start() -> Bool {
        lock.lock()
        if eventTap != nil {
            lock.unlock()
            return true
        }
        lock.unlock()

        let mask: CGEventMask = (
            (1 << CGEventType.leftMouseDown.rawValue) |
            (1 << CGEventType.rightMouseDown.rawValue) |
            (1 << CGEventType.otherMouseDown.rawValue) |
            (1 << CGEventType.mouseMoved.rawValue) |
            (1 << CGEventType.leftMouseDragged.rawValue) |
            (1 << CGEventType.rightMouseDragged.rawValue) |
            (1 << CGEventType.keyDown.rawValue) |
            (1 << CGEventType.flagsChanged.rawValue) |
            (1 << CGEventType.scrollWheel.rawValue)
        )

        let selfPtr = Unmanaged.passUnretained(self).toOpaque()
        guard let tap = CGEvent.tapCreate(
            tap: .cgSessionEventTap,
            place: .headInsertEventTap,
            options: .listenOnly,
            eventsOfInterest: mask,
            callback: { _, type, event, userInfo in
                guard let userInfo else { return Unmanaged.passUnretained(event) }
                let monitor = Unmanaged<UserInputTap>.fromOpaque(userInfo).takeUnretainedValue()
                monitor.handleTapEvent(type: type, event: event)
                return Unmanaged.passUnretained(event)
            },
            userInfo: selfPtr
        ) else {
            return false
        }

        let source = CFMachPortCreateRunLoopSource(kCFAllocatorDefault, tap, 0)
        CFRunLoopAddSource(CFRunLoopGetMain(), source, .commonModes)
        CGEvent.tapEnable(tap: tap, enable: true)

        lock.lock()
        eventTap = tap
        runLoopSource = source
        lock.unlock()
        return true
    }

    public func stop() {
        lock.lock()
        let tap = eventTap
        let source = runLoopSource
        eventTap = nil
        runLoopSource = nil
        lock.unlock()

        if let tap {
            CGEvent.tapEnable(tap: tap, enable: false)
        }
        if let source {
            CFRunLoopRemoveSource(CFRunLoopGetMain(), source, .commonModes)
        }
    }

    private func handleTapEvent(type: CGEventType, event: CGEvent) {
        if type == .tapDisabledByTimeout || type == .tapDisabledByUserInput {
            let tap = lock.withLock { eventTap }
            if let tap {
                CGEvent.tapEnable(tap: tap, enable: true)
            }
            return
        }

        if event.getIntegerValueField(.eventSourceUserData) == SkydiveProtocolConstants.syntheticEventMagic {
            return
        }

        if type == .keyDown {
            let keyCode = event.getIntegerValueField(.keyboardEventKeycode)
            if keyCode == Int64(kVK_Escape) {
                let speaking = lock.withLock { isTTSSpeaking }
                let action = killswitch.recordEscape(at: Date().timeIntervalSinceReferenceDate, ttsSpeaking: speaking)
                switch action {
                case .doubleEscapeKillswitch:
                    onEscapeKillswitch?()
                    return
                case .singleEscapeInterrupt:
                    onSingleEscape?()
                    return
                case .none:
                    break
                }
            }
        }

        let (mode, driving, lastPt, graceUntil) = lock.withLock {
            (activeMode, isDrivingTurn, lastSyntheticCursor, ignoreSyntheticMoveUntil)
        }
        guard mode == .drive && driving else { return }

        switch type {
        case .mouseMoved, .leftMouseDragged, .rightMouseDragged:
            let now = Date().timeIntervalSinceReferenceDate
            if now < graceUntil {
                return
            }
            if let lastPt {
                let dx = event.location.x - lastPt.x
                let dy = event.location.y - lastPt.y
                if hypot(dx, dy) <= pointerMoveTolerancePx {
                    return
                }
            }
            onUserTakeover?()
        case .leftMouseDown, .rightMouseDown, .otherMouseDown, .keyDown, .scrollWheel:
            onUserTakeover?()
        default:
            break
        }
    }
}

public protocol OverlayCommandVisuals: AnyObject {
    func animateCursorMove(to point: CGPoint, duration: TimeInterval)
    func animateCursorClick(at point: CGPoint)
    func drawInk(payload: InkDrawPayload)
    func clearInk()
    func speakText(_ text: String)
}

public struct CommandExecutionOutcome: Sendable {
    public let ok: Bool
    public let error: String?
    public let nackReason: String?

    public init(ok: Bool, error: String? = nil, nackReason: String? = nil) {
        self.ok = ok
        self.error = error
        self.nackReason = nackReason
    }
}

public final class CommandExecutor: @unchecked Sendable {
    private let privacyPolicy: PrivacyPolicy
    private let frameFence: DisplayFrameFence
    private let axBuilder: AXSnapshotBuilder
    private let modifierTracker: ModifierTracker
    private let inputTap: UserInputTap
    private let frontmostBundleIDProvider: @Sendable () -> String?
    private let secureInputChecker: @Sendable () -> Bool
    private weak var visuals: OverlayCommandVisuals?

    private var currentCursor: CGPoint = CGPoint(x: 400, y: 400)
    private let cancelLock = NSLock()
    private var cancelGeneration: UInt64 = 0

    public init(
        privacyPolicy: PrivacyPolicy,
        frameFence: DisplayFrameFence,
        axBuilder: AXSnapshotBuilder,
        modifierTracker: ModifierTracker,
        inputTap: UserInputTap,
        visuals: OverlayCommandVisuals? = nil,
        frontmostBundleIDProvider: (@Sendable () -> String?)? = nil,
        secureInputChecker: @escaping @Sendable () -> Bool = { IsSecureEventInputEnabled() }
    ) {
        self.privacyPolicy = privacyPolicy
        self.frameFence = frameFence
        self.axBuilder = axBuilder
        self.modifierTracker = modifierTracker
        self.inputTap = inputTap
        self.visuals = visuals
        self.frontmostBundleIDProvider = frontmostBundleIDProvider ?? { Self.defaultFrontmostBundleID() }
        self.secureInputChecker = secureInputChecker
    }

    public func setVisuals(_ visuals: OverlayCommandVisuals?) {
        self.visuals = visuals
    }

    public func currentCancellationGeneration() -> UInt64 {
        cancelLock.withLock { cancelGeneration }
    }

    @discardableResult
    public func cancelCurrentExecution() -> UInt64 {
        cancelLock.withLock {
            cancelGeneration &+= 1
            return cancelGeneration
        }
    }

    private func isCancelled(_ expectedGeneration: UInt64) -> Bool {
        cancelLock.withLock { cancelGeneration != expectedGeneration }
    }

    public func execute(
        payload: ComputerCommandsPayload,
        turnGeneration: UInt64? = nil
    ) -> CommandExecutionOutcome {
        let activeGen = turnGeneration ?? currentCancellationGeneration()
        if isCancelled(activeGen) {
            return CommandExecutionOutcome(ok: false, error: "cancelled")
        }
        if !frameFence.validate(commandFrameGen: payload.frameGen) {
            return CommandExecutionOutcome(ok: false, error: "stale_display_frame", nackReason: "stale_display_frame")
        }

        let frontBundle = frontmostBundleIDProvider()
        let fenceSnapshot = frameFence.currentSnapshot()

        for cmd in payload.cmds {
            if isCancelled(activeGen) {
                return CommandExecutionOutcome(ok: false, error: "cancelled")
            }
            if let policyError = ModePolicy.validate(mode: payload.mode, command: cmd) {
                return CommandExecutionOutcome(ok: false, error: policyError)
            }

            let verb = cmd.verb.lowercased()
            if ModePolicy.actingVerbs.contains(verb) {
                if case .suppressed(let reason) = privacyPolicy.evaluate(
                    frontmostBundleID: frontBundle,
                    secureInputChecker: secureInputChecker
                ) {
                    return CommandExecutionOutcome(ok: false, error: reason.rawValue, nackReason: reason.rawValue)
                }
            }

            let stepResult = executeSingle(cmd, mode: payload.mode, snapshot: fenceSnapshot, generation: activeGen)
            if !stepResult.ok {
                return stepResult
            }
        }

        return CommandExecutionOutcome(ok: true)
    }

    private func executeSingle(
        _ cmd: ComputerCommand,
        mode: SkydiveMode,
        snapshot: DisplayFrameSnapshot,
        generation: UInt64
    ) -> CommandExecutionOutcome {
        if isCancelled(generation) {
            return CommandExecutionOutcome(ok: false, error: "cancelled")
        }
        let verb = cmd.verb.lowercased()

        switch verb {
        case "say":
            let text = cmd.args.first?.stringValue ?? ""
            if !text.isEmpty {
                visuals?.speakText(text)
            }
            return CommandExecutionOutcome(ok: true)

        case "note", "done":
            return CommandExecutionOutcome(ok: true)

        case "clear":
            visuals?.clearInk()
            return CommandExecutionOutcome(ok: true)

        case "point", "circle", "arrow", "highlight":
            if let draw = buildInkPayload(from: cmd, snapshot: snapshot) {
                visuals?.drawInk(payload: draw)
            }
            return CommandExecutionOutcome(ok: true)

        case "wait":
            let ms = max(0, min(10_000, cmd.args.first?.intValue ?? 250))
            if mode != .dryRun {
                var remaining = Double(ms) / 1000.0
                while remaining > 0 {
                    if isCancelled(generation) {
                        return CommandExecutionOutcome(ok: false, error: "cancelled")
                    }
                    let slice = min(remaining, 0.025)
                    Thread.sleep(forTimeInterval: slice)
                    remaining -= slice
                }
                if isCancelled(generation) {
                    return CommandExecutionOutcome(ok: false, error: "cancelled")
                }
            }
            return CommandExecutionOutcome(ok: true)

        case "inspect":
            return CommandExecutionOutcome(ok: true)

        case "open":
            guard let appName = cmd.args.first?.stringValue, !appName.isEmpty else {
                return CommandExecutionOutcome(ok: false, error: "missing_app_name")
            }
            let resolved = resolveOpenTarget(appName)
            if resolved.isProtected {
                return CommandExecutionOutcome(ok: false, error: "protected_app", nackReason: "protected_app")
            }
            guard mode != .dryRun else { return CommandExecutionOutcome(ok: true) }
            guard let appURL = resolved.url else {
                return CommandExecutionOutcome(ok: false, error: "open_app_failed")
            }
            let opened = openApplication(at: appURL)
            return opened
                ? CommandExecutionOutcome(ok: true)
                : CommandExecutionOutcome(ok: false, error: "open_app_failed")

        case "move":
            guard let pt = resolvePoint(cmd: cmd, snapshot: snapshot) else {
                return CommandExecutionOutcome(ok: false, error: "missing_target_point")
            }
            currentCursor = pt
            visuals?.animateCursorMove(to: pt, duration: 0.25)
            if mode == .drive {
                guard AXIsProcessTrusted() else {
                    return CommandExecutionOutcome(ok: false, error: "tcc_denied", nackReason: "tcc_denied")
                }
                postMouseMove(to: pt)
            }
            return CommandExecutionOutcome(ok: true)

        case "click", "double":
            guard let pt = resolvePoint(cmd: cmd, snapshot: snapshot) else {
                return CommandExecutionOutcome(ok: false, error: "missing_target_point")
            }
            let button = (cmd.args.count >= 3 ? cmd.args[2].stringValue : nil) ?? "left"
            currentCursor = pt
            visuals?.animateCursorMove(to: pt, duration: 0.22)
            visuals?.animateCursorClick(at: pt)
            if mode == .dryRun {
                return CommandExecutionOutcome(ok: true)
            }
            guard AXIsProcessTrusted() else {
                return CommandExecutionOutcome(ok: false, error: "tcc_denied", nackReason: "tcc_denied")
            }
            let clickCount = (verb == "double") ? 2 : 1
            postMouseClick(at: pt, button: button, clickCount: clickCount)
            return CommandExecutionOutcome(ok: true)

        case "drag":
            guard let start = resolvePoint(cmd: cmd, snapshot: snapshot, argOffset: 0),
                  let end = resolvePoint(cmd: cmd, snapshot: snapshot, argOffset: 2) else {
                return CommandExecutionOutcome(ok: false, error: "missing_drag_points")
            }
            currentCursor = end
            visuals?.animateCursorMove(to: start, duration: 0.15)
            visuals?.animateCursorMove(to: end, duration: 0.3)
            if mode == .dryRun {
                return CommandExecutionOutcome(ok: true)
            }
            guard AXIsProcessTrusted() else {
                return CommandExecutionOutcome(ok: false, error: "tcc_denied", nackReason: "tcc_denied")
            }
            let dragCompleted = postMouseDrag(from: start, to: end, generation: generation)
            return dragCompleted
                ? CommandExecutionOutcome(ok: true)
                : CommandExecutionOutcome(ok: false, error: "cancelled")

        case "scroll":
            guard let pt = resolvePoint(cmd: cmd, snapshot: snapshot) else {
                return CommandExecutionOutcome(ok: false, error: "missing_scroll_point")
            }
            let dx = Int32(cmd.args.count >= 3 ? (cmd.args[2].intValue ?? 0) : 0)
            let dy = Int32(cmd.args.count >= 4 ? (cmd.args[3].intValue ?? 0) : 0)
            visuals?.animateCursorMove(to: pt, duration: 0.12)
            if mode == .dryRun {
                return CommandExecutionOutcome(ok: true)
            }
            guard AXIsProcessTrusted() else {
                return CommandExecutionOutcome(ok: false, error: "tcc_denied", nackReason: "tcc_denied")
            }
            postScroll(at: pt, dx: dx, dy: dy)
            return CommandExecutionOutcome(ok: true)

        case "press":
            if let elRef = cmd.element {
                if mode == .dryRun {
                    return CommandExecutionOutcome(ok: true)
                }
                switch axBuilder.performPress(tableId: elRef.tableId, index: elRef.index) {
                case .success:
                    return CommandExecutionOutcome(ok: true)
                case .failure(let err):
                    return mapAXError(err)
                }
            }
            if mode == .dryRun {
                return CommandExecutionOutcome(ok: true)
            }
            guard AXIsProcessTrusted() else {
                return CommandExecutionOutcome(ok: false, error: "tcc_denied", nackReason: "tcc_denied")
            }
            guard let combo = cmd.args.first?.stringValue, !combo.isEmpty else {
                return CommandExecutionOutcome(ok: false, error: "missing_key_combo")
            }
            return postKeyCombo(combo)
                ? CommandExecutionOutcome(ok: true)
                : CommandExecutionOutcome(ok: false, error: "unknown_key_combo")

        case "type":
            if let elRef = cmd.element {
                let text = cmd.args.first?.stringValue ?? ""
                if mode == .dryRun {
                    return CommandExecutionOutcome(ok: true)
                }
                switch axBuilder.performType(tableId: elRef.tableId, index: elRef.index, text: text) {
                case .success:
                    return CommandExecutionOutcome(ok: true)
                case .failure(let err):
                    return mapAXError(err)
                }
            }
            if mode == .dryRun {
                return CommandExecutionOutcome(ok: true)
            }
            guard AXIsProcessTrusted() else {
                return CommandExecutionOutcome(ok: false, error: "tcc_denied", nackReason: "tcc_denied")
            }
            let text = cmd.args.first?.stringValue ?? ""
            postUnicodeText(text)
            return CommandExecutionOutcome(ok: true)

        case "focus":
            guard let elRef = cmd.element else {
                return CommandExecutionOutcome(ok: false, error: "missing_element_ref")
            }
            if mode == .dryRun {
                return CommandExecutionOutcome(ok: true)
            }
            switch axBuilder.performFocus(tableId: elRef.tableId, index: elRef.index) {
            case .success:
                return CommandExecutionOutcome(ok: true)
            case .failure(let err):
                return mapAXError(err)
            }

        case "hold":
            if mode == .dryRun { return CommandExecutionOutcome(ok: true) }
            guard AXIsProcessTrusted() else {
                return CommandExecutionOutcome(ok: false, error: "tcc_denied", nackReason: "tcc_denied")
            }
            guard let key = cmd.args.first?.stringValue else {
                return CommandExecutionOutcome(ok: false, error: "missing_key")
            }
            if let canonical = ModifierTracker.normalizeModifier(key),
               let code = ModifierTracker.keyCodeForModifier(canonical) {
                modifierTracker.markModifierDown(canonical)
                postKey(code: code, keyDown: true, flags: [])
                return CommandExecutionOutcome(ok: true)
            }
            return CommandExecutionOutcome(ok: false, error: "unsupported_hold_key")

        case "release":
            if mode == .dryRun { return CommandExecutionOutcome(ok: true) }
            guard AXIsProcessTrusted() else {
                return CommandExecutionOutcome(ok: false, error: "tcc_denied", nackReason: "tcc_denied")
            }
            guard let key = cmd.args.first?.stringValue else {
                return CommandExecutionOutcome(ok: false, error: "missing_key")
            }
            if let canonical = ModifierTracker.normalizeModifier(key),
               let code = ModifierTracker.keyCodeForModifier(canonical) {
                modifierTracker.markModifierUp(canonical)
                postKey(code: code, keyDown: false, flags: [])
                return CommandExecutionOutcome(ok: true)
            }
            return CommandExecutionOutcome(ok: false, error: "unsupported_release_key")

        default:
            return CommandExecutionOutcome(ok: false, error: "unknown_verb_\(verb)")
        }
    }

    private func mapAXError(_ err: AXExecutionError) -> CommandExecutionOutcome {
        switch err {
        case .accessibilityDenied:
            return CommandExecutionOutcome(ok: false, error: "tcc_denied", nackReason: "tcc_denied")
        case .protectedApp:
            return CommandExecutionOutcome(ok: false, error: "protected_app", nackReason: "protected_app")
        case .unknownElementRef:
            return CommandExecutionOutcome(ok: false, error: "unknown_element_ref")
        case .actionUnsupported(let name):
            return CommandExecutionOutcome(ok: false, error: "ax_action_unsupported_\(name)")
        case .axFailure(let code):
            return CommandExecutionOutcome(ok: false, error: "ax_error_\(code)")
        }
    }

    private static func defaultFrontmostBundleID() -> String? {
        if Thread.isMainThread {
            return NSWorkspace.shared.frontmostApplication?.bundleIdentifier
        }
        var id: String?
        DispatchQueue.main.sync {
            id = NSWorkspace.shared.frontmostApplication?.bundleIdentifier
        }
        return id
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
                  let end = resolvePoint(cmd: cmd, snapshot: snapshot, argOffset: 2) else { return nil }
            return InkDrawPayload(
                shape: "arrow",
                rect: [Double(start.x), Double(start.y), 0, 0],
                end: [Double(end.x), Double(end.y)],
                color: "#6E56CF",
                text: nil,
                ttlMs: 3500,
                clip: nil
            )
        case "highlight":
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

    public func resolveOpenTarget(_ value: String) -> (url: URL?, bundleID: String?, isProtected: Bool) {
        let trimmed = value.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else {
            return (nil, nil, false)
        }
        if privacyPolicy.isProtectedBundleID(trimmed) || privacyPolicy.isProtectedAppName(trimmed) {
            return (nil, nil, true)
        }

        var candidateURL: URL?
        if let url = NSWorkspace.shared.urlForApplication(withBundleIdentifier: trimmed) {
            candidateURL = url
        } else {
            let candidates = [
                "/Applications/\(trimmed).app",
                "/System/Applications/\(trimmed).app",
                "/System/Applications/Utilities/\(trimmed).app",
                "/Applications/\(trimmed)",
                trimmed,
            ]
            for path in candidates where FileManager.default.fileExists(atPath: path) {
                candidateURL = URL(fileURLWithPath: path)
                break
            }
        }

        if let url = candidateURL {
            let resolvedBundleID = Bundle(url: url)?.bundleIdentifier
            if privacyPolicy.isProtectedBundleID(resolvedBundleID) ||
                privacyPolicy.isProtectedAppName(url.lastPathComponent) {
                return (url, resolvedBundleID, true)
            }
            return (url, resolvedBundleID, false)
        }

        return (nil, nil, false)
    }

    private func openApplication(at url: URL) -> Bool {
        var ok = false
        let runOpen = {
            NSWorkspace.shared.openApplication(at: url, configuration: NSWorkspace.OpenConfiguration())
            ok = true
        }
        if Thread.isMainThread {
            runOpen()
        } else {
            DispatchQueue.main.sync(execute: runOpen)
        }
        return ok
    }

    private func postMouseMove(to point: CGPoint) {
        inputTap.noteSyntheticCursor(point)
        let src = CGEventSource(stateID: .hidSystemState)
        if let ev = CGEvent(mouseEventSource: src, mouseType: .mouseMoved, mouseCursorPosition: point, mouseButton: .left) {
            ev.setIntegerValueField(.eventSourceUserData, value: SkydiveProtocolConstants.syntheticEventMagic)
            ev.post(tap: .cghidEventTap)
        }
    }

    private func postMouseClick(at point: CGPoint, button: String, clickCount: Int) {
        inputTap.noteSyntheticCursor(point)
        let src = CGEventSource(stateID: .hidSystemState)
        let (downType, upType, cgBtn): (CGEventType, CGEventType, CGMouseButton) = {
            switch button.lowercased() {
            case "right": return (.rightMouseDown, .rightMouseUp, .right)
            case "middle": return (.otherMouseDown, .otherMouseUp, .center)
            default: return (.leftMouseDown, .leftMouseUp, .left)
            }
        }()

        for clickIdx in 1...clickCount {
            if let down = CGEvent(mouseEventSource: src, mouseType: downType, mouseCursorPosition: point, mouseButton: cgBtn) {
                down.setIntegerValueField(.mouseEventClickState, value: Int64(clickIdx))
                down.setIntegerValueField(.eventSourceUserData, value: SkydiveProtocolConstants.syntheticEventMagic)
                modifierTracker.markMouseDown(button)
                down.post(tap: .cghidEventTap)
            }
            if let up = CGEvent(mouseEventSource: src, mouseType: upType, mouseCursorPosition: point, mouseButton: cgBtn) {
                up.setIntegerValueField(.mouseEventClickState, value: Int64(clickIdx))
                up.setIntegerValueField(.eventSourceUserData, value: SkydiveProtocolConstants.syntheticEventMagic)
                up.post(tap: .cghidEventTap)
                modifierTracker.markMouseUp(button)
            }
        }
    }

    private func postMouseDrag(from start: CGPoint, to end: CGPoint, generation: UInt64) -> Bool {
        let src = CGEventSource(stateID: .hidSystemState)
        inputTap.noteSyntheticCursor(start)
        if let down = CGEvent(mouseEventSource: src, mouseType: .leftMouseDown, mouseCursorPosition: start, mouseButton: .left) {
            down.setIntegerValueField(.eventSourceUserData, value: SkydiveProtocolConstants.syntheticEventMagic)
            modifierTracker.markMouseDown("left")
            down.post(tap: .cghidEventTap)
        }
        let steps = 12
        var lastPoint = start
        for i in 1...steps {
            if isCancelled(generation) {
                if let up = CGEvent(mouseEventSource: src, mouseType: .leftMouseUp, mouseCursorPosition: lastPoint, mouseButton: .left) {
                    up.setIntegerValueField(.eventSourceUserData, value: SkydiveProtocolConstants.syntheticEventMagic)
                    up.post(tap: .cghidEventTap)
                }
                modifierTracker.markMouseUp("left")
                return false
            }
            let t = CGFloat(i) / CGFloat(steps)
            let p = CGPoint(x: start.x + (end.x - start.x) * t, y: start.y + (end.y - start.y) * t)
            lastPoint = p
            inputTap.noteSyntheticCursor(p)
            if let drag = CGEvent(mouseEventSource: src, mouseType: .leftMouseDragged, mouseCursorPosition: p, mouseButton: .left) {
                drag.setIntegerValueField(.eventSourceUserData, value: SkydiveProtocolConstants.syntheticEventMagic)
                drag.post(tap: .cghidEventTap)
            }
            Thread.sleep(forTimeInterval: 0.012)
        }
        inputTap.noteSyntheticCursor(end)
        if let up = CGEvent(mouseEventSource: src, mouseType: .leftMouseUp, mouseCursorPosition: end, mouseButton: .left) {
            up.setIntegerValueField(.eventSourceUserData, value: SkydiveProtocolConstants.syntheticEventMagic)
            up.post(tap: .cghidEventTap)
            modifierTracker.markMouseUp("left")
        }
        return true
    }

    private func postScroll(at point: CGPoint, dx: Int32, dy: Int32) {
        inputTap.noteSyntheticCursor(point)
        let src = CGEventSource(stateID: .hidSystemState)
        if let ev = CGEvent(scrollWheelEvent2Source: src, units: .pixel, wheelCount: 2, wheel1: dy, wheel2: dx, wheel3: 0) {
            ev.location = point
            ev.setIntegerValueField(.eventSourceUserData, value: SkydiveProtocolConstants.syntheticEventMagic)
            ev.post(tap: .cghidEventTap)
        }
    }

    private func postUnicodeText(_ text: String) {
        let src = CGEventSource(stateID: .hidSystemState)
        for scalar in text.utf16 {
            var codeUnit = scalar
            if let down = CGEvent(keyboardEventSource: src, virtualKey: 0, keyDown: true) {
                down.keyboardSetUnicodeString(stringLength: 1, unicodeString: &codeUnit)
                down.setIntegerValueField(.eventSourceUserData, value: SkydiveProtocolConstants.syntheticEventMagic)
                down.post(tap: .cghidEventTap)
            }
            if let up = CGEvent(keyboardEventSource: src, virtualKey: 0, keyDown: false) {
                up.keyboardSetUnicodeString(stringLength: 1, unicodeString: &codeUnit)
                up.setIntegerValueField(.eventSourceUserData, value: SkydiveProtocolConstants.syntheticEventMagic)
                up.post(tap: .cghidEventTap)
            }
        }
    }

    private func postKey(code: CGKeyCode, keyDown: Bool, flags: CGEventFlags) {
        let src = CGEventSource(stateID: .hidSystemState)
        if let ev = CGEvent(keyboardEventSource: src, virtualKey: code, keyDown: keyDown) {
            ev.flags = flags
            ev.setIntegerValueField(.eventSourceUserData, value: SkydiveProtocolConstants.syntheticEventMagic)
            ev.post(tap: .cghidEventTap)
        }
    }

    private func postKeyCombo(_ combo: String) -> Bool {
        let parts = combo.split(separator: "+").map { $0.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() }
        guard let mainKey = parts.last, let keyCode = keyCodeLookup(mainKey) else {
            return false
        }
        var flags: CGEventFlags = []
        var modList: [String] = []
        for mod in parts.dropLast() {
            if let canonical = ModifierTracker.normalizeModifier(mod) {
                modList.append(canonical)
                switch canonical {
                case "cmd": flags.insert(.maskCommand)
                case "shift": flags.insert(.maskShift)
                case "ctrl": flags.insert(.maskControl)
                case "option": flags.insert(.maskAlternate)
                case "fn": flags.insert(.maskSecondaryFn)
                default: break
                }
            }
        }
        for mod in modList { modifierTracker.markModifierDown(mod) }
        postKey(code: keyCode, keyDown: true, flags: flags)
        postKey(code: keyCode, keyDown: false, flags: flags)
        for mod in modList { modifierTracker.markModifierUp(mod) }
        return true
    }

    private func keyCodeLookup(_ key: String) -> CGKeyCode? {
        switch key {
        case "return", "enter": return CGKeyCode(kVK_Return)
        case "tab": return CGKeyCode(kVK_Tab)
        case "space": return CGKeyCode(kVK_Space)
        case "delete", "backspace": return CGKeyCode(kVK_Delete)
        case "forwarddelete": return CGKeyCode(kVK_ForwardDelete)
        case "escape", "esc": return CGKeyCode(kVK_Escape)
        case "left": return CGKeyCode(kVK_LeftArrow)
        case "right": return CGKeyCode(kVK_RightArrow)
        case "up": return CGKeyCode(kVK_UpArrow)
        case "down": return CGKeyCode(kVK_DownArrow)
        case "a": return CGKeyCode(kVK_ANSI_A)
        case "b": return CGKeyCode(kVK_ANSI_B)
        case "c": return CGKeyCode(kVK_ANSI_C)
        case "d": return CGKeyCode(kVK_ANSI_D)
        case "e": return CGKeyCode(kVK_ANSI_E)
        case "f": return CGKeyCode(kVK_ANSI_F)
        case "g": return CGKeyCode(kVK_ANSI_G)
        case "h": return CGKeyCode(kVK_ANSI_H)
        case "i": return CGKeyCode(kVK_ANSI_I)
        case "j": return CGKeyCode(kVK_ANSI_J)
        case "k": return CGKeyCode(kVK_ANSI_K)
        case "l": return CGKeyCode(kVK_ANSI_L)
        case "m": return CGKeyCode(kVK_ANSI_M)
        case "n": return CGKeyCode(kVK_ANSI_N)
        case "o": return CGKeyCode(kVK_ANSI_O)
        case "p": return CGKeyCode(kVK_ANSI_P)
        case "q": return CGKeyCode(kVK_ANSI_Q)
        case "r": return CGKeyCode(kVK_ANSI_R)
        case "s": return CGKeyCode(kVK_ANSI_S)
        case "t": return CGKeyCode(kVK_ANSI_T)
        case "u": return CGKeyCode(kVK_ANSI_U)
        case "v": return CGKeyCode(kVK_ANSI_V)
        case "w": return CGKeyCode(kVK_ANSI_W)
        case "x": return CGKeyCode(kVK_ANSI_X)
        case "y": return CGKeyCode(kVK_ANSI_Y)
        case "z": return CGKeyCode(kVK_ANSI_Z)
        case "0": return CGKeyCode(kVK_ANSI_0)
        case "1": return CGKeyCode(kVK_ANSI_1)
        case "2": return CGKeyCode(kVK_ANSI_2)
        case "3": return CGKeyCode(kVK_ANSI_3)
        case "4": return CGKeyCode(kVK_ANSI_4)
        case "5": return CGKeyCode(kVK_ANSI_5)
        case "6": return CGKeyCode(kVK_ANSI_6)
        case "7": return CGKeyCode(kVK_ANSI_7)
        case "8": return CGKeyCode(kVK_ANSI_8)
        case "9": return CGKeyCode(kVK_ANSI_9)
        default: return nil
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
