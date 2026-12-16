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
    private var pressedAtPoint: CGPoint?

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

    public func markMouseDown(_ button: String, at point: CGPoint? = nil) {
        let normalized = button.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        lock.lock()
        heldMouseButtons.insert(normalized)
        if let point {
            pressedAtPoint = point
        }
        lock.unlock()
    }

    public func markMouseUp(_ button: String) {
        let normalized = button.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        lock.lock()
        heldMouseButtons.remove(normalized)
        if heldMouseButtons.isEmpty {
            pressedAtPoint = nil
        }
        lock.unlock()
    }

    public func snapshotHeld() -> [String] {
        lock.lock()
        defer { lock.unlock() }
        return (heldModifiers + heldMouseButtons.map { "mouse:\($0)" }).sorted()
    }

    @discardableResult
    public func releaseAllHeld(
        postEvents: Bool = true,
        cursorPoint: CGPoint = .zero,
        targetPID: pid_t? = nil
    ) -> [String] {
        lock.lock()
        let mods = Array(heldModifiers).sorted()
        let buttons = Array(heldMouseButtons).sorted()
        let releasePoint = pressedAtPoint ?? cursorPoint
        heldModifiers.removeAll()
        heldMouseButtons.removeAll()
        pressedAtPoint = nil
        lock.unlock()

        var released: [String] = []
        if postEvents {
            let source = CGEventSource(stateID: .privateState)
            source?.localEventsSuppressionInterval = 0
            for mod in mods {
                if let code = Self.keyCodeForModifier(mod),
                   let ev = CGEvent(keyboardEventSource: source, virtualKey: code, keyDown: false) {
                    ev.setIntegerValueField(.eventSourceUserData, value: SkydiveProtocolConstants.syntheticEventMagic)
                    if let pid = targetPID {
                        ev.postToPid(pid)
                    } else {
                        ev.post(tap: .cghidEventTap)
                    }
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
                // Safe drag-abort: move pointer back to where the button went down before releasing.
                if targetPID == nil,
                   let moveBack = CGEvent(mouseEventSource: source, mouseType: .mouseMoved, mouseCursorPosition: releasePoint, mouseButton: .left) {
                    moveBack.setIntegerValueField(.eventSourceUserData, value: SkydiveProtocolConstants.syntheticEventMagic)
                    moveBack.post(tap: .cghidEventTap)
                }
                if let ev = CGEvent(mouseEventSource: source, mouseType: type, mouseCursorPosition: releasePoint, mouseButton: cgButton) {
                    ev.setIntegerValueField(.eventSourceUserData, value: SkydiveProtocolConstants.syntheticEventMagic)
                    if let pid = targetPID {
                        ev.postToPid(pid)
                    } else {
                        ev.post(tap: .cghidEventTap)
                    }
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
        "say", "point", "circle", "arrow", "highlight", "box", "step", "label", "answer", "clear", "note", "done", "inspect",
    ]

    public static let actingVerbs: Set<String> = [
        "move", "click", "double", "drag", "scroll", "type", "press", "hold", "release", "wait", "open", "focus", "inspect",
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
                let normalized = normalizeComboForPolicy(raw)
                if backgroundBlockedCombos.contains(normalized) {
                    return "background_mode_global_shortcut_denied"
                }
            }
            return nil
        case .dryRun, .drive:
            return nil
        }
    }

    private static func normalizeComboForPolicy(_ raw: String) -> String {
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
        return (mods + keys).joined(separator: "+")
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
    private var recentMoves: [(time: TimeInterval, point: CGPoint)] = []
    private let pointerMoveTolerancePx: CGFloat = 12.0
    private let pointerMoveImmediatePx: CGFloat = 28.0
    private let pointerMoveWindowSeconds: TimeInterval = 0.25
    private let pointerMoveMinEvents: Int = 2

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

        let (mode, driving) = lock.withLock {
            (activeMode, isDrivingTurn)
        }
        guard mode == .drive && driving else { return }

        switch type {
        case .mouseMoved, .leftMouseDragged, .rightMouseDragged:
            let isDrag = (type == .leftMouseDragged || type == .rightMouseDragged)
            if evaluatePointerMove(at: event.location, isDrag: isDrag) {
                onUserTakeover?()
            }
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
    public let observed: [String: String]
    public let cropJpegBase64: String?

    public init(
        ok: Bool,
        error: String? = nil,
        nackReason: String? = nil,
        observed: [String: String] = [:],
        cropJpegBase64: String? = nil
    ) {
        self.ok = ok
        self.error = error
        self.nackReason = nackReason
        self.observed = observed
        self.cropJpegBase64 = cropJpegBase64
    }
}

public enum OpenTargetKind: Equatable, Sendable {
    case app(URL)
    case folder(URL)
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
    private let secureInputChecker: @Sendable () -> Bool
    private let ownPID: pid_t = ProcessInfo.processInfo.processIdentifier
    private weak var visuals: OverlayCommandVisuals?
    private var cropProvider: (@Sendable (CGRect) -> Data?)?

    private var currentCursor: CGPoint = CGPoint(x: 400, y: 400)
    private let stateLock = NSLock()
    private var cancelGeneration: UInt64 = 0
    private var lastTargetPID: pid_t?
    private var lastTargetBundleID: String?

    public init(
        privacyPolicy: PrivacyPolicy,
        frameFence: DisplayFrameFence,
        axBuilder: AXSnapshotBuilder,
        modifierTracker: ModifierTracker,
        inputTap: UserInputTap,
        visuals: OverlayCommandVisuals? = nil,
        frontmostBundleIDProvider: (@Sendable () -> String?)? = nil,
        secureInputChecker: @escaping @Sendable () -> Bool = { IsSecureEventInputEnabled() },
        cropProvider: (@Sendable (CGRect) -> Data?)? = nil
    ) {
        self.privacyPolicy = privacyPolicy
        self.frameFence = frameFence
        self.axBuilder = axBuilder
        self.modifierTracker = modifierTracker
        self.inputTap = inputTap
        self.visuals = visuals
        self.frontmostBundleIDProvider = frontmostBundleIDProvider ?? { Self.defaultFrontmostBundleID() }
        self.secureInputChecker = secureInputChecker
        self.cropProvider = cropProvider
    }

    public func setVisuals(_ visuals: OverlayCommandVisuals?) {
        self.visuals = visuals
    }

    public func setCropProvider(_ provider: (@Sendable (CGRect) -> Data?)?) {
        stateLock.withLock { cropProvider = provider }
    }

    public func setBoundTarget(bundleID: String?, pid: pid_t? = nil) {
        stateLock.withLock {
            if let bundleID, !bundleID.isEmpty {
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

    @discardableResult
    public func cancelCurrentExecution() -> UInt64 {
        stateLock.withLock {
            cancelGeneration &+= 1
            return cancelGeneration
        }
    }

    private func isCancelled(_ expectedGeneration: UInt64) -> Bool {
        stateLock.withLock { cancelGeneration != expectedGeneration }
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

        if let tb = payload.targetBundleId, !tb.isEmpty {
            stateLock.withLock { lastTargetBundleID = tb }
        }

        let frontBundle = frontmostBundleIDProvider()
        let fenceSnapshot = frameFence.currentSnapshot()
        var lastOutcome = CommandExecutionOutcome(ok: true)

        for cmd in payload.cmds {
            if isCancelled(activeGen) {
                return CommandExecutionOutcome(ok: false, error: "cancelled")
            }
            if let policyError = ModePolicy.validate(mode: payload.mode, command: cmd) {
                return CommandExecutionOutcome(ok: false, error: policyError)
            }

            let verb = cmd.verb.lowercased()
            if ModePolicy.actingVerbs.contains(verb) {
                let effectiveBundle = payload.mode == .background
                    ? (payload.targetBundleId ?? frontBundle)
                    : frontBundle
                if case .suppressed(let reason) = privacyPolicy.evaluate(
                    frontmostBundleID: effectiveBundle,
                    secureInputChecker: secureInputChecker
                ) {
                    return CommandExecutionOutcome(ok: false, error: reason.rawValue, nackReason: reason.rawValue)
                }
            }

            let stepResult = executeSingle(
                cmd,
                mode: payload.mode,
                targetBundleId: payload.targetBundleId,
                snapshot: fenceSnapshot,
                generation: activeGen
            )
            if !stepResult.ok {
                return stepResult
            }
            lastOutcome = stepResult
        }

        return lastOutcome
    }

    private func executeSingle(
        _ cmd: ComputerCommand,
        mode: SkydiveMode,
        targetBundleId: String?,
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
            return CommandExecutionOutcome(ok: true, observed: ["via": "wait"])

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
            let resolved = resolveOpenTarget(appName)
            if resolved.isProtected {
                return CommandExecutionOutcome(ok: false, error: "protected_app", nackReason: "protected_app")
            }
            guard mode != .dryRun else {
                return CommandExecutionOutcome(ok: true, observed: ["via": "dry-run"])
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
            return CommandExecutionOutcome(ok: true, observed: ["via": "workspace", "open": resolved.bundleID ?? appName])

        case "move":
            guard let pt = resolvePoint(cmd: cmd, snapshot: snapshot) else {
                return CommandExecutionOutcome(ok: false, error: "missing_target_point")
            }
            currentCursor = pt
            visuals?.animateCursorMove(to: pt, duration: 0.16)
            if mode == .dryRun {
                return CommandExecutionOutcome(ok: true, observed: ["via": "dry-run"])
            }
            if mode == .background {
                guard let pid = resolveBackgroundPID(at: pt, preferredBundleID: targetBundleId) else {
                    return CommandExecutionOutcome(ok: false, error: "no_target_app")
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
                    currentCursor = pt
                    visuals?.animateCursorMove(to: pt, duration: 0.16)
                    visuals?.animateCursorClick(at: pt)
                }
                if mode == .dryRun {
                    return CommandExecutionOutcome(ok: true, observed: ["via": "dry-run"])
                }
                if mode == .drive {
                    switch axBuilder.validateElementTarget(tableId: elRef.tableId, index: elRef.index) {
                    case .success(let validated):
                        if let clickPt = validated.center ?? pt {
                            return performCoordinateClick(at: clickPt, button: button, clickCount: clickCount, mode: mode, targetBundleId: targetBundleId, preferredPID: validated.pid)
                        }
                    case .failure(let err):
                        return mapAXError(err)
                    }
                }
                if clickCount == 1 && button == "left" {
                    switch axBuilder.performPress(tableId: elRef.tableId, index: elRef.index) {
                    case .success:
                        if let elInfo {
                            setBoundTarget(bundleID: elInfo.bundleID, pid: elInfo.pid)
                        }
                        return CommandExecutionOutcome(ok: true, observed: ["via": "ax-press"])
                    case .failure(.protectedApp):
                        return CommandExecutionOutcome(ok: false, error: "protected_app", nackReason: "protected_app")
                    case .failure(.accessibilityDenied):
                        return CommandExecutionOutcome(ok: false, error: "tcc_denied", nackReason: "tcc_denied")
                    case .failure(.staleTarget(let reason)):
                        return CommandExecutionOutcome(ok: false, error: "stale_target:\(reason)")
                    case .failure:
                        break // Fall through to coordinate click at element center.
                    }
                }
                guard let clickPt = pt else {
                    return CommandExecutionOutcome(ok: false, error: "unknown_element_ref")
                }
                return performCoordinateClick(at: clickPt, button: button, clickCount: clickCount, mode: mode, targetBundleId: targetBundleId, preferredPID: elInfo?.pid)
            }

            guard let pt = resolvePoint(cmd: cmd, snapshot: snapshot) else {
                return CommandExecutionOutcome(ok: false, error: "missing_target_point")
            }
            currentCursor = pt
            visuals?.animateCursorMove(to: pt, duration: 0.16)
            visuals?.animateCursorClick(at: pt)
            if mode == .dryRun {
                return CommandExecutionOutcome(ok: true, observed: ["via": "dry-run"])
            }
            return performCoordinateClick(at: pt, button: button, clickCount: clickCount, mode: mode, targetBundleId: targetBundleId, preferredPID: nil)

        case "drag":
            guard let start = resolvePoint(cmd: cmd, snapshot: snapshot, argOffset: 0),
                  let end = resolveEndPoint(cmd: cmd, snapshot: snapshot) else {
                return CommandExecutionOutcome(ok: false, error: "missing_drag_points")
            }
            currentCursor = end
            visuals?.animateCursorMove(to: start, duration: 0.14)
            visuals?.animateCursorMove(to: end, duration: 0.28)
            if mode == .dryRun {
                return CommandExecutionOutcome(ok: true, observed: ["via": "dry-run"])
            }
            guard AXIsProcessTrusted() else {
                return CommandExecutionOutcome(ok: false, error: "tcc_denied", nackReason: "tcc_denied")
            }
            let targetPID: pid_t?
            if mode == .background {
                guard let pid = resolveBackgroundPID(at: start, preferredBundleID: targetBundleId) else {
                    return CommandExecutionOutcome(ok: false, error: "no_target_app")
                }
                if isPIDProtected(pid) {
                    return CommandExecutionOutcome(ok: false, error: "protected_app", nackReason: "protected_app")
                }
                targetPID = pid
            } else {
                targetPID = nil
            }
            let dragCompleted = postMouseDrag(from: start, to: end, generation: generation, targetPID: targetPID)
            return dragCompleted
                ? CommandExecutionOutcome(ok: true, observed: ["via": targetPID == nil ? "hid-events" : "pid-events"])
                : CommandExecutionOutcome(ok: false, error: "cancelled")

        case "scroll":
            guard let pt = resolvePoint(cmd: cmd, snapshot: snapshot) else {
                return CommandExecutionOutcome(ok: false, error: "missing_scroll_point")
            }
            let dx = Int32(cmd.args.count >= 3 ? (cmd.args[2].intValue ?? 0) : 0)
            let dy = Int32(cmd.args.count >= 4 ? (cmd.args[3].intValue ?? 0) : 0)
            visuals?.animateCursorMove(to: pt, duration: 0.10)
            if mode == .dryRun {
                return CommandExecutionOutcome(ok: true, observed: ["via": "dry-run"])
            }
            guard AXIsProcessTrusted() else {
                return CommandExecutionOutcome(ok: false, error: "tcc_denied", nackReason: "tcc_denied")
            }
            if mode == .background {
                guard let pid = resolveBackgroundPID(at: pt, preferredBundleID: targetBundleId) else {
                    return CommandExecutionOutcome(ok: false, error: "no_target_app")
                }
                if isPIDProtected(pid) {
                    return CommandExecutionOutcome(ok: false, error: "protected_app", nackReason: "protected_app")
                }
                postScroll(at: pt, dx: dx, dy: dy, targetPID: pid)
                return CommandExecutionOutcome(ok: true, observed: ["via": "pid-events", "pid": String(pid)])
            }
            postScroll(at: pt, dx: dx, dy: dy, targetPID: nil)
            return CommandExecutionOutcome(ok: true, observed: ["via": "hid-events"])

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
                if mode == .drive {
                    switch axBuilder.validateElementTarget(tableId: elRef.tableId, index: elRef.index) {
                    case .success(let validated):
                        if let clickPt = validated.center {
                            return performCoordinateClick(at: clickPt, button: "left", clickCount: 1, mode: mode, targetBundleId: targetBundleId, preferredPID: validated.pid)
                        }
                    case .failure(let err):
                        return mapAXError(err)
                    }
                }
                switch axBuilder.performPress(tableId: elRef.tableId, index: elRef.index) {
                case .success:
                    if let elInfo {
                        setBoundTarget(bundleID: elInfo.bundleID, pid: elInfo.pid)
                    }
                    return CommandExecutionOutcome(ok: true, observed: ["via": "ax-press"])
                case .failure(.actionUnsupported), .failure(.axFailure):
                    // Fallback to center click on non-AXPress controls (preserves background isolation via postToPid).
                    if let pt = elInfo?.center {
                        return performCoordinateClick(at: pt, button: "left", clickCount: 1, mode: mode, targetBundleId: targetBundleId, preferredPID: elInfo?.pid)
                    }
                    return CommandExecutionOutcome(ok: false, error: "ax_action_unsupported_AXPress")
                case .failure(let err):
                    return mapAXError(err)
                }
            }
            if mode == .dryRun {
                return CommandExecutionOutcome(ok: true, observed: ["via": "dry-run"])
            }
            guard AXIsProcessTrusted() else {
                return CommandExecutionOutcome(ok: false, error: "tcc_denied", nackReason: "tcc_denied")
            }
            guard let combo = cmd.args.first?.stringValue, !combo.isEmpty else {
                return CommandExecutionOutcome(ok: false, error: "missing_key_combo")
            }
            if mode == .background {
                guard let pid = resolveBackgroundPID(at: nil, preferredBundleID: targetBundleId) else {
                    return CommandExecutionOutcome(ok: false, error: "no_target_app")
                }
                if isPIDProtected(pid) {
                    return CommandExecutionOutcome(ok: false, error: "protected_app", nackReason: "protected_app")
                }
                switch axBuilder.performAXKeyCombo(pid: pid, combo: combo) {
                case .handled(let via):
                    return CommandExecutionOutcome(ok: true, observed: ["via": via, "pid": String(pid)])
                case .secureElement:
                    return CommandExecutionOutcome(ok: false, error: "secure_input", nackReason: "secure_input")
                case .unsupported:
                    break
                }
                return postKeyCombo(combo, targetPID: pid)
                    ? CommandExecutionOutcome(ok: true, observed: ["via": "pid-events", "pid": String(pid)])
                    : CommandExecutionOutcome(ok: false, error: "unknown_key_combo")
            }
            return postKeyCombo(combo, targetPID: nil)
                ? CommandExecutionOutcome(ok: true, observed: ["via": "hid-events"])
                : CommandExecutionOutcome(ok: false, error: "unknown_key_combo")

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
                switch axBuilder.performType(tableId: elRef.tableId, index: elRef.index, text: text) {
                case .success:
                    if let elInfo {
                        setBoundTarget(bundleID: elInfo.bundleID, pid: elInfo.pid)
                    }
                    return CommandExecutionOutcome(ok: true, observed: ["via": "ax-insert"])
                case .failure(.protectedApp):
                    return CommandExecutionOutcome(ok: false, error: "protected_app", nackReason: "protected_app")
                case .failure(.accessibilityDenied):
                    return CommandExecutionOutcome(ok: false, error: "tcc_denied", nackReason: "tcc_denied")
                case .failure(.staleTarget(let reason)):
                    return CommandExecutionOutcome(ok: false, error: "stale_target:\(reason)")
                case .failure:
                    // Fallback: click element center (via pid-events in background or HID in drive) then type.
                    if let pt = elInfo?.center {
                        let clickRes = performCoordinateClick(at: pt, button: "left", clickCount: 1, mode: mode, targetBundleId: targetBundleId, preferredPID: elInfo?.pid)
                        guard clickRes.ok else { return clickRes }
                        Thread.sleep(forTimeInterval: 0.04)
                        let targetPID = mode == .background ? (elInfo?.pid ?? resolveBackgroundPID(at: pt, preferredBundleID: targetBundleId)) : nil
                        postUnicodeText(text, targetPID: targetPID)
                        return CommandExecutionOutcome(ok: true, observed: ["via": targetPID == nil ? "hid-events" : "pid-events"])
                    }
                    return CommandExecutionOutcome(ok: false, error: "ax_type_failed")
                }
            }
            if mode == .dryRun {
                return CommandExecutionOutcome(ok: true, observed: ["via": "dry-run"])
            }
            guard AXIsProcessTrusted() else {
                return CommandExecutionOutcome(ok: false, error: "tcc_denied", nackReason: "tcc_denied")
            }
            let text = cmd.args.first?.stringValue ?? ""
            if mode == .background {
                guard let pid = resolveBackgroundPID(at: nil, preferredBundleID: targetBundleId) else {
                    return CommandExecutionOutcome(ok: false, error: "no_target_app")
                }
                if isPIDProtected(pid) {
                    return CommandExecutionOutcome(ok: false, error: "protected_app", nackReason: "protected_app")
                }
                switch axBuilder.performAXTypeFocused(pid: pid, text: text) {
                case .handled(let via):
                    return CommandExecutionOutcome(ok: true, observed: ["via": via, "pid": String(pid)])
                case .secureElement:
                    return CommandExecutionOutcome(ok: false, error: "secure_input", nackReason: "secure_input")
                case .unsupported:
                    break
                }
                postUnicodeText(text, targetPID: pid)
                return CommandExecutionOutcome(ok: true, observed: ["via": "pid-events", "pid": String(pid)])
            }
            postUnicodeText(text, targetPID: nil)
            return CommandExecutionOutcome(ok: true, observed: ["via": "hid-events"])

        case "focus":
            guard let elRef = cmd.element else {
                return CommandExecutionOutcome(ok: false, error: "missing_element_ref")
            }
            if mode == .dryRun {
                return CommandExecutionOutcome(ok: true, observed: ["via": "dry-run"])
            }
            let elInfo = axBuilder.elementTargetInfo(tableId: elRef.tableId, index: elRef.index)
            switch axBuilder.performFocus(tableId: elRef.tableId, index: elRef.index, activateApp: mode == .drive) {
            case .success:
                if let elInfo {
                    setBoundTarget(bundleID: elInfo.bundleID, pid: elInfo.pid)
                }
                return CommandExecutionOutcome(ok: true, observed: ["via": "ax-focus"])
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
                guard let pid = resolveBackgroundPID(at: nil, preferredBundleID: targetBundleId) else {
                    return CommandExecutionOutcome(ok: false, error: "no_target_app")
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
                postMouseButton(down: true, at: currentCursor, button: btn, targetPID: targetPID)
                return CommandExecutionOutcome(ok: true, observed: ["via": targetPID == nil ? "hid-events" : "pid-events"])
            }
            if let canonical = ModifierTracker.normalizeModifier(key),
               let code = ModifierTracker.keyCodeForModifier(canonical) {
                modifierTracker.markModifierDown(canonical)
                postKey(code: code, keyDown: true, flags: [], targetPID: targetPID)
                return CommandExecutionOutcome(ok: true, observed: ["via": targetPID == nil ? "hid-events" : "pid-events"])
            }
            return CommandExecutionOutcome(ok: false, error: "unsupported_hold_key")

        case "release":
            if mode == .dryRun { return CommandExecutionOutcome(ok: true, observed: ["via": "dry-run"]) }
            guard let key = cmd.args.first?.stringValue else {
                return CommandExecutionOutcome(ok: false, error: "missing_key")
            }
            let targetPID: pid_t?
            if mode == .background {
                let resolvedPID = resolveBackgroundPID(at: nil, preferredBundleID: targetBundleId)
                if key.lowercased() == "all" {
                    if let pid = resolvedPID, isPIDProtected(pid) {
                        _ = modifierTracker.releaseAllHeld(postEvents: false)
                        return CommandExecutionOutcome(ok: false, error: "protected_app", nackReason: "protected_app")
                    }
                    _ = modifierTracker.releaseAllHeld(
                        postEvents: resolvedPID != nil && AXIsProcessTrusted(),
                        cursorPoint: currentCursor,
                        targetPID: resolvedPID
                    )
                    return CommandExecutionOutcome(ok: true, observed: ["via": "release_all"])
                }
                guard let pid = resolvedPID else {
                    return CommandExecutionOutcome(ok: false, error: "no_target_app")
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
            if key.lowercased() == "all" {
                _ = modifierTracker.releaseAllHeld(postEvents: true, cursorPoint: currentCursor, targetPID: nil)
                return CommandExecutionOutcome(ok: true, observed: ["via": "release_all"])
            }
            if key.lowercased() == "mouse" {
                let btn = (cmd.args.count >= 2 ? cmd.args[1].stringValue : nil) ?? "left"
                postMouseButton(down: false, at: currentCursor, button: btn, targetPID: targetPID)
                return CommandExecutionOutcome(ok: true, observed: ["via": targetPID == nil ? "hid-events" : "pid-events"])
            }
            if let canonical = ModifierTracker.normalizeModifier(key),
               let code = ModifierTracker.keyCodeForModifier(canonical) {
                modifierTracker.markModifierUp(canonical)
                postKey(code: code, keyDown: false, flags: [], targetPID: targetPID)
                return CommandExecutionOutcome(ok: true, observed: ["via": targetPID == nil ? "hid-events" : "pid-events"])
            }
            return CommandExecutionOutcome(ok: false, error: "unsupported_release_key")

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
        preferredPID: pid_t?
    ) -> CommandExecutionOutcome {
        guard AXIsProcessTrusted() else {
            return CommandExecutionOutcome(ok: false, error: "tcc_denied", nackReason: "tcc_denied")
        }
        if mode == .background {
            guard let pid = preferredPID ?? resolveBackgroundPID(at: pt, preferredBundleID: targetBundleId) else {
                return CommandExecutionOutcome(ok: false, error: "no_target_app")
            }
            if isPIDProtected(pid) {
                return CommandExecutionOutcome(ok: false, error: "protected_app", nackReason: "protected_app")
            }
            stateLock.withLock { lastTargetPID = pid }
            if button == "left" && clickCount == 1 {
                switch axBuilder.performAXClick(pid: pid, at: pt) {
                case .handled(let via):
                    return CommandExecutionOutcome(ok: true, observed: ["via": via, "pid": String(pid)])
                case .secureElement:
                    return CommandExecutionOutcome(ok: false, error: "secure_input", nackReason: "secure_input")
                case .unsupported:
                    break
                }
            }
            postMouseClick(at: pt, button: button, clickCount: clickCount, targetPID: pid)
            return CommandExecutionOutcome(ok: true, observed: ["via": "pid-events", "pid": String(pid)])
        }
        postMouseClick(at: pt, button: button, clickCount: clickCount, targetPID: nil)
        return CommandExecutionOutcome(ok: true, observed: ["via": "hid-events"])
    }

    private func resolveBackgroundPID(at point: CGPoint?, preferredBundleID: String?) -> pid_t? {
        if let bid = preferredBundleID, !bid.isEmpty, let pid = runningPIDForNameOrBundle(bid) {
            stateLock.withLock {
                lastTargetPID = pid
                lastTargetBundleID = bid
            }
            return pid
        }
        if let p = point, let pid = windowOwnerPID(at: p) {
            stateLock.withLock { lastTargetPID = pid }
            return pid
        }
        let (cachedPID, cachedBid) = stateLock.withLock { (lastTargetPID, lastTargetBundleID) }
        if let cachedPID, let app = NSRunningApplication(processIdentifier: cachedPID), !app.isTerminated {
            return cachedPID
        }
        if let cachedBid, let pid = runningPIDForNameOrBundle(cachedBid) {
            stateLock.withLock { lastTargetPID = pid }
            return pid
        }
        return nil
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

    private func mapAXError(_ err: AXExecutionError) -> CommandExecutionOutcome {
        switch err {
        case .accessibilityDenied:
            return CommandExecutionOutcome(ok: false, error: "tcc_denied", nackReason: "tcc_denied")
        case .protectedApp:
            return CommandExecutionOutcome(ok: false, error: "protected_app", nackReason: "protected_app")
        case .unknownElementRef:
            return CommandExecutionOutcome(ok: false, error: "unknown_element_ref")
        case .staleTarget(let reason):
            return CommandExecutionOutcome(ok: false, error: "stale_target:\(reason)")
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

    public func resolveOpenTarget(_ value: String) -> (url: URL?, bundleID: String?, isProtected: Bool, kind: OpenTargetKind?) {
        let trimmed = value.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else {
            return (nil, nil, false, nil)
        }
        if privacyPolicy.isProtectedBundleID(trimmed) || privacyPolicy.isProtectedAppName(trimmed) {
            return (nil, nil, true, nil)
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
                modifierTracker.markMouseDown(button, at: point)
            } else {
                modifierTracker.markMouseUp(button)
            }
            deliver(ev, to: targetPID, at: point)
        }
    }

    private func postMouseClick(at point: CGPoint, button: String, clickCount: Int, targetPID: pid_t?) {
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
            usleep(8_000)
        }

        for clickIdx in 1...max(1, clickCount) {
            if let down = CGEvent(mouseEventSource: src, mouseType: downType, mouseCursorPosition: point, mouseButton: cgBtn) {
                down.setIntegerValueField(.mouseEventClickState, value: Int64(clickIdx))
                modifierTracker.markMouseDown(button, at: point)
                deliver(down, to: targetPID, at: point)
            }
            usleep(12_000)
            if let up = CGEvent(mouseEventSource: src, mouseType: upType, mouseCursorPosition: point, mouseButton: cgBtn) {
                up.setIntegerValueField(.mouseEventClickState, value: Int64(clickIdx))
                deliver(up, to: targetPID, at: point)
                modifierTracker.markMouseUp(button)
            }
            if clickIdx < clickCount {
                usleep(28_000)
            }
        }
    }

    private func postMouseDrag(from start: CGPoint, to end: CGPoint, generation: UInt64, targetPID: pid_t?) -> Bool {
        let src = makeEventSource()
        if targetPID == nil {
            inputTap.noteSyntheticCursor(start)
        }
        if let move = CGEvent(mouseEventSource: src, mouseType: .mouseMoved, mouseCursorPosition: start, mouseButton: .left) {
            deliver(move, to: targetPID, at: start)
            usleep(10_000)
        }
        if let down = CGEvent(mouseEventSource: src, mouseType: .leftMouseDown, mouseCursorPosition: start, mouseButton: .left) {
            modifierTracker.markMouseDown("left", at: start)
            deliver(down, to: targetPID, at: start)
        }
        let steps = 14
        for i in 1...steps {
            if isCancelled(generation) {
                // Safe drag-abort: return to start before releasing.
                if let moveBack = CGEvent(mouseEventSource: src, mouseType: .leftMouseDragged, mouseCursorPosition: start, mouseButton: .left) {
                    deliver(moveBack, to: targetPID, at: start)
                }
                if let up = CGEvent(mouseEventSource: src, mouseType: .leftMouseUp, mouseCursorPosition: start, mouseButton: .left) {
                    deliver(up, to: targetPID, at: start)
                }
                modifierTracker.markMouseUp("left")
                return false
            }
            let t = CGFloat(i) / CGFloat(steps)
            let p = CGPoint(x: start.x + (end.x - start.x) * t, y: start.y + (end.y - start.y) * t)
            if targetPID == nil {
                inputTap.noteSyntheticCursor(p)
            }
            if let drag = CGEvent(mouseEventSource: src, mouseType: .leftMouseDragged, mouseCursorPosition: p, mouseButton: .left) {
                deliver(drag, to: targetPID, at: p)
            }
            Thread.sleep(forTimeInterval: 0.012)
        }
        if targetPID == nil {
            inputTap.noteSyntheticCursor(end)
        }
        if let up = CGEvent(mouseEventSource: src, mouseType: .leftMouseUp, mouseCursorPosition: end, mouseButton: .left) {
            deliver(up, to: targetPID, at: end)
            modifierTracker.markMouseUp("left")
        }
        return true
    }

    private func postScroll(at point: CGPoint, dx: Int32, dy: Int32, targetPID: pid_t?) {
        if targetPID == nil {
            inputTap.noteSyntheticCursor(point)
        }
        let src = makeEventSource()
        if targetPID == nil,
           let move = CGEvent(mouseEventSource: src, mouseType: .mouseMoved, mouseCursorPosition: point, mouseButton: .left) {
            deliver(move, to: nil, at: point)
            usleep(10_000)
        }

        // Prompt & DSL convention: DY > 0 scrolls down, DY < 0 scrolls up.
        // macOS Quartz positive wheel1 scrolls UP, so negate dy and dx.
        let totalY = -Int(dy)
        let totalX = -Int(dx)
        let maxStep = 120
        let chunks = max(1, max(abs(totalY), abs(totalX)) / maxStep + (max(abs(totalY), abs(totalX)) % maxStep == 0 ? 0 : 1))
        var remY = totalY
        var remX = totalX

        for i in 0..<chunks {
            let remainingChunks = chunks - i
            let stepY = Int32(remY / remainingChunks)
            let stepX = Int32(remX / remainingChunks)
            remY -= Int(stepY)
            remX -= Int(stepX)
            if let ev = CGEvent(scrollWheelEvent2Source: src, units: .pixel, wheelCount: 2, wheel1: stepY, wheel2: stepX, wheel3: 0) {
                ev.location = point
                deliver(ev, to: targetPID, at: point)
            }
            if i + 1 < chunks {
                usleep(10_000)
            }
        }
    }

    private func postUnicodeText(_ text: String, targetPID: pid_t?) {
        let src = makeEventSource()
        for ch in text {
            if ch == "\n" || ch == "\r" {
                postKey(code: CGKeyCode(kVK_Return), keyDown: true, flags: [], targetPID: targetPID)
                usleep(6_000)
                postKey(code: CGKeyCode(kVK_Return), keyDown: false, flags: [], targetPID: targetPID)
                usleep(8_000)
                continue
            }
            if ch == "\t" {
                postKey(code: CGKeyCode(kVK_Tab), keyDown: true, flags: [], targetPID: targetPID)
                usleep(6_000)
                postKey(code: CGKeyCode(kVK_Tab), keyDown: false, flags: [], targetPID: targetPID)
                usleep(8_000)
                continue
            }
            let units = Array(String(ch).utf16)
            if let down = CGEvent(keyboardEventSource: src, virtualKey: 0, keyDown: true) {
                units.withUnsafeBufferPointer { buf in
                    down.keyboardSetUnicodeString(stringLength: buf.count, unicodeString: buf.baseAddress)
                }
                deliver(down, to: targetPID)
            }
            if let up = CGEvent(keyboardEventSource: src, virtualKey: 0, keyDown: false) {
                units.withUnsafeBufferPointer { buf in
                    up.keyboardSetUnicodeString(stringLength: buf.count, unicodeString: buf.baseAddress)
                }
                deliver(up, to: targetPID)
            }
            usleep(4_000)
        }
    }

    private func postKey(code: CGKeyCode, keyDown: Bool, flags: CGEventFlags, targetPID: pid_t?) {
        let src = makeEventSource()
        if let ev = CGEvent(keyboardEventSource: src, virtualKey: code, keyDown: keyDown) {
            ev.flags = flags
            deliver(ev, to: targetPID)
        }
    }

    private func postKeyCombo(_ combo: String, targetPID: pid_t?) -> Bool {
        let parts = combo.split(separator: "+").map { $0.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() }
        guard let mainKey = parts.last, let resolved = keyStrokeLookup(mainKey) else {
            return false
        }
        var flags: CGEventFlags = resolved.extraFlags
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
        for mod in modList {
            modifierTracker.markModifierDown(mod)
            if let modCode = ModifierTracker.keyCodeForModifier(mod) {
                postKey(code: modCode, keyDown: true, flags: flags, targetPID: targetPID)
            }
        }
        postKey(code: resolved.code, keyDown: true, flags: flags, targetPID: targetPID)
        usleep(10_000)
        postKey(code: resolved.code, keyDown: false, flags: flags, targetPID: targetPID)
        for mod in modList.reversed() {
            if let modCode = ModifierTracker.keyCodeForModifier(mod) {
                postKey(code: modCode, keyDown: false, flags: [], targetPID: targetPID)
            }
            modifierTracker.markModifierUp(mod)
        }
        return true
    }

    private func keyStrokeLookup(_ key: String) -> (code: CGKeyCode, extraFlags: CGEventFlags)? {
        switch key {
        case "return", "enter": return (CGKeyCode(kVK_Return), [])
        case "tab": return (CGKeyCode(kVK_Tab), [])
        case "space": return (CGKeyCode(kVK_Space), [])
        case "delete", "backspace": return (CGKeyCode(kVK_Delete), [])
        case "forwarddelete", "del": return (CGKeyCode(kVK_ForwardDelete), [])
        case "escape", "esc": return (CGKeyCode(kVK_Escape), [])
        case "left", "leftarrow": return (CGKeyCode(kVK_LeftArrow), [])
        case "right", "rightarrow": return (CGKeyCode(kVK_RightArrow), [])
        case "up", "uparrow": return (CGKeyCode(kVK_UpArrow), [])
        case "down", "downarrow": return (CGKeyCode(kVK_DownArrow), [])
        case "home": return (CGKeyCode(kVK_Home), [])
        case "end": return (CGKeyCode(kVK_End), [])
        case "pageup", "pgup": return (CGKeyCode(kVK_PageUp), [])
        case "pagedown", "pgdn": return (CGKeyCode(kVK_PageDown), [])
        case "f1": return (CGKeyCode(kVK_F1), [])
        case "f2": return (CGKeyCode(kVK_F2), [])
        case "f3": return (CGKeyCode(kVK_F3), [])
        case "f4": return (CGKeyCode(kVK_F4), [])
        case "f5": return (CGKeyCode(kVK_F5), [])
        case "f6": return (CGKeyCode(kVK_F6), [])
        case "f7": return (CGKeyCode(kVK_F7), [])
        case "f8": return (CGKeyCode(kVK_F8), [])
        case "f9": return (CGKeyCode(kVK_F9), [])
        case "f10": return (CGKeyCode(kVK_F10), [])
        case "f11": return (CGKeyCode(kVK_F11), [])
        case "f12": return (CGKeyCode(kVK_F12), [])
        case "-", "minus": return (CGKeyCode(kVK_ANSI_Minus), [])
        case "_", "underscore": return (CGKeyCode(kVK_ANSI_Minus), .maskShift)
        case "=", "equal", "equals": return (CGKeyCode(kVK_ANSI_Equal), [])
        case "+", "plus": return (CGKeyCode(kVK_ANSI_Equal), .maskShift)
        case "[", "leftbracket": return (CGKeyCode(kVK_ANSI_LeftBracket), [])
        case "]", "rightbracket": return (CGKeyCode(kVK_ANSI_RightBracket), [])
        case "\\", "backslash": return (CGKeyCode(kVK_ANSI_Backslash), [])
        case ";", "semicolon": return (CGKeyCode(kVK_ANSI_Semicolon), [])
        case "'", "quote": return (CGKeyCode(kVK_ANSI_Quote), [])
        case ",", "comma": return (CGKeyCode(kVK_ANSI_Comma), [])
        case ".", "period": return (CGKeyCode(kVK_ANSI_Period), [])
        case "/", "slash": return (CGKeyCode(kVK_ANSI_Slash), [])
        case "`", "grave", "backtick": return (CGKeyCode(kVK_ANSI_Grave), [])
        case "a": return (CGKeyCode(kVK_ANSI_A), [])
        case "b": return (CGKeyCode(kVK_ANSI_B), [])
        case "c": return (CGKeyCode(kVK_ANSI_C), [])
        case "d": return (CGKeyCode(kVK_ANSI_D), [])
        case "e": return (CGKeyCode(kVK_ANSI_E), [])
        case "f": return (CGKeyCode(kVK_ANSI_F), [])
        case "g": return (CGKeyCode(kVK_ANSI_G), [])
        case "h": return (CGKeyCode(kVK_ANSI_H), [])
        case "i": return (CGKeyCode(kVK_ANSI_I), [])
        case "j": return (CGKeyCode(kVK_ANSI_J), [])
        case "k": return (CGKeyCode(kVK_ANSI_K), [])
        case "l": return (CGKeyCode(kVK_ANSI_L), [])
        case "m": return (CGKeyCode(kVK_ANSI_M), [])
        case "n": return (CGKeyCode(kVK_ANSI_N), [])
        case "o": return (CGKeyCode(kVK_ANSI_O), [])
        case "p": return (CGKeyCode(kVK_ANSI_P), [])
        case "q": return (CGKeyCode(kVK_ANSI_Q), [])
        case "r": return (CGKeyCode(kVK_ANSI_R), [])
        case "s": return (CGKeyCode(kVK_ANSI_S), [])
        case "t": return (CGKeyCode(kVK_ANSI_T), [])
        case "u": return (CGKeyCode(kVK_ANSI_U), [])
        case "v": return (CGKeyCode(kVK_ANSI_V), [])
        case "w": return (CGKeyCode(kVK_ANSI_W), [])
        case "x": return (CGKeyCode(kVK_ANSI_X), [])
        case "y": return (CGKeyCode(kVK_ANSI_Y), [])
        case "z": return (CGKeyCode(kVK_ANSI_Z), [])
        case "0": return (CGKeyCode(kVK_ANSI_0), [])
        case "1": return (CGKeyCode(kVK_ANSI_1), [])
        case "2": return (CGKeyCode(kVK_ANSI_2), [])
        case "3": return (CGKeyCode(kVK_ANSI_3), [])
        case "4": return (CGKeyCode(kVK_ANSI_4), [])
        case "5": return (CGKeyCode(kVK_ANSI_5), [])
        case "6": return (CGKeyCode(kVK_ANSI_6), [])
        case "7": return (CGKeyCode(kVK_ANSI_7), [])
        case "8": return (CGKeyCode(kVK_ANSI_8), [])
        case "9": return (CGKeyCode(kVK_ANSI_9), [])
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
