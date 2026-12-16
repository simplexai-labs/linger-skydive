import AppKit
import ApplicationServices
import Foundation

public struct AXRawNode: Sendable, Equatable {
    public let role: String
    public let subrole: String?
    public let name: String
    public let value: String?
    public let bounds: [Double]
    public let actions: [String]
    public let children: [AXRawNode]

    public init(
        role: String,
        subrole: String? = nil,
        name: String,
        value: String? = nil,
        bounds: [Double] = [0, 0, 0, 0],
        actions: [String] = [],
        children: [AXRawNode] = []
    ) {
        self.role = role
        self.subrole = subrole
        self.name = name
        self.value = value
        self.bounds = bounds
        self.actions = actions
        self.children = children
    }
}

public enum AXSecurityFilter {
    public static func isSecureNode(role: String, subrole: String?) -> Bool {
        if role == "AXSecureTextField" {
            return true
        }
        if subrole == "AXSecureTextField" {
            return true
        }
        return false
    }

    public static let windowExemptRoles: Set<String> = [
        "AXWindow", "AXApplication", "AXMenuBar", "AXMenuBarItem",
        "AXMenu", "AXMenuItem", "AXSheet", "AXPopover",
    ]

    /// Validates that a non-menu child element's reported Quartz frame intersects
    /// its owning window bounds so out-of-window or coordinate-corrupted custom AX
    /// elements never poison VLM element tables.
    public static func isElementBoundsConsistentWithWindow(
        elementBounds: [Double],
        windowBounds: CGRect?,
        role: String,
        tolerance: CGFloat = 16.0
    ) -> Bool {
        if windowExemptRoles.contains(role) {
            return true
        }
        guard let win = windowBounds, win.width > 0, win.height > 0 else {
            return true
        }
        guard elementBounds.count == 4,
              elementBounds.allSatisfy(\.isFinite),
              elementBounds[2] > 0,
              elementBounds[3] > 0 else {
            return true
        }
        let rect = CGRect(
            x: elementBounds[0],
            y: elementBounds[1],
            width: elementBounds[2],
            height: elementBounds[3]
        )
        let allowed = win.insetBy(dx: -tolerance, dy: -tolerance)
        guard rect.intersects(allowed) else {
            return false
        }
        let maxW = max(win.width, 100.0) * 2.5
        let maxH = max(win.height, 100.0) * 2.5
        return rect.width <= maxW && rect.height <= maxH
    }

    /// Detects vertically inverted or coordinate-misaligned custom AX child groups
    /// by comparing a sampled element's reported frame against `AXUIElementCopyElementAtPosition`.
    public static func isHitTestMisaligned(
        reportedBounds: [Double],
        hitBounds: [Double]?,
        reportedRole: String,
        hitRole: String?
    ) -> Bool {
        guard reportedBounds.count == 4,
              reportedBounds[2] > 0,
              reportedBounds[3] > 0,
              let hb = hitBounds,
              hb.count == 4,
              hb[2] > 0,
              hb[3] > 0,
              let hRole = hitRole,
              hRole == reportedRole else {
            return false
        }
        let repCenter = CGPoint(
            x: reportedBounds[0] + reportedBounds[2] / 2.0,
            y: reportedBounds[1] + reportedBounds[3] / 2.0
        )
        let hitRect = CGRect(x: hb[0], y: hb[1], width: hb[2], height: hb[3]).insetBy(dx: -8.0, dy: -8.0)
        if !hitRect.contains(repCenter) {
            return true
        }
        let hitCenterY = hb[1] + hb[3] / 2.0
        return abs(hitCenterY - Double(repCenter.y)) > max(40.0, reportedBounds[3] * 1.25)
    }

    /// Pure deterministic tree flattener used both for unit tests and to enforce
    /// identical `AXSecureTextField` fail-closed subtree stripping.
    public static func flatten(root: AXRawNode, maxElements: Int = 200) -> (entries: [AXElementEntry], truncated: Bool) {
        var result: [AXElementEntry] = []
        var truncated = false
        var stack: [AXRawNode] = [root]

        while !stack.isEmpty {
            let node = stack.removeFirst()
            if isSecureNode(role: node.role, subrole: node.subrole) {
                // Skip node AND all descendants fail-closed.
                continue
            }
            if result.count >= maxElements {
                truncated = true
                break
            }
            let n = result.count + 1
            let entry = AXElementEntry(
                n: n,
                role: node.role,
                name: node.name,
                value: node.value,
                enabled: true,
                bounds: node.bounds,
                actions: node.actions
            )
            result.append(entry)
            if !node.children.isEmpty {
                stack.insert(contentsOf: node.children, at: 0)
            }
        }
        return (result, truncated)
    }
}

public struct AXSnapshotResult: Sendable {
    public let tableId: String
    public let frameSeq: UInt64
    public let targetBundleID: String
    public let targetPID: Int32
    public let truncated: Bool
    public let elements: [AXElementEntry]

    public func contentFingerprint() -> String {
        var parts: [String] = [targetBundleID, String(targetPID)]
        parts.reserveCapacity(elements.count + 2)
        for el in elements {
            let bx = el.bounds.count >= 4 ? "\(Int(el.bounds[0].rounded())),\(Int(el.bounds[1].rounded())),\(Int(el.bounds[2].rounded())),\(Int(el.bounds[3].rounded()))" : ""
            parts.append("\(el.n)|\(el.role)|\(el.name)|\(el.value ?? "")|\(el.enabled ?? true)|\(bx)")
        }
        return parts.joined(separator: "\n")
    }

    public func toJSONObject() -> [String: JSONValue] {
        let encodedElements: [JSONValue] = elements.map { item in
            var obj: [String: JSONValue] = [
                "n": .int(Int64(item.n)),
                "role": .string(item.role),
                "name": .string(item.name),
                "bounds": .array(item.bounds.map { .double($0) }),
                "actions": .array(item.actions.map { .string($0) }),
            ]
            if let value = item.value {
                obj["value"] = .string(value)
            }
            if let enabled = item.enabled {
                obj["enabled"] = .bool(enabled)
            }
            return .object(obj)
        }
        return [
            "table_id": .string(tableId),
            "frame_seq": .int(Int64(frameSeq)),
            "target_bundle_id": .string(targetBundleID),
            "target_pid": .int(Int64(targetPID)),
            "truncated": .bool(truncated),
            "elements": .array(encodedElements),
        ]
    }
}

public enum AXExecutionError: Error, Equatable {
    case accessibilityDenied
    case protectedApp
    case unknownElementRef
    case staleTarget(String)
    case actionUnsupported(String)
    case axFailure(Int32)
}

public enum AXBackgroundActionResult: Equatable, Sendable {
    case handled(String)
    case unsupported
    case secureElement
}

public final class AXSnapshotBuilder: @unchecked Sendable {
    private static let textRoles: Set<String> = [
        "AXTextField", "AXTextArea", "AXSearchField", "AXComboBox",
    ]
    private static let pressRoles: Set<String> = [
        "AXButton", "AXCheckBox", "AXRadioButton", "AXMenuItem",
        "AXMenuButton", "AXPopUpButton", "AXLink", "AXDisclosureTriangle",
        "AXTab", "AXMenuBarItem",
    ]
    private static let valueRoles: Set<String> = [
        "AXTextField", "AXTextArea", "AXSearchField", "AXStaticText",
        "AXComboBox", "AXCheckBox", "AXRadioButton", "AXPopUpButton",
        "AXSlider", "AXIncrementor",
    ]
    private static let containerRoles: Set<String> = [
        "AXGroup", "AXScrollArea", "AXSplitGroup", "AXLayoutArea",
        "AXGenericElement", "AXApplication", "AXWindow", "AXWebArea",
    ]

    private struct StoredElement {
        let element: AXUIElement
        let role: String
        let name: String
        let bounds: [Double]
        let enabled: Bool
    }

    private struct CandidateNode {
        let element: AXUIElement
        let role: String
        let name: String
        let value: String?
        let enabled: Bool
        let bounds: [Double]
        let actions: [String]
        let actionable: Bool
    }

    private let privacyPolicy: PrivacyPolicy
    private let lock = NSLock()
    private var tables: [String: (pid: pid_t, bundleID: String, elements: [Int: StoredElement])] = [:]
    private var tableOrder: [String] = []
    private let maxCachedTables = 6
    private var lastFocusedByPID: [pid_t: AXUIElement] = [:]

    public init(privacyPolicy: PrivacyPolicy) {
        self.privacyPolicy = privacyPolicy
    }

    public func captureFrontmostSnapshot(
        frameSeq: UInt64,
        preferredBundleID: String? = nil,
        preferredPID: pid_t? = nil,
        maxElements: Int = 150
    ) -> AXSnapshotResult? {
        guard AXIsProcessTrusted() else {
            return nil
        }

        let appInfo = resolveTargetApplication(preferredBundleID: preferredBundleID, preferredPID: preferredPID)
        guard let pid = appInfo.pid, let bundleID = appInfo.bundleID else {
            return nil
        }

        if case .suppressed = privacyPolicy.evaluate(frontmostBundleID: bundleID) {
            return nil
        }

        let appElement = AXUIElementCreateApplication(pid)
        AXUIElementSetMessagingTimeout(appElement, 0.35)
        // Enable full accessibility trees on Chromium/Electron apps (no-op on native AppKit).
        _ = AXUIElementSetAttributeValue(appElement, "AXManualAccessibility" as CFString, kCFBooleanTrue)
        _ = AXUIElementSetAttributeValue(appElement, "AXEnhancedUserInterface" as CFString, kCFBooleanTrue)

        var rootElements: [AXUIElement] = []
        let appendUnique: (AXUIElement) -> Void = { candidate in
            if !rootElements.contains(where: { CFEqual($0, candidate) }) {
                rootElements.append(candidate)
            }
        }
        if let focusedWin = copyElementAttribute(appElement, kAXFocusedWindowAttribute as CFString) {
            appendUnique(focusedWin)
        }
        if let mainWin = copyElementAttribute(appElement, kAXMainWindowAttribute as CFString) {
            appendUnique(mainWin)
        }
        if let windows = copyElementArrayAttribute(appElement, kAXWindowsAttribute as CFString) {
            for w in windows.prefix(6) {
                appendUnique(w)
            }
        }
        if rootElements.isEmpty {
            rootElements.append(appElement)
        }

        var candidates: [CandidateNode] = []
        var truncated = false
        var stack: [(element: AXUIElement, depth: Int, windowBounds: CGRect?)] = rootElements.reversed().map { ($0, 0, nil) }
        var visited = 0
        let maxVisited = 3000
        let maxDepth = 18
        let maxCandidates = maxElements * 3

        while let (el, depth, inheritedWindowBounds) = stack.popLast() {
            if visited >= maxVisited || candidates.count >= maxCandidates {
                truncated = true
                break
            }
            visited += 1
            AXUIElementSetMessagingTimeout(el, 0.12)

            let role = copyStringAttribute(el, kAXRoleAttribute as CFString) ?? ""
            let subrole = copyStringAttribute(el, kAXSubroleAttribute as CFString)

            // Fail-closed: skip AXSecureTextField AND all descendants.
            if AXSecurityFilter.isSecureNode(role: role, subrole: subrole) {
                continue
            }

            let bounds = elementBounds(el)
            let hasValidBounds = bounds.count == 4 && bounds[2] > 0 && bounds[3] > 0
            let effectiveWindowBounds: CGRect?
            if role == "AXWindow" && hasValidBounds {
                effectiveWindowBounds = CGRect(x: bounds[0], y: bounds[1], width: bounds[2], height: bounds[3])
            } else {
                effectiveWindowBounds = inheritedWindowBounds
            }
            let actions = copyActionNames(el)
            let name = bestLabel(for: el)
            let enabled = copyBoolAttribute(el, kAXEnabledAttribute as CFString) ?? true
            let rawValue: String?
            if Self.valueRoles.contains(role) {
                rawValue = copyTruncatedValue(el, maxLength: 160)
            } else {
                rawValue = nil
            }

            let isActionable = Self.textRoles.contains(role) ||
                Self.pressRoles.contains(role) ||
                role == "AXCell" || role == "AXRow" ||
                (actions.contains(kAXPressAction as String) && role != "AXWindow")

            let isEmptyContainer = Self.containerRoles.contains(role) &&
                !isActionable && name.isEmpty && (rawValue == nil)

            let isInteresting = !role.isEmpty && !isEmptyContainer && (
                isActionable ||
                !name.isEmpty ||
                rawValue != nil ||
                role == "AXWindow"
            )

            let boundsConsistent = !hasValidBounds || AXSecurityFilter.isElementBoundsConsistentWithWindow(
                elementBounds: bounds,
                windowBounds: effectiveWindowBounds,
                role: role
            )

            if isInteresting && boundsConsistent && (hasValidBounds || role == "AXWindow" || isActionable) {
                candidates.append(
                    CandidateNode(
                        element: el,
                        role: role,
                        name: name,
                        value: rawValue,
                        enabled: enabled,
                        bounds: bounds,
                        actions: actions,
                        actionable: isActionable
                    )
                )
            }

            if depth < maxDepth, let children = copyElementArrayAttribute(el, kAXChildrenAttribute as CFString) {
                for child in children.prefix(96).reversed() {
                    if stack.count + visited < maxVisited * 2 {
                        stack.append((child, depth + 1, effectiveWindowBounds))
                    } else {
                        truncated = true
                        break
                    }
                }
            }
        }

        // O(1) single-probe guard: if a custom/grid child role group (>= 8 elements)
        // reports coordinates that disagree with Quartz hit-testing (e.g. legacy bottom-up
        // AppKit/OpenGL AX elements), drop that misaligned group so VLM falls back to visual pixels.
        let customGridRoles: Set<String> = [
            "AXCell", "AXLayoutItem", "AXUnknown", "AXImage", "AXGenericElement", "AXGroup",
        ]
        var roleCounts: [String: Int] = [:]
        for c in candidates where customGridRoles.contains(c.role) && c.bounds.count == 4 && c.bounds[2] > 0 && c.bounds[3] > 0 {
            roleCounts[c.role, default: 0] += 1
        }
        var misalignedRoles: Set<String> = []
        for (roleName, count) in roleCounts where count >= 8 {
            guard let sample = candidates.first(where: {
                $0.role == roleName && $0.bounds.count == 4 && $0.bounds[2] > 0 && $0.bounds[3] > 0
            }) else {
                continue
            }
            let cx = Float(sample.bounds[0] + sample.bounds[2] / 2.0)
            let cy = Float(sample.bounds[1] + sample.bounds[3] / 2.0)
            var hitRef: AXUIElement?
            if AXUIElementCopyElementAtPosition(appElement, cx, cy, &hitRef) == .success,
               let hit = hitRef,
               !CFEqual(hit, sample.element) {
                let hitRole = copyStringAttribute(hit, kAXRoleAttribute as CFString)
                let hitBounds = elementBounds(hit)
                if AXSecurityFilter.isHitTestMisaligned(
                    reportedBounds: sample.bounds,
                    hitBounds: hitBounds,
                    reportedRole: roleName,
                    hitRole: hitRole
                ) {
                    misalignedRoles.insert(roleName)
                }
            }
        }
        if !misalignedRoles.isEmpty {
            candidates.removeAll { misalignedRoles.contains($0.role) }
        }

        // Actionable + enabled controls first, then reading order (y-bucket 8pt, then x).
        candidates.sort { a, b in
            let aPriority = (a.actionable && a.enabled) ? 0 : (a.actionable ? 1 : 2)
            let bPriority = (b.actionable && b.enabled) ? 0 : (b.actionable ? 1 : 2)
            if aPriority != bPriority {
                return aPriority < bPriority
            }
            let ayBucket = Int((a.bounds[1] / 8.0).rounded(.down))
            let byBucket = Int((b.bounds[1] / 8.0).rounded(.down))
            if ayBucket != byBucket {
                return ayBucket < byBucket
            }
            return a.bounds[0] < b.bounds[0]
        }

        if candidates.count > maxElements {
            truncated = true
        }
        let selected = candidates.prefix(maxElements)
        var entries: [AXElementEntry] = []
        var elementMap: [Int: StoredElement] = [:]
        entries.reserveCapacity(selected.count)

        for (idx, item) in selected.enumerated() {
            let n = idx + 1
            entries.append(
                AXElementEntry(
                    n: n,
                    role: item.role,
                    name: item.name,
                    value: item.value,
                    enabled: item.enabled,
                    bounds: item.bounds,
                    actions: item.actions
                )
            )
            elementMap[n] = StoredElement(
                element: item.element,
                role: item.role,
                name: item.name,
                bounds: item.bounds,
                enabled: item.enabled
            )
        }

        let tableId = "ax-\(UUID().uuidString.prefix(8).lowercased())"
        storeTable(tableId: tableId, pid: pid, bundleID: bundleID, elements: elementMap)

        return AXSnapshotResult(
            tableId: tableId,
            frameSeq: frameSeq,
            targetBundleID: bundleID,
            targetPID: pid,
            truncated: truncated,
            elements: entries
        )
    }

    public func elementTargetInfo(tableId: String, index: Int) -> (pid: pid_t, bundleID: String, center: CGPoint)? {
        guard let (pid, bundleID, stored) = lookupElement(tableId: tableId, index: index) else {
            return nil
        }
        let liveBounds = elementBounds(stored.element)
        let b = (liveBounds[2] > 0 && liveBounds[3] > 0) ? liveBounds : stored.bounds
        guard b.count >= 4, b[2] > 0, b[3] > 0 else {
            return nil
        }
        return (pid, bundleID, CGPoint(x: b[0] + b[2] / 2.0, y: b[1] + b[3] / 2.0))
    }

    public func validateElementTarget(
        tableId: String,
        index: Int
    ) -> Result<(pid: pid_t, bundleID: String, role: String, center: CGPoint?), AXExecutionError> {
        guard AXIsProcessTrusted() else {
            return .failure(.accessibilityDenied)
        }
        guard let (pid, bundleID, stored) = lookupElement(tableId: tableId, index: index) else {
            return .failure(.unknownElementRef)
        }
        if case .suppressed = privacyPolicy.evaluate(frontmostBundleID: bundleID) {
            return .failure(.protectedApp)
        }
        if isSecureElement(stored.element) {
            return .failure(.protectedApp)
        }
        if let staleReason = checkStale(stored) {
            return .failure(.staleTarget(staleReason))
        }
        let liveBounds = elementBounds(stored.element)
        let b = (liveBounds[2] > 0 && liveBounds[3] > 0) ? liveBounds : stored.bounds
        let center: CGPoint? = (b.count >= 4 && b[2] > 0 && b[3] > 0)
            ? CGPoint(x: b[0] + b[2] / 2.0, y: b[1] + b[3] / 2.0)
            : nil
        return .success((pid, bundleID, stored.role, center))
    }

    public func performPress(tableId: String, index: Int) -> Result<Void, AXExecutionError> {
        guard AXIsProcessTrusted() else {
            return .failure(.accessibilityDenied)
        }
        guard let (pid, bundleID, stored) = lookupElement(tableId: tableId, index: index) else {
            return .failure(.unknownElementRef)
        }
        if case .suppressed = privacyPolicy.evaluate(frontmostBundleID: bundleID) {
            return .failure(.protectedApp)
        }
        if isSecureElement(stored.element) {
            return .failure(.protectedApp)
        }
        if let staleReason = checkStale(stored) {
            return .failure(.staleTarget(staleReason))
        }

        AXUIElementSetMessagingTimeout(stored.element, 0.5)
        if Self.textRoles.contains(stored.role) {
            let err = AXUIElementSetAttributeValue(stored.element, kAXFocusedAttribute as CFString, kCFBooleanTrue)
            if err == .success {
                lock.withLock { lastFocusedByPID[pid] = stored.element }
                return .success(())
            }
        }

        let actions = copyActionNames(stored.element)
        let actionToUse: CFString
        if actions.contains(kAXPressAction as String) {
            actionToUse = kAXPressAction as CFString
        } else if actions.contains(kAXConfirmAction as String) {
            actionToUse = kAXConfirmAction as CFString
        } else {
            return .failure(.actionUnsupported("AXPress"))
        }
        let err = AXUIElementPerformAction(stored.element, actionToUse)
        return err == .success ? .success(()) : .failure(.axFailure(err.rawValue))
    }

    public func performType(tableId: String, index: Int, text: String) -> Result<Void, AXExecutionError> {
        guard AXIsProcessTrusted() else {
            return .failure(.accessibilityDenied)
        }
        guard let (pid, bundleID, stored) = lookupElement(tableId: tableId, index: index) else {
            return .failure(.unknownElementRef)
        }
        if case .suppressed = privacyPolicy.evaluate(frontmostBundleID: bundleID) {
            return .failure(.protectedApp)
        }
        if isSecureElement(stored.element) {
            return .failure(.protectedApp)
        }
        if let staleReason = checkStale(stored) {
            return .failure(.staleTarget(staleReason))
        }
        AXUIElementSetMessagingTimeout(stored.element, 0.5)
        _ = AXUIElementSetAttributeValue(stored.element, kAXFocusedAttribute as CFString, kCFBooleanTrue)
        lock.withLock { lastFocusedByPID[pid] = stored.element }

        if insertTextIntoAXElement(stored.element, text: text) {
            return .success(())
        }
        return .failure(.actionUnsupported("AXType"))
    }

    public func performFocus(tableId: String, index: Int, activateApp: Bool = false) -> Result<Void, AXExecutionError> {
        guard AXIsProcessTrusted() else {
            return .failure(.accessibilityDenied)
        }
        guard let (pid, bundleID, stored) = lookupElement(tableId: tableId, index: index) else {
            return .failure(.unknownElementRef)
        }
        if case .suppressed = privacyPolicy.evaluate(frontmostBundleID: bundleID) {
            return .failure(.protectedApp)
        }
        if isSecureElement(stored.element) {
            return .failure(.protectedApp)
        }
        if activateApp, let app = NSRunningApplication(processIdentifier: pid) {
            app.activate(options: [])
        }
        AXUIElementSetMessagingTimeout(stored.element, 0.5)
        if activateApp {
            _ = AXUIElementPerformAction(stored.element, kAXRaiseAction as CFString)
        }
        let err = AXUIElementSetAttributeValue(stored.element, kAXFocusedAttribute as CFString, kCFBooleanTrue)
        if err == .success {
            lock.withLock { lastFocusedByPID[pid] = stored.element }
            return .success(())
        }
        return .failure(.axFailure(err.rawValue))
    }

    /// Background-mode helper: hit-test an application at a global point and
    /// press a button or focus a text field via AX without moving the real cursor.
    public func performAXClick(pid: pid_t, at point: CGPoint) -> AXBackgroundActionResult {
        guard AXIsProcessTrusted() else { return .unsupported }
        let appEl = AXUIElementCreateApplication(pid)
        AXUIElementSetMessagingTimeout(appEl, 0.35)
        guard let hit = deepestElement(in: appEl, at: point) else { return .unsupported }
        var current: AXUIElement? = hit
        for _ in 0..<5 {
            guard let el = current else { break }
            if isSecureElement(el) { return .secureElement }
            let role = copyStringAttribute(el, kAXRoleAttribute as CFString) ?? ""
            if Self.textRoles.contains(role) {
                if AXUIElementSetAttributeValue(el, kAXFocusedAttribute as CFString, kCFBooleanTrue) == .success {
                    lock.withLock { lastFocusedByPID[pid] = el }
                    return .handled("ax-focus")
                }
                return .unsupported
            }
            let actions = copyActionNames(el)
            if Self.pressRoles.contains(role) || (actions.contains(kAXPressAction as String) && role != "AXWindow") {
                if actions.contains(kAXPressAction as String),
                   AXUIElementPerformAction(el, kAXPressAction as CFString) == .success {
                    return .handled("ax-press")
                }
            }
            current = copyElementAttribute(el, kAXParentAttribute as CFString)
        }
        return .unsupported
    }

    /// Returns true if the target process's currently focused or last-focused AX element
    /// is an `AXSecureTextField` (fail-closed guard for background-mode LiveTyping where
    /// global `IsSecureEventInputEnabled()` may be false).
    public func isFocusedElementSecure(pid: pid_t) -> Bool {
        guard AXIsProcessTrusted(), pid > 0 else { return false }
        let appEl = AXUIElementCreateApplication(pid)
        AXUIElementSetMessagingTimeout(appEl, 0.25)
        if let focused = copyElementAttribute(appEl, kAXFocusedUIElementAttribute as CFString),
           isSecureElement(focused) {
            return true
        }
        if let remembered = lock.withLock({ lastFocusedByPID[pid] }),
           isSecureElement(remembered) {
            return true
        }
        return false
    }

    /// Background-mode helper: insert text into the app's focused AX text element.
    public func performAXTypeFocused(pid: pid_t, text: String) -> AXBackgroundActionResult {
        guard AXIsProcessTrusted(), !text.isEmpty else { return .unsupported }
        let appEl = AXUIElementCreateApplication(pid)
        AXUIElementSetMessagingTimeout(appEl, 0.35)
        var candidates: [AXUIElement] = []
        if let focused = copyElementAttribute(appEl, kAXFocusedUIElementAttribute as CFString) {
            candidates.append(focused)
        }
        if let remembered = lock.withLock({ lastFocusedByPID[pid] }) {
            candidates.append(remembered)
        }
        for el in candidates {
            if isSecureElement(el) { return .secureElement }
            let role = copyStringAttribute(el, kAXRoleAttribute as CFString) ?? ""
            guard Self.textRoles.contains(role) else { continue }
            if insertTextIntoAXElement(el, text: text) {
                return .handled("ax-insert")
            }
        }
        return .unsupported
    }

    /// Background-mode helper: handle Return/Escape/Cmd+A/Delete via AX when supported.
    public func performAXKeyCombo(pid: pid_t, combo: String) -> AXBackgroundActionResult {
        guard AXIsProcessTrusted() else { return .unsupported }
        let normalized = normalizeAXKeyCombo(combo)
        let appEl = AXUIElementCreateApplication(pid)
        AXUIElementSetMessagingTimeout(appEl, 0.35)
        var candidates: [AXUIElement] = []
        if let focused = copyElementAttribute(appEl, kAXFocusedUIElementAttribute as CFString) {
            candidates.append(focused)
        }
        if let remembered = lock.withLock({ lastFocusedByPID[pid] }) {
            if !candidates.contains(where: { CFEqual($0, remembered) }) {
                candidates.append(remembered)
            }
        }
        for el in candidates {
            if isSecureElement(el) { return .secureElement }
            let role = copyStringAttribute(el, kAXRoleAttribute as CFString) ?? ""
            switch normalized {
            case "return", "enter":
                let actions = copyActionNames(el)
                if actions.contains(kAXConfirmAction as String),
                   AXUIElementPerformAction(el, kAXConfirmAction as CFString) == .success {
                    return .handled("ax-confirm")
                }
            case "escape", "esc":
                let actions = copyActionNames(el)
                if actions.contains(kAXCancelAction as String),
                   AXUIElementPerformAction(el, kAXCancelAction as CFString) == .success {
                    return .handled("ax-cancel")
                }
            case "cmd+a":
                guard Self.textRoles.contains(role) else { continue }
                guard isAttributeSettable(el, kAXSelectedTextRangeAttribute as CFString) else { continue }
                let value = copyTruncatedValue(el, maxLength: 65_536) ?? ""
                var range = CFRange(location: 0, length: value.utf16.count)
                if let axRange = AXValueCreate(.cfRange, &range),
                   AXUIElementSetAttributeValue(el, kAXSelectedTextRangeAttribute as CFString, axRange) == .success {
                    return .handled("ax-select-all")
                }
            case "delete", "backspace", "forwarddelete", "del":
                guard Self.textRoles.contains(role) else { continue }
                let before = copyTruncatedValue(el, maxLength: 65_536) ?? ""
                guard !before.isEmpty else { return .handled("ax-delete") }
                if let sel = copySelectedTextRange(el), sel.length > 0 {
                    if isAttributeSettable(el, kAXSelectedTextAttribute as CFString),
                       AXUIElementSetAttributeValue(el, kAXSelectedTextAttribute as CFString, "" as CFTypeRef) == .success {
                        usleep(15_000)
                        let after = copyTruncatedValue(el, maxLength: 65_536) ?? ""
                        if after != before {
                            return .handled("ax-delete")
                        }
                    }
                    if sel.location == 0 && sel.length >= before.utf16.count,
                       isAttributeSettable(el, kAXValueAttribute as CFString),
                       AXUIElementSetAttributeValue(el, kAXValueAttribute as CFString, "" as CFTypeRef) == .success {
                        return .handled("ax-delete")
                    }
                } else if (normalized == "delete" || normalized == "backspace"),
                          let sel = copySelectedTextRange(el),
                          sel.location > 0,
                          isAttributeSettable(el, kAXSelectedTextRangeAttribute as CFString),
                          isAttributeSettable(el, kAXSelectedTextAttribute as CFString) {
                    var delRange = CFRange(location: sel.location - 1, length: 1)
                    if let axRange = AXValueCreate(.cfRange, &delRange),
                       AXUIElementSetAttributeValue(el, kAXSelectedTextRangeAttribute as CFString, axRange) == .success,
                       AXUIElementSetAttributeValue(el, kAXSelectedTextAttribute as CFString, "" as CFTypeRef) == .success {
                        return .handled("ax-delete")
                    }
                }
            default:
                return .unsupported
            }
        }
        return .unsupported
    }

    private func normalizeAXKeyCombo(_ raw: String) -> String {
        let parts = raw.split(separator: "+").map { $0.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() }
        var mods: [String] = []
        var keys: [String] = []
        for p in parts {
            if let m = ModifierTracker.normalizeModifier(p) {
                if !mods.contains(m) { mods.append(m) }
            } else if !p.isEmpty {
                keys.append(p)
            }
        }
        let order = ["cmd", "ctrl", "option", "shift", "fn"]
        mods.sort { (order.firstIndex(of: $0) ?? 99) < (order.firstIndex(of: $1) ?? 99) }
        return (mods + keys).joined(separator: "+")
    }

    private func copySelectedTextRange(_ element: AXUIElement) -> CFRange? {
        var raw: CFTypeRef?
        guard AXUIElementCopyAttributeValue(element, kAXSelectedTextRangeAttribute as CFString, &raw) == .success,
              let raw,
              CFGetTypeID(raw) == AXValueGetTypeID() else {
            return nil
        }
        let axVal = raw as! AXValue
        guard AXValueGetType(axVal) == .cfRange else { return nil }
        var range = CFRange(location: 0, length: 0)
        return AXValueGetValue(axVal, .cfRange, &range) ? range : nil
    }

    private func insertTextIntoAXElement(_ element: AXUIElement, text: String) -> Bool {
        let before = copyTruncatedValue(element, maxLength: 4096) ?? ""
        let selBefore = copySelectedTextRange(element)
        // 1. Try AXSelectedText (inserts at caret / replaces selection cleanly).
        if isAttributeSettable(element, kAXSelectedTextAttribute as CFString),
           AXUIElementSetAttributeValue(element, kAXSelectedTextAttribute as CFString, text as CFTypeRef) == .success {
            if waitForAXTextSettle(element, inserted: text, before: before, requireIncrease: false) {
                return true
            }
        }
        // 2. Fallback to AXValue (replace active selection if present, else append; handle empty "\n" sentinel).
        let nextValue: String
        let replacedSelection: Bool
        if let sel = selBefore, sel.length > 0, sel.location >= 0,
           let nsBefore = before as NSString?,
           sel.location + sel.length <= nsBefore.length {
            nextValue = nsBefore.replacingCharacters(
                in: NSRange(location: sel.location, length: sel.length),
                with: text
            )
            replacedSelection = true
        } else if (before == "\n" || before == "\r\n") && !text.hasPrefix("\n") {
            nextValue = text
            replacedSelection = false
        } else {
            nextValue = before + text
            replacedSelection = false
        }
        if isAttributeSettable(element, kAXValueAttribute as CFString),
           AXUIElementSetAttributeValue(element, kAXValueAttribute as CFString, nextValue as CFTypeRef) == .success {
            if waitForAXTextSettle(element, inserted: text, before: before, requireIncrease: !replacedSelection) {
                return true
            }
        }
        return false
    }

    private func waitForAXTextSettle(
        _ element: AXUIElement,
        inserted: String,
        before: String,
        requireIncrease: Bool
    ) -> Bool {
        let normInserted = normalizeText(inserted)
        guard !normInserted.isEmpty else { return true }
        let normBefore = normalizeText(before)
        let maxPolls = 18 // 180ms total
        for attempt in 0...maxPolls {
            let after = normalizeText(copyTruncatedValue(element, maxLength: 4096) ?? "")
            if after != normBefore && after.contains(normInserted) {
                if !requireIncrease || !normBefore.contains(normInserted) {
                    return true
                }
                if countOccurrences(of: normInserted, in: after) > countOccurrences(of: normInserted, in: normBefore) {
                    return true
                }
            }
            if attempt < maxPolls {
                usleep(10_000)
            }
        }
        return false
    }

    private func normalizeText(_ s: String) -> String {
        s.replacingOccurrences(of: "\r\n", with: "\n")
            .replacingOccurrences(of: "\r", with: "\n")
            .replacingOccurrences(of: "\u{00A0}", with: " ")
    }

    private func countOccurrences(of needle: String, in haystack: String) -> Int {
        guard !needle.isEmpty else { return 0 }
        var count = 0
        var idx = haystack.startIndex
        while let range = haystack.range(of: needle, range: idx..<haystack.endIndex) {
            count += 1
            idx = range.upperBound
        }
        return count
    }

    private func deepestElement(in appEl: AXUIElement, at point: CGPoint) -> AXUIElement? {
        var hitRef: AXUIElement?
        if AXUIElementCopyElementAtPosition(appEl, Float(point.x), Float(point.y), &hitRef) == .success,
           let hit = hitRef {
            let role = copyStringAttribute(hit, kAXRoleAttribute as CFString) ?? ""
            if !Self.containerRoles.contains(role) {
                let b = elementBounds(hit)
                if b[2] > 0 && b[3] > 0 {
                    let rect = CGRect(x: b[0], y: b[1], width: b[2], height: b[3])
                    if rect.contains(point) {
                        return hit
                    }
                }
            }
        }

        // Refine via bounded DFS over windows for inactive/background apps.
        var roots: [AXUIElement] = []
        if let wins = copyElementArrayAttribute(appEl, kAXWindowsAttribute as CFString) {
            roots.append(contentsOf: wins)
        }
        if let main = copyElementAttribute(appEl, kAXMainWindowAttribute as CFString),
           !roots.contains(where: { CFEqual($0, main) }) {
            roots.append(main)
        }
        var best: (AXUIElement, Double)?
        var stack = roots
        var seen = 0
        while let node = stack.popLast(), seen < 2000 {
            seen += 1
            let b = elementBounds(node)
            guard b[2] > 0, b[3] > 0 else { continue }
            let rect = CGRect(x: b[0], y: b[1], width: b[2], height: b[3])
            guard rect.contains(point) else { continue }
            let area = b[2] * b[3]
            if best == nil || area <= best!.1 {
                best = (node, area)
            }
            if let children = copyElementArrayAttribute(node, kAXChildrenAttribute as CFString) {
                stack.append(contentsOf: children)
            }
        }
        return best?.0
    }

    private func checkStale(_ stored: StoredElement) -> String? {
        let liveRole = copyStringAttribute(stored.element, kAXRoleAttribute as CFString) ?? ""
        if liveRole.isEmpty {
            return "element_gone"
        }
        if liveRole != stored.role {
            return "role_changed"
        }
        let liveBounds = elementBounds(stored.element)
        if stored.bounds[2] > 0 && stored.bounds[3] > 0 && liveBounds[2] > 0 && liveBounds[3] > 0 {
            let oldCx = stored.bounds[0] + stored.bounds[2] / 2.0
            let oldCy = stored.bounds[1] + stored.bounds[3] / 2.0
            let newCx = liveBounds[0] + liveBounds[2] / 2.0
            let newCy = liveBounds[1] + liveBounds[3] / 2.0
            if hypot(newCx - oldCx, newCy - oldCy) > 16.0 {
                return "element_moved"
            }
        }
        return nil
    }

    private func storeTable(tableId: String, pid: pid_t, bundleID: String, elements: [Int: StoredElement]) {
        lock.lock()
        defer { lock.unlock() }
        tables[tableId] = (pid, bundleID, elements)
        tableOrder.append(tableId)
        while tableOrder.count > maxCachedTables {
            let oldest = tableOrder.removeFirst()
            tables.removeValue(forKey: oldest)
        }
    }

    private func lookupElement(tableId: String, index: Int) -> (pid_t, String, StoredElement)? {
        lock.lock()
        defer { lock.unlock() }
        let resolvedId = (tableId == "latest" ? tableOrder.last : tableId) ?? tableId
        guard let table = tables[resolvedId], let el = table.elements[index] else {
            return nil
        }
        return (table.pid, table.bundleID, el)
    }

    private func isSecureElement(_ element: AXUIElement) -> Bool {
        let role = copyStringAttribute(element, kAXRoleAttribute as CFString) ?? ""
        let subrole = copyStringAttribute(element, kAXSubroleAttribute as CFString)
        return AXSecurityFilter.isSecureNode(role: role, subrole: subrole)
    }

    private func resolveTargetApplication(
        preferredBundleID: String?,
        preferredPID: pid_t?
    ) -> (pid: pid_t?, bundleID: String?) {
        let work = { () -> (pid_t?, String?) in
            if let preferredPID, preferredPID > 0,
               let match = NSRunningApplication(processIdentifier: preferredPID),
               !match.isTerminated {
                return (match.processIdentifier, match.bundleIdentifier ?? match.localizedName ?? "pid-\(preferredPID)")
            }
            if let preferredBundleID, !preferredBundleID.isEmpty,
               let match = NSWorkspace.shared.runningApplications.first(where: {
                   $0.bundleIdentifier?.caseInsensitiveCompare(preferredBundleID) == .orderedSame ||
                   $0.localizedName?.caseInsensitiveCompare(preferredBundleID) == .orderedSame
               }) {
                return (match.processIdentifier, match.bundleIdentifier ?? match.localizedName)
            }
            let front = NSWorkspace.shared.frontmostApplication
            return (front?.processIdentifier, front?.bundleIdentifier)
        }
        if Thread.isMainThread {
            return work()
        }
        var res: (pid_t?, String?) = (nil, nil)
        DispatchQueue.main.sync {
            res = work()
        }
        return res
    }

    private func isAttributeSettable(_ element: AXUIElement, _ attr: CFString) -> Bool {
        var settable = DarwinBoolean(false)
        return AXUIElementIsAttributeSettable(element, attr, &settable) == .success && settable.boolValue
    }

    private func copyBoolAttribute(_ element: AXUIElement, _ attr: CFString) -> Bool? {
        var raw: CFTypeRef?
        guard AXUIElementCopyAttributeValue(element, attr, &raw) == .success,
              let val = raw as? Bool else {
            return nil
        }
        return val
    }

    private func copyStringAttribute(_ element: AXUIElement, _ attr: CFString) -> String? {
        var raw: CFTypeRef?
        guard AXUIElementCopyAttributeValue(element, attr, &raw) == .success,
              let value = raw as? String else {
            return nil
        }
        return value
    }

    private func copyTruncatedValue(_ element: AXUIElement, maxLength: Int) -> String? {
        var raw: CFTypeRef?
        guard AXUIElementCopyAttributeValue(element, kAXValueAttribute as CFString, &raw) == .success else {
            return nil
        }
        let str: String?
        if let s = raw as? String {
            str = s
        } else if let n = raw as? NSNumber {
            str = n.stringValue
        } else {
            str = nil
        }
        guard let str, !str.isEmpty else { return nil }
        if str.count <= maxLength {
            return str
        }
        return String(str.prefix(maxLength))
    }

    private func copyElementAttribute(_ element: AXUIElement, _ attr: CFString) -> AXUIElement? {
        var raw: CFTypeRef?
        guard AXUIElementCopyAttributeValue(element, attr, &raw) == .success,
              let raw else {
            return nil
        }
        if CFGetTypeID(raw) == AXUIElementGetTypeID() {
            return (raw as! AXUIElement)
        }
        return nil
    }

    private func copyElementArrayAttribute(_ element: AXUIElement, _ attr: CFString) -> [AXUIElement]? {
        var raw: CFTypeRef?
        guard AXUIElementCopyAttributeValue(element, attr, &raw) == .success,
              let arr = raw as? [AXUIElement] else {
            return nil
        }
        return arr
    }

    private func copyActionNames(_ element: AXUIElement) -> [String] {
        var raw: CFArray?
        guard AXUIElementCopyActionNames(element, &raw) == .success,
              let actions = raw as? [String] else {
            return []
        }
        return actions
    }

    private func bestLabel(for element: AXUIElement) -> String {
        for attr in [
            kAXTitleAttribute as CFString,
            kAXDescriptionAttribute as CFString,
            kAXPlaceholderValueAttribute as CFString,
            kAXIdentifierAttribute as CFString,
        ] {
            if let s = copyStringAttribute(element, attr), !s.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                return String(s.prefix(120))
            }
        }
        return ""
    }

    private func elementBounds(_ element: AXUIElement) -> [Double] {
        var posRef: CFTypeRef?
        var sizeRef: CFTypeRef?
        var pt = CGPoint.zero
        var sz = CGSize.zero
        if AXUIElementCopyAttributeValue(element, kAXPositionAttribute as CFString, &posRef) == .success,
           let posRef, CFGetTypeID(posRef) == AXValueGetTypeID() {
            _ = AXValueGetValue(posRef as! AXValue, .cgPoint, &pt)
        }
        if AXUIElementCopyAttributeValue(element, kAXSizeAttribute as CFString, &sizeRef) == .success,
           let sizeRef, CFGetTypeID(sizeRef) == AXValueGetTypeID() {
            _ = AXValueGetValue(sizeRef as! AXValue, .cgSize, &sz)
        }
        return [Double(pt.x), Double(pt.y), Double(sz.width), Double(sz.height)]
    }
}

private extension NSLock {
    func withLock<T>(_ body: () -> T) -> T {
        lock()
        defer { unlock() }
        return body()
    }
}
