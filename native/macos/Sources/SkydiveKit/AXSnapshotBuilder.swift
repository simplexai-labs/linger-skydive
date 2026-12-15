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
                bounds: node.bounds,
                actions: node.actions
            )
            result.append(entry)
            // Prepend children for depth-first traversal while bounding queue.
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
    case actionUnsupported(String)
    case axFailure(Int32)
}

public final class AXSnapshotBuilder: @unchecked Sendable {
    private let privacyPolicy: PrivacyPolicy
    private let lock = NSLock()
    private var tables: [String: (pid: pid_t, bundleID: String, elements: [Int: AXUIElement])] = [:]
    private var tableOrder: [String] = []
    private let maxCachedTables = 4

    public init(privacyPolicy: PrivacyPolicy) {
        self.privacyPolicy = privacyPolicy
    }

    public func captureFrontmostSnapshot(
        frameSeq: UInt64,
        preferredBundleID: String? = nil,
        maxElements: Int = 200
    ) -> AXSnapshotResult? {
        guard AXIsProcessTrusted() else {
            return nil
        }

        let appInfo = resolveTargetApplication(preferredBundleID: preferredBundleID)
        guard let pid = appInfo.pid, let bundleID = appInfo.bundleID else {
            return nil
        }

        if case .suppressed = privacyPolicy.evaluate(frontmostBundleID: bundleID) {
            return nil
        }

        let appElement = AXUIElementCreateApplication(pid)
        AXUIElementSetMessagingTimeout(appElement, 0.35)

        var rootElements: [AXUIElement] = []
        if let focusedWin = copyElementAttribute(appElement, kAXFocusedWindowAttribute as CFString) {
            rootElements.append(focusedWin)
        } else if let windows = copyElementArrayAttribute(appElement, kAXWindowsAttribute as CFString),
                  let first = windows.first {
            rootElements.append(first)
        } else {
            rootElements.append(appElement)
        }

        var entries: [AXElementEntry] = []
        var elementMap: [Int: AXUIElement] = [:]
        var truncated = false
        var queue: [(element: AXUIElement, depth: Int)] = rootElements.map { ($0, 0) }
        var visited = 0
        let maxVisited = 600
        let maxDepth = 14

        while !queue.isEmpty {
            if visited >= maxVisited || entries.count >= maxElements {
                truncated = true
                break
            }
            let (el, depth) = queue.removeFirst()
            visited += 1
            AXUIElementSetMessagingTimeout(el, 0.15)

            let role = copyStringAttribute(el, kAXRoleAttribute as CFString) ?? ""
            let subrole = copyStringAttribute(el, kAXSubroleAttribute as CFString)

            // Fail-closed: skip AXSecureTextField AND all descendants.
            if AXSecurityFilter.isSecureNode(role: role, subrole: subrole) {
                continue
            }

            let actions = copyActionNames(el)
            let name = bestLabel(for: el)
            let bounds = elementBounds(el)
            let rawValue: String?
            if role == "AXTextField" || role == "AXTextArea" || role == "AXStaticText" || role == "AXComboBox" || role == "AXCheckBox" {
                rawValue = copyTruncatedValue(el, maxLength: 160)
            } else {
                rawValue = nil
            }

            let isInteresting = !actions.isEmpty || !name.isEmpty || (rawValue != nil) ||
                role == "AXButton" || role == "AXTextField" || role == "AXTextArea" ||
                role == "AXCheckBox" || role == "AXRadioButton" || role == "AXPopUpButton" ||
                role == "AXMenuItem" || role == "AXLink" || role == "AXWindow"

            if isInteresting && !role.isEmpty {
                let n = entries.count + 1
                entries.append(
                    AXElementEntry(
                        n: n,
                        role: role,
                        name: name,
                        value: rawValue,
                        bounds: bounds,
                        actions: actions
                    )
                )
                elementMap[n] = el
            }

            if depth < maxDepth, let children = copyElementArrayAttribute(el, kAXChildrenAttribute as CFString) {
                for child in children.prefix(64) {
                    if queue.count + visited < maxVisited * 2 {
                        queue.append((child, depth + 1))
                    } else {
                        truncated = true
                        break
                    }
                }
            }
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

    public func performPress(tableId: String, index: Int) -> Result<Void, AXExecutionError> {
        guard AXIsProcessTrusted() else {
            return .failure(.accessibilityDenied)
        }
        guard let (pid, bundleID, element) = lookupElement(tableId: tableId, index: index) else {
            return .failure(.unknownElementRef)
        }
        if case .suppressed = privacyPolicy.evaluate(frontmostBundleID: bundleID) {
            return .failure(.protectedApp)
        }
        if isSecureElement(element) {
            return .failure(.protectedApp)
        }
        _ = pid
        AXUIElementSetMessagingTimeout(element, 0.5)
        let actions = copyActionNames(element)
        let actionToUse: CFString
        if actions.contains(kAXPressAction as String) {
            actionToUse = kAXPressAction as CFString
        } else if actions.contains(kAXConfirmAction as String) {
            actionToUse = kAXConfirmAction as CFString
        } else {
            return .failure(.actionUnsupported("AXPress"))
        }
        let err = AXUIElementPerformAction(element, actionToUse)
        return err == .success ? .success(()) : .failure(.axFailure(err.rawValue))
    }

    public func performType(tableId: String, index: Int, text: String) -> Result<Void, AXExecutionError> {
        guard AXIsProcessTrusted() else {
            return .failure(.accessibilityDenied)
        }
        guard let (_, bundleID, element) = lookupElement(tableId: tableId, index: index) else {
            return .failure(.unknownElementRef)
        }
        if case .suppressed = privacyPolicy.evaluate(frontmostBundleID: bundleID) {
            return .failure(.protectedApp)
        }
        if isSecureElement(element) {
            return .failure(.protectedApp)
        }
        AXUIElementSetMessagingTimeout(element, 0.5)
        _ = AXUIElementSetAttributeValue(element, kAXFocusedAttribute as CFString, kCFBooleanTrue)
        let err = AXUIElementSetAttributeValue(element, kAXValueAttribute as CFString, text as CFTypeRef)
        return err == .success ? .success(()) : .failure(.axFailure(err.rawValue))
    }

    public func performFocus(tableId: String, index: Int) -> Result<Void, AXExecutionError> {
        guard AXIsProcessTrusted() else {
            return .failure(.accessibilityDenied)
        }
        guard let (pid, bundleID, element) = lookupElement(tableId: tableId, index: index) else {
            return .failure(.unknownElementRef)
        }
        if case .suppressed = privacyPolicy.evaluate(frontmostBundleID: bundleID) {
            return .failure(.protectedApp)
        }
        if isSecureElement(element) {
            return .failure(.protectedApp)
        }
        if let app = NSRunningApplication(processIdentifier: pid) {
            app.activate(options: [])
        }
        AXUIElementSetMessagingTimeout(element, 0.5)
        _ = AXUIElementPerformAction(element, kAXRaiseAction as CFString)
        let err = AXUIElementSetAttributeValue(element, kAXFocusedAttribute as CFString, kCFBooleanTrue)
        if err == .success {
            return .success(())
        }
        let raiseErr = AXUIElementPerformAction(element, kAXRaiseAction as CFString)
        return raiseErr == .success ? .success(()) : .failure(.axFailure(err.rawValue))
    }

    private func storeTable(tableId: String, pid: pid_t, bundleID: String, elements: [Int: AXUIElement]) {
        lock.lock()
        defer { lock.unlock() }
        tables[tableId] = (pid, bundleID, elements)
        tableOrder.append(tableId)
        while tableOrder.count > maxCachedTables {
            let oldest = tableOrder.removeFirst()
            tables.removeValue(forKey: oldest)
        }
    }

    private func lookupElement(tableId: String, index: Int) -> (pid_t, String, AXUIElement)? {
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

    private func resolveTargetApplication(preferredBundleID: String?) -> (pid: pid_t?, bundleID: String?) {
        let work = { () -> (pid_t?, String?) in
            if let preferredBundleID, !preferredBundleID.isEmpty,
               let match = NSWorkspace.shared.runningApplications.first(where: {
                   $0.bundleIdentifier?.caseInsensitiveCompare(preferredBundleID) == .orderedSame
               }) {
                return (match.processIdentifier, match.bundleIdentifier)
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
