import AppKit
import Carbon

/// Only identity and focus metadata are checked. Never ask AX for a title,
/// selected text, or value when deciding whether a typed message may leave.
struct TextOnlySurface: Equatable, Sendable {
    let pid: pid_t
    let bundleID: String

    static func unlocked(_ session: [String: Any]?, uid: uid_t = getuid()) -> Bool {
        guard let session,
              session[kCGSessionOnConsoleKey] as? Bool == true,
              session[kCGSessionLoginDoneKey] as? Bool == true,
              (session[kCGSessionUserIDKey] as? NSNumber)?.uint32Value == uid else { return false }
        // macOS normally removes the locked flag on unlock.
        guard let flag = session["CGSSessionScreenIsLocked"] else { return true }
        return flag as? Bool == false
    }

    static func eligible(_ permissions: PermissionsSnapshot) -> Bool {
        permissions.screenRecording == "denied" && permissions.accessibility == "granted"
    }

    func permitsFocus(owner: pid_t, role: String?, subrole: String?, policy: PrivacyPolicy) -> Bool {
        guard pid > 0, owner == pid, !bundleID.isEmpty, let role, role.hasPrefix("AX"), role != "AXUnknown",
              !["com.apple.loginwindow", "com.apple.screensaver.engine", "com.apple.passwords"]
                .contains(bundleID.lowercased()),
              !policy.isProtectedBundleID(bundleID),
              !AXSecurityFilter.isSecureNode(role: role, subrole: subrole) else { return false }
        return true
    }

    static func current(_ permissions: PermissionsSnapshot, policy: PrivacyPolicy) -> Self? {
        func foreground() -> Self? {
            guard unlocked(CGSessionCopyCurrentDictionary() as? [String: Any]),
                  AXIsProcessTrusted(), !CGPreflightScreenCaptureAccess(),
                  let front = NSWorkspace.shared.frontmostApplication, front.isActive, !front.isTerminated,
                  front.processIdentifier > 0, let bundle = front.bundleIdentifier, !bundle.isEmpty,
                  policy.evaluate(frontmostBundleID: bundle) == .allowed,
                  !policy.isProtectedAppName(front.localizedName) else { return nil }
            return Self(pid: front.processIdentifier, bundleID: bundle)
        }
        guard eligible(permissions), let surface = foreground() else { return nil }
        let app = AXUIElementCreateApplication(surface.pid)
        AXUIElementSetMessagingTimeout(app, 0.08)
        func focused() -> AXUIElement? {
            var value: CFTypeRef?
            guard AXUIElementCopyAttributeValue(app, kAXFocusedUIElementAttribute as CFString, &value) == .success,
                  let value, CFGetTypeID(value) == AXUIElementGetTypeID() else { return nil }
            return (value as! AXUIElement)
        }
        guard let node = focused() else { return nil }
        AXUIElementSetMessagingTimeout(node, 0.08)
        var owner: pid_t = 0
        var role: CFTypeRef?
        var subrole: CFTypeRef?
        guard AXUIElementGetPid(node, &owner) == .success,
              AXUIElementCopyAttributeValue(node, kAXRoleAttribute as CFString, &role) == .success else { return nil }
        switch AXUIElementCopyAttributeValue(node, kAXSubroleAttribute as CFString, &subrole) {
        case .success: guard subrole is String else { return nil }
        case .attributeUnsupported, .noValue: break
        default: return nil
        }
        guard surface.permitsFocus(owner: owner, role: role as? String, subrole: subrole as? String, policy: policy),
              let stillFocused = focused(), CFEqual(node, stillFocused), foreground() == surface else { return nil }
        return surface
    }
}

/// Text-only recovery never lifts the microphone or desktop input barrier.
/// Only a fresh, ordinary frame can do that.
struct VoicePrivacy {
    enum SessionBarrier { case locked, inactive, pendingAudioInterruption }
    private var barriers: Set<SessionBarrier> = []
    private var blockedAt: Double?
    private(set) var revision: UInt64 = 0
    private(set) var textOnlySurface: TextOnlySurface?
    var blocked: Bool { blockedAt != nil || !barriers.isEmpty }
    var awaitingUnlock: Bool { !barriers.isEmpty }

    /// Lock notifications can precede updates to the session dictionary.
    /// Neither an AX reply in flight nor an early frame may cross that gap.
    mutating func enter(_ barrier: SessionBarrier) {
        barriers.insert(barrier)
        revision &+= 1
    }

    mutating func leave(_ barrier: SessionBarrier, at time: Double) {
        guard barriers.remove(barrier) != nil else { return }
        suppress(at: time)
    }

    mutating func revokeTextOnly() {
        revision &+= 1
        textOnlySurface = nil
    }

    mutating func suppress(at time: Double) {
        revokeTextOnly()
        blockedAt = max(time, blockedAt ?? time)
    }

    enum TextChange { case grant, revoke, unchanged }

    mutating func reconcileTextOnly(_ surface: TextOnlySurface?, revision expected: UInt64) -> TextChange {
        guard blocked, !awaitingUnlock, revision == expected, textOnlySurface != surface else { return .unchanged }
        if textOnlySurface != nil {
            revokeTextOnly()
            return .revoke
        }
        textOnlySurface = surface
        return .grant
    }

    /// Permission to prepare a mask is not permission to publish a frame.
    /// The ordinary frame still has to pass observe before input or audio can resume.
    func allowsRedaction(_ use: ScreenCaptureManager.RedactionUse) -> Bool {
        if awaitingUnlock { return false }
        if case .secondary = use { return false }
        guard let blockedAt else { return true }
        guard case .ordinary(let sample) = use else { return false }
        return sample.isFinite && sample > blockedAt
    }

    mutating func observe(_ meta: [String: JSONValue]) {
        guard !awaitingUnlock, let blockedAt, let time = meta["capture_monotonic_ms"]?.doubleValue,
              time > blockedAt, meta["secure_input"]?.boolValue != true,
              meta["tile_budget_tier"]?.stringValue != "inspect" else { return }
        revokeTextOnly()
        self.blockedAt = nil
    }

    /// Clears desktop-privacy suppression once a live synchronous policy check confirms
    /// the session is unlocked, active, and neither a protected app nor secure input is active.
    mutating func clearIfUnlockedAndAllowed() {
        guard !awaitingUnlock, blockedAt != nil else { return }
        revokeTextOnly()
        blockedAt = nil
    }
}
