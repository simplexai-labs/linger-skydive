import AVFoundation
import AppKit
import ApplicationServices
import CoreGraphics
import Foundation
import os

public enum SkydivePermissionKind: String, Codable, Sendable {
    case screenRecording = "screen_recording"
    case accessibility
    case microphone
}

public enum SkydivePermissionAction: String, Codable, Sendable {
    case prompt
    case openSettings = "open_settings"
    case relaunch
}

/// A direct CLI child can inherit privacy attribution from the app that
/// started the CLI. Requesting access with no usage string aborts the child.
/// This preflight is only for first prompts. The OS still decides access.
enum AudioPrivacyPrompt: String {
    case microphone = "NSMicrophoneUsageDescription"
    case speech = "NSSpeechRecognitionUsageDescription"

    enum Launcher {
        case application(String?)
        case process(parent: pid_t)
    }

    // An embedded launcher and its containing app may have different plists.
    static func usage(in bundle: URL, read: (URL) -> String?) -> String? {
        guard bundle.pathExtension.lowercased() == "app" else { return nil }
        var url = bundle
        var usage: String?
        while url.path != "/" && !url.path.isEmpty {
            if url.pathExtension.lowercased() == "app" {
                guard let value = read(url), !value.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                else { return nil }
                usage = value
            }
            url.deleteLastPathComponent()
        }
        return usage
    }

    static func permitsPrompt(usage: String?, parent: pid_t, lookup: (pid_t) -> Launcher?) -> Bool {
        func declared(_ text: String?) -> Bool {
            text?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty == false
        }
        guard declared(usage) else { return false }
        if parent == 1 { return true } // Launched as its own app.
        var pid = parent
        for _ in 0..<16 {
            guard pid > 1, let entry = lookup(pid) else { return false }
            switch entry {
            case .application(let description): return declared(description)
            case .process(let next): pid = next
            }
        }
        return false
    }

    var canPrompt: Bool {
        func usage(_ url: URL) -> String? {
            Self.usage(in: url) { Bundle(url: $0)?.object(forInfoDictionaryKey: rawValue) as? String }
        }
        return Self.permitsPrompt(usage: usage(Bundle.main.bundleURL), parent: getppid()) { pid in
            if let url = NSRunningApplication(processIdentifier: pid)?.bundleURL, url.pathExtension.lowercased() == "app" {
                return .application(usage(url))
            }
            var info = kinfo_proc()
            var size = MemoryLayout.size(ofValue: info)
            var query: [Int32] = [CTL_KERN, KERN_PROC, KERN_PROC_PID, pid]
            guard sysctl(&query, 4, &info, &size, nil, 0) == 0, size == MemoryLayout.size(ofValue: info) else { return nil }
            return .process(parent: info.kp_eproc.e_ppid)
        }
    }
}

public final class PermissionsManager: @unchecked Sendable {
    private struct ScreenCaptureAccessCacheState {
        var granted: Bool?
        var checkedAtMs: Double = 0
        var probe: @Sendable () -> Bool = { CGPreflightScreenCaptureAccess() }
    }

    private static let screenCaptureAccessCache = OSAllocatedUnfairLock(
        initialState: ScreenCaptureAccessCacheState()
    )
    public static let defaultScreenCaptureAccessCacheTTLMs: Double = 5_000

    /// Cached wrapper around `CGPreflightScreenCaptureAccess()` so hot video/frame
    /// callbacks avoid issuing synchronous `tccd` Mach IPCs on every frame while
    /// permission queries, stream starts, and prompts still refresh immediately.
    public static func cachedScreenCaptureAccess(
        maxAgeMs: Double = defaultScreenCaptureAccessCacheTTLMs,
        forceRefresh: Bool = false,
        nowMs: Double? = nil
    ) -> Bool {
        let now = nowMs ?? SkydiveProtocolConstants.monotonicNowMs()
        let lookup = screenCaptureAccessCache.withLock { state -> (Bool?, (@Sendable () -> Bool)?) in
            if !forceRefresh,
               let cached = state.granted,
               maxAgeMs > 0,
               now - state.checkedAtMs >= 0,
               now - state.checkedAtMs < maxAgeMs {
                return (cached, nil)
            }
            return (nil, state.probe)
        }
        if let cached = lookup.0 {
            return cached
        }
        let fresh = (lookup.1 ?? { CGPreflightScreenCaptureAccess() })()
        screenCaptureAccessCache.withLock { state in
            if state.granted == nil || now >= state.checkedAtMs {
                state.granted = fresh
                state.checkedAtMs = now
            }
        }
        return fresh
    }

    static func setScreenCaptureAccessProbeForTesting(_ probe: (@Sendable () -> Bool)?) {
        screenCaptureAccessCache.withLock { state in
            state.granted = nil
            state.checkedAtMs = 0
            state.probe = probe ?? { CGPreflightScreenCaptureAccess() }
        }
    }

    static func invalidateScreenCaptureAccessCacheForTesting() {
        screenCaptureAccessCache.withLock { state in
            state.granted = nil
            state.checkedAtMs = 0
        }
    }

    private let initialScreenRecordingGranted: Bool
    private let lock = NSLock()
    private var screenRecordingPrompted = false

    public init() {
        self.initialScreenRecordingGranted = Self.cachedScreenCaptureAccess(forceRefresh: true)
    }

    public func currentStatus() -> PermissionsSnapshot {
        let screenOK = Self.cachedScreenCaptureAccess(forceRefresh: true)
        let axOK = AXIsProcessTrusted()
        let micStatus = AVCaptureDevice.authorizationStatus(for: .audio)
        let prompted = lock.withLock { screenRecordingPrompted }

        let screenState = screenOK ? "granted" : "denied"
        let axState = axOK ? "granted" : "denied"
        let micState: String
        switch micStatus {
        case .authorized:
            micState = "granted"
        case .notDetermined:
            micState = "not_determined"
        case .denied, .restricted:
            micState = "denied"
        @unknown default:
            micState = "denied"
        }

        // macOS caches Screen Recording denials per process until relaunch, so once
        // the user has been prompted or sent to System Settings while denied, a
        // relaunch is required for any new grant to take effect.
        let relaunchRequired = !initialScreenRecordingGranted && (screenOK || prompted)

        return PermissionsSnapshot(
            screenRecording: screenState,
            accessibility: axState,
            microphone: micState,
            relaunchRequired: relaunchRequired
        )
    }

    /// Returns true when macOS will silently no-op `AVCaptureDevice.requestAccess(for: .audio)`
    /// because authorization was already denied or restricted, requiring System Settings.
    public static func shouldOpenSettingsFallback(for micStatus: AVAuthorizationStatus) -> Bool {
        micStatus == .denied || micStatus == .restricted
    }

    public func handlePrompt(
        permission: SkydivePermissionKind,
        action: SkydivePermissionAction,
        completion: @escaping @Sendable (PermissionsSnapshot) -> Void
    ) {
        switch action {
        case .openSettings:
            if permission == .screenRecording && !Self.cachedScreenCaptureAccess(forceRefresh: true) {
                lock.withLock { screenRecordingPrompted = true }
            }
            openSystemSettings(for: permission)
            completion(currentStatus())

        case .relaunch:
            completion(currentStatus())
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.15) {
                self.relaunchSelf()
            }

        case .prompt:
            switch permission {
            case .screenRecording:
                let granted = CGRequestScreenCaptureAccess()
                if !granted && !Self.cachedScreenCaptureAccess(forceRefresh: true) {
                    lock.withLock { screenRecordingPrompted = true }
                    openSystemSettings(for: .screenRecording)
                }
                completion(currentStatus())
            case .accessibility:
                let key = kAXTrustedCheckOptionPrompt.takeUnretainedValue() as String
                let opts = [key: true] as CFDictionary
                let trusted = AXIsProcessTrustedWithOptions(opts)
                if !trusted && !AXIsProcessTrusted() {
                    openSystemSettings(for: .accessibility)
                }
                completion(currentStatus())
            case .microphone:
                let micStatus = AVCaptureDevice.authorizationStatus(for: .audio)
                if micStatus == .authorized {
                    completion(currentStatus())
                    return
                }
                if Self.shouldOpenSettingsFallback(for: micStatus) || !AudioPrivacyPrompt.microphone.canPrompt {
                    openSystemSettings(for: .microphone)
                    completion(currentStatus())
                    return
                }
                AVCaptureDevice.requestAccess(for: .audio) { _ in
                    let updated = self.currentStatus()
                    completion(updated)
                }
            }
        }
    }

    public func openSystemSettings(for permission: SkydivePermissionKind) {
        let urlString: String
        switch permission {
        case .screenRecording:
            urlString = "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture"
        case .accessibility:
            urlString = "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility"
        case .microphone:
            urlString = "x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone"
        }
        guard let url = URL(string: urlString) else { return }
        DispatchQueue.main.async {
            NSWorkspace.shared.open(url)
        }
    }

    public func relaunchSelf() {
        // When launched by a supervising host (e.g., Electron Desktop via --control-socket),
        // let the parent host relaunch the app cleanly instead of spawning an orphaned
        // argument-less bundle that exits immediately.
        let args = CommandLine.arguments
        let managedByControlSocket = args.contains("--control-socket")
            || ProcessInfo.processInfo.environment["SKYDIVE_CONTROL_SOCKET"]?.isEmpty == false
        if !managedByControlSocket {
            let bundleURL = Bundle.main.bundleURL
            if bundleURL.pathExtension == "app" {
                let proc = Process()
                proc.executableURL = URL(fileURLWithPath: "/usr/bin/open")
                proc.arguments = ["-n", bundleURL.path]
                try? proc.run()
            } else if let exePath = args.first {
                let proc = Process()
                proc.executableURL = URL(fileURLWithPath: exePath)
                proc.arguments = Array(args.dropFirst())
                try? proc.run()
            }
        }
        NSApplication.shared.terminate(nil)
    }
}
