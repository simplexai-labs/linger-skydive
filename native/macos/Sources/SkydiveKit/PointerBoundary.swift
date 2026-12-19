import AppKit

/// AppKit reports a bottom-up usable frame. Mouse events use top-down Quartz
/// screen coordinates, and the two frames can have different point scales.
struct PointerBoundary: Sendable {
    enum DockSide: String { case left, right, bottom }

    let screen: CGRect
    let minX: CGFloat
    let maxX: CGFloat
    let minY: CGFloat
    let maxY: CGFloat

    init?(screen: CGRect, frame: CGRect, visible: CGRect, scale: CGFloat,
          safeTop: CGFloat, statusBar: CGFloat, hasSystemBars: Bool, dock: DockSide) {
        guard !screen.isEmpty, !frame.isEmpty, !visible.isEmpty,
              frame.intersects(visible), screen.minX.isFinite, screen.minY.isFinite,
              screen.maxX.isFinite, screen.maxY.isFinite, safeTop.isFinite, statusBar.isFinite,
              scale.isFinite, scale > 0 else { return nil }
        let sx = screen.width / frame.width
        let sy = screen.height / frame.height
        let px = sx / scale
        let py = sy / scale
        guard px.isFinite, py.isFinite, screen.width > px, screen.height > py else { return nil }
        let top = hasSystemBars ? max(safeTop, statusBar, frame.maxY - visible.maxY) : safeTop
        var left = screen.minX
        var right = screen.maxX.nextDown
        var bottom = screen.maxY.nextDown
        let upper = top > 0 ? min(screen.maxY - py, screen.minY + top * sy + 2 * py) : screen.minY
        if hasSystemBars {
            // Even an auto-hidden Dock can be revealed by the final pixel.
            switch dock {
            case .left:
                left = min(screen.maxX - px, screen.minX + max(0, visible.minX - frame.minX) * sx + 2 * px)
            case .right:
                right = max(left, screen.maxX - max(0, frame.maxX - visible.maxX) * sx - 2 * px)
            case .bottom:
                bottom = max(upper, screen.maxY - max(0, visible.minY - frame.minY) * sy - 2 * py)
            }
        }
        self.screen = screen
        minX = left
        maxX = right
        minY = upper
        maxY = bottom
    }

    // A click must never be redirected to a different (possibly unreviewed)
    // control. Only a move without any held button may change its endpoint.
    func destination(_ point: CGPoint, freeMove: Bool) -> CGPoint? {
        // The grid includes its last coordinate. Only a free move on the
        // selected display can bring that point back inside its own edge.
        var p = point
        if freeMove {
            if p.x == screen.maxX { p.x = screen.maxX - 1 }
            if p.y == screen.maxY { p.y = screen.maxY - 1 }
        }
        guard screen.contains(p) else { return nil }
        let safe = CGPoint(x: min(maxX, max(minX, p.x)), y: min(maxY, max(minY, p.y)))
        return freeMove || safe == point ? safe : nil
    }

    static func destination(_ point: CGPoint, freeMove: Bool = false, displayID: UInt32? = nil) -> CGPoint? {
        @MainActor func resolve() -> CGPoint? {
            current(at: point, displayID: displayID)?.destination(point, freeMove: freeMove)
        }
        if Thread.isMainThread {
            return MainActor.assumeIsolated { resolve() }
        }
        return DispatchQueue.main.sync { resolve() }
    }

    @MainActor
    private static func current(at point: CGPoint, displayID: UInt32?) -> Self? {
        for (index, display) in NSScreen.screens.enumerated() {
            guard let number = display.deviceDescription[NSDeviceDescriptionKey("NSScreenNumber")] as? NSNumber else { continue }
            let screen = CGDisplayBounds(number.uint32Value)
            if let displayID {
                guard displayID == number.uint32Value else { continue }
            } else if !screen.contains(point) { continue }
            let orientation = CFPreferencesCopyAppValue("orientation" as CFString, "com.apple.dock" as CFString) as? String
            return Self(screen: screen, frame: display.frame, visible: display.visibleFrame, scale: display.backingScaleFactor,
                        safeTop: display.safeAreaInsets.top, statusBar: NSStatusBar.system.thickness,
                        hasSystemBars: index == 0 || NSScreen.screensHaveSeparateSpaces,
                        dock: DockSide(rawValue: orientation ?? "") ?? .bottom)
        }
        return nil
    }
}

