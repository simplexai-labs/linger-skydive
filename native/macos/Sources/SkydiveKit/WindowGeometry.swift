import AppKit
import ApplicationServices
import CoreGraphics
import Foundation

public enum WindowSnapPosition: String, Equatable, Sendable, CaseIterable {
    case left
    case right
    case top
    case bottom
    case center
    case topLeft = "top_left"
    case topRight = "top_right"
    case bottomLeft = "bottom_left"
    case bottomRight = "bottom_right"
    case leftHalf = "left_half"
    case rightHalf = "right_half"
    case topHalf = "top_half"
    case bottomHalf = "bottom_half"
    case maximize

    public var isRightAligned: Bool {
        switch self {
        case .right, .topRight, .bottomRight, .rightHalf: return true
        default: return false
        }
    }

    public var isBottomAligned: Bool {
        switch self {
        case .bottom, .bottomLeft, .bottomRight, .bottomHalf: return true
        default: return false
        }
    }

    public var isCenterAligned: Bool {
        self == .center
    }
}

public enum WindowNudgeDirection: String, Equatable, Sendable {
    case left
    case right
    case up
    case down
}

public enum WindowGeometryOp: Equatable, Sendable {
    case snap(WindowSnapPosition)
    case scale(sx: CGFloat, sy: CGFloat)
    case nudge(WindowNudgeDirection, percent: CGFloat)
    case rect(CGRect)
}

public struct ParsedWindowCommand: Equatable, Sendable {
    public let op: WindowGeometryOp
    public let appName: String?

    public init(op: WindowGeometryOp, appName: String? = nil) {
        self.op = op
        self.appName = appName
    }
}

public struct WindowGeometryTarget: Equatable, Sendable {
    public let rect: CGRect
    public let changesSize: Bool
    public let shrinks: Bool

    public init(rect: CGRect, changesSize: Bool, shrinks: Bool) {
        self.rect = rect
        self.changesSize = changesSize
        self.shrinks = shrinks
    }
}

public struct DisplayVisibleBounds: Equatable, Sendable {
    public let displayID: UInt32
    public let frame: CGRect
    public let visible: CGRect

    public init(displayID: UInt32, frame: CGRect, visible: CGRect) {
        self.displayID = displayID
        self.frame = frame
        self.visible = visible
    }
}

public enum WindowGeometryClamp {
    public static let defaultMinWidth: CGFloat = 160
    public static let defaultMinHeight: CGFloat = 120

    public static func parse(args: [JSONValue]) -> ParsedWindowCommand? {
        guard let rawOp = args.first?.stringValue?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased(),
              !rawOp.isEmpty else {
            return nil
        }

        func optionalApp(at index: Int) -> String? {
            guard args.count > index, let raw = args[index].stringValue?.trimmingCharacters(in: .whitespacesAndNewlines),
                  !raw.isEmpty else {
                return nil
            }
            return raw
        }

        switch rawOp {
        case "snap":
            guard args.count >= 2,
                  let rawPos = args[1].stringValue?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased(),
                  let pos = WindowSnapPosition(rawValue: rawPos) else {
                return nil
            }
            return ParsedWindowCommand(op: .snap(pos), appName: optionalApp(at: 2))

        case "scale":
            guard args.count >= 2, let rawSx = args[1].doubleValue, rawSx.isFinite, rawSx > 0 else {
                return nil
            }
            let sx = CGFloat(min(4.0, max(0.15, rawSx)))
            var sy = sx
            var appIndex = 2
            if args.count >= 3, let rawSy = args[2].doubleValue, rawSy.isFinite, rawSy > 0 {
                sy = CGFloat(min(4.0, max(0.15, rawSy)))
                appIndex = 3
            }
            return ParsedWindowCommand(op: .scale(sx: sx, sy: sy), appName: optionalApp(at: appIndex))

        case "nudge":
            guard args.count >= 2,
                  let rawDir = args[1].stringValue?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased(),
                  let dir = WindowNudgeDirection(rawValue: rawDir) else {
                return nil
            }
            var percent: CGFloat = 15
            var appIndex = 2
            if args.count >= 3, let rawPct = args[2].doubleValue, rawPct.isFinite, rawPct > 0 {
                percent = CGFloat(min(100.0, max(1.0, rawPct)))
                appIndex = 3
            }
            return ParsedWindowCommand(op: .nudge(dir, percent: percent), appName: optionalApp(at: appIndex))

        case "rect":
            guard args.count >= 5,
                  let x = args[1].doubleValue, x.isFinite,
                  let y = args[2].doubleValue, y.isFinite,
                  let w = args[3].doubleValue, w.isFinite, w > 0,
                  let h = args[4].doubleValue, h.isFinite, h > 0 else {
                return nil
            }
            return ParsedWindowCommand(
                op: .rect(CGRect(x: x, y: y, width: w, height: h)),
                appName: optionalApp(at: 5)
            )

        default:
            if let pos = WindowSnapPosition(rawValue: rawOp) {
                return ParsedWindowCommand(op: .snap(pos), appName: optionalApp(at: 1))
            }
            return nil
        }
    }

    public static func clampRect(
        _ rect: CGRect,
        into visible: CGRect,
        minWidth: CGFloat = defaultMinWidth,
        minHeight: CGFloat = defaultMinHeight
    ) -> CGRect {
        let visW = max(1, visible.width.rounded(.down))
        let visH = max(1, visible.height.rounded(.down))
        let effMinW = min(minWidth, visW)
        let effMinH = min(minHeight, visH)

        let cw = min(visW, max(effMinW, rect.width.rounded()))
        let ch = min(visH, max(effMinH, rect.height.rounded()))
        let maxX = max(visible.minX, visible.maxX - cw)
        let maxY = max(visible.minY, visible.maxY - ch)
        let cx = min(maxX, max(visible.minX, rect.origin.x.rounded()))
        let cy = min(maxY, max(visible.minY, rect.origin.y.rounded()))
        return CGRect(x: cx, y: cy, width: cw, height: ch)
    }

    public static func computeTarget(
        current: CGRect,
        visible: CGRect,
        op: WindowGeometryOp
    ) -> WindowGeometryTarget {
        let curW = max(1, current.width)
        let curH = max(1, current.height)
        let desired: CGRect
        let allowShrinkOnlyBelowCurrent: Bool

        switch op {
        case .snap(let pos):
            allowShrinkOnlyBelowCurrent = false
            let fitW = min(curW, visible.width)
            let fitH = min(curH, visible.height)
            let halfW = floor(visible.width / 2.0)
            let halfH = floor(visible.height / 2.0)
            switch pos {
            case .left:
                desired = CGRect(x: visible.minX, y: current.minY, width: curW, height: curH)
            case .right:
                desired = CGRect(x: visible.maxX - fitW, y: current.minY, width: curW, height: curH)
            case .top:
                desired = CGRect(x: current.minX, y: visible.minY, width: curW, height: curH)
            case .bottom:
                desired = CGRect(x: current.minX, y: visible.maxY - fitH, width: curW, height: curH)
            case .center:
                desired = CGRect(
                    x: visible.minX + ((visible.width - fitW) / 2.0).rounded(),
                    y: visible.minY + ((visible.height - fitH) / 2.0).rounded(),
                    width: curW,
                    height: curH
                )
            case .topLeft:
                desired = CGRect(x: visible.minX, y: visible.minY, width: curW, height: curH)
            case .topRight:
                desired = CGRect(x: visible.maxX - fitW, y: visible.minY, width: curW, height: curH)
            case .bottomLeft:
                desired = CGRect(x: visible.minX, y: visible.maxY - fitH, width: curW, height: curH)
            case .bottomRight:
                desired = CGRect(x: visible.maxX - fitW, y: visible.maxY - fitH, width: curW, height: curH)
            case .leftHalf:
                desired = CGRect(x: visible.minX, y: visible.minY, width: halfW, height: visible.height)
            case .rightHalf:
                desired = CGRect(x: visible.minX + halfW, y: visible.minY, width: visible.width - halfW, height: visible.height)
            case .topHalf:
                desired = CGRect(x: visible.minX, y: visible.minY, width: visible.width, height: halfH)
            case .bottomHalf:
                desired = CGRect(x: visible.minX, y: visible.minY + halfH, width: visible.width, height: visible.height - halfH)
            case .maximize:
                desired = visible
            }

        case .scale(let rawSx, let rawSy):
            let sx = min(4.0, max(0.15, rawSx))
            let sy = min(4.0, max(0.15, rawSy))
            allowShrinkOnlyBelowCurrent = sx < 1.0 || sy < 1.0
            var rawW = (curW * sx).rounded()
            var rawH = (curH * sy).rounded()
            if sx < 1.0 { rawW = min(rawW, curW) }
            if sy < 1.0 { rawH = min(rawH, curH) }
            desired = CGRect(x: current.minX, y: current.minY, width: rawW, height: rawH)

        case .nudge(let dir, let percent):
            allowShrinkOnlyBelowCurrent = false
            let pct = min(100.0, max(1.0, percent)) / 100.0
            let stepX = (visible.width * pct).rounded()
            let stepY = (visible.height * pct).rounded()
            let dx: CGFloat = dir == .right ? stepX : (dir == .left ? -stepX : 0)
            let dy: CGFloat = dir == .down ? stepY : (dir == .up ? -stepY : 0)
            desired = CGRect(x: current.minX + dx, y: current.minY + dy, width: curW, height: curH)

        case .rect(let r):
            allowShrinkOnlyBelowCurrent = false
            desired = r
        }

        // Preserve non-resizable small windows (e.g. Calculator) when snapping/nudging
        // without artificially inflating them up to `defaultMinWidth`/`defaultMinHeight`.
        let preservesCurrentSize: Bool
        switch op {
        case .snap(let pos):
            switch pos {
            case .leftHalf, .rightHalf, .topHalf, .bottomHalf, .maximize:
                preservesCurrentSize = false
            default:
                preservesCurrentSize = true
            }
        case .nudge:
            preservesCurrentSize = true
        case .scale, .rect:
            preservesCurrentSize = false
        }

        let effMinW = preservesCurrentSize ? min(curW, visible.width) : min(defaultMinWidth, curW, visible.width)
        let effMinH = preservesCurrentSize ? min(curH, visible.height) : min(defaultMinHeight, curH, visible.height)
        var clamped = clampRect(desired, into: visible, minWidth: effMinW, minHeight: effMinH)
        if allowShrinkOnlyBelowCurrent {
            // Never accidentally enlarge on a shrink request even if the current window was already narrow.
            if case .scale(let sx, let sy) = op {
                if sx < 1.0, clamped.width > curW {
                    clamped.size.width = curW
                }
                if sy < 1.0, clamped.height > curH {
                    clamped.size.height = curH
                }
                clamped = clampRect(clamped, into: visible, minWidth: min(effMinW, clamped.width), minHeight: min(effMinH, clamped.height))
            }
        }
        let changesSize = abs(clamped.width - curW) >= 1.0 || abs(clamped.height - curH) >= 1.0
        let shrinks = clamped.width < curW - 0.5 || clamped.height < curH - 0.5
        return WindowGeometryTarget(rect: clamped, changesSize: changesSize, shrinks: shrinks)
    }

    public static func reclampOrigin(
        desiredOrigin: CGPoint,
        actualSize: CGSize,
        visible: CGRect,
        op: WindowGeometryOp
    ) -> CGPoint {
        var x = desiredOrigin.x
        var y = desiredOrigin.y
        if case .snap(let pos) = op {
            if pos.isRightAligned {
                x = visible.maxX - actualSize.width
            } else if pos.isCenterAligned {
                x = visible.minX + ((visible.width - actualSize.width) / 2.0).rounded()
            }
            if pos.isBottomAligned {
                y = visible.maxY - actualSize.height
            } else if pos.isCenterAligned {
                y = visible.minY + ((visible.height - actualSize.height) / 2.0).rounded()
            }
        }
        let maxX = max(visible.minX, visible.maxX - actualSize.width)
        let maxY = max(visible.minY, visible.maxY - actualSize.height)
        let clampedX = min(maxX, max(visible.minX, x.rounded()))
        let clampedY = min(maxY, max(visible.minY, y.rounded()))
        return CGPoint(x: clampedX, y: clampedY)
    }

    /// Converts AppKit's bottom-up `NSScreen.visibleFrame` into Quartz top-left
    /// global display coordinates (`AXPosition` / `CGDisplayBounds` space).
    public static func appKitToQuartzVisibleRect(
        visibleFrame: CGRect,
        screenFrame: CGRect,
        primaryHeight: CGFloat,
        safeTop: CGFloat = 0
    ) -> CGRect {
        let qx = visibleFrame.origin.x
        let qFrameMinY = primaryHeight - (screenFrame.origin.y + screenFrame.size.height)
        let qVisMinY = primaryHeight - (visibleFrame.origin.y + visibleFrame.size.height)
        let qMinY = max(qVisMinY, qFrameMinY + max(0, safeTop))
        let qMaxY = primaryHeight - visibleFrame.origin.y
        return CGRect(
            x: qx,
            y: qMinY,
            width: max(1, visibleFrame.size.width),
            height: max(1, qMaxY - qMinY)
        )
    }

    /// Picks the usable visible work area for `windowRect`.
    /// Prefers `activeDisplayID` whenever the window intersects that display so an
    /// already-overhanging window on the active monitor gets pulled cleanly back in;
    /// otherwise picks the display with the largest intersection area.
    public static func selectTargetDisplayVisibleRect(
        windowRect: CGRect,
        activeDisplayID: UInt32,
        displays: [DisplayVisibleBounds]
    ) -> CGRect? {
        guard !displays.isEmpty else { return nil }
        if activeDisplayID != 0,
           let active = displays.first(where: { $0.displayID == activeDisplayID }),
           active.frame.intersects(windowRect) {
            return active.visible
        }
        var best: DisplayVisibleBounds?
        var bestArea: CGFloat = 0
        for d in displays {
            let inter = d.frame.intersection(windowRect)
            if !inter.isNull && !inter.isEmpty {
                let area = inter.width * inter.height
                if area > bestArea {
                    bestArea = area
                    best = d
                }
            }
        }
        if let best { return best.visible }
        if activeDisplayID != 0, let active = displays.first(where: { $0.displayID == activeDisplayID }) {
            return active.visible
        }
        return displays.first?.visible
    }

    @MainActor
    public static func currentDisplays() -> [DisplayVisibleBounds] {
        let primaryHeight = CGDisplayBounds(CGMainDisplayID()).height
        guard primaryHeight > 0 else { return [] }
        return NSScreen.screens.compactMap { screen in
            guard let num = screen.deviceDescription[NSDeviceDescriptionKey("NSScreenNumber")] as? NSNumber else {
                return nil
            }
            let id = num.uint32Value
            let cgBounds = CGDisplayBounds(id)
            let safeTop = screen.safeAreaInsets.top
            let visible = appKitToQuartzVisibleRect(
                visibleFrame: screen.visibleFrame,
                screenFrame: screen.frame,
                primaryHeight: primaryHeight,
                safeTop: safeTop
            )
            return DisplayVisibleBounds(displayID: id, frame: cgBounds, visible: visible)
        }
    }

    public static func liveDisplays() -> [DisplayVisibleBounds] {
        if Thread.isMainThread {
            return MainActor.assumeIsolated { currentDisplays() }
        }
        return DispatchQueue.main.sync {
            MainActor.assumeIsolated { currentDisplays() }
        }
    }
}

enum AXWindowGeometryHelper {
    struct ApplyResult {
        let ok: Bool
        let error: String?
        let before: CGRect?
        let after: CGRect?
        let visible: CGRect?
    }

    static func resolveTargetWindow(pid: pid_t) -> AXUIElement? {
        let app = AXUIElementCreateApplication(pid)

        func isUsableWindow(_ element: AXUIElement) -> Bool {
            var roleObj: CFTypeRef?
            if AXUIElementCopyAttributeValue(element, kAXRoleAttribute as CFString, &roleObj) == .success,
               let role = roleObj as? String,
               role != (kAXWindowRole as String) {
                return false
            }
            guard let rect = readRect(element), rect.width >= 40, rect.height >= 40 else {
                return false
            }
            return true
        }

        for attr in [kAXFocusedWindowAttribute as CFString, kAXMainWindowAttribute as CFString] {
            var ref: CFTypeRef?
            if AXUIElementCopyAttributeValue(app, attr, &ref) == .success,
               let raw = ref,
               CFGetTypeID(raw) == AXUIElementGetTypeID() {
                let win = raw as! AXUIElement
                if isUsableWindow(win) {
                    return win
                }
            }
        }

        var windowsRef: CFTypeRef?
        if AXUIElementCopyAttributeValue(app, kAXWindowsAttribute as CFString, &windowsRef) == .success,
           let list = windowsRef as? [AXUIElement] {
            if let std = list.first(where: { win in
                guard isUsableWindow(win) else { return false }
                var subroleRef: CFTypeRef?
                if AXUIElementCopyAttributeValue(win, kAXSubroleAttribute as CFString, &subroleRef) == .success,
                   let subrole = subroleRef as? String {
                    return subrole == (kAXStandardWindowSubrole as String)
                }
                return true
            }) {
                return std
            }
            if let fallback = list.first(where: { isUsableWindow($0) }) {
                return fallback
            }
        }
        return nil
    }

    static func readRect(_ win: AXUIElement) -> CGRect? {
        var posRef: CFTypeRef?
        var sizeRef: CFTypeRef?
        guard AXUIElementCopyAttributeValue(win, kAXPositionAttribute as CFString, &posRef) == .success,
              AXUIElementCopyAttributeValue(win, kAXSizeAttribute as CFString, &sizeRef) == .success,
              let posVal = posRef, CFGetTypeID(posVal) == AXValueGetTypeID(),
              let sizeVal = sizeRef, CFGetTypeID(sizeVal) == AXValueGetTypeID() else {
            return nil
        }
        var pt = CGPoint.zero
        var sz = CGSize.zero
        guard AXValueGetValue(posVal as! AXValue, .cgPoint, &pt),
              AXValueGetValue(sizeVal as! AXValue, .cgSize, &sz) else {
            return nil
        }
        return CGRect(origin: pt, size: sz)
    }

    @discardableResult
    static func setPosition(_ win: AXUIElement, _ point: CGPoint) -> AXError {
        var pt = point
        guard let val = AXValueCreate(.cgPoint, &pt) else { return .failure }
        return AXUIElementSetAttributeValue(win, kAXPositionAttribute as CFString, val)
    }

    @discardableResult
    static func setSize(_ win: AXUIElement, _ size: CGSize) -> AXError {
        var sz = size
        guard let val = AXValueCreate(.cgSize, &sz) else { return .failure }
        return AXUIElementSetAttributeValue(win, kAXSizeAttribute as CFString, val)
    }

    private static func unminimizeIfNeeded(_ win: AXUIElement) {
        var minRef: CFTypeRef?
        if AXUIElementCopyAttributeValue(win, kAXMinimizedAttribute as CFString, &minRef) == .success,
           let isMin = minRef as? Bool, isMin {
            _ = AXUIElementSetAttributeValue(win, kAXMinimizedAttribute as CFString, kCFBooleanFalse)
        }
    }

    private static func exitFullscreenIfNeeded(_ win: AXUIElement) {
        var fsRef: CFTypeRef?
        if AXUIElementCopyAttributeValue(win, "AXFullScreen" as CFString, &fsRef) == .success,
           let isFS = fsRef as? Bool, isFS {
            _ = AXUIElementSetAttributeValue(win, "AXFullScreen" as CFString, kCFBooleanFalse)
            Thread.sleep(forTimeInterval: 0.25)
        }
    }

    static func apply(
        pid: pid_t,
        op: WindowGeometryOp,
        activeDisplayID: UInt32,
        displaysOverride: [DisplayVisibleBounds]? = nil,
        canAct: () -> Bool
    ) -> ApplyResult {
        guard canAct() else {
            return ApplyResult(ok: false, error: "cancelled", before: nil, after: nil, visible: nil)
        }
        guard let win = resolveTargetWindow(pid: pid) else {
            return ApplyResult(ok: false, error: "window_not_found", before: nil, after: nil, visible: nil)
        }
        unminimizeIfNeeded(win)
        exitFullscreenIfNeeded(win)
        guard let before = readRect(win) else {
            return ApplyResult(ok: false, error: "window_rect_unavailable", before: nil, after: nil, visible: nil)
        }
        let displays = displaysOverride ?? WindowGeometryClamp.liveDisplays()
        guard let visible = WindowGeometryClamp.selectTargetDisplayVisibleRect(
            windowRect: before,
            activeDisplayID: activeDisplayID,
            displays: displays
        ) else {
            return ApplyResult(ok: false, error: "display_bounds_unavailable", before: before, after: nil, visible: nil)
        }

        let target = WindowGeometryClamp.computeTarget(current: before, visible: visible, op: op)
        guard canAct() else {
            return ApplyResult(ok: false, error: "cancelled", before: before, after: nil, visible: visible)
        }

        var posErr: AXError = .success
        var sizeErr: AXError = .success

        if target.shrinks {
            if target.changesSize {
                sizeErr = setSize(win, target.rect.size)
            }
            let actualSize = readRect(win)?.size ?? target.rect.size
            let finalOrigin = WindowGeometryClamp.reclampOrigin(
                desiredOrigin: target.rect.origin,
                actualSize: actualSize,
                visible: visible,
                op: op
            )
            posErr = setPosition(win, finalOrigin)
        } else {
            posErr = setPosition(win, target.rect.origin)
            if target.changesSize {
                sizeErr = setSize(win, target.rect.size)
            }
            let liveAfter = readRect(win)
            let actualSize = liveAfter?.size ?? target.rect.size
            let finalOrigin = WindowGeometryClamp.reclampOrigin(
                desiredOrigin: target.rect.origin,
                actualSize: actualSize,
                visible: visible,
                op: op
            )
            if liveAfter == nil ||
                abs((liveAfter?.minX ?? finalOrigin.x) - finalOrigin.x) >= 1.0 ||
                abs((liveAfter?.minY ?? finalOrigin.y) - finalOrigin.y) >= 1.0 {
                posErr = setPosition(win, finalOrigin)
            }
        }

        let after = readRect(win) ?? target.rect
        if posErr != .success && (!target.changesSize || sizeErr != .success) {
            return ApplyResult(
                ok: false,
                error: "window_ax_failed_\(posErr.rawValue)",
                before: before,
                after: after,
                visible: visible
            )
        }
        return ApplyResult(ok: true, error: nil, before: before, after: after, visible: visible)
    }

    static func formatRect(_ rect: CGRect) -> String {
        "\(Int(rect.minX.rounded())),\(Int(rect.minY.rounded())),\(Int(rect.width.rounded())),\(Int(rect.height.rounded()))"
    }
}
