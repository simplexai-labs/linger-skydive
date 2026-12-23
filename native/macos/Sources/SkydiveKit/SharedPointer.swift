import AppKit

/// Route only within the front window captured for this observation.
/// Never direct a foreground event to a covered window or the first window
/// belonging to a process. A cross-window drag needs the system route.
enum SharedPointer {
    // Physical takeover can happen during a drag or while the model reads the
    // last frame. An interrupted turn must never borrow the pointer again.
    struct ReturnPosition {
        private var origin: CGPoint?
        private var delivered: CGPoint?
        private(set) var revision: UInt64 = 0

        mutating func deferReturn() {
            revision &+= 1
        }

        mutating func begin(at point: CGPoint?) {
            deferReturn()
            origin = point
            delivered = nil
        }

        mutating func sent(to point: CGPoint) {
            deferReturn()
            if origin != nil { delivered = point }
        }

        mutating func cancel() {
            deferReturn()
            origin = nil
            delivered = nil
        }

        mutating func take(current: CGPoint?, expected: UInt64? = nil) -> CGPoint? {
            guard expected == nil || expected == revision else { return nil }
            defer { cancel() }
            guard let start = origin, let last = delivered, let actual = current,
                  hypot(actual.x - last.x, actual.y - last.y) <= 1,
                  hypot(actual.x - start.x, actual.y - start.y) > 1 else { return nil }
            return start
        }
    }

    static func bind(_ event: CGEvent, windowID: CGWindowID) {
        for raw: UInt32 in [91, 92] {
            if let field = CGEventField(rawValue: raw) {
                event.setIntegerValueField(field, value: Int64(windowID))
            }
        }
    }

    struct Destination: Equatable {
        let pid: pid_t
        let windowID: CGWindowID

        func matchesBackground(at point: CGPoint, windows: [Window]) -> Bool {
            SharedPointer.backgroundTarget(at: point, pid: pid, windows: windows) == self
        }
    }

    /// A hold has no coordinates of its own. A fresh observation of a new
    /// window at the same point cannot transfer an earlier move to it.
    struct Placement {
        let mode: SkydiveMode
        let destination: Destination
        let frameGen: UInt64
        let generation: UInt64

        func matches(_ hold: Hold) -> Bool {
            hold.generation == generation && hold.frameGen == frameGen && hold.mode == mode &&
                hold.destination == destination && hold.owner == destination.pid
        }
    }

    enum Button: String {
        case left, right, middle

        var events: (button: CGMouseButton, down: CGEventType, drag: CGEventType, up: CGEventType) {
            switch self {
            case .left: return (.left, .leftMouseDown, .leftMouseDragged, .leftMouseUp)
            case .right: return (.right, .rightMouseDown, .rightMouseDragged, .rightMouseUp)
            case .middle: return (.center, .otherMouseDown, .otherMouseDragged, .otherMouseUp)
            }
        }
    }

    /// Only the mouse-down chooses a route. A lost window or a different
    /// observation can stop a drag, but cannot redirect it to another app.
    struct Hold: Equatable {
        let button: Button
        let origin: CGPoint
        let mode: SkydiveMode
        let owner: pid_t
        let destination: Destination?
        let displayID: UInt32
        let frameGen: UInt64
        let generation: UInt64

        // Pin the receiving window in both modes. Only background delivery
        // uses a per-process event stream. Foreground drags need a real cursor.
        var delivery: Destination? { mode == .background ? destination : nil }

        func accepts(_ point: CGPoint, mode: SkydiveMode, captured: pid_t?, display: UInt32?,
                     snapshot: DisplayFrameSnapshot, generation: UInt64, front: pid_t?, own: pid_t,
                     windows: [Window]) -> Bool {
            guard self.mode == mode, self.generation == generation, self.frameGen == snapshot.frameGen,
                  displayID == snapshot.displayID, display == nil || display == displayID,
                  snapshot.displayRect.contains(point), owner > 0, owner != own,
                  captured == nil || captured == owner else { return false }
            if mode == .background {
                return destination != nil && SharedPointer.backgroundTarget(at: point, pid: owner, windows: windows) == destination
            }
            guard mode == .drive, front == owner else { return false }
            guard let destination else {
                return SharedPointer.hit(at: point, own: own, windows: windows)?.owner == owner
            }
            return SharedPointer.target(from: point, captured: owner, front: owner, own: own, windows: windows) == destination
        }
    }

    struct Window {
        let id: CGWindowID
        let owner: pid_t
        let layer: Int
        let bounds: CGRect
    }

    static func hit(at point: CGPoint, own: pid_t, windows: [Window]) -> Window? {
        windows.first { $0.owner != own && $0.layer >= 0 && $0.bounds.contains(point) }
    }

    enum GlobalCheck { case allowed, protectedApp, stale }

    static func globalCheck(at point: CGPoint, expectedOwner: pid_t?, pinned: Destination? = nil,
                            own: pid_t, windows: [Window],
                            isProtected: (pid_t) -> Bool) -> GlobalCheck {
        guard let top = hit(at: point, own: own, windows: windows) else {
            return .stale
        }
        if let expectedOwner, top.owner != expectedOwner { return .stale }
        if let pinned, pinned.pid != top.owner || pinned.windowID != top.id { return .stale }
        return isProtected(top.owner) ? .protectedApp : .allowed
    }

    static func backgroundTarget(at point: CGPoint, pid: pid_t, windows: [Window]) -> Destination? {
        guard let window = windows.first(where: { $0.owner == pid && $0.layer == 0 && $0.bounds.contains(point) })
        else { return nil }
        return Destination(pid: pid, windowID: window.id)
    }

    static func target(from start: CGPoint, to end: CGPoint? = nil, captured: pid_t,
                       front: pid_t, own: pid_t, windows: [Window]) -> Destination? {
        guard captured > 0, captured == front, captured != own else { return nil }
        guard let window = hit(at: start, own: own, windows: windows), window.owner == captured, window.layer == 0,
              end.map({ hit(at: $0, own: own, windows: windows)?.id == window.id }) ?? true else { return nil }
        return Destination(pid: captured, windowID: window.id)
    }

    // A transparent surface (e.g. Dock, Notification Center) can have a
    // screen-sized frame even though it accepts clicks only on its controls.
    // Ask AppKit which window would actually receive the event. Cross-check
    // its ID against the live process and bounds before binding any events.
    @MainActor static func hitWindow(at point: CGPoint, alsoCovering others: [CGPoint]) -> CGWindowID? {
        guard let height = NSScreen.screens.first?.frame.height else { return nil }
        func number(_ candidate: CGPoint) -> Int {
            let location = OverlayCoordinateHelper.cgPointToAppKitScreen(candidate, primaryScreenHeight: height)
            return NSWindow.windowNumber(at: location, belowWindowWithWindowNumber: 0)
        }
        let id = number(point)
        guard id > 0, others.allSatisfy({ number($0) == id }) else { return nil }
        return CGWindowID(exactly: id)
    }

    static func foreground(at start: CGPoint, to end: CGPoint? = nil, own: pid_t) -> [Window] {
        @MainActor func resolve() -> CGWindowID? {
            hitWindow(at: start, alsoCovering: end.map { [$0] } ?? [])
        }
        let id = Thread.isMainThread
            ? MainActor.assumeIsolated { resolve() }
            : DispatchQueue.main.sync { resolve() }
        guard let id else { return [] }
        return foreground(id: id, at: start, to: end, own: own, windows: windows())
    }

    static func foreground(id: CGWindowID, at start: CGPoint, to end: CGPoint? = nil,
                           own: pid_t, windows: [Window]) -> [Window] {
        guard id != 0, let window = windows.first(where: { $0.id == id }),
              window.owner > 0, window.owner != own, window.layer >= 0,
              window.bounds.contains(start), end.map({ window.bounds.contains($0) }) ?? true else { return [] }
        return [window]
    }

    static func windows() -> [Window] {
        let source = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements],
                                                kCGNullWindowID) as? [[String: Any]] ?? []
        return source.compactMap { info in
            guard let id = (info[kCGWindowNumber as String] as? NSNumber)?.uint32Value,
                  let owner = (info[kCGWindowOwnerPID as String] as? NSNumber)?.int32Value,
                  let layer = info[kCGWindowLayer as String] as? Int, layer >= 0,
                  (info[kCGWindowAlpha as String] as? NSNumber)?.doubleValue != 0,
                  let tuple = info[kCGWindowBounds as String] as? [String: NSNumber],
                  let x = tuple["X"], let y = tuple["Y"], let w = tuple["Width"], let h = tuple["Height"] else { return nil }
            return Window(id: id, owner: owner, layer: layer,
                          bounds: CGRect(x: x.doubleValue, y: y.doubleValue, width: w.doubleValue, height: h.doubleValue))
        }
    }
}

public enum PointerControlState: String, Sendable, Equatable {
    case idle
    case sharedControl
    case userTakeover
    case systemCursor
}

public enum PhysicalPointerInterceptOutcome: Equatable, Sendable {
    /// Pass event through unchanged (`Idle`, `SystemCursor`, or already in `UserTakeover`).
    case passThrough(CGPoint)
    /// Synchronously rewrote the intercepted `CGEvent.location` from AI's `B` to user's `A` (`< 16ms`).
    case passThroughRewrittenToUserPoint(originalLocation: CGPoint, userPoint: CGPoint, userInputGeneration: UInt64)
    /// Fail-closed: cursor warp or rewrite failed during `SharedControl`, so swallow the mis-aimed click and abort `Drive`!
    case swallowAndAbortDrive(reason: String, userInputGeneration: UInt64)
}

/// Port D 4-state dual-pointer & first-click takeover arbiter (`PointerController` parity):
/// Tracks `userVirtualPoint` (`A`) separately from `agentHardwarePoint` (`B`) during `Drive` using
/// 100% public CoreGraphics APIs (plus injectable cursor hide/show/warp appliers). On the user's first
/// physical move/click/drag/scroll/key during `Drive`:
/// 1. Synchronously closes the execution fence & bumps `userInputGeneration` BEFORE anything else.
/// 2. Releases AI-held mouse buttons & modifiers to the original target.
/// 3. Warps OS cursor to `userVirtualPoint` (`A`) and unhides cursor if hidden.
/// 4. Rewrites the intercepted `CGEvent.location = A` synchronously so the first click lands on `A`
///    (never on AI's displaced `B`!), fail-closed swallowing & aborting `Drive` if warp/rewrite fails!
public final class PointerController: @unchecked Sendable {
    public static let moveCooldownMs: Double = 600.0
    public static let scrollCooldownMs: Double = 800.0
    public static let clickOrKeyCooldownMs: Double = 1000.0

    private let lock = NSLock()
    private var currentState: PointerControlState = .idle
    private var userVirtualPoint: CGPoint = .zero
    private var agentHardwarePoint: CGPoint = .zero
    private var cursorHiddenByController = false
    private var lastTakeoverMonotonicMs: Double = -1e9
    private var requiredCooldownMs: Double = 0.0
    private var pictureRequiredAfterMonotonicMs: Double = -1e9
    private var screenBoundsUnion = CGRect(x: -16384, y: -16384, width: 32768, height: 32768)

    private let hideSystemCursorApplier: @Sendable () -> Bool
    private let showSystemCursorApplier: @Sendable () -> Void
    private let warpSystemCursorApplier: @Sendable (CGPoint) -> Bool
    private let trackVirtualPointWithoutCursorHide: Bool

    public var onCloseFenceAndBumpUserGeneration: (@Sendable () -> UInt64)?
    public var onReleaseAIHeldInputs: (@Sendable () -> Void)?
    public var onVisualStateChanged: (@Sendable (PointerControlState, CGPoint, CGPoint) -> Void)?
    public var onFailClosedAbortDrive: (@Sendable (String) -> Void)?

    public init(
        trackVirtualPointWithoutCursorHide: Bool = true,
        hideSystemCursorApplier: (@Sendable () -> Bool)? = nil,
        showSystemCursorApplier: (@Sendable () -> Void)? = nil,
        warpSystemCursorApplier: (@Sendable (CGPoint) -> Bool)? = nil
    ) {
        self.trackVirtualPointWithoutCursorHide = trackVirtualPointWithoutCursorHide
        self.hideSystemCursorApplier = hideSystemCursorApplier ?? { false }
        self.showSystemCursorApplier = showSystemCursorApplier ?? {
            _ = CGDisplayShowCursor(CGMainDisplayID())
        }
        self.warpSystemCursorApplier = warpSystemCursorApplier ?? { target in
            CGWarpMouseCursorPosition(target) == .success
        }
    }

    public var state: PointerControlState {
        lock.withLock { currentState }
    }

    public var currentPoints: (userVirtual: CGPoint, agentHardware: CGPoint) {
        lock.withLock { (userVirtualPoint, agentHardwarePoint) }
    }

    public func updateScreenUnionBounds(_ bounds: CGRect) {
        guard bounds.width > 0, bounds.height > 0 else { return }
        lock.withLock { screenBoundsUnion = bounds }
    }

    @discardableResult
    public func enterDriveControl(initialPoint: CGPoint) -> PointerControlState {
        let didHide = hideSystemCursorApplier()
        let nextState: PointerControlState = (didHide || trackVirtualPointWithoutCursorHide)
            ? .sharedControl
            : .systemCursor
        lock.withLock {
            currentState = nextState
            userVirtualPoint = initialPoint
            agentHardwarePoint = initialPoint
            cursorHiddenByController = didHide
        }
        onVisualStateChanged?(nextState, initialPoint, initialPoint)
        return nextState
    }

    public func exitDriveControl() {
        let (wasHidden, userPt, agentPt, prevState) = lock.withLock { () -> (Bool, CGPoint, CGPoint, PointerControlState) in
            let hidden = cursorHiddenByController
            let prev = currentState
            cursorHiddenByController = false
            currentState = .idle
            return (hidden, userVirtualPoint, agentHardwarePoint, prev)
        }
        if wasHidden || (prevState == .sharedControl && hypot(userPt.x - agentPt.x, userPt.y - agentPt.y) > 1.0) {
            _ = warpSystemCursorApplier(userPt)
            if wasHidden { showSystemCursorApplier() }
        }
        onVisualStateChanged?(.idle, userPt, agentPt)
    }

    public func recordAgentSyntheticMove(to point: CGPoint) {
        let (st, userPt) = lock.withLock { () -> (PointerControlState, CGPoint) in
            agentHardwarePoint = point
            if currentState == .systemCursor {
                userVirtualPoint = point
            }
            return (currentState, userVirtualPoint)
        }
        onVisualStateChanged?(st, userPt, point)
    }

    @discardableResult
    public func accumulateUserVirtualDelta(dx: CGFloat, dy: CGFloat) -> CGPoint {
        lock.withLock {
            let b = screenBoundsUnion
            userVirtualPoint = CGPoint(
                x: max(b.minX, min(b.maxX - 1.0, userVirtualPoint.x + dx)),
                y: max(b.minY, min(b.maxY - 1.0, userVirtualPoint.y + dy))
            )
            return userVirtualPoint
        }
    }

    public func setUserVirtualPointForTesting(_ point: CGPoint) {
        lock.withLock { userVirtualPoint = point }
    }

    /// Synchronously invalidates `SharedControl` on physical keyboard takeover during `Drive`,
    /// closing the execution fence, releasing AI-held inputs, and restoring OS cursor to `userVirtualPoint`.
    @discardableResult
    public func handlePhysicalKeyTakeover(
        nowMonotonicMs: Double = SkydiveProtocolConstants.monotonicNowMs()
    ) -> UInt64? {
        let snapshot: (state: PointerControlState, userPt: CGPoint, agentPt: CGPoint, wasHidden: Bool) = lock.withLock {
            let st = currentState
            let hidden = cursorHiddenByController
            if st == .sharedControl || st == .systemCursor || st == .userTakeover {
                lastTakeoverMonotonicMs = nowMonotonicMs
                requiredCooldownMs = max(requiredCooldownMs, Self.clickOrKeyCooldownMs)
                pictureRequiredAfterMonotonicMs = nowMonotonicMs
            }
            if st == .sharedControl || st == .systemCursor {
                currentState = .userTakeover
                cursorHiddenByController = false
            }
            return (st, userVirtualPoint, agentHardwarePoint, hidden)
        }
        guard snapshot.state == .sharedControl || snapshot.state == .systemCursor else { return nil }
        let gen = onCloseFenceAndBumpUserGeneration?() ?? 1
        onReleaseAIHeldInputs?()
        if snapshot.state == .sharedControl {
            _ = warpSystemCursorApplier(snapshot.userPt)
            if snapshot.wasHidden { showSystemCursorApplier() }
        }
        onVisualStateChanged?(.userTakeover, snapshot.userPt, snapshot.agentPt)
        return gen
    }

    public func handlePhysicalPointerEvent(
        type: CGEventType,
        event: CGEvent?,
        deltaX: CGFloat = 0,
        deltaY: CGFloat = 0,
        nowMonotonicMs: Double = SkydiveProtocolConstants.monotonicNowMs()
    ) -> PhysicalPointerInterceptOutcome {
        let rawLocation = event?.location ?? .zero
        let isClickOrDrag = (
            type == .leftMouseDown ||
            type == .rightMouseDown ||
            type == .otherMouseDown ||
            type == .leftMouseDragged ||
            type == .rightMouseDragged ||
            type == .otherMouseDragged
        )
        let isScroll = (type == .scrollWheel)
        let cooldown = isClickOrDrag
            ? Self.clickOrKeyCooldownMs
            : (isScroll ? Self.scrollCooldownMs : Self.moveCooldownMs)

        let snapshot: (state: PointerControlState, targetUserPt: CGPoint, agentPt: CGPoint, wasHidden: Bool) = lock.withLock {
            let st = currentState
            if st == .sharedControl && (deltaX != 0 || deltaY != 0) {
                let b = screenBoundsUnion
                userVirtualPoint = CGPoint(
                    x: max(b.minX, min(b.maxX - 1.0, userVirtualPoint.x + deltaX)),
                    y: max(b.minY, min(b.maxY - 1.0, userVirtualPoint.y + deltaY))
                )
            } else if st == .userTakeover {
                userVirtualPoint = rawLocation
            }
            if st == .sharedControl || st == .systemCursor || st == .userTakeover {
                lastTakeoverMonotonicMs = nowMonotonicMs
                requiredCooldownMs = max(requiredCooldownMs, cooldown)
                pictureRequiredAfterMonotonicMs = nowMonotonicMs
            }
            let hidden = cursorHiddenByController
            if st == .sharedControl || st == .systemCursor {
                currentState = .userTakeover
                cursorHiddenByController = false
            }
            return (st, userVirtualPoint, agentHardwarePoint, hidden)
        }

        guard snapshot.state == .sharedControl else {
            if snapshot.state == .systemCursor {
                _ = onCloseFenceAndBumpUserGeneration?()
                onReleaseAIHeldInputs?()
                onVisualStateChanged?(.userTakeover, rawLocation, snapshot.agentPt)
            }
            return .passThrough(rawLocation)
        }

        // 1. Synchronously close execution fence & bump user generation BEFORE anything else!
        let bumpedUserGen = onCloseFenceAndBumpUserGeneration?() ?? 1
        // 2. Release AI-held mouse buttons & modifiers.
        onReleaseAIHeldInputs?()
        // 3. Warp OS hardware cursor from AI's `B` back to user's `userVirtualPoint` (`A`).
        let warpOK = warpSystemCursorApplier(snapshot.targetUserPt)
        if snapshot.wasHidden {
            showSystemCursorApplier()
        }
        // 4. Fail-closed swallow if warp or `CGEvent.location` rewrite fails on click/drag/scroll!
        if !warpOK && (isClickOrDrag || isScroll) {
            onFailClosedAbortDrive?("cursor_warp_failed")
            onVisualStateChanged?(.idle, snapshot.targetUserPt, snapshot.agentPt)
            return .swallowAndAbortDrive(reason: "cursor_warp_failed", userInputGeneration: bumpedUserGen)
        }
        if let cgEvent = event {
            cgEvent.location = snapshot.targetUserPt
            let verifyLoc = cgEvent.location
            let rewriteOK = hypot(verifyLoc.x - snapshot.targetUserPt.x, verifyLoc.y - snapshot.targetUserPt.y) <= 1.0
            if !rewriteOK && (isClickOrDrag || isScroll) {
                onFailClosedAbortDrive?("cg_event_location_rewrite_failed")
                onVisualStateChanged?(.idle, snapshot.targetUserPt, snapshot.agentPt)
                return .swallowAndAbortDrive(reason: "cg_event_location_rewrite_failed", userInputGeneration: bumpedUserGen)
            }
        } else if isClickOrDrag || isScroll {
            onFailClosedAbortDrive?("missing_cg_event_for_rewrite")
            onVisualStateChanged?(.idle, snapshot.targetUserPt, snapshot.agentPt)
            return .swallowAndAbortDrive(reason: "missing_cg_event_for_rewrite", userInputGeneration: bumpedUserGen)
        }

        onVisualStateChanged?(.userTakeover, snapshot.targetUserPt, snapshot.agentPt)
        return .passThroughRewrittenToUserPoint(
            originalLocation: rawLocation,
            userPoint: snapshot.targetUserPt,
            userInputGeneration: bumpedUserGen
        )
    }

    public func canResumeAfterTakeover(
        nowMonotonicMs: Double,
        latestFrameCapturedMonotonicMs: Double
    ) -> Bool {
        let (st, lastMs, cooldown, picAfter) = lock.withLock {
            (currentState, lastTakeoverMonotonicMs, requiredCooldownMs, pictureRequiredAfterMonotonicMs)
        }
        guard st == .userTakeover else { return st == .sharedControl || st == .systemCursor }
        guard (nowMonotonicMs - lastMs) >= cooldown else { return false }
        guard latestFrameCapturedMonotonicMs > picAfter else { return false }
        return true
    }

    @discardableResult
    public func resumeDriveControlIfEligible(
        nowMonotonicMs: Double,
        latestFrameCapturedMonotonicMs: Double,
        currentOSCursorPoint: CGPoint
    ) -> Bool {
        guard canResumeAfterTakeover(
            nowMonotonicMs: nowMonotonicMs,
            latestFrameCapturedMonotonicMs: latestFrameCapturedMonotonicMs
        ) else {
            return false
        }
        lock.withLock { requiredCooldownMs = 0 }
        _ = enterDriveControl(initialPoint: currentOSCursorPoint)
        return true
    }
}
