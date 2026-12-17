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

/// Access is serialized by the coordinator's state lock. A slow scan may finish
/// while more frames of the same app arrive, but it cannot cross a target change.
struct AXObservationQueue {
    struct Target: Equatable {
        let bundleID: String
        let pid: pid_t
        let background: Bool
    }

    struct Request: Equatable {
        let frameSeq: UInt64
        let captureMs: Double
        let target: Target
        let generation: UInt64
    }

    private var generation: UInt64 = 0
    private var earliestCaptureMs: Double = 0
    private var latest: Request?
    private var published: AXSnapshotResult?

    mutating func reset(after timeMs: Double = 0) {
        generation &+= 1
        earliestCaptureMs = timeMs
        latest = nil
        published = nil
    }

    mutating func didAct(at timeMs: Double) {
        guard timeMs > (latest?.captureMs ?? earliestCaptureMs) else { return }
        reset(after: timeMs)
    }

    mutating func enqueue(frameSeq: UInt64, captureMs: Double, target: Target) -> Request? {
        guard captureMs >= earliestCaptureMs else { return nil }
        if let previous = latest {
            guard frameSeq > previous.frameSeq, captureMs >= previous.captureMs else { return nil }
            if previous.target != target {
                reset(after: captureMs)
            }
        }
        let request = Request(
            frameSeq: frameSeq,
            captureMs: captureMs,
            target: target,
            generation: generation
        )
        latest = request
        return request
    }

    func rescan(frameSeq: UInt64) -> Request? {
        guard let latest, latest.frameSeq == frameSeq, !latest.target.background else { return nil }
        return latest
    }

    func shouldScan(_ request: Request) -> Bool {
        request == latest
    }

    mutating func accept(_ snapshot: AXSnapshotResult, for request: Request, force: Bool = false) -> Bool {
        guard request.generation == generation,
              request.frameSeq == snapshot.frameSeq,
              request.target.bundleID == snapshot.targetBundleID,
              request.target.pid == snapshot.targetPID else { return false }
        if let published {
            // The browser can update its controls after painting. A fresh scan
            // may replace the table only on the still-current observation.
            let refresh = force && request == latest && snapshot.tableId != published.tableId
            guard snapshot.frameSeq > published.frameSeq ||
                  (snapshot.frameSeq == published.frameSeq && refresh) else { return false }
            if !force && published.targetPID == snapshot.targetPID && published.truncated == snapshot.truncated &&
                published.elements == snapshot.elements {
                return false
            }
        }
        published = snapshot
        return true
    }
}

public enum AXExecutionError: Error, Equatable, Sendable {
    case cancelled
    case effectUnknown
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
    case failed(AXExecutionError)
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
        let identifier: String?
        let role: String
        let name: String
        let bounds: [Double]
    }

    private struct CandidateNode {
        let element: AXUIElement
        let identifier: String?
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
    private var planningTableID: String?
    private let maxCachedTables = 6
    private var lastFocusedByPID: [pid_t: AXUIElement] = [:]

    public init(privacyPolicy: PrivacyPolicy) {
        self.privacyPolicy = privacyPolicy
    }

    public func captureFrontmostSnapshot(
        frameSeq: UInt64,
        preferredBundleID: String? = nil,
        preferredPID: pid_t? = nil,
        maxElements: Int = 150,
        shouldPublish: (AXSnapshotResult) -> Bool = { _ in true }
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

        // A window-only walk can leave Chromium's web area dormant. Read the
        // application role first so its renderer can publish page controls.
        _ = copyStringAttribute(appElement, kAXRoleAttribute as CFString)
        // WebKit exposes only the window decorations until the first focus
        // query. Discard the reference and never read the field's contents.
        _ = copyElementAttribute(appElement, kAXFocusedUIElementAttribute as CFString)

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

            let identity = attributes(of: el, [kAXRoleAttribute, kAXSubroleAttribute])
            guard let role = identity[0] as? String else { continue }
            let subrole = identity[1] as? String

            // Fail-closed: skip AXSecureTextField AND all descendants.
            if AXSecurityFilter.isSecureNode(role: role, subrole: subrole) {
                continue
            }

            // Batch cross-process reads only after ruling out secure nodes.
            var keys = [kAXPositionAttribute, kAXSizeAttribute, kAXTitleAttribute,
                        kAXDescriptionAttribute, kAXPlaceholderValueAttribute, kAXIdentifierAttribute,
                        kAXEnabledAttribute, kAXChildrenAttribute]
            if Self.valueRoles.contains(role) { keys.append(kAXValueAttribute) }
            let props = attributes(of: el, keys)
            let bounds = Self.bounds(position: props[0], size: props[1])
            let hasValidBounds = bounds.count == 4 && bounds[2] > 0 && bounds[3] > 0
            let effectiveWindowBounds: CGRect?
            if role == "AXWindow" && hasValidBounds {
                effectiveWindowBounds = CGRect(x: bounds[0], y: bounds[1], width: bounds[2], height: bounds[3])
            } else {
                effectiveWindowBounds = inheritedWindowBounds
            }
            let actions = copyActionNames(el)
            let name = Self.elementName(props[2...5])
            let enabled = props[6] as? Bool ?? true
            let rawValue = props.count > 8 ? Self.truncatedValue(props[8], maxLength: 160) : nil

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
                        identifier: props[5] as? String,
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

            if depth < maxDepth, let children = props[7] as? [AXUIElement] {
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
                identifier: item.identifier,
                role: item.role,
                name: item.name,
                bounds: item.bounds
            )
        }

        let tableId = "ax-\(UUID().uuidString.prefix(8).lowercased())"
        let result = AXSnapshotResult(
            tableId: tableId,
            frameSeq: frameSeq,
            targetBundleID: bundleID,
            targetPID: pid,
            truncated: truncated,
            elements: entries
        )
        // Foreground focus can change during a large AX walk. Never publish its
        // handles under a different app, or evict a table the host still uses
        // for a duplicate observation that will never leave the companion.
        let current = resolveTargetApplication(preferredBundleID: preferredBundleID, preferredPID: preferredPID)
        guard current.pid == pid, current.bundleID == bundleID,
              privacyPolicy.evaluate(frontmostBundleID: bundleID) == .allowed,
              shouldPublish(result) else { return nil }
        storeTable(tableId: tableId, pid: pid, bundleID: bundleID, elements: elementMap)
        return result
    }

    func ownsElement(tableId: String, index: Int, pid: pid_t) -> Bool {
        // The mutable "latest" alias cannot identify an element in a captured frame.
        tableId != "latest" && lookupElement(tableId: tableId, index: index)?.0 == pid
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

    private struct ValidatedElement {
        let pid: pid_t
        let bundleID: String
        let stored: StoredElement
        let center: CGPoint?
    }

    private static func elementName(_ attributes: ArraySlice<CFTypeRef?>) -> String {
        let label = attributes.compactMap { $0 as? String }.first {
            !$0.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        }
        return String((label ?? "").prefix(120))
    }

    private func validatedElement(tableId: String, index: Int) -> Result<ValidatedElement, AXExecutionError> {
        guard AXIsProcessTrusted() else { return .failure(.accessibilityDenied) }
        guard let (pid, bundleID, stored) = lookupElement(tableId: tableId, index: index) else {
            return .failure(.unknownElementRef)
        }
        if case .suppressed = privacyPolicy.evaluate(frontmostBundleID: bundleID) {
            return .failure(.protectedApp)
        }
        let identity = attributes(of: stored.element, [kAXRoleAttribute, kAXSubroleAttribute])
        guard let role = identity[0] as? String, !role.isEmpty else {
            return .failure(.staleTarget("element_gone"))
        }
        if AXSecurityFilter.isSecureNode(role: role, subrole: identity[1] as? String) {
            return .failure(.protectedApp)
        }
        guard role == stored.role else { return .failure(.staleTarget("role_changed")) }
        // Virtualized lists can reuse the same handle at the same position for a different action.
        let live = attributes(of: stored.element, [kAXPositionAttribute, kAXSizeAttribute, kAXTitleAttribute,
                                                  kAXDescriptionAttribute, kAXPlaceholderValueAttribute,
                                                  kAXIdentifierAttribute, kAXEnabledAttribute])
        let bounds = Self.bounds(position: live[0], size: live[1])
        if let reason = Self.staleReason(
            role: role, name: stored.name, bounds: stored.bounds,
            liveName: Self.elementName(live[2...5]), liveBounds: bounds, enabled: live[6] as? Bool,
            identifier: stored.identifier, liveIdentifier: live[5] as? String
        ) {
            return .failure(.staleTarget(reason))
        }
        let center = (bounds[2] > 0 && bounds[3] > 0)
            ? CGPoint(x: bounds[0] + bounds[2] / 2, y: bounds[1] + bounds[3] / 2)
            : nil
        return .success(ValidatedElement(pid: pid, bundleID: bundleID, stored: stored, center: center))
    }

    // Reading a button name alone cannot verify the changing cue above it.
    // The cue and the actual control must still belong to the pinned table.
    func validatesChoice(_ ref: ElementRef, at point: CGPoint) -> Bool {
        guard let cueIndex = ref.cueIndex else { return true }
        guard case .success(let cue) = validatedElement(tableId: ref.tableId, index: cueIndex),
              cue.stored.role == "AXHeading" || cue.stored.role == "AXStaticText",
              case .success(let button) = validatedElement(tableId: ref.tableId, index: ref.index),
              button.pid == cue.pid, button.stored.role == "AXButton" else { return false }
        let app = AXUIElementCreateApplication(button.pid)
        AXUIElementSetMessagingTimeout(app, 0.12)
        var hit: AXUIElement?
        guard AXUIElementCopyElementAtPosition(app, Float(point.x), Float(point.y), &hit) == .success else {
            return false
        }
        // A button's text can be the deepest child under the pointer.
        for _ in 0..<5 {
            guard let item = hit else { return false }
            if CFEqual(item, button.stored.element) { return true }
            guard let role = copyStringAttribute(item, kAXRoleAttribute as CFString),
                  !Self.pressRoles.contains(role) else { return false }
            hit = copyElementAttribute(item, kAXParentAttribute as CFString)
        }
        return false
    }

    public func validateElementTarget(
        tableId: String,
        index: Int
    ) -> Result<(pid: pid_t, bundleID: String, role: String, center: CGPoint?), AXExecutionError> {
        validatedElement(tableId: tableId, index: index).map {
            ($0.pid, $0.bundleID, $0.stored.role, $0.center)
        }
    }

    public func performPress(
        tableId: String, index: Int, canAct: () -> Bool = { true }
    ) -> Result<Void, AXExecutionError> {
        let target: ValidatedElement
        switch validatedElement(tableId: tableId, index: index) {
        case .success(let checked): target = checked
        case .failure(let error): return .failure(error)
        }
        let pid = target.pid
        let stored = target.stored
        AXUIElementSetMessagingTimeout(stored.element, 0.5)
        guard canAct() else { return .failure(.cancelled) }
        if Self.textRoles.contains(stored.role) {
            let err = AXUIElementSetAttributeValue(stored.element, kAXFocusedAttribute as CFString, kCFBooleanTrue)
            if err == .cannotComplete { return .failure(.effectUnknown) }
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
        guard canAct() else { return .failure(.cancelled) }
        let err = AXUIElementPerformAction(stored.element, actionToUse)
        if err == .cannotComplete { return .failure(.effectUnknown) }
        return err == .success ? .success(()) : .failure(.axFailure(err.rawValue))
    }

    static func typeTargetError(role: String, canSetSelectedText: @autoclosure () -> Bool) -> AXExecutionError? {
        // A writable AXValue alone also describes switches and sliders.
        if textRoles.contains(role) || (!pressRoles.contains(role) && canSetSelectedText()) { return nil }
        return .staleTarget("not_text_input")
    }

    func isFocusedTextTarget(tableId: String, index: Int) -> Bool {
        guard let (pid, _, stored) = lookupElement(tableId: tableId, index: index) else { return false }
        let app = AXUIElementCreateApplication(pid)
        AXUIElementSetMessagingTimeout(app, 0.35)
        guard let focused = copyElementAttribute(app, kAXFocusedUIElementAttribute as CFString),
              CFEqual(focused, stored.element), !isSecureElement(focused),
              copyStringAttribute(focused, kAXRoleAttribute as CFString) == stored.role else { return false }
        return Self.typeTargetError(
            role: stored.role, canSetSelectedText: isAttributeSettable(focused, kAXSelectedTextAttribute as CFString)
        ) == nil
    }

    public func performType(
        tableId: String, index: Int, text: String, canAct: () -> Bool = { true }
    ) -> Result<Void, AXExecutionError> {
        let target: ValidatedElement
        switch validatedElement(tableId: tableId, index: index) {
        case .success(let checked): target = checked
        case .failure(let error): return .failure(error)
        }
        let pid = target.pid
        let stored = target.stored
        AXUIElementSetMessagingTimeout(stored.element, 0.5)
        if let error = Self.typeTargetError(
            role: stored.role, canSetSelectedText: isAttributeSettable(stored.element, kAXSelectedTextAttribute as CFString)
        ) { return .failure(error) }
        guard canAct() else { return .failure(.cancelled) }
        let focus = AXUIElementSetAttributeValue(stored.element, kAXFocusedAttribute as CFString, kCFBooleanTrue)
        if focus == .cannotComplete { return .failure(.effectUnknown) }
        guard canAct() else { return .failure(.cancelled) }
        if focus == .success { lock.withLock { lastFocusedByPID[pid] = stored.element } }
        return insertTextIntoAXElement(stored.element, role: stored.role, text: text, canAct: canAct)
    }

    public func performFocus(
        tableId: String, index: Int, activateApp: Bool = false, canAct: () -> Bool = { true }
    ) -> Result<Void, AXExecutionError> {
        let target: ValidatedElement
        switch validatedElement(tableId: tableId, index: index) {
        case .success(let checked): target = checked
        case .failure(let error): return .failure(error)
        }
        let pid = target.pid
        let stored = target.stored
        guard canAct() else { return .failure(.cancelled) }
        if activateApp, let app = NSRunningApplication(processIdentifier: pid) {
            app.activate(options: [])
        }
        AXUIElementSetMessagingTimeout(stored.element, 0.5)
        if activateApp {
            guard canAct() else { return .failure(.cancelled) }
            _ = AXUIElementPerformAction(stored.element, kAXRaiseAction as CFString)
        }
        guard canAct() else { return .failure(.cancelled) }
        let err = AXUIElementSetAttributeValue(stored.element, kAXFocusedAttribute as CFString, kCFBooleanTrue)
        if err == .success {
            lock.withLock { lastFocusedByPID[pid] = stored.element }
            return .success(())
        }
        return .failure(.axFailure(err.rawValue))
    }

    /// Background-mode helper: hit-test an application at a global point and
    /// press a button or focus a text field via AX without moving the real cursor.
    public func performAXClick(
        pid: pid_t, at point: CGPoint, canAct: () -> Bool = { true }
    ) -> AXBackgroundActionResult {
        guard AXIsProcessTrusted() else { return .unsupported }
        let appEl = AXUIElementCreateApplication(pid)
        AXUIElementSetMessagingTimeout(appEl, 0.35)
        guard let hit = deepestElement(in: appEl, at: point, canAct: canAct) else { return .unsupported }
        var current: AXUIElement? = hit
        for _ in 0..<5 {
            guard canAct() else { return .failed(.cancelled) }
            guard let el = current else { break }
            if isSecureElement(el) { return .secureElement }
            let role = copyStringAttribute(el, kAXRoleAttribute as CFString) ?? ""
            if Self.textRoles.contains(role) {
                guard canAct() else { return .failed(.cancelled) }
                let focus = AXUIElementSetAttributeValue(el, kAXFocusedAttribute as CFString, kCFBooleanTrue)
                if focus == .cannotComplete { return .failed(.effectUnknown) }
                if focus == .success {
                    lock.withLock { lastFocusedByPID[pid] = el }
                    return .handled("ax-focus")
                }
                return .unsupported
            }
            let actions = copyActionNames(el)
            if actions.contains(kAXPressAction as String), role != "AXWindow" {
                guard canAct() else { return .failed(.cancelled) }
                let result = AXUIElementPerformAction(el, kAXPressAction as CFString)
                if result == .success { return .handled("ax-press") }
                if result == .cannotComplete { return .failed(.effectUnknown) }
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
    public func performAXTypeFocused(
        pid: pid_t, text: String, canAct: () -> Bool = { true }
    ) -> AXBackgroundActionResult {
        guard AXIsProcessTrusted(), !text.isEmpty else { return .unsupported }
        let appEl = AXUIElementCreateApplication(pid)
        AXUIElementSetMessagingTimeout(appEl, 0.35)
        var candidates: [AXUIElement] = []
        if let focused = copyElementAttribute(appEl, kAXFocusedUIElementAttribute as CFString) {
            candidates.append(focused)
        }
        if let remembered = lock.withLock({ lastFocusedByPID[pid] }),
           !candidates.contains(where: { CFEqual($0, remembered) }) {
            candidates.append(remembered)
        }
        for el in candidates {
            guard canAct() else { return .failed(.cancelled) }
            if isSecureElement(el) { return .secureElement }
            let role = copyStringAttribute(el, kAXRoleAttribute as CFString) ?? ""
            guard Self.textRoles.contains(role) else { continue }
            switch insertTextIntoAXElement(el, role: role, text: text, canAct: canAct) {
            case .success: return .handled("ax-insert")
            case .failure(.actionUnsupported): return .unsupported
            case .failure(let error): return .failed(error)
            }
        }
        return .unsupported
    }

    // The app can apply a mutation before its reply times out. Only a
    // definitive failure permits trying another target or posting a key.
    static func keyActionResult(_ result: AXError, via: String) -> AXBackgroundActionResult? {
        switch result {
        case .success: return .handled(via)
        case .cannotComplete: return .failed(.effectUnknown)
        default: return nil
        }
    }

    /// Background-mode helper: handle Return/Escape/Cmd+A/Delete via AX when supported.
    public func performAXKeyCombo(
        pid: pid_t, combo: String, canAct: () -> Bool = { true }
    ) -> AXBackgroundActionResult {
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
            guard canAct() else { return .failed(.cancelled) }
            if isSecureElement(el) { return .secureElement }
            let role = copyStringAttribute(el, kAXRoleAttribute as CFString) ?? ""
            switch normalized {
            case "return", "enter", "escape", "esc":
                let confirm = normalized == "return" || normalized == "enter"
                let action = confirm ? kAXConfirmAction : kAXCancelAction
                guard copyActionNames(el).contains(action) else { continue }
                guard canAct() else { return .failed(.cancelled) }
                let result = AXUIElementPerformAction(el, action as CFString)
                if let outcome = Self.keyActionResult(result, via: confirm ? "ax-confirm" : "ax-cancel") { return outcome }
            case "cmd+a":
                guard Self.textRoles.contains(role) else { continue }
                guard isAttributeSettable(el, kAXSelectedTextRangeAttribute as CFString) else { continue }
                guard let value = copyStringAttribute(el, kAXValueAttribute as CFString) else { return .unsupported }
                var range = CFRange(location: 0, length: value.utf16.count)
                guard canAct() else { return .failed(.cancelled) }
                if let axRange = AXValueCreate(.cfRange, &range) {
                    let result = AXUIElementSetAttributeValue(el, kAXSelectedTextRangeAttribute as CFString, axRange)
                    if let outcome = Self.keyActionResult(result, via: "ax-select-all") { return outcome }
                }
            case "delete", "backspace", "forwarddelete", "del":
                guard Self.textRoles.contains(role) else { continue }
                guard let before = copyStringAttribute(el, kAXValueAttribute as CFString) else { return .unsupported }
                guard !before.isEmpty else { return .handled("ax-delete") }
                if let sel = copySelectedTextRange(el), sel.length > 0 {
                    if isAttributeSettable(el, kAXSelectedTextAttribute as CFString) {
                        guard canAct() else { return .failed(.cancelled) }
                        let result = AXUIElementSetAttributeValue(el, kAXSelectedTextAttribute as CFString, "" as CFTypeRef)
                        if let outcome = Self.keyActionResult(result, via: "ax-delete") { return outcome }
                    }
                    if sel.location == 0 && sel.length == before.utf16.count,
                       isAttributeSettable(el, kAXValueAttribute as CFString) {
                        guard canAct() else { return .failed(.cancelled) }
                        let result = AXUIElementSetAttributeValue(el, kAXValueAttribute as CFString, "" as CFTypeRef)
                        if let outcome = Self.keyActionResult(result, via: "ax-delete") { return outcome }
                    }
                } else if (normalized == "delete" || normalized == "backspace"),
                          let sel = copySelectedTextRange(el),
                          sel.location > 0,
                          isAttributeSettable(el, kAXSelectedTextRangeAttribute as CFString),
                          isAttributeSettable(el, kAXSelectedTextAttribute as CFString) {
                    var delRange = CFRange(location: sel.location - 1, length: 1)
                    guard canAct() else { return .failed(.cancelled) }
                    if let axRange = AXValueCreate(.cfRange, &delRange) {
                        let selected = AXUIElementSetAttributeValue(el, kAXSelectedTextRangeAttribute as CFString, axRange)
                        if selected == .cannotComplete { return .failed(.effectUnknown) }
                        guard selected == .success else { continue }
                        guard canAct() else { return .failed(.cancelled) }
                        let result = AXUIElementSetAttributeValue(el, kAXSelectedTextAttribute as CFString, "" as CFTypeRef)
                        if let outcome = Self.keyActionResult(result, via: "ax-delete") { return outcome }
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

    private func insertTextIntoAXElement(
        _ element: AXUIElement, role: String, text: String, canAct: () -> Bool
    ) -> Result<Void, AXExecutionError> {
        Self.insertText(
            text, singleLine: role == "AXTextField" || role == "AXSearchField", canAct: canAct,
            isSettable: { isAttributeSettable(element, $0 as CFString) },
            value: { copyStringAttribute(element, kAXValueAttribute as CFString) },
            selection: { copySelectedTextRange(element) },
            write: { AXUIElementSetAttributeValue(element, $0 as CFString, $1 as CFString) }
        )
    }

    static func insertText(
        _ text: String, singleLine: Bool = false, canAct: () -> Bool, isSettable: (String) -> Bool,
        value: () -> String?, selection: () -> CFRange?, write: (String, String) -> AXError
    ) -> Result<Void, AXExecutionError> {
        // Some single-line web fields report success for AXSelectedText
        // without editing the value. Preserve rich-text formatting elsewhere.
        guard canAct() else { return .failure(.cancelled) }
        if !singleLine && isSettable(kAXSelectedTextAttribute) {
            guard canAct() else { return .failure(.cancelled) }
            let result = write(kAXSelectedTextAttribute, text)
            if result == .success { return .success(()) }
            if result == .cannotComplete { return .failure(.effectUnknown) }
        }

        // AXValue replaces the entire field. Never rebuild it from a display
        // preview, a failed read or a range outside the complete UTF-16 value.
        guard canAct() else { return .failure(.cancelled) }
        guard isSettable(kAXValueAttribute), let before = value() else {
            return .failure(.actionUnsupported("AXType"))
        }
        guard canAct() else { return .failure(.cancelled) }
        let selected = selection()
        let next: String
        if (before == "\n" || before == "\r\n") && !text.hasPrefix("\n") {
            next = text
        } else if let selected {
            let length = before.utf16.count
            guard selected.location >= 0, selected.location <= length,
                  selected.length >= 0, selected.length <= length - selected.location,
                  let range = Range(NSRange(location: selected.location, length: selected.length), in: before) else {
                return .failure(.staleTarget("selection_changed"))
            }
            next = before.replacingCharacters(in: range, with: text)
        } else {
            if singleLine && !before.isEmpty { return .failure(.actionUnsupported("AXType")) }
            next = before + text
        }
        guard canAct() else { return .failure(.cancelled) }
        if singleLine, value() != before { return .failure(.staleTarget("field_changed")) }
        guard canAct() else { return .failure(.cancelled) }
        switch write(kAXValueAttribute, next) {
        case .success:
            guard singleLine else { return .success(()) }
            // Read back, never reinsert. A slow or silent provider must not
            // release a dependent submit action or trigger a second write.
            for delay in [0, 12_000, 24_000, 48_000] {
                if delay > 0 { usleep(useconds_t(delay)) }
                guard canAct() else { return .failure(.cancelled) }
                let observed = value()
                guard canAct() else { return .failure(.cancelled) }
                if observed == next { return .success(()) }
                if observed != nil && observed != before { break }
            }
            return .failure(.effectUnknown)
        case .cannotComplete: return .failure(.effectUnknown)
        default: return .failure(.actionUnsupported("AXType"))
        }
    }

    private func deepestElement(in appEl: AXUIElement, at point: CGPoint, canAct: () -> Bool) -> AXUIElement? {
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

        guard canAct() else { return nil }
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
            guard canAct() else { return nil }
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

    static func staleReason(
        role: String, name: String, bounds: [Double],
        liveName: String, liveBounds: [Double], enabled: Bool?,
        identifier: String? = nil, liveIdentifier: String? = nil
    ) -> String? {
        if enabled == false { return "element_disabled" }
        if identifier != liveIdentifier { return "identity_changed" }
        if name != liveName && (pressRoles.contains(role) || role == "AXRow" || role == "AXCell" ||
                                role == "AXHeading" || role == "AXStaticText") {
            return "action_changed"
        }
        guard bounds[2] > 0 && bounds[3] > 0 else { return nil }
        guard liveBounds[2] > 0 && liveBounds[3] > 0 else { return "element_hidden" }
        let dx = liveBounds[0] - bounds[0] + (liveBounds[2] - bounds[2]) / 2
        let dy = liveBounds[1] - bounds[1] + (liveBounds[3] - bounds[3]) / 2
        return hypot(dx, dy) > 16 ? "element_moved" : nil
    }

    func retainPlanningTable(_ tableID: String?) {
        lock.withLock { planningTableID = tableID }
    }

    func clearTables() {
        lock.withLock {
            planningTableID = nil
            tables.removeAll()
            tableOrder.removeAll()
            lastFocusedByPID.removeAll()
        }
    }

    private func storeTable(tableId: String, pid: pid_t, bundleID: String, elements: [Int: StoredElement]) {
        lock.lock()
        defer { lock.unlock() }
        tables[tableId] = (pid, bundleID, elements)
        tableOrder.append(tableId)
        while tableOrder.count > maxCachedTables {
            // A clock or animation can churn through the cache during a single
            // model call. Keep that step's handles inside the same fixed budget.
            let oldest = tableOrder.remove(at: tableOrder.first == planningTableID ? 1 : 0)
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

    private func attributes(of element: AXUIElement, _ names: [String]) -> [CFTypeRef?] {
        var result: CFArray?
        if AXUIElementCopyMultipleAttributeValues(element, names as CFArray, [], &result) == .success,
           let values = result as? [AnyObject], values.count == names.count {
            return values
        }
        // Some accessibility providers support only single attribute queries.
        return names.map { name in
            var value: CFTypeRef?
            return AXUIElementCopyAttributeValue(element, name as CFString, &value) == .success ? value : nil
        }
    }

    private func copyStringAttribute(_ element: AXUIElement, _ attr: CFString) -> String? {
        var raw: CFTypeRef?
        guard AXUIElementCopyAttributeValue(element, attr, &raw) == .success,
              let value = raw as? String else {
            return nil
        }
        return value
    }

    private static func truncatedValue(_ raw: CFTypeRef?, maxLength: Int) -> String? {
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

    private func elementBounds(_ element: AXUIElement) -> [Double] {
        let geometry = attributes(of: element, [kAXPositionAttribute, kAXSizeAttribute])
        return Self.bounds(position: geometry[0], size: geometry[1])
    }

    private static func bounds(position: CFTypeRef?, size: CFTypeRef?) -> [Double] {
        var pt = CGPoint.zero
        var sz = CGSize.zero
        if let position, CFGetTypeID(position) == AXValueGetTypeID() {
            _ = AXValueGetValue(position as! AXValue, .cgPoint, &pt)
        }
        if let size, CFGetTypeID(size) == AXValueGetTypeID() {
            _ = AXValueGetValue(size as! AXValue, .cgSize, &sz)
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
