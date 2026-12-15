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

    private let lock = NSLock()
    private var previousGrid: [UInt8]?
    private var lastSentAt: TimeInterval = 0

    public init(
        gridWidth: Int = 256,
        gridHeight: Int = 160,
        deltaThreshold: Double = 2.5,
        maxKeepaliveInterval: TimeInterval = 4.0
    ) {
        self.gridWidth = max(4, gridWidth)
        self.gridHeight = max(4, gridHeight)
        self.deltaThreshold = deltaThreshold
        self.maxKeepaliveInterval = maxKeepaliveInterval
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
        var minX = gridWidth
        var minY = gridHeight
        var maxX = -1
        var maxY = -1
        let cellDeltaCutoff = 6

        for y in 0..<gridHeight {
            let rowOffset = y * gridWidth
            for x in 0..<gridWidth {
                let idx = rowOffset + x
                let d = abs(Int(lumaGrid[idx]) - Int(prev[idx]))
                sumDelta += d
                if d >= cellDeltaCutoff {
                    if x < minX { minX = x }
                    if y < minY { minY = y }
                    if x > maxX { maxX = x }
                    if y > maxY { maxY = y }
                }
            }
        }

        let mean = Double(sumDelta) / Double(lumaGrid.count)
        let keepaliveDue = (now - lastSentAt) >= maxKeepaliveInterval
        let changed = mean >= deltaThreshold || maxX >= 0 || keepaliveDue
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

    public var onFrameReady: FrameHandler?
    public var onPrivacySuppressed: PrivacySuppressionHandler?
    public var onError: ErrorHandler?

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
        if case .suppressed = privacyPolicy.evaluate(frontmostBundleID: frontInfo.bundleID) {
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

        do {
            let content = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: true)
            let displays = content.displays
            guard !displays.isEmpty else {
                onError?("no_displays_available")
                return
            }

            let targetDisplay: SCDisplay
            if let preferredDisplayID,
               let match = displays.first(where: { $0.displayID == preferredDisplayID }) {
                targetDisplay = match
            } else {
                let mainID = CGMainDisplayID()
                targetDisplay = displays.first(where: { $0.displayID == mainID }) ?? displays[0]
            }

            let excludedApps = SelfExclusionHelper.matchingSelfApplications(in: content.applications)
            let filter = SCContentFilter(
                display: targetDisplay,
                excludingApplications: excludedApps,
                exceptingWindows: []
            )

            let fps = stateLock.withLock { targetFPS }
            let config = makeConfiguration(for: targetDisplay, fps: fps)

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

    private func reconfigureStream(_ currentStream: SCStream, displayID: CGDirectDisplayID, fps: Int32) async {
        guard let content = try? await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: true),
              let display = content.displays.first(where: { $0.displayID == displayID }) else {
            return
        }
        let cfg = makeConfiguration(for: display, fps: fps)
        try? await currentStream.updateConfiguration(cfg)
    }

    private func makeConfiguration(for display: SCDisplay, fps: Int32) -> SCStreamConfiguration {
        let cfg = SCStreamConfiguration()
        cfg.pixelFormat = kCVPixelFormatType_32BGRA
        cfg.showsCursor = stateLock.withLock { showsCursor }
        cfg.queueDepth = 3
        cfg.minimumFrameInterval = CMTime(value: 1, timescale: max(1, fps))

        let scale = displayBackingScale(displayID: display.displayID)
        let rawW = Double(display.width) * scale
        let rawH = Double(display.height) * scale
        let maxLongEdge = 1280.0
        let longEdge = max(rawW, rawH)
        let ratio = longEdge > maxLongEdge ? (maxLongEdge / longEdge) : 1.0
        let outW = max(320, (Int((rawW * ratio).rounded()) / 2) * 2)
        let outH = max(200, (Int((rawH * ratio).rounded()) / 2) * 2)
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
        guard let pixelBuffer = CMSampleBufferGetImageBuffer(sampleBuffer) else { return }

        // Gather frontmost app & cursor on main thread synchronously or safely.
        let frontInfo = readFrontmostAndCursor()

        // Privacy Gate BEFORE encoding or transmitting any pixels.
        let decision = privacyPolicy.evaluate(frontmostBundleID: frontInfo.bundleID)
        switch decision {
        case .suppressed(let reason):
            let shouldEmit = stateLock.withLock { () -> Bool in
                let changed = lastSuppressedReason != reason || lastSuppressedBundleID != frontInfo.bundleID
                lastSuppressedReason = reason
                lastSuppressedBundleID = frontInfo.bundleID
                latestCGImage = nil
                latestSnapshot = nil
                return changed
            }
            if shouldEmit {
                onPrivacySuppressed?(reason, frontInfo.bundleID)
            }
            return
        case .allowed:
            stateLock.withLock {
                lastSuppressedReason = nil
                lastSuppressedBundleID = nil
            }
        }

        // Check multi-display active cursor switch periodically.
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

        let currentDisplayID = stateLock.withLock { activeDisplayID }
        let displays = stateLock.withLock { cachedDisplays }
        let activeDesc = displays.first(where: { $0.displayId == currentDisplayID })
        let displayRect = activeDesc.flatMap { d -> CGRect? in
            guard d.rect.count >= 4 else { return nil }
            return CGRect(x: d.rect[0], y: d.rect[1], width: d.rect[2], height: d.rect[3])
        } ?? CGDisplayBounds(currentDisplayID)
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
