import ApplicationServices
import CoreFoundation
import Foundation

/// Structured AX event observed on the active target PID.
public enum ObservedAXEventKind: String, Codable, Sendable, Equatable {
    case windowCreated = "window_created"
    case sheetCreated = "sheet_created"
    case menuOpened = "menu_opened"
    case menuClosed = "menu_closed"
    case focusChanged = "focus_changed"
    case valueChanged = "value_changed"
    case uiElementDestroyed = "element_destroyed"
}

public struct ObservedAXEvent: Sendable, Equatable {
    public let pid: pid_t
    public let kind: ObservedAXEventKind
    public let timestampMs: Double
    public let matchesActionTarget: Bool

    public init(pid: pid_t, kind: ObservedAXEventKind, timestampMs: Double, matchesActionTarget: Bool = true) {
        self.pid = pid
        self.kind = kind
        self.timestampMs = timestampMs
        self.matchesActionTarget = matchesActionTarget
    }
}

/// Dedicated RunLoop-backed `AXObserver` monitor (P1.7).
/// Runs a single background `Thread` executing `CFRunLoopRun()`, uses a retained
/// refcon box released strictly after `CFRunLoopRemoveSource` on teardown, and
/// re-arms cleanly whenever the observed target PID changes.
public final class AXObserverMonitor: @unchecked Sendable {
    public typealias EventHandler = @Sendable (ObservedAXEvent) -> Void

    private final class ObserverContextBox: @unchecked Sendable {
        let lock = NSLock()
        weak var owner: AXObserverMonitor?
        let pid: pid_t
        init(owner: AXObserverMonitor, pid: pid_t) {
            self.owner = owner
            self.pid = pid
        }
    }

    private let lock = NSLock()
    private var runLoopThread: Thread?
    private var workerRunLoop: CFRunLoop?
    private var currentPID: pid_t = 0
    private var observer: AXObserver?
    private var observerSource: CFRunLoopSource?
    private var contextBox: ObserverContextBox?
    private var targetElement: AXUIElement?
    private var isStopped = false

    public var onEvent: EventHandler?
    // Invalidation is independent of command-local settlement evidence.
    var onInvalidation: (@Sendable (pid_t, ObservedAXEventKind) -> Void)?
    // Geometry changes invalidate privacy coverage, never trigger a semantic
    // table scan or count as evidence of an action.
    var onGeometryChange: (@Sendable (pid_t) -> Void)?
    private static let geometryNotifications = [
        kAXMovedNotification, kAXResizedNotification, kAXLayoutChangedNotification,
        kAXCreatedNotification, kAXWindowMovedNotification, kAXWindowResizedNotification,
    ]
    private var registered = 0
    private var geometryRegistered = 0

    func coverageComplete(for pid: pid_t) -> Bool {
        lock.withLock { currentPID == pid && registered == Self.trackedNotifications.count }
    }

    func privacyCoverageComplete(for pid: pid_t) -> Bool {
        lock.withLock {
            currentPID == pid && registered == Self.trackedNotifications.count &&
                geometryRegistered == Self.geometryNotifications.count
        }
    }

    public static let trackedNotifications: [(CFString, ObservedAXEventKind)] = [
        (kAXWindowCreatedNotification as CFString, .windowCreated),
        (kAXSheetCreatedNotification as CFString, .sheetCreated),
        (kAXMenuOpenedNotification as CFString, .menuOpened),
        (kAXMenuClosedNotification as CFString, .menuClosed),
        (kAXFocusedUIElementChangedNotification as CFString, .focusChanged),
        (kAXFocusedWindowChangedNotification as CFString, .focusChanged),
        (kAXValueChangedNotification as CFString, .valueChanged),
        (kAXUIElementDestroyedNotification as CFString, .uiElementDestroyed),
    ]

    public init() {}

    deinit {
        stop()
    }

    public func currentObservedPID() -> pid_t {
        lock.withLock { currentPID }
    }

    /// Sets the target element used to filter noisy `ValueChanged` notifications (P1.6).
    public func setActionTargetElement(_ element: AXUIElement?) {
        lock.withLock {
            targetElement = isStopped ? nil : element
        }
    }

    func matchesActionTarget(_ element: AXUIElement) -> Bool {
        lock.withLock { targetElement.map { CFEqual($0, element) } ?? false }
    }

    /// Arms or re-arms the `AXObserver` on the dedicated RunLoop thread for `pid`.
    public func observe(pid: pid_t) {
        guard pid > 0, AXIsProcessTrusted() else {
            detachObserver()
            return
        }
        let alreadyObserving = lock.withLock { currentPID == pid && observer != nil && !isStopped }
        if alreadyObserving {
            return
        }
        ensureRunLoopThread()
        guard let rl = lock.withLock({ workerRunLoop }) else { return }

        CFRunLoopPerformBlock(rl, CFRunLoopMode.defaultMode.rawValue) { [weak self] in
            self?.attachOnWorkerThread(pid: pid, runLoop: rl)
        }
        CFRunLoopWakeUp(rl)
    }

    public func detachObserver() {
        setActionTargetElement(nil)
        guard let rl = lock.withLock({ workerRunLoop }) else {
            return
        }
        CFRunLoopPerformBlock(rl, CFRunLoopMode.defaultMode.rawValue) { [weak self] in
            self?.detachOnWorkerThread(runLoop: rl)
        }
        CFRunLoopWakeUp(rl)
    }

    public func stop() {
        let rl = lock.withLock { () -> CFRunLoop? in
            isStopped = true
            let loop = workerRunLoop
            workerRunLoop = nil
            runLoopThread = nil
            targetElement = nil
            return loop
        }
        guard let rl else { return }
        let done = DispatchSemaphore(value: 0)
        CFRunLoopPerformBlock(rl, CFRunLoopMode.defaultMode.rawValue) { [weak self] in
            self?.detachOnWorkerThread(runLoop: rl)
            CFRunLoopStop(rl)
            done.signal()
        }
        CFRunLoopWakeUp(rl)
        _ = done.wait(timeout: .now() + .milliseconds(250))
    }

    private func ensureRunLoopThread() {
        let needsStart = lock.withLock { () -> Bool in
            if isStopped {
                isStopped = false
            }
            return runLoopThread == nil
        }
        guard needsStart else { return }

        let ready = DispatchSemaphore(value: 0)
        let thread = Thread { [weak self] in
            let rl = CFRunLoopGetCurrent()
            // Keep RunLoop alive with a dummy timer source until explicitly stopped.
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
                CFRunLoopAddTimer(rl, keepAlive, .defaultMode)
            }
            self?.lock.withLock {
                self?.workerRunLoop = rl
            }
            ready.signal()
            CFRunLoopRun()
            if let keepAlive {
                CFRunLoopRemoveTimer(rl, keepAlive, .defaultMode)
            }
        }
        thread.name = "com.heylinger.skydive.ax-observer"
        thread.qualityOfService = .userInitiated
        lock.withLock {
            runLoopThread = thread
        }
        thread.start()
        _ = ready.wait(timeout: .now() + .seconds(1))
    }

    private func attachOnWorkerThread(pid: pid_t, runLoop: CFRunLoop) {
        detachOnWorkerThread(runLoop: runLoop)
        guard !lock.withLock({ isStopped }) else { return }

        let callback: AXObserverCallback = { _, element, notification, refcon in
            guard let refcon else { return }
            let box = Unmanaged<ObserverContextBox>.fromOpaque(refcon).takeUnretainedValue()
            let owner = box.lock.withLock { box.owner }
            owner?.handleAXNotification(pid: box.pid, element: element, notification: notification as String)
        }

        var obs: AXObserver?
        guard AXObserverCreate(pid, callback, &obs) == .success, let obs else {
            return
        }

        let box = ObserverContextBox(owner: self, pid: pid)
        let refcon = Unmanaged.passRetained(box).toOpaque()
        let appElement = AXUIElementCreateApplication(pid)

        let geometryCount = Self.geometryNotifications.filter { name in
            AXObserverAddNotification(obs, appElement, name as CFString, refcon) == .success
        }.count
        let count = Self.trackedNotifications.filter { notification, _ in
            AXObserverAddNotification(obs, appElement, notification, refcon) == .success
        }.count

        let source = AXObserverGetRunLoopSource(obs)
        CFRunLoopAddSource(runLoop, source, .defaultMode)

        lock.withLock {
            currentPID = pid
            registered = count
            geometryRegistered = geometryCount
            observer = obs
            observerSource = source
            contextBox = box
        }
    }

    private func detachOnWorkerThread(runLoop: CFRunLoop) {
        let (obs, source, box, pid) = lock.withLock {
            () -> (AXObserver?, CFRunLoopSource?, ObserverContextBox?, pid_t) in
            let tuple = (observer, observerSource, contextBox, currentPID)
            observer = nil
            observerSource = nil
            contextBox = nil
            currentPID = 0
            registered = 0
            geometryRegistered = 0
            return tuple
        }

        if let box {
            box.lock.withLock { box.owner = nil }
        }
        if let obs, pid > 0 {
            let appElement = AXUIElementCreateApplication(pid)
            for name in Self.geometryNotifications {
                _ = AXObserverRemoveNotification(obs, appElement, name as CFString)
            }
            for (notif, _) in Self.trackedNotifications {
                _ = AXObserverRemoveNotification(obs, appElement, notif)
            }
        }
        if let source {
            CFRunLoopRemoveSource(runLoop, source, .defaultMode)
        }
        if let box {
            Unmanaged.passUnretained(box).release()
        }
    }

    private func handleAXNotification(pid: pid_t, element: AXUIElement, notification: String) {
        if Self.geometryNotifications.contains(notification) {
            onGeometryChange?(pid)
            return
        }
        guard let kind = Self.trackedNotifications.first(where: { ($0.0 as String) == notification })?.1 else {
            return
        }
        onInvalidation?(pid, kind)
        // Filter noisy ValueChanged notifications to the action's own target element (P1.6).
        let matchesTarget = kind != .valueChanged || matchesActionTarget(element)
        guard matchesTarget else { return }
        let event = ObservedAXEvent(
            pid: pid,
            kind: kind,
            timestampMs: SkydiveProtocolConstants.monotonicNowMs(),
            matchesActionTarget: matchesTarget
        )
        onEvent?(event)
    }
}

/// Command-local evidence only. Never persist a URL, a field value, or a
/// reusable page identifier. A missing property is not proof of a change.
struct WebActionState: Equatable, Sendable {
    private let documentID: Int?
    private let selected: Bool?
    private let expanded: Bool?
    private let enabled: Bool?

    init(document: URL? = nil, selected: Bool? = nil, expanded: Bool? = nil, enabled: Bool? = nil) {
        if let document, let scheme = document.scheme?.lowercased(), ["http", "https"].contains(scheme),
           let host = document.host, !host.isEmpty, document.user == nil, document.password == nil {
            var digest = Hasher()
            digest.combine(scheme)
            digest.combine(host.lowercased())
            digest.combine(document.port)
            digest.combine(document.path)
            documentID = digest.finalize()
        } else {
            documentID = nil
        }
        self.selected = selected
        self.expanded = expanded
        self.enabled = enabled
    }

    func changed(from previous: Self) -> Bool {
        func differs<T: Equatable>(_ a: T?, _ b: T?) -> Bool {
            guard let a, let b else { return false }
            return a != b
        }
        return differs(documentID, previous.documentID) || differs(selected, previous.selected) ||
            differs(expanded, previous.expanded) || differs(enabled, previous.enabled)
    }
}

struct WebActionProbe {
    let initial: WebActionState
    let read: () -> WebActionState?
}

public enum SettleReason: String, Codable, Sendable, Equatable {
    case axAndFrames = "ax_and_frames"
    case axQuietWindow = "ax_quiet_window"
    case framesStable = "frames_stable"
    case timeout
}

public enum SettlerCaseCategory: String, Codable, Sendable, Equatable {
    case standardAX = "standard_ax"
    case webLoad = "web_load"
    case continuousAnimation = "continuous_animation"
    case zeroAXNotification = "zero_ax_notification"
}

public struct ActionSettlerArrivalTracker: Sendable, Equatable {
    public private(set) var totalActions: Int = 0
    public private(set) var actionsWithAXNotifications: Int = 0
    public private(set) var totalAXNotifications: Int = 0
    public private(set) var webLoadCases: Int = 0
    public private(set) var continuousAnimationCases: Int = 0
    public private(set) var zeroAXNotificationCases: Int = 0
    public private(set) var standardAXCases: Int = 0
    public private(set) var unverifiedQuietRejections: Int = 0

    public init() {}

    public var arrivalRate: Double {
        guard totalActions > 0 else { return 0.0 }
        return Double(actionsWithAXNotifications) / Double(totalActions)
    }

    public mutating func recordCompletedMachine(
        _ machine: ActionSettlerStateMachine,
        decision: ActionSettleDecision
    ) {
        totalActions += 1
        if machine.axNotificationCount > 0 {
            actionsWithAXNotifications += 1
            totalAXNotifications += machine.axNotificationCount
        }
        switch machine.caseCategory {
        case .webLoad:
            webLoadCases += 1
        case .continuousAnimation:
            continuousAnimationCases += 1
        case .zeroAXNotification:
            zeroAXNotificationCases += 1
        case .standardAX:
            standardAXCases += 1
        }
        if case .timedOut = decision, !machine.verifiedActionEffect {
            unverifiedQuietRejections += 1
        }
    }
}

public enum ActionSettleDecision: Equatable, Sendable {
    case pending
    case timedOut(elapsed: Double)
    case settled(reason: SettleReason, settledFrameSeq: UInt64, settleMs: Double)
}

/// Baseline-change -> 2-stable-frame post-action settler (P1.6).
/// Guarantees we NEVER settle prematurely on two identical pre-action frames:
/// must observe either a real pixel change from the pre-action baseline or a
/// relevant target-PID `AXObserver` event BEFORE counting 2 consecutive stable frames.
public struct ActionSettlerStateMachine: Sendable {
    public let baselineGrid: [UInt8]
    public let targetPID: pid_t
    public private(set) var startedAtMs: Double
    public let timeoutMs: Double
    public let requiredStableFrames: Int
    public let changeThresholdMeanDelta: Double
    public let stableThresholdMeanDelta: Double
    public let localizedCellDeltaThreshold: Int
    public let localizedChangedFractionThreshold: Double
    public let strongLocalizedCellDeltaThreshold: Int
    public let minStrongLocalizedCells: Int
    /// Exp 03 rollback flag (defaults to `false` -> baseline `120 ms` / 2-stable-frame behavior;
    /// `true` enables the Skyfall-inspired `80 ms` post-AX-notification quiet window while keeping
    /// web-load hold, continuous-animation cap, and `quiet != success` invariants intact).
    public let enable80msSettlerQuietWindow: Bool
    public let quietWindowMs: Double
    public let noisyAnimationCapMs: Double
    public let fastSettleQuietMs: Double?

    public private(set) var sawBaselineChange: Bool = false
    fileprivate var verifiedOpenWindow = false
    public private(set) var sawRelevantAXEvent: Bool = false
    public private(set) var observedWindowOpened: Bool = false
    public private(set) var observedFocusChanged: Bool = false
    public private(set) var observedValueChanged: Bool = false
    public private(set) var observedMenuOpened: Bool = false
    public private(set) var axNotificationCount: Int = 0
    public private(set) var firstAXEventAtMs: Double?
    public private(set) var lastAXEventAtMs: Double?
    public private(set) var isWebLoading: Bool = false
    public private(set) var sawWebLoading: Bool = false
    public private(set) var sawContinuousAnimation: Bool = false
    public private(set) var continuousAnimationCapped: Bool = false
    public private(set) var stableCount: Int = 0

    /// Quiet silence alone NEVER proves an action succeeded (`quiet != success`).
    public var verifiedActionEffect: Bool {
        sawBaselineChange || sawRelevantAXEvent || verifiedOpenWindow
    }

    /// True when at least one valid post-action frame has shown a verified action
    /// effect (`sawBaselineChange || sawRelevantAXEvent`) and web loading is idle,
    /// allowing a 1-frame fast settle if `SCStream` emits no subsequent frame.
    public var canFastSettleOnSingleFrame: Bool {
        !isWebLoading && verifiedActionEffect && lastFrameSeq > 0 && stableCount >= 1 && lastCaptureMs.isFinite
    }

    public var fastSettleDeadlineMs: Double? {
        guard canFastSettleOnSingleFrame, let quietMs = fastSettleQuietMs else { return nil }
        return lastCaptureMs + quietMs
    }

    public var caseCategory: SettlerCaseCategory {
        if sawWebLoading { return .webLoad }
        if sawContinuousAnimation { return .continuousAnimation }
        if axNotificationCount == 0 { return .zeroAXNotification }
        return .standardAX
    }
    private var previousFrameGrid: [UInt8]?
    fileprivate private(set) var lastFrameSeq: UInt64 = 0
    private var lastCaptureMs: Double = -.infinity

    /// Dynamic timeout ceilings per action verb and surface (P1.6):
    /// >= 350 ms for clicks inside `AXWebArea`, 650 ms for `open`, 180 ms for native actions.
    public static func recommendedTimeoutMs(verb: String, isWebArea: Bool = false) -> Double {
        let v = verb.lowercased()
        if v == "open" {
            return 650.0
        }
        if isWebArea && ["click", "double", "select", "press"].contains(v) {
            return 380.0
        }
        return 180.0
    }

    public init(
        baselineGrid: [UInt8],
        targetPID: pid_t,
        startedAtMs: Double,
        timeoutMs: Double,
        requiredStableFrames: Int = 2,
        changeThresholdMeanDelta: Double = 2.0,
        stableThresholdMeanDelta: Double = 1.2,
        localizedCellDeltaThreshold: Int = 14,
        localizedChangedFractionThreshold: Double = 0.002,
        strongLocalizedCellDeltaThreshold: Int = 28,
        minStrongLocalizedCells: Int = 6,
        enable80msSettlerQuietWindow: Bool = false,
        noisyAnimationCapMs: Double = 600.0,
        fastSettleQuietMs: Double? = 45.0
    ) {
        self.baselineGrid = baselineGrid
        self.targetPID = targetPID
        self.startedAtMs = startedAtMs
        self.timeoutMs = max(50.0, timeoutMs)
        self.requiredStableFrames = max(1, requiredStableFrames)
        self.changeThresholdMeanDelta = changeThresholdMeanDelta
        self.stableThresholdMeanDelta = stableThresholdMeanDelta
        self.localizedCellDeltaThreshold = max(1, localizedCellDeltaThreshold)
        self.localizedChangedFractionThreshold = max(0.0, localizedChangedFractionThreshold)
        self.strongLocalizedCellDeltaThreshold = max(self.localizedCellDeltaThreshold, strongLocalizedCellDeltaThreshold)
        self.minStrongLocalizedCells = max(1, minStrongLocalizedCells)
        self.enable80msSettlerQuietWindow = enable80msSettlerQuietWindow
        self.quietWindowMs = enable80msSettlerQuietWindow ? 80.0 : 120.0
        self.noisyAnimationCapMs = max(120.0, noisyAnimationCapMs)
        self.fastSettleQuietMs = fastSettleQuietMs.map { max(0.0, $0) }
    }

    public mutating func setWebLoading(_ loading: Bool) {
        if loading {
            sawWebLoading = true
        }
        isWebLoading = loading
    }

    fileprivate mutating func beginPostActionFrames(at timestamp: Double) {
        startedAtMs = timestamp
    }

    fileprivate mutating func startWebPair() {
        sawRelevantAXEvent = true
        sawBaselineChange = false
        stableCount = 0
        previousFrameGrid = nil
    }

    public mutating func recordAXEvent(_ event: ObservedAXEvent) {
        guard event.timestampMs >= startedAtMs, targetPID == 0 || event.pid == targetPID else { return }
        var relevant = false
        switch event.kind {
        case .windowCreated, .sheetCreated:
            relevant = true
            observedWindowOpened = true
        case .menuOpened:
            relevant = true
            observedMenuOpened = true
        case .focusChanged:
            relevant = true
            observedFocusChanged = true
        case .valueChanged where event.matchesActionTarget:
            relevant = true
            observedValueChanged = true
        case .menuClosed, .uiElementDestroyed, .valueChanged:
            break
        }
        if relevant {
            sawRelevantAXEvent = true
            axNotificationCount += 1
            if firstAXEventAtMs == nil {
                firstAXEventAtMs = event.timestampMs
            }
            lastAXEventAtMs = max(lastAXEventAtMs ?? event.timestampMs, event.timestampMs)
        }
    }

    public mutating func ingestFrame(
        grid: [UInt8],
        frameSeq: UInt64,
        nowMs: Double
    ) -> ActionSettleDecision {
        let elapsed = max(0.0, nowMs - startedAtMs)
        guard elapsed < timeoutMs else { return .timedOut(elapsed: elapsed) }
        guard nowMs >= startedAtMs, nowMs > lastCaptureMs, frameSeq > lastFrameSeq,
              !grid.isEmpty, grid.count == baselineGrid.count else { return .pending }
        lastFrameSeq = frameSeq
        lastCaptureMs = nowMs

        // Hold settling while a web document reports `isWebLoading == true`.
        if isWebLoading {
            previousFrameGrid = grid
            stableCount = 0
            return .pending
        }

        let stepChanged = previousFrameGrid.map { !isStepStable(from: $0, to: grid) } ?? false
        if previousFrameGrid != nil && stepChanged {
            sawContinuousAnimation = true
        }

        if enable80msSettlerQuietWindow,
           sawRelevantAXEvent,
           let firstAck = firstAXEventAtMs,
           let lastAck = lastAXEventAtMs {
            let quietElapsed = nowMs - lastAck
            let sinceFirstAck = nowMs - firstAck
            if previousFrameGrid != nil && quietElapsed >= quietWindowMs && !stepChanged {
                if hasBaselineChange(to: grid) {
                    sawBaselineChange = true
                }
                return .settled(
                    reason: .axQuietWindow,
                    settledFrameSeq: frameSeq,
                    settleMs: elapsed
                )
            }
            if sawContinuousAnimation && sinceFirstAck >= min(noisyAnimationCapMs, timeoutMs) {
                continuousAnimationCapped = true
                return .settled(
                    reason: .axQuietWindow,
                    settledFrameSeq: frameSeq,
                    settleMs: elapsed
                )
            }
        }

        if !sawBaselineChange {
            if hasBaselineChange(to: grid) {
                sawBaselineChange = true
                previousFrameGrid = grid
                stableCount = 1
                if requiredStableFrames <= 1 {
                    return .settled(
                        reason: sawRelevantAXEvent ? .axAndFrames : .framesStable,
                        settledFrameSeq: frameSeq,
                        settleMs: elapsed
                    )
                }
            } else if sawRelevantAXEvent || verifiedOpenWindow {
                // An already active, verified window can be visually unchanged.
                let reason: SettleReason = sawRelevantAXEvent ? .axAndFrames : .framesStable
                if let prev = previousFrameGrid, isStepStable(from: prev, to: grid) {
                    stableCount += 1
                    if stableCount >= requiredStableFrames {
                        return .settled(reason: reason, settledFrameSeq: frameSeq, settleMs: elapsed)
                    }
                } else {
                    previousFrameGrid = grid
                    stableCount = 1
                    if requiredStableFrames <= 1 {
                        return .settled(reason: reason, settledFrameSeq: frameSeq, settleMs: elapsed)
                    }
                }
            }
            return .pending
        }

        if let prev = previousFrameGrid {
            if isStepStable(from: prev, to: grid) {
                stableCount += 1
                if stableCount >= requiredStableFrames {
                    return .settled(
                        reason: sawRelevantAXEvent ? .axAndFrames : .framesStable,
                        settledFrameSeq: frameSeq,
                        settleMs: elapsed
                    )
                }
            } else {
                // Still animating — reset stability counter and continue waiting.
                previousFrameGrid = grid
                stableCount = 1
            }
        } else {
            previousFrameGrid = grid
            stableCount = 1
        }

        return .pending
    }

    public func checkTimeout(nowMs: Double) -> ActionSettleDecision {
        let elapsed = max(0.0, nowMs - startedAtMs)
        if canFastSettleOnSingleFrame {
            if let fastDeadline = fastSettleDeadlineMs, nowMs >= fastDeadline {
                return .settled(
                    reason: sawRelevantAXEvent ? .axAndFrames : .framesStable,
                    settledFrameSeq: lastFrameSeq,
                    settleMs: elapsed
                )
            }
            if elapsed >= timeoutMs {
                return .settled(
                    reason: sawRelevantAXEvent ? .axAndFrames : .framesStable,
                    settledFrameSeq: lastFrameSeq,
                    settleMs: elapsed
                )
            }
        }
        if elapsed >= timeoutMs {
            return .timedOut(elapsed: elapsed)
        }
        return .pending
    }

    public static func meanAbsoluteDelta(_ a: [UInt8], _ b: [UInt8]) -> Double {
        guard !a.isEmpty, a.count == b.count else { return 0.0 }
        var sum = 0
        for i in 0..<a.count {
            sum += abs(Int(a[i]) - Int(b[i]))
        }
        return Double(sum) / Double(a.count)
    }

    private func hasBaselineChange(to grid: [UInt8]) -> Bool {
        Self.hasSignificantGridChange(
            from: baselineGrid,
            to: grid,
            meanThreshold: changeThresholdMeanDelta,
            localizedCellDeltaThreshold: localizedCellDeltaThreshold,
            localizedChangedFractionThreshold: localizedChangedFractionThreshold,
            strongLocalizedCellDeltaThreshold: strongLocalizedCellDeltaThreshold,
            minStrongLocalizedCells: minStrongLocalizedCells
        )
    }

    private func isStepStable(from prev: [UInt8], to current: [UInt8]) -> Bool {
        !Self.hasSignificantGridChange(
            from: prev,
            to: current,
            meanThreshold: stableThresholdMeanDelta + 1e-9,
            localizedCellDeltaThreshold: localizedCellDeltaThreshold,
            localizedChangedFractionThreshold: localizedChangedFractionThreshold,
            strongLocalizedCellDeltaThreshold: strongLocalizedCellDeltaThreshold,
            minStrongLocalizedCells: minStrongLocalizedCells
        )
    }

    /// Detects either a global luma shift (`meanDelta >= meanThreshold`) or a localized UI toggle
    /// (such as a checkbox, toggle switch, caret, or small button where `>= 0.2%` of cells shift
    /// by `>= 14` luma or a compact cluster of `>= 6` cells on a multi-cell grid shifts by `>= 28` luma).
    public static func hasSignificantGridChange(
        from a: [UInt8],
        to b: [UInt8],
        meanThreshold: Double = 2.0,
        localizedCellDeltaThreshold: Int = 14,
        localizedChangedFractionThreshold: Double = 0.002,
        strongLocalizedCellDeltaThreshold: Int = 28,
        minStrongLocalizedCells: Int = 6
    ) -> Bool {
        guard !a.isEmpty, a.count == b.count else { return false }
        var sum = 0
        var localizedCount = 0
        var strongCount = 0
        for i in 0..<a.count {
            let diff = abs(Int(a[i]) - Int(b[i]))
            sum += diff
            if diff >= localizedCellDeltaThreshold {
                localizedCount += 1
                if diff >= strongLocalizedCellDeltaThreshold {
                    strongCount += 1
                }
            }
        }
        let count = a.count
        let meanDelta = Double(sum) / Double(count)
        if meanDelta >= meanThreshold {
            return true
        }
        if localizedChangedFractionThreshold > 0,
           localizedCount > 0,
           Double(localizedCount) / Double(count) >= localizedChangedFractionThreshold {
            return true
        }
        if count >= 256 && strongCount >= minStrongLocalizedCells {
            return true
        }
        return false
    }
}

/// Pre-execution armed settler context [D2-01].
/// Captures the pre-action luma baseline and begins recording `AXObserver` notifications
/// BEFORE `commandExecutor.execute(...)` runs, while deferring the 2-stable-frame
/// completion gate until physical/AX execution finishes so `computer.command.results`
/// carries an authoritative post-action `settled_frame_seq`.
public struct PreArmedActionSettler: Sendable {
    public let cmdId: String
    public let cancelGeneration: UInt64
    public let preActionFrameSeq: UInt64
    public let timeoutMs: Double
    public private(set) var isExecutionCompleted: Bool = false
    public private(set) var executionCompletedAtMs: Double = 0
    public private(set) var latestPostActionFrameSeq: UInt64 = 0
    public private(set) var stateMachine: ActionSettlerStateMachine

    public init(
        cmdId: String,
        cancelGeneration: UInt64,
        preActionFrameSeq: UInt64,
        baselineGrid: [UInt8],
        targetPID: pid_t,
        armedAtMs: Double,
        timeoutMs: Double,
        requiredStableFrames: Int = 2,
        enable80msSettlerQuietWindow: Bool = false,
        fastSettleQuietMs: Double? = 45.0
    ) {
        self.cmdId = cmdId
        self.cancelGeneration = cancelGeneration
        self.preActionFrameSeq = preActionFrameSeq
        self.timeoutMs = max(50.0, timeoutMs)
        self.stateMachine = ActionSettlerStateMachine(
            baselineGrid: baselineGrid,
            targetPID: targetPID,
            startedAtMs: armedAtMs,
            timeoutMs: timeoutMs,
            requiredStableFrames: requiredStableFrames,
            enable80msSettlerQuietWindow: enable80msSettlerQuietWindow,
            fastSettleQuietMs: fastSettleQuietMs
        )
    }

    public mutating func setWebLoading(_ loading: Bool) {
        stateMachine.setWebLoading(loading)
    }

    public mutating func recordAXEvent(_ event: ObservedAXEvent) {
        stateMachine.recordAXEvent(event)
    }

    fileprivate mutating func startWebPair() {
        stateMachine.startWebPair()
    }

    mutating func markVerifiedOpenWindow() {
        stateMachine.verifiedOpenWindow = true
    }

    public mutating func markExecutionCompleted(at completedAtMs: Double) {
        guard !isExecutionCompleted else { return }
        isExecutionCompleted = true
        executionCompletedAtMs = completedAtMs
        // Frames are ignored while armed, so there is no stability state to reset.
        // Keep the original AX event facts and start the image deadline after input.
        stateMachine.beginPostActionFrames(at: completedAtMs)
    }

    public mutating func ingestFrame(grid: [UInt8], frameSeq: UInt64, nowMs: Double) -> ActionSettleDecision {
        guard isExecutionCompleted else { return .pending }
        guard frameSeq > preActionFrameSeq else { return stateMachine.checkTimeout(nowMs: nowMs) }
        let result = stateMachine.ingestFrame(grid: grid, frameSeq: frameSeq, nowMs: nowMs)
        latestPostActionFrameSeq = stateMachine.lastFrameSeq
        return result
    }

    public func enrichPostState(_ existing: CommandPostState?, decision: ActionSettleDecision) -> CommandPostState {
        var post = existing ?? CommandPostState()
        if stateMachine.observedWindowOpened && post.windowOpened == nil {
            post.windowOpened = true
        }
        if stateMachine.observedFocusChanged && post.focusChanged == nil {
            post.focusChanged = true
        }
        if stateMachine.observedValueChanged && post.valueChanged == nil {
            post.valueChanged = true
        }
        if stateMachine.observedMenuOpened && post.menuInvoked == nil {
            post.menuInvoked = true
        }
        if case .settled(let reason, let settledSeq, let settleMs) = decision {
            if settledSeq > 0 {
                post.settledFrameSeq = settledSeq
            }
            post.settleMs = (settleMs * 100.0).rounded() / 100.0
            post.settleReason = reason.rawValue
        }
        if case .timedOut(let elapsed) = decision {
            post.settledFrameSeq = nil
            post.settleMs = elapsed
            post.settleReason = SettleReason.timeout.rawValue
        }
        return post
    }
}

/// One waiter belongs to exactly one command on the serial command queue.
/// The capture queue never blocks and only wakes this command after publishing its JPEG.
final class ActionReceiptWaiter: @unchecked Sendable {
    let commandID: String
    let frameGen: UInt64
    private let condition = NSCondition()
    private var settler: PreArmedActionSettler
    private var decision = ActionSettleDecision.pending
    private var cancelled = false

    private let web: WebActionProbe?
    private var lastWebState: WebActionState?
    private var lastWebSeq: UInt64 = 0
    private var lastWebTime: Double = -.infinity
    var webPID: pid_t? { web == nil ? nil : condition.withLock { settler.stateMachine.targetPID } }

    init(frameGen: UInt64, settler: PreArmedActionSettler, web: WebActionProbe? = nil) {
        self.commandID = settler.cmdId
        self.frameGen = frameGen
        self.settler = settler
        self.web = web
    }

    convenience init(commandID: String, frameGen: UInt64, machine: ActionSettlerStateMachine) {
        var arm = PreArmedActionSettler(cmdId: commandID, cancelGeneration: 0, preActionFrameSeq: 0,
            baselineGrid: machine.baselineGrid, targetPID: machine.targetPID, armedAtMs: machine.startedAtMs,
            timeoutMs: machine.timeoutMs, requiredStableFrames: machine.requiredStableFrames,
            enable80msSettlerQuietWindow: machine.enable80msSettlerQuietWindow,
            fastSettleQuietMs: machine.fastSettleQuietMs)
        arm.markExecutionCompleted(at: machine.startedAtMs)
        self.init(frameGen: frameGen, settler: arm)
    }

    func completed(at time: Double) {
        condition.withLock {
            settler.markExecutionCompleted(at: time)
            condition.broadcast()
        }
    }

    func setWebLoading(_ loading: Bool) {
        condition.withLock {
            settler.setWebLoading(loading)
            condition.broadcast()
        }
    }

    func enrich(_ post: CommandPostState?, decision: ActionSettleDecision) -> CommandPostState {
        condition.withLock { settler.enrichPostState(post, decision: decision) }
    }

    func observe(_ event: ObservedAXEvent) {
        condition.withLock {
            guard !cancelled, decision == .pending else { return }
            settler.recordAXEvent(event)
            condition.broadcast()
        }
    }

    func cancel() {
        condition.withLock {
            cancelled = true
            condition.broadcast()
        }
    }

    func publish(grid: [UInt8], seq: UInt64, generation: UInt64, capturedAt: Double) -> Bool {
        guard generation == frameGen else { cancel(); return false }
        // The web read runs on the existing AX queue. Do not hold the waiter
        // lock across IPC: Escape and session teardown must remain immediate.
        if let web {
            guard condition.withLock({
                guard !cancelled, decision == .pending, settler.isExecutionCompleted,
                      seq > max(lastWebSeq, settler.preActionFrameSeq), capturedAt > lastWebTime,
                      capturedAt >= settler.executionCompletedAtMs,
                      capturedAt < settler.executionCompletedAtMs + settler.timeoutMs,
                      !grid.isEmpty, grid.count == settler.stateMachine.baselineGrid.count else { return false }
                lastWebSeq = seq
                lastWebTime = capturedAt
                return true
            }) else { return false }
            let current = web.read()
            guard condition.withLock({
                guard !cancelled, decision == .pending, lastWebSeq == seq else { return false }
                guard let current, current.changed(from: web.initial) || settler.stateMachine.observedValueChanged else {
                    lastWebState = nil
                    return false
                }
                if lastWebState != current { settler.startWebPair() }
                lastWebState = current
                return true
            }) else { return false }
        }
        return condition.withLock {
            guard !cancelled, decision == .pending else { return false }
            guard web == nil || lastWebSeq == seq else { return false }
            let previous = settler.latestPostActionFrameSeq
            decision = settler.ingestFrame(grid: grid, frameSeq: seq, nowMs: capturedAt)
            let frameAccepted = settler.latestPostActionFrameSeq != previous
            if decision != .pending || frameAccepted {
                condition.broadcast()
            }
            guard decision == .pending else {
                return false
            }
            // An idle screen produces no second stream callback. Sample once more
            // when a baseline change or a target event actually needs confirmation.
            return frameAccepted && settler.stateMachine.stableCount == 1
        }
    }

    func wait() -> ActionSettleDecision {
        condition.withLock {
            while !cancelled, decision == .pending {
                let fullDeadline = settler.executionCompletedAtMs + settler.timeoutMs
                let allowFastSettle = web == nil || lastWebState != nil
                let fastDeadline = allowFastSettle ? settler.stateMachine.fastSettleDeadlineMs : nil
                let targetDeadline = fastDeadline.map { min(fullDeadline, $0) } ?? fullDeadline
                let now = SkydiveProtocolConstants.monotonicNowMs()
                if now >= targetDeadline {
                    if now >= fullDeadline || allowFastSettle {
                        decision = settler.stateMachine.checkTimeout(nowMs: now)
                    }
                    break
                }
                let waitSeconds = (targetDeadline - now) / 1000.0
                _ = condition.wait(until: Date(timeIntervalSinceNow: waitSeconds))
            }
            guard !cancelled else { return .pending }
            return decision
        }
    }
}

private extension NSLocking {
    func withLock<T>(_ body: () -> T) -> T {
        lock()
        defer { unlock() }
        return body()
    }
}
