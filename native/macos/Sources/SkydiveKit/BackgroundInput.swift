import AppKit
import ApplicationServices

/// The host must return the original observation and lease with each write.
struct BackgroundInputBinding: Equatable {
    let frameSeq: UInt64
    let frameGen: UInt64
    let displayID: UInt32
    let pid: pid_t
    let bundleID: String
    let windowID: CGWindowID
    let leaseEpoch: Int64

    init?(frameSeq: UInt64?, frameGen: UInt64, displayID: UInt32?, pid: pid_t?,
          bundleID: String?, windowID: CGWindowID?, leaseEpoch: Int64?) {
        guard let frameSeq, frameSeq > 0, frameGen > 0, let displayID, displayID > 0,
              let pid, pid > 1, let bundleID, !bundleID.isEmpty, let windowID, windowID > 0,
              let leaseEpoch, leaseEpoch > 0 else { return nil }
        self.frameSeq = frameSeq
        self.frameGen = frameGen
        self.displayID = displayID
        self.pid = pid
        self.bundleID = bundleID
        self.windowID = windowID
        self.leaseEpoch = leaseEpoch
    }
}

extension ComputerCommandsPayload {
    var backgroundBinding: BackgroundInputBinding? {
        guard mode == .background, !cmdId.isEmpty else { return nil }
        return .init(frameSeq: frameSeq, frameGen: frameGen, displayID: displayID, pid: inputCapturePID,
                     bundleID: targetBundleId, windowID: inputCaptureWindowID, leaseEpoch: leaseEpoch)
    }
}

extension ConfirmRequestPayload {
    var backgroundBinding: BackgroundInputBinding? {
        guard mode == .background, !cmdId.isEmpty, !checkId.isEmpty, !confirmId.isEmpty else { return nil }
        return .init(frameSeq: frameSeq, frameGen: frameGen, displayID: displayID, pid: inputCapturePID,
                     bundleID: targetBundleId, windowID: inputCaptureWindowID, leaseEpoch: leaseEpoch)
    }
}

/// Keep process and AX identities local. Window numbers and PIDs can be reused.
struct ObservedInputWindow: Equatable {
    let pid: pid_t
    let bundleID: String
    let launched: Date
    let id: CGWindowID
    let bounds: CGRect
    let window: AXUIElement
    let focus: AXUIElement?

    static func read(pid: pid_t, bundleID: String, access: AXWindowAccess) -> Self? {
        guard pid > 1, pid != getpid(), !bundleID.isEmpty, access.allowsProcess(pid),
              let app = NSRunningApplication(processIdentifier: pid), !app.isTerminated,
              app.bundleIdentifier == bundleID, let launched = app.launchDate, AXIsProcessTrusted() else { return nil }
        let root = AXUIElementCreateApplication(pid)
        AXUIElementSetMessagingTimeout(root, 0.08)
        let keys = [kAXFocusedWindowAttribute, kAXFocusedUIElementAttribute]
        var raw: CFArray?
        guard AXUIElementCopyMultipleAttributeValues(root, keys as CFArray, [], &raw) == .success,
              let values = raw as? [AnyObject], values.count == keys.count,
              CFGetTypeID(values[0]) == AXUIElementGetTypeID() else { return nil }
        let window = values[0] as! AXUIElement
        guard let id = access.ownedWindowID(of: window, pid: pid), id > 0,
              access.permits(pid: pid, windowID: id),
              let visible = SharedPointer.windows().first(where: { $0.id == id && $0.owner == pid && $0.layer == 0 }),
              !visible.bounds.isEmpty, !app.isTerminated else { return nil }
        let focus = CFGetTypeID(values[1]) == AXUIElementGetTypeID() ? (values[1] as! AXUIElement) : nil
        if let focus, access.ownedWindowID(of: focus, pid: pid) != id { return nil }
        return Self(pid: pid, bundleID: bundleID, launched: launched, id: id, bounds: visible.bounds,
                    window: window, focus: focus)
    }
}
