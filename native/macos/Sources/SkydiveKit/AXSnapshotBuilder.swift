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
    // Compact labels without changing the native handle used to revalidate a command.
    let sourceIndex: Int?
    let enabled: Bool
    let link: String?

    public init(
        role: String,
        subrole: String? = nil,
        name: String,
        value: String? = nil,
        bounds: [Double] = [0, 0, 0, 0],
        actions: [String] = [],
        children: [AXRawNode] = [],
        sourceIndex: Int? = nil, enabled: Bool = true, link: String? = nil
    ) {
        self.role = role
        self.subrole = subrole
        self.name = name
        self.value = value
        self.bounds = bounds
        self.actions = actions
        self.children = children
        self.sourceIndex = sourceIndex
        self.enabled = enabled
        self.link = link
    }

    fileprivate func replacing(name: String? = nil, children: [AXRawNode]? = nil, redact: Bool = false) -> Self {
        Self(role: role, subrole: subrole, name: name ?? self.name, value: redact ? nil : value,
             bounds: bounds, actions: actions, children: children ?? self.children, sourceIndex: sourceIndex,
             enabled: enabled, link: redact ? nil : link)
    }
}

public enum AXSecurityFilter {
    public static func isSecureNode(role: String, subrole: String?) -> Bool {
        if role == "AXSecureTextField" || role == "NSSecureTextField" {
            return true
        }
        if subrole == "AXSecureTextField" || subrole == "NSSecureTextField" {
            return true
        }
        return false
    }

    /// Structural high-entropy token detector (language-agnostic, zero keyword lists)
    /// for sensitive-row value redaction (P0.5). Flags unspaced >= 24-char strings
    /// mixing multiple character classes (e.g., API keys, bearer tokens, JWTs).
    public static func isHighEntropyToken(_ value: String) -> Bool {
        let trimmed = value.trimmingCharacters(in: .whitespacesAndNewlines)
        guard trimmed.count >= 24 else { return false }
        if trimmed.contains(where: { $0.isWhitespace }) { return false }
        var hasLower = false
        var hasUpper = false
        var hasDigit = false
        var hasSymbol = false
        for scalar in trimmed.unicodeScalars {
            if scalar.value >= 97 && scalar.value <= 122 { hasLower = true }
            else if scalar.value >= 65 && scalar.value <= 90 { hasUpper = true }
            else if scalar.value >= 48 && scalar.value <= 57 { hasDigit = true }
            else if scalar.value >= 33 && scalar.value <= 126 { hasSymbol = true }
        }
        let classes = (hasLower ? 1 : 0) + (hasUpper ? 1 : 0) + (hasDigit ? 1 : 0) + (hasSymbol ? 1 : 0)
        // Require digits plus at least one other class (or 3+ classes) so plain long URLs/words pass.
        if trimmed.hasPrefix("http://") || trimmed.hasPrefix("https://") {
            return false
        }
        return (hasDigit && classes >= 2) || classes >= 3
    }

    /// Redacts sensitive value strings by structure: any sibling inside a row/group
    /// containing an `AXSecureTextField` OR any high-entropy token shape (P0.5).
    public static func sanitizeValue(_ value: String?, inSensitiveRow: Bool) -> String? {
        guard let value, !value.isEmpty else { return nil }
        if inSensitiveRow || isHighEntropyToken(value) {
            return nil
        }
        return value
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

/// 9-step deterministic semantic AX tree compactor (Pillar 2 + P0.5).
/// Runs strictly AFTER stripping `AXSecureTextField` subtrees fail-closed and
/// applies structural sensitive-row value redaction.
public enum AXTreeCompactor {
    private static let selectableRoles: Set<String> = [
        "AXButton", "AXCheckBox", "AXRadioButton", "AXMenuItem",
        "AXPopUpButton", "AXLink", "AXTab", "AXRow", "AXCell",
    ]
    private static let inputRoles: Set<String> = [
        "AXTextField", "AXTextArea", "AXSearchField", "AXComboBox",
        "AXPopUpButton", "AXCheckBox", "AXRadioButton", "AXSlider",
    ]
    private static let genericContainerRoles: Set<String> = [
        "AXGroup", "AXGenericElement", "AXLayoutArea", "AXSplitGroup",
    ]

    public static func compact(root: AXRawNode) -> AXRawNode? {
        // Step 0 (Fail-closed security): strip AXSecureTextField subtrees and redact sibling values in sensitive rows.
        guard let stripped = stripSecureAndRedactRows(root) else { return nil }
        // Step 1: associateTitleUIElements (bind left/top AXStaticText label onto unnamed input controls).
        let step1 = associateTitleLabels(stripped)
        // Step 2: flattenIntoSelectableAncestor (collapse Button > Group > StaticText into one selectable node).
        let step2 = flattenSelectableAncestors(step1)
        // Step 3 & 4: pruneNonDescriptiveSubtrees & pruneEmptyDisabledElements.
        guard let step4 = pruneEmptySubtrees(step2) else { return nil }
        // Step 5 & 6: mergeSingleItemGroups & flattenRedundantHierarchy.
        let step6 = collapseRedundantContainers(step4)
        // Step 7, 8 & 9: flattenRepetitiveStaticText, flattenLinksIntoMarkdownText, mergeTextOnlySiblings.
        return mergeTextAndLinks(step6)
    }

    private static func subtreeHasSecureNode(_ node: AXRawNode, recurseAllDescendants: Bool) -> Bool {
        for child in node.children {
            if AXSecurityFilter.isSecureNode(role: child.role, subrole: child.subrole) {
                return true
            }
            if recurseAllDescendants && subtreeHasSecureNode(child, recurseAllDescendants: true) {
                return true
            }
        }
        return false
    }

    private static func stripSecureAndRedactRows(_ node: AXRawNode, inherited: Bool = false) -> AXRawNode? {
        guard !AXSecurityFilter.isSecureNode(role: node.role, subrole: node.subrole) else { return nil }
        let container = node.role == "AXRow" || node.role == "AXCell" || node.role == "AXGroup"
        let sensitive = inherited || subtreeHasSecureNode(node, recurseAllDescendants: container)
        let children = node.children.compactMap { stripSecureAndRedactRows($0, inherited: sensitive) }
        let hideName = (sensitive && node.role == "AXStaticText") || AXSecurityFilter.isHighEntropyToken(node.name)
        return node.replacing(name: hideName ? "" : node.name, children: children,
                              redact: sensitive || AXSecurityFilter.sanitizeValue(node.value, inSensitiveRow: false) == nil && node.value != nil)
    }

    private static func associateTitleLabels(_ node: AXRawNode) -> AXRawNode {
        var out: [AXRawNode] = []
        for child in node.children.map(associateTitleLabels) {
            if inputRoles.contains(child.role), child.name.isEmpty,
               let title = out.last, title.role == "AXStaticText", title.actions.isEmpty,
               let label = [title.name, title.value ?? ""].first(where: { !$0.isEmpty }) {
                out.removeLast()
                out.append(child.replacing(name: label))
            } else {
                out.append(child)
            }
        }
        return node.replacing(children: out)
    }

    private static func containsControl(_ node: AXRawNode) -> Bool {
        selectableRoles.contains(node.role) || inputRoles.contains(node.role) ||
            node.actions.contains("AXPress") || node.children.contains(where: containsControl)
    }

    private static func flattenSelectableAncestors(_ node: AXRawNode) -> AXRawNode {
        let kids = node.children.map(flattenSelectableAncestors)
        guard selectableRoles.contains(node.role), !kids.isEmpty, !kids.contains(where: containsControl) else {
            return node.replacing(children: kids)
        }
        // A link can expose a short visible title and a separate description.
        // Keep a real passive title leaf only when it adds an exact label.
        // Do not manufacture a prefix or expand duplicate caption nodes.
        if node.role == "AXLink", var title = kids.first {
            func passive(_ item: AXRawNode) -> Bool {
                item.actions.allSatisfy { $0 == "AXScrollToVisible" || $0 == "AXShowMenu" }
            }
            while title.role == "AXGroup", title.children.count == 1, passive(title) {
                title = title.children[0]
            }
            let text = (title.name.isEmpty ? title.value ?? "" : title.name)
                .trimmingCharacters(in: .whitespacesAndNewlines)
            if title.role == "AXStaticText", title.sourceIndex != nil, passive(title), !text.isEmpty,
               node.name.hasPrefix(text), node.name.dropFirst(text.count).first?.isWhitespace == true {
                return node.replacing(children: [title.replacing(name: text)])
            }
        }
        let name = node.name.isEmpty ? collectText(in: kids).joined(separator: " ") : node.name
        return node.replacing(name: String(name.prefix(120)), children: [])
    }

    private static func collectText(in nodes: [AXRawNode]) -> [String] {
        var parts: [String] = []
        for n in nodes {
            let label = n.name.isEmpty ? (n.value ?? "") : n.name
            if !label.isEmpty { parts.append(label) }
            parts.append(contentsOf: collectText(in: n.children))
        }
        return parts
    }

    private static func pruneEmptySubtrees(_ node: AXRawNode) -> AXRawNode? {
        let kids = node.children.compactMap(pruneEmptySubtrees)
        let hasValidGeometry = node.bounds.count >= 4 && node.bounds[2] > 0 && node.bounds[3] > 0
        if kids.isEmpty && !hasValidGeometry && node.role != "AXWindow" && node.role != "AXApplication" && node.role != "AXMenuItem" {
            return nil
        }
        let empty = node.name.isEmpty && node.value == nil
        if kids.isEmpty && empty && (!node.enabled || (genericContainerRoles.contains(node.role) && node.actions.isEmpty)) {
            return nil
        }
        return node.replacing(children: kids)
    }

    private static func isWrapper(_ node: AXRawNode) -> Bool {
        genericContainerRoles.contains(node.role) && node.name.isEmpty && node.value == nil && node.actions.isEmpty
    }

    private static func collapseRedundantContainers(_ node: AXRawNode) -> AXRawNode {
        let kids = node.children.map(collapseRedundantContainers)
        if isWrapper(node), kids.count == 1 { return kids[0] }
        return node.replacing(children: kids.flatMap { isWrapper($0) ? $0.children : [$0] })
    }

    private static func mergeTextAndLinks(_ node: AXRawNode) -> AXRawNode {
        let kids = node.children.map(mergeTextAndLinks)
        if node.role == "AXLink", let link = node.link, !node.name.isEmpty {
            // Preserve the AXLink handle. Do not disclose query parameters or URL credentials.
            if let url = URL(string: link), let scheme = url.scheme?.lowercased(), ["https", "http"].contains(scheme),
               let host = url.host, url.user == nil, url.password == nil {
                let label = node.name.replacingOccurrences(of: "]", with: #"\]"#)
                return node.replacing(name: String("[\(label)](\(scheme)://\(host))".prefix(160)), children: kids)
            }
        }
        guard kids.count >= 2 else { return node.replacing(children: kids) }
        var merged: [AXRawNode] = []
        var textRun: [AXRawNode] = []
        let flushRun = {
            guard !textRun.isEmpty else { return }
            if textRun.count == 1 {
                merged.append(textRun[0])
            } else {
                var deduped: [String] = []
                for item in textRun {
                    let piece = item.name.isEmpty ? (item.value ?? "") : item.name
                    if !piece.isEmpty && deduped.last != piece {
                        deduped.append(piece)
                    }
                }
                let combined = String(deduped.joined(separator: " ").prefix(160))
                merged.append(textRun[0].replacing(name: combined, redact: true))
            }
            textRun.removeAll()
        }
        for child in kids {
            if child.role == "AXStaticText" && child.children.isEmpty && child.actions.isEmpty {
                // A merged label keeps only the first handle. Distinct text
                // frames must stay addressable for pointing and annotation.
                if let first = textRun.first, first.bounds != child.bounds { flushRun() }
                textRun.append(child)
            } else {
                flushRun()
                merged.append(child)
            }
        }
        flushRun()
        return node.replacing(children: merged)
    }
}

/// Stable monotonic element ID mapper across an `ax_delta` chain (P0.3).
/// Surviving elements keep their exact `n`, newly appearing elements get fresh
/// increasing `n`, and removed `n` values are NEVER reused before the next keyframe.
public struct AXStableIDMapper: Sendable {
    public private(set) var chainId: String = ""
    public private(set) var pid: pid_t = 0
    public private(set) var nextID: Int = 1
    public private(set) var deltaCount: Int = 0
    // The AX hash is a bucket hint only. Distinct provider handles can have
    // the same hash, role and identifier. Keep only the last scan's handles.
    private struct Entry: @unchecked Sendable {
        let element: AXUIElement?
        let id: Int

        func matches(_ other: AXUIElement?) -> Bool {
            guard let element, let other else { return element == nil && other == nil }
            return CFEqual(element, other)
        }
    }
    private var entries: [String: [Entry]] = [:]

    public static let maxConsecutiveDeltas = 8

    public init() {}

    public mutating func beginKeyframe(pid: pid_t) -> String {
        self.pid = pid
        self.chainId = "chain-\(UUID().uuidString.prefix(8).lowercased())"
        self.nextID = 1
        self.deltaCount = 0
        self.entries.removeAll()
        return chainId
    }

    public mutating func assignIDs(
        pid: pid_t,
        identityKeys: [String],
        elements: [AXUIElement]? = nil,
        forceKeyframe: Bool = false
    ) -> (chainId: String, isKeyframe: Bool, ids: [Int]) {
        precondition(elements == nil || elements?.count == identityKeys.count)
        let shouldKeyframe = forceKeyframe ||
            chainId.isEmpty ||
            self.pid != pid ||
            deltaCount >= Self.maxConsecutiveDeltas
        let isKeyframe: Bool
        if shouldKeyframe {
            _ = beginKeyframe(pid: pid)
            isKeyframe = true
        } else {
            deltaCount += 1
            isKeyframe = false
        }

        var assigned: [Int] = []
        assigned.reserveCapacity(identityKeys.count)
        var live: [String: [Entry]] = [:]
        for (offset, key) in identityKeys.enumerated() {
            let element = elements?[offset]
            let id: Int
            if let match = entries[key]?.firstIndex(where: { $0.matches(element) }) {
                id = entries[key, default: []].remove(at: match).id
            } else {
                id = nextID
                nextID += 1
            }
            assigned.append(id)
            live[key, default: []].append(Entry(element: element, id: id))
        }
        entries = live
        return (chainId, isKeyframe, assigned)
    }
}

/// A search hit can only prioritize a branch already present in AXChildren.
/// Walk its ancestors normally so secure siblings and dialog scope still apply.
enum AXTraversal {
    static let maxDepth = 18
    static let width = 96
    static let maxHits = 24

    static func children<Node: Hashable>(
        of root: Node, nodes: [Node], depth: Int,
        query: () -> [Node]?, checkedParent: (Node) -> Node?
    ) -> (nodes: [Node], truncated: Bool) {
        guard depth < maxDepth else { return ([], !nodes.isEmpty) }
        guard nodes.count > width else { return (nodes, false) }
        let fallback = (Array(nodes.prefix(width)), true)
        guard nodes.count <= 512, let hits = query(), !hits.isEmpty, hits.count <= maxHits,
              Set(hits).count == hits.count, Set(nodes).count == nodes.count else { return fallback }

        var parents: [Node: Node] = [:]
        var priority: Set<Node> = []
        for hit in hits {
            var current = hit
            var path: Set<Node> = []
            while true {
                guard current != root, path.insert(current).inserted, depth + path.count <= maxDepth else {
                    return fallback
                }
                let parent: Node
                if let known = parents[current] {
                    parent = known
                } else {
                    guard parents.count < width, let next = checkedParent(current) else { return fallback }
                    parents[current] = next
                    parent = next
                }
                if parent == root {
                    guard nodes.contains(current) else { return fallback }
                    priority.insert(current)
                    break
                }
                current = parent
            }
        }
        // Preserve every branch the original walk would have inspected. The
        // existing total visit/candidate budgets still bound the entire scan.
        let ordered = nodes.filter(priority.contains) + fallback.0.filter { !priority.contains($0) }
        return (ordered, ordered.count < nodes.count)
    }
}

// Only an in-flight native link action can supply a navigation receipt.
// The address never enters the table or the wire. Use an ephemeral comparison
// key bound to this process, and decline ambiguous destinations.
struct AXLinkArrival: Sendable {
    let ref: ElementRef
    let pid: pid_t
    let expires: TimeInterval
    private let destination: Int

    private static func key(_ url: URL) -> Int? {
        guard let parts = URLComponents(url: url, resolvingAgainstBaseURL: false),
              let scheme = parts.scheme?.lowercased(), ["http", "https"].contains(scheme),
              let host = parts.host, !host.isEmpty, parts.user == nil, parts.password == nil,
              parts.query == nil, parts.fragment == nil else { return nil }
        var digest = Hasher()
        digest.combine(scheme)
        digest.combine(host.lowercased())
        digest.combine(parts.port)
        // A directory request can acquire one terminal slash. Preserve
        // percent escapes, path case, port and every intermediate segment.
        let path = parts.percentEncodedPath
        let directory = path.count > 1 && path.hasSuffix("/") && !path.hasSuffix("//")
        digest.combine(directory ? String(path.dropLast()) : path)
        return digest.finalize()
    }

    init?(ref: ElementRef, pid: pid_t, from: URL, to: URL, now: TimeInterval) {
        guard let current = Self.key(from), let expected = Self.key(to), current != expected else { return nil }
        self.ref = ref
        self.pid = pid
        self.expires = now + 4
        self.destination = expected
    }

    func matches(_ document: URL, pid: pid_t, now: TimeInterval) -> Bool {
        self.pid == pid && now < expires && Self.key(document) == destination
    }
}

public struct AXSnapshotResult: Sendable {
    public let tableId: String
    public let frameSeq: UInt64
    public let targetBundleID: String
    public let targetPID: Int32
    public let truncated: Bool
    public let elements: [AXElementEntry]
    public let arrivedFrom: ElementRef?
    public let chainId: String?
    public let isKeyframe: Bool?
    public let selectedText: String?

    public init(
        tableId: String,
        frameSeq: UInt64,
        targetBundleID: String,
        targetPID: Int32,
        truncated: Bool,
        elements: [AXElementEntry],
        arrivedFrom: ElementRef? = nil,
        chainId: String? = nil,
        isKeyframe: Bool? = nil,
        selectedText: String? = nil
    ) {
        self.tableId = tableId
        self.frameSeq = frameSeq
        self.targetBundleID = targetBundleID
        self.targetPID = targetPID
        self.truncated = truncated
        self.arrivedFrom = arrivedFrom
        self.elements = elements
        self.chainId = chainId
        self.isKeyframe = isKeyframe
        self.selectedText = selectedText
    }

    public func contentFingerprint() -> String {
        var parts: [String] = [targetBundleID, String(targetPID)]
        parts.reserveCapacity(elements.count + 2)
        for el in elements {
            let bx = el.bounds.count >= 4 ? "\(Int(el.bounds[0].rounded())),\(Int(el.bounds[1].rounded())),\(Int(el.bounds[2].rounded())),\(Int(el.bounds[3].rounded()))" : ""
            parts.append("\(el.n)|\(el.role)|\(el.name)|\(el.value ?? "")|\(el.enabled ?? true)|\(bx)|\(el.isSelectableRow == true)|\(el.isFocusedEditable == true)")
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
            if let axIdentifier = item.axIdentifier, !axIdentifier.isEmpty {
                obj["ax_identifier"] = .string(axIdentifier)
            }
            if let windowId = item.windowId {
                obj["window_id"] = .int(Int64(windowId))
            }
            if let parent = item.parentN { obj["parent_n"] = .int(Int64(parent)) }
            if let group = item.selectionGroup { obj["selection_group"] = .int(Int64(group)) }
            if let isDefault = item.isDefault, isDefault {
                obj["is_default"] = .bool(true)
            }
            if let isCancel = item.isCancel, isCancel {
                obj["is_cancel"] = .bool(true)
            }
            if let inDialog = item.inDialog, inDialog {
                obj["in_dialog"] = .bool(true)
            }
            if let shortcut = item.shortcut, !shortcut.isEmpty {
                obj["shortcut"] = .string(shortcut)
            }
            if let x = item.scrollX { obj["scroll_x"] = .double(x) }
            if let y = item.scrollY { obj["scroll_y"] = .double(y) }
            if item.isSelectableRow == true { obj["is_selectable_row"] = .bool(true) }
            if item.isFocusedEditable == true { obj["is_focused_editable"] = .bool(true) }
            return .object(obj)
        }
        var out: [String: JSONValue] = [
            "table_id": .string(tableId),
            "frame_seq": .int(Int64(frameSeq)),
            "target_bundle_id": .string(targetBundleID),
            "target_pid": .int(Int64(targetPID)),
            "truncated": .bool(truncated),
            "elements": .array(encodedElements),
        ]
        if let ref = arrivedFrom {
            out["arrived_from"] = .object(["table_id": .string(ref.tableId), "index": .int(Int64(ref.index))])
        }
        if let chainId {
            out["chain_id"] = .string(chainId)
        }
        if let isKeyframe {
            out["is_keyframe"] = .bool(isKeyframe)
        }
        if let selectedText, !selectedText.isEmpty {
            out["selected_text"] = .string(selectedText)
        }
        return out
    }
}

/// Access is serialized by the coordinator's state lock. A slow scan may finish
/// while more frames of the same app arrive, but it cannot cross a target change.
struct AXObservationQueue {
    struct Target: Equatable {
        let bundleID: String
        let pid: pid_t
        let background: Bool
        var windowAccess: AXWindowAccess = .unrestricted
    }

    struct Request: Equatable {
        let frameSeq: UInt64
        let captureMs: Double
        let target: Target
        let generation: UInt64
    }

    private var generation: UInt64 = 0
    private var earliestCaptureMs: Double = 0
    private(set) var latest: Request?
    private(set) var revision: UInt64 = 0
    private(set) var dirty = false
    private var notifiedFrame: UInt64?
    private(set) var lastScanMs: Double = 0

    // Retain the approved capture anchor. An event racing a tree walk
    // invalidates that walk even when no new video frame has arrived.
    mutating func invalidate(pid: pid_t) -> Request? {
        guard let current = latest, !current.target.background, current.target.pid == pid else { return nil }
        generation &+= 1
        latest = Request(frameSeq: current.frameSeq, captureMs: current.captureMs,
                         target: current.target, generation: generation)
        let notify = !dirty || notifiedFrame != current.frameSeq
        notifiedFrame = current.frameSeq
        dirty = true
        return notify ? latest : nil
    }

    mutating func beginScan(at now: Double) -> Request? {
        guard let latest else { return nil }
        lastScanMs = now
        return latest
    }
    private var published: AXSnapshotResult?

    mutating func reset(after timeMs: Double = 0) {
        generation &+= 1
        dirty = false
        notifiedFrame = nil
        lastScanMs = 0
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

    mutating func rescan(frameSeq: UInt64) -> Request? {
        guard let latest, latest.frameSeq == frameSeq, !latest.target.background else { return nil }
        // Always notify if an event retires this explicit request, even if
        // its anchor had an earlier invalidation. Preserve dirty for accept().
        notifiedFrame = nil
        return latest
    }

    func shouldScan(_ request: Request) -> Bool {
        request == latest
    }

    func canPublish(_ snapshot: AXSnapshotResult, for request: Request) -> Bool {
        generation == request.generation && snapshot.tableId == published?.tableId
    }

    // Only the original table owns native handles. A duplicate scan can attest
    // geometry for scrolling without publishing a new table or any AX text.
    func unchangedMessage(for request: Request, table: AXSnapshotResult) -> [String: JSONValue]? {
        guard request == latest, canPublish(table, for: request), !request.target.background,
              !table.truncated, table.frameSeq < request.frameSeq,
              table.elements.contains(where: { $0.role == "AXScrollArea" || $0.role == "AXWebArea" })
        else { return nil }
        return ["table_id": .string(table.tableId), "table_frame_seq": .int(Int64(table.frameSeq)),
                "frame_seq": .int(Int64(request.frameSeq)), "target_pid": .int(Int64(table.targetPID)),
                "target_bundle_id": .string(table.targetBundleID)]
    }

    mutating func accept(_ snapshot: AXSnapshotResult, for request: Request, force: Bool = false,
                         recheck: Bool = false,
                         onDuplicate: (AXSnapshotResult) -> Void = { _ in }) -> Bool {
        guard request.generation == generation,
              request.frameSeq == snapshot.frameSeq,
              request.target.bundleID == snapshot.targetBundleID,
              request.target.pid == snapshot.targetPID else { return false }
        let changed = published.map {
            $0.targetPID != snapshot.targetPID || $0.truncated != snapshot.truncated ||
                $0.arrivedFrom != snapshot.arrivedFrom || $0.selectedText != snapshot.selectedText ||
                $0.elements != snapshot.elements
        } ?? true
        if let published {
            // The browser can update its controls after painting. A fresh scan
            // may replace the table only on the still-current observation.
            if recheck && !changed && !force && !dirty && request == latest && snapshot.frameSeq == published.frameSeq {
                onDuplicate(published)
                return false
            }
            let refresh = (force || dirty || (recheck && changed)) && request == latest && snapshot.tableId != published.tableId
            guard snapshot.frameSeq > published.frameSeq ||
                  (snapshot.frameSeq == published.frameSeq && refresh) else { return false }
            if !force && !dirty && !changed {
                // Re-publish a newly scanned, current toolbar table even if
                // its state did not change. Never re-stamp the old handles.
                guard request == latest, !request.target.background, !snapshot.truncated,
                      snapshot.elements.contains(where: { $0.selectionGroup != nil }) else {
                    if request == latest { onDuplicate(published) }
                    return false
                }
            }
        }
        if changed { revision &+= 1 }
        dirty = false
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

/// Tracks Chromium/Electron accessibility enablement attributes that Skydive
/// itself flipped from non-true to `true`, and restores ONLY those attributes
/// back to `false` once observation stops or targets switch. External screen
/// readers (e.g. VoiceOver) that already had an attribute set to `true` are
/// never disabled.
final class AXAttributeLifecycle: @unchecked Sendable {
    static let trackedAttributes: [String] = [
        "AXManualAccessibility",
        "AXEnhancedUserInterface",
    ]

    enum ReadResult: Equatable, Sendable {
        case value(Bool)
        case unset
        case unsupported
        case transientError
    }

    typealias ReadBoolOp = @Sendable (_ pid: pid_t, _ app: AXUIElement, _ attribute: String) -> ReadResult
    typealias WriteBoolOp = @Sendable (_ pid: pid_t, _ app: AXUIElement, _ attribute: String, _ value: Bool) -> AXError

    private let lock = NSLock()
    private var activatedByPID: [pid_t: Set<String>] = [:]
    private let readBool: ReadBoolOp
    private let writeBool: WriteBoolOp

    init(
        readBool: @escaping ReadBoolOp = { pid, app, attr in
            AXAttributeLifecycle.liveReadBool(pid: pid, app: app, attribute: attr)
        },
        writeBool: @escaping WriteBoolOp = { pid, app, attr, value in
            AXAttributeLifecycle.liveWriteBool(pid: pid, app: app, attribute: attr, value: value)
        }
    ) {
        self.readBool = readBool
        self.writeBool = writeBool
    }

    private static func liveReadBool(pid _: pid_t, app: AXUIElement, attribute: String) -> ReadResult {
        var ref: CFTypeRef?
        let status = AXUIElementCopyAttributeValue(app, attribute as CFString, &ref)
        switch status {
        case .success:
            if let num = ref as? NSNumber {
                return .value(num.boolValue)
            }
            return .unset
        case .noValue:
            return .unset
        case .attributeUnsupported:
            // Electron's custom `AXManualAccessibility` may reject reads while accepting writes;
            // native AppKit apps legitimately reject `AXEnhancedUserInterface` as unsupported.
            return attribute == "AXManualAccessibility" ? .unset : .unsupported
        default:
            // On transient IPC timeout/cannotComplete, fail safe: never assume false
            // or claim ownership over an attribute VoiceOver may already have enabled.
            return .transientError
        }
    }

    private static func liveWriteBool(pid _: pid_t, app: AXUIElement, attribute: String, value: Bool) -> AXError {
        AXUIElementSetAttributeValue(
            app,
            attribute as CFString,
            value ? kCFBooleanTrue : kCFBooleanFalse
        )
    }

    func activateIfNeeded(pid: pid_t, appElement: AXUIElement) {
        guard pid > 0 else { return }
        let alreadyManaged = lock.withLock { activatedByPID[pid] }
        if alreadyManaged != nil {
            return
        }
        var flipped: Set<String> = []
        var sawTransientError = false
        for attr in Self.trackedAttributes {
            let current = readBool(pid, appElement, attr)
            switch current {
            case .value(true), .unsupported:
                // Already enabled by external assistive technology (e.g. VoiceOver) or
                // legitimately unsupported by this app: never write.
                continue
            case .transientError:
                // Unknown prior state due to IPC error/timeout: never claim ownership or later disable.
                sawTransientError = true
                continue
            case .value(false), .unset:
                let status = writeBool(pid, appElement, attr, true)
                // Chromium/Electron frequently return `.notImplemented` (-25208) even
                // while applying `AXEnhancedUserInterface` / `AXManualAccessibility`.
                if status == .success || status == .notImplemented || readBool(pid, appElement, attr) == .value(true) {
                    flipped.insert(attr)
                }
            }
        }
        lock.withLock {
            if !flipped.isEmpty {
                activatedByPID[pid, default: []].formUnion(flipped)
            } else if !sawTransientError && activatedByPID[pid] == nil {
                // Cache empty set only when reads succeeded cleanly so a transient
                // timeout does not permanently suppress activation on later scans.
                activatedByPID[pid] = []
            }
        }
    }

    func restoreAll(exceptPID: pid_t?) {
        let toRestore: [(pid_t, Set<String>)] = lock.withLock {
            var entries: [(pid_t, Set<String>)] = []
            for (pid, attrs) in activatedByPID where pid != exceptPID {
                if !attrs.isEmpty {
                    entries.append((pid, attrs))
                }
                activatedByPID.removeValue(forKey: pid)
            }
            return entries
        }
        for (pid, attrs) in toRestore {
            let app = AXUIElementCreateApplication(pid)
            AXUIElementSetMessagingTimeout(app, 0.15)
            for attr in Self.trackedAttributes where attrs.contains(attr) {
                _ = writeBool(pid, app, attr, false)
            }
        }
    }

    func trackedPIDsForTesting() -> [pid_t: Set<String>] {
        lock.withLock { activatedByPID }
    }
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

    /// Both the table walk and the point hit must establish an ordinary
    /// non-modal window before accepting its controls for local activation.
    static func isInDialog(role: String, subrole: String?, modal: Bool?, inherited: Bool) -> Bool {
        inherited || role == "AXSheet" || role == "AXDialog" ||
            subrole == "AXDialog" || subrole == "AXSystemDialog" || subrole == "AXSheet" ||
            (role == "AXWindow" && (modal != false || subrole != "AXStandardWindow"))
    }

    private typealias StoredElement = TableElement<AXUIElement>

    struct TableElement<Handle> {
        let element: Handle
        let identifier: String?
        let role: String
        let name: String
        let bounds: [Double]
        let mailFocus: FocusIdentity<Handle>?
        let frameSeq: UInt64

        // A scan can corroborate an original handle, but never supply a replacement.
        func matchesMailRow<S: Sequence>(in rows: S, pid: pid_t, frame: UInt64,
                                         equal: (Handle, Handle) -> Bool) -> Bool where S.Element == Self {
            guard frame > 0, frameSeq == frame, role == "AXRow" || role == "AXCell",
                  let focus = mailFocus, focus.pid == pid, focus.window != nil,
                  !name.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
                  bounds.count == 4, bounds.allSatisfy(\.isFinite), bounds[2] > 0, bounds[3] > 0 else { return false }
            var matched = false
            for row in rows where equal(row.element, element) {
                guard !matched, row.frameSeq >= frameSeq, role == row.role, name == row.name,
                      identifier == row.identifier, bounds == row.bounds,
                      focus.matches(row.mailFocus, equal: equal) else { return false }
                matched = true
            }
            return matched
        }
    }

    struct ElementTable<Handle> {
        let pid: pid_t
        let bundleID: String
        let chainID: String
        let indices: [Int]
        let elements: [Int: TableElement<Handle>]
        var input: (index: Int, focus: FocusIdentity<Handle>, value: String?)? = nil

        func corroboratesMailRow(from source: Self, index: Int, original: Handle, frame: UInt64,
                                 equal: (Handle, Handle) -> Bool) -> Bool {
            guard pid == source.pid, bundleID == source.bundleID,
                  !chainID.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
                  chainID == source.chainID, indices == source.indices, indices.contains(index),
                  let row = source.elements[index], equal(row.element, original),
                  let current = elements[index], equal(current.element, original) else { return false }
            return row.matchesMailRow(in: elements.values, pid: pid, frame: frame, equal: equal)
        }
    }

    private struct CandidateNode {
        let element: AXUIElement
        let identifier: String?
        let windowId: UInt32?
        let role: String
        let name: String
        var value: String?
        let enabled: Bool
        let bounds: [Double]
        let actions: [String]
        let actionable: Bool
        let isDefault: Bool
        let isCancel: Bool
        let inDialog: Bool
        let shortcut: String?
        var promptName: String?
        var parentIndex: Int?
        var selectionGroup: Int?
        var traversalIndex = 0
    }

    private let privacyPolicy: PrivacyPolicy
    private let windowAccess: @Sendable () -> AXWindowAccess
    var currentWindowAccess: AXWindowAccess { windowAccess() }
    private let lock = NSLock()
    private var pendingLink: AXLinkArrival?
    private var tableRevision: UInt64 = 0
    private var tableGeneration: UUID?
    private var tables: [String: ElementTable<AXUIElement>] = [:]
    private var tableOrder: [String] = []
    // Keep only geometry, never the value or the handle of a password field.
    private var guardedRects: [pid_t: [CGRect]] = [:]
    func visibleSecureRects() -> [CGRect] { lock.withLock { guardedRects.values.flatMap { $0 } } }

    private var planningTableID: String?
    // Cache >= 9 tables to safely span an 8-delta AX chain without evicting active handles (P0.3).
    private let maxCachedTables = 12
    private var stableIDMapper = AXStableIDMapper()
    private var forceNextKeyframeFlag = false
    private let attributeLifecycle: AXAttributeLifecycle

    public convenience init(privacyPolicy: PrivacyPolicy) {
        self.init(privacyPolicy: privacyPolicy, windowAccess: { .unrestricted })
    }

    init(
        privacyPolicy: PrivacyPolicy,
        windowAccess: @escaping @Sendable () -> AXWindowAccess,
        attributeLifecycle: AXAttributeLifecycle = AXAttributeLifecycle()
    ) {
        self.privacyPolicy = privacyPolicy
        self.windowAccess = windowAccess
        self.attributeLifecycle = attributeLifecycle
    }

    deinit {
        attributeLifecycle.restoreAll(exceptPID: nil)
    }

    /// Restores any `AXManualAccessibility` / `AXEnhancedUserInterface` flags
    /// that Skydive itself flipped from `false` to `true`, leaving external
    /// screen-reader state (e.g. VoiceOver) untouched.
    public func restoreActivatedAXAttributes(exceptPID: pid_t? = nil) {
        attributeLifecycle.restoreAll(exceptPID: exceptPID)
    }

    /// Forces the next AX snapshot to start a fresh keyframe chain (e.g. on thread rotation or app switch).
    public func forceNextKeyframe() {
        lock.withLock {
            forceNextKeyframeFlag = true
        }
    }

    // Table discovery, privacy discovery and restoration share the serial
    // AX queue. Lifecycle bookkeeping never holds a lock over remote IPC.
    private func prepareApplication(pid: pid_t, access: AXWindowAccess) -> AXUIElement {
        let restricted = access.requiresWindow(for: pid)
        attributeLifecycle.restoreAll(exceptPID: pid)
        let appElement = AXUIElementCreateApplication(pid)
        AXUIElementSetMessagingTimeout(appElement, 0.15)
        // Temporarily enable Chromium/Electron accessibility trees only when not
        // already active; restore back to false once the task/observation ends so
        // Electron renderers do not remain permanently in VoiceOver DOM-sync mode.
        attributeLifecycle.activateIfNeeded(pid: pid, appElement: appElement)

        // A window-only walk can leave Chromium's web area dormant. Read the
        // application role first so its renderer can publish page controls.
        _ = copyStringAttribute(appElement, kAXRoleAttribute as CFString)
        // WebKit exposes only the window decorations until the first focus
        // query. Discard the reference and never read the field's contents.
        if !restricted { _ = copyElementAttribute(appElement, kAXFocusedUIElementAttribute as CFString) }

        return appElement
    }

    private func permittedRoots(_ appElement: AXUIElement, pid: pid_t, access: AXWindowAccess) -> [AXUIElement] {
        access.roots(
            pid: pid, application: appElement,
            focused: copyElementAttribute(appElement, kAXFocusedWindowAttribute as CFString),
            main: copyElementAttribute(appElement, kAXMainWindowAttribute as CFString),
            windows: copyElementArrayAttribute(appElement, kAXWindowsAttribute as CFString) ?? [],
            windowID: { access.ownedWindowID(of: $0, pid: pid) }
        )
    }

    /// No names, values, selections or actionable handles leave this pass.
    func discoverSecureRects(pid: pid_t, access: AXWindowAccess, current: () -> Bool = { true }) -> [CGRect]? {
        guard access == currentWindowAccess, access.allowsProcess(pid), AXIsProcessTrusted(),
              !PrivacyPolicy.desktopUnavailable(), current() else { return nil }
        let app = prepareApplication(pid: pid, access: access)
        let roots = permittedRoots(app, pid: pid, access: access)
        guard !roots.isEmpty, current() else { return nil }
        let restricted = access.requiresWindow(for: pid)
        let focus = restricted ? nil : copyElementAttribute(app, kAXFocusedUIElementAttribute as CFString)
        // Never use the SPI's truncated child arrays as proof of completeness.
        // Cache only role and subrole, then follow the live child links.
        var cache: [AXUIElement: [String: Any]] = [:]
        let roleKeys = [kAXRoleAttribute, kAXSubroleAttribute]
        let deadline = ProcessInfo.processInfo.systemUptime + 1.5
        if !restricted && DynamicSPI.shared.isEnabled() {
            for root in roots.prefix(2) {
                guard current() else { return nil }
                if let tree = DynamicSPI.shared.copySafeHierarchy(root: root, attributes: roleKeys,
                                                                  maxArrayCount: 128, maxDepth: 24) {
                    cache.merge(tree) { first, _ in first }
                }
            }
        }
        func permitted(_ node: AXUIElement) -> Bool {
            var owner: pid_t = 0
            return AXUIElementGetPid(node, &owner) == .success && owner == pid && access.permits(node, pid: pid)
        }
        func bounds(_ node: AXUIElement) -> CGRect? {
            guard permitted(node) else { return nil }
            let g = attributes(of: node, [kAXPositionAttribute, kAXSizeAttribute])
            guard let p = g[0], let s = g[1], CFGetTypeID(p) == AXValueGetTypeID(),
                  CFGetTypeID(s) == AXValueGetTypeID() else { return nil }
            var origin = CGPoint.zero, size = CGSize.zero
            guard AXValueGetValue(p as! AXValue, .cgPoint, &origin),
                  AXValueGetValue(s as! AXValue, .cgSize, &size) else { return nil }
            return CGRect(origin: origin, size: size)
        }
        // Probe focused controls even when omitted from all window child lists.
        var starts = roots
        if let focus, permitted(focus) { starts.insert(focus, at: 0) }
        func inspect(_ node: AXUIElement) -> AXPrivacyWalk.Step<AXUIElement> {
            guard permitted(node) else { return .unknown }
            AXUIElementSetMessagingTimeout(node, 0.08)
            let role: String
            let subrole: String?
            let children: CFTypeRef?
            if let attrs = cache[node], let cachedRole = attrs[kAXRoleAttribute] as? String,
               let cachedSubrole = attrs[kAXSubroleAttribute] as? String {
                role = cachedRole
                subrole = cachedSubrole
                children = self.attributes(of: node, [kAXChildrenAttribute])[0]
            } else {
                let fields = self.attributes(of: node, roleKeys + [kAXChildrenAttribute])
                guard let name = fields[0] as? String, !name.isEmpty else { return .unknown }
                role = name
                subrole = fields[1] as? String
                children = fields[2]
            }
            if AXSecurityFilter.isSecureNode(role: role, subrole: subrole) { return .sensitive }
            // AXValue error results for unsupported/empty attributes are
            // normal on leaves. Never conflate a timeout with an empty list.
            var unreadable = false
            func array(_ value: CFTypeRef?) -> [AXUIElement] {
                if let items = value as? [AXUIElement] { return items }
                var code = AXError.failure
                if let value, CFGetTypeID(value) == AXValueGetTypeID(),
                   AXValueGetValue(value as! AXValue, .axError, &code),
                   code == .attributeUnsupported || code == .noValue { return [] }
                unreadable = true
                return []
            }
            func links(_ key: String) -> [AXUIElement] {
                var raw: CFTypeRef?
                switch AXUIElementCopyAttributeValue(node, key as CFString, &raw) {
                case .noValue, .attributeUnsupported: return []
                case .success: return array(raw)
                default: unreadable = true; return []
                }
            }
            let items = AXChildLinks.expand(role: role, children: array(children),
                sheets: { links("AXSheets") }, contents: { links(kAXContentsAttribute) },
                visible: { links(kAXVisibleChildrenAttribute) }, focused: { nil })
            let sheet = role == "AXSheet" || role == "AXDialog"
            // Focus alone cannot prove that an empty dialog has no other
            // sensitive inputs. Cover the dialog and still inspect the focus.
            if sheet && (unreadable || items.isEmpty) { return .sensitive }
            if unreadable { return .unknown }
            // A scroll viewport or sheet is a bounded fallback. An unreadable
            // top-level window must not poison the cache with a black frame.
            return .children(items, clips: sheet || role == "AXScrollArea")
        }
        return AXPrivacyWalk.collect(roots: starts, current: {
            current() && self.currentWindowAccess == access && ProcessInfo.processInfo.systemUptime < deadline
        }, bounds: bounds, read: inspect)
    }

    public func captureFrontmostSnapshot(
        frameSeq: UInt64,
        preferredBundleID: String? = nil,
        preferredPID: pid_t? = nil,
        maxElements: Int = 150,
        windowGeneration: UUID? = nil,
        shouldPublish: (AXSnapshotResult) -> Bool = { _ in true }
    ) -> AXSnapshotResult? {
        let access = currentWindowAccess
        guard windowGeneration == nil || windowGeneration == access.generation, AXIsProcessTrusted() else {
            return nil
        }

        let appInfo = resolveTargetApplication(preferredBundleID: preferredBundleID, preferredPID: preferredPID)
        guard let pid = appInfo.pid, let bundleID = appInfo.bundleID, access.allowsProcess(pid) else {
            return nil
        }

        if case .suppressed = privacyPolicy.evaluate(frontmostBundleID: bundleID) {
            return nil
        }

        let revision = lock.withLock {
            if tableGeneration != access.generation {
                clearTablesLocked()
                tableGeneration = access.generation
            }
            return tableRevision
        }
        let restricted = access.requiresWindow(for: pid)
        let appElement = prepareApplication(pid: pid, access: access)
        let rootElements = permittedRoots(appElement, pid: pid, access: access)
        guard !rootElements.isEmpty else { return nil }

        var candidates: [CandidateNode] = []
        var tree: [(depth: Int, node: AXRawNode)] = []
        var identities: [AXUIElement: (String, String?)] = [:]
        var truncated = false
        var stack: [(element: AXUIElement, depth: Int, windowBounds: CGRect?, windowID: CGWindowID?, inDialog: Bool, defaultBtn: AXUIElement?, cancelBtn: AXUIElement?, inSensitiveRow: Bool)] = rootElements.reversed().map {
            ($0, 0, nil, access.ownedWindowID(of: $0, pid: pid) ?? DynamicSPI.shared.windowID(for: $0), false, nil, nil, false)
        }
        // Optional 1-IPC batch hierarchy cache (strictly WITHOUT AXValue/AXSelectedText per P0.5).
        var batchCache: [AXUIElement: [String: Any]] = [:]
        // The SPI bulk read fetches descendants' labels before their window
        // identities are available. Use the checked walk for restricted PIDs.
        if !restricted && DynamicSPI.shared.isEnabled() {
            for win in rootElements.prefix(2) {
                if let hierarchy = DynamicSPI.shared.copySafeHierarchy(root: win) {
                    for (element, attrs) in hierarchy {
                        batchCache[element] = attrs
                    }
                }
            }
        }
        // Identity is shared by sibling redaction and the depth-first walk. Never prefetch values.
        func identity(of element: AXUIElement) -> (String, String?) {
            if let entry = identities[element] { return entry }
            let result: (String, String?)
            if let cached = batchCache[element], let role = cached[kAXRoleAttribute as String] as? String {
                result = (role, cached[kAXSubroleAttribute as String] as? String)
            } else {
                let values = attributes(of: element, [kAXRoleAttribute, kAXSubroleAttribute])
                result = (values[0] as? String ?? "", values[1] as? String)
            }
            identities[element] = result
            return result
        }
        var secureRects: [CGRect] = []
        var selectionAllowed = Set<AXUIElement>()
        var visited = 0
        let maxVisited = 1200
        let maxDepth = AXTraversal.maxDepth
        let maxCandidates = maxElements * 3
        var queriedWideWebTree = false

        while let (el, depth, inheritedWindowBounds, inheritedWindowID, inheritedInDialog, inheritedDefault, inheritedCancel, inheritedSensitiveRow) = stack.popLast() {
            if visited >= maxVisited || candidates.count >= maxCandidates {
                truncated = true
                break
            }
            visited += 1
            AXUIElementSetMessagingTimeout(el, 0.12)
            guard currentWindowAccess == access else { return nil }
            guard access.permits(el, pid: pid) else { continue }

            let cachedProps = batchCache[el]
            let (role, subrole) = identity(of: el)
            guard !role.isEmpty else { continue }

            // Fail-closed: strip AXSecureTextField AND all descendants BEFORE reading any value (P0.5).
            if AXSecurityFilter.isSecureNode(role: role, subrole: subrole) {
                let box = elementBounds(el)
                let rect = CGRect(x: box[0], y: box[1], width: box[2], height: box[3])
                if !rect.isEmpty { secureRects.append(rect) }
                else if let inheritedWindowBounds { secureRects.append(inheritedWindowBounds) }
                continue
            }

            let props: [CFTypeRef?]
            let rawValue: String?
            let defaultBtn: AXUIElement?
            let cancelBtn: AXUIElement?
            let shortcut: String?
            let rawUncensoredValue: String?
            if let cachedProps {
                let pos = cachedProps[kAXPositionAttribute as String] as CFTypeRef?
                let sz = cachedProps[kAXSizeAttribute as String] as CFTypeRef?
                let title = cachedProps[kAXTitleAttribute as String] as CFTypeRef?
                let desc = cachedProps[kAXDescriptionAttribute as String] as CFTypeRef?
                let placeholder = cachedProps[kAXPlaceholderValueAttribute as String] as CFTypeRef?
                let ident = cachedProps[kAXIdentifierAttribute as String] as CFTypeRef?
                let en = cachedProps[kAXEnabledAttribute as String] as CFTypeRef?
                let ch = cachedProps[kAXChildrenAttribute as String] as CFTypeRef?
                props = [pos, sz, title, desc, placeholder, ident, en, ch]
                if !inheritedSensitiveRow && role == "AXTab" {
                    // AXSelected is a Boolean, not AXSelectedText. Missing is unknown.
                    rawUncensoredValue = (cachedProps[kAXSelectedAttribute as String] as? Bool).map { $0 ? "1" : "0" }
                } else if !inheritedSensitiveRow && Self.valueRoles.contains(role) {
                    // Fetch AXValue per-node strictly AFTER secure-field stripping (P0.5).
                    var valRef: CFTypeRef?
                    let ok = AXUIElementCopyAttributeValue(el, kAXValueAttribute as CFString, &valRef) == .success
                    rawUncensoredValue = ok ? Self.truncatedValue(valRef, maxLength: 160) : nil
                } else {
                    rawUncensoredValue = nil
                }
                if role == "AXWindow" || role == "AXSheet" || role == "AXDialog" {
                    let defRaw = cachedProps[kAXDefaultButtonAttribute as String] as CFTypeRef?
                    let canRaw = cachedProps[kAXCancelButtonAttribute as String] as CFTypeRef?
                    defaultBtn = (defRaw != nil && CFGetTypeID(defRaw!) == AXUIElementGetTypeID()) ? (defRaw as! AXUIElement) : inheritedDefault
                    cancelBtn = (canRaw != nil && CFGetTypeID(canRaw!) == AXUIElementGetTypeID()) ? (canRaw as! AXUIElement) : inheritedCancel
                } else {
                    defaultBtn = inheritedDefault
                    cancelBtn = inheritedCancel
                }
                shortcut = Self.formatShortcut(
                    cmdChar: cachedProps[kAXMenuItemCmdCharAttribute as String] as? String,
                    cmdModifiers: (cachedProps[kAXMenuItemCmdModifiersAttribute as String] as? NSNumber)?.intValue
                )
            } else {
                // Public fallback: batch cross-process reads only after ruling out secure nodes.
                var keys = [kAXPositionAttribute, kAXSizeAttribute, kAXTitleAttribute,
                            kAXDescriptionAttribute, kAXPlaceholderValueAttribute, kAXIdentifierAttribute,
                            kAXEnabledAttribute, kAXChildrenAttribute]
                if !inheritedSensitiveRow && Self.valueRoles.contains(role) { keys.append(kAXValueAttribute) }
                if !inheritedSensitiveRow && role == "AXTab" { keys.append(kAXSelectedAttribute) }
                props = attributes(of: el, keys)
                if role == "AXTab", props.count > 8 {
                    rawUncensoredValue = (props[8] as? Bool).map { $0 ? "1" : "0" }
                } else {
                    rawUncensoredValue = props.count > 8 ? Self.truncatedValue(props[8], maxLength: 160) : nil
                }
                if role == "AXWindow" || role == "AXSheet" || role == "AXDialog" {
                    defaultBtn = copyElementAttribute(el, kAXDefaultButtonAttribute as CFString) ?? inheritedDefault
                    cancelBtn = copyElementAttribute(el, kAXCancelButtonAttribute as CFString) ?? inheritedCancel
                } else {
                    defaultBtn = inheritedDefault
                    cancelBtn = inheritedCancel
                }
                shortcut = nil
            }

            let childElements = AXChildLinks.expand(role: role, children: (props[7] as? [AXUIElement]) ?? [],
                sheets: { copyElementArrayAttribute(el, "AXSheets" as CFString) ?? [] },
                contents: { copyElementArrayAttribute(el, kAXContentsAttribute as CFString) ?? [] },
                visible: { copyElementArrayAttribute(el, kAXVisibleChildrenAttribute as CFString) ?? [] },
                focused: { restricted ? nil : copyElementAttribute(appElement, kAXFocusedUIElementAttribute as CFString) })
            // Detect whether this row/group contains an AXSecureTextField sibling or nested
            // descendant (e.g. AXRow -> AXGroup -> ... -> AXSecureTextField) in BOTH SPI and
            // non-SPI paths. Scans all direct children and row/group descendants up to `maxDepth`;
            // if a row/group subtree exceeds the probe budget, fails CLOSED (`true`) so deep/wide
            // wrapper trees can never leak sibling password values.
            let isRowOrGroupContainer = (role == "AXRow" || role == "AXCell" || role == "AXGroup")
            let scanMaxDepth = isRowOrGroupContainer ? max(1, maxDepth - depth) : 1
            let rowContainsSecure: Bool = {
                if inheritedSensitiveRow { return true }
                guard childElements.count <= 512 else { return true }
                var probeQueue: [(AXUIElement, Int)] = childElements.map { ($0, 1) }
                var probed = 0
                let maxRowProbes = 512
                while probed < probeQueue.count {
                    if probed >= maxRowProbes {
                        // Fail-closed: treat overflowed row/group subtrees as potentially sensitive.
                        return true
                    }
                    let (candidate, d) = probeQueue[probed]
                    probed += 1
                    guard access.permits(candidate, pid: pid) else { return true }
                    let (cRole, cSubrole) = identity(of: candidate)
                    if cRole.isEmpty || AXSecurityFilter.isSecureNode(role: cRole, subrole: cSubrole) {
                        return true
                    }
                    guard isRowOrGroupContainer else { continue }
                    let grandChildren: [AXUIElement]
                    if let cached = batchCache[candidate]?[kAXChildrenAttribute as String] as? [AXUIElement] {
                        grandChildren = cached
                    } else if Self.containerRoles.contains(cRole) || cRole == "AXRow" || cRole == "AXCell" {
                        grandChildren = copyElementArrayAttribute(candidate, kAXChildrenAttribute as CFString) ?? []
                    } else {
                        continue
                    }
                    if d >= scanMaxDepth {
                        if !grandChildren.isEmpty { return true }
                        continue
                    }
                    guard grandChildren.count <= maxRowProbes - probeQueue.count else { return true }
                    for gc in grandChildren { probeQueue.append((gc, d + 1)) }
                }
                return false
            }()
            if !rowContainsSecure { selectionAllowed.insert(el) }
            // The general AX fallback treats unknown enabled as true. Do not
            // expose a usable tab selection proof without an explicit AXEnabled.
            let tabUnavailable = (role == "AXTab" || role == "AXRadioButton") && (props[6] as? Bool) != true
            rawValue = tabUnavailable ? nil : AXSecurityFilter.sanitizeValue(rawUncensoredValue, inSensitiveRow: rowContainsSecure)

            let bounds = Self.bounds(position: props[0], size: props[1])
            let hasValidBounds = bounds.count == 4 && bounds[2] > 0 && bounds[3] > 0
            let effectiveWindowBounds: CGRect?
            let effectiveWindowID: CGWindowID?
            if role == "AXWindow" {
                effectiveWindowBounds = hasValidBounds
                    ? CGRect(x: bounds[0], y: bounds[1], width: bounds[2], height: bounds[3])
                    : inheritedWindowBounds
                effectiveWindowID = access.ownedWindowID(of: el, pid: pid)
                    ?? DynamicSPI.shared.windowID(for: el)
                    ?? inheritedWindowID
            } else {
                effectiveWindowBounds = inheritedWindowBounds
                effectiveWindowID = inheritedWindowID
            }
            // The bulk hierarchy may omit AXModal. Only query actual windows.
            let modal = role == "AXWindow" ? attributes(of: el, [kAXModalAttribute])[0] as? Bool : nil
            let effectiveInDialog = Self.isInDialog(
                role: role, subrole: subrole, modal: modal, inherited: inheritedInDialog
            )
            let actions = copyActionNames(el)
            // Some toolkits duplicate a secure sibling's content into a nearby text label.
            let name = rowContainsSecure && role == "AXStaticText" ? "" : Self.elementName(props[2...5])
            let enabled = props[6] as? Bool ?? true
            let isDefault = (defaultBtn != nil && CFEqual(el, defaultBtn!))
            let isCancel = (cancelBtn != nil && CFEqual(el, cancelBtn!))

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

            let eligible = isInteresting && boundsConsistent && (hasValidBounds || role == "AXWindow" || isActionable)
            var link: String?
            if role == "AXLink", !rowContainsSecure {
                var rawURL: CFTypeRef?
                if AXUIElementCopyAttributeValue(el, kAXURLAttribute as CFString, &rawURL) == .success {
                    link = (rawURL as? URL)?.absoluteString ?? rawURL as? String
                }
            }
            tree.append((depth, AXRawNode(role: role, subrole: subrole, name: name, value: rawValue, bounds: bounds,
                                         actions: actions, sourceIndex: eligible ? candidates.count : nil,
                                         enabled: enabled, link: link)))
            if eligible {
                candidates.append(
                    CandidateNode(
                        element: el,
                        identifier: rowContainsSecure ? nil : props[5] as? String,
                        windowId: effectiveWindowID,
                        role: role,
                        name: name,
                        value: rawValue,
                        enabled: enabled,
                        bounds: bounds,
                        actions: actions,
                        actionable: isActionable,
                        isDefault: isDefault,
                        isCancel: isCancel,
                        inDialog: effectiveInDialog,
                        shortcut: shortcut
                    )
                )
            }

            if !childElements.isEmpty {
                var searchWindow: CGWindowID?
                var viewport = CGRect.null
                let branch = AXTraversal.children(of: el, nodes: childElements, depth: depth, query: {
                    guard !queriedWideWebTree, !restricted, !rowContainsSecure,
                          DynamicSPI.shared.isEnabled(), currentWindowAccess == access,
                          let window = effectiveWindowBounds, let web = containingWebArea(of: el),
                          let wid = access.ownedWindowID(of: web, pid: pid), access.permits(pid: pid, windowID: wid),
                          access.ownedWindowID(of: el, pid: pid) == wid else { return nil }
                    let box = elementBounds(web)
                    viewport = window.intersection(CGRect(x: box[0], y: box[1], width: box[2], height: box[3]))
                    guard !viewport.isEmpty else { return nil }
                    searchWindow = wid
                    queriedWideWebTree = true
                    return visibleWebControls(in: web)
                }, checkedParent: { item in
                    guard currentWindowAccess == access, let searchWindow,
                          access.ownedWindowID(of: item, pid: pid) == searchWindow else { return nil }
                    let (role, subrole) = identity(of: item)
                    guard !role.isEmpty, !AXSecurityFilter.isSecureNode(role: role, subrole: subrole) else { return nil }
                    let props = attributes(of: item, [kAXPositionAttribute, kAXSizeAttribute, "AXHidden"])
                    let box = Self.bounds(position: props[0], size: props[1])
                    guard props[2] as? Bool != true, box[2] > 0, box[3] > 0,
                          viewport.intersects(CGRect(x: box[0], y: box[1], width: box[2], height: box[3]))
                    else { return nil }
                    return copyElementAttribute(item, kAXParentAttribute as CFString)
                })
                if branch.truncated { truncated = true }
                for child in branch.nodes.reversed() {
                    if stack.count + visited < maxVisited * 2 {
                        stack.append((child, depth + 1, effectiveWindowBounds, effectiveWindowID, effectiveInDialog, defaultBtn, cancelBtn, rowContainsSecure))
                    } else {
                        truncated = true
                        break
                    }
                }
            }
        }

        // Defense-in-depth (P0.5): when traversal truncated before visiting all nodes,
        // still probe the focused element's role/subrole/bounds ONLY (never AXValue)
        // so a newly focused password field past maxVisited stays masked in visibleSecureRects.
        if truncated && !restricted,
           let focusedEl = copyElementAttribute(appElement, kAXFocusedUIElementAttribute as CFString),
           access.permits(focusedEl, pid: pid) {
            let (fRole, fSubrole) = identity(of: focusedEl)
            if AXSecurityFilter.isSecureNode(role: fRole, subrole: fSubrole) {
                let box = elementBounds(focusedEl)
                let rect = CGRect(x: box[0], y: box[1], width: box[2], height: box[3])
                if !rect.isEmpty && !secureRects.contains(rect) {
                    secureRects.append(rect)
                }
            }
        }

        let previous = lock.withLock { Array(guardedRects.keys) }
        let expired = previous.filter { $0 != pid && NSRunningApplication(processIdentifier: $0)?.isTerminated != false }
        lock.withLock {
            guard tableRevision == revision else { return }
            for key in expired { guardedRects.removeValue(forKey: key) }
            if truncated {
                // Partial scans cannot prove that a previously hidden field disappeared.
                for field in guardedRects[pid] ?? [] where !secureRects.contains(field) {
                    secureRects.append(field)
                }
            }
            guardedRects[pid] = secureRects.isEmpty ? nil : secureRects
        }

        // Assemble the bounded traversal in reverse. Source indices retain the original AXUIElement
        // and its unmodified identity for hit testing, even when the prompt receives a derived label.
        var forest: [(Int, AXRawNode)] = []
        for (depth, node) in tree.reversed() {
            var children: [AXRawNode] = []
            while let (childDepth, child) = forest.last, childDepth > depth {
                children.append(child)
                forest.removeLast()
            }
            forest.append((depth, node.replacing(children: children)))
        }
        let rawRoot = AXRawNode(role: "AXApplication", name: "", children: forest.reversed().map { $0.1 })
        // Before compaction removes unnamed containers, retain only the
        // group identity of toolbar view choices. A radio button in a form
        // cannot qualify. This walks the existing tree, without AX calls.
        var group = 0
        func markChoices(_ node: AXRawNode, toolbar: Bool) {
            if toolbar && node.role == "AXRadioGroup" {
                group += 1
                for child in node.children where child.role == "AXRadioButton" {
                    if let index = child.sourceIndex { candidates[index].selectionGroup = group }
                }
            }
            let inToolbar = (toolbar || node.role == "AXToolbar") && node.role != "AXWebArea"
            for child in node.children { markChoices(child, toolbar: inToolbar) }
        }
        markChoices(rawRoot, toolbar: false)
        var compacted: [CandidateNode] = []
        // Relate the emitted controls by the actual compacted tree, not
        // by geometry. A dropped parent deliberately leaves no proof.
        func appendNode(_ node: AXRawNode, parent: Int? = nil) {
            if let index = node.sourceIndex {
                var candidate = candidates[index]
                candidate.value = node.value
                candidate.promptName = node.name
                candidate.parentIndex = parent
                candidate.traversalIndex = index
                compacted.append(candidate)
            }
            for child in node.children { appendNode(child, parent: node.sourceIndex ?? parent) }
        }
        if let root = AXTreeCompactor.compact(root: rawRoot) { appendNode(root) }
        candidates = compacted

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
               access.permits(hit, pid: pid),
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

        // Semantic compaction step (AXTreeCompactor Step 1 + redundant static-text pruning):
        // bind adjacent left/top AXStaticText labels onto unnamed actionable input controls
        // and drop consumed static labels while keeping every actionable AXUIElement handle intact.
        if candidates.count >= 2 {
            var consumedStaticIndices: Set<Int> = []
            for idx in 1..<candidates.count {
                let ctrl = candidates[idx]
                guard (ctrl.promptName ?? ctrl.name).isEmpty,
                      Self.textRoles.contains(ctrl.role) || ctrl.role == "AXPopUpButton" || ctrl.role == "AXCheckBox" || ctrl.role == "AXRadioButton" || ctrl.role == "AXSlider",
                      ctrl.bounds.count == 4 else { continue }
                let prev = candidates[idx - 1]
                guard !consumedStaticIndices.contains(idx - 1),
                      prev.role == "AXStaticText",
                      !(prev.promptName ?? prev.name).isEmpty,
                      prev.bounds.count == 4 else { continue }
                let sameRowLeft = abs(prev.bounds[1] - ctrl.bounds[1]) <= 24.0 &&
                    ctrl.bounds[0] >= prev.bounds[0] - 4.0 &&
                    (ctrl.bounds[0] - (prev.bounds[0] + prev.bounds[2])) <= 180.0
                let stackedAbove = abs(prev.bounds[0] - ctrl.bounds[0]) <= 32.0 &&
                    ctrl.bounds[1] >= prev.bounds[1] - 2.0 &&
                    (ctrl.bounds[1] - (prev.bounds[1] + prev.bounds[3])) <= 36.0
                if sameRowLeft || stackedAbove {
                    candidates[idx].promptName = prev.promptName ?? prev.name
                    consumedStaticIndices.insert(idx - 1)
                }
            }
            if !consumedStaticIndices.isEmpty {
                candidates = candidates.enumerated().compactMap { consumedStaticIndices.contains($0.offset) ? nil : $0.element }
            }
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
        let selected = candidates.prefix(maxElements).sorted { $0.traversalIndex < $1.traversalIndex }
        let identityKeys: [String] = selected.map { item in
            let hash = CFHash(item.element)
            let ident = item.identifier ?? ""
            return "\(pid)|\(item.role)|\(ident)|\(hash)"
        }
        guard currentWindowAccess == access,
              let (chainId, isKeyframe, stableIDs) = lock.withLock({ () -> (String, Bool, [Int])? in
            guard tableRevision == revision else { return nil }
            let forced = forceNextKeyframeFlag
            forceNextKeyframeFlag = false
            return stableIDMapper.assignIDs(pid: pid, identityKeys: identityKeys,
                                            elements: selected.map(\.element), forceKeyframe: forced)
        }) else { return nil }

        let handles = Dictionary(uniqueKeysWithValues: zip(selected.map(\.traversalIndex), stableIDs))
        var entries: [AXElementEntry] = []
        var elementMap: [Int: StoredElement] = [:]
        entries.reserveCapacity(selected.count)

        // A field needs an unbroken path to the front window. An item editor
        // also needs a complete observation to distinguish new and old items.
        let mailFocus = !truncated && NativeGuardian.isMail(bundleID) ? currentMailFocus(pid: pid) : nil
        let browser = Self.browserBundles.contains(bundleID)
        let itemApp = !truncated && Self.itemEditorBundles.contains(bundleID)
        let inputFocus = browser || itemApp ? currentWindowFocus(pid: pid) : nil
        var input: (index: Int, focus: FocusIdentity<AXUIElement>, value: String?)?
        // Read only the scroll bars owned by a single unambiguous pane.
        let panes = selected.filter { $0.role == "AXScrollArea" || $0.role == "AXWebArea" }
        let scrollPane = !truncated && panes.count == 1 ? panes.first : nil
        let rowCounts = mailFocus == nil ? [:] : Dictionary(
            selected.filter { $0.role == "AXRow" || $0.role == "AXCell" }
                .map { ($0.name.trimmingCharacters(in: .whitespacesAndNewlines).lowercased(), 1) },
            uniquingKeysWith: +
        )
        for (idx, item) in selected.enumerated() {
            let n = stableIDs[idx]
            var selectable = false
            var editable = false
            var value = item.value
            if let focus = mailFocus, item.enabled, !item.isDefault, !item.isCancel, !item.inDialog,
               selectionAllowed.contains(item.element), selectionAllowed.contains(focus.element) {
                let name = item.name.trimmingCharacters(in: .whitespacesAndNewlines)
                if (item.role == "AXRow" || item.role == "AXCell"), !name.isEmpty,
                   rowCounts[name.lowercased()] == 1, !NativeGuardian.isSensitive(item.promptName ?? name) {
                    selectable = mailRowSelection(item.element, in: focus) != nil
                } else if NativeGuardian.isEditorRole(item.role), focus.role == item.role,
                          CFEqual(focus.element, item.element) {
                    editable = NativeGuardian.canEditMailText(item.element, role: item.role)
                }
            } else if let focus = inputFocus, item.enabled, !item.isDefault, !item.isCancel,
                      !item.inDialog, selectionAllowed.contains(item.element),
                      CFEqual(item.element, focus.element), item.role == focus.role,
                      item.identifier == focus.identifier {
                if browser && Self.addressLabel(bundleID, name: item.name, identifier: item.identifier) &&
                    isNativeInput(focus, bundleID: bundleID, access: access) {
                    editable = true
                } else if itemApp, item.bounds[2] > 0, item.bounds[3] > 0,
                          isNativeInput(focus, bundleID: bundleID, access: access),
                          let checked = Self.itemEditorValue(observed: item.value,
                              live: copyStringAttribute(item.element, kAXValueAttribute as CFString)) {
                    // Only a verified, readable empty field can carry value: "".
                    value = checked
                    editable = true
                }
                if editable { input = (n, focus, value) }
            }
            var scrollX: Double?, scrollY: Double?
            if let pane = scrollPane, CFEqual(pane.element, item.element), item.enabled,
               !item.inDialog, item.windowId != nil, selectionAllowed.contains(item.element) {
                let bars = attributes(of: item.element, [kAXHorizontalScrollBarAttribute, kAXVerticalScrollBarAttribute])
                func position(_ bar: CFTypeRef?) -> Double? {
                    guard let bar, CFGetTypeID(bar) == AXUIElementGetTypeID() else { return nil }
                    let control = bar as! AXUIElement
                    guard access.permits(control, pid: pid),
                          copyStringAttribute(control, kAXRoleAttribute as CFString) == "AXScrollBar" else { return nil }
                    var raw: CFTypeRef?
                    guard AXUIElementCopyAttributeValue(control, kAXValueAttribute as CFString, &raw) == .success,
                          let raw, CFGetTypeID(raw) == CFNumberGetTypeID(),
                          let number = raw as? NSNumber, (0.0...1.0).contains(number.doubleValue) else { return nil }
                    return number.doubleValue
                }
                scrollX = position(bars[0])
                scrollY = position(bars[1])
            }
            entries.append(
                AXElementEntry(
                    n: n,
                    role: item.role,
                    name: item.promptName ?? item.name,
                    value: value,
                    enabled: item.enabled,
                    bounds: item.bounds,
                    actions: item.actions,
                    axIdentifier: item.identifier,
                    windowId: item.windowId,
                    isDefault: item.isDefault ? true : nil,
                    isCancel: item.isCancel ? true : nil,
                    inDialog: item.inDialog ? true : nil,
                    shortcut: item.shortcut,
                    parentN: item.parentIndex.flatMap { handles[$0] },
                    selectionGroup: item.selectionGroup,
                    isSelectableRow: selectable ? true : nil,
                    isFocusedEditable: editable ? true : nil,
                    scrollX: scrollX, scrollY: scrollY
                )
            )
            elementMap[n] = StoredElement(
                element: item.element,
                identifier: item.identifier,
                role: item.role,
                name: item.name,
                bounds: item.bounds,
                mailFocus: selectable || editable ? mailFocus : nil,
                frameSeq: frameSeq
            )
        }

        // Read at most one document address and only while a link is in flight.
        // Never accept a descendant frame or a different window as evidence.
        let receipt: ElementRef? = {
            let now = ProcessInfo.processInfo.systemUptime
            guard let pending = lock.withLock({ () -> AXLinkArrival? in
                if let link = pendingLink, link.expires <= now { pendingLink = nil }
                return pendingLink
            }), pending.pid == pid, !restricted else { return nil }
            let areas = selected.filter { $0.role == "AXWebArea" }
            guard areas.count == 1, let area = areas.first, !area.inDialog,
                  let window = area.windowId, window > 0,
                  selected.contains(where: { $0.role == "AXWindow" && $0.windowId == window }),
                  selectionAllowed.contains(area.element), access.permits(area.element, pid: pid),
                  let url = Self.webURL(area.element), pending.matches(url, pid: pid, now: now) else { return nil }
            return pending.ref
        }()
        let focusedSelectedText = captureSafeFocusedSelectedText(appElement: appElement, allowed: selectionAllowed,
                                                                pid: pid, access: access)
        let tableId = "ax-\(UUID().uuidString.prefix(8).lowercased())"
        let result = AXSnapshotResult(
            tableId: tableId,
            frameSeq: frameSeq,
            targetBundleID: bundleID,
            targetPID: pid,
            truncated: truncated,
            elements: entries,
            arrivedFrom: receipt,
            chainId: chainId,
            isKeyframe: isKeyframe,
            selectedText: focusedSelectedText
        )
        // Foreground focus can change during a large AX walk. Never publish its
        // handles under a different app, or evict a table the host still uses
        // for a duplicate observation that will never leave the companion.
        let current = resolveTargetApplication(preferredBundleID: preferredBundleID, preferredPID: preferredPID)
        guard current.pid == pid, current.bundleID == bundleID,
              privacyPolicy.evaluate(frontmostBundleID: bundleID) == .allowed,
              currentWindowAccess == access, shouldPublish(result),
              storeTable(tableId: tableId, table: ElementTable(pid: pid, bundleID: bundleID,
                         chainID: chainId, indices: stableIDs, elements: elementMap, input: input),
                         revision: revision) else { return nil }
        return result
    }

    private func captureSafeFocusedSelectedText(appElement: AXUIElement, allowed: Set<AXUIElement>,
                                                pid: pid_t, access: AXWindowAccess) -> String? {
        var focusedRef: CFTypeRef?
        guard AXUIElementCopyAttributeValue(appElement, kAXFocusedUIElementAttribute as CFString, &focusedRef) == .success,
              let focused = focusedRef,
              CFGetTypeID(focused) == AXUIElementGetTypeID() else {
            return nil
        }
        let focusedEl = focused as! AXUIElement
        guard currentWindowAccess == access,
              access.permitsSelection(pid: pid, focused: focusedEl, scanned: allowed,
                                      windowID: { access.ownedWindowID(of: $0, pid: pid) }) else { return nil }
        let role = copyStringAttribute(focusedEl, kAXRoleAttribute as CFString) ?? ""
        let subrole = copyStringAttribute(focusedEl, kAXSubroleAttribute as CFString)
        if AXSecurityFilter.isSecureNode(role: role, subrole: subrole) {
            return nil
        }
        var selRef: CFTypeRef?
        guard AXUIElementCopyAttributeValue(focusedEl, kAXSelectedTextAttribute as CFString, &selRef) == .success,
              let raw = selRef as? String else {
            return nil
        }
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, !AXSecurityFilter.isHighEntropyToken(trimmed) else {
            return nil
        }
        return trimmed.count > 400 ? String(trimmed.prefix(400)) : trimmed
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
        let revision: UInt64
    }

    /// A handle may have moved while the input lane waited for quiet.
    private func stillAllowed(_ target: ValidatedElement) -> Bool {
        let access = currentWindowAccess
        return lock.withLock { tableRevision == target.revision && tableGeneration == access.generation } &&
            access.permits(target.stored.element, pid: target.pid)
    }

    private static func elementName(_ attributes: ArraySlice<CFTypeRef?>) -> String {
        let label = attributes.compactMap { $0 as? String }.first {
            !$0.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        }
        return String((label ?? "").prefix(120))
    }

    private func validatedElement(tableId: String, index: Int) -> Result<ValidatedElement, AXExecutionError> {
        guard AXIsProcessTrusted() else { return .failure(.accessibilityDenied) }
        let revision = lock.withLock { tableRevision }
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
        // Anti-misclick containment via _AXUIElementGetWindow (-4pt tolerance).
        if let wid = DynamicSPI.shared.windowID(for: stored.element),
           bounds[2] > 0, bounds[3] > 0,
           let winRect = Self.windowBounds(forWindowID: wid) {
            let elRect = CGRect(x: bounds[0], y: bounds[1], width: bounds[2], height: bounds[3])
            if !elRect.intersects(winRect.insetBy(dx: -4.0, dy: -4.0)) {
                return .failure(.staleTarget("outside_window"))
            }
        }
        let target = ValidatedElement(pid: pid, bundleID: bundleID, stored: stored, center: center, revision: revision)
        guard stillAllowed(target) else { return .failure(.unknownElementRef) }
        return .success(target)
    }

    private static func windowBounds(forWindowID wid: CGWindowID) -> CGRect? {
        guard let info = CGWindowListCopyWindowInfo([.optionIncludingWindow], wid) as? [[String: Any]],
              let first = info.first,
              let b = first[kCGWindowBounds as String] as? [String: CGFloat] else {
            return nil
        }
        return CGRect(x: b["X"] ?? 0, y: b["Y"] ?? 0, width: b["Width"] ?? 0, height: b["Height"] ?? 0)
    }

    private static func formatShortcut(cmdChar: String?, cmdModifiers: Int?) -> String? {
        guard let ch = cmdChar?.trimmingCharacters(in: .whitespacesAndNewlines), !ch.isEmpty else {
            return nil
        }
        let mods = cmdModifiers ?? 0
        var parts: [String] = []
        // AXMenuItemCmdModifiers bitmask: 0=Cmd, 1=Shift, 2=Opt, 4=Ctrl, 8=NoCmd.
        if (mods & 8) == 0 { parts.append("Cmd") }
        if (mods & 1) != 0 { parts.append("Shift") }
        if (mods & 2) != 0 { parts.append("Opt") }
        if (mods & 4) != 0 { parts.append("Ctrl") }
        parts.append(ch)
        return parts.joined(separator: "+")
    }

    /// Walks an application's `AXMenuBar` in memory along `Menu > Submenu > Item`
    /// and invokes `AXPress` directly without hovering cascading menus (Pillar 4).
    public func performMenuPath(
        pid: pid_t,
        path: String,
        canAct: () -> Bool = { true }
    ) -> Result<String, AXExecutionError> {
        guard AXIsProcessTrusted() else { return .failure(.accessibilityDenied) }
        // A process-wide Window menu can reveal or activate an omitted window.
        let access = currentWindowAccess
        guard !access.requiresWindow(for: pid) else { return .failure(.protectedApp) }
        guard let app = NSRunningApplication(processIdentifier: pid), !app.isTerminated else {
            return .failure(.staleTarget("app_not_running"))
        }
        if case .suppressed = privacyPolicy.evaluate(frontmostBundleID: app.bundleIdentifier) {
            return .failure(.protectedApp)
        }
        let segments = path
            .split(separator: ">")
            .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
            .filter { !$0.isEmpty }
        guard !segments.isEmpty else { return .failure(.staleTarget("empty_menu_path")) }

        let appEl = AXUIElementCreateApplication(pid)
        AXUIElementSetMessagingTimeout(appEl, 0.35)
        guard let menuBar = copyElementAttribute(appEl, kAXMenuBarAttribute as CFString) else {
            return .failure(.staleTarget("no_menu_bar"))
        }
        var currentContainer = menuBar
        var resolvedItem: AXUIElement?
        for (idx, seg) in segments.enumerated() {
            guard canAct(), currentWindowAccess == access else { return .failure(.cancelled) }
            let children = copyElementArrayAttribute(currentContainer, kAXChildrenAttribute as CFString) ?? []
            guard let match = children.first(where: { el in
                let title = copyStringAttribute(el, kAXTitleAttribute as CFString)?
                    .trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
                return title.caseInsensitiveCompare(seg) == .orderedSame
            }) else {
                return .failure(.staleTarget("menu_item_not_found:\(seg)"))
            }
            if idx == segments.count - 1 {
                resolvedItem = match
            } else {
                let submenus = copyElementArrayAttribute(match, kAXChildrenAttribute as CFString) ?? []
                guard let submenu = submenus.first else {
                    return .failure(.staleTarget("submenu_missing:\(seg)"))
                }
                currentContainer = submenu
            }
        }
        guard let item = resolvedItem else { return .failure(.staleTarget("menu_item_missing")) }
        let enabled = (attributes(of: item, [kAXEnabledAttribute])[0] as? Bool) ?? true
        guard enabled else { return .failure(.staleTarget("menu_item_disabled")) }
        guard canAct(), currentWindowAccess == access else { return .failure(.cancelled) }
        let err = AXUIElementPerformAction(item, kAXPressAction as CFString)
        if err == .cannotComplete { return .failure(.effectUnknown) }
        return err == .success ? .success(segments.joined(separator: " > ")) : .failure(.axFailure(err.rawValue))
    }

    /// Sets an element's `AXValue` directly with verified readback (Pillar 4 + P0.4).
    public func performSetValue(
        tableId: String,
        index: Int,
        text: String,
        canAct: () -> Bool = { true }
    ) -> Result<String, AXExecutionError> {
        let target: ValidatedElement
        switch validatedElement(tableId: tableId, index: index) {
        case .success(let checked): target = checked
        case .failure(let error): return .failure(error)
        }
        let el = target.stored.element
        AXUIElementSetMessagingTimeout(el, 0.5)
        guard isAttributeSettable(el, kAXValueAttribute as CFString) else {
            return .failure(.actionUnsupported("AXValue"))
        }
        guard canAct(), stillAllowed(target) else { return .failure(.cancelled) }
        let err = AXUIElementSetAttributeValue(el, kAXValueAttribute as CFString, text as CFString)
        if err == .cannotComplete { return .failure(.effectUnknown) }
        guard err == .success else { return .failure(.axFailure(err.rawValue)) }
        // The setter may have succeeded even when validation changed the value
        // or the field disappeared. Never echo the request as proof of a write.
        guard Self.awaitValue(text, canAct: { canAct() && stillAllowed(target) }, read: {
            copyStringAttribute(el, kAXValueAttribute as CFString)
        }) else { return .failure(.effectUnknown) }
        return .success(text)
    }

    func currentMailFocus(pid: pid_t, allowDialog: Bool = false) -> FocusIdentity<AXUIElement>? {
        currentWindowFocus(pid: pid, allowDialog: allowDialog)
    }

    private func currentWindowFocus(pid: pid_t, allowDialog: Bool = false) -> FocusIdentity<AXUIElement>? {
        guard let focus = focusedControl(pid: pid)?.target, !focus.secure,
              let window = focus.window, currentWindowAccess.permits(window, pid: pid) else { return nil }
        let app = AXUIElementCreateApplication(pid)
        AXUIElementSetMessagingTimeout(app, 0.08)
        guard copyElementAttribute(app, kAXFocusedWindowAttribute as CFString) == window else { return nil }
        if allowDialog { return focus }
        let info = attributes(of: window, [kAXRoleAttribute, kAXSubroleAttribute, kAXModalAttribute])
        guard info[0] as? String == "AXWindow",
              !Self.isInDialog(role: "AXWindow", subrole: info[1] as? String,
                               modal: info[2] as? Bool, inherited: false) else { return nil }
        return focus
    }

    static let browserBundles: Set<String> = ["com.google.Chrome", "com.apple.Safari"]
    static let itemEditorBundles: Set<String> = ["com.apple.Notes", "com.apple.reminders", "com.apple.iCal"]

    static func addressLabel(_ bundle: String, name: String, identifier: String?) -> Bool {
        let label = name.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        switch bundle {
        case "com.google.Chrome":
            return ["address and search bar", "address and search",
                    "\u{5730}\u{5740}\u{680f}\u{548c}\u{641c}\u{7d22}\u{680f}"].contains(label)
        case "com.apple.Safari":
            return identifier == "WEB_BROWSER_ADDRESS_AND_SEARCH_FIELD" ||
                ["smart search field", "\u{667a}\u{80fd}\u{641c}\u{7d22}\u{680f}",
                 "\u{667a}\u{80fd}\u{641c}\u{7d22}\u{5b57}\u{6bb5}"].contains(label)
        default: return false
        }
    }

    // AXValue is omitted for both empty and redacted fields. Never reconstruct
    // missing text, or accept a truncated prefix as a complete editable value.
    static func itemEditorValue(observed: String?, live: String?) -> String? {
        guard let live, live.count <= 160, live == (observed ?? ""),
              live.isEmpty || AXSecurityFilter.sanitizeValue(live, inSensitiveRow: false) == live else { return nil }
        return live
    }

    static func itemEditorLabel(_ bundle: String, role: String, subrole: String?, labels: [String]) -> Bool {
        guard role == "AXTextField" || role == "AXTextArea",
              !AXSecurityFilter.isSecureNode(role: role, subrole: subrole) else { return false }
        let names = (labels + [subrole ?? ""]).map {
            $0.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        }
        let excluded = ["search", "find", "filter", "\u{641c}", "\u{67e5}\u{627e}",
                        "\u{7b5b}\u{9009}", "\u{5c0b}\u{627e}", "\u{7be9}\u{9078}"]
        guard !names.contains(where: { name in excluded.contains(where: name.contains) }) else { return false }
        switch bundle {
        case "com.apple.Notes":
            return role == "AXTextArea"
        case "com.apple.reminders":
            return !Set(names).isDisjoint(with: ["title", "reminder", "new reminder", "reminder title",
                                                  "\u{6807}\u{9898}", "\u{63d0}\u{9192}\u{4e8b}\u{9879}",
                                                  "\u{65b0}\u{63d0}\u{9192}\u{4e8b}\u{9879}"])
        case "com.apple.iCal":
            return !Set(names).isDisjoint(with: ["title", "event title", "new event", "quick event",
                                                  "create quick event", "\u{6807}\u{9898}", "\u{65b0}\u{4e8b}\u{4ef6}",
                                                  "\u{5feb}\u{901f}\u{521b}\u{5efa}\u{4e8b}\u{4ef6}"])
        default: return false
        }
    }

    // Missing ancestors are ambiguous. Require an unbroken path to the exact
    // focused window. Neither web content nor toolbar search can be an editor.
    static func nativeInputPath<Handle: Equatable>(from field: Handle, to window: Handle, bundle: String,
                                                   parent: (Handle) -> (Handle, String)?) -> Bool {
        let browser = browserBundles.contains(bundle)
        guard browser || itemEditorBundles.contains(bundle) else { return false }
        var node = field
        var toolbar = false
        var scrollArea = false
        for _ in 0..<AXTraversal.maxDepth {
            guard let (next, role) = parent(node) else { return false }
            switch role {
            case "AXWindow": return next == window && (!browser || toolbar) &&
                (bundle != "com.apple.Notes" || scrollArea)
            case "AXToolbar" where browser: toolbar = true
            case "AXToolbarItem" where browser: break
            case "AXScrollArea" where !browser: scrollArea = true
            case "AXPopover" where bundle == "com.apple.iCal": break
            case "AXRow", "AXCell", "AXTable", "AXOutline", "AXList":
                guard bundle == "com.apple.reminders" else { return false }
            case "AXGroup", "AXSplitGroup": break
            default: return false
            }
            node = next
        }
        return false
    }

    private func isNativeInput(_ focus: FocusIdentity<AXUIElement>, bundleID: String,
                               access: AXWindowAccess) -> Bool {
        guard let window = focus.window, !focus.secure,
              let app = NSRunningApplication(processIdentifier: focus.pid), app.isActive,
              app.bundleIdentifier == bundleID, currentWindowAccess == access,
              NativeGuardian.canEditMailText(focus.element, role: focus.role) else { return false }
        if Self.browserBundles.contains(bundleID) {
            guard focus.role == "AXTextField" || focus.role == "AXSearchField" else { return false }
        } else {
            let fields = attributes(of: focus.element, [kAXSubroleAttribute, kAXTitleAttribute,
                kAXDescriptionAttribute, kAXPlaceholderValueAttribute, kAXIdentifierAttribute])
            guard Self.itemEditorLabel(bundleID, role: focus.role, subrole: fields[0] as? String,
                                      labels: fields.dropFirst().compactMap { $0 as? String }) else { return false }
        }
        return Self.nativeInputPath(from: focus.element, to: window, bundle: bundleID) { child in
            var pid: pid_t = 0
            guard currentWindowAccess == access,
                  let parent = copyElementAttribute(child, kAXParentAttribute as CFString),
                  AXUIElementGetPid(parent, &pid) == .success, pid == focus.pid,
                  access.permits(parent, pid: pid) else { return nil }
            let data = attributes(of: parent, [kAXRoleAttribute, kAXSubroleAttribute])
            guard let role = data[0] as? String,
                  !AXSecurityFilter.isSecureNode(role: role, subrole: data[1] as? String) else { return nil }
            return (parent, role)
        }
    }

    static func addressValueMatches(observed: String?, live: String?, selected: CFRange?, submit: Bool) -> Bool {
        guard let live, live == (observed ?? "") else { return false }
        if submit { return !live.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }
        // Cmd+L must have selected the complete old URL. Never append a query.
        return live.isEmpty || (selected?.location == 0 && selected?.length == live.utf16.count)
    }

    func isCurrentInput(_ ref: ElementRef, pid: pid_t, bundle: String, frameSeq: UInt64, submit: Bool,
                        expected: FocusIdentity<AXUIElement>? = nil) -> Bool {
        let access = currentWindowAccess
        guard frameSeq > 0, ref.tableId != "latest", ref.cueIndex == nil,
              let table = lock.withLock({ tables[ref.tableId] }), table.pid == pid, table.bundleID == bundle,
              let input = table.input, input.index == ref.index, input.focus.pid == pid,
              case .success(let target) = validatedElement(tableId: ref.tableId, index: ref.index),
              target.pid == pid, target.bundleID == table.bundleID, target.stored.frameSeq == frameSeq,
              CFEqual(target.stored.element, input.focus.element),
              expected.map({ input.focus.matches($0, equal: { CFEqual($0, $1) }) }) != false,
              isNativeInput(input.focus, bundleID: bundle, access: access),
              input.focus.matches(currentWindowFocus(pid: pid), equal: { CFEqual($0, $1) }) else { return false }
        let live = copyStringAttribute(input.focus.element, kAXValueAttribute as CFString)
        if Self.browserBundles.contains(bundle) {
            guard Self.addressValueMatches(observed: input.value, live: live,
                  selected: submit ? nil : copySelectedTextRange(input.focus.element), submit: submit) else { return false }
        } else {
            guard let observed = input.value, let value = Self.itemEditorValue(observed: observed, live: live),
                  submit ? !value.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty : value.isEmpty
            else { return false }
        }
        guard currentWindowAccess == access, stillAllowed(target) else { return false }
        return lock.withLock { tables[ref.tableId] != nil }
    }

    private func mailRowSelection(_ row: AXUIElement, in focus: FocusIdentity<AXUIElement>,
                                  expected: StoredElement? = nil) -> Bool? {
        guard let window = focus.window, isAttributeSettable(row, kAXSelectedAttribute as CFString) else { return nil }
        let data = attributes(of: row, [kAXRoleAttribute, kAXSubroleAttribute, kAXEnabledAttribute,
                                       kAXSelectedAttribute, kAXTitleAttribute, kAXDescriptionAttribute,
                                       kAXPlaceholderValueAttribute, kAXIdentifierAttribute,
                                       kAXPositionAttribute, kAXSizeAttribute, kAXWindowAttribute])
        guard let role = data[0] as? String, role == "AXRow" || role == "AXCell",
              !AXSecurityFilter.isSecureNode(role: role, subrole: data[1] as? String),
              data[2] as? Bool == true, let selected = data[3] as? Bool,
              let liveWindow = data[10], CFGetTypeID(liveWindow) == AXUIElementGetTypeID(),
              CFEqual(window, liveWindow),
              NativeGuardian.hasMailRowLabel(title: data[4] as? String, description: data[5] as? String),
              data[4...7].compactMap({ $0 as? String }).allSatisfy({ !NativeGuardian.isSensitive($0) })
        else { return nil }
        if let expected {
            let live = StoredElement(element: row, identifier: data[7] as? String, role: role,
                                     name: Self.elementName(data[4...7]),
                                     bounds: Self.bounds(position: data[8], size: data[9]),
                                     mailFocus: focus, frameSeq: expected.frameSeq)
            guard expected.matchesMailRow(in: [live], pid: focus.pid, frame: expected.frameSeq,
                                          equal: { CFEqual($0, $1) }) else { return nil }
        }
        return selected
    }

    // An unmodified Delete or unindexed insertion must reach the writable
    // field identified on this frame, in this window. Capture the handle once
    // so that an unsupported AX operation cannot fall back to a new editor.
    func isCurrentMailEditor(pid: pid_t, frameSeq: UInt64,
                             expected: FocusIdentity<AXUIElement>? = nil) -> Bool {
        let access = currentWindowAccess
        let editor = lock.withLock { () -> (String, FocusIdentity<AXUIElement>)? in
            guard frameSeq > 0, tableGeneration == access.generation, let id = tableOrder.last,
                  let table = tables[id], table.pid == pid, NativeGuardian.isMail(table.bundleID) else { return nil }
            func editorFocus(_ elements: [Int: StoredElement]) -> FocusIdentity<AXUIElement>? {
                let matches = elements.values.filter {
                    $0.frameSeq == frameSeq && $0.mailFocus != nil && NativeGuardian.isEditorRole($0.role)
                }
                return matches.count == 1 ? matches.first?.mailFocus : nil
            }
            guard let focus = editorFocus(table.elements) else { return nil }
            // A forced AX rescan can replace focus without replacing the image.
            // Never transfer a key intent between editors sharing one frame.
            for previous in tables.values where previous.pid == pid &&
                previous.elements.values.first?.frameSeq == frameSeq {
                guard focus.matches(editorFocus(previous.elements), equal: { CFEqual($0, $1) }) else { return nil }
            }
            return (id, focus)
        }
        guard let (id, focus) = editor,
              expected.map({ focus.matches($0, equal: { CFEqual($0, $1) }) }) != false,
              NativeGuardian.canEditMailText(focus.element, role: focus.role),
              focus.matches(currentMailFocus(pid: pid), equal: { CFEqual($0, $1) }),
              currentWindowAccess == access else { return false }
        return lock.withLock { tableOrder.last == id && tableGeneration == access.generation }
    }

    private func mailTable(_ ref: ElementRef, pid: pid_t, frameSeq: UInt64, original: AXUIElement) -> String? {
        let generation = currentWindowAccess.generation
        return lock.withLock {
            guard ref.tableId != "latest", generation == tableGeneration,
                  let source = tables[ref.tableId], source.pid == pid, NativeGuardian.isMail(source.bundleID),
                  let id = tableOrder.last, let latest = tables[id],
                  latest.corroboratesMailRow(from: source, index: ref.index, original: original,
                                             frame: frameSeq, equal: { CFEqual($0, $1) }) else { return nil }
            return id
        }
    }

    func isSelectableMailRow(_ ref: ElementRef, pid: pid_t, frameSeq: UInt64) -> Bool {
        guard let (_, _, row) = lookupElement(tableId: ref.tableId, index: ref.index) else { return false }
        return mailTable(ref, pid: pid, frameSeq: frameSeq, original: row.element) != nil
    }

    static func selectMailRow(validate: () -> Bool?, write: () -> AXError,
                              readSelected: () -> Bool) -> Result<Void, AXExecutionError> {
        guard let selected = validate() else { return .failure(.staleTarget("mail_row_changed")) }
        if selected { return .success(()) }
        let status = write()
        if status == .cannotComplete { return .failure(.effectUnknown) }
        guard status == .success else { return .failure(.axFailure(status.rawValue)) }
        guard readSelected() else { return .failure(.effectUnknown) }
        return .success(())
    }

    /// Selecting a verified mail row must never invoke its primary action.
    public func performSelect(
        tableId: String,
        index: Int,
        mailFrameSeq: UInt64? = nil,
        mayCommit: () -> Bool = { true },
        canAct: () -> Bool = { true }
    ) -> Result<Void, AXExecutionError> {
        let target: ValidatedElement
        switch validatedElement(tableId: tableId, index: index) {
        case .success(let checked): target = checked
        case .failure(let error): return .failure(error)
        }
        let el = target.stored.element
        AXUIElementSetMessagingTimeout(el, 0.5)
        if NativeGuardian.isMail(target.bundleID) && ["AXRow", "AXCell"].contains(target.stored.role) {
            let ref = ElementRef(tableId: tableId, index: index)
            guard let mailFrameSeq, let focus = target.stored.mailFocus,
                  let latest = mailTable(ref, pid: target.pid, frameSeq: mailFrameSeq, original: el) else {
                return .failure(.staleTarget("mail_row_changed"))
            }
            return Self.selectMailRow(validate: {
                guard canAct(), stillAllowed(target),
                      focus.matches(currentMailFocus(pid: target.pid), equal: { CFEqual($0, $1) }),
                      let selected = mailRowSelection(el, in: focus, expected: target.stored),
                      mayCommit() else { return nil }
                let generation = currentWindowAccess.generation
                guard lock.withLock({
                    tableRevision == target.revision && tableGeneration == generation &&
                    tables[tableId] != nil && tableOrder.last == latest
                }) else { return nil }
                return selected
            }, write: {
                AXUIElementSetAttributeValue(el, kAXSelectedAttribute as CFString, kCFBooleanTrue)
            }, readSelected: {
                stillAllowed(target) && currentMailFocus(pid: target.pid)?.window == focus.window &&
                    mailRowSelection(el, in: focus, expected: target.stored) == true && mayCommit()
            })
        }
        if isAttributeSettable(el, kAXSelectedAttribute as CFString) {
            guard canAct(), stillAllowed(target) else { return .failure(.cancelled) }
            let err = AXUIElementSetAttributeValue(el, kAXSelectedAttribute as CFString, kCFBooleanTrue)
            if err == .success { return .success(()) }
            if err == .cannotComplete { return .failure(.effectUnknown) }
        }
        return performPress(tableId: tableId, index: index, canAct: canAct)
    }

    /// Scrolls an element into view via `AXScrollToVisible` (Pillar 4).
    public func performScrollTo(
        tableId: String,
        index: Int,
        canAct: () -> Bool = { true }
    ) -> Result<Void, AXExecutionError> {
        let target: ValidatedElement
        switch validatedElement(tableId: tableId, index: index) {
        case .success(let checked): target = checked
        case .failure(let error): return .failure(error)
        }
        let el = target.stored.element
        AXUIElementSetMessagingTimeout(el, 0.5)
        guard canAct(), stillAllowed(target) else { return .failure(.cancelled) }
        let err = AXUIElementPerformAction(el, "AXScrollToVisible" as CFString)
        if err == .cannotComplete { return .failure(.effectUnknown) }
        return err == .success ? .success(()) : .failure(.axFailure(err.rawValue))
    }

    /// An actionable hit alone cannot establish that a control is safe to press.
    public func visualLabelHit(pid: pid_t, point: CGPoint, box: CGRect) -> VisualLabelHit {
        let access = currentWindowAccess
        guard AXIsProcessTrusted(), access.allowsProcess(pid) else { return .text }
        let app = AXUIElementCreateApplication(pid)
        AXUIElementSetMessagingTimeout(app, 0.08)
        var hit: AXUIElement?
        guard AXUIElementCopyElementAtPosition(app, Float(point.x), Float(point.y), &hit) == .success,
              let el = hit else {
            return .text
        }
        func permitted(_ node: AXUIElement) -> Bool {
            var owner: pid_t = 0
            AXUIElementSetMessagingTimeout(node, 0.08)
            return AXUIElementGetPid(node, &owner) == .success && owner == pid &&
                access.permits(node, pid: pid) && currentWindowAccess == access
        }
        var current: AXUIElement? = el
        for _ in 0..<4 {
            guard let node = current else { break }
            guard permitted(node) else { return .unverifiedControl }
            let identity = attributes(of: node, [kAXRoleAttribute, kAXSubroleAttribute])
            guard let role = identity[0] as? String else { return .unverifiedControl }
            let subrole = identity[1] as? String
            if AXSecurityFilter.isSecureNode(role: role, subrole: subrole) {
                return .unverifiedControl
            }
            let actions = copyActionNames(node)
            let actionable = Self.pressRoles.contains(role) || Self.textRoles.contains(role) ||
                actions.contains(kAXPressAction as String)
            if actionable {
                let b = elementBounds(node)
                guard Self.pressRoles.contains(role), actions.contains(kAXPressAction as String),
                      b.count == 4, b.allSatisfy({ $0.isFinite }), b[2] > 0, b[3] > 0 else {
                    return .unverifiedControl
                }
                let rect = CGRect(x: b[0], y: b[1], width: b[2], height: b[3])
                guard rect.contains(point), rect.intersects(box) else { return .unverifiedControl }
                return (try? visualControl(node, role: role, bounds: b, pid: pid, permitted: permitted))
                    ?? .unverifiedControl
            }
            current = copyElementAttribute(node, kAXParentAttribute as CFString)
        }
        return .text
    }

    /// Read the same control's structural evidence without storing an AX reference
    /// or reading its value. An AX error must never synthesize a negative flag.
    private func visualControl(
        _ node: AXUIElement, role: String, bounds: [Double], pid: pid_t,
        permitted: (AXUIElement) -> Bool
    ) throws -> VisualLabelHit {
        let unavailable = AXExecutionError.staleTarget("incomplete_visual_control")
        func read(_ element: AXUIElement, _ key: String, optional: Bool = false) throws -> CFTypeRef? {
            var value: CFTypeRef?
            switch AXUIElementCopyAttributeValue(element, key as CFString, &value) {
            case .success:
                guard let value else { throw unavailable }
                return value
            case .noValue: return nil
            case .attributeUnsupported where optional: return nil
            default: throw unavailable
            }
        }
        var ancestor = node
        var inDialog = false
        var window: AXUIElement?
        for _ in 0..<16 {
            guard let parent = copyElementAttribute(ancestor, kAXParentAttribute as CFString),
                  permitted(parent) else { throw unavailable }
            let identity = attributes(of: parent, [kAXRoleAttribute, kAXSubroleAttribute])
            let subrole = identity[1] as? String
            guard let parentRole = identity[0] as? String,
                  !AXSecurityFilter.isSecureNode(role: parentRole, subrole: subrole) else { throw unavailable }
            let modal = parentRole == "AXWindow" ? (try read(parent, kAXModalAttribute) as? Bool) : nil
            inDialog = Self.isInDialog(role: parentRole, subrole: subrole, modal: modal, inherited: inDialog)
            if parentRole == "AXWindow" {
                guard modal != nil else { throw unavailable }
                window = parent
                break
            }
            ancestor = parent
        }
        guard let window, permitted(node) else { throw unavailable }
        func matches(_ key: String) throws -> Bool {
            guard let button = try read(window, key) else { return false }
            guard CFGetTypeID(button) == AXUIElementGetTypeID() else { throw unavailable }
            return CFEqual(button, node)
        }
        let isDefault = try matches(kAXDefaultButtonAttribute)
        let isCancel = try matches(kAXCancelButtonAttribute)
        var shortcut = ""
        if let raw = try read(node, kAXMenuItemCmdCharAttribute, optional: true) {
            guard let key = raw as? String, key.rangeOfCharacter(from: .controlCharacters) == nil,
                  let mods = try read(node, kAXMenuItemCmdModifiersAttribute) as? NSNumber,
                  let formatted = Self.formatShortcut(cmdChar: key, cmdModifiers: mods.intValue),
                  formatted.utf16.count <= 64 else { throw unavailable }
            shortcut = formatted
        } else {
            // A virtual key or glyph alone cannot be decoded as a safe shortcut.
            guard try read(node, "AXMenuItemCmdVirtualKey", optional: true) == nil,
                  try read(node, "AXMenuItemCmdGlyph", optional: true) == nil else { throw unavailable }
        }
        let props = attributes(of: node, [kAXEnabledAttribute, kAXTitleAttribute, kAXDescriptionAttribute, kAXIdentifierAttribute])
        guard let enabled = props[0] as? Bool, permitted(node),
              props[1...3].compactMap({ $0 as? String }).allSatisfy({
                  $0.utf16.count <= 240 && !NativeGuardian.isSensitive($0)
              }) else { throw unavailable }
        return .control(pid: pid, AXElementEntry(
            n: 0, role: role, name: Self.elementName(props[1...2]), enabled: enabled,
            bounds: bounds, actions: [kAXPressAction as String], axIdentifier: props[3] as? String,
            isDefault: isDefault, isCancel: isCancel, inDialog: inDialog, shortcut: shortcut
        ))
    }

    /// Verifies whether `point` hits the target element or one of its non-press descendants
    /// before each foreground mouse down, including single-item batches.
    public func hitTestsToElement(tableId: String, index: Int, at point: CGPoint) -> Bool {
        guard case .success(let target) = validatedElement(tableId: tableId, index: index) else {
            return false
        }
        let app = AXUIElementCreateApplication(target.pid)
        AXUIElementSetMessagingTimeout(app, 0.12)
        var hit: AXUIElement?
        guard AXUIElementCopyElementAtPosition(app, Float(point.x), Float(point.y), &hit) == .success else {
            return false
        }
        for _ in 0..<5 {
            guard let item = hit, currentWindowAccess.permits(item, pid: target.pid),
                  stillAllowed(target) else { return false }
            if CFEqual(item, target.stored.element) { return true }
            guard let role = copyStringAttribute(item, kAXRoleAttribute as CFString),
                  !Self.pressRoles.contains(role) else { return false }
            hit = copyElementAttribute(item, kAXParentAttribute as CFString)
        }
        return false
    }

    // Reading a button name alone cannot verify the changing cue above it.
    // The cue and the actual control must still belong to the pinned table.
    func validatesChoice(_ ref: ElementRef, at point: CGPoint, background: Bool = false) -> Bool {
        if background {
            guard let (pid, _, stored) = lookupElement(tableId: ref.tableId, index: ref.index),
                  let target = SharedPointer.backgroundTarget(at: point, pid: pid, windows: SharedPointer.windows()),
                  windowID(of: stored.element) == target.windowID else { return false }
        }
        guard let cueIndex = ref.cueIndex else {
            return hitTestsToElement(tableId: ref.tableId, index: ref.index, at: point)
        }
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
            guard let item = hit, currentWindowAccess.permits(item, pid: button.pid),
                  stillAllowed(button), stillAllowed(cue) else { return false }
            if CFEqual(item, button.stored.element) { return true }
            guard let role = copyStringAttribute(item, kAXRoleAttribute as CFString),
                  !Self.pressRoles.contains(role) else { return false }
            hit = copyElementAttribute(item, kAXParentAttribute as CFString)
        }
        return false
    }

    /// Bind observation to the same checked handle as execution. This does not
    /// authorize dispatch; the executor still revalidates after any quiet wait.
    func actionObservation(for ref: ElementRef, expectedPID: pid_t?, checkWeb: Bool)
        -> (pid: pid_t, element: AXUIElement, web: WebActionProbe?)? {
        guard ref.tableId != "latest", case .success(let target) = validatedElement(tableId: ref.tableId, index: ref.index),
              expectedPID == nil || expectedPID == target.pid else { return nil }
        let element = target.stored.element
        var web: WebActionProbe?
        if checkWeb, let area = containingWebArea(of: element) {
            let read = { [weak self] in self?.webActionState(of: target, area: area) }
            if let initial = read() {
                if target.stored.role == "AXLink", let from = Self.webURL(area), let to = Self.webURL(element),
                   stillAllowed(target) {
                    let link = AXLinkArrival(ref: ref, pid: target.pid, from: from, to: to,
                                             now: ProcessInfo.processInfo.systemUptime)
                    lock.withLock {
                        if target.revision == tableRevision { pendingLink = link }
                    }
                }
                web = WebActionProbe(initial: initial, read: read)
            }
        }
        guard stillAllowed(target) else { return nil }
        return (target.pid, element, web)
    }

    private static func webURL(_ element: AXUIElement) -> URL? {
        var address: CFTypeRef?
        guard AXUIElementCopyAttributeValue(element, kAXURLAttribute as CFString, &address) == .success else { return nil }
        return (address as? URL) ?? (address as? String).flatMap(URL.init(string:))
    }

    private func webActionState(of target: ValidatedElement, area: AXUIElement) -> WebActionState? {
        let access = currentWindowAccess
        guard stillAllowed(target), access.permits(area, pid: target.pid),
              privacyPolicy.evaluate(frontmostBundleID: target.bundleID) == .allowed,
              copyStringAttribute(area, kAXRoleAttribute as CFString) == "AXWebArea" else { return nil }
        // No AXValue, titles, selected text or page content. The address is
        // reduced to a process-local token before leaving this scope.
        let url = Self.webURL(area)
        let properties = attributes(of: target.stored.element,
            [kAXRoleAttribute, kAXSubroleAttribute, kAXSelectedAttribute, kAXExpandedAttribute, kAXEnabledAttribute])
        let role = properties[0] as? String
        guard currentWindowAccess == access, stillAllowed(target),
              role == nil || role == target.stored.role,
              !AXSecurityFilter.isSecureNode(role: role ?? "", subrole: properties[1] as? String) else { return nil }
        // A navigation may already have destroyed the old control. In that
        // case only the surviving document's address can supply evidence.
        if role == nil { return url.map { WebActionState(document: $0) } }
        return WebActionState(document: url, selected: properties[2] as? Bool,
                              expanded: properties[3] as? Bool, enabled: properties[4] as? Bool)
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
        let stored = target.stored
        AXUIElementSetMessagingTimeout(stored.element, 0.5)
        guard canAct(), stillAllowed(target) else { return .failure(.cancelled) }
        if Self.textRoles.contains(stored.role) {
            let err = AXUIElementSetAttributeValue(stored.element, kAXFocusedAttribute as CFString, kCFBooleanTrue)
            if err == .cannotComplete { return .failure(.effectUnknown) }
            if err == .success { return .success(()) }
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
        guard canAct(), stillAllowed(target) else { return .failure(.cancelled) }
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
              CFEqual(focused, stored.element), currentWindowAccess.permits(focused, pid: pid),
              !isSecureElement(focused),
              copyStringAttribute(focused, kAXRoleAttribute as CFString) == stored.role else { return false }
        return Self.typeTargetError(
            role: stored.role, canSetSelectedText: isAttributeSettable(focused, kAXSelectedTextAttribute as CFString)
        ) == nil
    }

    // A process can own multiple windows. A live focus is valid only for
    // this command, including any fallback from AX to keyboard events.
    struct FocusIdentity<Element> {
        let pid: pid_t
        let element: Element
        let window: Element?
        let role: String
        let identifier: String?
        let secure: Bool

        func matches(_ live: Self?, equal: (Element, Element) -> Bool) -> Bool {
            guard !secure, let live, !live.secure, pid == live.pid, role == live.role,
                  identifier == live.identifier, equal(element, live.element) else { return false }
            switch (window, live.window) {
            case (nil, nil): return true
            case (.some(let lhs), .some(let rhs)): return equal(lhs, rhs)
            default: return false
            }
        }
    }

    struct FocusedControl {
        let target: FocusIdentity<AXUIElement>
        let current: () -> Bool
    }

    func focusedControl(pid: pid_t) -> FocusedControl? {
        let access = currentWindowAccess
        guard access.allowsProcess(pid), AXIsProcessTrusted() else { return nil }
        let app = AXUIElementCreateApplication(pid)
        AXUIElementSetMessagingTimeout(app, 0.25)
        func read() -> FocusIdentity<AXUIElement>? {
            guard currentWindowAccess == access,
                  let field = copyElementAttribute(app, kAXFocusedUIElementAttribute as CFString),
                  access.permits(field, pid: pid) else { return nil }
            var owner: pid_t = 0
            guard AXUIElementGetPid(field, &owner) == .success, owner == pid else { return nil }
            let data = attributes(of: field, [kAXRoleAttribute, kAXSubroleAttribute, kAXIdentifierAttribute,
                                              kAXEnabledAttribute, kAXWindowAttribute])
            guard let role = data[0] as? String, !role.isEmpty, data[3] as? Bool != false else { return nil }
            let window: AXUIElement?
            if let value = data[4], CFGetTypeID(value) == AXUIElementGetTypeID() { window = (value as! AXUIElement) }
            else { window = nil }
            return FocusIdentity(pid: pid, element: field, window: window, role: role, identifier: data[2] as? String,
                secure: AXSecurityFilter.isSecureNode(role: role, subrole: data[1] as? String))
        }
        guard let target = read() else { return nil }
        return FocusedControl(target: target, current: { target.matches(read(), equal: { CFEqual($0, $1) }) })
    }

    private func visibleWebControls(in web: AXUIElement) -> [AXUIElement]? {
        let query: [String: Any] = [
            "AXSearchKey": ["AXControlSearchKey", "AXLinkSearchKey"],
            "AXResultsLimit": AXTraversal.maxHits, "AXDirection": "AXDirectionNext",
            "AXVisibleOnly": true, "AXImmediateDescendantsOnly": false,
        ]
        var result: CFTypeRef?
        guard AXUIElementCopyParameterizedAttributeValue(web, "AXUIElementsForSearchPredicate" as CFString,
                  query as CFDictionary, &result) == .success,
              let hits = result as? [AnyObject], hits.count <= AXTraversal.maxHits,
              hits.allSatisfy({ CFGetTypeID($0) == AXUIElementGetTypeID() }) else { return nil }
        return hits.map { $0 as! AXUIElement }
    }

    func isInWebArea(_ element: AXUIElement) -> Bool {
        containingWebArea(of: element) != nil
    }

    // Only inspect roles up to the enclosing document. Do not cross an
    // exclusion boundary or infer web content from the application name.
    private func containingWebArea(of element: AXUIElement) -> AXUIElement? {
        let access = currentWindowAccess
        var pid: pid_t = 0
        guard AXUIElementGetPid(element, &pid) == .success, access.allowsProcess(pid) else { return nil }
        var node: AXUIElement? = element
        for _ in 0..<24 {
            var owner: pid_t = 0
            guard let item = node, currentWindowAccess == access,
                  AXUIElementGetPid(item, &owner) == .success, owner == pid,
                  access.permits(item, pid: pid) else { return nil }
            let identity = attributes(of: item, [kAXRoleAttribute, kAXSubroleAttribute])
            guard let role = identity[0] as? String, !role.isEmpty,
                  !AXSecurityFilter.isSecureNode(role: role, subrole: identity[1] as? String) else { return nil }
            if role == "AXWebArea" { return currentWindowAccess == access ? item : nil }
            if role == "AXWindow" || role == "AXApplication" { return nil }
            node = copyElementAttribute(item, kAXParentAttribute as CFString)
        }
        return nil
    }

    static func shouldUseProcessUnicodeForForegroundWebEditor(
        webEditor: Bool,
        foregroundBundle: String?,
        text: String
    ) -> Bool {
        guard webEditor, foregroundBundle != nil, !text.isEmpty else { return false }
        return !text.contains(where: { $0 == "\n" || $0 == "\r" || $0 == "\t" })
    }

    static func needsValueReadback(role: String, webEditor: Bool) -> Bool {
        role == "AXTextField" || role == "AXSearchField" || (webEditor && textRoles.contains(role))
    }

    struct KeyboardTarget {
        let current: () -> Bool
        let verify: (() -> Bool)?
        var requiresReadback = false
        var useProcessUnicode = false
        var allowUnverifiedProcessUnicode = false
    }

    static func isFeishuBundle(_ bundleID: String?) -> Bool {
        bundleID == "com.bytedance.macos.feishu" || bundleID == "com.electron.lark"
    }

    /// Builds a readback-verified or process-Unicode keyboard target for Feishu
    /// single-line / search inputs, where HID Unicode events are dropped.
    static func feishuSingleLineKeyboardTarget(
        text: String,
        current: @escaping () -> Bool,
        read: @escaping () -> String?,
        selection: () -> CFRange?,
        placeholder: () -> String?
    ) -> KeyboardTarget {
        guard current(), !text.isEmpty else {
            return KeyboardTarget(
                current: current,
                verify: nil,
                requiresReadback: true,
                useProcessUnicode: true,
                allowUnverifiedProcessUnicode: false
            )
        }
        let unverifiedDirect = KeyboardTarget(
            current: current,
            verify: nil,
            requiresReadback: true,
            useProcessUnicode: true,
            allowUnverifiedProcessUnicode: true
        )
        // Single-line inputs treat Enter/Tab as submit/focus navigation rather
        // than literal characters, so skip AX value readback and let visual
        // post-action verification check the result.
        guard !text.contains(where: { $0.isNewline || $0 == "\t" }) else {
            return unverifiedDirect
        }
        let rawBefore = read()
        let hint = placeholder()
        let rawSelection = selection()
        let before: String?
        let effectiveSelection: CFRange?
        if let rawBefore, let hint, !hint.isEmpty, rawBefore == hint {
            before = ""
            if let sel = rawSelection, sel.location >= 0, sel.length >= 0,
               sel.location + sel.length <= hint.utf16.count {
                effectiveSelection = CFRange(location: 0, length: 0)
            } else {
                effectiveSelection = rawSelection
            }
        } else {
            before = rawBefore
            effectiveSelection = rawSelection
        }
        guard let before, let expected = expectedInsertion(
            before: before,
            selected: effectiveSelection,
            text: text,
            allowRichTextEmptyPlaceholder: false
        ), expected != before else {
            // Still deliver UTF-16 directly to the bound Feishu process so non-ASCII
            // text is not dropped by HID, while keeping `requiresReadback = true` so
            // the caller reports `effect_unknown` for visual post-action verification.
            return unverifiedDirect
        }
        return KeyboardTarget(
            current: current,
            verify: {
                awaitValue(
                    expected,
                    canAct: current,
                    read: read,
                    allowRichTextNormalization: false
                )
            },
            requiresReadback: true,
            useProcessUnicode: true
        )
    }

    /// A successful key post only records delivery. Bind to one editor for
    /// the whole string. Read back single-line fields without logging them.
    func keyboardTarget(pid: pid_t, text: String, tableId: String?, index: Int?,
                        focus: FocusedControl? = nil, foregroundBundle: String? = nil) -> KeyboardTarget? {
        guard let focus = focus ?? focusedControl(pid: pid), focus.target.pid == pid,
              !focus.target.secure, focus.current() else { return nil }
        let field = focus.target.element
        let role = focus.target.role
        guard Self.typeTargetError(role: role, canSetSelectedText: isAttributeSettable(
            field, kAXSelectedTextAttribute as CFString)) == nil else { return nil }
        if let tableId, let index {
            guard let (owner, _, stored) = lookupElement(tableId: tableId, index: index),
                  owner == pid, CFEqual(field, stored.element) else { return nil }
        }
        let current = focus.current
        let webEditor = isInWebArea(field)
        guard Self.needsValueReadback(role: role, webEditor: webEditor) else {
            return KeyboardTarget(current: current, verify: nil)
        }
        let allowRichTextNormalization = webEditor && role == "AXTextArea"
        let read = { [self] in copyStringAttribute(field, kAXValueAttribute as CFString) }
        if allowRichTextNormalization, Self.isFeishuBundle(foregroundBundle),
           let classes = attributes(of: field, ["AXDOMClassList"])[0] as? [String],
           classes.contains("editor-kit-container") {
            return Self.feishuKeyboardTarget(text: text, current: current, read: read,
                selection: { [self] in copySelectedTextRange(field) },
                placeholder: { [self] in feishuPlaceholder(in: field) })
        }
        if Self.isFeishuBundle(foregroundBundle) && !allowRichTextNormalization {
            return Self.feishuSingleLineKeyboardTarget(
                text: text,
                current: current,
                read: read,
                selection: { [self] in copySelectedTextRange(field) },
                placeholder: { [self] in copyStringAttribute(field, kAXPlaceholderValueAttribute as CFString) }
            )
        }
        guard let before = read(), let expected = Self.expectedInsertion(
            before: before,
            selected: copySelectedTextRange(field),
            text: text,
            allowRichTextEmptyPlaceholder: allowRichTextNormalization
        ) else { return KeyboardTarget(current: current, verify: nil, requiresReadback: true) }
        let useProcessUnicode = Self.shouldUseProcessUnicodeForForegroundWebEditor(
            webEditor: webEditor,
            foregroundBundle: foregroundBundle,
            text: text
        )
        return KeyboardTarget(current: current, verify: {
            Self.awaitValue(
                expected,
                canAct: current,
                read: read,
                allowRichTextNormalization: allowRichTextNormalization
            )
        }, requiresReadback: true, useProcessUnicode: useProcessUnicode)
    }

    // Feishu exposes the placeholder as a read-only child, not AXPlaceholderValue.
    // A real draft also has static text children, but those are editable.
    private func feishuPlaceholder(in field: AXUIElement) -> String? {
        var writable = DarwinBoolean(false)
        guard let group = copyElementArrayAttribute(field, kAXChildrenAttribute as CFString)?.first,
              let label = copyElementArrayAttribute(group, kAXChildrenAttribute as CFString)?.first,
              copyStringAttribute(label, kAXRoleAttribute as CFString) == "AXStaticText",
              AXUIElementIsAttributeSettable(label, kAXValueAttribute as CFString, &writable) == .success,
              !writable.boolValue else { return nil }
        return copyStringAttribute(label, kAXValueAttribute as CFString)
    }

    static func feishuKeyboardTarget(
        text: String, current: @escaping () -> Bool, read: @escaping () -> String?,
        selection: () -> CFRange?, placeholder: () -> String?
    ) -> KeyboardTarget {
        // Keep the editor's exact structural suffix in the expected value. Stripping
        // whitespace or zero-width characters globally could hide a lost edit.
        let suffix = "\u{200B}\n\u{200B}\n\u{200B}"
        let unavailable = KeyboardTarget(current: current, verify: nil, requiresReadback: true, useProcessUnicode: true)
        guard current(), let before = read(), before.hasSuffix(suffix), let range = selection(),
              !text.isEmpty, !text.contains(where: { $0.isNewline || $0 == "\t" }) else { return unavailable }
        let body = String(before.dropLast(suffix.count))
        let expected: String
        if let hint = placeholder() {
            guard !hint.isEmpty, body == hint + "\n", range.location == 0, range.length == 0 else { return unavailable }
            expected = text + suffix
        } else {
            guard let inserted = expectedInsertion(before: body, selected: range, text: text) else { return unavailable }
            expected = inserted + suffix
        }
        guard expected != before, current(), read() == before, let live = selection(),
              live.location == range.location, live.length == range.length else { return unavailable }
        return KeyboardTarget(current: current, verify: {
            awaitValue(expected, canAct: current, read: read, allowRichTextNormalization: true)
        }, requiresReadback: true, useProcessUnicode: true)
    }

    static func expectedInsertion(
        before: String,
        selected: CFRange?,
        text: String,
        allowRichTextEmptyPlaceholder: Bool = false
    ) -> String? {
        let isEmptyParagraphPlaceholder = (before == "\n" || before == "\r\n") && !text.hasPrefix("\n")
        guard let selected else {
            if before.isEmpty || isEmptyParagraphPlaceholder {
                return text
            }
            return nil
        }
        let length = before.utf16.count
        guard selected.location >= 0, selected.location <= length,
              selected.length >= 0, selected.length <= length - selected.location else { return nil }
        if allowRichTextEmptyPlaceholder && isEmptyParagraphPlaceholder &&
            selected.location == 0 && (selected.length == 0 || selected.length == length) {
            return text
        }
        // Foundation can widen a malformed UTF-16 selection to a whole
        // grapheme. Both offsets must already be exact character boundaries.
        let units = before.utf16
        let start = units.index(units.startIndex, offsetBy: selected.location)
        let end = units.index(start, offsetBy: selected.length)
        guard let lower = String.Index(start, within: before),
              let upper = String.Index(end, within: before) else { return nil }
        return before.replacingCharacters(in: lower..<upper, with: text)
    }

    static func matchesReadbackValue(
        observed: String?,
        expected: String,
        allowRichTextNormalization: Bool = false
    ) -> Bool {
        guard let observed else { return false }
        if observed == expected { return true }
        guard allowRichTextNormalization else { return false }
        let normalize: (String) -> String = { raw in
            raw
                .replacingOccurrences(of: "\r\n", with: "\n")
                .replacingOccurrences(of: "\u{00A0}", with: " ")
        }
        let normObserved = normalize(observed)
        let normExpected = normalize(expected)
        return normObserved == normExpected ||
            (!normExpected.hasSuffix("\n") && normObserved == normExpected + "\n")
    }

    static func awaitValue(
        _ expected: String,
        canAct: () -> Bool,
        stillFocused: (() -> Bool)? = nil,
        read: () -> String?,
        allowRichTextNormalization: Bool = false
    ) -> Bool {
        let delays = allowRichTextNormalization
            ? [0, 12_000, 24_000, 48_000, 96_000]
            : [0, 12_000, 24_000, 48_000]
        for delay in delays {
            if delay > 0 { usleep(useconds_t(delay)) }
            guard canAct(), stillFocused?() ?? true else { return false }
            let observed = read()
            guard canAct(), stillFocused?() ?? true else { return false }
            if matchesReadbackValue(
                observed: observed,
                expected: expected,
                allowRichTextNormalization: allowRichTextNormalization
            ) { return true }
        }
        return false
    }

    static func permitsExplicitEditor(table: String, planning: String?, window: CGWindowID?,
                                      liveWindow: CGWindowID?, matchesFocus: Bool?) -> Bool {
        // A missing AX focus can occur in an inactive app. Only the explicit
        // field in the current plan and the same window can substitute for it.
        if let matchesFocus { return matchesFocus && window == liveWindow }
        guard let window, window > 0 else { return false }
        return !table.isEmpty && table != "latest" && planning == table && window == liveWindow
    }

    public func performType(
        tableId: String, index: Int, text: String, background: Bool = false,
        skipAXInsert: Bool = false, canAct: () -> Bool = { true }
    ) -> Result<Void, AXExecutionError> {
        let target: ValidatedElement
        switch validatedElement(tableId: tableId, index: index) {
        case .success(let checked): target = checked
        case .failure(let error): return .failure(error)
        }
        let stored = target.stored
        AXUIElementSetMessagingTimeout(stored.element, 0.5)
        if let error = Self.typeTargetError(
            role: stored.role, canSetSelectedText: isAttributeSettable(stored.element, kAXSelectedTextAttribute as CFString)
        ) { return .failure(error) }
        let window = background ? windowID(of: stored.element) : nil
        let app = background ? AXUIElementCreateApplication(target.pid) : nil
        if let app { AXUIElementSetMessagingTimeout(app, 0.25) }
        func stillTargeted(beforeFocus: Bool = false) -> Bool {
            guard stillAllowed(target) else { return false }
            guard let app else { return true }
            var raw: CFTypeRef?
            let result = AXUIElementCopyAttributeValue(app, kAXFocusedUIElementAttribute as CFString, &raw)
            let matches: Bool?
            switch result {
            case .success:
                guard let raw, CFGetTypeID(raw) == AXUIElementGetTypeID(),
                      currentWindowAccess.permits(raw as! AXUIElement, pid: target.pid) else { return false }
                let same = CFEqual(raw, stored.element)
                // An explicit instruction may move focus, but only before
                // the first write and only to an element in the current plan.
                matches = beforeFocus && !same ? nil : same
            case .noValue, .attributeUnsupported: matches = nil
            default: return false
            }
            guard !isSecureElement(stored.element), Self.permitsExplicitEditor(
                table: tableId, planning: lock.withLock { planningTableID }, window: window,
                liveWindow: windowID(of: stored.element), matchesFocus: matches
            ) else { return false }
            if matches == true { return true }
            if let window, let center = target.center {
                return SharedPointer.backgroundTarget(at: center, pid: target.pid,
                                                      windows: SharedPointer.windows())?.windowID == window
            }
            return false
        }
        guard canAct() else { return .failure(.cancelled) }
        guard stillTargeted(beforeFocus: true) else { return .failure(.staleTarget("focus_changed")) }
        let focus = AXUIElementSetAttributeValue(stored.element, kAXFocusedAttribute as CFString, kCFBooleanTrue)
        if focus == .cannotComplete { return .failure(.effectUnknown) }
        guard canAct() else { return .failure(.cancelled) }
        guard stillTargeted() else { return .failure(.staleTarget("focus_changed")) }
        if skipAXInsert { return .failure(.actionUnsupported("feishu_direct_unicode")) }
        return insertTextIntoAXElement(
            stored.element,
            role: stored.role,
            text: text,
            canAct: canAct,
            stillFocused: { stillTargeted() }
        )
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
        guard canAct(), stillAllowed(target) else { return .failure(.cancelled) }
        if activateApp, let app = NSRunningApplication(processIdentifier: pid) {
            app.activate(options: [])
        }
        AXUIElementSetMessagingTimeout(stored.element, 0.5)
        if activateApp {
            guard canAct(), stillAllowed(target) else { return .failure(.cancelled) }
            _ = AXUIElementPerformAction(stored.element, kAXRaiseAction as CFString)
        }
        guard canAct(), stillAllowed(target) else { return .failure(.cancelled) }
        let err = AXUIElementSetAttributeValue(stored.element, kAXFocusedAttribute as CFString, kCFBooleanTrue)
        if err == .success { return .success(()) }
        return .failure(.axFailure(err.rawValue))
    }

    /// Recycled AX handles can retain their identity while the action changes.
    private struct BackgroundControl: Equatable {
        let role: String
        let identifier: String?
        let name: String
        let frame: CGRect
    }

    private enum BackgroundHit {
        case control(AXUIElement, BackgroundControl)
        case secure, unsupported, stale
    }

    /// Resolve a control only in the window selected for the background observation.
    /// Recheck after the image and approval checks, which can yield to a changing UI.
    public func performAXClick(
        pid: pid_t, at point: CGPoint, windowID: CGWindowID? = nil,
        isCancelled: () -> Bool = { false }, canAct: () -> Bool = { true }
    ) -> AXBackgroundActionResult {
        let access = currentWindowAccess
        guard access.allowsProcess(pid) else { return .failed(.protectedApp) }
        guard AXIsProcessTrusted() else { return access.requiresWindow(for: pid) ? .failed(.protectedApp) : .unsupported }
        guard let window = windowID ?? SharedPointer.backgroundTarget(
            at: point, pid: pid, windows: SharedPointer.windows()
        )?.windowID, window != 0 else { return .failed(.staleTarget("window_changed")) }
        guard access.permits(pid: pid, windowID: window) else { return .failed(.protectedApp) }
        let appEl = AXUIElementCreateApplication(pid)
        AXUIElementSetMessagingTimeout(appEl, 0.35)
        func resolve() -> BackgroundHit {
            guard currentWindowAccess == access, !isCancelled(),
                  let hit = deepestElement(in: appEl, pid: pid, access: access, windowID: window,
                                           at: point, isCancelled: isCancelled)
            else { return access.requiresWindow(for: pid) || currentWindowAccess != access ? .stale : .unsupported }
            return backgroundControl(from: hit, pid: pid, access: access, window: window, at: point)
        }
        let stale = AXBackgroundActionResult.failed(.staleTarget("background_target_changed"))
        let original = resolve()
        guard !isCancelled() else { return .failed(.cancelled) }
        switch original {
        case .secure: return .secureElement
        case .unsupported: return .unsupported
        case .stale: return stale
        case .control(let el, let identity):
            guard canAct() else { return isCancelled() ? .failed(.cancelled) : stale }
            let latest = resolve()
            guard !isCancelled() else { return .failed(.cancelled) }
            if case .secure = latest { return .secureElement }
            guard case .control(let current, let live) = latest,
                  CFEqual(current, el), identity == live,
                  currentWindowAccess == access, access.permits(el, pid: pid),
                  SharedPointer.backgroundTarget(at: point, pid: pid, windows: SharedPointer.windows())?.windowID == window
            else { return stale }
            guard !isCancelled() else { return .failed(.cancelled) }
            if Self.textRoles.contains(identity.role) {
                let focus = AXUIElementSetAttributeValue(el, kAXFocusedAttribute as CFString, kCFBooleanTrue)
                if focus == .cannotComplete { return .failed(.effectUnknown) }
                guard focus == .success else { return .unsupported }
                return .handled("ax-focus")
            }
            let result = AXUIElementPerformAction(el, kAXPressAction as CFString)
            if result == .cannotComplete { return .failed(.effectUnknown) }
            return result == .success ? .handled("ax-press") : .unsupported
        }
    }

    private func windowID(of element: AXUIElement) -> CGWindowID? {
        AXWindowAccess.windowID(of: element)
    }

    private func backgroundControl(from hit: AXUIElement, pid: pid_t, access: AXWindowAccess,
                                   window: CGWindowID, at point: CGPoint) -> BackgroundHit {
        var current: AXUIElement? = hit
        for _ in 0..<5 {
            guard let el = current else { break }
            var owner: pid_t = 0
            guard AXUIElementGetPid(el, &owner) == .success, owner == pid, currentWindowAccess == access,
                  access.permits(el, pid: pid) else { return .stale }
            let identity = attributes(of: el, [kAXRoleAttribute, kAXSubroleAttribute])
            guard let role = identity[0] as? String else { return .stale }
            if AXSecurityFilter.isSecureNode(role: role, subrole: identity[1] as? String) { return .secure }
            if role == "AXWindow" || role == "AXApplication" { break }
            guard let id = windowID(of: el) else { return .unsupported }
            guard id == window else { return .stale }
            if Self.textRoles.contains(role) || copyActionNames(el).contains(kAXPressAction as String) {
                let fields = attributes(of: el, [kAXEnabledAttribute, kAXPositionAttribute, kAXSizeAttribute,
                                                 kAXTitleAttribute, kAXDescriptionAttribute,
                                                 kAXPlaceholderValueAttribute, kAXIdentifierAttribute])
                let b = Self.bounds(position: fields[1], size: fields[2])
                let frame = CGRect(x: b[0], y: b[1], width: b[2], height: b[3])
                guard frame.contains(point), fields[0] as? Bool != false else { return .stale }
                return .control(el, BackgroundControl(role: role, identifier: fields[6] as? String,
                                                      name: Self.elementName(fields[3...6]), frame: frame))
            }
            current = copyElementAttribute(el, kAXParentAttribute as CFString)
        }
        return .unsupported
    }

    /// Background applications can expose a secure field even with global secure input off.
    public func isFocusedElementSecure(pid: pid_t) -> Bool {
        let access = currentWindowAccess
        guard AXIsProcessTrusted(), access.allowsProcess(pid) else { return access.requiresWindow(for: pid) }
        let appEl = AXUIElementCreateApplication(pid)
        AXUIElementSetMessagingTimeout(appEl, 0.25)
        guard let focused = copyElementAttribute(appEl, kAXFocusedUIElementAttribute as CFString)
        else { return access.requiresWindow(for: pid) }
        return !access.permits(focused, pid: pid) || isSecureElement(focused) || currentWindowAccess != access
    }

    /// Background-mode helper: insert text into the app's focused AX text element.
    public func performAXTypeFocused(
        pid: pid_t, text: String, canAct: () -> Bool = { true }
    ) -> AXBackgroundActionResult {
        performAXTypeFocused(focus: focusedControl(pid: pid), text: text, canAct: canAct)
    }

    func performAXTypeFocused(focus: FocusedControl?, text: String, emptyEditorOnly: Bool = false,
                              canAct: () -> Bool) -> AXBackgroundActionResult {
        guard let focus else { return .failed(.staleTarget("missing_focus")) }
        if focus.target.secure { return .secureElement }
        guard !text.isEmpty, Self.textRoles.contains(focus.target.role) else { return .unsupported }
        let result = insertTextIntoAXElement(
            focus.target.element,
            role: focus.target.role,
            text: text,
            emptyEditorOnly: emptyEditorOnly,
            canAct: canAct,
            stillFocused: focus.current
        )
        switch result {
        case .success: return .handled("ax-insert")
        case .failure(.actionUnsupported): return .unsupported
        case .failure(.cancelled) where !focus.current(): return .failed(.staleTarget("focus_changed"))
        case .failure(let error): return .failed(error)
        }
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
        performAXKeyCombo(focus: focusedControl(pid: pid), combo: combo, canAct: canAct)
    }

    func performAXKeyCombo(focus: FocusedControl?, combo: String, canAct: () -> Bool) -> AXBackgroundActionResult {
        guard let focus else { return .failed(.staleTarget("missing_focus")) }
        if focus.target.secure { return .secureElement }
        func checkFocus() -> AXBackgroundActionResult? {
            guard canAct() else { return .failed(.cancelled) }
            return focus.current() ? nil : .failed(.staleTarget("focus_changed"))
        }
        if let invalid = checkFocus() { return invalid }
        let normalized = normalizeAXKeyCombo(combo)
        let el = focus.target.element
        let role = focus.target.role
        switch normalized {
        case "return", "enter", "escape", "esc":
            let confirm = normalized == "return" || normalized == "enter"
            let action = confirm ? kAXConfirmAction : kAXCancelAction
            guard copyActionNames(el).contains(action) else { return .unsupported }
            if let invalid = checkFocus() { return invalid }
            let result = AXUIElementPerformAction(el, action as CFString)
            if let outcome = Self.keyActionResult(result, via: confirm ? "ax-confirm" : "ax-cancel") { return outcome }
        case "cmd+a":
            guard Self.textRoles.contains(role) else { return .unsupported }
            guard isAttributeSettable(el, kAXSelectedTextRangeAttribute as CFString) else { return .unsupported }
            guard let value = copyStringAttribute(el, kAXValueAttribute as CFString) else { return .unsupported }
            var range = CFRange(location: 0, length: value.utf16.count)
            if let invalid = checkFocus() { return invalid }
            if let axRange = AXValueCreate(.cfRange, &range) {
                let result = AXUIElementSetAttributeValue(el, kAXSelectedTextRangeAttribute as CFString, axRange)
                if let outcome = Self.keyActionResult(result, via: "ax-select-all") { return outcome }
            }
        case "delete", "backspace", "forwarddelete", "del":
            guard Self.textRoles.contains(role) else { return .unsupported }
            guard let before = copyStringAttribute(el, kAXValueAttribute as CFString) else { return .unsupported }
            guard !before.isEmpty else { return .handled("ax-delete") }
            if let sel = copySelectedTextRange(el), sel.length > 0 {
                if isAttributeSettable(el, kAXSelectedTextAttribute as CFString) {
                    if let invalid = checkFocus() { return invalid }
                    let result = AXUIElementSetAttributeValue(el, kAXSelectedTextAttribute as CFString, "" as CFTypeRef)
                    if let outcome = Self.keyActionResult(result, via: "ax-delete") { return outcome }
                }
                if sel.location == 0 && sel.length == before.utf16.count,
                   isAttributeSettable(el, kAXValueAttribute as CFString) {
                    if let invalid = checkFocus() { return invalid }
                    let result = AXUIElementSetAttributeValue(el, kAXValueAttribute as CFString, "" as CFTypeRef)
                    if let outcome = Self.keyActionResult(result, via: "ax-delete") { return outcome }
                }
            } else if (normalized == "delete" || normalized == "backspace"),
                      let sel = copySelectedTextRange(el),
                      sel.location > 0,
                      isAttributeSettable(el, kAXSelectedTextRangeAttribute as CFString),
                      isAttributeSettable(el, kAXSelectedTextAttribute as CFString) {
                var delRange = CFRange(location: sel.location - 1, length: 1)
                if let invalid = checkFocus() { return invalid }
                if let axRange = AXValueCreate(.cfRange, &delRange) {
                    let selected = AXUIElementSetAttributeValue(el, kAXSelectedTextRangeAttribute as CFString, axRange)
                    if selected == .cannotComplete { return .failed(.effectUnknown) }
                    guard selected == .success else { return .unsupported }
                    guard checkFocus() == nil else { return .failed(.effectUnknown) }
                    let result = AXUIElementSetAttributeValue(el, kAXSelectedTextAttribute as CFString, "" as CFTypeRef)
                    if let outcome = Self.keyActionResult(result, via: "ax-delete") { return outcome }
                }
            }
        default:
            return .unsupported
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

    private struct TextInsertOps {
        let canAct: () -> Bool
        let stillFocused: (() -> Bool)?
        let isSettable: (String) -> Bool
        let value: () -> String?
        let selection: () -> CFRange?
        let write: (String, String) -> AXError
    }

    // Wrap callbacks in `TextInsertOps` and keep `insertTextImpl` out-of-line so
    // Apple Swift 6.4+ Release `ClosureSpecialization` never specializes literal
    // closures into `insertText` and crashes cloning `BorrowedFromInst`.
    private func insertTextIntoAXElement(
        _ element: AXUIElement,
        role: String,
        text: String,
        emptyEditorOnly: Bool = false,
        canAct: () -> Bool,
        stillFocused: (() -> Bool)? = nil
    ) -> Result<Void, AXExecutionError> {
        withoutActuallyEscaping(canAct) { canActEsc in
            Self.insertTextImpl(
                text, singleLine: role == "AXTextField" || role == "AXSearchField",
                webEditor: Self.textRoles.contains(role) && isInWebArea(element),
                emptyEditorOnly: emptyEditorOnly,
                ops: TextInsertOps(
                    canAct: canActEsc,
                    stillFocused: stillFocused,
                    isSettable: { [self] in isAttributeSettable(element, $0 as CFString) },
                    value: { [self] in copyStringAttribute(element, kAXValueAttribute as CFString) },
                    selection: { [self] in copySelectedTextRange(element) },
                    write: { AXUIElementSetAttributeValue(element, $0 as CFString, $1 as CFString) }
                )
            )
        }
    }

    static func insertText(
        _ text: String, singleLine: Bool = false, webEditor: Bool = false, emptyEditorOnly: Bool = false,
        canAct: () -> Bool, stillFocused: (() -> Bool)? = nil, isSettable: (String) -> Bool,
        value: () -> String?, selection: () -> CFRange?, write: (String, String) -> AXError
    ) -> Result<Void, AXExecutionError> {
        withoutActuallyEscaping(canAct) { canActEsc in
            withoutActuallyEscaping(isSettable) { isSettableEsc in
                withoutActuallyEscaping(value) { valueEsc in
                    withoutActuallyEscaping(selection) { selectionEsc in
                        withoutActuallyEscaping(write) { writeEsc in
                            insertTextImpl(
                                text, singleLine: singleLine, webEditor: webEditor,
                                emptyEditorOnly: emptyEditorOnly,
                                ops: TextInsertOps(
                                    canAct: canActEsc, stillFocused: stillFocused,
                                    isSettable: isSettableEsc, value: valueEsc,
                                    selection: selectionEsc, write: writeEsc
                                )
                            )
                        }
                    }
                }
            }
        }
    }

    @inline(never)
    private static func insertTextImpl(
        _ text: String, singleLine: Bool, webEditor: Bool, emptyEditorOnly: Bool,
        ops: TextInsertOps
    ) -> Result<Void, AXExecutionError> {
        let canAct = ops.canAct
        let stillFocused = ops.stillFocused
        let isSettable = ops.isSettable
        let value = ops.value
        let selection = ops.selection
        let write = ops.write
        guard canAct(), stillFocused?() ?? true else { return .failure(.cancelled) }
        if emptyEditorOnly {
            // A stale or inaccessible field must not become AXValue replacement.
            guard !webEditor, isSettable(kAXSelectedTextAttribute), value() == "",
                  canAct(), stillFocused?() ?? true
            else { return .failure(.staleTarget("field_changed")) }
            switch write(kAXSelectedTextAttribute, text) {
            case .success:
                return awaitValue(text, canAct: canAct, stillFocused: stillFocused, read: value)
                    ? .success(())
                    : .failure(.effectUnknown)
            case .cannotComplete: return .failure(.effectUnknown)
            default: return .failure(.actionUnsupported("AXType"))
            }
        }
        // Browser textareas can acknowledge AXSelectedText without editing
        // the page. Use the verified value path for an empty web editor.
        let verifyValue = singleLine || webEditor
        if !verifyValue && isSettable(kAXSelectedTextAttribute) {
            guard canAct(), stillFocused?() ?? true else { return .failure(.cancelled) }
            let result = write(kAXSelectedTextAttribute, text)
            if result == .success { return .success(()) }
            if result == .cannotComplete { return .failure(.effectUnknown) }
        }

        // AXValue replaces the entire field. Never rebuild it from a display
        // preview, a failed read or a range outside the complete UTF-16 value.
        guard canAct(), stillFocused?() ?? true else { return .failure(.cancelled) }
        guard isSettable(kAXValueAttribute), let before = value() else {
            return .failure(.actionUnsupported("AXType"))
        }
        guard canAct(), stillFocused?() ?? true else { return .failure(.cancelled) }
        // Preserve an existing rich-text draft. The caller may use bound
        // keyboard delivery here because no write has been attempted.
        if webEditor && !singleLine && !before.isEmpty { return .failure(.actionUnsupported("AXType")) }
        let selected = selection()
        let next: String
        if (before == "\n" || before == "\r\n") && !text.hasPrefix("\n") {
            next = text
        } else if let selected {
            guard let replacement = expectedInsertion(before: before, selected: selected, text: text) else {
                return .failure(.staleTarget("selection_changed"))
            }
            next = replacement
        } else {
            if singleLine && !before.isEmpty { return .failure(.actionUnsupported("AXType")) }
            next = before + text
        }
        guard canAct(), stillFocused?() ?? true else { return .failure(.cancelled) }
        if verifyValue, value() != before { return .failure(.staleTarget("field_changed")) }
        guard canAct(), stillFocused?() ?? true else { return .failure(.cancelled) }
        switch write(kAXValueAttribute, next) {
        case .success:
            guard verifyValue else { return .success(()) }
            // Read back, never reinsert. A slow or silent provider must not
            // release a dependent submit action or trigger a second write.
            for delay in [0, 12_000, 24_000, 48_000] {
                if delay > 0 { usleep(useconds_t(delay)) }
                guard canAct(), stillFocused?() ?? true else { return .failure(.effectUnknown) }
                let observed = value()
                guard canAct(), stillFocused?() ?? true else { return .failure(.effectUnknown) }
                if observed == next { return .success(()) }
                if observed != nil && observed != before { break }
            }
            return .failure(.effectUnknown)
        case .cannotComplete: return .failure(.effectUnknown)
        default: return .failure(.actionUnsupported("AXType"))
        }
    }

    private func deepestElement(in appEl: AXUIElement, pid: pid_t, access: AXWindowAccess,
                                windowID: CGWindowID, at point: CGPoint,
                                isCancelled: () -> Bool) -> AXUIElement? {
        var hitRef: AXUIElement?
        if AXUIElementCopyElementAtPosition(appEl, Float(point.x), Float(point.y), &hitRef) == .success,
           let hit = hitRef, self.windowID(of: hit) == windowID, access.permits(hit, pid: pid) {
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

        guard !isCancelled() else { return nil }
        let windows = copyElementArrayAttribute(appEl, kAXWindowsAttribute as CFString) ?? []
        let main = copyElementAttribute(appEl, kAXMainWindowAttribute as CFString)
        return Self.deepestWindowHit(in: windows + [main].compactMap { $0 }, windowID: windowID, at: point,
            number: { self.windowID(of: $0) }, bounds: { self.elementBounds($0) },
            children: { self.copyElementArrayAttribute($0, kAXChildrenAttribute as CFString) ?? [] },
            allowsNode: { access.permits($0, pid: pid) },
            isCancelled: { isCancelled() || self.currentWindowAccess != access })
    }

    // A smaller control in a sibling window must never win a background hit
    // test. Query the window list once, then walk only the chosen subtree.
    static func deepestWindowHit<Node>(
        in windows: [Node], windowID: CGWindowID, at point: CGPoint,
        number: (Node) -> CGWindowID?, bounds: (Node) -> [Double],
        children: (Node) -> [Node], allowsNode: (Node) -> Bool = { _ in true }, isCancelled: () -> Bool
    ) -> Node? {
        guard windowID != 0, let root = windows.first(where: { !isCancelled() && number($0) == windowID })
        else { return nil }
        var best: (Node, Double)?
        var stack = [root]
        var seen = 0
        while seen < 2000, let node = stack.popLast() {
            guard !isCancelled() else { return nil }
            seen += 1
            guard allowsNode(node) else { continue }
            let b = bounds(node)
            guard b.count == 4, b[2] > 0, b[3] > 0 else { continue }
            let rect = CGRect(x: b[0], y: b[1], width: b[2], height: b[3])
            guard rect.contains(point) else { continue }
            let area = b[2] * b[3]
            if best == nil || area <= best!.1 {
                best = (node, area)
            }
            stack.append(contentsOf: children(node))
        }
        return isCancelled() || !stack.isEmpty ? nil : best?.0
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
            clearTablesLocked()
            guardedRects.removeAll()
        }
    }

    private func clearTablesLocked() {
        pendingLink = nil
        tableRevision &+= 1
        tableGeneration = nil
        planningTableID = nil
        tables.removeAll()
        tableOrder.removeAll()
        stableIDMapper = AXStableIDMapper()
        forceNextKeyframeFlag = true
    }

    private func storeTable(tableId: String, table: ElementTable<AXUIElement>,
                            revision: UInt64) -> Bool {
        lock.lock()
        defer { lock.unlock() }
        guard revision == tableRevision else { return false }
        tables[tableId] = table
        tableOrder.append(tableId)
        while tableOrder.count > maxCachedTables {
            // A clock or animation can churn through the cache during a single
            // model call. Keep that step's handles inside the same fixed budget.
            let oldest = tableOrder.remove(at: tableOrder.first == planningTableID ? 1 : 0)
            tables.removeValue(forKey: oldest)
        }
        return true
    }

    private func lookupElement(tableId: String, index: Int) -> (pid_t, String, StoredElement)? {
        let access = currentWindowAccess
        let entry = lock.withLock { () -> (pid_t, String, StoredElement, UInt64)? in
            let resolvedId = (tableId == "latest" ? tableOrder.last : tableId) ?? tableId
            guard tableGeneration == access.generation,
                  let table = tables[resolvedId], let el = table.elements[index] else { return nil }
            return (table.pid, table.bundleID, el, tableRevision)
        }
        guard let (pid, bundleID, stored, revision) = entry, access.permits(stored.element, pid: pid),
              currentWindowAccess == access, lock.withLock({ tableRevision == revision }) else { return nil }
        return (pid, bundleID, stored)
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
