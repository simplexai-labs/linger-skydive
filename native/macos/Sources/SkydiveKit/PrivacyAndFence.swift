import Carbon
import CoreGraphics
import Foundation

public enum PrivacySuppressionReason: String, Equatable, Sendable {
    case protectedApp = "protected_app"
    case secureInput = "secure_input"
}

public enum PrivacyGateDecision: Equatable, Sendable {
    case allowed
    case suppressed(PrivacySuppressionReason)
}

public final class PrivacyPolicy: @unchecked Sendable {
    /// Exact match of Linger's `ProtectedMacAppBundleIDs` in
    /// `apps/computer/local-daemon/internal/permission/allowlist.go`.
    public static let defaultProtectedBundleIDs: Set<String> = [
        "com.apple.systempreferences",
        "com.apple.keychainaccess",
        "com.apple.securityagent",
        "com.apple.usernotificationcenter",
    ]

    public static let protectedAppNames: Set<String> = [
        "keychain access",
        "system settings",
        "system preferences",
        "securityagent",
        "passwords",
        "usernotificationcenter",
    ]

    private let lock = NSLock()
    private var protectedBundleIDs: Set<String>
    private let sessionBlocked: @Sendable () -> Bool

    public init(additionalBundleIDs: [String] = [], sessionBlocked: @escaping @Sendable () -> Bool = { false }) {
        self.sessionBlocked = sessionBlocked
        var combined = Self.defaultProtectedBundleIDs
        for item in additionalBundleIDs {
            let trimmed = item.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
            if !trimmed.isEmpty {
                combined.insert(trimmed)
            }
        }
        self.protectedBundleIDs = combined
    }

    public func updateProtectedBundleIDs(_ ids: [String]) {
        lock.lock()
        defer { lock.unlock() }
        var combined = Self.defaultProtectedBundleIDs
        for item in ids {
            let trimmed = item.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
            if !trimmed.isEmpty {
                combined.insert(trimmed)
            }
        }
        protectedBundleIDs = combined
    }

    public func isProtectedBundleID(_ bundleID: String?) -> Bool {
        guard let raw = bundleID?.trimmingCharacters(in: .whitespacesAndNewlines), !raw.isEmpty else {
            return false
        }
        let lower = raw.lowercased()
        lock.lock()
        defer { lock.unlock() }
        return protectedBundleIDs.contains(lower)
    }

    public func isProtectedAppName(_ nameOrPath: String?) -> Bool {
        guard let raw = nameOrPath?.trimmingCharacters(in: .whitespacesAndNewlines), !raw.isEmpty else {
            return false
        }
        let base = URL(fileURLWithPath: raw).lastPathComponent
        let stripped = base.lowercased().hasSuffix(".app")
            ? String(base.dropLast(4)).lowercased()
            : base.lowercased()
        return Self.protectedAppNames.contains(stripped)
    }

    public func evaluate(
        frontmostBundleID: String?,
        secureInputChecker: () -> Bool = { IsSecureEventInputEnabled() }
    ) -> PrivacyGateDecision {
        if isProtectedBundleID(frontmostBundleID) {
            return .suppressed(.protectedApp)
        }
        if sessionBlocked() || secureInputChecker() {
            return .suppressed(.secureInput)
        }
        return .allowed
    }

    static func unavailable(_ session: [String: Any]?) -> Bool {
        guard let session, session[kCGSessionOnConsoleKey] as? Bool == true else { return true }
        return session["CGSSessionScreenIsLocked"] as? Bool == true
    }

    static func desktopUnavailable() -> Bool {
        unavailable(CGSessionCopyCurrentDictionary() as? [String: Any])
    }
}

public struct DisplayFrameSnapshot: Equatable, Sendable {
    public let frameGen: UInt64
    public let displayID: UInt32
    public let displayRect: CGRect
    public let frameWidth: Int
    public let frameHeight: Int
    public let scale: Double
}

extension ComputerCommandsPayload {
    // The host's final drain has no observation or action target. A bundle can
    // identify the original hold, but cannot select a recipient for the up.
    var isHeldInputCleanup: Bool {
        (mode == .drive || mode == .background) && !cmdId.isEmpty &&
        checkId == nil && inputCapturePID == nil && inputCaptureMonotonicMs == nil &&
        inputCaptureNtpMs == nil && sleepMode == nil && streamUpdates?.isEmpty != false &&
        cmds == [ComputerCommand(line: "release all", verb: "release", args: [.string("all")])]
    }
}

public final class DisplayFrameFence: @unchecked Sendable {
    private let lock = NSLock()
    private var currentGen: UInt64 = 0
    private var latestSeq: UInt64 = 0
    private var activeDisplayID: UInt32 = 0
    private var activeDisplayRect: CGRect = .zero
    private var frameWidth: Int = 0
    private var frameHeight: Int = 0
    private var scale: Double = 1.0

    public init() {}

    @discardableResult
    public func recordFrame(
        displayID: UInt32,
        displayRect: CGRect,
        frameWidth: Int,
        frameHeight: Int,
        scale: Double
    ) -> (snapshot: DisplayFrameSnapshot, switchedDisplay: Bool) {
        lock.lock()
        defer { lock.unlock() }
        let rectChanged = activeDisplayRect.width > 0 && (
            abs(activeDisplayRect.origin.x - displayRect.origin.x) > 4.0 ||
            abs(activeDisplayRect.origin.y - displayRect.origin.y) > 4.0 ||
            abs(activeDisplayRect.width - displayRect.width) > 4.0 ||
            abs(activeDisplayRect.height - displayRect.height) > 4.0
        )
        let switched = (activeDisplayID != 0 && activeDisplayID != displayID) || rectChanged || currentGen == 0
        if switched {
            currentGen += 1
        }
        activeDisplayID = displayID
        activeDisplayRect = displayRect
        self.frameWidth = max(1, frameWidth)
        self.frameHeight = max(1, frameHeight)
        self.scale = max(1.0, scale)
        latestSeq += 1
        let snap = DisplayFrameSnapshot(
            frameGen: currentGen,
            displayID: displayID,
            displayRect: displayRect,
            frameWidth: self.frameWidth,
            frameHeight: self.frameHeight,
            scale: self.scale
        )
        return (snap, switched)
    }

    public func bumpGeneration() -> UInt64 {
        lock.lock()
        defer { lock.unlock() }
        currentGen += 1
        return currentGen
    }

    public func currentSnapshot() -> DisplayFrameSnapshot {
        lock.lock()
        defer { lock.unlock() }
        return DisplayFrameSnapshot(
            frameGen: currentGen,
            displayID: activeDisplayID,
            displayRect: activeDisplayRect,
            frameWidth: frameWidth,
            frameHeight: frameHeight,
            scale: scale
        )
    }

    /// Rejects commands whose `frame_gen` lags behind the active display generation.
    public func validate(commandFrameGen: UInt64) -> Bool {
        lock.lock()
        defer { lock.unlock() }
        if currentGen == 0 || commandFrameGen == 0 {
            return true
        }
        return commandFrameGen >= currentGen
    }
}

public enum CoordinateSpace: String, Sendable {
    case norm1000
    case pixels
    case points
}

public enum CoordinateMapper {
    /// Maps a point from `norm1000`, `pixels`, or `points` into macOS global display points.
    public static func toGlobalPoint(
        x: Double,
        y: Double,
        space: CoordinateSpace,
        snapshot: DisplayFrameSnapshot
    ) -> CGPoint {
        let rect = snapshot.displayRect.width > 0 && snapshot.displayRect.height > 0
            ? snapshot.displayRect
            : CGRect(x: 0, y: 0, width: 1440, height: 900)

        switch space {
        case .norm1000:
            let nx = max(0.0, min(1000.0, x)) / 1000.0
            let ny = max(0.0, min(1000.0, y)) / 1000.0
            return CGPoint(
                x: rect.origin.x + nx * rect.width,
                y: rect.origin.y + ny * rect.height
            )
        case .pixels:
            let fw = Double(max(1, snapshot.frameWidth))
            let fh = Double(max(1, snapshot.frameHeight))
            let nx = max(0.0, min(fw, x)) / fw
            let ny = max(0.0, min(fh, y)) / fh
            return CGPoint(
                x: rect.origin.x + nx * rect.width,
                y: rect.origin.y + ny * rect.height
            )
        case .points:
            return CGPoint(x: x, y: y)
        }
    }

    public static func toGlobalRect(
        x: Double,
        y: Double,
        width: Double,
        height: Double,
        space: CoordinateSpace,
        snapshot: DisplayFrameSnapshot
    ) -> CGRect {
        let topLeft = toGlobalPoint(x: x, y: y, space: space, snapshot: snapshot)
        let bottomRight = toGlobalPoint(x: x + width, y: y + height, space: space, snapshot: snapshot)
        return CGRect(
            x: topLeft.x,
            y: topLeft.y,
            width: max(1.0, bottomRight.x - topLeft.x),
            height: max(1.0, bottomRight.y - topLeft.y)
        )
    }
}
