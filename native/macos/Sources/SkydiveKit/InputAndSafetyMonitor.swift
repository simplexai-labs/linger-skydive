import AppKit
import Carbon
import CoreGraphics
import Darwin
import Foundation

public enum EscapeAction: Equatable, Sendable {
    case none
    case singleEscapeInterrupt
    case doubleEscapeKillswitch
}

public final class EscKillswitchDetector: @unchecked Sendable {
    public static let defaultWindowSeconds: TimeInterval = 0.45
    private let windowSeconds: TimeInterval
    private let lock = NSLock()
    private var lastEscapeAt: TimeInterval?

    public init(windowSeconds: TimeInterval = EscKillswitchDetector.defaultWindowSeconds) {
        self.windowSeconds = windowSeconds
    }

    public func reset() {
        lock.lock()
        lastEscapeAt = nil
        lock.unlock()
    }

    public func recordEscape(
        at timestamp: TimeInterval,
        ttsSpeaking: Bool,
        taskActive: Bool = false,
        engaged: Bool = true
    ) -> EscapeAction {
        lock.lock()
        defer { lock.unlock() }
        guard timestamp.isFinite else { return .none }
        let isEngaged = engaged || ttsSpeaking || taskActive
        guard isEngaged else {
            lastEscapeAt = nil
            return .none
        }
        if let prev = lastEscapeAt, timestamp <= prev { return .none }
        if let prev = lastEscapeAt, (timestamp - prev) <= windowSeconds {
            lastEscapeAt = nil
            return .doubleEscapeKillswitch
        }
        lastEscapeAt = timestamp
        return (ttsSpeaking || taskActive) ? .singleEscapeInterrupt : .none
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

/// Physical activity sets deadlines. The next action determines which apply.
public final class ChannelQuietTracker: @unchecked Sendable {
    public static let defaultPointerMs: Double = 0
    public static let defaultKeyboardMs: Double = 0
    public static let defaultClickMs: Double = 0

    private let lock = NSLock()
    private var quietPeriodMs: [InputChannel: Double]
    private var deadlines: [InputChannel: Double] = [:]
    private var pressedButtons: Set<Int64> = []
    private var pressedKeys: Set<CGKeyCode> = []
    private var hasModifier = false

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
        lock.withLock { recordLocked(channel, nowMs: nowMs) }
    }

    private func recordLocked(_ channel: InputChannel, nowMs: Double) {
        let deadline = nowMs + (quietPeriodMs[channel] ?? 0)
        deadlines[channel] = max(deadlines[channel] ?? 0, deadline)
    }

    // A release updates the freshness boundary without starting another takeover.
    func recordPhysicalInput(_ type: CGEventType, keyCode: CGKeyCode = 0, button: Int64 = 0,
                             flags: CGEventFlags = [], nowMs: Double) -> InputChannel? {
        lock.withLock {
            let activity: InputChannel
            switch type {
            case .leftMouseDown, .rightMouseDown, .otherMouseDown,
                 .leftMouseDragged, .rightMouseDragged, .otherMouseDragged:
                pressedButtons.insert(button)
                activity = .click
            case .leftMouseUp, .rightMouseUp, .otherMouseUp:
                if pressedButtons.remove(button) != nil { recordLocked(.click, nowMs: nowMs) }
                return nil
            case .scrollWheel:
                activity = .click
            case .keyDown:
                pressedKeys.insert(keyCode)
                activity = .keyboard
            case .keyUp:
                if pressedKeys.remove(keyCode) != nil { recordLocked(.keyboard, nowMs: nowMs) }
                return nil
            case .flagsChanged:
                hasModifier = !flags.intersection([.maskCommand, .maskControl, .maskAlternate,
                                                   .maskShift, .maskSecondaryFn]).isEmpty
                activity = .keyboard
            case .mouseMoved:
                activity = .pointer
            default:
                return nil
            }
            recordLocked(activity, nowMs: nowMs)
            return activity
        }
    }

    // A lock or a disabled tap can swallow releases. Check only controls that
    // were already down. Keep their original owner until a release is known.
    func reconcileAfterGap(
        nowMs: Double = SkydiveProtocolConstants.monotonicNowMs(),
        keyDown: (CGKeyCode) -> Bool = { CGEventSource.keyState(.combinedSessionState, key: $0) },
        buttons: UInt = UInt(bitPattern: NSEvent.pressedMouseButtons),
        flags: CGEventFlags = CGEventSource.flagsState(.combinedSessionState)
    ) {
        lock.withLock {
            guard hasPhysicalHold else { return }
            let oldKeys = pressedKeys.count
            let oldButtons = pressedButtons.count
            let oldModifier = hasModifier
            pressedKeys = pressedKeys.filter(keyDown)
            pressedButtons = pressedButtons.filter { button in
                guard button >= 0, button < UInt.bitWidth else { return true }
                return buttons & (UInt(1) << button) != 0
            }
            hasModifier = hasModifier && !flags.intersection([.maskCommand, .maskControl, .maskAlternate,
                                                               .maskShift, .maskSecondaryFn]).isEmpty
            if oldKeys != pressedKeys.count || oldModifier != hasModifier { recordLocked(.keyboard, nowMs: nowMs) }
            if oldButtons != pressedButtons.count { recordLocked(.click, nowMs: nowMs) }
        }
    }

    private var hasPhysicalHold: Bool {
        !pressedButtons.isEmpty || !pressedKeys.isEmpty || hasModifier
    }

    var resumeAfter: Double {
        lock.lock()
        defer { lock.unlock() }
        return hasPhysicalHold ? .infinity : deadlines.values.max() ?? 0
    }

    public func remainingQuietMs(
        for action: InputChannel,
        nowMs: Double = SkydiveProtocolConstants.monotonicNowMs()
    ) -> Double {
        lock.lock()
        defer { lock.unlock() }
        guard !hasPhysicalHold else { return .infinity }
        // A human click, drag or scroll delays every action. Typing also
        // delays keyboard commands. Only clicks and drag starts wait for motion.
        var deadline = deadlines[.click] ?? 0
        if action == .keyboard || action == .click {
            deadline = max(deadline, deadlines[.keyboard] ?? 0)
        }
        if action == .click {
            deadline = max(deadline, deadlines[.pointer] ?? 0)
        }
        return max(0, deadline - nowMs)
    }

    public func isQuiet(
        for channel: InputChannel,
        nowMs: Double = SkydiveProtocolConstants.monotonicNowMs()
    ) -> Bool {
        remainingQuietMs(for: channel, nowMs: nowMs) <= 0.0
    }

    public func reset() {
        lock.lock()
        deadlines.removeAll()
        pressedButtons.removeAll()
        pressedKeys.removeAll()
        hasModifier = false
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

/// Shared with the desktop daemon. Ownership spans a complete command and
/// any presses that survive its return. ModifierTracker serializes all access.
final class DesktopActuatorFileLock {
    private let cachesRoot: URL
    private var descriptor: Int32 = -1
    private var parentIdentity: (dev_t, ino_t)?
    private let directory = "com.simplexai.linger"
    private let filename = "desktop-actuator.lock"

    init(cachesRoot: URL = FileManager.default.homeDirectoryForCurrentUser
        .appendingPathComponent("Library/Caches", isDirectory: true)) {
        self.cachesRoot = cachesRoot
    }

    deinit { release() }

    static func inputsAreUp(buttons: UInt, flags: CGEventFlags, keyDown: (CGKeyCode) -> Bool) -> Bool {
        guard buttons == 0,
              flags.intersection([.maskCommand, .maskControl, .maskAlternate, .maskShift, .maskSecondaryFn]).isEmpty
        else { return false }
        return !(0..<128).contains { keyDown(CGKeyCode($0)) }
    }

    // A crashed process no longer owns the flock, but a down event may
    // survive it. Never synthesize a release on behalf of a different owner.
    func verifyIdle(allowed: () -> Bool = {
        AXIsProcessTrusted() && CGPreflightPostEventAccess() && !IsSecureEventInputEnabled() &&
            TextOnlySurface.unlocked(CGSessionCopyCurrentDictionary() as? [String: Any])
    }, quiet: () -> Bool = {
        inputsAreUp(buttons: UInt(bitPattern: NSEvent.pressedMouseButtons),
                    flags: CGEventSource.flagsState(.combinedSessionState),
                    keyDown: { CGEventSource.keyState(.combinedSessionState, key: $0) })
    }, pause: () -> Void = { Thread.sleep(forTimeInterval: 0.12) }) -> Bool {
        guard allowed(), acquire() else { return false }
        defer { release() }
        guard quiet() else { return false }
        pause()
        return allowed() && quiet() && isCurrent()
    }

    // A held key can survive a cache rotation. The old descriptor remains
    // exclusively locked, but another process can already own the new path.
    func isCurrent() -> Bool {
        guard descriptor >= 0, let parentIdentity else { return false }
        let directoryPath = cachesRoot.appendingPathComponent(directory, isDirectory: true)
        let parent = Darwin.open(directoryPath.path, O_RDONLY | O_DIRECTORY | O_CLOEXEC | O_NOFOLLOW_ANY)
        guard parent >= 0 else { return false }
        defer { Darwin.close(parent) }
        var dir = stat(), held = stat(), entry = stat()
        guard fstat(parent, &dir) == 0, dir.st_uid == geteuid(), dir.st_mode & 0o7777 == 0o700,
              dir.st_dev == parentIdentity.0, dir.st_ino == parentIdentity.1,
              fstat(descriptor, &held) == 0, held.st_uid == geteuid(), held.st_nlink == 1,
              held.st_mode & S_IFMT == S_IFREG, held.st_mode & 0o7777 == 0o600,
              lstat(directoryPath.appendingPathComponent(filename).path, &entry) == 0,
              entry.st_dev == held.st_dev, entry.st_ino == held.st_ino else { return false }
        return true
    }

    func acquire() -> Bool {
        guard descriptor == -1 else { return isCurrent() }
        let dirFlags = O_DIRECTORY | O_RDONLY | O_CLOEXEC | O_NOFOLLOW
        let root = Darwin.open(cachesRoot.path, O_DIRECTORY | O_RDONLY | O_CLOEXEC | O_NOFOLLOW_ANY)
        guard root >= 0 else { return false }
        defer { Darwin.close(root) }
        var rootStat = stat()
        guard fstat(root, &rootStat) == 0, rootStat.st_uid == geteuid(),
              mkdirat(root, directory, 0o700) == 0 || errno == EEXIST else { return false }
        let parent = openat(root, directory, dirFlags)
        guard parent >= 0 else { return false }
        defer { Darwin.close(parent) }
        var parentStat = stat()
        guard fstat(parent, &parentStat) == 0, parentStat.st_uid == geteuid(),
              parentStat.st_mode & 0o7777 == 0o700 else { return false }
        let fd = openat(parent, filename, O_RDWR | O_CREAT | O_NONBLOCK | O_CLOEXEC | O_NOFOLLOW, 0o600)
        guard fd >= 0 else { return false }
        var info = stat()
        var pathInfo = stat()
        var directoryInfo = stat()
        guard fstat(fd, &info) == 0, info.st_uid == geteuid(), info.st_nlink == 1,
              info.st_mode & S_IFMT == S_IFREG, info.st_mode & 0o7777 == 0o600,
              flock(fd, LOCK_EX | LOCK_NB) == 0,
              fstatat(parent, filename, &pathInfo, AT_SYMLINK_NOFOLLOW) == 0,
              pathInfo.st_dev == info.st_dev, pathInfo.st_ino == info.st_ino,
              fstatat(root, directory, &directoryInfo, AT_SYMLINK_NOFOLLOW) == 0,
              directoryInfo.st_dev == parentStat.st_dev, directoryInfo.st_ino == parentStat.st_ino else {
            Darwin.close(fd)
            return false
        }
        descriptor = fd
        parentIdentity = (parentStat.st_dev, parentStat.st_ino)
        guard isCurrent() else {
            release()
            return false
        }
        return true
    }

    func release() {
        guard descriptor >= 0 else { return }
        Darwin.close(descriptor)
        descriptor = -1
        parentIdentity = nil
    }
}

/// Emergency release never disturbs keys physically held by the human user.
public final class ModifierTracker: @unchecked Sendable {
    private let lock = NSRecursiveLock()
    struct HoldOwner {
        let mode: SkydiveMode
        let bundle: String?
        let batch: UInt64?

        func matches(_ cleanup: ComputerCommandsPayload) -> Bool {
            guard mode == cleanup.mode, bundle == cleanup.targetBundleId else { return false }
            guard let batch else { return true }
            return cleanup.batchSeq.map { $0 > batch } ?? false
        }
    }

    // A nil PID means this press was sent to HID. Never infer its destination
    // from the current mode or from the app that happens to be active at stop.
    struct Press {
        let kind: HeldInputKind
        let targetPID: pid_t?
        let windowID: CGWindowID?
        let code: CGKeyCode?
        let point: CGPoint?
        var mouseHold: SharedPointer.Hold?
        var dragPoint: CGPoint?
        var pendingEmergencyRelease = false
        // Release-all rolls back to the original down. A later move (including
        // an unreviewed move) must never replace that per-button approval.
        var originReview: NativeGuardian.Permit?
        var dropReview: NativeGuardian.Permit?
        var owner: HoldOwner?

        var releaseOrder: Int {
            switch kind {
            case .key: return 0
            case .modifier: return 1
            case .mouseButton: return 2
            }
        }
    }

    private var held: [Press] = []
    private var actuator: DesktopActuatorFileLock?
    private var executing = false
    private var allowHeadlessTestingRelease = false
    private let releaseSink: (CGEvent, pid_t?) -> Void
    private let releasePermission: () -> Bool

    func enableHeadlessTestingRelease() {
        lock.withLock { allowHeadlessTestingRelease = true }
    }

    public convenience init() {
        self.init { event, pid in
            if let pid { event.postToPid(pid) }
            else { event.post(tap: .cghidEventTap) }
        }
    }

    init(releasePermission: @escaping () -> Bool = { AXIsProcessTrusted() },
         releaseSink: @escaping (CGEvent, pid_t?) -> Void) {
        self.releasePermission = releasePermission
        self.releaseSink = releaseSink
    }

    func useActuator(_ actuator: DesktopActuatorFileLock) {
        lock.withLock { self.actuator = actuator }
    }

    func beginActuation(returningPointer: Bool = false) -> Bool {
        lock.withLock {
            guard !executing, !returningPointer || held.isEmpty, actuator?.acquire() == true else { return false }
            executing = true
            return true
        }
    }

    func ownsActuator() -> Bool {
        lock.withLock { executing && actuator?.isCurrent() == true }
    }

    func endActuation() {
        lock.withLock {
            executing = false
            if held.isEmpty { actuator?.release() }
        }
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

    private func markDown(_ kind: HeldInputKind, targetPID: pid_t?, code: CGKeyCode? = nil, point: CGPoint? = nil, windowID: CGWindowID? = nil) {
        lock.withLock {
            held.removeAll { $0.kind == kind && $0.targetPID == targetPID }
            held.append(Press(kind: kind, targetPID: targetPID, windowID: windowID, code: code, point: point))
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

    public func markMouseDown(_ button: String, at point: CGPoint? = nil, targetPID: pid_t? = nil, windowID: CGWindowID? = nil) {
        let normalized = button.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        markDown(.mouseButton(normalized), targetPID: targetPID, point: point, windowID: windowID)
    }

    public func markMouseUp(_ button: String, targetPID: pid_t? = nil) {
        let normalized = button.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        _ = takePress(.mouseButton(normalized), preferredPID: targetPID, exactPID: true)
    }

    func currentMouseHold() -> SharedPointer.Hold? {
        lock.withLock { held.last(where: { $0.mouseHold != nil })?.mouseHold }
    }

    func postHeldMouseEvent(_ event: CGEvent, to destination: SharedPointer.Destination?) {
        event.setIntegerValueField(.eventSourceUserData, value: SkydiveProtocolConstants.syntheticEventMagic)
        if let destination { SharedPointer.bind(event, windowID: destination.windowID) }
        releaseSink(event, destination?.pid)
    }

    // Serialize the actual post with the emergency drain. Window queries and
    // permission checks run before entering these short critical sections.
    func postPress(_ kind: HeldInputKind, targetPID: pid_t?, windowID: CGWindowID? = nil,
                   code: CGKeyCode? = nil, point: CGPoint? = nil, mouseHold: SharedPointer.Hold? = nil,
                   owner: HoldOwner? = nil, review: NativeGuardian.Permit? = nil,
                   validate: () -> Bool, post: () -> Void) -> Bool {
        lock.withLock {
            guard !held.contains(where: { $0.kind == kind && ($0.targetPID == targetPID || mouseHold != nil) })
            else { return false }
            if let hold = mouseHold, let other = held.last(where: { $0.mouseHold != nil })?.mouseHold {
                guard other.owner == hold.owner, other.mode == hold.mode,
                      other.destination == hold.destination, other.frameGen == hold.frameGen,
                      other.displayID == hold.displayID, other.generation == hold.generation else { return false }
            }
            guard validate() else { return false }
            held.append(Press(kind: kind, targetPID: targetPID, windowID: windowID,
                              code: code, point: point, mouseHold: mouseHold, dragPoint: mouseHold?.origin,
                              originReview: review, dropReview: review, owner: owner))
            post()
            return true
        }
    }

    func advanceMouseHold(_ hold: SharedPointer.Hold, to point: CGPoint, review: NativeGuardian.Permit? = nil,
                          post: (CGPoint) -> Bool) -> Bool {
        lock.withLock {
            guard let press = held.last(where: { $0.mouseHold != nil }), press.mouseHold == hold,
                  let previous = press.dragPoint, post(previous) else { return false }
            for index in held.indices where held[index].mouseHold != nil {
                held[index].dragPoint = point
                held[index].dropReview = review
            }
            return true
        }
    }

    // Speech and mouse-up must not both claim the same press. As in
    // postPress, always acquire the tracker before the execution state lock.
    fileprivate func withDeliveryLock<T>(_ body: () -> T) -> T {
        lock.withLock(body)
    }

    fileprivate func preserveFailedRelease() {
        lock.withLock {
            for index in held.indices { held[index].pendingEmergencyRelease = true }
        }
    }

    func finishMouseHold(_ hold: SharedPointer.Hold, validate: () -> Bool = { true }, post: () -> Void) -> Bool {
        lock.withLock {
            guard let index = held.lastIndex(where: { $0.mouseHold == hold }),
                  !held[index].pendingEmergencyRelease, validate() else { return false }
            held.remove(at: index)
            post()
            return true
        }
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

    public func activeModifierFlags(targetPID: pid_t? = nil, adding: String? = nil) -> CGEventFlags {
        var mods = activeModifiers(targetPID: targetPID)
        if let adding { mods.append(adding) }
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

    // A display switch can invalidate every point in the current observation.
    // A host drain sends only matching ups. During takeover or a screen change
    // the user owns the pointer. A rollback is only for an explicit release.
    private enum ReleaseFailure: String, Error {
        case cancelled, stale = "stale_context", denied = "tcc_denied", unavailable = "release_failed"
    }

    private func drainHeld(
        cleanup: ComputerCommandsPayload? = nil, cursorPoint: CGPoint = .zero,
        permitted: Bool, postEvents: Bool = true, preserveCursor: Bool = false, isCurrent: () -> Bool = { true },
        eventObserver: ((_ kind: String, _ point: CGPoint?) -> Void)? = nil
    ) -> Result<[String], ReleaseFailure> {
        lock.withLock {
            guard isCurrent() else { return .failure(.cancelled) }
            guard !held.isEmpty else { return .success([]) }
            if let cleanup, !held.allSatisfy({ $0.owner?.matches(cleanup) != false }) {
                return .failure(.stale)
            }
            guard permitted else { return .failure(.denied) }
            let presses = held.sorted { ($0.releaseOrder, $0.kind.label) < ($1.releaseOrder, $1.kind.label) }
            var releases: [(CGEvent, pid_t?)] = []
            if postEvents {
                let source = CGEventSource(stateID: .privateState)
                source?.localEventsSuppressionInterval = 0
                for press in presses {
                    let event: CGEvent?
                    switch press.kind {
                    case .key, .modifier:
                        guard let code = press.code else { return .failure(.unavailable) }
                        event = CGEvent(keyboardEventSource: source, virtualKey: code, keyDown: false)
                    case .mouseButton(let raw):
                        guard let button = SharedPointer.Button(rawValue: raw),
                              cleanup == nil || press.point != nil else { return .failure(.unavailable) }
                        let point = preserveCursor && press.targetPID == nil ? cursorPoint : press.point ?? cursorPoint
                        if cleanup == nil, !preserveCursor, press.targetPID == nil {
                            guard let rollback = CGEvent(mouseEventSource: source, mouseType: .mouseMoved,
                                                         mouseCursorPosition: point, mouseButton: .left)
                            else { return .failure(.unavailable) }
                            releases.append((rollback, nil))
                        }
                        event = CGEvent(mouseEventSource: source, mouseType: button.events.up,
                                        mouseCursorPosition: point, mouseButton: button.events.button)
                    }
                    guard let event else { return .failure(.unavailable) }
                    if press.targetPID != nil, let windowID = press.windowID { SharedPointer.bind(event, windowID: windowID) }
                    releases.append((event, press.targetPID))
                }
            }

            // Preflight the entire drain before consuming a single tracked press.
            // Post under the same short lock as down, after all permission checks.
            guard isCurrent() else { return .failure(.cancelled) }
            held.removeAll()
            if !allowHeadlessTestingRelease {
                for (event, pid) in releases {
                    event.setIntegerValueField(.eventSourceUserData, value: SkydiveProtocolConstants.syntheticEventMagic)
                    releaseSink(event, pid)
                }
            }
            if let eventObserver {
                for press in presses {
                    switch press.kind {
                    case .key, .modifier: eventObserver("keyUp:\(press.kind.label)", nil)
                    case .mouseButton(let button):
                        let point = preserveCursor && press.targetPID == nil ? cursorPoint : press.point ?? cursorPoint
                        if cleanup == nil, !preserveCursor, press.targetPID == nil { eventObserver("dragRollback:\(button)", point) }
                        eventObserver("mouseUp:\(button)", point)
                    }
                }
            }
            if !executing && held.isEmpty { actuator?.release() }
            return .success(presses.map { $0.kind.label })
        }
    }

    func releaseForCommand(cleanup: ComputerCommandsPayload? = nil, cursorPoint: CGPoint = .zero,
                           validateDrop: (SharedPointer.Hold, CGPoint, NativeGuardian.Permit?) -> Bool = { _, _, _ in false },
                           isCurrent: () -> Bool) -> CommandExecutionOutcome {
        // Normal release-all rolls each mouse button back to its *origin*.
        // Attest that point outside the lock. A stale review cannot strand a
        // held button, but neither can its cleanup be reported as a success.
        let presses = lock.withLock { held }
        let verified = cleanup != nil || presses.allSatisfy { press in
            guard let hold = press.mouseHold else { return true }
            return validateDrop(hold, hold.origin, press.originReview)
        }
        switch drainHeld(cleanup: cleanup, cursorPoint: cursorPoint, permitted: releasePermission(), isCurrent: isCurrent) {
        case .success:
            let result = CommandExecutionOutcome(ok: true, observed: ["via": "release_all"])
            return verified ? result : result.withUnknownEffect()
        case .failure(let error):
            return CommandExecutionOutcome(ok: false, error: error.rawValue, status: .skipped,
                                           heldModifiers: snapshotAIHeldModifiers())
        }
    }

    @discardableResult
    func releaseIfPermitted(at cursor: CGPoint? = nil) -> [String] {
        let permitted = lock.withLock({ allowHeadlessTestingRelease }) || releasePermission()
        guard permitted else { return [] }
        let live = cursor ?? CGEvent(source: nil)?.location
        return (try? drainHeld(cursorPoint: live ?? currentMousePressedAt() ?? .zero,
                               permitted: true, preserveCursor: true).get()) ?? []
    }

    @discardableResult
    public func releaseAIHeldOnly(
        postEvents: Bool = true,
        cursorPoint: CGPoint = .zero,
        targetPID _: pid_t? = nil,
        eventObserver: ((_ kind: String, _ point: CGPoint?) -> Void)? = nil
    ) -> [String] {
        // Explicit postEvents: false simulates the drain for event-order tests.
        (try? drainHeld(cursorPoint: cursorPoint, permitted: true, postEvents: postEvents,
                        eventObserver: eventObserver).get()) ?? []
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
        "say", "point", "circle", "arrow", "line", "highlight", "box", "rect", "fill", "step", "label", "answer", "clear", "note", "done", "inspect",
    ]

    public static let actingVerbs: Set<String> = [
        "move", "click", "double", "drag", "scroll", "type", "press", "hold", "release", "wait", "sleep", "open", "focus", "inspect",
        "menu", "set_value", "select", "scroll_to", "confirm", "window", "hold_until", "trigger_once",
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
            if (verb == "press" || verb == "hold"), command.element == nil, let raw = command.args.first?.stringValue {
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
    private var nativeEditorFocused = false
    private var menuOccupied = false
    private var lastSyntheticCursor: CGPoint?
    private var returnPosition = SharedPointer.ReturnPosition()
    private var lastHumanPointerPoint: CGPoint?
    private var lastExternalMutatingInputMs: Double = 0
    private var recentMoves: [(time: TimeInterval, point: CGPoint)] = []
    private let pointerMoveTolerancePx: CGFloat = 12.0
    private let pointerMoveImmediatePx: CGFloat = 28.0
    private let pointerQuietThresholdPx: CGFloat = 10.0
    private let pointerMoveWindowSeconds: TimeInterval = 0.25
    private let pointerMoveMinEvents: Int = 2

    public var onEscapeKillswitch: (@Sendable () -> Void)?
    public var onSingleEscape: (@Sendable () -> Void)?
    public var escapeContextProvider: (@Sendable () -> (engaged: Bool, taskActive: Bool))?
    public var onUserTakeover: (@Sendable () -> Void)?
    public var onGuardianInput: (@Sendable (_ allow: Bool) -> Bool)?
    private var swallowedGuardianTab = false
    public var onScopedUserTakeover: (@Sendable (_ scope: InputNackScope, _ monoMs: Double, _ ntpMs: Double) -> Void)?
    public var onComposerVirtualKey: (@Sendable (_ keyCode: CGKeyCode, _ characters: String?, _ flags: CGEventFlags) -> Void)?
    var routeEditorKey: (@Sendable (ComposerKey) -> Bool)?
    var isRegisteredShortcut: (@Sendable (HotKeySpec) -> Bool)?
    private var routedKeys = ComposerKeyHolds()
    public var onComposerEscape: (@Sendable () -> Void)?
    public var onComposerBlur: (@Sendable () -> Void)?
    public var isPointInsideComposer: (@Sendable (_ cgPoint: CGPoint) -> Bool)?
    public var onIdleEscape: (@Sendable () -> Void)?

    /// Port D rollback flag (defaults to `true`): tracks `userVirtualPoint` separately from AI's
    /// `agentHardwarePoint` during `Drive`, rewriting the user's first physical click onto `userVirtualPoint`
    /// (and fail-closed swallowing if warp/rewrite fails so a user click NEVER hits AI's displaced target).
    public var enableFirstClickUserTargetRewrite: Bool = true
    public let pointerController: PointerController

    public init(
        killswitch: EscKillswitchDetector = EscKillswitchDetector(),
        quietTracker: ChannelQuietTracker = ChannelQuietTracker(),
        pointerController: PointerController = PointerController(),
        secureInputChecker: @escaping @Sendable () -> Bool = { IsSecureEventInputEnabled() }
    ) {
        self.killswitch = killswitch
        self.quietTracker = quietTracker
        self.pointerController = pointerController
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

    /// Native focus must leave IME events to AppKit. It still owns typing and Tab.
    func setNativeEditorFocused(_ focused: Bool) {
        lock.withLock { nativeEditorFocused = focused }
    }

    var menuActive: Bool { lock.withLock { menuOccupied } }

    func setMenuActive(_ active: Bool) {
        lock.withLock {
            menuOccupied = active
            if active { routedKeys.invalidate() }
        }
    }

    var ownsKeyboard: Bool { lock.withLock { menuOccupied || nativeEditorFocused || composerCapturingText } }

    public func setComposerCapturingText(_ capturing: Bool) {
        lock.withLock {
            if composerCapturingText && !capturing { routedKeys.invalidate() }
            composerCapturingText = capturing
        }
    }

    public func canUseReverseVirtualFocus() -> Bool {
        lock.withLock({ activeTapEnabled }) && !secureInputChecker()
    }

    public func setMode(_ mode: SkydiveMode) {
        lock.lock()
        if mode != .drive { returnPosition.cancel() }
        activeMode = mode
        lock.unlock()
    }

    public func setDrivingTurn(_ driving: Bool, initialCursor: CGPoint? = nil) {
        let seededCursor = driving ? (initialCursor ?? CGEvent(source: nil)?.location) : nil
        let shouldEnterPointerControl: Bool = lock.withLock {
            let enter = driving && !isDrivingTurn && activeMode == .drive
            if enter {
                returnPosition.begin(at: seededCursor)
            } else if !driving {
                returnPosition.cancel()
            }
            isDrivingTurn = driving
            if driving {
                if lastSyntheticCursor == nil {
                    lastSyntheticCursor = seededCursor
                }
            } else {
                lastSyntheticCursor = nil
                recentMoves.removeAll()
            }
            return enter
        }
        if enableFirstClickUserTargetRewrite {
            if shouldEnterPointerControl, let pt = seededCursor {
                _ = pointerController.enterDriveControl(initialPoint: pt)
            } else if !driving && pointerController.state != .userTakeover && pointerController.state != .idle {
                pointerController.exitDriveControl()
            }
        }
    }

    public func setTTSSpeaking(_ speaking: Bool) {
        lock.lock()
        isTTSSpeaking = speaking
        lock.unlock()
    }

    var ttsSpeaking: Bool {
        lock.withLock { isTTSSpeaking }
    }

    public func noteSyntheticCursor(_ point: CGPoint) {
        lock.lock()
        // Synthetic events already carry our marker. Advancing the drag must
        // never mask a human movement or reset a sequence of physical nudges.
        lastSyntheticCursor = point
        returnPosition.sent(to: point)
        lock.unlock()
        if enableFirstClickUserTargetRewrite {
            pointerController.recordAgentSyntheticMove(to: point)
        }
    }

    func cancelPointerReturn() {
        lock.withLock { returnPosition.cancel() }
    }

    func beginDrivingAction() {
        lock.withLock { returnPosition.deferReturn() }
    }

    func returnPointerAfterAction() {
        let revision = lock.withLock { returnPosition.revision }
        // The model can take several seconds to read the result. Return the
        // pointer independently after a short pause between gestures.
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.65) { [weak self] in
            self?.finishDrivingPointer(expected: revision)
        }
    }

    var withPointerActuator: ((() -> Void) -> Void)?

    func finishDrivingPointer(expected: UInt64? = nil) {
        guard !secureInputChecker(), CGPreflightPostEventAccess(), AXIsProcessTrusted() else { return }
        withPointerActuator? { self.finishPointerReturn(expected: expected) }
    }

    private func finishPointerReturn(expected: UInt64?) {
        _ = performPointerReturn(
            expected: expected,
            readCursor: { CGEvent(source: nil)?.location },
            displayActive: { point in
                var display: CGDirectDisplayID = 0
                var count: UInt32 = 0
                return CGGetDisplaysWithPoint(point, 1, &display, &count) == .success
                    && count == 1
                    && CGDisplayIsActive(display) != 0
            },
            warp: { CGWarpMouseCursorPosition($0) == .success }
        )
    }

    @discardableResult
    func performPointerReturn(
        expected: UInt64?,
        readCursor: () -> CGPoint?,
        displayActive: (CGPoint) -> Bool,
        warp: (CGPoint) -> Bool
    ) -> Bool {
        let currentCursor = readCursor()
        let taken: (point: CGPoint, revision: UInt64)? = lock.withLock {
            guard isDrivingTurn, activeMode == .drive,
                  let point = returnPosition.take(current: currentCursor, expected: expected) else { return nil }
            return (point, returnPosition.revision)
        }
        guard let taken, displayActive(taken.point) else { return false }
        // Re-validate state and live cursor proximity right before warping so a
        // concurrent user takeover, turn end, or new driving action is never clobbered.
        let stillValidBeforeWarp = lock.withLock {
            isDrivingTurn && activeMode == .drive && returnPosition.revision == taken.revision
        }
        guard stillValidBeforeWarp else { return false }
        if let liveCursor = readCursor(), let before = currentCursor,
           hypot(liveCursor.x - before.x, liveCursor.y - before.y) > 2.0 {
            return false
        }
        // Warp without a hover event outside the event-tap lock so a display warp
        // can never stall the 120Hz CGEventTap callback thread.
        guard warp(taken.point) else { return false }
        return lock.withLock {
            guard isDrivingTurn && activeMode == .drive && returnPosition.revision == taken.revision else { return false }
            lastSyntheticCursor = taken.point
            if expected != nil { returnPosition.begin(at: taken.point) }
            return true
        }
    }

    func lastSyntheticCursorForTesting() -> CGPoint? {
        lock.withLock { lastSyntheticCursor }
    }

    public var lastExternalMutatingInputMonotonicMs: Double {
        lock.withLock { lastExternalMutatingInputMs }
    }

    func isDrivingTurnForTesting() -> Bool {
        lock.withLock { isDrivingTurn }
    }

    func beginReturnPositionForTesting(origin: CGPoint, delivered: CGPoint) -> UInt64 {
        lock.withLock {
            returnPosition.begin(at: origin)
            returnPosition.sent(to: delivered)
            return returnPosition.revision
        }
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
            // Keep an open editor across the input-source shortcut. The new
            // source may immediately need a real AppKit input context.
            if keyCode == CGKeyCode(kVK_Space), flags.contains(.maskControl),
               !flags.contains(.maskCommand), !flags.contains(.maskAlternate) { return false }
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
            .leftMouseUp,
            .rightMouseUp,
            .otherMouseUp,
            .mouseMoved,
            .leftMouseDragged,
            .rightMouseDragged,
            .otherMouseDragged,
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
        quietTracker.reconcileAfterGap()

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
        routedKeys = ComposerKeyHolds()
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

    func handleTapEvent(type: CGEventType, event: CGEvent) -> Unmanaged<CGEvent>? {
        if type == .tapDisabledByTimeout || type == .tapDisabledByUserInput {
            swallowedGuardianTab = false
            lock.withLock { routedKeys.invalidate() }
            if isComposerCapturingText {
                setComposerCapturingText(false)
                onComposerBlur?()
            }
            _ = onGuardianInput?(false)
            let tap = lock.withLock { eventTap }
            if let tap {
                CGEvent.tapEnable(tap: tap, enable: true)
                quietTracker.reconcileAfterGap()
            }
            return Unmanaged.passUnretained(event)
        }

        let isSynthetic = event.getIntegerValueField(.eventSourceUserData) == SkydiveProtocolConstants.syntheticEventMagic
        if isSynthetic {
            return Unmanaged.passUnretained(event)
        }

        return handlePhysicalInput(type: type, event: event, activeTap: isActiveTap)
    }

    func handlePhysicalInput(type: CGEventType, event: CGEvent, activeTap: Bool) -> Unmanaged<CGEvent>? {
        // 120Hz mouseMoved fast path: never acquire coordinator stateLock when no
        // guardian/click-pacing prompt is pending, collapse UserInputTap locking
        // to a single acquisition, and skip wall-clock ntpNowMs() when idle/not driving,
        // while strictly preserving quietTracker & returnPosition cancellation during
        // user takeover (where `isDrivingTurn` has already flipped to `false`).
        if type == .mouseMoved {
            _ = onGuardianInput?(false)
            let pt = event.location
            let snapshot = lock.withLock { () -> (driving: Bool, lastSynth: CGPoint?, movedEnough: Bool) in
                let isDriving = activeMode == .drive && isDrivingTurn
                if !isDriving {
                    returnPosition.cancel()
                    let moved: Bool
                    if let prev = lastHumanPointerPoint {
                        moved = hypot(pt.x - prev.x, pt.y - prev.y) > pointerQuietThresholdPx
                    } else {
                        moved = true
                    }
                    lastHumanPointerPoint = pt
                    return (false, nil, moved)
                }
                return (true, lastSyntheticCursor, false)
            }
            if !snapshot.driving {
                if snapshot.movedEnough {
                    quietTracker.recordHumanEvent(
                        channel: .pointer,
                        nowMs: SkydiveProtocolConstants.monotonicNowMs()
                    )
                }
                return Unmanaged.passUnretained(event)
            }
            let ioHIDType = DynamicSPI.shared.ioHIDEventType(for: event)
            let distFromSynth: CGFloat? = snapshot.lastSynth.map { hypot(pt.x - $0.x, pt.y - $0.y) }
            if Self.shouldIgnoreNonHIDMouseJitter(
                type: type,
                ioHIDType: ioHIDType,
                distanceFromLastSyntheticPx: distFromSynth,
                thresholdPx: pointerMoveImmediatePx
            ) {
                return Unmanaged.passUnretained(event)
            }
            let movedEnough = lock.withLock { () -> Bool in
                returnPosition.cancel()
                defer { lastHumanPointerPoint = pt }
                guard let prev = lastHumanPointerPoint else { return true }
                return hypot(pt.x - prev.x, pt.y - prev.y) > pointerQuietThresholdPx
            }
            let monoMs = SkydiveProtocolConstants.monotonicNowMs()
            let interrupted = evaluatePointerMove(at: pt)
            if movedEnough || interrupted {
                quietTracker.recordHumanEvent(channel: .pointer, nowMs: monoMs)
            }
            guard interrupted else { return Unmanaged.passUnretained(event) }
            let ntpMs = SkydiveProtocolConstants.ntpNowMs()
            if enableFirstClickUserTargetRewrite {
                let dx = CGFloat(event.getDoubleValueField(.mouseEventDeltaX))
                let dy = CGFloat(event.getDoubleValueField(.mouseEventDeltaY))
                _ = pointerController.handlePhysicalPointerEvent(
                    type: type, event: event, deltaX: dx, deltaY: dy, nowMonotonicMs: monoMs
                )
            }
            onScopedUserTakeover?(.pointer, monoMs, ntpMs)
            onUserTakeover?()
            return Unmanaged.passUnretained(event)
        }

        // A small manual nudge may be below the interruption threshold, but
        // is enough to opt out of restoring the pre-task pointer location.
        if type == .leftMouseDown || type == .rightMouseDown || type == .otherMouseDown ||
            type == .leftMouseDragged || type == .rightMouseDragged || type == .otherMouseDragged ||
            type == .scrollWheel || type == .keyDown { cancelPointerReturn() }
        let (wasCapturing, nativeFocus, inMenu) = lock.withLock {
            (composerCapturingText && !menuOccupied, nativeEditorFocused, menuOccupied)
        }
        var capturing = wasCapturing
        let keyCode = CGKeyCode(event.getIntegerValueField(.keyboardEventKeycode))

        // Focus may have changed since the press. Even a routed key-up
        // must release a physical key that was down before the change.
        if type == .keyUp {
            _ = quietTracker.recordPhysicalInput(type, keyCode: keyCode, nowMs: SkydiveProtocolConstants.monotonicNowMs())
            if lock.withLock({ routedKeys.release(keyCode) }) && activeTap { return nil }
        }
        if capturing && (!activeTap || secureInputChecker()) {
            setComposerCapturingText(false)
            onComposerBlur?()
            capturing = false
        }

        let repeatDown = type == .keyDown && event.getIntegerValueField(.keyboardEventAutorepeat) != 0
        if type == .keyDown && activeTap {
            if repeatDown {
                switch lock.withLock({ routedKeys.repetition(keyCode) }) {
                case .foreground: capturing = false
                case .discard: return nil
                case .editor:
                    guard capturing, !Self.isSystemLevelShortcut(keyCode: keyCode, flags: event.flags),
                          keyCode != CGKeyCode(kVK_Escape) else { return nil }
                }
            } else {
                // A disabled tap may have missed the preceding key-up.
                _ = lock.withLock { routedKeys.release(keyCode) }
            }
        }

        let isPlainEscapeDown = type == .keyDown &&
            keyCode == CGKeyCode(kVK_Escape) &&
            event.getIntegerValueField(.keyboardEventAutorepeat) == 0 &&
            !Self.isSystemLevelShortcut(keyCode: keyCode, flags: event.flags)
        let preGuardianEscapeContext: (engaged: Bool, taskActive: Bool)? = isPlainEscapeDown
            ? (escapeContextProvider?() ?? (engaged: true, taskActive: lock.withLock { isDrivingTurn }))
            : nil

        // Run before quiet-period tracking. A physical Tab is either consumed
        // by a visible confirmation or delivered normally, never both.
        if keyCode == CGKeyCode(kVK_Tab), swallowedGuardianTab, type == .keyUp || type == .keyDown {
            if type == .keyUp { swallowedGuardianTab = false }
            return nil
        }
        if type == .keyDown || type == .leftMouseDown || type == .rightMouseDown ||
            type == .otherMouseDown || type == .leftMouseDragged || type == .rightMouseDragged ||
            type == .scrollWheel || type == .flagsChanged {
            let allow = type == .keyDown && keyCode == CGKeyCode(kVK_Tab) &&
                NativeGuardian.isPhysicalTab(event, active: activeTap, capturing: ownsKeyboard,
                                             secure: secureInputChecker(), hidType: DynamicSPI.shared.ioHIDEventType(for: event))
            if onGuardianInput?(allow) == true && allow {
                swallowedGuardianTab = true
                return nil
            }
        }

        // Carbon owns the press. Let it toggle the launcher once, including
        // when a helper holds the shortcut. Do not blur before the toggle.
        if capturing && type == .keyDown,
           let spec = HotKeySpec.fromTap(keyCode, event.flags), isRegisteredShortcut?(spec) == true {
            return repeatDown ? nil : Unmanaged.passUnretained(event)
        }
        if Self.shouldBlurVirtualComposer(
            type: type,
            point: event.location,
            keyCode: keyCode,
            flags: event.flags,
            isSynthetic: false,
            composerCapturing: capturing,
            isPointInsideComposer: isPointInsideComposer
        ) {
            setComposerCapturingText(false)
            capturing = false
            onComposerBlur?()
            // An outside click is still a physical takeover.
        }

        if isPlainEscapeDown {
            let speaking = !inMenu && lock.withLock { isTTSSpeaking }
            let context = preGuardianEscapeContext ?? (engaged: true, taskActive: lock.withLock { isDrivingTurn })
            let taskActive = !inMenu && context.taskActive
            let engaged = context.engaged || speaking || taskActive || capturing || nativeFocus
            if capturing && activeTap { lock.withLock { routedKeys.capture(keyCode) } }
            let action = killswitch.recordEscape(
                at: TimeInterval(event.timestamp) / 1_000_000_000,
                ttsSpeaking: speaking,
                taskActive: taskActive,
                engaged: engaged
            )
            switch action {
            case .doubleEscapeKillswitch:
                onEscapeKillswitch?()
                return (capturing && activeTap) ? nil : Unmanaged.passUnretained(event)
            case .singleEscapeInterrupt:
                onSingleEscape?()
                if capturing && activeTap && !secureInputChecker() {
                    onComposerEscape?()
                    return nil
                }
                return Unmanaged.passUnretained(event)
            case .none:
                guard engaged else {
                    return Unmanaged.passUnretained(event)
                }
                if capturing && activeTap && !secureInputChecker() {
                    onComposerEscape?()
                    return nil
                }
                // NSTextView handles its own Escape. In particular, an input
                // method can consume it to dismiss just the candidate list.
                if !nativeFocus && !inMenu { onIdleEscape?() }
                return Unmanaged.passUnretained(event)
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
            if let routeEditorKey {
                if let input = NSEvent(cgEvent: event), routeEditorKey(ComposerKey(
                    code: keyCode, flags: input.modifierFlags.rawValue, text: input.characters ?? "",
                    plain: input.charactersIgnoringModifiers ?? "", repeated: input.isARepeat
                )) {
                    if !repeatDown { lock.withLock { routedKeys.capture(keyCode) } }
                    return nil
                }
                setComposerCapturingText(false)
                onComposerBlur?()
                return repeatDown ? nil : Unmanaged.passUnretained(event)
            }
            let chars = KeyboardLayout.shared.translate(keyCode: keyCode, flags: event.flags)
            onComposerVirtualKey?(keyCode, chars, event.flags)
            return nil
        case .closeComposer:
            onComposerEscape?()
            return nil
        case .swallowOnly:
            // No key-down was routed for this release. Its original recipient
            // still owns the release, including the hotkey that opened the UI.
            return routeEditorKey == nil ? nil : Unmanaged.passUnretained(event)
        case .passThrough:
            break
        }

        let monoMs = SkydiveProtocolConstants.monotonicNowMs()
        let ntpMs = SkydiveProtocolConstants.ntpNowMs()

        let driving = lock.withLock { activeMode == .drive && isDrivingTurn }
        guard type != .keyUp else { return Unmanaged.passUnretained(event) }
        let isMutatingPointer = type == .leftMouseDown || type == .rightMouseDown || type == .otherMouseDown ||
            type == .leftMouseDragged || type == .rightMouseDragged || type == .otherMouseDragged ||
            type == .scrollWheel
        let isExternalMutating: Bool = {
            if type == .keyDown {
                if let spec = HotKeySpec.fromTap(keyCode, event.flags),
                   isRegisteredShortcut?(spec) == true {
                    return false
                }
                return !nativeFocus && !inMenu
            }
            if isMutatingPointer {
                return !(isPointInsideComposer?(event.location) ?? false)
            }
            return false
        }()
        if isExternalMutating {
            lock.withLock {
                if monoMs > lastExternalMutatingInputMs {
                    lastExternalMutatingInputMs = monoMs
                }
            }
        }
        var shouldSwallowMisAimedClick = false
        if driving && enableFirstClickUserTargetRewrite {
            if type == .keyDown || type == .flagsChanged {
                _ = pointerController.handlePhysicalKeyTakeover(nowMonotonicMs: monoMs)
            } else {
                let dx = CGFloat(event.getDoubleValueField(.mouseEventDeltaX))
                let dy = CGFloat(event.getDoubleValueField(.mouseEventDeltaY))
                let outcome = pointerController.handlePhysicalPointerEvent(
                    type: type, event: event, deltaX: dx, deltaY: dy, nowMonotonicMs: monoMs
                )
                if case .swallowAndAbortDrive = outcome {
                    shouldSwallowMisAimedClick = true
                }
            }
        }
        if type == .leftMouseDragged || type == .rightMouseDragged || type == .otherMouseDragged {
            lock.withLock { lastHumanPointerPoint = event.location }
        }
        let activity = quietTracker.recordPhysicalInput(
            type, keyCode: keyCode, button: event.getIntegerValueField(.mouseEventButtonNumber),
            flags: event.flags, nowMs: monoMs
        )
        guard driving, let activity else {
            return (shouldSwallowMisAimedClick && activeTap) ? nil : Unmanaged.passUnretained(event)
        }
        onScopedUserTakeover?(activity.nackScope, monoMs, ntpMs)
        if shouldSwallowMisAimedClick && activeTap {
            onUserTakeover?()
            return nil
        }
        onUserTakeover?()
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
    public let observedMonotonicMs: Double?
    public let localVisionProcessMs: Double?
    public let visualOutcome: VisualPrimitiveOutcome?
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
        observedMonotonicMs: Double? = nil,
        localVisionProcessMs: Double? = nil,
        visualOutcome: VisualPrimitiveOutcome? = nil,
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
        self.observedMonotonicMs = observedMonotonicMs
        self.localVisionProcessMs = localVisionProcessMs
        self.visualOutcome = visualOutcome
        self.abortedAt = abortedAt
        self.postState = postState
        self.lastPointerPoint = lastPointerPoint
    }

    // An interruption can prevent the next event without undoing the preceding one.
    // Preserve privacy nacks and batch position, but never report a partial write as skipped.
    func withUnknownEffect() -> Self {
        Self(ok: false, error: CommandResultCode.effectUnknown.rawValue, nackReason: nackReason,
             observed: observed, status: .error, code: .effectUnknown, heldModifiers: heldModifiers,
             completedMonotonicMs: completedMonotonicMs, abortedAt: abortedAt, postState: postState)
    }

    // A background open can rebind the target without activating a window.
    // Later inputs must wait for a new observation even with no post_state.
    func changesBatchSurface(verb: String) -> Bool {
        ok && (verb == "open" || postState?.windowOpened == true ||
               postState?.menuInvoked == true || postState?.appActivated != nil)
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

/// Preserve the process returned by LaunchServices. App names, paths and URLs
/// are requests, not evidence of a particular handler or a newly opened window.
struct WorkspaceOpenReceipt<Process: Equatable> {
    let application: Process
    let pid: pid_t
    let bundleID: String?

    func outcome(currentPID: pid_t?, activate: Bool, previous: Process?, foreground: Process?) -> CommandExecutionOutcome {
        guard pid > 0, currentPID == pid else {
            return CommandExecutionOutcome(ok: false).withUnknownEffect()
        }
        var observed = ["via": "workspace", "open_pid": String(pid)]
        if let bundleID, !bundleID.isEmpty { observed["open"] = bundleID }
        var post = CommandPostState()
        // NSRunningApplication equality compares instances even across PID reuse.
        if activate {
            // LaunchServices may have opened the target even if it failed to
            // become frontmost. Never retry or bind input to that foreground.
            guard foreground == application else {
                return CommandExecutionOutcome(ok: false).withUnknownEffect()
            }
            post.appActivated = observed["open"]
            if let previous, previous != application { post.focusChanged = true }
        }
        return CommandExecutionOutcome(ok: true, observed: observed, postState: post.isEmpty ? nil : post)
    }
}

/// Tracks actual input events, not preparatory cursor movement or time spent waiting.
/// Only a failure before the first event can safely keep its skipped receipt.
enum InputDelivery: Equatable {
    case notStarted, partial, complete

    func failure(beforeStart: @autoclosure () -> CommandExecutionOutcome) -> CommandExecutionOutcome? {
        switch self {
        case .notStarted: return beforeStart()
        case .partial: return beforeStart().withUnknownEffect()
        case .complete: return nil
        }
    }
}

public final class CommandExecutor: @unchecked Sendable {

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
    private let checkBeforeDown: @Sendable (CGPoint, UInt64) -> ClickFrameResult
    var guardianPatches: (@Sendable ([CGPoint], pid_t, UInt64) -> [GuardianPatch]?)?
    private var cropProvider: (@Sendable (CGRect) -> Data?)?

    private var currentCursor: CGPoint = CGPoint(x: 400, y: 400)
    // No hold at the initial animation origin or an unverified destination.
    private var placement: SharedPointer.Placement?
    private let stateLock = NSLock()
    private var cancelGeneration: UInt64 = 0
    // Installed only for the lifetime of the command on the serial executor.
    private var leaseIsCurrent: (@Sendable () -> Bool)?
    private var interruptionRev: UInt64 = 0
    private var holdEpoch: UInt64 = 0
    private var isHeldBySpeech: Bool = false
    private var pendingSpeechSequence: UInt64?
    private var hostHoldEpoch: UInt64?
    private var lastSpeechOnset: Double?
    private var earliestCaptureMonotonicMs: Double = 0
    let guardian = NativeGuardian()
    let clickPacing = ClickPacing()
    var requestReviewPicture: (@Sendable () -> Void)?
    private var activeTypingID: String?
    private var pointerSpeedMode: PointerSpeedMode = .balanced
    private var lastTargetPID: pid_t?
    private var lastTargetBundleID: String?
    private var lastActingCaptureMonotonicMs: Double?
    private var lastActingFrameSeq: UInt64?
    private var liveTypingSink: (@Sendable (_ chunk: String, _ targetPID: pid_t?) -> Void)?
    private let backgroundSecureFieldChecker: @Sendable (pid_t) -> Bool
    private let localVisualBuffer: LocalVisualRingBuffer?
    private let setLocalControlBoost: (@Sendable (Bool) -> Void)?
    var axTrustedOverride: (@Sendable () -> Bool)?
    var foregroundWindowsOverride: (@Sendable (CGPoint, CGPoint?) -> [SharedPointer.Window])?
    var pointerBoundaryOverride: (@Sendable (CGPoint, Bool, UInt32?) -> CGPoint?)?
    var pidProtectedOverride: (@Sendable (pid_t) -> Bool?)?
    var pidBundleIDOverride: (@Sendable (pid_t) -> String?)?
    var cursorLocationOverride: (@Sendable () -> CGPoint?)?
    var eventDeliveryOverride: (@Sendable (CGEvent, pid_t?, CGPoint?, CGWindowID?) -> Void)?
    var focusedControlOverride: (@Sendable (pid_t) -> AXSnapshotBuilder.FocusedControl?)?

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
        checkBeforeDown: (@Sendable (CGPoint, UInt64) -> ClickFrameResult)? = nil,
        cropProvider: (@Sendable (CGRect) -> Data?)? = nil,
        liveTypingSink: (@Sendable (_ chunk: String, _ targetPID: pid_t?) -> Void)? = nil,
        backgroundSecureFieldChecker: (@Sendable (pid_t) -> Bool)? = nil,
        localVisualBuffer: LocalVisualRingBuffer? = nil,
        setLocalControlBoost: (@Sendable (Bool) -> Void)? = nil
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
        if let checkBeforeDown {
            self.checkBeforeDown = checkBeforeDown
        } else {
            self.checkBeforeDown = { point, seq in clickMatches(point, seq) ? .valid : .changed }
        }
        self.cropProvider = cropProvider
        self.liveTypingSink = liveTypingSink
        self.backgroundSecureFieldChecker = backgroundSecureFieldChecker ?? { [axBuilder] pid in
            axBuilder.isFocusedElementSecure(pid: pid)
        }
        self.localVisualBuffer = localVisualBuffer
        self.setLocalControlBoost = setLocalControlBoost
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

    /// A new control connection starts its own sequence space. It cannot
    /// make a frame from before the last utterance valid again.
    func resetHostSpeechHold() {
        stateLock.withLock {
            hostHoldEpoch = nil
            pendingSpeechSequence = nil
            isHeldBySpeech = false
        }
    }

    /// Clears any unacknowledged client-RMS speech hold when switching at runtime
    /// from `.native` to `.server` STT mode where Host SileroVAD owns `computer.hold`.
    public func clearPendingClientSpeechHold() {
        stateLock.withLock {
            pendingSpeechSequence = nil
            isHeldBySpeech = false
        }
    }

    @discardableResult
    public func setHoldEpoch(_ epoch: UInt64, held: Bool) -> UInt64 {
        _ = receiveSpeechHold(epoch: epoch, held: held, sequence: nil)
        return currentHoldEpoch()
    }

    /// A second utterance can arrive while the host is still releasing the
    /// first. Only its own acknowledgement may end a native v2 hold.
    @discardableResult
    func receiveSpeechHold(epoch: UInt64, held: Bool, sequence: UInt64?) -> Bool {
        stateLock.withLock {
            guard sequence == pendingSpeechSequence,
                  epoch >= (hostHoldEpoch ?? 0) else { return false }
            if held && sequence == nil && hostHoldEpoch == epoch && !isHeldBySpeech { return false }
            hostHoldEpoch = epoch
            holdEpoch = max(holdEpoch, epoch)
            isHeldBySpeech = held
            if held {
                activeTypingID = nil
                cancelGeneration &+= 1
            } else {
                pendingSpeechSequence = nil
            }
            return true
        }
    }

    /// Stop the current batch before the host round trip. A legacy host may
    /// never reply when idle, so only v2 waits for a per-utterance reply.
    @discardableResult
    public func bumpHoldEpochForSpeechOnset(
        sequence: UInt64? = nil, awaitAcknowledgement: Bool = true,
        monotonicMs: Double = SkydiveProtocolConstants.monotonicNowMs(),
        ntpMs: Double = SkydiveProtocolConstants.ntpNowMs(),
        onUncertainRelease: (CommandResultCode) -> Void = { _ in }
    ) -> UInt64 {
        modifierTracker.withDeliveryLock {
            let (epoch, previous, revision) = stateLock.withLock {
                holdEpoch &+= 1
                pendingSpeechSequence = awaitAcknowledgement ? sequence : nil
                isHeldBySpeech = awaitAcknowledgement || isHeldBySpeech
                lastSpeechOnset = max(monotonicMs, lastSpeechOnset ?? 0)
                activeTypingID = nil
                let previous = cancelGeneration
                cancelGeneration &+= 1
                return (holdEpoch, previous, interruptionRev)
            }
            // A held key keeps moving even if the planner never sends a new batch.
            // The tracker serializes this drain with keyDown and checks the live lease.
            // Never acquire its lock while holding the execution state lock.
            guard !modifierTracker.snapshotHeld().isEmpty else { return epoch }
            let drag = modifierTracker.currentMouseHold()
            if let drag, drag.generation == previous, drag.frameGen == frameFence.currentSnapshot().frameGen,
               inputTap.quietTracker.isQuiet(for: .pointer) {
                // Do not commit a drag at an unverified destination. Roll back to
                // its origin and explicitly report uncertainty without waiting for
                // a screenshot. A new physical interruption owns the cursor.
                let result = modifierTracker.releaseForCommand {
                    self.currentInterruptionRevision() == revision &&
                        self.frameFence.currentSnapshot().frameGen == drag.frameGen &&
                        self.inputTap.quietTracker.isQuiet(for: .pointer)
                }
                if !result.ok && result.code != .effectUnknown { _ = modifierTracker.releaseIfPermitted() }
            } else {
                _ = modifierTracker.releaseIfPermitted()
            }
            if !modifierTracker.snapshotHeld().isEmpty {
                // A failed emergency release cannot be retried by a normal
                // drag defer without rechecking the release permission.
                modifierTracker.preserveFailedRelease()
                onUncertainRelease(.executionFailed)
            } else if drag != nil { onUncertainRelease(.effectUnknown) }
            return epoch
        }
    }

    /// Check late arrivals as well as work already queued at speech onset.
    /// Releasing the hold never releases the old observation.
    private func speechBlocks(_ payload: ComputerCommandsPayload) -> Bool {
        guard payload.mode != .dryRun else { return false }
        let needsInput = payload.cmds.contains { $0.verb.lowercased() != "release" }
        let onlyOpen = !payload.cmds.isEmpty && payload.cmds.allSatisfy {
            let v = $0.verb.lowercased()
            return v == "open" || v == "release"
        }
        let updates = (payload.streamUpdates ?? []).filter { $0.op != .cancelled }
        guard needsInput || !updates.isEmpty else { return false }
        if isHeldForVoice() { return !onlyOpen }
        guard let onset = stateLock.withLock({ lastSpeechOnset }) else { return false }
        // Launching an app or URL does not depend on pixel coordinates from a
        // post-speech screenshot, so static-screen captures must not block `open`.
        if onlyOpen && updates.isEmpty { return false }
        // Wall-clock time cannot prove an observation followed speech.
        func stale(_ mono: Double?) -> Bool {
            guard let mono, mono.isFinite else { return true }
            return mono <= onset
        }
        if needsInput && stale(payload.inputCaptureMonotonicMs) { return true }
        return updates.contains { update in
            if update.inputCaptureMonotonicMs != nil || update.inputCaptureNtpMs != nil {
                return stale(update.inputCaptureMonotonicMs)
            }
            return stale(payload.inputCaptureMonotonicMs)
        }
    }

    public func isHeldForVoice() -> Bool {
        stateLock.withLock { isHeldBySpeech }
    }

    func awaitsSpeechReply(_ sequence: UInt64) -> Bool {
        stateLock.withLock { pendingSpeechSequence == sequence }
    }

    public func currentActiveTypingID() -> String? {
        stateLock.withLock { activeTypingID }
    }

    /// A physical interruption invalidates captures at the same timestamp.
    @discardableResult
    public func recordInterruption(
        monotonicMs: Double = SkydiveProtocolConstants.monotonicNowMs(),
        ntpMs: Double = SkydiveProtocolConstants.ntpNowMs()
    ) -> UInt64 {
        advanceCaptureFence(earliest: monotonicMs.nextUp)
    }

    /// Only the accepted first capture of a new display generation is
    /// inclusive. A simultaneous physical interruption always wins.
    func recordDisplayBoundary(firstCaptureMs: Double) {
        _ = advanceCaptureFence(earliest: firstCaptureMs)
    }

    private func advanceCaptureFence(earliest: Double) -> UInt64 {
        inputTap.cancelPointerReturn()
        return stateLock.withLock {
            interruptionRev &+= 1
            earliestCaptureMonotonicMs = max(earliestCaptureMonotonicMs, earliest)
            activeTypingID = nil
            cancelGeneration &+= 1
            return interruptionRev
        }
    }

    public func isStaleContext(
        captureMonotonicMs: Double?,
        captureNtpMs: Double?
    ) -> Bool {
        let earliest = stateLock.withLock { earliestCaptureMonotonicMs }
        guard earliest > 0 else { return false }
        guard let mono = captureMonotonicMs, mono.isFinite else { return true }
        return mono < earliest
    }

    /// True when the user physically clicked, dragged, scrolled, or typed (`keyDown`)
    /// into an external window AFTER the planning frame was captured [WHI-2025].
    /// Excludes `.mouseMoved`, `.keyUp`, `*MouseUp`, `.flagsChanged`, and composer/menu input.
    public func hasExternalMutatingInputAfter(captureMonotonicMs: Double?) -> Bool {
        let externalAt = inputTap.lastExternalMutatingInputMonotonicMs
        guard externalAt > 0 else { return false }
        guard let mono = captureMonotonicMs, mono.isFinite else { return true }
        return mono < externalAt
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
        let (cancelled, lease) = stateLock.withLock { (cancelGeneration != expectedGeneration, leaseIsCurrent) }
        return cancelled || lease?() == false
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
            let eased = PointerKinematics.smoothstep(rawT)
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

    public static func buildWaypointDragTrajectory(
        from start: CGPoint,
        waypoints: [CGPoint]
    ) -> [DragTrajectoryStep] {
        guard !waypoints.isEmpty else { return [] }
        let startIndex: Int
        if let first = waypoints.first, hypot(first.x - start.x, first.y - start.y) < 0.5, waypoints.count > 1 {
            startIndex = 1
        } else {
            startIndex = 0
        }
        var result: [DragTrajectoryStep] = []
        result.reserveCapacity(waypoints.count - startIndex)
        var prevX = start.x.rounded()
        var prevY = start.y.rounded()
        for idx in startIndex..<waypoints.count {
            let p = waypoints[idx]
            let curX = p.x.rounded()
            let curY = p.y.rounded()
            let dx = Int64(curX - prevX)
            let dy = Int64(curY - prevY)
            prevX = curX
            prevY = curY
            result.append(DragTrajectoryStep(point: p, deltaX: dx, deltaY: dy))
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
        return clampedRequested
    }

    private func waitForChannelQuiet(_ channel: InputChannel, generation: UInt64) -> Bool {
        while true {
            if isCancelled(generation) {
                return false
            }
            let remainingMs = inputTap.quietTracker.remainingQuietMs(for: channel)
            guard remainingMs.isFinite else { return false }
            if remainingMs <= 0 {
                return !isCancelled(generation)
            }
            let sliceSec = min(remainingMs / 1000.0, 0.025)
            Thread.sleep(forTimeInterval: sliceSec)
        }
    }

    private func guardianTarget(_ cmd: ComputerCommand, mode: SkydiveMode, inputPID: pid_t?,
                                bundle: String?, at point: CGPoint? = nil,
                                pinnedWindow: CGWindowID? = nil) -> NativeGuardian.Target? {
        guard let frontPID = frontmostPIDProvider() else { return nil }
        let pid: pid_t
        var effectivePinned = pinnedWindow
        if mode == .background {
            guard let resolved = resolveBackgroundPID(at: point, preferredBundleID: bundle, capturePID: inputPID)
            else { return nil }
            pid = resolved
        } else if inputPID == nil, let point, let hit = pinForeground(at: point, captured: nil) {
            pid = hit.pid
            if effectivePinned == nil { effectivePinned = hit.windowID }
        } else {
            guard inputPID == nil || inputPID == frontPID else { return nil }
            pid = frontPID
        }
        guard !isPIDProtected(pid) else { return nil }
        let anchor = point ?? cmd.target.map { CGPoint(x: $0.x, y: $0.y) }
        return NativeGuardian.Target.read(frontPID: frontPID, pid: pid, point: anchor,
                                          defaultAction: NativeGuardian.isDefaultAction(cmd),
                                          windowAccess: axBuilder.currentWindowAccess, pinnedWindow: effectivePinned,
                                          bundleID: appBundleID(for: pid) ?? bundle)
    }

    // All blocking reads run on the existing serial command queue. A capture is
    // never made on the event tap, and a wire value cannot supply the pixels.
    private func guardianEvidence(_ request: ConfirmRequestPayload) -> NativeGuardian.Evidence? {
        let snapshot = frameFence.currentSnapshot()
        let command = request.command
        guard !inputTap.menuActive, !isHeldForVoice(), !secureInputChecker(), AXIsProcessTrusted(),
              !privacyPolicy.isProtectedBundleID(frontmostBundleIDProvider()),
              !privacyPolicy.isProtectedBundleID(request.targetBundleId),
              snapshot.frameGen == request.frameGen,
              command.target?.display == nil || command.target?.display == snapshot.displayID,
              let points = NativeGuardian.points(for: command) else { return nil }
        let access = axBuilder.currentWindowAccess
        func read(_ point: CGPoint?) -> NativeGuardian.Target? {
            var pinned: CGWindowID?
            if let point {
                guard snapshot.displayRect.contains(point), !access.containsExcludedPoint(point) else { return nil }
                if request.mode == .drive {
                    guard let hit = pinForeground(at: point, captured: request.inputCapturePID),
                          access.permits(pid: hit.pid, windowID: hit.windowID) else { return nil }
                    pinned = hit.windowID
                }
            }
            return guardianTarget(command, mode: request.mode, inputPID: request.inputCapturePID,
                                  bundle: request.targetBundleId, at: point, pinnedWindow: pinned)
        }
        guard let target = read(points.first), !target.secure, !backgroundSecureFieldChecker(target.pid) else { return nil }
        let destination = points.count == 2 ? read(points[1]) : nil
        if points.count == 2 {
            guard let destination, !destination.secure, destination.pid == target.pid else { return nil }
        }
        guard let app = NSRunningApplication(processIdentifier: target.pid), !app.isTerminated,
              let bundle = app.bundleIdentifier, !bundle.isEmpty,
              request.targetBundleId == nil || request.targetBundleId == bundle,
              var live = NativeGuardian.Evidence.review(command, target: target, destination: destination, bundle: bundle,
                focus: { axBuilder.currentMailFocus(pid: target.pid, allowDialog: true) },
                window: NativeGuardian.Target.window,
                selection: { focused, role, window in
                    NativeGuardian.Target.mailSelection(focused, role: role, window: window,
                                                        pid: target.pid, access: access)
                }), access == axBuilder.currentWindowAccess else { return nil }
        guard !points.isEmpty && live.needsPatch else { return live }
        guard request.mode == .drive, let seq = request.frameSeq, seq > 0,
              points.allSatisfy({ clickMatches($0, seq) }),
              let patches = guardianPatches?(points, target.pid, request.frameGen),
              patches.count == points.count, access == axBuilder.currentWindowAccess,
              !secureInputChecker(), !isHeldForVoice() else { return nil }
        live.patches = patches
        return live
    }

    func stageConfirmation(_ request: ConfirmRequestPayload, ifUnchanged epoch: UInt64) -> Bool {
        let revision = currentInterruptionRevision()
        guard guardian.currentEpoch == epoch, let evidence = guardianEvidence(request),
              revision == currentInterruptionRevision(),
              frameFence.currentSnapshot().frameGen == request.frameGen else { return false }
        return guardian.stage(request, evidence: evidence, revision: revision, ifUnchanged: epoch)
    }

    func verifyTab(_ permit: NativeGuardian.Permit) -> NativeGuardian.Resolution? {
        let live = guardian.currentEpoch == permit.epoch ? guardianEvidence(permit.request) : nil
        return guardian.finishTab(permit, live: live, revision: currentInterruptionRevision(),
                                  frame: frameFence.currentSnapshot().frameGen)
    }

    private func guardianDenied() -> CommandExecutionOutcome {
        CommandExecutionOutcome(ok: false, error: "guardian_denied", status: .skipped, code: .executionFailed)
    }

    // A focus reference can only narrow a single plain input. It is neither
    // an instruction to focus a control nor a substitute for Guardian.
    static func isBoundInput(_ payload: ComputerCommandsPayload) -> Bool {
        guard payload.mode == .drive, payload.frameSeq > 0, let pid = payload.inputCapturePID, pid > 1,
              let bundle = payload.targetBundleId,
              AXSnapshotBuilder.browserBundles.contains(bundle) || AXSnapshotBuilder.itemEditorBundles.contains(bundle),
              payload.cmds.count == 1, let command = payload.cmds.first,
              let ref = command.inputFocus, !ref.tableId.isEmpty, ref.tableId != "latest",
              ref.index > 0, ref.cueIndex == nil, command.element == nil, command.target == nil,
              command.endTarget == nil, command.clickCount == nil,
              command.args.count == 1, let input = command.args[0].stringValue
        else { return false }
        switch command.verb {
        case "type":
            guard !input.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty, input.count <= 160 else { return false }
            var forbidden = CharacterSet.controlCharacters.union(.newlines)
            if bundle == "com.apple.Notes" { forbidden.remove(charactersIn: "\n") }
            return input.rangeOfCharacter(from: forbidden) == nil &&
                (!AXSnapshotBuilder.itemEditorBundles.contains(bundle) || !AXSecurityFilter.isHighEntropyToken(input))
        case "press": return ["return", "enter"].contains(input.lowercased())
        default: return false
        }
    }

    public func execute(
        payload: ComputerCommandsPayload,
        turnGeneration: UInt64? = nil,
        leaseIsCurrent: (@Sendable () -> Bool)? = nil
    ) -> CommandExecutionOutcome {
        stateLock.withLock { self.leaseIsCurrent = leaseIsCurrent }
        defer { stateLock.withLock { self.leaseIsCurrent = nil } }
        // A single receipt covers an entire payload. A failed later operation must
        // not turn an earlier successful mutation into a retryable skipped batch.
        var didDispatch = false
        let outcome = executeBatch(payload, turnGeneration: turnGeneration, didDispatch: &didDispatch)
        return !outcome.ok && didDispatch ? outcome.withUnknownEffect() : outcome
    }

    private func executeBatch(
        _ payload: ComputerCommandsPayload, turnGeneration: UInt64?, didDispatch: inout Bool
    ) -> CommandExecutionOutcome {
        let permit = guardian.claim(payload)
        if payload.checkId != nil && permit == nil { return staleInput() }
        if payload.cmds.contains(where: { $0.inputFocus != nil }), !Self.isBoundInput(payload) {
            return staleInput()
        }
        if let deadline = permit?.request.expiresAtMs, Date().timeIntervalSince1970 * 1000 >= deadline {
            return staleInput()
        }
        // Never combine timed review with a stream, a permit, or a physical action.
        if payload.cmds.contains(where: { $0.verb.lowercased() == "confirm" }) ||
            payload.streamUpdates?.contains(where: { $0.command?.verb.lowercased() == "confirm" }) == true {
            guard permit == nil, payload.cmds.count == 1, payload.streamUpdates?.isEmpty != false,
                  !guardian.isPending else { return guardianDenied() }
        }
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
        if speechBlocks(payload) {
            return CommandExecutionOutcome(
                ok: false,
                error: "stale_context",
                observed: ["via": isHeldForVoice() ? "speech_hold" : "speech_onset_stale"],
                status: .skipped,
                code: .staleContext
            )
        }
        if payload.isHeldInputCleanup {
            return modifierTracker.releaseForCommand(cleanup: payload) { !self.isCancelled(activeGen) }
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

        // Stream traffic only paints previews or cancels them. A completed,
        // approved command travels in its own cmds payload, never in ready.
        if let updates = payload.streamUpdates, !updates.isEmpty,
           !payload.cmds.isEmpty || updates.contains(where: { $0.command != nil }) {
            return CommandExecutionOutcome(ok: false, error: "stream_input_denied", status: .skipped)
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
                let nonMutatingVerbs: Set<String> = ["open", "wait", "sleep", "release", "inspect"]
                let streamMutatesExternal: Bool = payload.mode == .drive && (
                    update.commandType == "type" ||
                    (update.command.map {
                        let v = $0.verb.lowercased()
                        return ModePolicy.actingVerbs.contains(v) && !nonMutatingVerbs.contains(v)
                    } ?? false)
                )
                if update.op != .cancelled && (
                    isStaleContext(captureMonotonicMs: effMono, captureNtpMs: effNtp) ||
                    (streamMutatesExternal && hasExternalMutatingInputAfter(captureMonotonicMs: effMono))
                ) {
                    let externalSuperseded = streamMutatesExternal &&
                        hasExternalMutatingInputAfter(captureMonotonicMs: effMono) &&
                        !isStaleContext(captureMonotonicMs: effMono, captureNtpMs: effNtp)
                    stateLock.withLock {
                        if activeTypingID == update.commandId {
                            activeTypingID = nil
                        }
                    }
                    visuals?.cancelStreamingAnnotation(commandId: update.commandId)
                    return CommandExecutionOutcome(
                        ok: false,
                        error: externalSuperseded ? "user_input_superseded_frame" : "stale_context",
                        observed: ["via": externalSuperseded ? "external_input_stale" : "stale_context"],
                        status: .skipped,
                        code: .staleContext,
                        heldModifiers: modifierTracker.snapshotAIHeldModifiers()
                    )
                }
                let streamOutcome = executeStreamUpdate(update, payload: payload, frontBundle: frontBundle)
                if !streamOutcome.ok { return streamOutcome }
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
                   !axBuilder.hitTestsToElement(tableId: elRef.tableId, index: elRef.index,
                                               at: Self.boundClickPoint(cmd, in: fenceSnapshot) ?? info.center) {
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
                let nonMutatingVerbs: Set<String> = ["open", "wait", "sleep", "release", "inspect"]
                if payload.mode == .drive && !nonMutatingVerbs.contains(verb) &&
                    hasExternalMutatingInputAfter(captureMonotonicMs: payload.inputCaptureMonotonicMs) {
                    return CommandExecutionOutcome(
                        ok: false,
                        error: "user_input_superseded_frame",
                        observed: [
                            "via": "external_input_stale",
                            "skipped_before_down": "external_input_after_frame",
                        ],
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

            if payload.mode != .dryRun && verb == "move" && modifierTracker.currentMouseHold() != nil {
                // A failed drag segment must release the original button. Its
                // up event can complete a click even in a separate batch.
                didDispatch = true
            }
            let stepResult = executeSingle(
                cmd,
                mode: payload.mode,
                targetBundleId: payload.targetBundleId,
                inputPID: payload.inputCapturePID,
                frameSeq: payload.frameSeq,
                batchSeq: payload.batchSeq,
                snapshot: fenceSnapshot,
                generation: activeGen,
                permit: permit,
                sleepMode: forceRelativeWait ? "fixed" : payload.sleepMode,
                captureMonotonicMs: payload.inputCaptureMonotonicMs,
                captureNtpMs: payload.inputCaptureNtpMs
            )
            if stepResult.ok, !isCancelled(activeGen),
               cmd.verb == "click" || cmd.verb == "double" || (cmd.verb == "press" && cmd.element != nil) {
                let center = cmd.element.flatMap { axBuilder.elementTargetInfo(tableId: $0.tableId, index: $0.index)?.center }
                let requested = payload.mode == .drive ? Self.boundClickPoint(cmd, in: fenceSnapshot) : nil
                if let pt = stepResult.lastPointerPoint ?? requested ?? center ?? resolvePoint(cmd: cmd, snapshot: fenceSnapshot) {
                    visuals?.animateCursorClick(at: pt)
                }
            }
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
            }
            if stepResult.changesBatchSurface(verb: verb) { previousChangedSurface = true }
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
                    observedMonotonicMs: stepResult.observedMonotonicMs,
                    localVisionProcessMs: stepResult.localVisionProcessMs,
                    visualOutcome: stepResult.visualOutcome,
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
                if payload.mode != .dryRun && Self.mutatesInput(verb) { didDispatch = true }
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
            observedMonotonicMs: lastOutcome.observedMonotonicMs,
            localVisionProcessMs: lastOutcome.localVisionProcessMs,
            visualOutcome: lastOutcome.visualOutcome,
            postState: accumulatedPostState.isEmpty ? lastOutcome.postState : accumulatedPostState,
            lastPointerPoint: batchLastPointerPoint ?? lastOutcome.lastPointerPoint
        )
    }

    private static func mutatesInput(_ verb: String) -> Bool {
        ModePolicy.actingVerbs.contains(verb) && !["wait", "sleep", "confirm", "inspect", "move", "release"].contains(verb)
    }

    private func executeStreamUpdate(
        _ update: StreamingCommandUpdate,
        payload: ComputerCommandsPayload,
        frontBundle: String?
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
            if cmdType == "type" || currentActiveTypingID() == update.commandId {
                stateLock.withLock { if activeTypingID == update.commandId { activeTypingID = nil } }
                if payload.mode == .background,
                   let pid = resolveBackgroundPID(at: nil, preferredBundleID: payload.targetBundleId, capturePID: payload.inputCapturePID),
                   backgroundSecureFieldChecker(pid) {
                    return CommandExecutionOutcome(ok: false, error: "secure_input", nackReason: "secure_input",
                                                   status: .skipped, code: .secureInput)
                }
                return CommandExecutionOutcome(ok: false, error: "stream_input_denied", status: .skipped)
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
            stateLock.withLock { if activeTypingID == update.commandId { activeTypingID = nil } }
            visuals?.cancelStreamingAnnotation(commandId: update.commandId)
            return CommandExecutionOutcome(
                ok: true,
                observed: ["via": "stream_cancelled", "command_id": update.commandId],
                status: .skipped,
                code: .cancelled,
                heldModifiers: modifierTracker.snapshotAIHeldModifiers()
            )

        case .ready:
            if cmdType == "type" || currentActiveTypingID() == update.commandId {
                stateLock.withLock { if activeTypingID == update.commandId { activeTypingID = nil } }
                return CommandExecutionOutcome(ok: false, error: "stream_input_denied", status: .skipped)
            }
            if cmdType == "ink" || cmdType == "label" {
                visuals?.finalizeStreamingAnnotation(commandId: update.commandId)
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
        batchSeq: UInt64?,
        snapshot: DisplayFrameSnapshot,
        generation: UInt64,
        permit: NativeGuardian.Permit? = nil,
        sleepMode: String? = nil,
        captureMonotonicMs: Double? = nil,
        captureNtpMs: Double? = nil
    ) -> CommandExecutionOutcome {
        if isCancelled(generation) {
            return CommandExecutionOutcome(ok: false, error: "cancelled", status: .skipped, code: .cancelled)
        }
        func canAct() -> Bool {
            !isCancelled(generation) && frameFence.currentSnapshot().frameGen == snapshot.frameGen
        }
        let verb = cmd.verb.lowercased()
        let targetPID = mode == .background ? inputPID : nil
        if ["move", "drag", "click", "double", "scroll"].contains(verb) || cmd.element != nil {
            placement = nil
        }
        let held = modifierTracker.activeModifiers(targetPID: targetPID)
        let keyboardActivation = held.isEmpty && NativeGuardian.activationKey(cmd) != nil
        let activatesControl = ["click", "double", "select"].contains(verb) ||
            (verb == "press" && cmd.element != nil) || keyboardActivation
        let bundle: String?
        if mode == .background {
            bundle = inputPID.flatMap { NSRunningApplication(processIdentifier: $0)?.bundleIdentifier }
                ?? targetBundleId ?? currentBackgroundTarget().bundleID
        } else {
            bundle = frontmostBundleIDProvider()
        }
        let mail = NativeGuardian.isMail(bundle)
        let mailDelete = mail && NativeGuardian.isDeleteKey(cmd)
        let mailEdit = (mode == .drive || mode == .background) &&
            (mail || NativeGuardian.isMail(targetBundleId)) && NativeGuardian.requiresMailEditor(cmd, held: held)
        func isMailTextEdit() -> Bool {
            guard mailDelete, mode == .drive, NativeGuardian.isPlainDelete(cmd, held: held),
                  let inputPID, inputPID == frontmostPIDProvider(), bundle == frontmostBundleIDProvider(),
                  modifierTracker.activeModifiers(targetPID: nil).isEmpty else { return false }
            return axBuilder.isCurrentMailEditor(pid: inputPID, frameSeq: frameSeq) &&
                inputPID == frontmostPIDProvider() && !secureInputChecker() && canAct()
        }
        if permit == nil && (mode == .drive || mode == .background) &&
            NativeGuardian.requiresApproval(cmd, bundle: bundle, held: held) && !isMailTextEdit() {
            return guardianDenied()
        }

        // A final cheap check under the press ledger lock closes the gap between
        // screenshot completion and input. It must never perform a blocking AX read.
        func permitLive() -> Bool {
            guard let permit else { return true }
            return guardian.isLive(permit, revision: currentInterruptionRevision(),
                                   frame: frameFence.currentSnapshot().frameGen)
        }

        // Check after waits, at the AX mutation or immediately before mouse/key down.
        // A changed label/selection or a newly focused password field revokes approval.
        func mayDeliver(at point: CGPoint?) -> Bool {
            guard canAct(), !secureInputChecker() else { return false }
            if mode == .drive && verb != "release" && verb != "open" {
                guard !inputTap.ownsKeyboard else { return false }
                if let inputPID, frontmostPIDProvider() != inputPID { return false }
            }
            let access = axBuilder.currentWindowAccess
            if let point, ["click", "double", "drag", "scroll", "hold", "press", "hold_until", "trigger_once"].contains(verb),
               access.containsExcludedPoint(point) { return false }
            if let permit {
                guard permitLive(), let points = NativeGuardian.points(for: cmd) else { return false }
                if let point, !points.contains(where: { hypot($0.x - point.x, $0.y - point.y) <= 0.5 }) { return false }
                let live = guardianEvidence(permit.request)
                return guardian.isCurrent(permit, live: live, revision: currentInterruptionRevision(),
                                          frame: frameFence.currentSnapshot().frameGen) && canAct()
            }
            let pointDestination = (mode == .drive && inputPID == nil)
                ? point.flatMap { pinForeground(at: $0, captured: nil) }
                : nil
            let pid = inputPID ?? (mode == .background ? targetPID : (pointDestination?.pid ?? frontmostPIDProvider()))
            let pointBundle = pointDestination.flatMap { appBundleID(for: $0.pid) } ?? bundle
            let needsWindow = pid.map { access.requiresWindow(for: $0) } ?? false
            if NativeGuardian.isDeleteKey(cmd) {
                // Recheck after waiting for keyboard quiet, even for a payload
                // that was originally routed to a different foreground app.
                let now = mode == .drive ? frontmostBundleIDProvider() : bundle
                if (mailDelete || NativeGuardian.isMail(now)) && !isMailTextEdit() { return false }
            }
            if activatesControl || point != nil || needsWindow {
                let mailActivation = NativeGuardian.isMail(pointBundle) && activatesControl
                var live = guardianTarget(cmd, mode: mode, inputPID: inputPID, bundle: targetBundleId, at: point)
                if mailActivation && live == nil && canAct() && !secureInputChecker() {
                    live = guardianTarget(cmd, mode: mode, inputPID: inputPID, bundle: targetBundleId, at: point)
                }
                if let live {
                    if (activatesControl || point != nil) &&
                        live.blocksUnapprovedInput(keyboardActivation: keyboardActivation) { return false }
                    if mailActivation && !live.hasControlIdentity {
                        guard mode == .drive, verb == "select", let ref = cmd.element, let inputPID,
                              axBuilder.isSelectableMailRow(ref, pid: inputPID, frameSeq: frameSeq) else { return false }
                    }
                } else if needsWindow || mailActivation {
                    return false
                }
            }
            if ["type", "set_value", "press", "hold", "hold_until", "trigger_once"].contains(verb), cmd.element == nil,
               let pid, backgroundSecureFieldChecker(pid) { return false }
            return canAct()
        }
        func canDeliver() -> Bool {
            guard mayDeliver(at: nil) else { return false }
            if let ref = cmd.inputFocus, verb == "press" {
                guard let inputPID, held.isEmpty, let targetBundleId, targetBundleId == frontmostBundleIDProvider(),
                      axBuilder.isCurrentInput(ref, pid: inputPID, bundle: targetBundleId, frameSeq: frameSeq, submit: true)
                else { return false }
                return frontmostPIDProvider() == inputPID && !secureInputChecker() && canAct()
            }
            guard mailEdit else { return true }
            // Reuse the frame's AX identity after keyboard waits, at every
            // shortcut key-down and immediately before invoking a menu item.
            guard mail, let inputPID, axBuilder.isCurrentMailEditor(pid: inputPID, frameSeq: frameSeq),
                  !secureInputChecker(), canAct() else { return false }
            return mode != .drive || (!inputTap.ownsKeyboard && frontmostPIDProvider() == inputPID)
        }
        if (permit != nil || mailEdit) && !canDeliver() { return staleInput() }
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

        case "point", "circle", "arrow", "line", "highlight", "box", "rect", "fill", "step", "label":
            if let draw = buildInkPayload(from: cmd, snapshot: snapshot) {
                visuals?.drawInk(payload: draw)
            }
            return CommandExecutionOutcome(ok: true, observed: ["via": "overlay"])

        case "confirm":
            if cmd.args == [.string("cancel")] {
                if mode == .drive { clickPacing.finish(tab: false) }
                return CommandExecutionOutcome(ok: true, observed: ["via": "confirm.cancel"])
            }
            guard mode == .drive || mode == .dryRun, cmd.args.count == 4,
                  let duration = cmd.args[0].doubleValue, let action = cmd.args[3].stringValue,
                  cmd.target != nil, cmd.element == nil, cmd.endTarget == nil,
                  let point = resolvePoint(cmd: cmd, snapshot: snapshot),
                  let review = ClickReview(point: point, milliseconds: duration, action: action,
                                           showsTab: inputTap.canUseReverseVirtualFocus()) else {
                return CommandExecutionOutcome(ok: false, error: "invalid_review")
            }
            if mode == .dryRun { return CommandExecutionOutcome(ok: true, observed: ["via": "confirm.dry_run"]) }
            guard modifierTracker.snapshotHeld().isEmpty, let display = visuals as? ClickReviewDisplay else {
                return CommandExecutionOutcome(ok: false, error: "review_cancelled", status: .skipped, code: .reviewCancelled)
            }
            return clickPacing.perform(review, display: display, valid: {
                canAct() && !self.inputTap.menuActive && !self.guardian.isPending && !self.isHeldForVoice() && !self.secureInputChecker()
            }, requestPicture: { self.requestReviewPicture?() })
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
                        appActivated: resolved.bundleID,
                        focusChanged: true,
                        windowOpened: true
                    )
                )
            }
            guard let targetKind = resolved.kind else {
                return CommandExecutionOutcome(ok: false, error: "open_app_failed")
            }
            let activate = (mode == .drive)
            return openTargetSynchronously(targetKind, activate: activate, canDeliver: canDeliver)

        case "window":
            guard let parsed = WindowGeometryClamp.parse(args: cmd.args) else {
                return CommandExecutionOutcome(ok: false, error: "invalid_window_args")
            }
            if let appName = parsed.appName {
                if privacyPolicy.isProtectedAppName(appName) || privacyPolicy.isProtectedBundleID(appName) {
                    return CommandExecutionOutcome(ok: false, error: "protected_app", nackReason: "protected_app")
                }
            }
            if mode == .dryRun {
                return CommandExecutionOutcome(ok: true, observed: ["via": "dry-run"])
            }
            guard isAXTrusted() else {
                return CommandExecutionOutcome(ok: false, error: "tcc_denied", nackReason: "tcc_denied")
            }
            let targetPID: pid_t?
            if let appName = parsed.appName {
                let resolved = resolveOpenTarget(appName)
                if resolved.isProtected {
                    return CommandExecutionOutcome(ok: false, error: "protected_app", nackReason: "protected_app")
                }
                targetPID = runningPIDForNameOrBundle(appName)
                    ?? resolved.bundleID.flatMap { runningPIDForNameOrBundle($0) }
            } else if mode == .background {
                targetPID = resolveBackgroundPID(at: nil, preferredBundleID: targetBundleId, capturePID: inputPID)
            } else {
                let candidate = frontmostPIDProvider()
                if let candidate, candidate > 0, candidate != ownPID {
                    targetPID = candidate
                } else {
                    targetPID = SharedPointer.windows().first(where: {
                        $0.layer == 0 && $0.owner != ownPID && !isPIDProtected($0.owner) &&
                            $0.bounds.width >= 80 && $0.bounds.height >= 60
                    })?.owner
                }
            }
            guard let pid = targetPID, pid > 0, pid != ownPID else {
                return CommandExecutionOutcome(ok: false, error: "window_target_not_found")
            }
            if isPIDProtected(pid) {
                return CommandExecutionOutcome(ok: false, error: "protected_app", nackReason: "protected_app")
            }
            if mode == .drive, parsed.appName != nil,
               let running = NSRunningApplication(processIdentifier: pid), !running.isTerminated,
               frontmostPIDProvider() != pid {
                _ = running.activate(options: [])
            }
            let result = AXWindowGeometryHelper.apply(
                pid: pid,
                op: parsed.op,
                activeDisplayID: snapshot.displayID,
                canAct: canDeliver
            )
            guard result.ok else {
                return CommandExecutionOutcome(
                    ok: false,
                    error: result.error ?? "window_adjust_failed",
                    status: result.error == "cancelled" ? .skipped : .error,
                    code: result.error == "cancelled" ? .cancelled : .executionFailed
                )
            }
            var observed: [String: String] = ["via": "ax-window", "pid": String(pid)]
            if let after = result.after {
                observed["window_rect"] = AXWindowGeometryHelper.formatRect(after)
            }
            if let visible = result.visible {
                observed["visible_rect"] = AXWindowGeometryHelper.formatRect(visible)
            }
            return CommandExecutionOutcome(ok: true, observed: observed)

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
            if mailEdit && pid != inputPID { return staleInput() }
            let menuResult = axBuilder.performMenuPath(pid: pid, path: menuPath, canAct: canDeliver)
            switch menuResult {
            case .failure(.cancelled) where mailEdit && canAct():
                return staleInput()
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
            guard waitForChannelQuiet(.keyboard, generation: generation) else { return cancelledInput() }
            let setResult = axBuilder.performSetValue(tableId: elRef.tableId, index: elRef.index, text: text, canAct: canDeliver)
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
            let mailFrame = mode == .drive && mail && inputPID != nil && held.isEmpty ? frameSeq : nil
            let selResult = axBuilder.performSelect(tableId: elRef.tableId, index: elRef.index,
                                                    mailFrameSeq: mailFrame, mayCommit: {
                canAct() && permitLive() && !self.secureInputChecker() && !self.inputTap.ownsKeyboard &&
                    self.frontmostPIDProvider() == inputPID
            }, canAct: canDeliver)
            switch selResult {
            case .success:
                if let elInfo {
                    setBoundTarget(bundleID: elInfo.bundleID, pid: elInfo.pid)
                }
                return CommandExecutionOutcome(
                    ok: true,
                    observed: ["via": "ax-select"],
                    postState: mail ? nil : CommandPostState(focusChanged: true, valueChanged: true)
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
            let scrollResult = axBuilder.performScrollTo(tableId: elRef.tableId, index: elRef.index, canAct: canDeliver)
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
            let hold = mode == .dryRun ? nil : modifierTracker.currentMouseHold()
            var keepHeld = false
            defer {
                if let hold, !keepHeld, AXIsProcessTrusted() { cancelHeldMouse(hold) }
            }
            guard let requested = resolvePoint(cmd: cmd, snapshot: snapshot), requested.x.isFinite, requested.y.isFinite else {
                return CommandExecutionOutcome(ok: false, error: "missing_target_point")
            }
            let pt: CGPoint
            if mode == .drive, hold == nil {
                guard let visible = resolvePointerBoundary(requested, freeMove: true,
                                                           displayID: snapshot.displayID) else { return staleInput() }
                pt = visible
            } else {
                pt = requested
            }
            var speed: Double?
            if cmd.args.count > 2 {
                guard cmd.args.count == 3, let value = cmd.args[2].doubleValue, value.isFinite, value >= 1 else {
                    return CommandExecutionOutcome(ok: false, error: "invalid_move_speed")
                }
                speed = value
            }
            let dist = PointerKinematics.distance(currentCursor, pt)
            let moveDur = PointerKinematics.durationSeconds(
                distancePt: dist, mode: currentPointerSpeedMode(), explicitSpeedPtPerSec: speed, dragging: hold != nil
            )
            guard dist.isFinite, moveDur <= PointerKinematics.maximumMoveDuration else {
                return CommandExecutionOutcome(ok: false, error: "move_duration_exceeded")
            }
            if mode == .dryRun {
                currentCursor = pt
                visuals?.animateCursorMove(to: pt, duration: moveDur)
                return CommandExecutionOutcome(ok: true, observed: ["via": "dry-run"])
            }
            if !waitForChannelQuiet(.pointer, generation: generation) {
                return CommandExecutionOutcome(ok: false, error: "cancelled", status: .skipped, code: .cancelled)
            }
            if let hold {
                guard AXIsProcessTrusted() else {
                    return CommandExecutionOutcome(ok: false, error: "tcc_denied", nackReason: "tcc_denied")
                }
                if let blocked = preparePointer(at: pt, targetPID: mode == .background ? hold.owner : nil,
                                                inputPID: inputPID, generation: generation) {
                    return blocked
                }
                func bound(_ point: CGPoint) -> Bool {
                    mouseHoldIsCurrent(hold, at: point, mode: mode, captured: inputPID, bundle: targetBundleId,
                                       display: cmd.target?.display, generation: generation)
                }
                guard bound(currentCursor), bound(pt) else { return staleInput() }
                guard (permit != nil || mayDeliver(at: currentCursor)), mayDeliver(at: pt) else { return staleInput() }
                let failure = movePointer(to: pt, duration: moveDur, generation: generation,
                                          frameGen: snapshot.frameGen, interpolate: true, dragging: true) { point in
                    guard bound(point), point != pt || mayDeliver(at: point) else { return false }
                    return postHeldDrag(hold, to: point, review: permit, permitLive: permitLive)
                }
                if let failure { return failure }
                keepHeld = true
                return CommandExecutionOutcome(ok: true, observed: ["via": hold.mode == .drive ? "hid-events" : "pid-events"])
            }
            if mode == .background {
                guard let pid = resolveBackgroundPID(at: pt, preferredBundleID: targetBundleId, capturePID: inputPID) else {
                    return missingBackgroundTarget(inputPID)
                }
                if isPIDProtected(pid) {
                    return CommandExecutionOutcome(ok: false, error: "protected_app", nackReason: "protected_app")
                }
                guard let window = SharedPointer.backgroundTarget(at: pt, pid: pid, windows: SharedPointer.windows()) else {
                    return staleInput()
                }
                let failure = movePointer(to: pt, duration: moveDur, generation: generation,
                                          frameGen: snapshot.frameGen, interpolate: false,
                                          mode: .background, destination: window) { point in
                    guard resolveBackgroundPID(at: point, preferredBundleID: targetBundleId, capturePID: inputPID) == pid,
                          !isPIDProtected(pid), canAct(),
                          window.matchesBackground(at: point, windows: SharedPointer.windows()) else { return false }
                    return postMouseMove(to: point, targetPID: pid, windowID: window.windowID)
                }
                if let failure { return failure }
                return CommandExecutionOutcome(ok: true, observed: ["via": "pid-events", "pid": String(pid)])
            }
            guard isAXTrusted() else {
                return CommandExecutionOutcome(ok: false, error: "tcc_denied", nackReason: "tcc_denied")
            }
            if let blocked = preparePointer(at: pt, targetPID: nil, inputPID: inputPID, generation: generation) { return blocked }
            let shared = sharedPointerTarget(at: pt, captured: inputPID)
            if shared == nil, let blocked = globalPointerBlock(at: pt, expectedOwner: inputPID) { return blocked }
            guard canAct(), inputPID == nil || frontmostPIDProvider() == inputPID else { return staleInput() }
            // A path through unrelated windows must never synthesize hover events there.
            let sameWindow = shared != nil && sharedPointerTarget(at: currentCursor, end: pt, captured: inputPID) == shared
            let failure = movePointer(to: pt, duration: moveDur, generation: generation, frameGen: snapshot.frameGen,
                                      interpolate: sameWindow, destination: pt == requested ? shared : nil) { point in
                if let shared {
                    guard sharedPointerTarget(at: point, end: pt, captured: inputPID) == shared else { return false }
                } else {
                    guard inputPID == nil || frontmostPIDProvider() == inputPID,
                          !privacyPolicy.isProtectedBundleID(frontmostBundleIDProvider()),
                          globalPointerBlock(at: point, expectedOwner: inputPID) == nil else { return false }
                }
                guard canAct() else { return false }
                return postMouseMove(to: point, targetPID: nil)
            }
            if let failure { return failure }
            var observed = ["via": "hid-events"]
            if pt != requested {
                observed["pointer_clipped"] = "true"
                observed["pointer_x"] = String(Double(pt.x))
                observed["pointer_y"] = String(Double(pt.y))
            }
            return CommandExecutionOutcome(ok: true, observed: observed, lastPointerPoint: pt != requested ? pt : nil)

        case "click", "double":
            let button = resolveClickButton(cmd)
            let clickCount = cmd.clickCount ?? (verb == "double" ? 2 : 1)

            // Element-targeted click (`click #N` / `double #N`):
            // In drive mode, use the validated center or an explicitly bound
            // position inside the same element. In background mode, keep AXPress first to
            // preserve zero cursor movement and zero focus steal.
            if let elRef = cmd.element {
                let elInfo = axBuilder.elementTargetInfo(tableId: elRef.tableId, index: elRef.index)
                let requested = mode == .drive ? Self.boundClickPoint(cmd, in: snapshot) : nil
                if elRef.preservePoint == true && requested == nil { return staleInput() }
                let pt = requested ?? elInfo?.center ?? resolvePoint(cmd: cmd, snapshot: snapshot)
                if let pt {
                    let moveDur = PointerKinematics.durationSeconds(
                        distancePt: PointerKinematics.distance(currentCursor, pt),
                        mode: currentPointerSpeedMode()
                    )
                    visuals?.animateCursorMove(to: pt, duration: moveDur)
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
                        if let clickPt = requested ?? validated.center ?? pt {
                            return performCoordinateClick(
                                at: clickPt, button: button, clickCount: clickCount, mode: mode,
                                targetBundleId: targetBundleId, preferredPID: validated.pid, inputPID: inputPID, generation: generation, authorize: mayDeliver, permitLive: permitLive
                            ) {
                                self.axBuilder.validatesChoice(elRef, at: clickPt)
                            }
                        }
                    case .failure(let err):
                        return mapAXError(err)
                    }
                }
                if clickCount == 1 && button == "left" {
                    let result = axBuilder.performPress(tableId: elRef.tableId, index: elRef.index, canAct: canDeliver)
                    switch result {
                    case .success:
                        if let elInfo {
                            setBoundTarget(bundleID: elInfo.bundleID, pid: elInfo.pid)
                        }
                        return CommandExecutionOutcome(ok: true, observed: ["via": "ax-press"])
                    case .failure(.actionUnsupported), .failure(.axFailure):
                        guard canAct() else { return cancelledInput() }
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
                return performCoordinateClick(at: clickPt, button: button, clickCount: clickCount, mode: mode, targetBundleId: targetBundleId, preferredPID: elInfo?.pid, inputPID: inputPID, generation: generation, authorize: mayDeliver, permitLive: permitLive) {
                    self.axBuilder.validatesChoice(elRef, at: clickPt, background: mode == .background)
                }
            }

            guard let pt = resolvePoint(cmd: cmd, snapshot: snapshot) else {
                return CommandExecutionOutcome(ok: false, error: "missing_target_point")
            }
            if mode != .dryRun {
                guard waitForChannelQuiet(.click, generation: generation) else { return cancelledInput() }
                guard clickMatches(pt, frameSeq) else { return permit == nil ? supersededImage() : staleInput() }
            }
            let clickMoveDur = PointerKinematics.durationSeconds(
                distancePt: PointerKinematics.distance(currentCursor, pt),
                mode: currentPointerSpeedMode()
            )
            visuals?.animateCursorMove(to: pt, duration: clickMoveDur)
            if mode == .dryRun {
                return CommandExecutionOutcome(ok: true, observed: ["via": "dry-run"])
            }
            var review = ClickFrameResult.valid
            let outcome = performCoordinateClick(
                at: pt, button: button, clickCount: clickCount, mode: mode,
                targetBundleId: targetBundleId, preferredPID: nil, inputPID: inputPID, generation: generation, authorize: mayDeliver, permitLive: permitLive
            ) {
                review = self.checkBeforeDown(pt, frameSeq)
                return review == .valid
            }
            guard permit == nil else { return outcome }
            return checkedClickOutcome(outcome, superseded: review != .valid, generation: generation, review: review)

        case "drag":
            let resolvedWaypoints: [CGPoint]?
            if let rawWaypoints = cmd.waypoints, rawWaypoints.count >= 2 {
                if rawWaypoints.count > 512 {
                    return CommandExecutionOutcome(ok: false, error: "too_many_waypoints")
                }
                var mapped: [CGPoint] = []
                mapped.reserveCapacity(rawWaypoints.count)
                for wp in rawWaypoints {
                    guard wp.x.isFinite, wp.y.isFinite else {
                        return CommandExecutionOutcome(ok: false, error: "invalid_drag_waypoint")
                    }
                    let space = (wp.space ?? "points").lowercased()
                    if space == "norm1000" {
                        let rect = snapshot.displayRect
                        mapped.append(CGPoint(
                            x: rect.minX + max(0, min(1, wp.x / 1000.0)) * rect.width,
                            y: rect.minY + max(0, min(1, wp.y / 1000.0)) * rect.height
                        ))
                    } else {
                        mapped.append(CGPoint(x: wp.x, y: wp.y))
                    }
                }
                resolvedWaypoints = mapped
            } else {
                resolvedWaypoints = nil
            }
            guard let start = resolvedWaypoints?.first ?? resolvePoint(cmd: cmd, snapshot: snapshot, argOffset: 0),
                  let rawEnd = resolvedWaypoints?.last ?? resolveEndPoint(cmd: cmd, snapshot: snapshot) else {
                return CommandExecutionOutcome(ok: false, error: "missing_drag_points")
            }
            var end = rawEnd
            var effectiveWaypoints = resolvedWaypoints
            let activeDragDisplayID: UInt32? = snapshot.displayID != 0 ? snapshot.displayID : nil
            if mode == .drive {
                if let wps = resolvedWaypoints {
                    var clampedWaypoints: [CGPoint] = []
                    clampedWaypoints.reserveCapacity(wps.count)
                    for (idx, pt) in wps.enumerated() {
                        let freeClamp = (idx > 0 && permit == nil)
                        guard let safe = resolvePointerBoundary(pt, freeMove: freeClamp, displayID: activeDragDisplayID) else {
                            return blockedScreenEdge()
                        }
                        clampedWaypoints.append(safe)
                    }
                    effectiveWaypoints = clampedWaypoints
                    if let lastClamped = clampedWaypoints.last {
                        end = lastClamped
                    }
                } else {
                    guard resolvePointerBoundary(start, freeMove: false, displayID: activeDragDisplayID) != nil else {
                        return blockedScreenEdge()
                    }
                    let freeEndClamp = (permit == nil)
                    guard let safeEnd = resolvePointerBoundary(rawEnd, freeMove: freeEndClamp, displayID: activeDragDisplayID) else {
                        return blockedScreenEdge()
                    }
                    end = safeEnd
                }
            }
            let speedMode = currentPointerSpeedMode()
            let approachDur = PointerKinematics.durationSeconds(
                distancePt: PointerKinematics.distance(currentCursor, start),
                mode: speedMode
            )
            let dragDur: TimeInterval
            if let wps = effectiveWaypoints {
                dragDur = max(0.035, 0.0035 * Double(max(1, wps.count - 1)))
            } else {
                dragDur = PointerKinematics.durationSeconds(
                    distancePt: PointerKinematics.distance(start, end),
                    mode: speedMode, dragging: true
                )
            }
            visuals?.animateCursorMove(to: start, duration: approachDur)
            visuals?.animateCursorMove(to: end, duration: max(0.08, dragDur))
            if mode == .dryRun {
                return CommandExecutionOutcome(ok: true, observed: ["via": "dry-run"])
            }
            if !waitForChannelQuiet(.click, generation: generation) {
                return CommandExecutionOutcome(ok: false, error: "cancelled", status: .skipped, code: .cancelled)
            }
            guard isAXTrusted() else {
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
            if targetPID == nil {
                if let startHit = foregroundWindows(at: start).first {
                    if let inputPID, startHit.owner != inputPID { return staleInput() }
                    if isPIDProtected(startHit.owner) {
                        return CommandExecutionOutcome(ok: false, error: "protected_app", nackReason: "protected_app")
                    }
                }
                if inputPID == nil, let endHit = foregroundWindows(at: end).first, isPIDProtected(endHit.owner) {
                    return CommandExecutionOutcome(ok: false, error: "protected_app", nackReason: "protected_app")
                }
            }
            let shared = targetPID == nil ? sharedPointerTarget(at: start, end: end, captured: inputPID) : nil
            let destination = shared ?? targetPID.flatMap {
                SharedPointer.backgroundTarget(at: start, pid: $0, windows: SharedPointer.windows())
            }
            if targetPID != nil && destination == nil { return staleInput() }
            let directStartWindow = destination ?? pinForeground(at: start, captured: inputPID)
            var resizeHaloWindow: SharedPointer.Destination?
            // macOS native window resize grab zones extend ~8-10pt outside CGWindowBounds.
            // Allow a drive-mode drag starting right on the frontmost window's resize halo
            // when no other window sits at `start` and the frontmost app is not protected.
            if directStartWindow == nil,
               mode == .drive,
               permit == nil,
               targetPID == nil,
               destination == nil,
               inputPID == nil,
               foregroundWindows(at: start).isEmpty,
               let frontPID = frontmostPIDProvider(),
               frontPID > 0,
               frontPID != ownPID,
               !isPIDProtected(frontPID) {
                if let candidate = SharedPointer.windows().first(where: {
                    $0.owner == frontPID &&
                    $0.layer == 0 &&
                    $0.bounds.insetBy(dx: -12, dy: -12).contains(start)
                }) {
                    resizeHaloWindow = SharedPointer.Destination(pid: candidate.owner, windowID: candidate.id)
                }
            }
            let startWindow = directStartWindow ?? resizeHaloWindow
            let endWindow = destination ?? pinForeground(at: end, captured: inputPID)
            // Dragging or resizing a window in drive mode legitimately moves/resizes
            // the window under the pointer and may cross desktop space or adjacent
            // non-protected windows. Require startWindow to be pinned to the
            // captured foreground app, and forbid protected drop/intermediate targets.
            let allowWindowMoveDrag =
                mode == .drive &&
                permit == nil &&
                targetPID == nil &&
                destination == nil
            if allowWindowMoveDrag, let endOwner = windowOwnerPID(at: end), isPIDProtected(endOwner) {
                return staleInput()
            }
            if startWindow == nil,
               mode == .drive,
               targetPID == nil,
               inputPID == nil,
               canAct(),
               foregroundWindows(at: start).isEmpty {
                return CommandExecutionOutcome(
                    ok: false,
                    error: "no_window_at_start",
                    observed: ["via": "no_window_at_start"],
                    status: .error,
                    code: .executionFailed
                )
            }
            guard let startWindow, (endWindow != nil || allowWindowMoveDrag), canAct() else { return staleInput() }
            // The two endpoints may belong to distinct windows of the same
            // app, for instance when moving an item between Finder windows.
            func pinned(_ point: CGPoint) -> Bool {
                guard canAct(), !secureInputChecker(),
                      !self.axBuilder.currentWindowAccess.containsExcludedPoint(point) else { return false }
                if let destination { return self.destinationIsCurrent(destination, at: point, mode: mode) }
                if allowWindowMoveDrag && (point != start || resizeHaloWindow != nil) {
                    guard (inputPID == nil || self.frontmostPIDProvider() == startWindow.pid),
                          !self.isPIDProtected(startWindow.pid) else { return false }
                    if let hit = self.foregroundWindows(at: point).first, self.isPIDProtected(hit.owner) {
                        return false
                    }
                    if let owner = self.windowOwnerPID(at: point), self.isPIDProtected(owner) {
                        return false
                    }
                    return true
                }
                let pin = point == start ? startWindow : (point == end ? endWindow : nil)
                guard let hit = self.pinForeground(at: point, captured: inputPID) else { return false }
                return pin == nil || pin == hit
            }
            let drag = SharedPointer.Hold(button: .left, origin: start, mode: mode, owner: startWindow.pid,
                                          destination: startWindow, displayID: snapshot.displayID,
                                          frameGen: snapshot.frameGen, generation: generation)
            let delivery = postMouseDrag(drag, to: end, waypoints: effectiveWaypoints, duration: dragDur, review: permit,
                                         validate: {
                                             // A permit re-reads and compares both endpoints together.
                                             pinned(start) && pinned(end) && mayDeliver(at: start) &&
                                                 (allowWindowMoveDrag || permit != nil || mayDeliver(at: end))
                                         }, validatePoint: pinned, permitLive: permitLive,
                                         validateDrop: {
                                             guard let permit else { return true }
                                             // Dragging can change the source itself. Only the destination
                                             // must still match at drop, including its own pixel proof.
                                             guard permitLive(), !self.secureInputChecker(), !self.isHeldForVoice(),
                                                   let target = permit.evidence.destination,
                                                   let endWindow,
                                                   !self.backgroundSecureFieldChecker(target.pid),
                                                   let live = self.guardianTarget(cmd, mode: mode, inputPID: inputPID,
                                                       bundle: targetBundleId, at: end, pinnedWindow: endWindow.windowID),
                                                   target == live else { return false }
                                             if let original = permit.evidence.patches.last {
                                                 guard let patch = self.guardianPatches?([end], target.pid, snapshot.frameGen)?.first,
                                                       original.matches(patch) else { return false }
                                             }
                                             return permitLive() && pinned(end)
                                         }, send: { self.deliver($0, to: $1, at: $2, pinnedWindow: destination?.windowID) })
            if let failure = delivery.failure(beforeStart: canAct() ? staleInput() : cancelledInput()) { return failure }
            recordDeliveredPosition(end, mode: mode, destination: destination,
                                    frameGen: snapshot.frameGen, generation: generation)
            return CommandExecutionOutcome(
                ok: true,
                observed: ["via": targetPID == nil ? "hid-events" : "pid-events"],
                lastPointerPoint: targetPID == nil ? end : nil
            )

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
            visuals?.animateCursorMove(to: pt, duration: scrollMoveDur)
            if mode == .dryRun {
                return CommandExecutionOutcome(ok: true, observed: ["via": "dry-run"])
            }
            if !waitForChannelQuiet(.pointer, generation: generation) {
                return CommandExecutionOutcome(ok: false, error: "cancelled", status: .skipped, code: .cancelled)
            }
            guard isAXTrusted() else {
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
            var scrollPt = pt
            if mode == .drive && targetPID == nil, let hit = foregroundWindows(at: scrollPt).first {
                if let inputPID, hit.owner != inputPID { return staleInput() }
                if isPIDProtected(hit.owner) {
                    return CommandExecutionOutcome(ok: false, error: "protected_app", nackReason: "protected_app")
                }
            }
            let recipient = targetPID
            var window = targetPID.flatMap {
                SharedPointer.backgroundTarget(at: scrollPt, pid: $0, windows: SharedPointer.windows())
            } ?? (mode == .drive ? pinForeground(at: scrollPt, captured: inputPID) : nil)
            if window == nil && mode == .drive && targetPID == nil,
               let active = frontmostPIDProvider(),
               (inputPID == nil || active == inputPID),
               !isPIDProtected(active),
               let mainWin = SharedPointer.windows().first(where: {
                   $0.owner == active && $0.layer == 0 && $0.bounds.width >= 100 && $0.bounds.height >= 100
               }) {
                let center = CGPoint(x: mainWin.bounds.midX, y: mainWin.bounds.midY)
                if let pinnedCenter = pinForeground(at: center, captured: inputPID) {
                    scrollPt = center
                    window = pinnedCenter
                }
            }
            if let blocked = preparePointer(at: scrollPt, targetPID: targetPID, inputPID: inputPID, generation: generation) { return blocked }
            guard let window, canAct() else { return staleInput() }
            let delivery = postScroll(at: scrollPt, dx: dx, dy: dy, inputPID: inputPID,
                                      destination: window, mode: mode, generation: generation,
                                      validate: { canAct() && !self.secureInputChecker() })
            if let failure = delivery.failure(beforeStart: canAct() ? staleInput() : cancelledInput()) { return failure }
            recordDeliveredPosition(scrollPt, mode: mode, destination: window, frameGen: snapshot.frameGen, generation: generation)
            var observed = ["via": recipient == nil ? "hid-events" : "pid-events"]
            if let recipient { observed["pid"] = String(recipient) }
            return CommandExecutionOutcome(ok: true, observed: observed)

        case "press":
            if let elRef = cmd.element {
                let elInfo = axBuilder.elementTargetInfo(tableId: elRef.tableId, index: elRef.index)
                if let pt = elInfo?.center {
                    visuals?.animateCursorMove(to: pt, duration: 0.14)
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
                            return performCoordinateClick(at: clickPt, button: "left", clickCount: 1, mode: mode, targetBundleId: targetBundleId, preferredPID: validated.pid, inputPID: inputPID, generation: generation, authorize: mayDeliver, permitLive: permitLive) {
                                self.axBuilder.validatesChoice(elRef, at: clickPt)
                            }
                        }
                    case .failure(let err):
                        return mapAXError(err)
                    }
                }
                let result = axBuilder.performPress(tableId: elRef.tableId, index: elRef.index, canAct: canDeliver)
                switch result {
                case .success:
                    if let elInfo {
                        setBoundTarget(bundleID: elInfo.bundleID, pid: elInfo.pid)
                    }
                    return CommandExecutionOutcome(ok: true, observed: ["via": "ax-press"])
                case .failure(.actionUnsupported), .failure(.axFailure):
                    guard canAct() else { return cancelledInput() }
                    // Fallback to center click on non-AXPress controls (preserves background isolation via postToPid).
                    if let pt = elInfo?.center {
                        return performCoordinateClick(at: pt, button: "left", clickCount: 1, mode: mode, targetBundleId: targetBundleId, preferredPID: elInfo?.pid, inputPID: inputPID, generation: generation, authorize: mayDeliver, permitLive: permitLive) {
                            self.axBuilder.validatesChoice(elRef, at: pt, background: mode == .background)
                        }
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
            guard isAXTrusted() else {
                return CommandExecutionOutcome(ok: false, error: "tcc_denied", nackReason: "tcc_denied")
            }
            guard let combo = cmd.args.first?.stringValue, !combo.isEmpty else {
                return CommandExecutionOutcome(ok: false, error: "missing_key_combo")
            }
            let targetPID: pid_t?
            let backgroundFocus: AXSnapshotBuilder.FocusedControl?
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
                guard let focus = axBuilder.focusedControl(pid: pid) else { return staleInput() }
                let result = axBuilder.performAXKeyCombo(focus: focus, combo: effective, canAct: canDeliver)
                if let outcome = backgroundAXOutcome(result, pid: pid, generation: generation) { return outcome }
                backgroundFocus = focus
                targetPID = pid
            } else {
                if let inputPID, frontmostPIDProvider() != inputPID { return staleInput() }
                backgroundFocus = nil
                targetPID = nil
            }
            guard Self.isResolvableKeyCombo(combo) else {
                return CommandExecutionOutcome(ok: false, error: "unknown_key_combo")
            }
            let delivery = postKeyCombo(combo, targetPID: targetPID, generation: generation, validate: {
                canDeliver() && (backgroundFocus?.current() ?? (mode != .background))
            }, permitLive: permitLive, send: postKey)
            let pressBeforeStart: CommandExecutionOutcome = {
                if isCancelled(generation) {
                    return cancelledInput()
                }
                if frameFence.currentSnapshot().frameGen != snapshot.frameGen {
                    return CommandExecutionOutcome(
                        ok: false,
                        error: "stale_display_frame",
                        nackReason: "stale_display_frame",
                        status: .skipped,
                        code: .staleDisplayFrame
                    )
                }
                return staleInput()
            }()
            if let failure = delivery.failure(beforeStart: pressBeforeStart) {
                return failure
            }
            if let targetPID {
                return CommandExecutionOutcome(ok: true, observed: ["via": "pid-events", "pid": String(targetPID)])
            }
            return CommandExecutionOutcome(ok: true, observed: ["via": "hid-events"])

        case "type":
            func typeToActiveWindowWithoutAXEditor(_ text: String, owner: pid_t) -> CommandExecutionOutcome {
                let hasNonASCII = text.unicodeScalars.contains(where: { !$0.isASCII })
                let delivery = postUnicodeText(
                    text,
                    targetPID: nil,
                    inputPID: inputPID ?? owner,
                    generation: generation,
                    groupForIME: Self.isIMEInputModeActive() && hasNonASCII,
                    validate: {
                        canAct() &&
                        (permit == nil || canDeliver()) &&
                        self.frontmostPIDProvider() == owner &&
                        !self.isPIDProtected(owner) &&
                        !self.secureInputChecker() &&
                        !self.backgroundSecureFieldChecker(owner) &&
                        self.currentFocusedControl(pid: owner)?.target.secure != true &&
                        !self.axBuilder.isFocusedElementSecure(pid: owner)
                    }
                )
                if let failure = delivery.failure(beforeStart: canAct() ? staleInput() : cancelledInput()) {
                    return failure
                }
                return CommandExecutionOutcome(ok: true, observed: ["via": "hid-events"])
            }
            func typeWithKeys(_ text: String, owner: pid_t, focusedByClick: Bool = false,
                              focus: AXSnapshotBuilder.FocusedControl? = nil) -> CommandExecutionOutcome {
                // Focusing a background window can change the owner since executeSingle began.
                let currentBundle = mode == .drive && frontmostPIDProvider() == owner
                    ? frontmostBundleIDProvider() : nil
                guard let editor = axBuilder.keyboardTarget(
                    pid: owner, text: text, tableId: cmd.element?.tableId, index: cmd.element?.index,
                    focus: focus, foregroundBundle: currentBundle
                ) else {
                    return focusedByClick ? staleInput().withUnknownEffect() : staleInput()
                }
                // Chromium/Electron/WebKit web controls can drop HID Unicode
                // events or duplicate physical ASCII. Send literal UTF-16 to
                // the bound foreground process while verifying ownership and
                // focus before every chunk.
                let direct = editor.useProcessUnicode
                if direct && (editor.verify == nil || !held.isEmpty) {
                    return focusedByClick ? staleInput().withUnknownEffect() : staleInput()
                }
                let targetPID = mode == .background || direct ? owner : nil
                let delivery = postUnicodeText(text, targetPID: targetPID, inputPID: inputPID ?? owner,
                                               generation: generation, groupForIME: !direct && Self.isIMEInputModeActive(),
                                               unicodeOnly: direct, validate: {
                    if direct {
                        return !self.inputTap.ownsKeyboard &&
                            self.frontmostPIDProvider() == owner &&
                            canDeliver() &&
                            editor.current()
                    }
                    return canAct() && (permit == nil || canDeliver()) && editor.current()
                })
                if let failure = delivery.failure(beforeStart: canAct() ? staleInput() : cancelledInput()) {
                    return focusedByClick ? failure.withUnknownEffect() : failure
                }
                let verified = editor.verify?()
                if verified == false || (editor.requiresReadback && verified == nil) ||
                    (direct && (frontmostPIDProvider() != owner || !canDeliver())) {
                    return mapAXError(.effectUnknown)
                }
                let via = targetPID == nil ? ["via": "hid-events"] : ["via": "pid-events", "pid": String(owner)]
                return CommandExecutionOutcome(ok: true, observed: via,
                                               postState: verified == true ? CommandPostState(valueChanged: true) : nil)
            }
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
                    visuals?.animateCursorMove(to: pt, duration: 0.14)
                }
                if mode == .dryRun {
                    return CommandExecutionOutcome(ok: true, observed: ["via": "dry-run"])
                }
                guard waitForChannelQuiet(.keyboard, generation: generation) else { return cancelledInput() }
                let result = axBuilder.performType(tableId: elRef.tableId, index: elRef.index, text: text,
                                                   background: mode == .background, canAct: canDeliver)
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
                    guard canAct() else { return cancelledInput() }
                    // Never send text to whichever control inherited focus after a UI change.
                    guard let elInfo else { return staleInput() }
                    var focusedByClick = false
                    if !axBuilder.isFocusedTextTarget(tableId: elRef.tableId, index: elRef.index) {
                        guard waitForChannelQuiet(.click, generation: generation) else { return cancelledInput() }
                        guard case .success(let target) = axBuilder.validateElementTarget(tableId: elRef.tableId, index: elRef.index),
                              target.pid == elInfo.pid, let pt = target.center else { return staleInput() }
                        let clickRes = performCoordinateClick(at: pt, button: "left", clickCount: 1, mode: mode,
                            targetBundleId: targetBundleId, preferredPID: target.pid, inputPID: inputPID,
                            generation: generation, authorize: mayDeliver, permitLive: permitLive) {
                            self.axBuilder.validatesChoice(elRef, at: pt, background: mode == .background)
                        }
                        guard clickRes.ok else { return clickRes }
                        focusedByClick = true
                        guard sleepInterruptible(0.04, generation: generation),
                              axBuilder.isFocusedTextTarget(tableId: elRef.tableId, index: elRef.index) else {
                            return clickRes.withUnknownEffect()
                        }
                    }
                    return typeWithKeys(text, owner: elInfo.pid, focusedByClick: focusedByClick)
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
            guard isAXTrusted() else {
                return CommandExecutionOutcome(ok: false, error: "tcc_denied", nackReason: "tcc_denied")
            }
            let text = cmd.args.first?.stringValue ?? ""
            func typingFocus(_ pid: pid_t) -> AXSnapshotBuilder.FocusedControl? {
                guard let focus = currentFocusedControl(pid: pid) else { return nil }
                if let ref = cmd.inputFocus {
                    guard held.isEmpty, let targetBundleId, targetBundleId == frontmostBundleIDProvider(),
                          axBuilder.isCurrentInput(ref, pid: pid, bundle: targetBundleId, frameSeq: frameSeq,
                                                   submit: false, expected: focus.target),
                          frontmostPIDProvider() == pid, focus.current() else { return nil }
                }
                if mail || NativeGuardian.isMail(appBundleID(for: pid)) {
                    guard axBuilder.isCurrentMailEditor(pid: pid, frameSeq: frameSeq, expected: focus.target),
                          focus.current() else { return nil }
                }
                return focus
            }
            if mode == .background {
                guard let pid = resolveBackgroundPID(at: nil, preferredBundleID: targetBundleId, capturePID: inputPID) else {
                    return missingBackgroundTarget(inputPID)
                }
                if isPIDProtected(pid) {
                    return CommandExecutionOutcome(ok: false, error: "protected_app", nackReason: "protected_app")
                }
                guard let focus = typingFocus(pid) else { return staleInput() }
                let result = axBuilder.performAXTypeFocused(focus: focus, text: text, canAct: canDeliver)
                if let outcome = backgroundAXOutcome(result, pid: pid, generation: generation) { return outcome }
                return typeWithKeys(text, owner: pid, focus: focus)
            }
            guard canDeliver() else { return guardianDenied() }
            guard let owner = inputPID ?? frontmostPIDProvider(), owner == frontmostPIDProvider(),
                  owner > 0, owner != ownPID, !isPIDProtected(owner) else { return staleInput() }
            let rawFocus = currentFocusedControl(pid: owner)
            let allowWindowFallback =
                mode == .drive &&
                cmd.element == nil &&
                cmd.inputFocus == nil &&
                rawFocus?.target.secure != true &&
                !axBuilder.isFocusedElementSecure(pid: owner) &&
                !mail &&
                !NativeGuardian.isMail(appBundleID(for: owner)) &&
                !isPIDProtected(owner) &&
                !secureInputChecker() &&
                !backgroundSecureFieldChecker(owner)
            guard let focus = typingFocus(owner) else {
                if allowWindowFallback {
                    return typeToActiveWindowWithoutAXEditor(text, owner: owner)
                }
                return staleInput()
            }
            if cmd.inputFocus != nil, let targetBundleId, AXSnapshotBuilder.itemEditorBundles.contains(targetBundleId) {
                // An item body is one AX insertion. In particular a newline in
                // Notes must never turn into a Return in a different field.
                let result = axBuilder.performAXTypeFocused(focus: focus, text: text, emptyEditorOnly: true, canAct: canDeliver)
                return backgroundAXOutcome(result, pid: owner, generation: generation) ?? staleInput()
            }
            // Web/Electron editors (rich-text areas, ARIA comboboxes, controlled
            // web inputs) frequently acknowledge kAXValueAttribute writes with
            // .success while dropping or reverting the DOM edit. Deliver
            // foreground Unicode key events to the bound web process instead.
            if !text.isEmpty, !text.contains(where: { $0 == "\n" || $0 == "\r" || $0 == "\t" }),
               Self.shouldUseAXInsertForForegroundType(
                   role: focus.target.role,
                   webEditor: axBuilder.isInWebArea(focus.target.element)
               ),
               text.unicodeScalars.contains(where: { !$0.isASCII }) || Self.isIMEInputModeActive() {
                let result = axBuilder.performAXTypeFocused(focus: focus, text: text, canAct: canDeliver)
                if let outcome = backgroundAXOutcome(result, pid: owner, generation: generation) { return outcome }
            }
            let keyOutcome = typeWithKeys(text, owner: owner, focus: focus)
            if !keyOutcome.ok,
               keyOutcome.code == .staleContext,
               allowWindowFallback,
               !focus.target.secure,
               focus.current(),
               axBuilder.keyboardTarget(pid: owner, text: text, tableId: nil, index: nil, focus: focus) == nil {
                return typeToActiveWindowWithoutAXEditor(text, owner: owner)
            }
            return keyOutcome

        case "focus":
            guard let elRef = cmd.element else {
                return CommandExecutionOutcome(ok: false, error: "missing_element_ref")
            }
            if mode == .dryRun {
                return CommandExecutionOutcome(ok: true, observed: ["via": "dry-run"])
            }
            let elInfo = axBuilder.elementTargetInfo(tableId: elRef.tableId, index: elRef.index)
            let result = axBuilder.performFocus(tableId: elRef.tableId, index: elRef.index, activateApp: mode == .drive, canAct: canDeliver)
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
            let holdOwner = ModifierTracker.HoldOwner(mode: mode, bundle: targetBundleId, batch: batchSeq)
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
                guard waitForChannelQuiet(.click, generation: generation) else { return cancelledInput() }
                let raw = cmd.args.count >= 2 ? cmd.args[1].stringValue?.lowercased() : "left"
                guard let raw, let button = SharedPointer.Button(rawValue: raw), cmd.args.count <= 2 else {
                    return CommandExecutionOutcome(ok: false, error: "invalid_mouse_button")
                }
                if let blocked = preparePointer(at: currentCursor, targetPID: targetPID, inputPID: inputPID,
                                                generation: generation, startingHold: true) { return blocked }
                guard let owner = targetPID ?? inputPID ?? frontmostPIDProvider() else { return staleInput() }
                let destination: SharedPointer.Destination?
                if let targetPID {
                    destination = SharedPointer.backgroundTarget(at: currentCursor, pid: targetPID, windows: SharedPointer.windows())
                } else {
                    destination = sharedPointerTarget(at: currentCursor, captured: inputPID)
                    if destination == nil, let blocked = globalPointerBlock(at: currentCursor) { return blocked }
                }
                let hold = SharedPointer.Hold(button: button, origin: currentCursor, mode: mode, owner: owner,
                                              destination: destination, displayID: snapshot.displayID,
                                              frameGen: snapshot.frameGen, generation: generation)
                guard placement?.matches(hold) == true else { return staleInput() }
                guard permit != nil, mayDeliver(at: currentCursor) else { return staleInput() }
                guard mouseHoldIsCurrent(hold, at: currentCursor, mode: mode, captured: inputPID, bundle: targetBundleId,
                                         display: cmd.target?.display, generation: generation),
                      postHeldDown(hold, owner: holdOwner, review: permit, permitLive: permitLive) else { return canAct() ? staleInput() : cancelledInput() }
                return CommandExecutionOutcome(ok: true, observed: ["via": mode == .drive ? "hid-events" : "pid-events"])
            }
            if !waitForChannelQuiet(.keyboard, generation: generation) {
                return CommandExecutionOutcome(ok: false, error: "cancelled", status: .skipped, code: .cancelled)
            }
            guard canDeliver() else { return mailEdit && canAct() ? staleInput() : guardianDenied() }
            if cmd.args.count > 1, key.lowercased() != "mouse" {
                guard cmd.args.count == 2 else {
                    return CommandExecutionOutcome(ok: false, error: "invalid_timed_key_hold")
                }
                guard let duration = timedKeyHoldDuration(cmd.args[1]),
                      let resolved = timedKeyStroke(key) else {
                    return CommandExecutionOutcome(ok: false, error: "invalid_timed_key_hold")
                }
                let timedPID: pid_t?
                if mode == .background {
                    timedPID = targetPID
                } else {
                    guard let frontPID = frontmostPIDProvider(),
                          let app = NSRunningApplication(processIdentifier: frontPID),
                          !app.isTerminated,
                          inputPID == nil || inputPID == frontPID else {
                        return staleInput()
                    }
                    timedPID = frontPID
                }
                let flags = modifierTracker.activeModifierFlags(targetPID: targetPID).union(resolved.flags)
                return performTimedKeyHold(
                    key: key.trimmingCharacters(in: .whitespacesAndNewlines).lowercased(),
                    code: resolved.code, flags: flags, targetPID: timedPID,
                    generation: generation, holdEpoch: currentHoldEpoch(),
                    interruption: currentInterruptionRevision(), durationMs: duration,
                    owner: holdOwner, requireFrontmost: mode == .drive,
                    canDeliver: canDeliver, permitLive: permitLive, post: postKey
                )
            }
            if let canonical = ModifierTracker.normalizeModifier(key),
               let code = ModifierTracker.keyCodeForModifier(canonical) {
                let flags = modifierTracker.activeModifierFlags(targetPID: targetPID, adding: canonical)
                guard beginKeyPress(.modifier(canonical), code: code, flags: flags, targetPID: targetPID,
                                    generation: generation, owner: holdOwner, permitLive: permitLive, send: postKey) else {
                    return isCancelled(generation) ? cancelledInput() : staleInput()
                }
                return CommandExecutionOutcome(ok: true, observed: ["via": targetPID == nil ? "hid-events" : "pid-events"])
            }
            let normalizedKey = key.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
            if mode == .background, let targetPID {
                let chord = modifierTracker.activeModifiers(targetPID: targetPID) + [normalizedKey]
                if let error = ModePolicy.backgroundShortcutError(chord.joined(separator: "+")) {
                    return CommandExecutionOutcome(ok: false, error: error)
                }
            }
            if let resolved = KeyboardLayout.shared.resolveStroke(normalizedKey) ?? KeyboardLayout.shared.resolveStroke(key) {
                let flags = modifierTracker.activeModifierFlags(targetPID: targetPID).union(resolved.flags)
                guard beginKeyPress(.key(normalizedKey), code: resolved.code, flags: flags, targetPID: targetPID,
                                    generation: generation, owner: holdOwner, permitLive: permitLive, send: postKey) else {
                    return isCancelled(generation) ? cancelledInput() : staleInput()
                }
                return CommandExecutionOutcome(ok: true, observed: ["via": targetPID == nil ? "hid-events" : "pid-events", "key": normalizedKey])
            }
            return CommandExecutionOutcome(ok: false, error: "unsupported_hold_key")

        case "release":
            if mode == .dryRun { return CommandExecutionOutcome(ok: true, observed: ["via": "dry-run"]) }
            guard let key = cmd.args.first?.stringValue else {
                return CommandExecutionOutcome(ok: false, error: "missing_key")
            }
            func validDrop(_ hold: SharedPointer.Hold, _ point: CGPoint, _ review: NativeGuardian.Permit?) -> Bool {
                guard mouseHoldIsCurrent(hold, at: point, mode: mode, captured: inputPID, bundle: targetBundleId,
                                         display: cmd.target?.display, generation: generation) else { return false }
                guard let review else { return mayDeliver(at: point) }
                guard let approved = review.request.command.target,
                      hypot(approved.x - point.x, approved.y - point.y) <= 0.5 else { return false }
                let live = guardianEvidence(review.request)
                return guardian.isCurrent(review, live: live, revision: currentInterruptionRevision(),
                                          frame: frameFence.currentSnapshot().frameGen) && canAct()
            }
            if key.lowercased() == "all" {
                return modifierTracker.releaseForCommand(cursorPoint: currentCursor, validateDrop: validDrop) {
                    !self.isCancelled(generation)
                }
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
            if case .mouseButton = kind,
               let press = modifierTracker.takePress(kind, preferredPID: preferredPID, consume: false),
               let hold = press.mouseHold, let point = press.dragPoint {
                guard trusted else {
                    return CommandExecutionOutcome(ok: false, error: "tcc_denied", nackReason: "tcc_denied")
                }
                let atOrigin = hypot(point.x - hold.origin.x, point.y - hold.origin.y) <= 0.5
                let valid = validDrop(hold, point, atOrigin ? press.originReview : press.dropReview)
                guard postHeldUp(hold, at: valid ? point : hold.origin), valid else { return staleInput().withUnknownEffect() }
                recordDeliveredPosition(point, mode: mode, destination: hold.destination,
                                        frameGen: hold.frameGen, generation: generation)
                return CommandExecutionOutcome(ok: true, observed: ["via": hold.mode == .drive ? "hid-events" : "pid-events"])
            }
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
                postMouseUp(at: point, button: button, targetPID: press.targetPID, windowID: press.windowID)
            } else if let code = press.code {
                if case .key(let name) = press.kind { observed["key"] = name }
                postKey(code: code, keyDown: false, flags: modifierTracker.activeModifierFlags(targetPID: press.targetPID), targetPID: press.targetPID)
            }
            return CommandExecutionOutcome(ok: true, observed: observed)

        case "hold_until", "trigger_once":
            return executeVisualPrimitive(
                verb: verb,
                cmd: cmd,
                mode: mode,
                targetBundleId: targetBundleId,
                inputPID: inputPID,
                batchSeq: batchSeq,
                snapshot: snapshot,
                generation: generation,
                canDeliver: canDeliver,
                mayDeliver: mayDeliver,
                permitLive: permitLive
            )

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
        authorize: (CGPoint?) -> Bool,
        permitLive: () -> Bool,
        validate: () -> Bool = { true }
    ) -> CommandExecutionOutcome {
        guard !isCancelled(generation) else { return cancelledInput() }
        guard isAXTrusted() else {
            return CommandExecutionOutcome(ok: false, error: "tcc_denied", nackReason: "tcc_denied")
        }
        let background: SharedPointer.Destination?
        if mode == .background {
            guard let pid = resolveBackgroundPID(at: pt, preferredBundleID: targetBundleId, capturePID: inputPID ?? preferredPID) else {
                return missingBackgroundTarget(inputPID)
            }
            if isPIDProtected(pid) {
                return CommandExecutionOutcome(ok: false, error: "protected_app", nackReason: "protected_app")
            }
            guard let window = SharedPointer.backgroundTarget(at: pt, pid: pid, windows: SharedPointer.windows()) else {
                return staleInput()
            }
            if let preferredPID, preferredPID != pid { return staleInput() }
            stateLock.withLock { lastTargetPID = pid }
            if button == "left" && clickCount == 1 {
                let result = axBuilder.performAXClick(
                    pid: pid, at: pt, windowID: window.windowID,
                    isCancelled: { self.isCancelled(generation) },
                    canAct: { validate() && authorize(pt) && self.destinationIsCurrent(window, at: pt, mode: mode) }
                )
                if let outcome = backgroundAXOutcome(result, pid: pid, generation: generation) { return outcome }
            }
            background = window
        } else {
            background = nil
        }
        if let blocked = preparePointer(at: pt, targetPID: background?.pid, inputPID: inputPID, generation: generation) { return blocked }
        var window = background
        var globalWindow: SharedPointer.Destination?
        if background == nil {
            let hits = foregroundWindows(at: pt)
            guard let hit = hits.first else { return staleInput() }
            // When inputPID or preferredPID is explicitly provided, require matching owner.
            // When both are nil in drive mode, allow clicking the top-most visible non-own window.
            if let expectedOwner = inputPID ?? preferredPID {
                guard hit.owner == expectedOwner,
                      preferredPID == nil || hit.owner == preferredPID else { return staleInput() }
            }
            if isPIDProtected(hit.owner) {
                return CommandExecutionOutcome(ok: false, error: "protected_app", nackReason: "protected_app")
            }
            if let captured = inputPID ?? preferredPID, let front = frontmostPIDProvider() {
                window = SharedPointer.target(from: pt, captured: captured, front: front, own: ownPID, windows: hits)
            }
            // Menus, floating panels, and visible non-frontmost windows use the system route.
            // A hover must not transfer the click to the window revealed underneath.
            if window == nil { globalWindow = .init(pid: hit.owner, windowID: hit.id) }
        }
        let pinnedOwner = (window ?? globalWindow)?.pid
        let recipient = window?.pid
        let frameGen = frameFence.currentSnapshot().frameGen
        let delivery = postMouseClick(at: pt, button: button, clickCount: clickCount,
                                      inputPID: inputPID, globalWindow: globalWindow,
                                      destination: window, mode: mode, generation: generation,
                                      permitLive: permitLive, validate: { _ in
                                          (mode == .background || inputPID == nil || self.frontmostPIDProvider() == inputPID)
                                          && (pinnedOwner.map { !self.isPIDProtected($0) } ?? true)
                                          && validate() && authorize(pt)
                                      })
        if let failure = delivery.failure(beforeStart: isCancelled(generation) ? cancelledInput() : staleInput()) {
            return failure
        }
        recordDeliveredPosition(pt, mode: mode, destination: window, frameGen: frameGen, generation: generation)
        if mode == .background, let recipient {
            return CommandExecutionOutcome(ok: true, observed: ["via": "pid-events", "pid": String(recipient)])
        }
        return CommandExecutionOutcome(ok: true, observed: ["via": "hid-events"], lastPointerPoint: pt)
    }

    private func cancelledInput() -> CommandExecutionOutcome {
        CommandExecutionOutcome(ok: false, error: "cancelled", status: .skipped, code: .cancelled)
    }

    // Only issue this receipt before the first mouse-down. A generic
    // stale-context error cannot prove that a click never took effect.
    func checkedClickOutcome(_ outcome: CommandExecutionOutcome, superseded: Bool, generation: UInt64,
                             review: ClickFrameResult = .changed) -> CommandExecutionOutcome {
        // A later click can lose its frame after an earlier mouse-down was delivered.
        guard superseded, outcome.code == .staleContext, !isCancelled(generation) else { return outcome }
        return supersededImage(review)
    }

    private func supersededImage(_ review: ClickFrameResult = .changed) -> CommandExecutionOutcome {
        CommandExecutionOutcome(
            ok: false, error: "stale_context", observed: ["skipped_before_down": "image_superseded", "pixel_check": review.rawValue],
            status: .skipped, code: .staleContext
        )
    }

    private func staleInput() -> CommandExecutionOutcome {
        CommandExecutionOutcome(ok: false, error: "stale_context", status: .skipped, code: .staleContext)
    }

    private func timedKeyHoldDuration(_ value: JSONValue) -> Int? {
        guard case .int(let raw) = value, (1...10_000).contains(raw) else { return nil }
        return Int(raw)
    }

    private func timedKeyStroke(_ raw: String) -> ResolvedKeyStroke? {
        let key = raw.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let named = ["space", "up", "down", "left", "right"]
        guard key.count == 1 || named.contains(key) else { return nil }
        if named.contains(key) { return KeyboardLayout.shared.resolveStroke(key) }
        guard let scalar = key.unicodeScalars.first,
              (scalar.value >= 0x30 && scalar.value <= 0x39) ||
              (scalar.value >= 0x61 && scalar.value <= 0x7a) else { return nil }
        return KeyboardLayout.shared.resolveStroke(key)
    }

    @discardableResult
    func performTimedKeyHold(
        key: String, code: CGKeyCode, flags: CGEventFlags, targetPID: pid_t?,
        generation: UInt64, holdEpoch: UInt64, interruption: UInt64, durationMs: Int,
        owner: ModifierTracker.HoldOwner, requireFrontmost: Bool,
        canDeliver: () -> Bool, permitLive: () -> Bool = { true },
        post: (CGKeyCode, Bool, CGEventFlags, pid_t?) -> Bool
    ) -> CommandExecutionOutcome {
        guard (1...10_000).contains(durationMs), !isCancelled(generation),
              currentHoldEpoch() == holdEpoch, currentInterruptionRevision() == interruption,
              !isHeldForVoice(), canDeliver() else {
            return isCancelled(generation) ? cancelledInput() : staleInput()
        }
        let focused = targetPID.flatMap { axBuilder.focusedControl(pid: $0) }
        func stillBound() -> Bool {
            guard !isCancelled(generation), currentHoldEpoch() == holdEpoch,
                  currentInterruptionRevision() == interruption, !isHeldForVoice(),
                  canDeliver() else { return false }
            guard !requireFrontmost || frontmostPIDProvider() == targetPID else { return false }
            return focused?.current() ?? true
        }
        guard beginKeyPress(.key(key), code: code, flags: flags, targetPID: targetPID,
                            generation: generation, owner: owner, permitLive: permitLive, send: post) else {
            return isCancelled(generation) ? cancelledInput() : staleInput()
        }
        let deadline = DispatchTime.now().uptimeNanoseconds + UInt64(durationMs) * 1_000_000
        var interrupted = false
        while DispatchTime.now().uptimeNanoseconds < deadline {
            if !stillBound() {
                interrupted = true
                break
            }
            // A focus check can cross the deadline. Still pair the key-up below.
            let now = DispatchTime.now().uptimeNanoseconds
            guard now < deadline else { break }
            let remaining = deadline - now
            Thread.sleep(forTimeInterval: min(Double(remaining) / 1_000_000_000, 0.008))
        }
        if !interrupted, !stillBound() { interrupted = true }
        guard let press = modifierTracker.takePress(.key(key), code: code,
                                                     preferredPID: targetPID, exactPID: true) else {
            return interrupted ? cancelledInput().withUnknownEffect() :
                CommandExecutionOutcome(ok: false, error: "input_not_held").withUnknownEffect()
        }
        let released = press.code.map { post($0, false, flags, press.targetPID) } ?? false
        guard released else {
            return CommandExecutionOutcome(ok: false, error: "effect_unknown").withUnknownEffect()
        }
        if interrupted { return cancelledInput().withUnknownEffect() }
        return CommandExecutionOutcome(ok: true, observed: ["timed_release": key,
                                                              "via": targetPID == nil ? "hid-events" : "pid-events"])
    }

    private func executeVisualPrimitive(
        verb: String,
        cmd: ComputerCommand,
        mode: SkydiveMode,
        targetBundleId: String?,
        inputPID: pid_t?,
        batchSeq: UInt64?,
        snapshot: DisplayFrameSnapshot,
        generation: UInt64,
        canDeliver: () -> Bool,
        mayDeliver: (CGPoint?) -> Bool,
        permitLive: () -> Bool
    ) -> CommandExecutionOutcome {
        if mode == .dryRun {
            return CommandExecutionOutcome(
                ok: true,
                observed: ["via": "dry-run", "primitive": verb],
                visualOutcome: VisualPrimitiveOutcome(
                    status: verb == "hold_until" ? "released" : "triggered",
                    trackerState: "tracking",
                    framesProcessed: 0,
                    backtrackMs: 0,
                    leadCompensationMs: 0
                )
            )
        }
        guard mode == .drive else {
            return CommandExecutionOutcome(
                ok: false,
                error: "visual_primitive_requires_drive",
                status: .skipped,
                code: .executionFailed,
                visualOutcome: VisualPrimitiveOutcome(status: "unsupported")
            )
        }
        guard let spec = cmd.visualPrimitive,
              spec.operation == verb,
              spec.timeoutMs.isFinite,
              spec.timeoutMs >= 50,
              spec.timeoutMs <= 15_000 else {
            return CommandExecutionOutcome(
                ok: false,
                error: "invalid_visual_primitive",
                status: .skipped,
                code: .executionFailed,
                visualOutcome: VisualPrimitiveOutcome(status: "unsupported")
            )
        }
        guard let visualBuffer = localVisualBuffer else {
            return CommandExecutionOutcome(
                ok: false,
                error: "unsupported_visual_primitive",
                status: .skipped,
                code: .executionFailed,
                visualOutcome: VisualPrimitiveOutcome(status: "unsupported")
            )
        }
        guard isAXTrusted() else {
            return CommandExecutionOutcome(ok: false, error: "tcc_denied", nackReason: "tcc_denied")
        }

        // Validate action key or click point before enabling high-FPS capture or touching OS input.
        var resolvedKeyStroke: (name: String, stroke: ResolvedKeyStroke)?
        var triggerClickPoint: CGPoint?
        if verb == "hold_until" {
            guard let rawKey = spec.key?.trimmingCharacters(in: .whitespacesAndNewlines),
                  !rawKey.isEmpty,
                  let stroke = timedKeyStroke(rawKey) ?? KeyboardLayout.shared.resolveStroke(rawKey.lowercased()) else {
                return CommandExecutionOutcome(
                    ok: false,
                    error: "unsupported_hold_key",
                    status: .skipped,
                    code: .executionFailed,
                    visualOutcome: VisualPrimitiveOutcome(status: "unsupported")
                )
            }
            resolvedKeyStroke = (rawKey.lowercased(), stroke)
        } else if let cp = spec.clickPoint, cp.count == 2, cp[0].isFinite, cp[1].isFinite {
            triggerClickPoint = CGPoint(x: cp[0], y: cp[1])
        } else if let rawKey = spec.key?.trimmingCharacters(in: .whitespacesAndNewlines),
                  !rawKey.isEmpty,
                  let stroke = timedKeyStroke(rawKey) ?? KeyboardLayout.shared.resolveStroke(rawKey.lowercased()) {
            resolvedKeyStroke = (rawKey.lowercased(), stroke)
        } else {
            return CommandExecutionOutcome(
                ok: false,
                error: "invalid_visual_primitive_action",
                status: .skipped,
                code: .executionFailed,
                visualOutcome: VisualPrimitiveOutcome(status: "unsupported")
            )
        }

        if let clickPt = triggerClickPoint {
            guard waitForChannelQuiet(.click, generation: generation) else {
                return CommandExecutionOutcome(
                    ok: false,
                    error: "cancelled",
                    status: .skipped,
                    code: .cancelled,
                    visualOutcome: VisualPrimitiveOutcome(status: "cancelled")
                )
            }
            guard mayDeliver(clickPt) else {
                return staleInput()
            }
        } else {
            guard waitForChannelQuiet(.keyboard, generation: generation) else {
                return CommandExecutionOutcome(
                    ok: false,
                    error: "cancelled",
                    status: .skipped,
                    code: .cancelled,
                    visualOutcome: VisualPrimitiveOutcome(status: "cancelled")
                )
            }
            guard canDeliver() else { return staleInput() }
        }

        let frontPID = frontmostPIDProvider()
        if let inputPID, frontPID != inputPID {
            return staleInput()
        }
        if let frontPID, isPIDProtected(frontPID) {
            return CommandExecutionOutcome(
                ok: false,
                error: "protected_app",
                nackReason: "protected_app",
                status: .skipped,
                code: .protectedApp,
                visualOutcome: VisualPrimitiveOutcome(status: "cancelled")
            )
        }
        let holdEpoch = currentHoldEpoch()
        let interruption = currentInterruptionRevision()
        let holdOwner = ModifierTracker.HoldOwner(mode: mode, bundle: targetBundleId, batch: batchSeq)
        let expectedFrameGen = snapshot.frameGen

        func stillBound() -> Bool {
            guard !isCancelled(generation),
                  currentHoldEpoch() == holdEpoch,
                  currentInterruptionRevision() == interruption,
                  !isHeldForVoice(),
                  privacyPolicy.evaluate(
                      frontmostBundleID: frontmostBundleIDProvider(),
                      secureInputChecker: secureInputChecker
                  ) == .allowed,
                  frameFence.currentSnapshot().frameGen == expectedFrameGen else {
                return false
            }
            if let frontPID {
                guard frontmostPIDProvider() == frontPID, !isPIDProtected(frontPID) else { return false }
            }
            if let clickPt = triggerClickPoint {
                return mayDeliver(clickPt)
            }
            return canDeliver()
        }

        // Enable temporary 20 FPS native local visual tracking strictly for the primitive's lifetime.
        setLocalControlBoost?(true)
        defer { setLocalControlBoost?(false) }

        let backtrackFrames = visualBuffer.framesForBacktrack(fromPublishedSeq: spec.referenceFrameSeq)
        guard !backtrackFrames.isEmpty else {
            return CommandExecutionOutcome(
                ok: false,
                error: "visual_reference_missing",
                status: .skipped,
                code: .staleContext,
                visualOutcome: VisualPrimitiveOutcome(
                    status: "lost",
                    trackerState: "lost",
                    framesProcessed: 0
                )
            )
        }

        let tracker = TemplateLocalTargetTracker()
        let bt = VisualPrimitiveEvaluator.runBacktrack(spec: spec, frames: backtrackFrames, tracker: tracker)
        var totalVisionMs = bt.backtrackMs
        var framesProcessed = bt.framesProcessed

        func makeOutcome(
            ok: Bool,
            error: String? = nil,
            status: CommandResultStatus = .succeeded,
            code: CommandResultCode = .ok,
            outcomeStatus: String,
            sample: VisualTrackSample?,
            leadMs: Double = 0
        ) -> CommandExecutionOutcome {
            let finalPt = sample.map { [Double($0.globalPoint.x), Double($0.globalPoint.y)] }
            return CommandExecutionOutcome(
                ok: ok,
                error: error,
                observed: [
                    "via": "visual_primitive_v1",
                    "operation": verb,
                    "visual_status": outcomeStatus,
                ],
                status: status,
                code: code,
                observedMonotonicMs: sample?.monotonicMs,
                localVisionProcessMs: totalVisionMs,
                visualOutcome: VisualPrimitiveOutcome(
                    status: outcomeStatus,
                    trackerState: sample?.state.rawValue ?? tracker.state.rawValue,
                    framesProcessed: framesProcessed,
                    backtrackMs: bt.backtrackMs,
                    leadCompensationMs: leadMs,
                    finalPoint: finalPt
                )
            )
        }

        switch bt.status {
        case .initFailed, .lost:
            return makeOutcome(
                ok: false,
                error: "visual_target_lost",
                status: .skipped,
                code: .staleContext,
                outcomeStatus: "lost",
                sample: bt.latestSample
            )
        case .uncertain:
            return makeOutcome(
                ok: false,
                error: "visual_target_uncertain",
                status: .skipped,
                code: .staleContext,
                outcomeStatus: "uncertain",
                sample: bt.latestSample
            )
        case .missedHistorical:
            // Never retroactively fire or hold on an event that already passed before F_now.
            return makeOutcome(
                ok: false,
                error: "visual_missed_historical",
                status: .skipped,
                code: .staleContext,
                outcomeStatus: "missed_historical",
                sample: bt.latestSample
            )
        case .ready:
            break
        }

        guard var lastSample = bt.latestSample else {
            return makeOutcome(
                ok: false,
                error: "visual_target_lost",
                status: .skipped,
                code: .staleContext,
                outcomeStatus: "lost",
                sample: nil
            )
        }

        // Helper to fire trigger_once action cleanly.
        func fireTriggerOnce(at sample: VisualTrackSample, leadMs: Double) -> CommandExecutionOutcome {
            guard stillBound() else {
                return makeOutcome(
                    ok: false,
                    error: "cancelled",
                    status: .skipped,
                    code: .cancelled,
                    outcomeStatus: "cancelled",
                    sample: sample
                )
            }
            if let clickPt = triggerClickPoint {
                let clickRes = performCoordinateClick(
                    at: clickPt,
                    button: "left",
                    clickCount: 1,
                    mode: mode,
                    targetBundleId: targetBundleId,
                    preferredPID: frontPID,
                    inputPID: inputPID,
                    generation: generation,
                    authorize: mayDeliver,
                    permitLive: permitLive,
                    validate: stillBound
                )
                return CommandExecutionOutcome(
                    ok: clickRes.ok,
                    error: clickRes.error,
                    nackReason: clickRes.nackReason,
                    observed: clickRes.observed,
                    status: clickRes.status,
                    code: clickRes.code,
                    observedMonotonicMs: sample.monotonicMs,
                    localVisionProcessMs: totalVisionMs,
                    visualOutcome: VisualPrimitiveOutcome(
                        status: clickRes.ok ? "triggered" : "cancelled",
                        trackerState: sample.state.rawValue,
                        framesProcessed: framesProcessed,
                        backtrackMs: bt.backtrackMs,
                        leadCompensationMs: leadMs,
                        finalPoint: [Double(sample.globalPoint.x), Double(sample.globalPoint.y)]
                    )
                )
            }
            if let keySpec = resolvedKeyStroke {
                let flags = modifierTracker.activeModifierFlags(targetPID: nil).union(keySpec.stroke.flags)
                guard postKey(code: keySpec.stroke.code, keyDown: true, flags: flags, targetPID: nil) else {
                    return makeOutcome(
                        ok: false,
                        error: "effect_unknown",
                        status: .error,
                        code: .effectUnknown,
                        outcomeStatus: "cancelled",
                        sample: sample
                    )
                }
                Thread.sleep(forTimeInterval: 0.018)
                _ = postKey(code: keySpec.stroke.code, keyDown: false, flags: flags, targetPID: nil)
                return makeOutcome(
                    ok: true,
                    outcomeStatus: "triggered",
                    sample: sample,
                    leadMs: leadMs
                )
            }
            return makeOutcome(
                ok: false,
                error: "invalid_visual_primitive_action",
                status: .error,
                code: .executionFailed,
                outcomeStatus: "unsupported",
                sample: sample
            )
        }

        // Handle immediate condition satisfaction right at F_now.
        if bt.conditionMetAtNow {
            if verb == "hold_until" {
                return makeOutcome(
                    ok: true,
                    outcomeStatus: "released",
                    sample: lastSample,
                    leadMs: bt.leadCompensationMs
                )
            }
            return fireTriggerOnce(at: lastSample, leadMs: bt.leadCompensationMs)
        }

        // Press key for `hold_until` before entering live tracking loop, with guaranteed paired key-up.
        var keyFlags: CGEventFlags = []
        if verb == "hold_until", let keySpec = resolvedKeyStroke {
            keyFlags = modifierTracker.activeModifierFlags(targetPID: nil).union(keySpec.stroke.flags)
            guard stillBound(),
                  beginKeyPress(.key(keySpec.name), code: keySpec.stroke.code, flags: keyFlags,
                                targetPID: frontPID, generation: generation, owner: holdOwner,
                                permitLive: permitLive, send: postKey) else {
                return makeOutcome(
                    ok: false,
                    error: isCancelled(generation) ? "cancelled" : "stale_context",
                    status: .skipped,
                    code: isCancelled(generation) ? .cancelled : .staleContext,
                    outcomeStatus: "cancelled",
                    sample: lastSample
                )
            }
        }

        func releaseHeldKeyIfNeeded() -> Bool {
            guard verb == "hold_until", let keySpec = resolvedKeyStroke else { return true }
            guard let press = modifierTracker.takePress(.key(keySpec.name), code: keySpec.stroke.code,
                                                        preferredPID: frontPID, exactPID: true) else {
                return false
            }
            return press.code.map { postKey(code: $0, keyDown: false, flags: keyFlags, targetPID: press.targetPID) } ?? false
        }

        let deadlineNs = DispatchTime.now().uptimeNanoseconds + UInt64(spec.timeoutMs) * 1_000_000
        var lastLocalSeq = lastSample.localSeq
        var prevSample: VisualTrackSample? = lastSample

        while DispatchTime.now().uptimeNanoseconds < deadlineNs {
            if !stillBound() {
                _ = releaseHeldKeyIfNeeded()
                return makeOutcome(
                    ok: false,
                    error: "cancelled",
                    status: .skipped,
                    code: .cancelled,
                    outcomeStatus: "cancelled",
                    sample: lastSample
                )
            }

            if let latestFrame = visualBuffer.latest(), latestFrame.localSeq > lastLocalSeq {
                let t0 = SkydiveProtocolConstants.monotonicNowMs()
                let nextSample = tracker.update(with: latestFrame)
                totalVisionMs += max(0, SkydiveProtocolConstants.monotonicNowMs() - t0)
                framesProcessed += 1
                lastLocalSeq = latestFrame.localSeq
                let previousForEval = prevSample
                prevSample = nextSample
                lastSample = nextSample

                if nextSample.state == .lost {
                    _ = releaseHeldKeyIfNeeded()
                    return makeOutcome(
                        ok: false,
                        error: "visual_target_lost",
                        status: .error,
                        code: .staleContext,
                        outcomeStatus: "lost",
                        sample: nextSample
                    )
                }

                let eval = VisualPrimitiveEvaluator.evaluateCondition(
                    spec: spec,
                    current: nextSample,
                    previous: previousForEval,
                    allowLeadCompensation: true
                )
                if eval.satisfied {
                    if verb == "hold_until" {
                        let released = releaseHeldKeyIfNeeded()
                        guard released else {
                            return makeOutcome(
                                ok: false,
                                error: "effect_unknown",
                                status: .error,
                                code: .effectUnknown,
                                outcomeStatus: "cancelled",
                                sample: nextSample,
                                leadMs: eval.leadAppliedMs
                            )
                        }
                        return makeOutcome(
                            ok: true,
                            outcomeStatus: "released",
                            sample: nextSample,
                            leadMs: eval.leadAppliedMs
                        )
                    }
                    return fireTriggerOnce(at: nextSample, leadMs: eval.leadAppliedMs)
                }
            }

            let nowNs = DispatchTime.now().uptimeNanoseconds
            guard nowNs < deadlineNs else { break }
            let remainingNs = deadlineNs - nowNs
            Thread.sleep(forTimeInterval: min(Double(remainingNs) / 1_000_000_000.0, 0.008))
        }

        // Timeout reached: safely release held key (if hold_until) and NEVER fire blindly (if trigger_once).
        _ = releaseHeldKeyIfNeeded()
        return makeOutcome(
            ok: false,
            error: "visual_primitive_timeout",
            status: .error,
            code: .staleContext,
            outcomeStatus: "timeout",
            sample: lastSample
        )
    }

    private func missingBackgroundTarget(_ inputPID: pid_t?) -> CommandExecutionOutcome {
        inputPID == nil ? CommandExecutionOutcome(ok: false, error: "no_target_app") : staleInput()
    }

    func resolveBackgroundPID(at point: CGPoint?, preferredBundleID: String?, capturePID: pid_t?) -> pid_t? {
        let (boundPID, boundBundle) = currentBackgroundTarget()
        let bundle = preferredBundleID ?? boundBundle
        if let pid = capturePID ?? boundPID {
            // Never substitute a different instance or the owner of an overlapping window.
            guard pid != ownPID, boundPID == nil || boundPID == pid else { return nil }
            if let overrideBundle = pidBundleIDOverride?(pid) {
                guard bundle == nil || overrideBundle == bundle else { return nil }
                return pid
            }
            guard let app = NSRunningApplication(processIdentifier: pid), !app.isTerminated,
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

    private func isAXTrusted() -> Bool {
        axTrustedOverride?() ?? AXIsProcessTrusted()
    }

    private func foregroundWindows(at start: CGPoint, to end: CGPoint? = nil) -> [SharedPointer.Window] {
        foregroundWindowsOverride?(start, end) ?? SharedPointer.foreground(at: start, to: end, own: ownPID)
    }

    private func resolvePointerBoundary(_ point: CGPoint, freeMove: Bool = false, displayID: UInt32? = nil) -> CGPoint? {
        pointerBoundaryOverride?(point, freeMove, displayID) ??
            PointerBoundary.destination(point, freeMove: freeMove, displayID: displayID)
    }

    private func appBundleID(for pid: pid_t) -> String? {
        pidBundleIDOverride?(pid) ?? NSRunningApplication(processIdentifier: pid)?.bundleIdentifier
    }

    private func currentOSCursorLocation() -> CGPoint? {
        cursorLocationOverride?() ?? CGEvent(source: nil)?.location
    }

    private func currentFocusedControl(pid: pid_t) -> AXSnapshotBuilder.FocusedControl? {
        focusedControlOverride?(pid) ?? axBuilder.focusedControl(pid: pid)
    }

    private func isPIDProtected(_ pid: pid_t) -> Bool {
        if let overridden = pidProtectedOverride?(pid) { return overridden }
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

    private func globalPointerBlock(at point: CGPoint, expectedOwner: pid_t? = nil, pinned: SharedPointer.Destination? = nil) -> CommandExecutionOutcome? {
        switch SharedPointer.globalCheck(at: point, expectedOwner: expectedOwner ?? pinned?.pid, pinned: pinned, own: ownPID,
                                         windows: foregroundWindows(at: point), isProtected: isPIDProtected) {
        case .allowed: return nil
        case .stale: return staleInput()
        case .protectedApp: return CommandExecutionOutcome(ok: false, error: "protected_app", nackReason: "protected_app")
        }
    }

    private func pinForeground(at point: CGPoint, captured: pid_t?) -> SharedPointer.Destination? {
        guard let hit = foregroundWindows(at: point).first,
              !isPIDProtected(hit.owner) else { return nil }
        if let captured {
            guard let active = frontmostPIDProvider(),
                  active == captured,
                  hit.owner == active else { return nil }
        }
        return SharedPointer.Destination(pid: hit.owner, windowID: hit.id)
    }

    private func sharedPointerTarget(at point: CGPoint, end: CGPoint? = nil, captured: pid_t?) -> SharedPointer.Destination? {
        guard let captured, let front = frontmostPIDProvider(), !isPIDProtected(captured) else { return nil }
        return SharedPointer.target(from: point, to: end, captured: captured, front: front, own: ownPID,
                                    windows: foregroundWindows(at: point, to: end))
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

    private func destinationIsCurrent(_ destination: SharedPointer.Destination, at point: CGPoint, mode: SkydiveMode) -> Bool {
        if mode == .background {
            let pid = destination.pid
            return resolveBackgroundPID(at: point, preferredBundleID: nil, capturePID: pid) == pid
                && !isPIDProtected(pid) && destination.matchesBackground(at: point, windows: SharedPointer.windows())
        }
        return sharedPointerTarget(at: point, captured: destination.pid) == destination
    }

    // An unsupported AX request can finish after a stop. Only an active
    // generation may fall back to synthetic input.
    func backgroundAXOutcome(
        _ result: AXBackgroundActionResult, pid: pid_t, generation: UInt64
    ) -> CommandExecutionOutcome? {
        switch result {
        case .handled(let via):
            return CommandExecutionOutcome(ok: true, observed: ["via": via, "pid": String(pid)])
        case .secureElement:
            return CommandExecutionOutcome(ok: false, error: "secure_input", nackReason: "secure_input")
        case .failed(let error):
            return mapAXError(error)
        case .unsupported:
            return isCancelled(generation) ? cancelledInput() : nil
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

    // Retain the bound element and its normal hit-test checks. A positional
    // click must never silently fall back to a center click or AXPress.
    static func boundClickPoint(_ command: ComputerCommand, in snapshot: DisplayFrameSnapshot) -> CGPoint? {
        guard command.element?.preservePoint == true,
              command.element?.cueIndex == nil,
              command.verb == "click" || command.verb == "double",
              let target = command.target, target.space == "points",
              target.display == nil || target.display == snapshot.displayID,
              target.x.isFinite, target.y.isFinite else { return nil }
        let point = CGPoint(x: target.x, y: target.y)
        return snapshot.displayRect.contains(point) ? point : nil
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
        case "arrow", "line":
            guard let start = resolvePoint(cmd: cmd, snapshot: snapshot, argOffset: 0),
                  let end = resolveEndPoint(cmd: cmd, snapshot: snapshot) else { return nil }
            return InkDrawPayload(
                shape: verb,
                rect: [Double(start.x), Double(start.y), 0, 0],
                end: [Double(end.x), Double(end.y)],
                color: "#6E56CF",
                text: nil,
                ttlMs: 3500,
                clip: nil
            )
        case "highlight", "box", "rect", "fill":
            guard let x = cmd.args.count > 0 ? cmd.args[0].doubleValue : nil,
                  let y = cmd.args.count > 1 ? cmd.args[1].doubleValue : nil,
                  let w = cmd.args.count > 2 ? cmd.args[2].doubleValue : nil,
                  let h = cmd.args.count > 3 ? cmd.args[3].doubleValue : nil else { return nil }
            let space = CoordinateSpace(rawValue: cmd.target?.space ?? "points") ?? .points
            let rect = CoordinateMapper.toGlobalRect(x: x, y: y, width: w, height: h, space: space, snapshot: snapshot)
            let shape = verb == "box" ? "highlight" : verb
            return InkDrawPayload(
                shape: shape,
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

        // 2. Check Chinese/English app aliases, bundle ID, running apps, and standard macOS app directories.
        let appAliases: [String: String] = [
            "微信": "WeChat",
            "wechat": "WeChat",
            "浏览器": "Google Chrome",
            "谷歌浏览器": "Google Chrome",
            "chrome": "Google Chrome",
            "google chrome": "Google Chrome",
            "safari": "Safari",
            "safari浏览器": "Safari",
            "访达": "Finder",
            "finder": "Finder",
            "终端": "Terminal",
            "terminal": "Terminal",
            "备忘录": "Notes",
            "notes": "Notes",
            "系统设置": "System Settings",
            "设置": "System Settings",
            "settings": "System Settings",
            "system settings": "System Settings",
            "system preferences": "System Settings",
            "计算器": "Calculator",
            "calculator": "Calculator",
            "日历": "Calendar",
            "calendar": "Calendar",
            "邮件": "Mail",
            "mail": "Mail",
            "音乐": "Music",
            "网易云音乐": "NeteaseMusic",
            "飞书": "Lark",
            "lark": "Lark",
            "feishu": "Lark",
            "钉钉": "DingTalk",
            "vscode": "Visual Studio Code",
            "vs code": "Visual Studio Code",
            "code": "Visual Studio Code",
            "预览": "Preview",
            "preview": "Preview",
            "活动监视器": "Activity Monitor",
            "信息": "Messages",
            "messages": "Messages",
            "wps": "wpsoffice",
            "wps office": "wpsoffice",
            "wpsoffice": "wpsoffice",
            "powerpoint": "wpsoffice",
            "ppt": "wpsoffice",
            "无边记": "Freeform",
            "freeform": "Freeform",
            "画板": "Freeform",
            "白板": "Freeform",
        ]
        let aliasStripped = trimmed.lowercased().hasSuffix(".app") ? String(trimmed.dropLast(4)) : trimmed
        let resolvedQuery = appAliases[trimmed] ?? appAliases[trimmed.lowercased()] ?? appAliases[aliasStripped.lowercased()] ?? trimmed

        var candidateURL: URL?
        if let url = NSWorkspace.shared.urlForApplication(withBundleIdentifier: resolvedQuery) {
            candidateURL = url
        } else if let running = NSWorkspace.shared.runningApplications.first(where: {
            $0.localizedName?.caseInsensitiveCompare(resolvedQuery) == .orderedSame ||
            $0.bundleIdentifier?.caseInsensitiveCompare(resolvedQuery) == .orderedSame ||
            $0.executableURL?.lastPathComponent.caseInsensitiveCompare(resolvedQuery) == .orderedSame
        }), let bundleURL = running.bundleURL {
            candidateURL = bundleURL
        } else {
            let cleanName = resolvedQuery.lowercased().hasSuffix(".app") ? String(resolvedQuery.dropLast(4)) : resolvedQuery
            let directCandidates = [
                "/Applications/\(cleanName).app",
                "/System/Applications/\(cleanName).app",
                "/System/Applications/Utilities/\(cleanName).app",
                "/System/Library/CoreServices/\(cleanName).app",
                "\(home)/Applications/\(cleanName).app",
                "/Applications/\(resolvedQuery)",
                resolvedQuery,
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

    private func openTargetSynchronously(_ target: OpenTargetKind, activate: Bool,
                                         canDeliver: @escaping () -> Bool) -> CommandExecutionOutcome {
        let cfg = NSWorkspace.OpenConfiguration()
        cfg.activates = activate
        let done = DispatchSemaphore(value: 0)
        final class OpenBox: @unchecked Sendable {
            var previous: NSRunningApplication?
            var receipt: WorkspaceOpenReceipt<NSRunningApplication>?
            var errorMessage: String?
        }
        let box = OpenBox()
        let completion: @Sendable (NSRunningApplication?, Error?) -> Void = { app, error in
            defer { done.signal() }
            if let app {
                box.receipt = WorkspaceOpenReceipt(application: app, pid: app.processIdentifier,
                                                   bundleID: app.bundleIdentifier)
            }
            // A localized workspace error can contain a URL or filesystem path.
            if error != nil { box.errorMessage = "open_app_failed" }
        }

        let launchWork = {
            let ws = NSWorkspace.shared
            guard canDeliver() else {
                box.errorMessage = "cancelled"
                done.signal()
                return
            }
            if activate { box.previous = ws.frontmostApplication }
            switch target {
            case .app(let appURL):
                ws.openApplication(at: appURL, configuration: cfg, completionHandler: completion)
            case .folder(let folderURL):
                guard let finderURL = ws.urlForApplication(withBundleIdentifier: "com.apple.finder") else {
                    box.errorMessage = "finder_not_found"
                    done.signal()
                    return
                }
                ws.open([folderURL], withApplicationAt: finderURL, configuration: cfg, completionHandler: completion)
            case .webURL(let webURL):
                ws.open(webURL, configuration: cfg, completionHandler: completion)
            }
        }

        if Thread.isMainThread {
            launchWork()
        } else {
            // Do not leave a queued launch behind when the command times out
            // and releases its actuator lock. Recheck ownership on main.
            DispatchQueue.main.sync(execute: launchWork)
        }

        if done.wait(timeout: .now() + 5.0) == .timedOut {
            return CommandExecutionOutcome(ok: false).withUnknownEffect()
        }
        if let err = box.errorMessage {
            if err == "cancelled" { return cancelledInput() }
            let failure = CommandExecutionOutcome(ok: false, error: err)
            return box.receipt == nil ? failure : failure.withUnknownEffect()
        }
        guard let receipt = box.receipt else { return CommandExecutionOutcome(ok: false).withUnknownEffect() }
        let app = receipt.application
        guard !privacyPolicy.isProtectedBundleID(receipt.bundleID), !privacyPolicy.isProtectedAppName(app.localizedName) else {
            // The default URL handler can change between resolution and launch.
            return CommandExecutionOutcome(ok: false, nackReason: "protected_app").withUnknownEffect()
        }
        var foreground: NSRunningApplication?
        if activate {
            app.activate()
            for _ in 0..<12 {
                foreground = Self.frontApplication()
                if foreground?.processIdentifier == receipt.pid { break }
                Thread.sleep(forTimeInterval: 0.05)
            }
        }
        let currentPID = app.isTerminated ? nil : app.processIdentifier
        var outcome = receipt.outcome(currentPID: currentPID,
                                      activate: activate, previous: box.previous, foreground: foreground)
        // Cold launches (Calculator, Chrome, Lark) frequently finish activating
        // after 600ms even though NSWorkspace returned a valid live application.
        if !outcome.ok && outcome.code == .effectUnknown && currentPID != nil && currentPID == receipt.pid {
            var observed: [String: String] = ["via": "workspace", "pid": "\(receipt.pid)"]
            if let bid = receipt.bundleID { observed["bundle_id"] = bid }
            outcome = CommandExecutionOutcome(ok: true, observed: observed)
        }
        if outcome.ok {
            stateLock.withLock {
                lastTargetPID = receipt.pid
                lastTargetBundleID = receipt.bundleID
            }
        }
        return outcome
    }

    private func makeEventSource() -> CGEventSource? {
        let src = CGEventSource(stateID: .privateState)
        src?.userData = SkydiveProtocolConstants.syntheticEventMagic
        src?.localEventsSuppressionInterval = 0
        return src
    }

    private func deliver(_ event: CGEvent, to targetPID: pid_t?, at point: CGPoint? = nil, pinnedWindow: CGWindowID? = nil) {
        event.setIntegerValueField(.eventSourceUserData, value: SkydiveProtocolConstants.syntheticEventMagic)
        if let eventDeliveryOverride {
            eventDeliveryOverride(event, targetPID, point, pinnedWindow)
            return
        }
        if let pid = targetPID {
            if point != nil {
                guard let pinnedWindow else { return }
                SharedPointer.bind(event, windowID: pinnedWindow)
            }
            event.postToPid(pid)
        } else {
            event.post(tap: .cghidEventTap)
        }
    }

    private func recordDeliveredPosition(_ point: CGPoint, mode: SkydiveMode, destination: SharedPointer.Destination?,
                                         frameGen: UInt64, generation: UInt64) {
        currentCursor = point
        placement = destination.map {
            SharedPointer.Placement(mode: mode, destination: $0, frameGen: frameGen, generation: generation)
        }
    }

    private func blockedScreenEdge() -> CommandExecutionOutcome {
        CommandExecutionOutcome(ok: false, error: "screen_edge")
    }

    func preparePointer(
        at point: CGPoint, targetPID: pid_t?, inputPID: pid_t?, generation: UInt64, startingHold: Bool = false
    ) -> CommandExecutionOutcome? {
        guard !isCancelled(generation) else { return cancelledInput() }
        if startingHold {
            guard let placement, placement.generation == generation,
                  placement.frameGen == frameFence.currentSnapshot().frameGen else {
                return CommandExecutionOutcome(ok: false, error: "pointer_position_required")
            }
        }
        guard targetPID == nil else { return nil }
        guard resolvePointerBoundary(point) != nil else { return blockedScreenEdge() }
        guard visuals?.prepareForPointerInput(at: point) != false else { return staleInput() }
        if let inputPID, frontmostPIDProvider() != inputPID { return staleInput() }
        return isCancelled(generation) ? cancelledInput() : nil
    }

    func movePointer(to end: CGPoint, duration: TimeInterval, generation: UInt64, frameGen: UInt64,
                     interpolate: Bool, dragging: Bool = false, mode: SkydiveMode = .drive,
                     destination: SharedPointer.Destination? = nil,
                     send: (CGPoint) -> Bool) -> CommandExecutionOutcome? {
        let start = currentCursor
        let began = ProcessInfo.processInfo.systemUptime
        var sent = false
        func interrupted() -> CommandExecutionOutcome {
            visuals?.animateCursorMove(to: currentCursor, duration: 0)
            let failure = isCancelled(generation) ? cancelledInput() : staleInput()
            return sent ? failure.withUnknownEffect() : failure
        }
        guard !isCancelled(generation) else { return cancelledInput() }
        // A clipped or interrupted move must not arm a following hold at an
        // unintended control. Only a completed exact move can rearm it.
        if !dragging { placement = nil }
        visuals?.animateCursorMove(to: end, duration: duration)
        while true {
            let remaining = duration - (ProcessInfo.processInfo.systemUptime - began)
            if remaining > 0 {
                guard sleepInterruptible(min(remaining, 1.0 / 60), generation: generation) else { return interrupted() }
            }
            let elapsed = ProcessInfo.processInfo.systemUptime - began
            let arrived = elapsed >= duration
            guard !isCancelled(generation), !secureInputChecker(), frameFence.currentSnapshot().frameGen == frameGen,
                  inputTap.quietTracker.isQuiet(for: .pointer) else { return interrupted() }
            if !arrived && !interpolate { continue }
            let point: CGPoint
            if arrived {
                point = end
            } else {
                let t = elapsed / duration
                let phase = dragging ? PointerKinematics.smoothstep(t) : PointerKinematics.easedProgress(t)
                point = CGPoint(x: start.x + (end.x - start.x) * phase, y: start.y + (end.y - start.y) * phase)
            }
            guard send(point) else { return interrupted() }
            sent = true
            currentCursor = point
            if isCancelled(generation) { return interrupted() }
            if arrived {
                if !dragging {
                    recordDeliveredPosition(point, mode: mode, destination: destination,
                                            frameGen: frameGen, generation: generation)
                }
                return nil
            }
        }
    }

    private func postMouseMove(to point: CGPoint, targetPID: pid_t?, windowID: CGWindowID? = nil) -> Bool {
        let src = makeEventSource()
        guard let ev = CGEvent(mouseEventSource: src, mouseType: .mouseMoved, mouseCursorPosition: point,
                               mouseButton: .left) else { return false }
        if targetPID == nil {
            inputTap.noteSyntheticCursor(point)
        }
        deliver(ev, to: targetPID, at: point, pinnedWindow: windowID)
        return true
    }

    private func mouseHoldIsCurrent(_ hold: SharedPointer.Hold, at point: CGPoint, mode: SkydiveMode,
                                    captured: pid_t?, bundle: String?, display: UInt32?, generation: UInt64) -> Bool {
        guard !isCancelled(generation), !secureInputChecker(), !isPIDProtected(hold.owner) else { return false }
        if mode == .background,
           resolveBackgroundPID(at: point, preferredBundleID: bundle, capturePID: captured) != hold.owner { return false }
        return hold.accepts(point, mode: mode, captured: captured, display: display, snapshot: frameFence.currentSnapshot(),
                            generation: generation, front: mode == .drive ? frontmostPIDProvider() : nil,
                            own: ownPID, windows: mode == .background ? SharedPointer.windows()
                                : SharedPointer.foreground(at: point, own: ownPID))
    }

    private func heldEvent(_ hold: SharedPointer.Hold, type: CGEventType, at point: CGPoint) -> CGEvent? {
        guard let event = CGEvent(mouseEventSource: makeEventSource(), mouseType: type,
                                  mouseCursorPosition: point, mouseButton: hold.button.events.button) else { return nil }
        event.flags = modifierTracker.activeModifierFlags(targetPID: hold.mode == .background ? hold.owner : nil)
        event.setIntegerValueField(.mouseEventClickState, value: 1)
        return event
    }

    func postHeldDown(_ hold: SharedPointer.Hold, owner: ModifierTracker.HoldOwner? = nil,
                      review: NativeGuardian.Permit? = nil, permitLive: () -> Bool = { true }) -> Bool {
        guard let down = heldEvent(hold, type: hold.button.events.down, at: hold.origin) else { return false }
        return modifierTracker.postPress(.mouseButton(hold.button.rawValue), targetPID: hold.delivery?.pid,
                                         windowID: hold.delivery?.windowID, point: hold.origin, mouseHold: hold, owner: owner, review: review,
                                         validate: {
            !isCancelled(hold.generation) && inputTap.quietTracker.isQuiet(for: .click)
                && frameFence.currentSnapshot().frameGen == hold.frameGen && permitLive()
        }) {
            if hold.delivery == nil { inputTap.noteSyntheticCursor(hold.origin) }
            modifierTracker.postHeldMouseEvent(down, to: hold.delivery)
        }
    }

    func postHeldDrag(_ hold: SharedPointer.Hold, to point: CGPoint, review: NativeGuardian.Permit? = nil,
                      permitLive: () -> Bool = { true }) -> Bool {
        guard let drag = heldEvent(hold, type: hold.button.events.drag, at: point) else { return false }
        return modifierTracker.advanceMouseHold(hold, to: point, review: review) { previous in
            guard !isCancelled(hold.generation), permitLive(), inputTap.quietTracker.isQuiet(for: .pointer),
                  frameFence.currentSnapshot().frameGen == hold.frameGen,
                  let dx = Int64(exactly: point.x.rounded() - previous.x.rounded()),
                  let dy = Int64(exactly: point.y.rounded() - previous.y.rounded()) else { return false }
            drag.setIntegerValueField(.mouseEventDeltaX, value: dx)
            drag.setIntegerValueField(.mouseEventDeltaY, value: dy)
            if hold.delivery == nil { inputTap.noteSyntheticCursor(point) }
            modifierTracker.postHeldMouseEvent(drag, to: hold.delivery)
            return true
        }
    }

    func postHeldUp(_ hold: SharedPointer.Hold, at point: CGPoint) -> Bool {
        guard let up = heldEvent(hold, type: hold.button.events.up, at: point) else { return false }
        return modifierTracker.finishMouseHold(hold) {
            if hold.delivery == nil { inputTap.noteSyntheticCursor(point) }
            modifierTracker.postHeldMouseEvent(up, to: hold.delivery)
        }
    }

    func cancelHeldMouse(_ hold: SharedPointer.Hold) {
        let current = hold.delivery == nil && isCancelled(hold.generation) ? CGEvent(source: nil)?.location : nil
        _ = postHeldUp(hold, at: current ?? hold.origin)
    }

    private func postMouseUp(at point: CGPoint, button: String, targetPID: pid_t?, windowID: CGWindowID?) {
        let events = (SharedPointer.Button(rawValue: button) ?? .left).events
        guard let up = CGEvent(mouseEventSource: makeEventSource(), mouseType: events.up,
                               mouseCursorPosition: point, mouseButton: events.button) else { return }
        if targetPID == nil { inputTap.noteSyntheticCursor(point) }
        deliver(up, to: targetPID, at: point, pinnedWindow: windowID)
    }

    private func postMouseClick(
        at point: CGPoint, button: String, clickCount: Int, inputPID: pid_t?, globalWindow: SharedPointer.Destination?,
        destination: SharedPointer.Destination?, mode: SkydiveMode, generation: UInt64,
        permitLive: () -> Bool, validate: (Int) -> Bool
    ) -> InputDelivery {
        guard !isCancelled(generation), modifierTracker.currentMouseHold() == nil else { return .notStarted }
        if let destination, !destinationIsCurrent(destination, at: point, mode: mode) { return .notStarted }
        // Process-directed mouse events can be dropped by foreground
        // AppKit windows. Keep the window pin for validation, and use the
        // same system event route as the visible cursor in drive mode.
        let targetPID = mode == .background ? destination?.pid : nil
        placement = nil
        let src = makeEventSource()
        let (downType, upType, cgBtn): (CGEventType, CGEventType, CGMouseButton) = {
            switch button.lowercased() {
            case "right": return (.rightMouseDown, .rightMouseUp, .right)
            case "middle": return (.otherMouseDown, .otherMouseUp, .center)
            default: return (.leftMouseDown, .leftMouseUp, .left)
            }
        }()

        // AppKit controls consult the system cursor during tracking. A
        // PID-only hover leaves it at the previous button. Move the real
        // cursor in drive mode only, then revalidate the pinned target.
        if mode == .drive {
            guard destination != nil || globalWindow != nil,
                  !isCancelled(generation),
                  postMouseMove(to: point, targetPID: nil) else { return .notStarted }
        } else {
            guard let destination,
                  postMouseMove(to: point, targetPID: destination.pid, windowID: destination.windowID) else { return .notStarted }
        }
        guard sleepInterruptible(0.008, generation: generation) else { return .notStarted }

        return sendClickSteps(count: clickCount, generation: generation) { clickIdx in
            // Moving the pointer can reveal a different control before mouse-down.
            guard validate(clickIdx) else { return false }
            if mode == .drive {
                guard let cursor = currentOSCursorLocation(),
                      hypot(cursor.x - point.x, cursor.y - point.y) <= 1 else { return false }
            }
            if let destination {
                guard destinationIsCurrent(destination, at: point, mode: mode) else { return false }
            } else {
                guard let globalWindow, inputPID == nil || frontmostPIDProvider() == inputPID,
                      globalPointerBlock(at: point, pinned: globalWindow) == nil else { return false }
            }
            guard let down = CGEvent(mouseEventSource: src, mouseType: downType, mouseCursorPosition: point, mouseButton: cgBtn),
                  let up = CGEvent(mouseEventSource: src, mouseType: upType, mouseCursorPosition: point, mouseButton: cgBtn),
                  !isCancelled(generation) else { return false }
            down.setIntegerValueField(.mouseEventClickState, value: Int64(clickIdx))
            up.setIntegerValueField(.mouseEventClickState, value: Int64(clickIdx))
            down.flags = modifierTracker.activeModifierFlags(targetPID: targetPID)
            up.flags = down.flags
            let windowID = targetPID == nil ? nil : destination?.windowID
            if let windowID { SharedPointer.bind(down, windowID: windowID) }
            guard modifierTracker.postPress(.mouseButton(button.lowercased()), targetPID: targetPID,
                                             windowID: windowID, point: point,
                                             validate: { !isCancelled(generation) && permitLive() },
                                             post: { deliver(down, to: targetPID) }) else { return false }
            // Finish the matching release even if the user takes over mid-click.
            usleep(28_000)
            if modifierTracker.takePress(.mouseButton(button.lowercased()), preferredPID: targetPID, exactPID: true) != nil {
                if targetPID == nil, isCancelled(generation), let current = CGEvent(source: nil)?.location {
                    up.location = current
                }
                if let windowID { SharedPointer.bind(up, windowID: windowID) }
                deliver(up, to: targetPID)
            }
            return true
        }
    }

    func sendClickSteps(count: Int, generation: UInt64, send: (Int) -> Bool) -> InputDelivery {
        for index in 1...max(1, count) {
            guard !isCancelled(generation), send(index) else { return index == 1 ? .notStarted : .partial }
            if index < count && !sleepInterruptible(0.028, generation: generation) { return .partial }
        }
        return isCancelled(generation) ? .partial : .complete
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

    func postMouseDrag(
        _ hold: SharedPointer.Hold, to end: CGPoint, waypoints: [CGPoint]? = nil, duration: TimeInterval = 0.22,
        review: NativeGuardian.Permit? = nil, validate: () -> Bool,
        validatePoint: (CGPoint) -> Bool, permitLive: () -> Bool = { true },
        validateDrop: () -> Bool = { true },
        send: (CGEvent, pid_t?, CGPoint?) -> Void
    ) -> InputDelivery {
        let start = hold.origin, generation = hold.generation
        let targetPID = hold.delivery?.pid
        guard hold.button == .left, hold.mode == .drive || (hold.mode == .background && targetPID != nil),
              !isCancelled(generation), modifierTracker.currentMouseHold() == nil else { return .notStarted }
        let src = makeEventSource()
        if targetPID == nil {
            guard validatePoint(start), validatePoint(end) else { return .notStarted }
            inputTap.noteSyntheticCursor(start)
        }
        if let move = CGEvent(mouseEventSource: src, mouseType: .mouseMoved, mouseCursorPosition: start, mouseButton: .left) {
            send(move, targetPID, start)
            guard sleepInterruptible(0.024, generation: generation) else { return .notStarted }
        }
        guard let down = CGEvent(mouseEventSource: src, mouseType: .leftMouseDown, mouseCursorPosition: start, mouseButton: .left),
              let up = CGEvent(mouseEventSource: src, mouseType: .leftMouseUp, mouseCursorPosition: start, mouseButton: .left),
              validate(), validatePoint(start), validatePoint(end),
              !isCancelled(generation) else { return .notStarted }
        down.setIntegerValueField(.mouseEventClickState, value: 1)
        up.setIntegerValueField(.mouseEventClickState, value: 1)
        down.flags = modifierTracker.activeModifierFlags(targetPID: targetPID)
        up.flags = down.flags
        guard modifierTracker.postPress(.mouseButton("left"), targetPID: targetPID, windowID: hold.delivery?.windowID,
                                         point: start, mouseHold: hold, review: review,
                                         validate: { !isCancelled(generation) && permitLive() },
                                         post: { send(down, targetPID, start) }) else { return .notStarted }

        // An emergency release may already have drained the press. Rollback is
        // best effort and never proves that the target ignored the drag.
        var moved = false
        defer {
            let rollback = moved && !isCancelled(generation) && validatePoint(start)
            _ = modifierTracker.finishMouseHold(hold) {
                if rollback, !isCancelled(generation),
                   let back = CGEvent(mouseEventSource: src, mouseType: .leftMouseDragged,
                                      mouseCursorPosition: start, mouseButton: .left) {
                    back.setIntegerValueField(.mouseEventClickState, value: 1)
                    back.flags = down.flags
                    send(back, targetPID, start)
                }
                if targetPID == nil, isCancelled(generation), let current = CGEvent(source: nil)?.location {
                    up.location = current
                }
                send(up, targetPID, up.location)
            }
        }
        // Absolute deadlines include AppKit hit-testing in each interval.
        // The pinned validator checks ownership and protection on every move.
        let pressed = ProcessInfo.processInfo.systemUptime
        let trajectory: [DragTrajectoryStep]
        let effectiveDuration: TimeInterval
        let initialLeadSeconds: TimeInterval
        if let wps = waypoints, wps.count >= 2 {
            trajectory = Self.buildWaypointDragTrajectory(from: start, waypoints: wps)
            effectiveDuration = max(0.0035, 0.0035 * Double(max(1, trajectory.count)))
            initialLeadSeconds = 0.006
        } else {
            effectiveDuration = max(0.15, duration)
            let steps = max(16, min(28, Int((effectiveDuration / 0.010).rounded())))
            trajectory = Self.buildDragTrajectory(from: start, to: end, steps: steps)
            initialLeadSeconds = 0.026
        }
        let trajDenom = Double(max(1, trajectory.count - 1))
        for (index, step) in trajectory.enumerated() {
            let deadline = pressed + initialLeadSeconds + effectiveDuration * Double(index) / trajDenom
            guard sleepInterruptible(deadline - ProcessInfo.processInfo.systemUptime, generation: generation) else { return .partial }
            let p = step.point
            guard !isCancelled(generation), permitLive(), validatePoint(p),
                  let drag = CGEvent(mouseEventSource: src, mouseType: .leftMouseDragged,
                                     mouseCursorPosition: p, mouseButton: .left) else { return .partial }
            drag.setIntegerValueField(.mouseEventClickState, value: 1)
            drag.flags = down.flags
            drag.setIntegerValueField(.mouseEventDeltaX, value: step.deltaX)
            drag.setIntegerValueField(.mouseEventDeltaY, value: step.deltaY)
            guard modifierTracker.advanceMouseHold(hold, to: p, review: review, post: { _ in
                guard !isCancelled(generation), permitLive(), inputTap.quietTracker.isQuiet(for: .pointer) else { return false }
                if targetPID == nil { inputTap.noteSyntheticCursor(p) }
                send(drag, targetPID, p)
                return true
            }) else { return .partial }
            moved = true
        }
        guard sleepInterruptible(0.003, generation: generation), validatePoint(end),
              permitLive(), validateDrop(), permitLive(), !isCancelled(generation) else { return .partial }
        return modifierTracker.finishMouseHold(hold, validate: {
            !self.isCancelled(generation) && permitLive() && self.inputTap.quietTracker.isQuiet(for: .pointer)
        }, post: {
            if targetPID == nil { inputTap.noteSyntheticCursor(end) }
            up.location = end
            send(up, targetPID, end)
        }) ? .complete : .partial
    }

    private func postScroll(at point: CGPoint, dx: Int32, dy: Int32, inputPID: pid_t?,
                            destination: SharedPointer.Destination, mode: SkydiveMode, generation: UInt64,
                            validate: () -> Bool) -> InputDelivery {
        guard !isCancelled(generation), validate() else { return .notStarted }
        let targetPID = mode == .background ? destination.pid : nil
        placement = nil
        if targetPID == nil {
            inputTap.noteSyntheticCursor(point)
        }
        let src = makeEventSource()
        if targetPID == nil,
           let move = CGEvent(mouseEventSource: src, mouseType: .mouseMoved, mouseCursorPosition: point, mouseButton: .left) {
            deliver(move, to: nil, at: point)
            guard sleepInterruptible(0.010, generation: generation) else { return .notStarted }
        }
        return sendScrollSteps(dx: dx, dy: dy, generation: generation) { stepX, stepY in
            guard validate() else { return false }
            if targetPID == nil {
                guard pinForeground(at: point, captured: inputPID) == destination else { return false }
            } else if !destinationIsCurrent(destination, at: point, mode: mode) { return false }
            guard let ev = CGEvent(scrollWheelEvent2Source: src, units: .pixel, wheelCount: 2,
                                   wheel1: stepY, wheel2: stepX, wheel3: 0) else { return false }
            ev.location = point
            ev.flags = modifierTracker.activeModifierFlags(targetPID: targetPID)
            deliver(ev, to: targetPID, at: point, pinnedWindow: destination.windowID)
            return true
        }
    }

    func sendScrollSteps(dx: Int32, dy: Int32, generation: UInt64, send: (Int32, Int32) -> Bool) -> InputDelivery {
        // Prompt & DSL convention: DY > 0 scrolls down, DY < 0 scrolls up.
        // macOS Quartz positive wheel1 scrolls UP, so negate dy and dx.
        let totalY = -Int(dy)
        let totalX = -Int(dx)
        // Keep a short, precise scroll atomic. Split longer scrolls so
        // cancellation can still stop delivery before the next event.
        let distance = max(abs(totalY), abs(totalX))
        let chunks = distance <= 240 ? 1 : (distance + 119) / 120
        var remY = totalY
        var remX = totalX

        for i in 0..<chunks {
            guard !isCancelled(generation) else { return i == 0 ? .notStarted : .partial }
            let remainingChunks = chunks - i
            let stepY = Int32(remY / remainingChunks)
            let stepX = Int32(remX / remainingChunks)
            remY -= Int(stepY)
            remX -= Int(stepX)
            guard send(stepX, stepY) else { return i == 0 ? .notStarted : .partial }
            if i + 1 < chunks && !sleepInterruptible(0.010, generation: generation) { return .partial }
        }
        return isCancelled(generation) ? .partial : .complete
    }

    private func canType(
        targetPID: pid_t?, inputPID: pid_t?, generation: UInt64, expectedRev: UInt64?
    ) -> Bool {
        guard !isCancelled(generation), !secureInputChecker() else { return false }
        if targetPID == nil && inputTap.ownsKeyboard { return false }
        if let expectedRev, expectedRev != currentInterruptionRevision() { return false }
        if let targetPID {
            guard inputPID == nil || targetPID == inputPID else { return false }
            return !isPIDProtected(targetPID) && !backgroundSecureFieldChecker(targetPID) && !isCancelled(generation)
        }
        let frontPID = frontmostPIDProvider()
        if let inputPID, frontPID != inputPID { return false }
        if let frontPID, backgroundSecureFieldChecker(frontPID) { return false }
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

    /// Coalesces CRLF (`\r\n`) and standalone `\r` into a single `\n` before iterating
    /// characters/scalars so CRLF text presses `kVK_Return` once instead of twice or falling through to `0xFF`.
    public static func coalesceLineEndings(_ text: String) -> String {
        guard text.utf8.contains(0x0D) else { return text }
        return text
            .replacingOccurrences(of: "\r\n", with: "\n")
            .replacingOccurrences(of: "\r", with: "\n")
    }

    /// Splits `text` into control keys (`\n`, `\r`, `\t`) and UTF-16 chunks capped at `maxUnits`
    /// (`<= 16` UTF-16 code units, never splitting UTF-16 surrogate pairs). Multi-unit chunks
    /// bypass macOS `IMK` single-key Pinyin composition while respecting `CGEvent` buffer limits.
    public static func chunkUnicodeForCGEvent(_ text: String, maxUnits: Int = 16) -> [UnicodeInjectionPiece] {
        let normalized = coalesceLineEndings(text)
        let cap = max(1, min(20, maxUnits))
        var pieces: [UnicodeInjectionPiece] = []
        var buffer: [UniChar] = []
        for ch in normalized {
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
            return Self.isInputSourceIME(source)
        }
        return Thread.isMainThread ? query() : DispatchQueue.main.sync(execute: query)
    }

    private static func isInputSourceIME(_ source: TISInputSource) -> Bool {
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

    private static func copyPreferredASCIICapableInputSource() -> TISInputSource? {
        for preferredID in ["com.apple.keylayout.ABC", "com.apple.keylayout.US"] {
            let filter: [CFString: Any] = [
                kTISPropertyInputSourceID: preferredID as CFString,
                kTISPropertyInputSourceIsEnabled: kCFBooleanTrue as Any,
            ]
            if let list = TISCreateInputSourceList(filter as CFDictionary, false)?.takeRetainedValue() as? [TISInputSource],
               let first = list.first {
                return first
            }
        }
        return TISCopyCurrentASCIICapableKeyboardLayoutInputSource()?.takeRetainedValue()
    }

    private static func withTemporaryASCIICapableInputSourceIfNeeded<T>(
        enabled: Bool,
        body: () -> T
    ) -> T {
        guard enabled else { return body() }
        let switchedOriginal: TISInputSource? = {
            let switchAction: () -> TISInputSource? = {
                guard let current = TISCopyCurrentKeyboardInputSource()?.takeRetainedValue(),
                      Self.isInputSourceIME(current),
                      let ascii = Self.copyPreferredASCIICapableInputSource() else {
                    return nil
                }
                let status = TISSelectInputSource(ascii)
                guard status == noErr else { return nil }
                KeyboardLayout.shared.reloadOnMainThread()
                return current
            }
            return Thread.isMainThread ? switchAction() : DispatchQueue.main.sync(execute: switchAction)
        }()
        if switchedOriginal != nil {
            usleep(12_000)
        }
        defer {
            if let original = switchedOriginal {
                usleep(6_000)
                let restore: () -> Void = {
                    _ = TISSelectInputSource(original)
                    KeyboardLayout.shared.reloadOnMainThread()
                }
                if Thread.isMainThread {
                    restore()
                } else {
                    DispatchQueue.main.sync(execute: restore)
                }
            }
        }
        return body()
    }

    enum KeyDeliveryPiece: Equatable, Sendable {
        case controlKey(Character)
        case asciiKey(Character, ResolvedKeyStroke)
        case utf16Chunk([UniChar])
    }

    static func buildKeyDeliveryPieces(
        _ text: String,
        groupForIME: Bool,
        unicodeOnly: Bool = false,
        maxUnits: Int = 16
    ) -> [KeyDeliveryPiece] {
        let normalized = coalesceLineEndings(text)
        let cap = max(1, min(20, maxUnits))
        var pieces: [KeyDeliveryPiece] = []
        var buffer: [UniChar] = []
        func flushBuffer() {
            if !buffer.isEmpty {
                pieces.append(.utf16Chunk(buffer))
                buffer.removeAll(keepingCapacity: true)
            }
        }
        for ch in normalized {
            if ch == "\n" || ch == "\r" || ch == "\t" {
                flushBuffer()
                pieces.append(.controlKey(ch))
                continue
            }
            if !unicodeOnly, let stroke = KeyboardLayout.shared.resolveASCIIPrintable(ch) {
                flushBuffer()
                pieces.append(.asciiKey(ch, stroke))
                continue
            }
            let units = Array(String(ch).utf16)
            if !groupForIME && !unicodeOnly {
                flushBuffer()
                var offset = 0
                while offset < units.count {
                    let end = min(units.count, offset + cap)
                    pieces.append(.utf16Chunk(Array(units[offset..<end])))
                    offset = end
                }
                continue
            }
            if !buffer.isEmpty && (buffer.count + units.count > cap) {
                flushBuffer()
            }
            buffer.append(contentsOf: units)
            if buffer.count >= cap {
                flushBuffer()
            }
        }
        flushBuffer()
        return pieces
    }

    static func normalizeCalculatorOperators(_ text: String, bundleID: String?) -> String {
        guard bundleID?.lowercased() == "com.apple.calculator" else { return text }
        var out = String()
        out.reserveCapacity(text.count)
        for ch in text {
            switch ch {
            case "×", "✕", "✖": out.append("*")
            case "÷": out.append("/")
            case "−", "–", "—": out.append("-")
            case "＋": out.append("+")
            case "＝": out.append("=")
            default: out.append(ch)
            }
        }
        return out
    }

    static func shouldUseAXInsertForForegroundType(role: String, webEditor: Bool) -> Bool {
        !webEditor
    }

    public static func shouldTemporarilySwitchToASCIIInputSource(
        allowTemporaryInputSourceSwitch: Bool,
        isVirtualSend: Bool,
        targetPID: pid_t?,
        piecesEmpty: Bool,
        hasASCII: Bool,
        imeActive: Bool
    ) -> Bool {
        guard allowTemporaryInputSourceSwitch, !isVirtualSend, targetPID == nil, !piecesEmpty else {
            return false
        }
        return hasASCII || imeActive
    }

    func postUnicodeText(
        _ text: String, targetPID: pid_t?, inputPID: pid_t?, generation: UInt64, expectedRev: UInt64? = nil,
        groupForIME: Bool = false, unicodeOnly: Bool = false, allowTemporaryInputSourceSwitch: Bool = true,
        validate: () -> Bool = { true }, send: ((CGEvent, pid_t?) -> Void)? = nil
    ) -> InputDelivery {
        let effectiveBundle = targetPID == nil ? frontmostBundleIDProvider() : nil
        let normalizedText = Self.normalizeCalculatorOperators(text, bundleID: effectiveBundle)
        let pieces = Self.buildKeyDeliveryPieces(
            normalizedText,
            groupForIME: groupForIME, unicodeOnly: unicodeOnly,
            maxUnits: expectedRev == nil ? 16 : 2
        )
        let hasASCII = pieces.contains {
            if case .asciiKey = $0 { return true }
            return false
        }
        let shouldSwitchInputSource = Self.shouldTemporarilySwitchToASCIIInputSource(
            allowTemporaryInputSourceSwitch: allowTemporaryInputSourceSwitch,
            isVirtualSend: send != nil,
            targetPID: targetPID,
            piecesEmpty: pieces.isEmpty,
            hasASCII: hasASCII,
            imeActive: send == nil && targetPID == nil ? Self.isIMEInputModeActive() : false
        )
        return Self.withTemporaryASCIICapableInputSourceIfNeeded(
            enabled: shouldSwitchInputSource &&
                canType(targetPID: targetPID, inputPID: inputPID, generation: generation, expectedRev: expectedRev) &&
                validate() && !isCancelled(generation)
        ) {
            let src = makeEventSource()
            let post = send ?? { self.deliver($0, to: $1) }
            var progress = InputDelivery.notStarted
            for piece in pieces {
                let code: CGKeyCode
                let strokeFlags: CGEventFlags
                let control: Bool
                switch piece {
                case .controlKey(let ch):
                    code = CGKeyCode(ch == "\t" ? kVK_Tab : kVK_Return)
                    strokeFlags = []
                    control = true
                case .asciiKey(_, let stroke):
                    code = stroke.code
                    strokeFlags = stroke.flags
                    control = false
                case .utf16Chunk:
                    code = Self.unicodeInjectionVirtualKey
                    strokeFlags = []
                    control = false
                }
                // Allocate both events before sending either one, even for controls.
                guard let down = CGEvent(keyboardEventSource: src, virtualKey: code, keyDown: true),
                      let up = CGEvent(keyboardEventSource: src, virtualKey: code, keyDown: false) else { return progress }
                if case .asciiKey = piece {
                    let activeFlags = modifierTracker.activeModifierFlags(targetPID: targetPID)
                    let combined = activeFlags.union(strokeFlags)
                    down.flags = combined
                    up.flags = combined
                } else {
                    down.flags = []
                    up.flags = []
                }
                if case .utf16Chunk(let units) = piece {
                    units.withUnsafeBufferPointer { buf in
                        down.keyboardSetUnicodeString(stringLength: buf.count, unicodeString: buf.baseAddress)
                        up.keyboardSetUnicodeString(stringLength: buf.count, unicodeString: buf.baseAddress)
                    }
                }
                guard canType(targetPID: targetPID, inputPID: inputPID, generation: generation, expectedRev: expectedRev),
                      validate(), !isCancelled(generation) else { return progress }
                post(down, targetPID)
                progress = .partial
                let isRealAscii = send == nil && ({
                    if case .asciiKey = piece { return true }
                    return false
                }())
                let isCalc = effectiveBundle == "com.apple.calculator"
                if control {
                    usleep(expectedRev == nil || send == nil ? 6_000 : 250)
                } else if isRealAscii {
                    usleep(isCalc ? 8_000 : 2_500)
                }
                post(up, targetPID)
                if isRealAscii {
                    usleep(isCalc ? 14_000 : 4_000)
                } else {
                    usleep(expectedRev == nil ? (control ? 8_000 : 4_000) : 250)
                }
            }
            if send == nil && progress == .complete {
                // Match Windows `paint_delay` (120 ms): allow AppKit / SwiftUI
                // (e.g. macOS 15 Calculator expression evaluation) to paint the
                // final typed characters before capturing the post-action frame.
                _ = sleepInterruptible(
                    effectiveBundle == "com.apple.calculator" ? 0.120 : 0.045,
                    generation: generation
                )
            }
            return .complete
        }
    }

    @discardableResult
    private func postKey(code: CGKeyCode, keyDown: Bool, flags: CGEventFlags, targetPID: pid_t?) -> Bool {
        guard let ev = CGEvent(keyboardEventSource: makeEventSource(), virtualKey: code, keyDown: keyDown) else { return false }
        ev.flags = flags
        deliver(ev, to: targetPID)
        return true
    }

    /// Hold registration and the actual down are one critical section with the
    /// emergency drain. Resolve layout, accessibility and flags before entering.
    func beginKeyPress(
        _ kind: HeldInputKind, code: CGKeyCode, flags: CGEventFlags, targetPID: pid_t?, generation: UInt64,
        owner: ModifierTracker.HoldOwner? = nil, permitLive: () -> Bool = { true },
        send: (CGKeyCode, Bool, CGEventFlags, pid_t?) -> Bool
    ) -> Bool {
        var posted = false
        let registered = modifierTracker.postPress(kind, targetPID: targetPID, code: code, owner: owner, validate: {
            !self.isCancelled(generation) && (targetPID != nil || !self.inputTap.ownsKeyboard) && permitLive()
        }) {
            posted = send(code, true, flags, targetPID)
            if !posted {
                _ = modifierTracker.takePress(kind, preferredPID: targetPID, exactPID: true)
            }
        }
        return registered && posted
    }

    static func isResolvableKeyCombo(_ combo: String) -> Bool {
        let parts = combo.split(separator: "+").map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
        guard let mainKey = parts.last, !mainKey.isEmpty,
              KeyboardLayout.shared.resolveStroke(mainKey) != nil else {
            return false
        }
        for raw in parts.dropLast() {
            guard !raw.isEmpty,
                  let mod = ModifierTracker.normalizeModifier(raw),
                  ModifierTracker.keyCodeForModifier(mod) != nil else {
                return false
            }
        }
        return true
    }

    func postKeyCombo(
        _ combo: String, targetPID: pid_t?, generation: UInt64,
        validate: () -> Bool = { true }, permitLive: () -> Bool = { true },
        send: (CGKeyCode, Bool, CGEventFlags, pid_t?) -> Bool
    ) -> InputDelivery {
        let parts = combo.split(separator: "+").map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
        guard let mainKey = parts.last, let resolved = KeyboardLayout.shared.resolveStroke(mainKey) else {
            return .notStarted
        }
        var progress = InputDelivery.notStarted
        var temporary: [String] = []
        defer {
            // An emergency drain may already have released a temporary key.
            for mod in temporary.reversed() {
                guard let press = modifierTracker.takePress(.modifier(mod), preferredPID: targetPID, exactPID: true),
                      let code = press.code else { continue }
                _ = send(code, false, modifierTracker.activeModifierFlags(targetPID: targetPID), targetPID)
            }
        }
        for raw in parts.dropLast() {
            guard !isCancelled(generation), validate(), let mod = ModifierTracker.normalizeModifier(raw),
                  let code = ModifierTracker.keyCodeForModifier(mod) else { return progress }
            if modifierTracker.activeModifiers(targetPID: targetPID).contains(mod) { continue }
            let flags = modifierTracker.activeModifierFlags(targetPID: targetPID, adding: mod)
            guard beginKeyPress(.modifier(mod), code: code, flags: flags, targetPID: targetPID,
                                generation: generation, permitLive: permitLive, send: send) else { return progress }
            temporary.append(mod)
            progress = .partial
        }
        let flags = modifierTracker.activeModifierFlags(targetPID: targetPID).union(resolved.flags)
        let main = HeldInputKind.key(mainKey.lowercased())
        guard !isCancelled(generation), validate(),
              beginKeyPress(main, code: resolved.code, flags: flags, targetPID: targetPID,
                            generation: generation, permitLive: permitLive, send: send) else { return progress }
        let completed = sleepInterruptible(0.010, generation: generation)
        guard modifierTracker.takePress(main, preferredPID: targetPID, exactPID: true) != nil else { return .partial }
        let released = send(resolved.code, false, completed ? flags : modifierTracker.activeModifierFlags(targetPID: targetPID), targetPID)
        return completed && released ? .complete : .partial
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
