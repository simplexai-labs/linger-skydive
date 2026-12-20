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

    public static let trackedNotifications: [(CFString, ObservedAXEventKind)] = [
        (kAXWindowCreatedNotification as CFString, .windowCreated),
        (kAXSheetCreatedNotification as CFString, .sheetCreated),
        (kAXMenuOpenedNotification as CFString, .menuOpened),
        (kAXMenuClosedNotification as CFString, .menuClosed),
        (kAXFocusedUIElementChangedNotification as CFString, .focusChanged),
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
            targetElement = element
        }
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

        for (notif, _) in Self.trackedNotifications {
            _ = AXObserverAddNotification(obs, appElement, notif, refcon)
        }

        let source = AXObserverGetRunLoopSource(obs)
        CFRunLoopAddSource(runLoop, source, .defaultMode)

        lock.withLock {
            currentPID = pid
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
            return tuple
        }

        if let box {
            box.lock.withLock { box.owner = nil }
        }
        if let obs, pid > 0 {
            let appElement = AXUIElementCreateApplication(pid)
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
        guard let kind = Self.trackedNotifications.first(where: { ($0.0 as String) == notification })?.1 else {
            return
        }
        // Filter noisy ValueChanged notifications to the action's own target element (P1.6).
        let matchesTarget: Bool = lock.withLock {
            guard kind == .valueChanged else { return true }
            guard let expected = targetElement else { return false }
            return CFEqual(expected, element)
        }
        if kind == .valueChanged && !matchesTarget {
            return
        }
        let event = ObservedAXEvent(
            pid: pid,
            kind: kind,
            timestampMs: SkydiveProtocolConstants.monotonicNowMs(),
            matchesActionTarget: matchesTarget
        )
        onEvent?(event)
    }
}

public enum SettleReason: String, Codable, Sendable, Equatable {
    case axAndFrames = "ax_and_frames"
    case framesStable = "frames_stable"
    case timeout
}

public enum ActionSettleDecision: Equatable, Sendable {
    case pending
    case settled(reason: SettleReason, settledFrameSeq: UInt64, settleMs: Double)
}

/// Baseline-change -> 2-stable-frame post-action settler (P1.6).
/// Guarantees we NEVER settle prematurely on two identical pre-action frames:
/// must observe either a real pixel change from the pre-action baseline or a
/// relevant target-PID `AXObserver` event BEFORE counting 2 consecutive stable frames.
public struct ActionSettlerStateMachine: Sendable {
    public let baselineGrid: [UInt8]
    public let targetPID: pid_t
    public let startedAtMs: Double
    public let timeoutMs: Double
    public let requiredStableFrames: Int
    public let changeThresholdMeanDelta: Double
    public let stableThresholdMeanDelta: Double

    public private(set) var sawBaselineChange: Bool = false
    public private(set) var sawRelevantAXEvent: Bool = false
    public private(set) var observedWindowOpened: Bool = false
    public private(set) var observedFocusChanged: Bool = false
    public private(set) var observedValueChanged: Bool = false
    public private(set) var observedMenuOpened: Bool = false
    public private(set) var stableCount: Int = 0
    private var previousFrameGrid: [UInt8]?
    private var lastFrameSeq: UInt64 = 0

    /// Dynamic timeout ceilings per action verb and surface (P1.6):
    /// >= 350 ms for clicks inside `AXWebArea`, 650 ms for `open`, 180 ms for native actions.
    public static func recommendedTimeoutMs(verb: String, isWebArea: Bool = false) -> Double {
        let v = verb.lowercased()
        if v == "open" {
            return 650.0
        }
        if isWebArea && (v == "click" || v == "double" || v == "select") {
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
        stableThresholdMeanDelta: Double = 1.2
    ) {
        self.baselineGrid = baselineGrid
        self.targetPID = targetPID
        self.startedAtMs = startedAtMs
        self.timeoutMs = max(50.0, timeoutMs)
        self.requiredStableFrames = max(1, requiredStableFrames)
        self.changeThresholdMeanDelta = changeThresholdMeanDelta
        self.stableThresholdMeanDelta = stableThresholdMeanDelta
    }

    public mutating func recordAXEvent(_ event: ObservedAXEvent) {
        guard targetPID == 0 || event.pid == targetPID else { return }
        switch event.kind {
        case .windowCreated, .sheetCreated:
            sawRelevantAXEvent = true
            observedWindowOpened = true
        case .menuOpened:
            sawRelevantAXEvent = true
            observedMenuOpened = true
        case .focusChanged:
            sawRelevantAXEvent = true
            observedFocusChanged = true
        case .valueChanged where event.matchesActionTarget:
            sawRelevantAXEvent = true
            observedValueChanged = true
        case .menuClosed, .uiElementDestroyed, .valueChanged:
            break
        }
    }

    public mutating func ingestFrame(
        grid: [UInt8],
        frameSeq: UInt64,
        nowMs: Double
    ) -> ActionSettleDecision {
        let elapsed = max(0.0, nowMs - startedAtMs)
        lastFrameSeq = frameSeq

        if !sawBaselineChange {
            let deltaFromBaseline = Self.meanAbsoluteDelta(baselineGrid, grid)
            if deltaFromBaseline >= changeThresholdMeanDelta {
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
            } else if sawRelevantAXEvent {
                // Relevant AX event arrived; still require stability across frames.
                if let prev = previousFrameGrid, Self.meanAbsoluteDelta(prev, grid) <= stableThresholdMeanDelta {
                    stableCount += 1
                    if stableCount >= requiredStableFrames {
                        return .settled(reason: .axAndFrames, settledFrameSeq: frameSeq, settleMs: elapsed)
                    }
                } else {
                    previousFrameGrid = grid
                    stableCount = 1
                }
            }
            if elapsed >= timeoutMs {
                return .settled(reason: .timeout, settledFrameSeq: frameSeq, settleMs: elapsed)
            }
            return .pending
        }

        if let prev = previousFrameGrid {
            let stepDelta = Self.meanAbsoluteDelta(prev, grid)
            if stepDelta <= stableThresholdMeanDelta {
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

        if elapsed >= timeoutMs {
            return .settled(reason: .timeout, settledFrameSeq: frameSeq, settleMs: elapsed)
        }
        return .pending
    }

    public func checkTimeout(nowMs: Double) -> ActionSettleDecision {
        let elapsed = max(0.0, nowMs - startedAtMs)
        if elapsed >= timeoutMs {
            return .settled(reason: .timeout, settledFrameSeq: lastFrameSeq, settleMs: elapsed)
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
        requiredStableFrames: Int = 2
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
            requiredStableFrames: requiredStableFrames
        )
    }

    public mutating func recordAXEvent(_ event: ObservedAXEvent) {
        stateMachine.recordAXEvent(event)
    }

    public mutating func markExecutionCompleted(at completedAtMs: Double) {
        guard !isExecutionCompleted else { return }
        isExecutionCompleted = true
        executionCompletedAtMs = completedAtMs
        var next = ActionSettlerStateMachine(
            baselineGrid: stateMachine.baselineGrid,
            targetPID: stateMachine.targetPID,
            startedAtMs: completedAtMs,
            timeoutMs: timeoutMs,
            requiredStableFrames: stateMachine.requiredStableFrames,
            changeThresholdMeanDelta: stateMachine.changeThresholdMeanDelta,
            stableThresholdMeanDelta: stateMachine.stableThresholdMeanDelta
        )
        if stateMachine.observedWindowOpened {
            next.recordAXEvent(ObservedAXEvent(pid: stateMachine.targetPID, kind: .windowCreated, timestampMs: completedAtMs))
        }
        if stateMachine.observedMenuOpened {
            next.recordAXEvent(ObservedAXEvent(pid: stateMachine.targetPID, kind: .menuOpened, timestampMs: completedAtMs))
        }
        if stateMachine.observedFocusChanged {
            next.recordAXEvent(ObservedAXEvent(pid: stateMachine.targetPID, kind: .focusChanged, timestampMs: completedAtMs))
        }
        if stateMachine.observedValueChanged {
            next.recordAXEvent(ObservedAXEvent(pid: stateMachine.targetPID, kind: .valueChanged, timestampMs: completedAtMs, matchesActionTarget: true))
        }
        stateMachine = next
    }

    public mutating func ingestFrame(
        grid: [UInt8],
        frameSeq: UInt64,
        nowMs: Double
    ) -> ActionSettleDecision {
        guard isExecutionCompleted else {
            return .pending
        }
        guard frameSeq > preActionFrameSeq else {
            if case .settled(_, _, let settleMs) = stateMachine.checkTimeout(nowMs: nowMs) {
                return .settled(reason: .timeout, settledFrameSeq: preActionFrameSeq, settleMs: settleMs)
            }
            return .pending
        }
        latestPostActionFrameSeq = max(latestPostActionFrameSeq, frameSeq)
        let decision = stateMachine.ingestFrame(grid: grid, frameSeq: latestPostActionFrameSeq, nowMs: nowMs)
        if case .settled(let reason, _, let settleMs) = decision {
            return .settled(reason: reason, settledFrameSeq: latestPostActionFrameSeq, settleMs: settleMs)
        }
        return .pending
    }

    public func forceTimeout(nowMs: Double) -> ActionSettleDecision {
        let anchor = isExecutionCompleted ? executionCompletedAtMs : stateMachine.startedAtMs
        let elapsed = max(0.0, nowMs - anchor)
        let seqOut = latestPostActionFrameSeq > 0 ? latestPostActionFrameSeq : preActionFrameSeq
        return .settled(reason: .timeout, settledFrameSeq: seqOut, settleMs: elapsed)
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
        return post
    }
}

private extension NSLock {
    func withLock<T>(_ body: () -> T) -> T {
        lock()
        defer { unlock() }
        return body()
    }
}
