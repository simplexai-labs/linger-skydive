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
