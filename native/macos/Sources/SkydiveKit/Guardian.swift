import AppKit
import ApplicationServices
import Carbon

/// A local approval is valid for a single, unchanged native target. Never deserialize
/// this state from a companion message. The check ID on its own grants nothing.
final class NativeGuardian: @unchecked Sendable {
    struct Target: Equatable {
        let frontPID: pid_t
        let pid: pid_t
        let role: String
        let label: String
        let element: AXUIElement
        let selected: [AXUIElement]
        let secure: Bool

        var hasControlIdentity: Bool {
            !label.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty &&
                ["AXButton", "AXLink", "AXMenuItem", "AXPopUpButton", "AXMenuButton",
                 "AXRadioButton", "AXCheckBox", "AXTextField", "AXTextArea", "AXSearchField"].contains(role)
        }

        func blocksUnapprovedInput(keyboardActivation: Bool) -> Bool {
            if secure { return true }
            // Space inside a document scrolls or enters text. Its title may
            // contain the same words as a payment button.
            if keyboardActivation && ["AXWebArea", "AXDocument", "AXWindow", "AXScrollArea",
                                      "AXTextField", "AXSearchField", "AXTextArea"].contains(role) {
                return false
            }
            return NativeGuardian.isSensitive(label)
        }

        static func == (a: Self, b: Self) -> Bool {
            a.frontPID == b.frontPID && a.pid == b.pid && a.role == b.role &&
            a.label == b.label && a.secure == b.secure && CFEqual(a.element, b.element) &&
            a.selected.elementsEqual(b.selected, by: { CFEqual($0, $1) })
        }

        /// Read identity and action labels only. Never fetch AXValue or AXSelectedText.
        static func read(frontPID: pid_t, pid: pid_t, point: CGPoint?, defaultAction: Bool,
                         windowAccess: AXWindowAccess, pinnedWindow: CGWindowID? = nil) -> Self? {
            guard windowAccess.allowsProcess(pid), AXIsProcessTrusted() else { return nil }
            let app = AXUIElementCreateApplication(pid)
            AXUIElementSetMessagingTimeout(app, 0.08)
            var target: AXUIElement?
            if let point {
                guard point.x.isFinite, point.y.isFinite else { return nil }
                let status = AXUIElementCopyElementAtPosition(app, Float(point.x), Float(point.y), &target)
                if status != .success || target == nil {
                    // No semantic node on a visible canvas. Never treat an AX timeout,
                    // permission failure or excluded window as an unlabelled surface.
                    guard let pinnedWindow, pinnedWindow != 0, frontPID == pid,
                          windowAccess.permits(pid: pid, windowID: pinnedWindow),
                          status == .noValue || status == .notImplemented ||
                            status == .attributeUnsupported || status == .success else { return nil }
                    return Self(frontPID: frontPID, pid: pid, role: "AXUnlabelledSurface",
                                label: "", element: app, selected: [], secure: false)
                }
            } else {
                func element(_ owner: AXUIElement, _ attribute: String) -> AXUIElement? {
                    var value: CFTypeRef?
                    guard AXUIElementCopyAttributeValue(owner, attribute as CFString, &value) == .success,
                          let value, CFGetTypeID(value) == AXUIElementGetTypeID() else { return nil }
                    return (value as! AXUIElement)
                }
                if defaultAction, let window = element(app, kAXFocusedWindowAttribute) {
                    guard windowAccess.permits(window, pid: pid) else { return nil }
                    AXUIElementSetMessagingTimeout(window, 0.08)
                    target = element(window, kAXDefaultButtonAttribute)
                }
                if target == nil { target = element(app, kAXFocusedUIElementAttribute) }
            }
            // Child labels are often nested inside the actionable control.
            var last: Self?
            for _ in 0..<4 {
                guard let node = target else { break }
                var owner: pid_t = 0
                guard AXUIElementGetPid(node, &owner) == .success, owner == pid,
                      windowAccess.permits(node, pid: pid) else { return nil }
                AXUIElementSetMessagingTimeout(node, 0.08)
                var items: CFArray?
                let keys = [kAXRoleAttribute, kAXSubroleAttribute, kAXTitleAttribute,
                            kAXDescriptionAttribute, kAXIdentifierAttribute, kAXParentAttribute]
                guard AXUIElementCopyMultipleAttributeValues(node, keys as CFArray, [], &items) == .success,
                      let fields = items as? [AnyObject], fields.count == keys.count,
                      let role = fields[0] as? String else { break }
                let secure = AXSecurityFilter.isSecureNode(role: role, subrole: fields[1] as? String)
                let label = ([last?.label].compactMap { $0 } + fields[2...4].compactMap { $0 as? String })
                    .joined(separator: " ")
                var selected: [AXUIElement] = []
                if point == nil && !secure && ["AXOutline", "AXTable", "AXList", "AXBrowser"].contains(role) {
                    var children: CFArray?
                    if AXUIElementCopyAttributeValues(node, kAXSelectedChildrenAttribute as CFString, 0, 65, &children) == .success,
                       let snapshot = children as? [AXUIElement] {
                        guard snapshot.count <= 64,
                              snapshot.allSatisfy({ windowAccess.permits($0, pid: pid) }) else { return nil }
                        selected = snapshot
                    }
                }
                let result = Self(frontPID: frontPID, pid: pid, role: role, label: label,
                                  element: node, selected: selected, secure: secure)
                if secure || point == nil || role != "AXStaticText" && role != "AXImage" && role != "AXGroup" {
                    return result
                }
                last = result
                guard CFGetTypeID(fields[5]) == AXUIElementGetTypeID() else { break }
                target = (fields[5] as! AXUIElement)
            }
            return last
        }
    }

    /// The AX identity of a containing web page is not the identity of the
    /// control drawn on it. A point inside a container also needs pixels.
    struct Evidence {
        let target: Target
        let destination: Target?
        let patches: [GuardianPatch]

        init(_ target: Target, destination: Target? = nil, patches: [GuardianPatch] = []) {
            self.target = target
            self.destination = destination
            self.patches = patches
        }

        var needsPatch: Bool { !target.hasControlIdentity || destination?.hasControlIdentity == false }

        func matches(_ other: Self) -> Bool {
            target == other.target && destination == other.destination &&
                patches.count == other.patches.count &&
                zip(patches, other.patches).allSatisfy { $0.matches($1) }
        }
    }

    // The queue owns AX reads. The event tap only reserves a visible prompt.
    struct Permit: @unchecked Sendable {
        let request: ConfirmRequestPayload
        let evidence: Evidence
        let revision: UInt64
        let expires: Double
        let epoch: UInt64
        var targetPatchHash: UInt64? { evidence.patches.first?.targetPatchHash }
    }

    struct Resolution {
        let request: ConfirmRequestPayload
        let approved: Bool
        var stale = false
    }

    private let lock = NSLock()
    private var stagingCheck: String?
    private var pending: Permit?
    private var shown = false
    private var checking = false
    private var approved: Permit?
    private var epoch: UInt64 = 0

    var isPending: Bool { lock.withLock { pending != nil } }
    var currentEpoch: UInt64 { lock.withLock { epoch } }

    func reserveStage(checkID: String) -> UInt64 {
        lock.withLock {
            stagingCheck = checkID
            epoch &+= 1
            return epoch
        }
    }

    /// Only accept the same global points that will be used for injection.
    /// No secondary coordinate interpretation or implicit cursor fallback.
    static func points(for command: ComputerCommand) -> [CGPoint]? {
        let verb = command.verb.lowercased()
        guard let start = command.target else {
            let mouseHold = verb == "hold" && command.args.first?.stringValue?.lowercased() == "mouse"
            return verb == "click" || verb == "drag" || mouseHold ||
                command.endTarget != nil || command.element != nil ? nil : []
        }
        func point(_ target: CommandTargetPoint) -> CGPoint? {
            guard (target.space ?? "points") == "points", target.x.isFinite, target.y.isFinite else { return nil }
            return CGPoint(x: target.x, y: target.y)
        }
        guard let first = point(start) else { return nil }
        if verb == "drag" {
            guard let end = command.endTarget, start.display == end.display, let last = point(end) else { return nil }
            return [first, last]
        }
        return command.endTarget == nil ? [first] : nil
    }

    func stage(_ request: ConfirmRequestPayload, evidence: Evidence, revision: UInt64,
               ifUnchanged expectedEpoch: UInt64? = nil,
               now: Double = SkydiveProtocolConstants.monotonicNowMs()) -> Bool {
        let target = evidence.target
        guard let points = Self.points(for: request.command),
              (points.count == 2) == (evidence.destination != nil),
              points.isEmpty || (request.frameSeq ?? 0) > 0,
              request.targetPatchHash == nil else { return false }
        if let end = evidence.destination {
            guard !end.secure, end.pid == target.pid, end.frontPID == target.frontPID else { return false }
        }
        if !points.isEmpty && evidence.needsPatch {
            guard request.mode == .drive, request.inputCapturePID == target.pid,
                  evidence.patches.count == points.count else { return false }
        } else if !evidence.patches.isEmpty { return false }
        return lock.withLock {
            guard pending == nil, expectedEpoch == nil || expectedEpoch == epoch,
                  !target.secure, !request.confirmId.isEmpty, !request.cmdId.isEmpty,
                  !request.checkId.isEmpty, request.frameGen > 0, request.countdownS > 0,
                  request.countdownS <= 30, request.mode == .drive || request.mode == .background,
                  request.inputCapturePID == nil || target.pid == request.inputCapturePID,
                  request.mode == .background || target.pid == target.frontPID,
                  request.command.verb.lowercased() != "double", (request.command.clickCount ?? 1) == 1 else { return false }
            epoch &+= 1
            approved = nil
            shown = false
            checking = false
            stagingCheck = nil
            var local = request
            local.targetPatchHash = evidence.patches.first?.targetPatchHash
            pending = Permit(request: local, evidence: evidence, revision: revision,
                             expires: now + request.countdownS * 1_000, epoch: epoch)
            return true
        }
    }

    func didShow(_ id: String) -> Bool {
        lock.withLock {
            guard pending?.request.confirmId == id else { return false }
            shown = true
            return true
        }
    }

    func cancel(id: String? = nil, checkID: String? = nil) -> Resolution? {
        lock.withLock {
            if let id, pending?.request.confirmId != id { return nil }
            if let checkID, stagingCheck != checkID && pending?.request.checkId != checkID &&
                approved?.request.checkId != checkID { return nil }
            stagingCheck = nil
            let old = pending
            pending = nil
            approved = nil
            checking = false
            shown = false
            epoch &+= 1
            return old.map { Resolution(request: $0.request, approved: false) }
        }
    }

    /// Called only for an unmodified hardware Tab. Do not block the event tap on AX or a capture.
    func beginTab() -> Permit? {
        lock.withLock {
            guard let pending, shown, !checking else { return nil }
            checking = true
            return pending
        }
    }

    func finishTab(_ permit: Permit, live: Evidence?, revision: UInt64, frame: UInt64,
                   now: Double = SkydiveProtocolConstants.monotonicNowMs()) -> Resolution? {
        let matches = isCurrent(permit, live: live, revision: revision, frame: frame, now: now)
        return lock.withLock {
            guard checking, shown, pending?.epoch == permit.epoch, epoch == permit.epoch else { return nil }
            pending = nil
            shown = false
            checking = false
            approved = matches ? permit : nil
            if !matches { epoch &+= 1 }
            return Resolution(request: permit.request, approved: matches, stale: !matches)
        }
    }

    /// Consume before dispatch, even when the request was changed. No batch, stream,
    /// alternate process or second mouse-down can share the approval.
    func claim(_ payload: ComputerCommandsPayload,
               now: Double = SkydiveProtocolConstants.monotonicNowMs()) -> Permit? {
        lock.withLock {
            guard let grant = approved else { return nil }
            approved = nil
            let request = grant.request
            guard now < grant.expires, grant.epoch == epoch, payload.checkId == request.checkId,
                  payload.cmdId == request.cmdId, payload.cmds == [request.command],
                  payload.streamUpdates?.isEmpty != false, payload.mode == request.mode,
                  payload.inputCapturePID == request.inputCapturePID,
                  payload.targetBundleId == request.targetBundleId,
                  request.frameSeq == nil || payload.frameSeq == request.frameSeq,
                  payload.frameGen == request.frameGen else { return nil }
            return grant
        }
    }

    func isLive(_ permit: Permit, revision: UInt64, frame: UInt64,
                now: Double = SkydiveProtocolConstants.monotonicNowMs()) -> Bool {
        permit.revision == revision && permit.request.frameGen == frame && now < permit.expires &&
            permit.request.expiresAtMs.map { Date().timeIntervalSince1970 * 1000 < $0 } != false &&
            currentEpoch == permit.epoch
    }

    func isCurrent(_ permit: Permit, live: Evidence?, revision: UInt64, frame: UInt64,
                   now: Double = SkydiveProtocolConstants.monotonicNowMs()) -> Bool {
        guard let live, permit.evidence.matches(live) else { return false }
        return isLive(permit, revision: revision, frame: frame, now: now)
    }

    static func isPhysicalTab(_ event: CGEvent, active: Bool, capturing: Bool, secure: Bool,
                              hidType: UInt32?) -> Bool {
        active && !capturing && !secure && event.type == .keyDown &&
            event.getIntegerValueField(.keyboardEventKeycode) == Int64(kVK_Tab) &&
            event.getIntegerValueField(.keyboardEventAutorepeat) == 0 &&
            event.getIntegerValueField(.eventSourceUserData) != SkydiveProtocolConstants.syntheticEventMagic &&
            event.getIntegerValueField(.eventSourceUnixProcessID) == 0 &&
            event.flags.intersection([.maskCommand, .maskControl, .maskShift, .maskAlternate, .maskSecondaryFn]).isEmpty &&
            hidType == 3 // kIOHIDEventTypeKeyboard
    }

    // Use the same key resolver as the actual event sender, including aliases.
    static func activationKey(_ command: ComputerCommand) -> CGKeyCode? {
        guard ["press", "hold"].contains(command.verb.lowercased()), command.element == nil,
              let key = command.args.first?.stringValue, !key.contains("+"),
              let stroke = KeyboardLayout.shared.resolveStroke(key.trimmingCharacters(in: .whitespaces).lowercased()),
              [kVK_Space, kVK_Return, kVK_ANSI_KeypadEnter].contains(Int(stroke.code)) else { return nil }
        return stroke.code
    }

    static func isDefaultAction(_ command: ComputerCommand) -> Bool {
        guard let code = activationKey(command) else { return false }
        return code != CGKeyCode(kVK_Space)
    }

    // Keep in sync with the core SafetyGate. A label can mix English and Han scripts.
    static func isSensitive(_ value: String, editing: Bool = false) -> Bool {
        let normalized = value.precomposedStringWithCompatibilityMapping
            .replacingOccurrences(of: #"\p{Default_Ignorable_Code_Point}"#, with: "", options: .regularExpression)
        let operation = #"(?<![a-z0-9_])(?:rm|rmdir|unlink|trash|erase|delete|remove|move\s+to\s+(?:the\s+)?bin|empty\s+bin|pay|payment|purchase|buy|checkout|transfer|wire|(?:place|submit)\s+order|format|destroy|uninstall|revoke|publish|(?:sign|log)[\s-]*out|(?:cancel|close|deactivate)\s+account)(?![a-z0-9_])"#
        let activationOnly = #"(?<![a-z0-9_])(?:send|resend)(?![a-z0-9_])"#
        if normalized.range(of: operation, options: [.regularExpression, .caseInsensitive]) != nil ||
            (!editing && normalized.range(of: activationOnly, options: [.regularExpression, .caseInsensitive]) != nil) {
            return true
        }
        let compact = normalized.replacingOccurrences(of: #"\s+"#, with: "", options: .regularExpression)
        let chinese = "\u{79fb}\u{5230}\u{5e9f}\u{7eb8}\u{7bd3}|\u{79fb}\u{81f3}\u{5e9f}\u{7eb8}\u{7bd3}|" +
            "\u{6e05}\u{5012}\u{5e9f}\u{7eb8}\u{7bd3}|\u{6e05}\u{7a7a}\u{5e9f}\u{7eb8}\u{7bd3}|" +
            "\u{6e05}\u{7a7a}\u{56de}\u{6536}\u{7ad9}|\u{786e}\u{8ba4}\u{53d1}\u{9001}|" +
            "\u{63d0}\u{4ea4}\u{8ba2}\u{5355}|\u{7acb}\u{5373}\u{8d2d}\u{4e70}|\u{7acb}\u{5373}\u{652f}\u{4ed8}|" +
            "\u{786e}\u{8ba4}\u{652f}\u{4ed8}|\u{786e}\u{8ba4}\u{8f6c}\u{8d26}|\u{64a4}\u{9500}\u{6743}\u{9650}|" +
            "\u{9000}\u{51fa}\u{767b}\u{5f55}|\u{6ce8}\u{9500}\u{8d26}\u{53f7}|\u{683c}\u{5f0f}\u{5316}|" +
            "\u{5220}\u{9664}|\u{4ed8}\u{6b3e}|\u{652f}\u{4ed8}|\u{8f6c}\u{8d26}|\u{8d2d}\u{4e70}|" +
            "\u{7ed3}\u{8d26}|\u{4e0b}\u{5355}|\u{53d1}\u{9001}|\u{7fa4}\u{53d1}|\u{53d1}\u{5e03}|" +
            "\u{62b9}\u{6389}|\u{9500}\u{6bc1}|\u{5378}\u{8f7d}|\u{540a}\u{9500}|\u{767b}\u{51fa}|" +
            "\u{91cd}\u{53d1}"
        return compact.range(of: chinese, options: .regularExpression) != nil
    }

    static func requiresApproval(_ command: ComputerCommand, bundle: String?, held: [String]) -> Bool {
        let arg = command.args.last?.stringValue ?? ""
        switch command.verb.lowercased() {
        case "press", "hold":
            let combo = command.args.first?.stringValue ?? ""
            let parts = held + combo.lowercased().split(separator: "+").map { $0.trimmingCharacters(in: .whitespaces) }
            let modifiers = Set(parts.compactMap(ModifierTracker.normalizeModifier))
            if parts.contains(where: { ["backspace", "delete", "forwarddelete", "del"].contains($0) }) {
                return modifiers.contains("cmd") || bundle?.lowercased() == "com.apple.finder" ||
                    modifiers.contains("shift") && (parts.contains("forwarddelete") || parts.contains("del"))
            }
            return modifiers.contains("cmd") && (parts.contains("return") || parts.contains("enter") ||
                modifiers.contains("shift") && parts.contains("d"))
        case "type", "set_value":
            return arg.contains("\n") || arg.contains("\r") || isSensitive(arg, editing: true)
        case "menu":
            return isSensitive(arg)
        default:
            return false
        }
    }
}
