import AppKit
import CoreGraphics
import CoreImage
import CoreMedia
import CoreVideo
import Foundation
import ImageIO
import ScreenCaptureKit
import UniformTypeIdentifiers

public struct FrameDiffResult: Equatable, Sendable {
    public let changed: Bool
    public let meanDelta: Double
    public let diffBox: [Double]? // Normalized [x, y, w, h] in 0..1
}

/// Computes change-gating over a downsampled grayscale grid so identical frames
/// are skipped without copying full 4K buffers.
public final class FrameChangeDetector: @unchecked Sendable {
    public let gridWidth: Int
    public let gridHeight: Int
    public let deltaThreshold: Double
    public let maxKeepaliveInterval: TimeInterval
    public let cellDeltaCutoff: Int
    public let minChangedCells: Int

    private let lock = NSLock()
    private var previousGrid: [UInt8]?
    private var lastSentAt: TimeInterval = 0

    public init(
        gridWidth: Int = 256,
        gridHeight: Int = 160,
        deltaThreshold: Double = 2.5,
        maxKeepaliveInterval: TimeInterval = 5.0,
        cellDeltaCutoff: Int = 8,
        minChangedCells: Int? = nil
    ) {
        self.gridWidth = max(4, gridWidth)
        self.gridHeight = max(4, gridHeight)
        self.deltaThreshold = deltaThreshold
        self.maxKeepaliveInterval = maxKeepaliveInterval
        self.cellDeltaCutoff = max(1, cellDeltaCutoff)
        self.minChangedCells = max(1, minChangedCells ?? ((self.gridWidth * self.gridHeight <= 64) ? 1 : 4))
    }

    public func reset() {
        lock.lock()
        previousGrid = nil
        lastSentAt = 0
        lock.unlock()
    }

    public func evaluate(lumaGrid: [UInt8], now: TimeInterval = Date().timeIntervalSinceReferenceDate) -> FrameDiffResult {
        guard lumaGrid.count == gridWidth * gridHeight else {
            return FrameDiffResult(changed: true, meanDelta: 255.0, diffBox: nil)
        }
        lock.lock()
        defer { lock.unlock() }

        guard let prev = previousGrid else {
            previousGrid = lumaGrid
            lastSentAt = now
            return FrameDiffResult(changed: true, meanDelta: 255.0, diffBox: [0, 0, 1, 1])
        }

        var sumDelta: Int = 0
        var changedCells: Int = 0
        var minX = gridWidth
        var minY = gridHeight
        var maxX = -1
        var maxY = -1

        for y in 0..<gridHeight {
            let rowOffset = y * gridWidth
            for x in 0..<gridWidth {
                let idx = rowOffset + x
                let d = abs(Int(lumaGrid[idx]) - Int(prev[idx]))
                sumDelta += d
                if d >= cellDeltaCutoff {
                    changedCells += 1
                    if x < minX { minX = x }
                    if y < minY { minY = y }
                    if x > maxX { maxX = x }
                    if y > maxY { maxY = y }
                }
            }
        }

        let mean = Double(sumDelta) / Double(lumaGrid.count)
        let keepaliveDue = (now - lastSentAt) >= maxKeepaliveInterval
        let changed = mean >= deltaThreshold || changedCells >= minChangedCells || keepaliveDue
        if changed {
            previousGrid = lumaGrid
            lastSentAt = now
        }

        let box: [Double]?
        if maxX >= minX && maxY >= minY {
            box = [
                Double(minX) / Double(gridWidth),
                Double(minY) / Double(gridHeight),
                Double(maxX - minX + 1) / Double(gridWidth),
                Double(maxY - minY + 1) / Double(gridHeight),
            ]
        } else {
            box = nil
        }

        return FrameDiffResult(changed: changed, meanDelta: mean, diffBox: box)
    }

    public static func sampleBGRA(_ pixelBuffer: CVPixelBuffer, gridWidth: Int = 256, gridHeight: Int = 160) -> [UInt8]? {
        CVPixelBufferLockBaseAddress(pixelBuffer, .readOnly)
        defer { CVPixelBufferUnlockBaseAddress(pixelBuffer, .readOnly) }

        guard let base = CVPixelBufferGetBaseAddress(pixelBuffer) else {
            return nil
        }
        let width = CVPixelBufferGetWidth(pixelBuffer)
        let height = CVPixelBufferGetHeight(pixelBuffer)
        let bytesPerRow = CVPixelBufferGetBytesPerRow(pixelBuffer)
        guard width > 0, height > 0 else { return nil }

        let ptr = base.assumingMemoryBound(to: UInt8.self)
        var grid = [UInt8](repeating: 0, count: gridWidth * gridHeight)

        for gy in 0..<gridHeight {
            let py = min(height - 1, (gy * height) / gridHeight + height / (2 * gridHeight))
            let row = ptr + py * bytesPerRow
            for gx in 0..<gridWidth {
                let px = min(width - 1, (gx * width) / gridWidth + width / (2 * gridWidth))
                let offset = px * 4
                let b = Int(row[offset])
                let g = Int(row[offset + 1])
                let r = Int(row[offset + 2])
                let luma = (77 * r + 150 * g + 29 * b) >> 8
                grid[gy * gridWidth + gx] = UInt8(max(0, min(255, luma)))
            }
        }
        return grid
    }
}

@available(macOS 14.0, *)
public enum SelfExclusionHelper {
    /// Returns applications matching the current companion process PID or bundle ID
    /// so `SCContentFilter` never captures `LingerSkydive.app` / `OpenSkydiveOverlay.app`.
    public static func matchingSelfApplications(
        in applications: [SCRunningApplication],
        pid: pid_t = ProcessInfo.processInfo.processIdentifier,
        bundleID: String? = Bundle.main.bundleIdentifier
    ) -> [SCRunningApplication] {
        let normalizedBundle = bundleID?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let knownSelfBundleIDs: Set<String> = {
            var ids: Set<String> = ["com.heylinger.skydive", "com.heylinger.open-skydive"]
            if let normalizedBundle, !normalizedBundle.isEmpty {
                ids.insert(normalizedBundle)
            }
            return ids
        }()

        return applications.filter { app in
            if app.processID == pid {
                return true
            }
            let appBundle = app.bundleIdentifier.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
            return !appBundle.isEmpty && knownSelfBundleIDs.contains(appBundle)
        }
    }
}

@available(macOS 14.0, *)
public final class ScreenCaptureManager: NSObject, @unchecked Sendable, SCStreamDelegate, SCStreamOutput {
    public typealias FrameHandler = @Sendable (_ jpeg: Data, _ meta: [String: JSONValue], _ seq: UInt32) -> Void
    public typealias PrivacySuppressionHandler = @Sendable (_ reason: PrivacySuppressionReason, _ bundleID: String?) -> Void
    public typealias ErrorHandler = @Sendable (_ message: String) -> Void

    private let privacyPolicy: PrivacyPolicy
    private let frameFence: DisplayFrameFence
    private let diffDetector: FrameChangeDetector
    private let captureQueue = DispatchQueue(label: "com.heylinger.skydive.capture", qos: .utility)
    private let stateLock = NSLock()
    private let ciContext = CIContext(options: [.useSoftwareRenderer: false])

    private var stream: SCStream?
    private var activeDisplayID: CGDirectDisplayID = 0
    private var targetFPS: Int32 = 4
    private var showsCursor: Bool = true
    private var jpegQuality: Double = 0.72
    private var isRunning = false
    private var frameSeq: UInt32 = 0
    private var lastSuppressedReason: PrivacySuppressionReason?
    private var lastSuppressedBundleID: String?
    private var cachedDisplays: [DisplayDescriptor] = []
    private var displayCheckCounter: Int = 0
    private var latestCGImage: CGImage?
    private var latestSnapshot: DisplayFrameSnapshot?
    private var captureMode: SkydiveMode = .dryRun
    private var backgroundTargetBundleID: String?
    private var backgroundTargetPID: pid_t?
    private var activeCaptureRect: CGRect?
    private var activeTargetAppPID: pid_t?
    private var activeTargetAppBundleID: String?
    private var lastTargetRectCheckAt: TimeInterval = 0
    private var isSwitchingStream = false
    private var pendingStreamSwitch = false

    public var onFrameReady: FrameHandler?
    public var onPrivacySuppressed: PrivacySuppressionHandler?
    public var onError: ErrorHandler?

    public static func computePaddedWindowCrop(
        windowRects: [CGRect],
        displayRect: CGRect,
        padding: CGFloat = 8.0
    ) -> CGRect? {
        let valid = windowRects.filter { $0.width >= 20 && $0.height >= 20 }
        guard var union = valid.first else { return nil }
        for r in valid.dropFirst() {
            union = union.union(r)
        }
        let padded = union.insetBy(dx: -padding, dy: -padding).intersection(displayRect).integral
        guard !padded.isNull, !padded.isEmpty, padded.width >= 32, padded.height >= 32 else {
            return nil
        }
        return padded
    }

    public func setCaptureTarget(mode: SkydiveMode, bundleID: String?, pid: pid_t?) {
        let shouldRestart: Bool = stateLock.withLock {
            let trimmed = bundleID?.trimmingCharacters(in: .whitespacesAndNewlines)
            let cleanBundle = (trimmed?.isEmpty == false) ? trimmed : nil
            let cleanPID = (pid != nil && pid! > 0) ? pid : nil
            let modeChanged = (captureMode != mode)
            let targetChanged = (mode == .background) && (
                (cleanBundle != nil && backgroundTargetBundleID?.lowercased() != cleanBundle?.lowercased()) ||
                (cleanPID != nil && backgroundTargetPID != cleanPID)
            )
            captureMode = mode
            if mode == .background {
                if let cleanBundle { backgroundTargetBundleID = cleanBundle }
                if let cleanPID { backgroundTargetPID = cleanPID }
            } else {
                backgroundTargetBundleID = nil
                backgroundTargetPID = nil
            }
            if isRunning && (modeChanged || targetChanged) {
                if isSwitchingStream {
                    pendingStreamSwitch = true
                    return false
                }
                return true
            }
            return false
        }
        if shouldRestart {
            Task { [weak self] in
                await self?.startOrSwitchStream(preferredDisplayID: nil)
            }
        }
    }

    public init(
        privacyPolicy: PrivacyPolicy,
        frameFence: DisplayFrameFence,
        diffDetector: FrameChangeDetector = FrameChangeDetector()
    ) {
        self.privacyPolicy = privacyPolicy
        self.frameFence = frameFence
        self.diffDetector = diffDetector
        super.init()
    }

    public func setFrameRate(_ fps: Int) {
        let clamped = Int32(max(1, min(15, fps)))
        stateLock.lock()
        let changed = targetFPS != clamped
        targetFPS = clamped
        let currentStream = stream
        let currentDisplay = activeDisplayID
        stateLock.unlock()

        if changed, let currentStream, currentDisplay != 0 {
            Task { [weak self] in
                await self?.reconfigureStream(currentStream, displayID: currentDisplay, fps: clamped)
            }
        }
    }

    public func setShowsCursor(_ show: Bool) {
        stateLock.lock()
        let changed = showsCursor != show
        showsCursor = show
        let currentStream = stream
        let currentDisplay = activeDisplayID
        let fps = targetFPS
        stateLock.unlock()

        if changed, let currentStream, currentDisplay != 0 {
            Task { [weak self] in
                await self?.reconfigureStream(currentStream, displayID: currentDisplay, fps: fps)
            }
        }
    }

    public func cropLatestFrameJPEG(globalRect: CGRect, quality: Double = 0.82) -> Data? {
        let frontInfo = readFrontmostAndCursor()
        let activeTargetBundle = stateLock.withLock { activeTargetAppBundleID }
        if case .suppressed = privacyPolicy.evaluate(frontmostBundleID: frontInfo.bundleID) {
            stateLock.withLock {
                latestCGImage = nil
                latestSnapshot = nil
            }
            return nil
        }
        if let activeTargetBundle,
           case .suppressed = privacyPolicy.evaluate(frontmostBundleID: activeTargetBundle) {
            stateLock.withLock {
                latestCGImage = nil
                latestSnapshot = nil
            }
            return nil
        }
        let (img, snap) = stateLock.withLock { (latestCGImage, latestSnapshot) }
        guard let img, let snap, snap.displayRect.width > 0, snap.displayRect.height > 0 else {
            return nil
        }
        let imgW = CGFloat(img.width)
        let imgH = CGFloat(img.height)
        let scaleX = imgW / snap.displayRect.width
        let scaleY = imgH / snap.displayRect.height

        let rx = max(0, min(imgW - 1, (globalRect.origin.x - snap.displayRect.origin.x) * scaleX))
        let ry = max(0, min(imgH - 1, (globalRect.origin.y - snap.displayRect.origin.y) * scaleY))
        let rw = max(16, min(imgW - rx, globalRect.width * scaleX))
        let rh = max(16, min(imgH - ry, globalRect.height * scaleY))
        let cropRect = CGRect(x: rx, y: ry, width: rw, height: rh).integral
        guard cropRect.width >= 4, cropRect.height >= 4, let cropped = img.cropping(to: cropRect) else {
            return nil
        }
        let mutableData = NSMutableData()
        guard let dest = CGImageDestinationCreateWithData(mutableData, UTType.jpeg.identifier as CFString, 1, nil) else {
            return nil
        }
        let options: [CFString: Any] = [
            kCGImageDestinationLossyCompressionQuality: quality,
        ]
        CGImageDestinationAddImage(dest, cropped, options as CFDictionary)
        guard CGImageDestinationFinalize(dest) else {
            return nil
        }
        return mutableData as Data
    }

    public func start() {
        stateLock.lock()
        if isRunning {
            stateLock.unlock()
            return
        }
        isRunning = true
        lastSuppressedReason = nil
        lastSuppressedBundleID = nil
        stateLock.unlock()
        diffDetector.reset()

        Task { [weak self] in
            await self?.startOrSwitchStream(preferredDisplayID: nil)
        }
    }

    public func stop() {
        stateLock.lock()
        isRunning = false
        let existing = stream
        stream = nil
        activeDisplayID = 0
        lastSuppressedReason = nil
        lastSuppressedBundleID = nil
        latestCGImage = nil
        latestSnapshot = nil
        activeCaptureRect = nil
        activeTargetAppPID = nil
        activeTargetAppBundleID = nil
        isSwitchingStream = false
        pendingStreamSwitch = false
        stateLock.unlock()

        if let existing {
            Task {
                try? await existing.stopCapture()
            }
        }
    }

    public func forceNextKeyframe() {
        diffDetector.reset()
    }

    private func startOrSwitchStream(preferredDisplayID: CGDirectDisplayID?) async {
        guard CGPreflightScreenCaptureAccess() else {
            onError?("tcc_screen_recording_denied")
            return
        }

        let acquired = stateLock.withLock { () -> Bool in
            if isSwitchingStream {
                pendingStreamSwitch = true
                return false
            }
            isSwitchingStream = true
            pendingStreamSwitch = false
            return true
        }
        guard acquired else { return }
        defer {
            let shouldRetry = stateLock.withLock { () -> Bool in
                isSwitchingStream = false
                if pendingStreamSwitch && isRunning {
                    pendingStreamSwitch = false
                    return true
                }
                return false
            }
            if shouldRetry {
                Task { [weak self] in
                    await self?.startOrSwitchStream(preferredDisplayID: nil)
                }
            }
        }

        do {
            let content = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: true)
            let displays = content.displays
            guard !displays.isEmpty else {
                onError?("no_displays_available")
                return
            }

            let (mode, bgBundle, bgPID, fps, baseShowsCursor) = stateLock.withLock {
                (captureMode, backgroundTargetBundleID, backgroundTargetPID, targetFPS, showsCursor)
            }

            var targetDisplay: SCDisplay
            if let preferredDisplayID,
               let match = displays.first(where: { $0.displayID == preferredDisplayID }) {
                targetDisplay = match
            } else {
                let mainID = CGMainDisplayID()
                targetDisplay = displays.first(where: { $0.displayID == mainID }) ?? displays[0]
            }

            let filter: SCContentFilter
            var cropRect: CGRect?
            var matchedPID: pid_t?
            var matchedBundle: String?
            let effectiveShowsCursor = (mode == .background) ? false : baseShowsCursor

            if mode == .background,
               let targetApp = resolveBackgroundSCApp(
                   in: content.applications,
                   preferredPID: bgPID,
                   preferredBundleID: bgBundle
               ),
               !privacyPolicy.isProtectedBundleID(targetApp.bundleIdentifier),
               !privacyPolicy.isProtectedAppName(targetApp.applicationName) {
                let appWindowRects = content.windows.compactMap { w -> CGRect? in
                    guard w.owningApplication?.processID == targetApp.processID,
                          w.windowLayer == 0,
                          w.isOnScreen,
                          w.frame.width >= 20,
                          w.frame.height >= 20 else {
                        return nil
                    }
                    return w.frame
                }
                if !appWindowRects.isEmpty {
                    // Pick the display with largest overlap with the target app's windows.
                    var bestDisplay = targetDisplay
                    var bestArea: CGFloat = -1
                    for d in displays {
                        let area = appWindowRects.reduce(CGFloat(0)) { acc, r in
                            let inter = r.intersection(d.frame)
                            return acc + (inter.isNull ? 0 : inter.width * inter.height)
                        }
                        if area > bestArea {
                            bestArea = area
                            bestDisplay = d
                        }
                    }
                    targetDisplay = bestDisplay
                    if let padded = Self.computePaddedWindowCrop(
                        windowRects: appWindowRects,
                        displayRect: targetDisplay.frame,
                        padding: 8.0
                    ) {
                        filter = SCContentFilter(
                            display: targetDisplay,
                            including: [targetApp],
                            exceptingWindows: []
                        )
                        cropRect = padded
                        matchedPID = targetApp.processID
                        matchedBundle = targetApp.bundleIdentifier
                    } else {
                        let excludedApps = SelfExclusionHelper.matchingSelfApplications(in: content.applications)
                        filter = SCContentFilter(
                            display: targetDisplay,
                            excludingApplications: excludedApps,
                            exceptingWindows: []
                        )
                    }
                } else {
                    let excludedApps = SelfExclusionHelper.matchingSelfApplications(in: content.applications)
                    filter = SCContentFilter(
                        display: targetDisplay,
                        excludingApplications: excludedApps,
                        exceptingWindows: []
                    )
                }
            } else {
                let excludedApps = SelfExclusionHelper.matchingSelfApplications(in: content.applications)
                filter = SCContentFilter(
                    display: targetDisplay,
                    excludingApplications: excludedApps,
                    exceptingWindows: []
                )
            }

            let config = makeConfiguration(
                for: targetDisplay,
                cropRect: cropRect,
                fps: fps,
                showsCursorOverride: effectiveShowsCursor
            )

            let oldStream: SCStream? = stateLock.withLock {
                let s = stream
                stream = nil
                return s
            }
            if let oldStream {
                try? await oldStream.stopCapture()
            }

            guard stateLock.withLock({ isRunning }) else { return }

            let newStream = SCStream(filter: filter, configuration: config, delegate: self)
            try newStream.addStreamOutput(self, type: .screen, sampleHandlerQueue: captureQueue)
            try await newStream.startCapture()

            let descriptors = buildDisplayDescriptors(from: displays, activeID: targetDisplay.displayID)
            let stillRunning = stateLock.withLock { () -> Bool in
                guard isRunning else { return false }
                stream = newStream
                activeDisplayID = targetDisplay.displayID
                cachedDisplays = descriptors
                activeCaptureRect = cropRect
                activeTargetAppPID = matchedPID
                activeTargetAppBundleID = matchedBundle
                lastTargetRectCheckAt = Date().timeIntervalSinceReferenceDate
                return true
            }
            if !stillRunning {
                try? await newStream.stopCapture()
                return
            }

            diffDetector.reset()
        } catch {
            onError?(error.localizedDescription)
        }
    }

    private func resolveBackgroundSCApp(
        in applications: [SCRunningApplication],
        preferredPID: pid_t?,
        preferredBundleID: String?
    ) -> SCRunningApplication? {
        let ownPID = ProcessInfo.processInfo.processIdentifier
        if let preferredPID, preferredPID > 0, preferredPID != ownPID,
           let byPID = applications.first(where: { $0.processID == preferredPID }) {
            return byPID
        }
        if let raw = preferredBundleID?.trimmingCharacters(in: .whitespacesAndNewlines), !raw.isEmpty {
            let lower = raw.lowercased()
            if let byBundle = applications.first(where: {
                $0.processID != ownPID && $0.bundleIdentifier.lowercased() == lower
            }) {
                return byBundle
            }
            if let byName = applications.first(where: {
                $0.processID != ownPID && $0.applicationName.lowercased() == lower
            }) {
                return byName
            }
        }
        return nil
    }

    private func reconfigureStream(_ currentStream: SCStream, displayID: CGDirectDisplayID, fps: Int32) async {
        guard let content = try? await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: true),
              let display = content.displays.first(where: { $0.displayID == displayID }) else {
            return
        }
        let (cropRect, mode, showCursor) = stateLock.withLock {
            (activeCaptureRect, captureMode, showsCursor)
        }
        let cfg = makeConfiguration(
            for: display,
            cropRect: cropRect,
            fps: fps,
            showsCursorOverride: mode == .background ? false : showCursor
        )
        try? await currentStream.updateConfiguration(cfg)
    }

    private func makeConfiguration(
        for display: SCDisplay,
        cropRect: CGRect?,
        fps: Int32,
        showsCursorOverride: Bool? = nil
    ) -> SCStreamConfiguration {
        let cfg = SCStreamConfiguration()
        cfg.pixelFormat = kCVPixelFormatType_32BGRA
        cfg.showsCursor = showsCursorOverride ?? stateLock.withLock { showsCursor }
        cfg.queueDepth = 3
        cfg.minimumFrameInterval = CMTime(value: 1, timescale: max(1, fps))

        let scale = displayBackingScale(displayID: display.displayID)
        let sourceW: Double
        let sourceH: Double
        if let cropRect, cropRect.width >= 32, cropRect.height >= 32 {
            cfg.sourceRect = CGRect(
                x: cropRect.origin.x - display.frame.origin.x,
                y: cropRect.origin.y - display.frame.origin.y,
                width: cropRect.width,
                height: cropRect.height
            )
            sourceW = Double(cropRect.width) * scale
            sourceH = Double(cropRect.height) * scale
        } else {
            sourceW = Double(display.width) * scale
            sourceH = Double(display.height) * scale
        }
        let maxLongEdge = 1280.0
        let longEdge = max(sourceW, sourceH)
        let ratio = longEdge > maxLongEdge ? (maxLongEdge / longEdge) : 1.0
        let minEdge = (cropRect != nil) ? 64 : 200
        let outW = max(minEdge, (Int((sourceW * ratio).rounded()) / 2) * 2)
        let outH = max(minEdge, (Int((sourceH * ratio).rounded()) / 2) * 2)
        cfg.width = outW
        cfg.height = outH
        return cfg
    }

    private func displayBackingScale(displayID: CGDirectDisplayID) -> Double {
        if let screen = NSScreen.screens.first(where: {
            ($0.deviceDescription[NSDeviceDescriptionKey("NSScreenNumber")] as? NSNumber)?.uint32Value == displayID
        }) {
            return max(1.0, Double(screen.backingScaleFactor))
        }
        return 2.0
    }

    private func buildDisplayDescriptors(from displays: [SCDisplay], activeID: CGDirectDisplayID) -> [DisplayDescriptor] {
        return displays.map { d in
            let scale = displayBackingScale(displayID: d.displayID)
            return DisplayDescriptor(
                displayId: d.displayID,
                rect: [
                    Double(d.frame.origin.x),
                    Double(d.frame.origin.y),
                    Double(d.frame.width),
                    Double(d.frame.height),
                ],
                scale: scale,
                isActive: d.displayID == activeID
            )
        }
    }

    public func stream(_ stream: SCStream, didStopWithError error: Error) {
        onError?(error.localizedDescription)
    }

    public func stream(
        _ stream: SCStream,
        didOutputSampleBuffer sampleBuffer: CMSampleBuffer,
        of type: SCStreamOutputType
    ) {
        guard type == .screen, sampleBuffer.isValid else { return }
        guard stateLock.withLock({ isRunning }) else { return }
        if let attachments = CMSampleBufferGetSampleAttachmentsArray(sampleBuffer, createIfNecessary: false) as? [[SCStreamFrameInfo: Any]],
           let statusRaw = attachments.first?[.status] as? Int,
           let status = SCFrameStatus(rawValue: statusRaw),
           status != .complete {
            return
        }
        guard let pixelBuffer = CMSampleBufferGetImageBuffer(sampleBuffer) else { return }

        // Gather frontmost app & cursor on main thread synchronously or safely.
        let frontInfo = readFrontmostAndCursor()

        // Privacy Gate BEFORE encoding or transmitting any pixels.
        let activeTargetBundle = stateLock.withLock { activeTargetAppBundleID }
        let frontDecision = privacyPolicy.evaluate(frontmostBundleID: frontInfo.bundleID)
        let targetDecision: PrivacyGateDecision = activeTargetBundle.map {
            privacyPolicy.evaluate(frontmostBundleID: $0)
        } ?? .allowed
        let decision: PrivacyGateDecision = {
            if case .suppressed = frontDecision { return frontDecision }
            return targetDecision
        }()
        let suppressedBundle: String? = {
            if case .suppressed = frontDecision { return frontInfo.bundleID }
            return activeTargetBundle
        }()
        switch decision {
        case .suppressed(let reason):
            let shouldEmit = stateLock.withLock { () -> Bool in
                let changed = lastSuppressedReason != reason || lastSuppressedBundleID != suppressedBundle
                lastSuppressedReason = reason
                lastSuppressedBundleID = suppressedBundle
                latestCGImage = nil
                latestSnapshot = nil
                return changed
            }
            if shouldEmit {
                onPrivacySuppressed?(reason, suppressedBundle)
            }
            return
        case .allowed:
            stateLock.withLock {
                lastSuppressedReason = nil
                lastSuppressedBundleID = nil
            }
        }

        let nowRef = Date().timeIntervalSinceReferenceDate
        let (modeNow, bgBundle, bgPID, activeBgPID, activeBgRect, shouldCheckBgRect) = stateLock.withLock {
            (
                captureMode,
                backgroundTargetBundleID,
                backgroundTargetPID,
                activeTargetAppPID,
                activeCaptureRect,
                (nowRef - lastTargetRectCheckAt) >= 1.0 && !isSwitchingStream
            )
        }
        if modeNow == .background && shouldCheckBgRect && (bgPID != nil || bgBundle != nil) {
            stateLock.withLock { lastTargetRectCheckAt = nowRef }
            if let liveRect = lookupBackgroundWindowCrop(
                preferredPID: activeBgPID ?? bgPID,
                preferredBundleID: bgBundle
            ) {
                let needsReswitch: Bool = {
                    guard activeBgPID != nil, let prev = activeBgRect else { return true }
                    return abs(prev.origin.x - liveRect.origin.x) > 8.0 ||
                        abs(prev.origin.y - liveRect.origin.y) > 8.0 ||
                        abs(prev.width - liveRect.width) > 8.0 ||
                        abs(prev.height - liveRect.height) > 8.0
                }()
                if needsReswitch {
                    Task { [weak self] in
                        await self?.startOrSwitchStream(preferredDisplayID: nil)
                    }
                    return
                }
            }
        }

        // Check multi-display active cursor switch periodically (only in full-display mode).
        if !(modeNow == .background && activeBgPID != nil) {
            let checkSwitch = stateLock.withLock { () -> Bool in
                displayCheckCounter += 1
                return displayCheckCounter % 5 == 0
            }
            if checkSwitch, let cursorDisplayID = displayIDForPoint(frontInfo.cursor) {
                let currentID = stateLock.withLock { activeDisplayID }
                if currentID != 0 && cursorDisplayID != currentID {
                    Task { [weak self] in
                        await self?.startOrSwitchStream(preferredDisplayID: cursorDisplayID)
                    }
                    return
                }
            }
        }

        guard let lumaGrid = FrameChangeDetector.sampleBGRA(
            pixelBuffer,
            gridWidth: diffDetector.gridWidth,
            gridHeight: diffDetector.gridHeight
        ) else { return }
        let diff = diffDetector.evaluate(lumaGrid: lumaGrid)
        guard diff.changed else { return }

        let width = CVPixelBufferGetWidth(pixelBuffer)
        let height = CVPixelBufferGetHeight(pixelBuffer)
        guard width > 0, height > 0 else { return }

        guard let encoded = encodeJPEGAndImage(pixelBuffer: pixelBuffer, quality: jpegQuality),
              encoded.data.count <= SkydiveProtocolConstants.maxScreenFrameBytes else {
            return
        }
        let jpegData = encoded.data

        let (currentDisplayID, displays, cropRect) = stateLock.withLock {
            (activeDisplayID, cachedDisplays, activeCaptureRect)
        }
        let activeDesc = displays.first(where: { $0.displayId == currentDisplayID })
        let fullDisplayRect = activeDesc.flatMap { d -> CGRect? in
            guard d.rect.count >= 4 else { return nil }
            return CGRect(x: d.rect[0], y: d.rect[1], width: d.rect[2], height: d.rect[3])
        } ?? CGDisplayBounds(currentDisplayID)
        let displayRect = cropRect ?? fullDisplayRect
        let scale = activeDesc?.scale ?? displayBackingScale(displayID: currentDisplayID)

        let (fenceSnap, _) = frameFence.recordFrame(
            displayID: currentDisplayID,
            displayRect: displayRect,
            frameWidth: width,
            frameHeight: height,
            scale: scale
        )
        stateLock.withLock {
            latestCGImage = encoded.image
            latestSnapshot = fenceSnap
        }

        let seq = stateLock.withLock { () -> UInt32 in
            frameSeq &+= 1
            if frameSeq == 0 { frameSeq = 1 }
            return frameSeq
        }

        let displayJSON: [JSONValue] = displays.map { d in
            .object([
                "display_id": .int(Int64(d.displayId)),
                "rect": .array(d.rect.map { .double($0) }),
                "scale": .double(d.scale),
                "is_active": .bool(d.displayId == currentDisplayID),
            ])
        }

        var meta: [String: JSONValue] = [
            "seq": .int(Int64(seq)),
            "frame_gen": .int(Int64(fenceSnap.frameGen)),
            "display_id": .int(Int64(currentDisplayID)),
            "width": .int(Int64(width)),
            "height": .int(Int64(height)),
            "scale": .double(scale),
            "active_display_rect": .array([
                .double(Double(displayRect.origin.x)),
                .double(Double(displayRect.origin.y)),
                .double(Double(displayRect.width)),
                .double(Double(displayRect.height)),
            ]),
            "displays": .array(displayJSON),
            "cursor": .object([
                "x": .double(Double(frontInfo.cursor.x)),
                "y": .double(Double(frontInfo.cursor.y)),
            ]),
            "secure_input": .bool(false),
        ]
        if let bundleID = frontInfo.bundleID {
            meta["frontmost_bundle_id"] = .string(bundleID)
        }
        if let appName = frontInfo.appName {
            meta["frontmost_app"] = .string(appName)
        }
        if let diffBox = diff.diffBox {
            meta["diff_box"] = .array(diffBox.map { .double($0) })
        }

        onFrameReady?(jpegData, meta, seq)
    }

    private func lookupBackgroundWindowCrop(
        preferredPID: pid_t?,
        preferredBundleID: String?
    ) -> CGRect? {
        var resolvedPID = preferredPID
        if resolvedPID == nil, let raw = preferredBundleID?.trimmingCharacters(in: .whitespacesAndNewlines), !raw.isEmpty {
            let lower = raw.lowercased()
            let ownPID = ProcessInfo.processInfo.processIdentifier
            if let match = NSWorkspace.shared.runningApplications.first(where: {
                $0.processIdentifier != ownPID && (
                    $0.bundleIdentifier?.lowercased() == lower ||
                    $0.localizedName?.lowercased() == lower
                )
            }) {
                resolvedPID = match.processIdentifier
            }
        }
        guard let pid = resolvedPID, pid > 0 else { return nil }
        guard let info = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] else {
            return nil
        }
        var rects: [CGRect] = []
        for w in info {
            guard let owner = (w[kCGWindowOwnerPID as String] as? NSNumber)?.int32Value, owner == pid,
                  let layer = w[kCGWindowLayer as String] as? Int, layer == 0,
                  let b = w[kCGWindowBounds as String] as? [String: CGFloat] else {
                continue
            }
            let r = CGRect(x: b["X"] ?? 0, y: b["Y"] ?? 0, width: b["Width"] ?? 0, height: b["Height"] ?? 0)
            if r.width >= 20 && r.height >= 20 {
                rects.append(r)
            }
        }
        guard !rects.isEmpty else { return nil }
        let currentDisplayID = stateLock.withLock { activeDisplayID }
        let displayBounds = currentDisplayID != 0 ? CGDisplayBounds(currentDisplayID) : CGDisplayBounds(CGMainDisplayID())
        return Self.computePaddedWindowCrop(windowRects: rects, displayRect: displayBounds, padding: 8.0)
    }

    private func readFrontmostAndCursor() -> (bundleID: String?, appName: String?, cursor: CGPoint) {
        let cursor = CGEvent(source: nil)?.location ?? .zero
        if Thread.isMainThread {
            let app = NSWorkspace.shared.frontmostApplication
            return (app?.bundleIdentifier, app?.localizedName, cursor)
        }
        var bundleID: String?
        var appName: String?
        DispatchQueue.main.sync {
            let app = NSWorkspace.shared.frontmostApplication
            bundleID = app?.bundleIdentifier
            appName = app?.localizedName
        }
        return (bundleID, appName, cursor)
    }

    private func displayIDForPoint(_ point: CGPoint) -> CGDirectDisplayID? {
        var displayCount: UInt32 = 0
        var displayID: CGDirectDisplayID = 0
        let err = CGGetDisplaysWithPoint(point, 1, &displayID, &displayCount)
        if err == .success && displayCount > 0 {
            return displayID
        }
        return nil
    }

    private func encodeJPEGAndImage(pixelBuffer: CVPixelBuffer, quality: Double) -> (data: Data, image: CGImage)? {
        let ciImage = CIImage(cvPixelBuffer: pixelBuffer)
        let colorSpace = CGColorSpaceCreateDeviceRGB()
        guard let cgImage = ciContext.createCGImage(ciImage, from: ciImage.extent, format: .RGBA8, colorSpace: colorSpace) else {
            return nil
        }
        let mutableData = NSMutableData()
        guard let dest = CGImageDestinationCreateWithData(mutableData, UTType.jpeg.identifier as CFString, 1, nil) else {
            return nil
        }
        let options: [CFString: Any] = [
            kCGImageDestinationLossyCompressionQuality: quality,
        ]
        CGImageDestinationAddImage(dest, cgImage, options as CFDictionary)
        guard CGImageDestinationFinalize(dest) else {
            return nil
        }
        return (mutableData as Data, cgImage)
    }
}

private extension NSLock {
    func withLock<T>(_ body: () -> T) -> T {
        lock()
        defer { unlock() }
        return body()
    }
}
