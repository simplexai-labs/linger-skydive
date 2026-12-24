import AppKit
import Carbon

/// Only codes pressed in the editor are retained, never characters or events
/// from another app. A changed focus invalidates repeats but still owns key-up.
struct ComposerKeyHolds {
    enum Repetition { case foreground, editor, discard }
    private var generation: UInt64 = 0
    private var pressed: [CGKeyCode: UInt64] = [:]

    mutating func invalidate() { generation &+= 1 }
    mutating func release(_ code: CGKeyCode) -> Bool { pressed.removeValue(forKey: code) != nil }
    mutating func capture(_ code: CGKeyCode) { pressed[code] = generation }
    func repetition(_ code: CGKeyCode) -> Repetition {
        guard let owner = pressed[code] else { return .foreground }
        return owner == generation ? .editor : .discard
    }
}

// An input method needs an actual NSTextInputClient and its key window.
// Unknown sources take the same path. Only plain keyboard layouts are eligible.
enum ComposerFocus: Equatable {
    case none, native, virtual

    static func resolve(requested: Bool, canRoute: Bool, usingInputMethod: Bool) -> Self {
        guard requested else { return .none }
        return canRoute && !usingInputMethod ? .virtual : .native
    }

    static func needsInputMethod() -> Bool {
        guard Thread.isMainThread,
              let source = TISCopyCurrentKeyboardInputSource()?.takeRetainedValue(),
              let raw = TISGetInputSourceProperty(source, kTISPropertyInputSourceType)
        else { return true }
        let type = Unmanaged<CFString>.fromOpaque(raw).takeUnretainedValue() as String
        return type != kTISTypeKeyboardLayout as String
    }
}

public enum SkydiveFocusMode: String, Sendable, Equatable {
    case none
    case virtual
    case native
}

public struct TargetFocusSnapshot: Sendable, Equatable {
    public let leaseID: UInt64
    public let previousAppPID: pid_t?
    public let previousBundleID: String?
    public let previousWindowID: UInt32?
    public let hasTransientMenuOrPopover: Bool
    public let capturedAtMonotonicMs: Double

    public init(
        leaseID: UInt64,
        previousAppPID: pid_t?,
        previousBundleID: String?,
        previousWindowID: UInt32?,
        hasTransientMenuOrPopover: Bool,
        capturedAtMonotonicMs: Double = SkydiveProtocolConstants.monotonicNowMs()
    ) {
        self.leaseID = leaseID
        self.previousAppPID = previousAppPID
        self.previousBundleID = previousBundleID
        self.previousWindowID = previousWindowID
        self.hasTransientMenuOrPopover = hasTransientMenuOrPopover
        self.capturedAtMonotonicMs = capturedAtMonotonicMs
    }
}

/// Port D (`FocusCoordinator`) three-state launcher focus-lease arbiter integrated
/// into the single unified `OverlayWindowController` (zero duplicate HUD panels):
/// - `.none`: passive non-key HUD (used when collapsed or when preserving an open right-click context menu / popover).
/// - `.virtual`: non-activating composer receiving physical keys routed by active `.cgSessionEventTap`.
/// - `.native`: temporary key-window lease tracked by `focusLeaseID`, invalidated on external app activation,
///   and restored to `previousAppPID` upon dismiss or submit.
public final class FocusCoordinator: @unchecked Sendable {
    private let lock = NSLock()
    private var currentMode: SkydiveFocusMode = .none
    private var activeLeaseID: UInt64 = 0
    private var validReturnLeaseID: UInt64?
    private var currentSnapshot: TargetFocusSnapshot?

    private let ownPID: pid_t
    private let canExclusivelySwallowKeys: @Sendable () -> Bool
    private let isSecureInputActive: @Sendable () -> Bool
    private let targetHasSecureField: @Sendable (pid_t?) -> Bool

    public init(
        ownPID: pid_t = getpid(),
        canExclusivelySwallowKeys: @escaping @Sendable () -> Bool = { false },
        isSecureInputActive: @escaping @Sendable () -> Bool = { IsSecureEventInputEnabled() },
        targetHasSecureField: @escaping @Sendable (pid_t?) -> Bool = { _ in false }
    ) {
        self.ownPID = ownPID
        self.canExclusivelySwallowKeys = canExclusivelySwallowKeys
        self.isSecureInputActive = isSecureInputActive
        self.targetHasSecureField = targetHasSecureField
    }

    public var mode: SkydiveFocusMode {
        lock.withLock { currentMode }
    }

    public var snapshot: TargetFocusSnapshot? {
        lock.withLock { currentSnapshot }
    }

    public var focusLeaseID: UInt64 {
        lock.withLock { activeLeaseID }
    }

    public var hasValidReturnLease: Bool {
        lock.withLock {
            guard let valid = validReturnLeaseID, let snap = currentSnapshot else { return false }
            return valid == snap.leaseID
        }
    }

    public func isVirtualFocusPermitted(targetPID: pid_t? = nil) -> Bool {
        guard canExclusivelySwallowKeys(), !isSecureInputActive() else { return false }
        let checkPID = targetPID ?? lock.withLock { currentSnapshot?.previousAppPID }
        return !targetHasSecureField(checkPID)
    }

    @discardableResult
    public func beginSummonSession(
        frontmostPID: pid_t?,
        frontmostBundleID: String?,
        frontmostWindowID: UInt32?,
        hasTransientMenuOrPopover: Bool,
        preferNativeForIMEOrClick: Bool = false
    ) -> (mode: SkydiveFocusMode, snapshot: TargetFocusSnapshot) {
        let canVirtual = isVirtualFocusPermitted(targetPID: frontmostPID)
        let chosenMode: SkydiveFocusMode
        if hasTransientMenuOrPopover && !canVirtual {
            // Never steal key focus on summon if a right-click context menu or popover is open!
            chosenMode = .none
        } else if preferNativeForIMEOrClick {
            chosenMode = .native
        } else if canVirtual {
            chosenMode = .virtual
        } else {
            chosenMode = .native
        }

        return lock.withLock {
            activeLeaseID &+= 1
            let lease = activeLeaseID
            let resolvedPID = (frontmostPID != nil && frontmostPID != ownPID)
                ? frontmostPID
                : currentSnapshot?.previousAppPID
            let resolvedBundle = (frontmostPID != nil && frontmostPID != ownPID)
                ? (frontmostBundleID ?? currentSnapshot?.previousBundleID)
                : currentSnapshot?.previousBundleID
            let snap = TargetFocusSnapshot(
                leaseID: lease,
                previousAppPID: resolvedPID,
                previousBundleID: resolvedBundle,
                previousWindowID: frontmostWindowID ?? currentSnapshot?.previousWindowID,
                hasTransientMenuOrPopover: hasTransientMenuOrPopover
            )
            currentSnapshot = snap
            validReturnLeaseID = lease
            currentMode = chosenMode
            return (chosenMode, snap)
        }
    }

    @discardableResult
    public func upgradeToNativeFocus() -> SkydiveFocusMode {
        lock.withLock {
            if currentSnapshot == nil {
                activeLeaseID &+= 1
                let snap = TargetFocusSnapshot(
                    leaseID: activeLeaseID,
                    previousAppPID: nil,
                    previousBundleID: nil,
                    previousWindowID: nil,
                    hasTransientMenuOrPopover: false
                )
                currentSnapshot = snap
                validReturnLeaseID = activeLeaseID
            }
            currentMode = .native
            return currentMode
        }
    }

    public func handleExternalApplicationActivated(activatedPID: pid_t?) {
        guard let pid = activatedPID, pid > 0, pid != ownPID else { return }
        lock.withLock {
            if let snap = currentSnapshot, snap.previousAppPID != pid {
                validReturnLeaseID = nil
            }
        }
    }

    public func releaseFocus() -> (wasNative: Bool, returnTargetPID: pid_t?, hadTransientMenu: Bool) {
        lock.withLock {
            let wasNative = (currentMode == .native)
            let snap = currentSnapshot
            let leaseStillValid = (snap != nil && validReturnLeaseID == snap?.leaseID)
            currentMode = .none
            validReturnLeaseID = nil
            let returnPID = (wasNative && leaseStillValid) ? snap?.previousAppPID : nil
            return (wasNative, returnPID, snap?.hasTransientMenuOrPopover ?? false)
        }
    }

    public static func detectTransientMenuOrPopover(forPID targetPID: pid_t?) -> (windowID: UInt32?, hasTransientPopup: Bool) {
        guard let pid = targetPID, pid > 0 else { return (nil, false) }
        var topRegularWindowID: UInt32?
        var foundPopupWindow = false

        if let infoList = CGWindowListCopyWindowInfo([.optionOnScreenOnly], kCGNullWindowID) as? [[String: Any]] {
            let popupMinLayer = Int(CGWindowLevelForKey(.popUpMenuWindow))
            for entry in infoList {
                guard let ownerPID = (entry[kCGWindowOwnerPID as String] as? NSNumber)?.int32Value,
                      ownerPID == pid else {
                    continue
                }
                let layer = entry[kCGWindowLayer as String] as? Int ?? 0
                let alpha = (entry[kCGWindowAlpha as String] as? NSNumber)?.doubleValue ?? 1.0
                guard alpha > 0.01 else { continue }
                if layer >= popupMinLayer {
                    foundPopupWindow = true
                } else if layer == 0, topRegularWindowID == nil,
                          let wid = (entry[kCGWindowNumber as String] as? NSNumber)?.uint32Value {
                    topRegularWindowID = wid
                }
            }
        }

        if foundPopupWindow {
            return (topRegularWindowID, true)
        }

        if AXIsProcessTrusted() {
            let appEl = AXUIElementCreateApplication(pid)
            var focusedRef: CFTypeRef?
            if AXUIElementCopyAttributeValue(appEl, kAXFocusedUIElementAttribute as CFString, &focusedRef) == .success,
               let focused = focusedRef,
               CFGetTypeID(focused) == AXUIElementGetTypeID() {
                var roleRef: CFTypeRef?
                if AXUIElementCopyAttributeValue(focused as! AXUIElement, kAXRoleAttribute as CFString, &roleRef) == .success,
                   let role = roleRef as? String,
                   (role == "AXMenu" || role == "AXMenuItem" || role == "AXPopover") {
                    return (topRegularWindowID, true)
                }
            }
        }

        return (topRegularWindowID, false)
    }
}

/// Value copied only for keys directed at the already focused, visible editor.
/// Reconstruct a local AppKit event. Nothing is posted to other applications.
struct ComposerKey: Sendable {
    let code: UInt16
    let flags: UInt
    let text: String
    let plain: String
    let repeated: Bool

    func event(in window: NSWindow) -> NSEvent? {
        NSEvent.keyEvent(with: .keyDown, location: .zero, modifierFlags: .init(rawValue: flags),
                        timestamp: ProcessInfo.processInfo.systemUptime, windowNumber: window.windowNumber,
                        context: nil, characters: text, charactersIgnoringModifiers: plain,
                        isARepeat: repeated, keyCode: code)
    }
}

extension ComposerEditor {
    func accept(_ key: ComposerKey) {
        guard let window, window.firstResponder === self, !isHiddenOrHasHiddenAncestor,
              let event = key.event(in: window) else { return }
        if event.modifierFlags.contains(.command) {
            // The frontmost application still owns its menu bar. Invoke these
            // standard responder actions on this editor, never on NSApp.
            switch event.charactersIgnoringModifiers?.lowercased() {
            case "a": selectAll(nil)
            case "c": copy(nil)
            case "v": pasteAsPlainText(nil)
            case "x": cut(nil)
            case "z":
                if event.modifierFlags.contains(.shift) { undoManager?.redo() }
                else { undoManager?.undo() }
            default:
                if !performKeyEquivalent(with: event) { keyDown(with: event) }
            }
        } else {
            keyDown(with: event)
        }
    }
}
