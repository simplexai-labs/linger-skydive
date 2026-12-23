import ApplicationServices
import Foundation

/// Bound to one installed content filter. Rebuilding a filter can change the
/// windows of a PID even when the host has not advanced its exclusion epoch.
struct AXWindowAccess: Equatable, Sendable {
    static let unrestricted = Self()
    static let unavailable = Self(available: false)

    let generation = UUID()
    let epoch: Int64?
    private let available: Bool
    private let excludedIDs: Set<CGWindowID>
    private let excludedPIDs: Set<pid_t>
    private let owners: [CGWindowID: pid_t]
    private let affected: Set<pid_t>
    private let unresolved: Bool

    init(available: Bool = true, epoch: Int64? = nil, excludedIDs: Set<CGWindowID> = [],
         excludedPIDs: Set<pid_t> = [], owners: [CGWindowID: pid_t] = [:]) {
        self.epoch = epoch
        self.available = available
        self.excludedIDs = excludedIDs
        self.excludedPIDs = excludedPIDs
        self.owners = owners
        affected = Set(excludedIDs.compactMap { owners[$0] })
        unresolved = excludedIDs.contains { (owners[$0] ?? 0) <= 0 }
    }

    static func == (lhs: Self, rhs: Self) -> Bool { lhs.generation == rhs.generation }

    func allowsProcess(_ pid: pid_t) -> Bool {
        available && pid > 0 && !excludedPIDs.contains(pid)
    }

    func requiresWindow(for pid: pid_t) -> Bool {
        !allowsProcess(pid) || unresolved || affected.contains(pid)
    }

    func permits(pid: pid_t, windowID: CGWindowID?) -> Bool {
        guard allowsProcess(pid) else { return false }
        guard let windowID, windowID != 0 else { return !requiresWindow(for: pid) }
        guard !excludedIDs.contains(windowID) else { return false }
        return !requiresWindow(for: pid) || owners[windowID] == pid
    }

    /// Never infer a window from a title, bounding rectangle, or PID alone.
    static func windowID(of element: AXUIElement) -> CGWindowID? {
        guard DynamicSPI.shared.isEnabled() else { return nil }
        if let id = DynamicSPI.shared.windowID(for: element) { return id }
        var window: CFTypeRef?
        guard AXUIElementCopyAttributeValue(element, kAXWindowAttribute as CFString, &window) == .success,
              let window, CFGetTypeID(window) == AXUIElementGetTypeID() else { return nil }
        return DynamicSPI.shared.windowID(for: window as! AXUIElement)
    }

    func permits(_ element: AXUIElement, pid: pid_t) -> Bool {
        guard requiresWindow(for: pid) else { return true }
        return permits(pid: pid, windowID: ownedWindowID(of: element, pid: pid))
    }

    func ownedWindowID(of element: AXUIElement, pid: pid_t) -> CGWindowID? {
        var owner: pid_t = 0
        guard allowsProcess(pid), AXUIElementGetPid(element, &owner) == .success, owner == pid else { return nil }
        return Self.windowID(of: element)
    }

    // A field can be reparented between traversal and reading the selection.
    func permitsSelection<Node: Hashable>(pid: pid_t, focused: Node, scanned: Set<Node>,
                                          windowID: (Node) -> CGWindowID?) -> Bool {
        guard scanned.contains(focused) else { return false }
        return !requiresWindow(for: pid) || permits(pid: pid, windowID: windowID(focused))
    }

    /// Deduplicate focused/main windows before inspecting their contents.
    /// An affected application root would reintroduce every rejected window.
    func roots<Node: Equatable>(pid: pid_t, application: Node, focused: Node?, main: Node?,
                                windows: [Node], windowID: (Node) -> CGWindowID?) -> [Node] {
        guard allowsProcess(pid) else { return [] }
        var roots: [Node] = []
        for node in [focused, main].compactMap({ $0 }) + windows.prefix(6) {
            guard !roots.contains(node) else { continue }
            if requiresWindow(for: pid) {
                guard let id = windowID(node), id != 0 else { return [] }
                guard permits(pid: pid, windowID: id) else { continue }
            }
            roots.append(node)
        }
        if roots.isEmpty && !requiresWindow(for: pid) { roots.append(application) }
        return roots
    }

    /// A hidden window can move after the snapshot. Consult live Quartz
    /// geometry only at the input boundary. Never inspect window titles.
    func containsExcludedPoint(_ point: CGPoint) -> Bool {
        guard available, point.x.isFinite, point.y.isFinite else { return true }
        guard !excludedIDs.isEmpty else { return false }
        guard let windows = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements],
                                                      kCGNullWindowID) as? [[String: Any]] else { return true }
        return containsExcludedPoint(point, windows: windows)
    }

    func containsExcludedPoint(_ point: CGPoint, windows: [[String: Any]]) -> Bool {
        windows.contains { item in
            guard let id = (item[kCGWindowNumber as String] as? NSNumber)?.uint32Value,
                  excludedIDs.contains(id) else { return false }
            guard let bounds = item[kCGWindowBounds as String] as? NSDictionary,
                  let rect = CGRect(dictionaryRepresentation: bounds) else { return true }
            return rect.contains(point)
        }
    }
}
