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
                         windowAccess: AXWindowAccess) -> Self? {
            guard windowAccess.allowsProcess(pid), AXIsProcessTrusted() else { return nil }
            let app = AXUIElementCreateApplication(pid)
            AXUIElementSetMessagingTimeout(app, 0.08)
            var target: AXUIElement?
            if let point {
                guard point.x.isFinite, point.y.isFinite,
                      AXUIElementCopyElementAtPosition(app, Float(point.x), Float(point.y), &target) == .success
                else { return nil }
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

    struct Permit {
        let request: ConfirmRequestPayload
        let target: Target
        let revision: UInt64
        let expires: Double
        let epoch: UInt64
    }

    struct Resolution {
        let request: ConfirmRequestPayload
        let approved: Bool
    }

    private let lock = NSLock()
    private var pending: Permit?
    private var shown = false
    private var approved: Permit?
    private var epoch: UInt64 = 0

    var isPending: Bool { lock.withLock { pending != nil } }

    func stage(_ request: ConfirmRequestPayload, target: Target, revision: UInt64,
               now: Double = SkydiveProtocolConstants.monotonicNowMs()) -> Bool {
        lock.withLock {
            guard pending == nil, !target.secure, !request.confirmId.isEmpty, !request.cmdId.isEmpty,
                  !request.checkId.isEmpty, request.frameGen > 0, request.countdownS > 0,
                  request.countdownS <= 30, request.mode == .drive || request.mode == .background,
                  request.inputCapturePID == nil || target.pid == request.inputCapturePID,
                  request.mode == .background || target.pid == target.frontPID,
                  request.command.verb != "double", (request.command.clickCount ?? 1) == 1 else { return false }
            epoch &+= 1
            approved = nil
            shown = false
            pending = Permit(request: request, target: target, revision: revision,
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

    /// Only the event tap may request approval. The UI and wire can only cancel.
    func resolve(tab: Bool, id: String? = nil, checkID: String? = nil,
                 now: Double = SkydiveProtocolConstants.monotonicNowMs()) -> Resolution? {
        lock.withLock {
            if let id, pending?.request.confirmId != id { return nil }
            if let checkID, pending?.request.checkId != checkID && approved?.request.checkId != checkID { return nil }
            guard let current = pending else {
                approved = nil
                epoch &+= 1
                return nil
            }
            pending = nil
            let accepted = tab && shown && now < current.expires
            approved = accepted ? current : nil
            shown = false
            return Resolution(request: current.request, approved: accepted)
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
                  payload.frameGen == request.frameGen else { return nil }
            return grant
        }
    }

    func isCurrent(_ permit: Permit, target: Target?, revision: UInt64, frame: UInt64,
                   now: Double = SkydiveProtocolConstants.monotonicNowMs()) -> Bool {
        target == permit.target && revision == permit.revision && permit.request.frameGen == frame &&
            now < permit.expires && lock.withLock { epoch == permit.epoch }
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

    static func isSensitive(_ value: String) -> Bool {
        let normalized = value.precomposedStringWithCompatibilityMapping
            .replacingOccurrences(of: "[\u{200B}-\u{200D}\u{FEFF}]", with: "", options: .regularExpression)
        return normalized.range(of: #"\b(rm|rmdir|unlink|erase|trash|delete|remove|move\s+to\s+(?:the\s+)?bin|empty\s+bin|pay|payment|purchase|buy|checkout|transfer|wire|place\s+order)\b|\#u{5220}\#u{9664}|\#u{79FB}[\#u{5230}\#u{81F3}]\#u{5E9F}\#u{7EB8}\#u{7BD3}|\#u{6E05}[\#u{5012}\#u{7A7A}]\#u{5E9F}\#u{7EB8}\#u{7BD3}|\#u{6E05}\#u{7A7A}\#u{56DE}\#u{6536}\#u{7AD9}|\#u{4ED8}\#u{6B3E}|\#u{652F}\#u{4ED8}|\#u{8F6C}\#u{8D26}|\#u{8D2D}\#u{4E70}|\#u{7ED3}\#u{8D26}|\#u{4E0B}\#u{5355}"#,
                                options: [.regularExpression, .caseInsensitive]) != nil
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
            return arg.contains("\n") || arg.contains("\r") || isSensitive(arg)
        case "menu":
            return isSensitive(arg)
        default:
            return false
        }
    }
}
