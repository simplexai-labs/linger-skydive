import AppKit
import ApplicationServices
import CoreGraphics
import CoreImage
import CoreMedia
import CoreVideo
import Darwin
import Foundation
import ImageIO
import os
import ScreenCaptureKit
import UniformTypeIdentifiers

private let openFrameLog = Logger(subsystem: "com.heylinger.skydive", category: "OpenFrame")

public struct VisionShmDescriptor: Equatable, Sendable {
    public let name: String
    public let len: Int
    public let width: Int
    public let height: Int
    public let fmt: String

    public init(name: String, len: Int, width: Int, height: Int, fmt: String = "jpeg") {
        self.name = name
        self.len = len
        self.width = width
        self.height = height
        self.fmt = fmt
    }

    public func toJSONValue() -> JSONValue {
        .object([
            "name": .string(name),
            "len": .int(Int64(len)),
            "width": .int(Int64(width)),
            "height": .int(Int64(height)),
            "fmt": .string(fmt),
        ])
    }
}

/// Bounded rotating POSIX shared-memory staging ring (`<= 30`-char `/sv_in_...` names
/// matching `strata::vision_shm::is_valid_shm_name`) for zero-copy local frame handoff.
package final class VisionShmStagingRing: @unchecked Sendable {
    public static let defaultMaxSlots = 4
    public static let maxBytesPerFrame = 4 * 1024 * 1024
    public static let maxPosixNameLength = 30

    private typealias ShmOpenCreateFn = @convention(c) (UnsafePointer<CChar>, Int32, mode_t) -> Int32
    private static let cShmOpen: ShmOpenCreateFn? = {
        guard let sym = dlsym(UnsafeMutableRawPointer(bitPattern: -2), "__shm_open") else {
            return nil
        }
        return unsafeBitCast(sym, to: ShmOpenCreateFn.self)
    }()

    private let lock = NSLock()
    private let maxSlots: Int
    private var seq: UInt64 = 0
    private var activeNames: [String] = []

    public init(maxSlots: Int = VisionShmStagingRing.defaultMaxSlots) {
        self.maxSlots = max(1, maxSlots)
    }

    deinit {
        unlinkAll()
    }

    public static func isValidPosixShmName(_ name: String) -> Bool {
        guard !name.isEmpty, name.utf8.count <= maxPosixNameLength, name.hasPrefix("/"), name.count >= 2 else {
            return false
        }
        for scalar in name.unicodeScalars.dropFirst() {
            let v = scalar.value
            let ok = (v >= 0x61 && v <= 0x7A) || (v >= 0x41 && v <= 0x5A) ||
                (v >= 0x30 && v <= 0x39) || v == 0x5F || v == 0x2D || v == 0x2E
            if !ok { return false }
        }
        return true
    }

    private func nextNameLocked() -> String {
        seq &+= 1
        let pidHex = String(UInt32(bitPattern: getpid()), radix: 16)
        var seqHex = String(seq, radix: 16)
        let randHex = String(UInt32.random(in: 0...UInt32.max), radix: 16).leftPadded(to: 8, with: "0")
        var base = "/sv_in_\(pidHex)_\(seqHex)"
        var avail = Self.maxPosixNameLength - base.count - 1
        if avail < 4 {
            seqHex = String(seq & 0xFFFF_FFFF, radix: 16)
            base = "/sv_in_\(pidHex)_\(seqHex)"
            avail = Self.maxPosixNameLength - base.count - 1
        }
        if avail > 0 {
            return "\(base)_\(randHex.prefix(avail))"
        }
        return String(base.prefix(Self.maxPosixNameLength))
    }

    public func stage(jpegData: Data, width: Int, height: Int) -> VisionShmDescriptor? {
        guard let shmOpen = Self.cShmOpen,
              !jpegData.isEmpty,
              jpegData.count <= Self.maxBytesPerFrame,
              width > 0,
              height > 0 else {
            return nil
        }

        let name = lock.withLock { nextNameLocked() }
        guard Self.isValidPosixShmName(name) else { return nil }

        // Defensive unlink before O_CREAT|O_EXCL in case a previous dead PID reused the exact name.
        _ = name.withCString { Darwin.shm_unlink($0) }
        let fd = name.withCString { shmOpen($0, O_CREAT | O_EXCL | O_RDWR, mode_t(0o600)) }
        guard fd >= 0 else { return nil }

        let size = jpegData.count
        if Darwin.ftruncate(fd, off_t(size)) != 0 {
            Darwin.close(fd)
            _ = name.withCString { Darwin.shm_unlink($0) }
            return nil
        }

        let mapped = Darwin.mmap(nil, size, PROT_READ | PROT_WRITE, MAP_SHARED, fd, 0)
        Darwin.close(fd)
        guard let mapped, mapped != MAP_FAILED else {
            _ = name.withCString { Darwin.shm_unlink($0) }
            return nil
        }

        jpegData.withUnsafeBytes { rawBuf in
            if let base = rawBuf.baseAddress {
                memcpy(mapped, base, size)
            }
        }
        Darwin.munmap(mapped, size)

        let evicted: [String] = lock.withLock {
            activeNames.append(name)
            var drop: [String] = []
            while activeNames.count > maxSlots {
                drop.append(activeNames.removeFirst())
            }
            return drop
        }
        for old in evicted {
            _ = old.withCString { Darwin.shm_unlink($0) }
        }
        return VisionShmDescriptor(name: name, len: size, width: width, height: height, fmt: "jpeg")
    }

    public func activeSegmentNames() -> [String] {
        lock.withLock { activeNames }
    }

    public func unlinkAll() {
        let names = lock.withLock { () -> [String] in
            let current = activeNames
            activeNames.removeAll()
            return current
        }
        for name in names {
            _ = name.withCString { Darwin.shm_unlink($0) }
        }
    }
}

private extension String {
    func leftPadded(to length: Int, with pad: Character) -> String {
        guard count < length else { return self }
        return String(repeating: pad, count: length - count) + self
    }
}

public struct FrameDiffResult: Equatable, Sendable {
    public let changed: Bool
    public let meanDelta: Double
    public let diffBox: [Double]? // Normalized [x, y, w, h] in 0..1
}

/// Explicit opt-in configuration for ScreenCaptureKit system audio capture.
/// Disabled by default (`enabled == false`) so standard desktop capture remains
/// strictly video-only unless a session opts in explicitly.
public struct SystemAudioCaptureConfiguration: Equatable, Sendable {
    public static let disabled = SystemAudioCaptureConfiguration()

    public let enabled: Bool
    public let excludesCurrentProcessAudio: Bool
    public let sampleRate: Int
    public let channelCount: Int

    public init(
        enabled: Bool = false,
        excludesCurrentProcessAudio: Bool = true,
        sampleRate: Int = 24_000,
        channelCount: Int = 1
    ) {
        self.enabled = enabled
        self.excludesCurrentProcessAudio = excludesCurrentProcessAudio
        self.sampleRate = max(8_000, sampleRate)
        self.channelCount = max(1, min(2, channelCount))
    }
}

/// Deterministic dual-tier 32x32 ViT tile-budget scaler for standard cruising
/// frames (`<= 1,024` tiles default, configurable `1,024...1,280`) and on-demand
/// high-resolution `inspect` frames (`<= 2,048` tiles).
public enum TileBudgetScaler {
    public static let patch: Int = 32
    public static let hardCap: Int = 4_096
    public static let maxAxisTiles: Int = 255
    public static let defaultCruiseCap: Int = 1_024
    public static let minCruiseCap: Int = 1_024
    public static let maxCruiseCap: Int = 1_280
    private static let cruiseCapLock = OSAllocatedUnfairLock(initialState: defaultCruiseCap)
    public static var cruiseCap: Int {
        get { cruiseCapLock.withLock { $0 } }
        set {
            let clamped = max(minCruiseCap, min(maxCruiseCap, newValue))
            cruiseCapLock.withLock { $0 = clamped }
        }
    }
    @discardableResult
    public static func setCruiseCap(_ cap: Int) -> Int {
        let clamped = max(minCruiseCap, min(maxCruiseCap, cap))
        cruiseCapLock.withLock { $0 = clamped }
        return clamped
    }
    public static func resetCruiseCap() {
        cruiseCapLock.withLock { $0 = defaultCruiseCap }
    }
    public static let inspectCap: Int = 2_048
    public static let standardRefRatio: Double = 0.41
    public static let inspectRefRatio: Double = 0.78

    /// One display, without an auxiliary display strip. Shared by the capture
    /// request and the offline practice view so tile sizes cannot drift.
    package static func captureSize(source: CGSize, tier: TileBudgetTier) -> CGSize {
        let standard = scaleToBudget(maxTiles: cruiseCap, srcW: source.width, srcH: source.height)
        guard tier == .inspect else { return standard }
        return inspectSize(std: standard, ref: source, src: source)
            ?? scaleToBudget(maxTiles: inspectCap, srcW: source.width, srcH: source.height)
    }

    public static func tileCount(width: Int, height: Int, patch: Int = TileBudgetScaler.patch) -> Int {
        let p = max(1, patch)
        let tx = (max(1, width) + p - 1) / p
        let ty = (max(1, height) + p - 1) / p
        return tx * ty
    }

    public static func isValidFrameSize(
        width: Int,
        height: Int,
        patch: Int = TileBudgetScaler.patch,
        hardCap: Int = TileBudgetScaler.hardCap
    ) -> Bool {
        guard width >= 2, height >= 2, width % 2 == 0, height % 2 == 0 else {
            return false
        }
        let p = max(1, patch)
        let tx = (width + p - 1) / p
        let ty = (height + p - 1) / p
        return tx <= maxAxisTiles && ty <= maxAxisTiles && (tx * ty) <= hardCap
    }

    public static func scaleToBudget(
        maxTiles: Int,
        patch: Int = TileBudgetScaler.patch,
        srcW: Double,
        srcH: Double,
        padW: Double = 0.0,
        padH: Double = 0.0
    ) -> CGSize {
        guard srcW > 0, srcH > 0, maxTiles > 0 else {
            return CGSize(width: 2, height: 2)
        }
        let p = max(1, patch)
        let budget = min(maxTiles, hardCap)
        var bestScale = 0.0
        let maxX = min(budget, maxAxisTiles)
        for tx in 1...maxX {
            let ty = min(budget / tx, maxAxisTiles)
            if ty < 1 { continue }
            let availW = Double(p * tx) - padW
            let availH = Double(p * ty) - padH
            if availW <= 0 || availH <= 0 { continue }
            let sx = availW / srcW
            let sy = availH / srcH
            bestScale = max(bestScale, min(sx, sy))
        }
        let maxEvenW = max(2.0, 2.0 * floor(srcW * 0.5))
        let maxEvenH = max(2.0, 2.0 * floor(srcH * 0.5))
        var outW = max(2.0, min(maxEvenW, 2.0 * (srcW * bestScale * 0.5).rounded(.awayFromZero)))
        var outH = max(2.0, min(maxEvenH, 2.0 * (srcH * bestScale * 0.5).rounded(.awayFromZero)))

        // Guard against fractional padding crossing a tile boundary.
        while tileCount(
            width: Int((outW + padW).rounded(.up)),
            height: Int((outH + padH).rounded(.up)),
            patch: p
        ) > budget && (outW > 2.0 || outH > 2.0) {
            if outW >= outH && outW > 2.0 {
                outW -= 2.0
            } else if outH > 2.0 {
                outH -= 2.0
            } else {
                break
            }
        }
        return CGSize(width: outW, height: outH)
    }

    public static func standardSize(
        cur: CGSize,
        ref: CGSize,
        src: CGSize,
        pad: CGSize = .zero,
        patch: Int = TileBudgetScaler.patch,
        cruiseCap: Int = TileBudgetScaler.cruiseCap
    ) -> CGSize {
        let p = max(1, patch)
        let budgeted = scaleToBudget(
            maxTiles: cruiseCap,
            patch: p,
            srcW: Double(src.width),
            srcH: Double(src.height),
            padW: Double(pad.width),
            padH: Double(pad.height)
        )
        let curTotalW = Int((Double(cur.width) + Double(pad.width)).rounded(.up))
        let curTotalH = Int((Double(cur.height) + Double(pad.height)).rounded(.up))
        if tileCount(width: curTotalW, height: curTotalH, patch: p) > cruiseCap {
            return budgeted
        }
        let minRefW = Double(ref.width) * standardRefRatio
        let minRefH = Double(ref.height) * standardRefRatio
        if Double(cur.width) >= minRefW && Double(cur.height) >= minRefH {
            let evenW = max(2.0, min(2.0 * floor(Double(src.width) * 0.5), 2.0 * floor(Double(cur.width) * 0.5)))
            let evenH = max(2.0, min(2.0 * floor(Double(src.height) * 0.5), 2.0 * floor(Double(cur.height) * 0.5)))
            return CGSize(width: evenW, height: evenH)
        }
        guard src.width > 0, src.height > 0 else { return budgeted }
        let targetScale = min(
            1.0,
            max(minRefW / Double(src.width), minRefH / Double(src.height))
        )
        let raisedW = max(2.0, 2.0 * (Double(src.width) * targetScale * 0.5).rounded(.awayFromZero))
        let raisedH = max(2.0, 2.0 * (Double(src.height) * targetScale * 0.5).rounded(.awayFromZero))
        let raisedTiles = tileCount(
            width: Int((raisedW + Double(pad.width)).rounded(.up)),
            height: Int((raisedH + Double(pad.height)).rounded(.up)),
            patch: p
        )
        if raisedTiles <= cruiseCap && raisedW <= Double(src.width) && raisedH <= Double(src.height) {
            return CGSize(width: raisedW, height: raisedH)
        }
        return budgeted
    }

    public static func inspectSize(
        std: CGSize,
        ref: CGSize,
        src: CGSize,
        strip: Double = 0.0,
        portrait: Bool = false,
        patch: Int = TileBudgetScaler.patch,
        inspectCap: Int = TileBudgetScaler.inspectCap
    ) -> CGSize? {
        guard src.width >= 2, src.height >= 2 else { return nil }
        let p = max(1, patch)
        let padW = portrait ? 0.0 : max(0.0, strip)
        let padH = portrait ? max(0.0, strip) : 0.0
        let budgetCap = min(inspectCap, hardCap)
        let maxBudgetSize = scaleToBudget(
            maxTiles: budgetCap,
            patch: p,
            srcW: Double(src.width),
            srcH: Double(src.height),
            padW: padW,
            padH: padH
        )

        let targetW = Double(ref.width) * inspectRefRatio
        let targetH = Double(ref.height) * inspectRefRatio
        let refScale = min(
            1.0,
            min(targetW / Double(src.width), targetH / Double(src.height))
        )
        let refCandidateW = max(2.0, min(Double(maxBudgetSize.width), 2.0 * (Double(src.width) * refScale * 0.5).rounded(.awayFromZero)))
        let refCandidateH = max(2.0, min(Double(maxBudgetSize.height), 2.0 * (Double(src.height) * refScale * 0.5).rounded(.awayFromZero)))

        let candidate: CGSize
        if refCandidateW > Double(std.width) || refCandidateH > Double(std.height) {
            candidate = CGSize(width: refCandidateW, height: refCandidateH)
        } else {
            candidate = maxBudgetSize
        }

        let candW = Int(candidate.width)
        let candH = Int(candidate.height)
        guard isValidFrameSize(width: candW, height: candH, patch: p, hardCap: budgetCap) else {
            return nil
        }
        guard candidate.width > std.width || candidate.height > std.height else {
            return nil
        }
        return candidate
    }
}

/// Extracts a top-down 64x36 8-bit grayscale grid (2,304 bytes) directly from
/// a `CGImage` via CoreGraphics hardware-backed bilinear downsampling so the
/// Node host can perform visual change detection and persistent-motion masking
/// with zero main-thread JPEG decoding.
public enum LumaGrid64x36 {
    public static let width: Int = 64
    public static let height: Int = 36
    public static let byteCount: Int = width * height

    public static func extract(from image: CGImage) -> Data? {
        guard image.width > 0, image.height > 0 else { return nil }
        var data = Data(count: byteCount)
        let rendered = data.withUnsafeMutableBytes { rawBuf -> Bool in
            guard let base = rawBuf.baseAddress else { return false }
            guard let ctx = CGContext(
                data: base,
                width: width,
                height: height,
                bitsPerComponent: 8,
                bytesPerRow: width,
                space: CGColorSpaceCreateDeviceGray(),
                bitmapInfo: CGImageAlphaInfo.none.rawValue
            ) else { return false }
            ctx.interpolationQuality = .low
            ctx.draw(image, in: CGRect(x: 0, y: 0, width: width, height: height))
            return true
        }
        return rendered ? data : nil
    }
}

/// Zero-dependency in-memory CoreGraphics renderer that composites a high-contrast
/// white-haloed red reticle onto a copy of a post-action VLM frame for in-memory
/// post-action reticle calibration on canvas/game UIs without ever rendering a
/// marker on the user's actual desktop.
public enum PointerCrosshairRenderer {
    public static let ringRadius: CGFloat = 14.0
    public static let armLength: CGFloat = 20.0
    public static let centerDotRadius: CGFloat = 3.0

    /// Composites a red crosshair at top-down pixel coordinate `point` (`(0,0)` = top-left)
    /// onto a fresh RGBA8 `CGImage` copy. Returns `nil` if `point` lies outside the image.
    public static func composite(onto image: CGImage, point: CGPoint) -> CGImage? {
        let w = image.width
        let h = image.height
        guard w >= 4, h >= 4,
              point.x.isFinite, point.y.isFinite,
              point.x >= 0, point.x < CGFloat(w),
              point.y >= 0, point.y < CGFloat(h) else {
            return nil
        }
        let colorSpace = CGColorSpaceCreateDeviceRGB()
        let bitmapInfo = CGImageAlphaInfo.premultipliedLast.rawValue | CGBitmapInfo.byteOrder32Big.rawValue
        guard let ctx = CGContext(
            data: nil,
            width: w,
            height: h,
            bitsPerComponent: 8,
            bytesPerRow: w * 4,
            space: colorSpace,
            bitmapInfo: bitmapInfo
        ) else {
            return nil
        }
        ctx.draw(image, in: CGRect(x: 0, y: 0, width: w, height: h))

        // Convert top-down image pixel y into CGContext bottom-up y.
        let cx = point.x
        let cy = CGFloat(h) - point.y
        let ringRect = CGRect(
            x: cx - ringRadius,
            y: cy - ringRadius,
            width: ringRadius * 2.0,
            height: ringRadius * 2.0
        )

        func drawShape(strokeWidth: CGFloat, color: CGColor, dotRadius: CGFloat) {
            ctx.saveGState()
            ctx.setStrokeColor(color)
            ctx.setFillColor(color)
            ctx.setLineWidth(strokeWidth)
            ctx.setLineCap(.round)
            ctx.strokeEllipse(in: ringRect)
            ctx.beginPath()
            ctx.move(to: CGPoint(x: cx - armLength, y: cy))
            ctx.addLine(to: CGPoint(x: cx - 5.0, y: cy))
            ctx.move(to: CGPoint(x: cx + 5.0, y: cy))
            ctx.addLine(to: CGPoint(x: cx + armLength, y: cy))
            ctx.move(to: CGPoint(x: cx, y: cy - armLength))
            ctx.addLine(to: CGPoint(x: cx, y: cy - 5.0))
            ctx.move(to: CGPoint(x: cx, y: cy + 5.0))
            ctx.addLine(to: CGPoint(x: cx, y: cy + armLength))
            ctx.strokePath()
            ctx.fillEllipse(in: CGRect(
                x: cx - dotRadius,
                y: cy - dotRadius,
                width: dotRadius * 2.0,
                height: dotRadius * 2.0
            ))
            ctx.restoreGState()
        }

        // Outer white halo for contrast on dark surfaces, followed by crisp opaque red crosshair.
        let whiteHalo = CGColor(red: 1.0, green: 1.0, blue: 1.0, alpha: 0.95)
        let redCore = CGColor(red: 1.0, green: 32.0 / 255.0, blue: 32.0 / 255.0, alpha: 1.0)
        drawShape(strokeWidth: 4.0, color: whiteHalo, dotRadius: centerDotRadius + 1.5)
        drawShape(strokeWidth: 2.0, color: redCore, dotRadius: centerDotRadius)

        return ctx.makeImage()
    }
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
    public let skipMenuBarRows: Bool

    private let lock = NSLock()
    private var previousGrid: [UInt8]?
    private var lastSentAt: TimeInterval = 0

    public init(
        gridWidth: Int = 256,
        gridHeight: Int = 160,
        deltaThreshold: Double = 2.5,
        maxKeepaliveInterval: TimeInterval = 5.0,
        cellDeltaCutoff: Int = 8,
        minChangedCells: Int? = nil,
        skipMenuBarRows: Bool = true
    ) {
        self.gridWidth = max(4, gridWidth)
        self.gridHeight = max(4, gridHeight)
        self.deltaThreshold = deltaThreshold
        self.maxKeepaliveInterval = maxKeepaliveInterval
        self.cellDeltaCutoff = max(1, cellDeltaCutoff)
        self.minChangedCells = max(1, minChangedCells ?? ((self.gridWidth * self.gridHeight <= 64) ? 1 : 4))
        self.skipMenuBarRows = skipMenuBarRows
    }

    /// Number of top rows skipped to ignore macOS menu-bar clock / status-item ticks (B2).
    public var menuBarExcludedRows: Int {
        (skipMenuBarRows && gridHeight >= 40) ? max(1, Int(ceil(Double(gridHeight) * 0.025))) : 0
    }

    public func reset() {
        lock.lock()
        previousGrid = nil
        lastSentAt = 0
        lock.unlock()
    }

    public func evaluate(
        lumaGrid: [UInt8],
        now: TimeInterval = Date().timeIntervalSinceReferenceDate,
        ignoreNormalizedRects: [CGRect] = [],
        allowKeepalive: Bool = true
    ) -> FrameDiffResult {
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

        let diff = difference(from: prev, to: lumaGrid, ignoring: ignoreNormalizedRects)
        let send = diff.changed || (allowKeepalive && now - lastSentAt >= maxKeepaliveInterval)
        if send {
            previousGrid = lumaGrid
            lastSentAt = now
        }
        return FrameDiffResult(changed: send, meanDelta: diff.meanDelta, diffBox: diff.diffBox)
    }

    // Compare to the image seen before dispatch, independent of idle sampling
    // and any intermediate frames published during the action.
    func difference(from prev: [UInt8], to lumaGrid: [UInt8], ignoring ignoreNormalizedRects: [CGRect]) -> FrameDiffResult {
        guard prev.count == gridWidth * gridHeight, lumaGrid.count == prev.count else {
            return FrameDiffResult(changed: true, meanDelta: 255, diffBox: nil)
        }
        let startY = menuBarExcludedRows
        let validIgnoreRects = ignoreNormalizedRects.filter { $0.width > 0 && $0.height > 0 }
        var sumDelta: Int = 0
        var evaluatedCells: Int = 0
        var changedCells: Int = 0
        var minX = gridWidth
        var minY = gridHeight
        var maxX = -1
        var maxY = -1

        for y in startY..<gridHeight {
            let rowOffset = y * gridWidth
            let normY = (Double(y) + 0.5) / Double(gridHeight)
            for x in 0..<gridWidth {
                if !validIgnoreRects.isEmpty {
                    let normX = (Double(x) + 0.5) / Double(gridWidth)
                    let pt = CGPoint(x: normX, y: normY)
                    if validIgnoreRects.contains(where: { $0.contains(pt) }) {
                        continue
                    }
                }
                evaluatedCells += 1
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

        let mean = Double(sumDelta) / Double(max(1, evaluatedCells))
        let changed = mean >= deltaThreshold || changedCells >= minChangedCells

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

/// Coordinate-only clicks have no accessibility handle to validate. A text
/// choice needs the cue and alternatives as well as the proposed target.
public enum ClickFrameResult: String, Sendable {
    case valid, changed, context, permission, timeout, unavailable
}

struct ClickObservation {
    private struct Sample {
        let seq: UInt64
        let rect: CGRect
        let grid: [UInt8]
        let labelArea: CGRect?
        let labelKey: LabelFingerprint?
    }
    private var recent: [Sample] = []
    private var planned: Sample?
    private var requested: UInt64?
    private var surface: CGRect?
    private(set) var replaced: UInt64?
    let columns: Int
    let rows: Int

    init(columns: Int, rows: Int) {
        self.columns = columns
        self.rows = rows
    }

    mutating func publish(seq: UInt64, rect: CGRect, grid: [UInt8], labelArea: CGRect? = nil,
                          labelKey: LabelFingerprint? = nil) {
        // Allow a few frames for the round trip through the control socket.
        if recent.count == 4 { recent.removeFirst() }
        recent.append(Sample(seq: seq, rect: rect, grid: grid, labelArea: labelArea, labelKey: labelKey))
        if replaced == nil, labelArea == nil {
            replaced = replacedSurface(rect: rect, grid: grid)
        }
    }

    mutating func retain(_ seq: UInt64?, surface: CGRect? = nil) {
        requested = seq
        self.surface = surface
        planned = recent.last { $0.seq == seq }
        replaced = nil
        if let latest = recent.last, latest.seq != seq {
            replaced = replacedSurface(rect: latest.rect, grid: latest.grid)
        }
    }

    mutating func clear() {
        recent.removeAll()
        replaced = nil
        surface = nil
        planned = nil
    }

    func labelArea(for seq: UInt64) -> CGRect? {
        guard requested == seq, planned?.seq == seq else { return nil }
        return planned?.labelArea
    }

    /// A sparse change with separated lightening and darkening can replace
    /// a canvas target. The host gets only the invalidated frame number.
    func replacedSurface(rect: CGRect, grid: [UInt8]) -> UInt64? {
        guard let planned, let surface, planned.rect == rect, rect.contains(surface),
              !surface.isEmpty, grid.count == columns * rows, planned.grid.count == grid.count else { return nil }
        let sx = CGFloat(columns) / rect.width, sy = CGFloat(rows) / rect.height
        let x0 = max(0, Int(ceil((surface.minX - rect.minX) * sx)))
        let y0 = max(0, Int(ceil((surface.minY - rect.minY) * sy)))
        let x1 = min(columns, Int((surface.maxX - rect.minX) * sx))
        let y1 = min(rows, Int((surface.maxY - rect.minY) * sy))
        guard x1 > x0, y1 > y0 else { return nil }

        var lighter = 0, darker = 0, xLight = 0, yLight = 0, xDark = 0, yDark = 0
        let limit = (x1 - x0) * (y1 - y0) / 8
        for y in y0..<y1 {
            for x in x0..<x1 {
                let index = y * columns + x
                let d = Int(grid[index]) - Int(planned.grid[index])
                if d >= 48 {
                    lighter += 1
                    xLight += x
                    yLight += y
                } else if d <= -48 {
                    darker += 1
                    xDark += x
                    yDark += y
                }
            }
            if lighter + darker > limit { return nil }
        }
        // Ignore small carets, a single highlight, and local text changes.
        guard min(lighter, darker) >= 24 else { return nil }
        let dx = Double(xLight) / Double(lighter) - Double(xDark) / Double(darker)
        let dy = Double(yLight) / Double(lighter) - Double(yDark) / Double(darker)
        return hypot(dx, dy) > Double(max(x1 - x0, y1 - y0)) / 8 ? planned.seq : nil
    }

    func matches(_ point: CGPoint, seq: UInt64) -> Bool {
        // Older hosts do not reserve a visual observation.
        guard let requested else { return true }
        guard requested == seq, let planned, let live = recent.last,
              live.rect == planned.rect, live.rect.contains(point),
              live.grid.count == columns * rows, planned.grid.count == live.grid.count else { return false }
        if let area = planned.labelArea {
            // A visual choice depends on the cue as well as the click point.
            // Never act on a superseded text read, even if the tile is unchanged.
            return live.seq == seq && area.contains(point)
        }
        if live.seq == seq { return true }
        if replaced == seq, surface?.contains(point) == true { return false }
        return patchMatches(point, planned: planned, grid: live.grid)
    }

    var needsFreshPixels: Bool {
        requested != nil
    }

    /// A local still can precede the next periodic sample. It must not enter
    /// the frame sequence, clear a queued replacement or advance the fence.
    func matchesStill(_ point: CGPoint, seq: UInt64, grid: [UInt8], labelKey: LabelFingerprint? = nil) -> Bool {
        guard requested == seq, let planned, planned.seq == seq,
              matches(point, seq: seq), grid.count == planned.grid.count else { return false }
        if planned.labelArea != nil {
            // A single digit or an extra option can change between luma samples.
            // Never fall back to the target patch when either read is missing.
            guard let labelKey else { return false }
            return planned.labelKey == labelKey
        }
        guard replacedSurface(rect: planned.rect, grid: grid) == nil else { return false }
        return patchMatches(point, planned: planned, grid: grid)
    }

    private func patchMatches(_ point: CGPoint, planned: Sample, grid: [UInt8]) -> Bool {
        let cx = Int((point.x - planned.rect.minX) * CGFloat(columns) / planned.rect.width)
        let cy = Int((point.y - planned.rect.minY) * CGFloat(rows) / planned.rect.height)
        var changed = 0
        var left = columns, right = 0, top = rows, bottom = 0
        // A cursor, caret or mild hover tint alone is not a changed target.
        // Look for a high-contrast change spread across the local patch.
        for y in max(0, cy - 3)...min(rows - 1, cy + 3) {
            for x in max(0, cx - 5)...min(columns - 1, cx + 5) {
                let i = y * columns + x
                if abs(Int(grid[i]) - Int(planned.grid[i])) < 48 { continue }
                changed += 1
                left = min(left, x)
                right = max(right, x)
                top = min(top, y)
                bottom = max(bottom, y)
                if changed >= 7 && max(right - left, bottom - top) >= 4 { return false }
            }
        }
        return true
    }
}

@available(macOS 14.0, *)
public enum SelfExclusionHelper {
    public static let defaultExcludedHelperBundleIDs: Set<String> = [
        "com.heylinger.skydive",
        "com.heylinger.linger-skydive",
        "com.heylinger.window-share",
    ]

    /// Pure predicate deciding whether a window (e.g. `FloatingPIP` from WHI-1740
    /// or Electron's floating `VoiceWindow` island/capsule) must be excluded from VLM capture.
    public static func shouldExcludeWindow(
        windowID: CGWindowID,
        owningPID: pid_t?,
        owningBundleID: String?,
        windowLayer: Int,
        hostParentPID: pid_t? = nil,
        explicitWindowIDs: Set<CGWindowID> = []
    ) -> Bool {
        if explicitWindowIDs.contains(windowID) {
            return true
        }
        if let rawBundle = owningBundleID?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased(),
           !rawBundle.isEmpty,
           defaultExcludedHelperBundleIDs.contains(rawBundle) {
            return true
        }
        if let hostPID = hostParentPID, hostPID > 1,
           let winPID = owningPID, winPID == hostPID,
           windowLayer > 0 {
            return true
        }
        return false
    }

    /// Decides whether `windowID` should be passed in `SCContentFilter(display:excludingApplications:exceptingWindows:)`.
    /// Apple's `exceptingWindows` toggles the inclusion state produced by `excludingApplications` — passing a window
    /// owned by an already-excluded application (`excludedApplicationPIDs` / `excludedApplicationBundleIDs`) would
    /// re-include that window into VLM frames. Any window belonging to an excluded application MUST return `false`.
    public static func shouldExceptWindowInDisplayFilter(
        windowID: CGWindowID,
        owningPID: pid_t?,
        owningBundleID: String?,
        windowLayer: Int,
        excludedApplicationPIDs: Set<pid_t>,
        excludedApplicationBundleIDs: Set<String> = [],
        includedApplicationPID: pid_t? = nil,
        hostParentPID: pid_t? = nil,
        explicitWindowIDs: Set<CGWindowID> = []
    ) -> Bool {
        if let includedApplicationPID, owningPID != includedApplicationPID { return false }
        if let owningPID, excludedApplicationPIDs.contains(owningPID) {
            return false
        }
        if let rawBundle = owningBundleID?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased(),
           !rawBundle.isEmpty,
           excludedApplicationBundleIDs.contains(rawBundle) {
            return false
        }
        return shouldExcludeWindow(
            windowID: windowID,
            owningPID: owningPID,
            owningBundleID: owningBundleID,
            windowLayer: windowLayer,
            hostParentPID: hostParentPID,
            explicitWindowIDs: explicitWindowIDs
        )
    }

    /// Returns windows to pass as `exceptingWindows` to `SCContentFilter(display:excludingApplications:exceptingWindows:)`:
    /// matches explicit excluded IDs (`FloatingPIP` / `VoiceWindow`), helper bundle IDs, or floating (`windowLayer > 0`)
    /// host chrome windows, while omitting any window whose owning application is already in `excludingApplications`.
    public static func matchingExcludedWindows(
        in windows: [SCWindow],
        excludedApplicationPIDs: Set<pid_t> = [],
        excludedApplicationBundleIDs: Set<String> = [],
        includedApplicationPID: pid_t? = nil,
        hostParentPID: pid_t? = nil,
        explicitWindowIDs: Set<CGWindowID> = []
    ) -> [SCWindow] {
        windows.filter { win in
            shouldExceptWindowInDisplayFilter(
                windowID: win.windowID,
                owningPID: win.owningApplication?.processID,
                owningBundleID: win.owningApplication?.bundleIdentifier,
                windowLayer: win.windowLayer,
                excludedApplicationPIDs: excludedApplicationPIDs,
                excludedApplicationBundleIDs: excludedApplicationBundleIDs,
                includedApplicationPID: includedApplicationPID,
                hostParentPID: hostParentPID,
                explicitWindowIDs: explicitWindowIDs
            )
        }
    }

    /// Returns applications matching the current companion process PID or bundle ID
    /// (plus `LingerWindowShare.app` / `FloatingPIP`) so `SCContentFilter` never captures
    /// `LingerSkydive.app`, `LingerSkydiveOverlay.app`, or `LingerWindowShare.app`.
    public static func matchingSelfApplications(
        in applications: [SCRunningApplication],
        pid: pid_t = ProcessInfo.processInfo.processIdentifier,
        bundleID: String? = Bundle.main.bundleIdentifier
    ) -> [SCRunningApplication] {
        let normalizedBundle = bundleID?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let knownSelfBundleIDs: Set<String> = {
            var ids = defaultExcludedHelperBundleIDs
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

enum StillFrameRequest: Equatable, Sendable {
    case postAction(afterMs: Double, labelsIn: CGRect? = nil, owner: pid_t? = nil)
    case inspect(id: String, tier: TileBudgetTier = .inspect, labelsIn: CGRect? = nil)

    // In background mode the stream is pinned to a single app. The
    // foreground PID is still checked independently for privacy and drift.
    func acceptsOwner(front: pid_t?, mode: SkydiveMode, target: BackgroundCaptureTarget?, streamPID: pid_t?) -> Bool {
        guard case .postAction(_, _, let owner?) = self else { return true }
        if mode == .background {
            return owner > 0 && target?.pid == owner && streamPID == owner
        }
        return front == owner && target == nil && streamPID == nil
    }

    var labelArea: CGRect? {
        switch self {
        case .inspect(_, _, let area), .postAction(_, let area, _): return area
        }
    }

    var tier: TileBudgetTier {
        if case .inspect(_, let tier, _) = self { return tier }
        return .standard
    }
}

/// Only resume after all active input surfaces have released their pause.
struct ComposerCaptureGate {
    enum Reason { case menu, hostUI, composing }
    private var reasons = Set<Reason>()
    private var resumedAt = -Double.infinity

    var paused: Bool { !reasons.isEmpty }

    mutating func change(_ reason: Reason, active: Bool, now: Double) -> Bool {
        let previous = paused
        if active { reasons.insert(reason) } else { reasons.remove(reason) }
        guard previous != paused else { return false }
        if !paused { resumedAt = now }
        return true
    }

    func accepts(_ time: Double) -> Bool { !paused && time >= resumedAt }
}

/// One standard frame satisfies the latest completed action. A late still
/// capture must not overwrite a fresher live frame or another action's result.
struct ActionFrameBaseline: Sendable {
    let cmdID: String
    let seq: UInt64
    let snapshot: DisplayFrameSnapshot
    let pid: pid_t?
    let grid: [UInt8]
    let epoch: UInt64
    var requiredOpenWindow: CGWindowID?

    func forRequest(epoch current: UInt64, activatedPID: pid_t?, owner: pid_t?) -> Self? {
        if epoch == current { return self }
        // Activating the requested app discards the previous app's pixels.
        // Only this one transition may carry an already verified window into
        // a new capture. A second activation or any other reset breaks it.
        guard requiredOpenWindow != nil, let owner, owner > 1, activatedPID == owner,
              epoch &+ 1 == current else { return nil }
        return Self(cmdID: cmdID, seq: seq, snapshot: snapshot, pid: pid, grid: grid,
                    epoch: current, requiredOpenWindow: requiredOpenWindow)
    }

    func verifiesOpen(on current: Self, before: ObservedInputWindow?, after: ObservedInputWindow?) -> Bool {
        guard let requiredOpenWindow, let before, before == after, before.id == requiredOpenWindow,
              before.pid == current.pid, epoch == current.epoch, seq < current.seq,
              snapshot.displayID > 0, snapshot == current.snapshot else { return false }
        return snapshot.displayRect.intersects(before.bounds)
    }

    func unchanged(on current: Self, using detector: FrameChangeDetector, ignoring excluded: [CGRect]) -> Bool? {
        guard seq < current.seq, epoch == current.epoch, snapshot == current.snapshot,
              pid == current.pid, !grid.isEmpty, grid.count == current.grid.count else { return nil }
        return !detector.difference(from: grid, to: current.grid, ignoring: excluded).changed
    }
}

struct PostActionFrames {
    enum Decision: Equatable, Sendable { case discard, changedOnly, send }

    private var lastStandardMs: Double = -.infinity
    private var lastWakeMs: Double = -.infinity
    private var lastActionMs: Double = -.infinity
    private(set) var pending: StillFrameRequest?
    private(set) var verification: ActionFrameBaseline?
    private var continuation: (UInt64, ActionFrameBaseline)?

    mutating func clearVerification() {
        verification = nil
        continuation = nil
    }

    /// A foreground change may have invalidated a sample already held by the
    /// waiter. Consume the binding only after checking the live target.
    @discardableResult
    mutating func finishOpen(_ cmdID: String) -> Bool {
        if verification?.cmdID == cmdID, verification?.requiredOpenWindow != nil {
            pending = nil
            verification = nil
            return true
        }
        guard continuation?.1.cmdID == cmdID, continuation?.1.requiredOpenWindow != nil else { return false }
        continuation = nil
        return true
    }

    mutating func takeVerification(seq: UInt64) -> ActionFrameBaseline? {
        defer { verification = nil }
        continuation = verification.map { (seq, $0) }
        return verification
    }
    var pendingAfterMs: Double? {
        if case .postAction(let ms, _, _) = pending { return ms }
        return nil
    }

    func liveLabelArea(at captureMs: Double, pid: pid_t?) -> CGRect? {
        guard case .postAction(let time, let area?, let owner?) = pending,
              owner == pid, captureMs >= time + 20 else { return nil }
        return area
    }

    mutating func request(
        after timeMs: Double, labelsIn area: CGRect? = nil, owner: pid_t? = nil,
        verification baseline: ActionFrameBaseline? = nil, continuationOf seq: UInt64? = nil,
        interrupted: Bool = false
    ) -> Bool {
        guard timeMs > lastActionMs else { return false }
        if interrupted {
            guard timeMs > lastStandardMs else { return false }
            clearVerification()
        }
        // The waiter owns the still until it finishes or takes a second sample.
        // Ordinary refreshes must not turn it into an unbound stream frame.
        if verification?.requiredOpenWindow != nil { return false }
        if let seq {
            guard pending == nil, continuation?.0 == seq else { return false }
        } else if continuation?.1.requiredOpenWindow != nil { return false }
        let next = baseline ?? (seq == nil ? nil : continuation?.1)
        lastActionMs = timeMs
        guard timeMs > lastStandardMs || next != nil else { return false }
        // Even a live frame that won the race before the receipt was sent
        // has no command binding. Require a new, explicitly bound frame.
        verification = next
        continuation = nil
        pending = .postAction(afterMs: timeMs, labelsIn: area, owner: owner)
        return true
    }

    func awaitingOpen(_ request: StillFrameRequest) -> Bool {
        verification?.requiredOpenWindow != nil && pending == request
    }

    mutating func requestAfterWake(at time: Double) -> Bool {
        guard request(after: time, interrupted: true) else { return false }
        lastWakeMs = time
        return true
    }

    /// A queued stream buffer predates the AX read. Use it only as a change
    /// signal, and coalesce with any already pending command-bound still.
    mutating func backgroundRefresh(at time: Double, owner: pid_t) -> StillFrameRequest? {
        guard owner > 1, pendingAfterMs.map({ time - $0 > 1_000 }) ?? true,
              request(after: time, owner: owner) else { return nil }
        return pending
    }

    func hasStandardFrame(since time: Double) -> Bool { lastStandardMs >= time }
    var awaitingWakeFrame: Bool { !hasStandardFrame(since: lastWakeMs) }

    func decision(at captureMs: Double, request: StillFrameRequest?, hasCaptureTime: Bool = true) -> Decision {
        // A queued sample's receipt time cannot prove that it was acquired after wake.
        guard !awaitingWakeFrame || hasCaptureTime else { return .discard }
        guard captureMs >= lastActionMs else { return .discard }
        // A stream buffer has no matching pre-capture window sample. Wait for
        // the requested still or for the open waiter to cancel verification.
        if verification?.requiredOpenWindow != nil, request != pending { return .discard }
        if continuation?.1.requiredOpenWindow != nil { return .discard }
        if request?.tier == .inspect { return .send }
        if case .postAction(let timeMs, _, _) = request, pendingAfterMs != timeMs { return .discard }
        guard captureMs >= lastStandardMs else { return .discard }
        if case .inspect = request { return .send }
        return pendingAfterMs == nil ? .changedOnly : .send
    }

    mutating func publish(at captureMs: Double, request: StillFrameRequest?) -> Bool {
        guard decision(at: captureMs, request: request) != .discard else { return false }
        if request?.tier != .inspect {
            lastStandardMs = captureMs
            pending = nil
        }
        return true
    }
}

/// Exp 03 gated idle persistent-motion region mask (no global time throttler).
/// Suppresses redundant idle frames ONLY when enabled (`enableIdlePersistentMotionFilter`),
/// strictly on the `.changedOnly` idle branch (`isExplicitRequest == false`), when display
/// and owner PID are unchanged, AX confirms zero control/focus changes, and every changed
/// luma cell lies inside an already-established continuously-moving region (cursor, subtitles, spinner).
public struct IdlePersistentMotionMask: Sendable {
    public let gridWidth: Int
    public let gridHeight: Int
    public let cellDeltaCutoff: Int
    public let persistenceStreakThreshold: UInt16
    public let maxMaskedAreaFraction: Double

    private var cellStreaks: [UInt16]
    private var lastDisplayID: CGDirectDisplayID?
    private var lastFrameGen: UInt64?
    private var lastOwnerPID: pid_t?
    public private(set) var suppressedIdleFrameCount: Int = 0

    public init(
        gridWidth: Int = 256,
        gridHeight: Int = 160,
        cellDeltaCutoff: Int = 8,
        persistenceStreakThreshold: UInt16 = 3,
        maxMaskedAreaFraction: Double = 0.35
    ) {
        self.gridWidth = max(4, gridWidth)
        self.gridHeight = max(4, gridHeight)
        self.cellDeltaCutoff = max(1, cellDeltaCutoff)
        self.persistenceStreakThreshold = max(2, persistenceStreakThreshold)
        self.maxMaskedAreaFraction = min(0.8, max(0.05, maxMaskedAreaFraction))
        self.cellStreaks = [UInt16](repeating: 0, count: self.gridWidth * self.gridHeight)
    }

    public mutating func reset() {
        for idx in cellStreaks.indices {
            cellStreaks[idx] = 0
        }
        lastDisplayID = nil
        lastFrameGen = nil
        lastOwnerPID = nil
    }

    public mutating func shouldSuppressIdleFrame(
        enabled: Bool,
        previousGrid: [UInt8]?,
        currentGrid: [UInt8],
        isIdleBranch: Bool,
        isExplicitRequest: Bool,
        displayID: CGDirectDisplayID,
        frameGen: UInt64,
        ownerPID: pid_t?,
        axConfirmedUnchanged: Bool,
        menuBarExcludedRows: Int = 0,
        ignoreNormalizedRects: [CGRect] = []
    ) -> Bool {
        let totalCells = gridWidth * gridHeight
        guard currentGrid.count == totalCells else { return false }

        // Explicit requests and command-bound post-action verification frames MUST pass straight through.
        if !isIdleBranch || isExplicitRequest {
            if !isExplicitRequest {
                for idx in cellStreaks.indices { cellStreaks[idx] = 0 }
            }
            lastDisplayID = displayID
            lastFrameGen = frameGen
            lastOwnerPID = ownerPID
            return false
        }

        // Display switch, generation bump, or owner PID change MUST pass straight through.
        if let prevDisplay = lastDisplayID, let prevGen = lastFrameGen,
           (prevDisplay != displayID || prevGen != frameGen || lastOwnerPID != ownerPID) {
            reset()
            lastDisplayID = displayID
            lastFrameGen = frameGen
            lastOwnerPID = ownerPID
            return false
        }
        lastDisplayID = displayID
        lastFrameGen = frameGen
        lastOwnerPID = ownerPID

        guard let prev = previousGrid, prev.count == totalCells else {
            return false
        }

        let startY = max(0, min(gridHeight, menuBarExcludedRows))
        let validIgnore = ignoreNormalizedRects.filter { $0.width > 0 && $0.height > 0 }
        var changedCells = 0
        var outsidePersistentCells = 0
        var persistentCellsTotal = 0

        for y in startY..<gridHeight {
            let rowOffset = y * gridWidth
            let normY = (Double(y) + 0.5) / Double(gridHeight)
            for x in 0..<gridWidth {
                let idx = rowOffset + x
                if !validIgnore.isEmpty {
                    let normX = (Double(x) + 0.5) / Double(gridWidth)
                    let pt = CGPoint(x: normX, y: normY)
                    if validIgnore.contains(where: { $0.contains(pt) }) {
                        cellStreaks[idx] = 0
                        continue
                    }
                }
                let d = abs(Int(currentGrid[idx]) - Int(prev[idx]))
                if d >= cellDeltaCutoff {
                    changedCells += 1
                    let next = cellStreaks[idx] == UInt16.max ? UInt16.max : cellStreaks[idx] + 1
                    cellStreaks[idx] = next
                    if next < persistenceStreakThreshold {
                        outsidePersistentCells += 1
                    }
                } else {
                    cellStreaks[idx] = 0
                }
                if cellStreaks[idx] >= persistenceStreakThreshold {
                    persistentCellsTotal += 1
                }
            }
        }

        guard enabled, changedCells > 0, axConfirmedUnchanged else {
            return false
        }
        guard Double(persistentCellsTotal) <= Double(totalCells) * maxMaskedAreaFraction else {
            return false
        }
        guard outsidePersistentCells == 0 else {
            return false
        }
        suppressedIdleFrameCount += 1
        return true
    }
}

/// A background session waits for an application before capture. Keep the
/// same process even while its last window is minimized.
struct BackgroundCaptureTarget: Equatable, Sendable {
    let bundleID: String?
    let pid: pid_t?

    static func updating(_ previous: Self?, mode: SkydiveMode, bundleID: String?, pid: pid_t?) -> Self? {
        guard mode == .background else { return nil }
        let trimmed = bundleID?.trimmingCharacters(in: .whitespacesAndNewlines)
        let bundle = trimmed?.isEmpty == false ? trimmed : nil
        let process = pid.flatMap { $0 > 0 ? $0 : nil }
        guard bundle != nil || process != nil else { return previous }
        if let bundle, previous?.bundleID?.lowercased() != bundle.lowercased() {
            return Self(bundleID: bundle, pid: process)
        }
        return Self(bundleID: previous?.bundleID ?? bundle, pid: process ?? previous?.pid)
    }

    func matches(pid: pid_t, bundleID: String) -> Bool {
        guard pid > 0, !bundleID.isEmpty else { return false }
        return (self.pid == nil || self.pid == pid) &&
            (self.bundleID == nil || self.bundleID?.lowercased() == bundleID.lowercased())
    }

    func visibleWindowRects(in windows: [[String: Any]]) -> [CGRect] {
        guard let pid else { return [] }
        return windows.compactMap { window in
            guard (window[kCGWindowOwnerPID as String] as? NSNumber)?.int32Value == pid,
                  window[kCGWindowLayer as String] as? Int == 0,
                  let bounds = window[kCGWindowBounds as String] as? [String: Any],
                  let rect = CGRect(dictionaryRepresentation: bounds as CFDictionary),
                  rect.width >= 20, rect.height >= 20 else { return nil }
            return rect
        }
    }
}

// A value copy travels with the SCContentFilter that produced the pixels.
// Never consult the newest requested epoch while encoding an older capture.
struct CaptureWindowExclusions: Equatable, Sendable {
    let ids: Set<CGWindowID>
    let epoch: Int64?

    func accepts(_ next: Self, newSession: Bool) -> Bool {
        if let incoming = next.epoch, !(0...9_007_199_254_740_991).contains(incoming) { return false }
        if newSession { return true }
        if let epoch {
            guard let incoming = next.epoch, incoming > epoch else { return false }
        }
        return next != self
    }

    func stamp(_ meta: inout [String: JSONValue]) {
        if let epoch { meta["exclusion_epoch"] = .int(epoch) }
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
    private var clicks: ClickObservation
    private let captureQueue = DispatchQueue(label: "com.heylinger.skydive.capture", qos: .utility)
    private let stateLock = NSLock()
    private let ciContext = CIContext(options: [.useSoftwareRenderer: false])

    private var stream: SCStream?
    private var snapshotSource: (display: SCDisplay, filter: SCContentFilter, exclusions: CaptureWindowExclusions,
                                 windowAccess: AXWindowAccess)?
    private var postActionFrames = PostActionFrames()
    private var composerGate = ComposerCaptureGate()
    private var activeDisplayID: CGDirectDisplayID = 0
    private var lastCursorDisplayID: CGDirectDisplayID = 0
    private var displayLocked = false
    private var lockedDisplayID: CGDirectDisplayID?
    private var visionShmStagingEnabled: Bool = {
        guard let raw = ProcessInfo.processInfo.environment["SKYDIVE_VISION_SHM"]?
            .trimmingCharacters(in: .whitespacesAndNewlines).lowercased() else {
            return false
        }
        return raw == "1" || raw == "true" || raw == "yes" || raw == "on"
    }()
    private let visionShmRing = VisionShmStagingRing()

    /// Opt-in POSIX shared-memory frame staging (`SKYDIVE_VISION_SHM=1`).
    public var enableVisionShmStaging: Bool {
        get { stateLock.withLock { visionShmStagingEnabled } }
        set {
            stateLock.withLock { visionShmStagingEnabled = newValue }
            if !newValue {
                visionShmRing.unlinkAll()
            }
        }
    }

    package func stageVisionShmForTesting(jpegData: Data, width: Int, height: Int) -> VisionShmDescriptor? {
        guard enableVisionShmStaging else { return nil }
        return visionShmRing.stage(jpegData: jpegData, width: width, height: height)
    }

    package func activeVisionShmNamesForTesting() -> [String] {
        visionShmRing.activeSegmentNames()
    }
    private struct CachedFrontmostApp: Sendable {
        var bundleID: String?
        var appName: String?
        var pid: pid_t?
        var updatedAtMs: Double = 0
        var populated: Bool = false
    }
    private let frontmostLock = NSLock()
    private var cachedFrontmostApp = CachedFrontmostApp()
    private var frontmostRefreshInFlight = false
    private var workspaceActivateObserver: NSObjectProtocol?
    /// Port D rollback flag (defaults to `true`): follow cursor across displays ONLY when the cursor
    /// actually moved to a different display since last check, so `peek` / `open` onto Display B
    /// is never yanked back by a parked hardware cursor on Display A.
    public var enableMovedCursorOnlyDisplayFollow: Bool = true
    /// Exp 03 rollback flag (defaults to `false`): mask continuously-moving regions ONLY on the idle
    /// `.changedOnly` branch when AX confirms zero control additions and zero focus changes.
    public var enableIdlePersistentMotionFilter: Bool = false
    /// Optional AX confirmation hook for `enableIdlePersistentMotionFilter`; returns `true` ONLY when
    /// AX positively confirms no new controls, no focus change, and non-truncated coverage.
    public var isIdleAXConfirmedUnchanged: (@Sendable (_ pid: pid_t?) -> Bool)?
    private var idleMotionMask = IdlePersistentMotionMask()
    private var lastEvaluatedStandardGrid: [UInt8]?
    private var targetFPS: Int32 = 4
    private let useDisplayFrameRate: Bool
    private var systemAudioPolicy: SystemAudioCaptureConfiguration
    private var cursorPreference = true
    private var readingLabels = false
    private var showsCursor: Bool { cursorPreference && !readingLabels }
    package static func jpegQuality(_ tier: TileBudgetTier) -> Double { tier == .inspect ? 0.82 : 0.72 }
    private var isRunning = false
    // A permissions poll or a host wake must not undo a stop in the macOS picker.
    private var stoppedByUser = false
    // Live JPEG and inspect ROI share a wire sequence. An ROI must never
    // rename the latest full-screen snapshot or its AX/click observations.
    private var mediaSeq: UInt32 = 0
    private var frameSeq: UInt32 = 0
    private var lastSuppressedReason: PrivacySuppressionReason?
    private var lastSuppressedBundleID: String?
    private var cachedDisplays: [DisplayDescriptor] = []
    private var displayMonitor: DispatchSourceTimer?
    private var screenObserver: NSObjectProtocol?
    private var streamEpoch: UInt64 = 0
    private var activatedPID: pid_t?
    private var pendingPeek: (id: CGDirectDisplayID, request: String)?
    private var peekCursorDisplay: CGDirectDisplayID?
    struct Redaction: Sendable {
        let fields: [CGRect]
        let valid: @Sendable () -> Bool
    }
    enum RedactionUse: Sendable {
        case ordinary(sampledAt: Double)
        case auxiliary
        case secondary

        static func frame(at time: Double?, request: StillFrameRequest?) -> Self {
            // A queued buffer's arrival time cannot prove when it was sampled.
            guard let time else { return .auxiliary }
            // A caller can ask for an inspect with a standard pixel budget.
            // Only a regular stream sample or a post-action frame can recover.
            if case .inspect = request { return .auxiliary }
            return .ordinary(sampledAt: time)
        }
    }
    var prepareSecureRects: (@Sendable (pid_t?, AXWindowAccess, RedactionUse) -> Redaction?)?

    // A missing proof is distinct from an empty set of sensitive rectangles.
    // Call outside stateLock. Never let an optional provider turn a denial
    // into an unmasked capture.
    private func redaction(for pid: pid_t?, use: RedactionUse = .auxiliary) -> Redaction? {
        guard let prepareSecureRects else { return Redaction(fields: [], valid: { true }) }
        return prepareSecureRects(pid, currentWindowAccess, use)
    }
    private var latestCGImage: CGImage?
    private var labelAnchor: LabelAnchor?
    private var preparationID: UUID?
    private var preparedLabels: PreparedLabels?
    private var latestSnapshot: DisplayFrameSnapshot?
    private var latestTarget: AXObservationQueue.Target?
    private var captureMode: SkydiveMode = .dryRun
    private var backgroundTarget: BackgroundCaptureTarget?
    private var targetUnavailable = false
    private var targetMonitor: DispatchSourceTimer?
    private var suppressionRecoveryTimer: DispatchSourceTimer?
    private struct DeferredWake {
        let ownsSession: @Sendable () -> Bool
        let failure: WakeProbe?
    }
    private var wakeAfterPrivacyClearance: DeferredWake?
    private var activeCaptureRect: CGRect?
    private var activeTargetAppPID: pid_t?
    private var activeTargetAppBundleID: String?
    private struct StreamSwitch: Equatable {
        let id = UUID()
        let isRecovery: Bool
    }
    private var streamSwitch: StreamSwitch?
    private var isSwitchingStream: Bool { streamSwitch != nil }
    private var pendingStreamSwitch = false
    private var pendingPointerMarker: (point: CGPoint, recordedAtMs: Double)?
    private var hostParentPID: pid_t?
    private var exclusions = CaptureWindowExclusions(ids: [], epoch: nil)
    private var isHibernatedState = false
    private var hostEnabled = true
    private var powerGeneration: UInt64 = 0
    private var pendingHibernateDrainGen: UInt64?
    private var simulatedStreamActiveForTesting = false
    private var inFlightCaptureCount: Int = 0
    private var captureDrainCallbacks: [@Sendable () -> Void] = []
    private var pendingWakeInspectClosures: [@Sendable () -> Void] = []
    private var pendingStreamStopTask: Task<Bool, Never>?
    private var unstoppedStreams: [SCStream] = []
    private var pendingWakeProbe: WakeProbe?
    private let roiPublishGate = NSLock()
    /// Test hook simulating an active `SCStream.stopCapture()` invocation in headless unit tests [Round-2 P1-7].
    var simulatedStreamStopHookForTesting: (@Sendable () async throws -> Void)?
    /// Test hook bypassing live ScreenCaptureKit display capture in `peekSecondaryDisplayStatic` for unit tests.
    var secondaryStaticPeekMockForTesting: (@Sendable (_ displayID: CGDirectDisplayID, _ requestId: String, _ tier: TileBudgetTier) -> (jpeg: Data, width: Int, height: Int, rect: CGRect, scale: Double)?)?

    /// Leak-proof once-only token tracking an in-flight still/ROI capture (`SCScreenshotManager`).
    /// Guarantees `inFlightCaptureCount` decrements even if a framework callback is dropped on teardown [D4-08].
    private final class InFlightCaptureToken: @unchecked Sendable {
        private let once = OSAllocatedUnfairLock(initialState: false)
        private let onRelease: @Sendable () -> Void

        init(onRelease: @escaping @Sendable () -> Void) {
            self.onRelease = onRelease
        }

        func complete() {
            let shouldFire = once.withLock { alreadyCompleted -> Bool in
                guard !alreadyCompleted else { return false }
                alreadyCompleted = true
                return true
            }
            if shouldFire {
                onRelease()
            }
        }

        deinit {
            complete()
        }
    }

    public static let streamQueueDepth: Int = 8

    static func minimumFrameInterval(fps: Int32, useDisplayFrameRate: Bool) -> CMTime {
        if useDisplayFrameRate { return .zero }
        return CMTime(seconds: 0.5 / Double(max(1, fps)), preferredTimescale: 1_000_000)
    }

    public static let pointerMarkerTTLMs: Double = 3_000.0
    public static let roiTileBudgetCap: Int = 256
    public static let roiJpegQuality: Double = 0.85

    public var onFrameReady: FrameHandler?
    var verifiedPageCommand: (@Sendable ([String: JSONValue]) -> String?)?
    var onWakeRefresh: (@Sendable (WakeProbe) -> Void)?
    // Snapshot the owner before retiring a stream. A new session cannot inherit its retry.
    var captureSessionGuard: (@Sendable () -> (@Sendable () -> Bool)?)?
    public var onSecondaryPeekFrameReady: FrameHandler?
    var onDisplayInvalidated: (@Sendable () -> Void)?
    public var onROIFeatureReady: (@Sendable (_ jpeg: Data, _ seq: UInt32, _ roiRect: [Double]) -> Void)?
    public var onROIInspectFrameReady: (@Sendable (_ jpeg: Data, _ meta: [String: JSONValue], _ seq: UInt32) -> Void)?
    public var onLumaGridSampled: (@Sendable (_ grid: [UInt8], _ seq: UInt64, _ monotonicMs: Double) -> Void)?
    public var onPrivacySuppressed: PrivacySuppressionHandler?
    public var onBackgroundTargetUnavailable: (@Sendable () -> Void)?
    public var onError: ErrorHandler?
    public var excludedOverlayRectsProvider: (@Sendable () -> [CGRect])?
    public var axActionableChecker: (@Sendable (_ pid: pid_t, _ point: CGPoint, _ box: CGRect) -> VisualLabelHit)?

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

    public static func shouldFollowCursorDisplay(
        previousCursorDisplayID: CGDirectDisplayID,
        currentCursorDisplayID: CGDirectDisplayID,
        activeDisplayID: CGDirectDisplayID,
        movedOnly: Bool = true,
        displayLocked: Bool = false
    ) -> Bool {
        guard !displayLocked else { return false }
        guard activeDisplayID != 0, currentCursorDisplayID != 0, currentCursorDisplayID != activeDisplayID else {
            return false
        }
        if movedOnly {
            return previousCursorDisplayID != 0 && currentCursorDisplayID != previousCursorDisplayID
        }
        return true
    }

    public var isDisplayLocked: Bool {
        stateLock.withLock { displayLocked }
    }

    public var currentLockedDisplayID: CGDirectDisplayID? {
        stateLock.withLock { displayLocked ? lockedDisplayID : nil }
    }

    public func setDisplayLock(locked: Bool, displayID: CGDirectDisplayID? = nil) {
        stateLock.withLock {
            displayLocked = locked
            if locked {
                if let displayID, displayID != 0 {
                    lockedDisplayID = displayID
                } else if activeDisplayID != 0 {
                    lockedDisplayID = activeDisplayID
                }
            } else {
                lockedDisplayID = nil
            }
        }
    }

    /// Resolves the display containing the frontmost application's top-most visible standard window.
    public func frontmostWindowDisplayID(frontmostPIDOverride: pid_t? = nil) -> CGDirectDisplayID? {
        let pid = frontmostPIDOverride ?? readFrontmostAndCursor().pid
        guard let pid, pid > 0, pid != getpid(),
              let list = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] else {
            return nil
        }
        for entry in list {
            guard (entry[kCGWindowOwnerPID as String] as? NSNumber)?.int32Value == pid,
                  (entry[kCGWindowLayer as String] as? Int ?? 0) == 0,
                  let bounds = entry[kCGWindowBounds as String] as? [String: Any],
                  let rect = CGRect(dictionaryRepresentation: bounds as CFDictionary),
                  rect.width >= 40, rect.height >= 40 else {
                continue
            }
            let center = CGPoint(x: rect.midX, y: rect.midY)
            return displayIDForPoint(center)
        }
        return nil
    }

    /// Aligns active full-display capture with a newly activated frontmost application's primary window
    /// when that window opens on another display (`Port D` multi-display handoff parity).
    @discardableResult
    public func alignWithFrontmostWindowDisplayIfNeeded(frontmostPIDOverride: pid_t? = nil) -> CGDirectDisplayID? {
        let pid = frontmostPIDOverride ?? readFrontmostAndCursor().pid
        guard let pid, pid > 0, pid != getpid(),
              let winDisplayID = frontmostWindowDisplayID(frontmostPIDOverride: pid) else {
            return nil
        }
        let gen = stateLock.withLock { frameFence.currentSnapshot().frameGen }
        _ = peek(displayID: winDisplayID, generation: gen, requestID: "align-window-\(pid)", allowSingleDisplay: true)
        return winDisplayID
    }

    /// Aligns active capture to the frontmost key window's display at turn start unless a virtual peek or display lock is active.
    public func alignWithFrontmostWindowIfUnpeeked() {
        let isPeekOrLockPinned = stateLock.withLock { pendingPeek != nil || peekCursorDisplay != nil || displayLocked }
        guard !isPeekOrLockPinned else { return }
        _ = alignWithFrontmostWindowDisplayIfNeeded()
    }

    func peek(displayID: CGDirectDisplayID, generation: UInt64, requestID: String, allowSingleDisplay: Bool = true) -> Bool {
        let cursorDisplay = CGEvent(source: nil).flatMap { displayIDForPoint($0.location) }
        let outcome = stateLock.withLock { () -> (accepted: Bool, launchSwitch: Bool) in
            if let cursorDisplay {
                lastCursorDisplayID = cursorDisplay
            }
            guard isRunning, !isHibernatedState,
                  lastSuppressedReason == nil, backgroundTarget == nil,
                  captureMode == .drive || captureMode == .guide,
                  generation > 0, !requestID.isEmpty,
                  (pendingPeek == nil || allowSingleDisplay || pendingPeek?.request.hasPrefix("align-window-") == true) else {
                return (false, false)
            }
            let displayKnown = cachedDisplays.contains(where: { $0.displayId == displayID }) ||
                (cachedDisplays.isEmpty && CGDisplayIsActive(displayID) != 0)
            guard displayKnown else { return (false, false) }

            let currentGen = frameFence.currentSnapshot().frameGen
            let switchingNow = isSwitchingStream || pendingStreamSwitch || snapshotSource == nil
            if !switchingNow {
                guard generation == currentGen, activeDisplayID != displayID else {
                    return (false, false)
                }
                pendingPeek = (displayID, requestID)
                peekCursorDisplay = cursorDisplay
                if displayLocked {
                    lockedDisplayID = displayID
                }
                snapshotSource = nil
                clearFrameLocked()
                _ = frameFence.bumpGeneration()
                return (true, true)
            }

            // Stream switch is already in flight (e.g. cold-start or turn-start window alignment):
            // accept either the current fence generation or the immediately preceding generation
            // before any frame of the in-flight switch has published, latch `pendingPeek`, and coalesce!
            guard generation == currentGen || (latestSnapshot == nil && currentGen == generation + 1) else {
                return (false, false)
            }
            pendingPeek = (displayID, requestID)
            peekCursorDisplay = cursorDisplay
            if displayLocked {
                lockedDisplayID = displayID
            }
            snapshotSource = nil
            clearFrameLocked()
            if generation == currentGen {
                _ = frameFence.bumpGeneration()
            }
            if isSwitchingStream {
                pendingStreamSwitch = true
                return (true, false)
            }
            return (true, true)
        }
        if outcome.accepted {
            onDisplayInvalidated?()
            if outcome.launchSwitch {
                Task { [weak self] in
                    await self?.startOrSwitchStream(preferredDisplayID: displayID, peekRequest: requestID)
                }
            }
        }
        return outcome.accepted
    }

    func configureForPeekCoalescingTesting(
        isRunning: Bool = true,
        mode: SkydiveMode = .drive,
        activeDisplayID: CGDirectDisplayID,
        knownDisplayIDs: [CGDirectDisplayID],
        isSwitching: Bool,
        pendingSwitch: Bool = false,
        frameGen: UInt64,
        stream: SCStream? = nil
    ) {
        stateLock.withLock {
            self.isRunning = isRunning
            self.isHibernatedState = false
            self.captureMode = mode
            self.backgroundTarget = nil
            self.lastSuppressedReason = nil
            self.activeDisplayID = activeDisplayID
            self.stream = stream
            self.streamSwitch = isSwitching ? StreamSwitch(isRecovery: false) : nil
            self.pendingStreamSwitch = pendingSwitch
            self.snapshotSource = nil
            self.latestSnapshot = nil
            self.pendingPeek = nil
            self.cachedDisplays = knownDisplayIDs.map { id in
                DisplayDescriptor(
                    displayId: id,
                    rect: [0, 0, 1440, 900],
                    scale: 2.0,
                    isActive: id == activeDisplayID
                )
            }
            while self.frameFence.currentSnapshot().frameGen < frameGen {
                _ = self.frameFence.bumpGeneration()
            }
        }
    }

    func currentPeekStateForTesting() -> (pendingPeek: (id: CGDirectDisplayID, request: String)?, pendingStreamSwitch: Bool, frameGen: UInt64) {
        stateLock.withLock {
            (
                pendingPeek: pendingPeek,
                pendingStreamSwitch: pendingStreamSwitch,
                frameGen: frameFence.currentSnapshot().frameGen
            )
        }
    }

    // A stationary SCStream has no callbacks when cursor pixels are disabled.
    // Track the physical display independently while respecting a virtual peek.
    private func updateDisplayMonitorLocked() {
        displayMonitor?.cancel()
        displayMonitor = nil
        guard isRunning, backgroundTarget == nil, cachedDisplays.count > 1 else { return }
        let monitor = DispatchSource.makeTimerSource(queue: captureQueue)
        monitor.schedule(deadline: .now() + .milliseconds(180), repeating: .milliseconds(180),
                         leeway: .milliseconds(20))
        monitor.setEventHandler { [weak self] in _ = self?.switchToCursorDisplayIfNeeded() }
        monitor.resume()
        displayMonitor = monitor
    }

    @discardableResult
    private func switchToCursorDisplayIfNeeded(cursor: CGPoint? = nil) -> Bool {
        guard let point = cursor ?? CGEvent(source: nil)?.location, let display = displayIDForPoint(point) else {
            return false
        }
        let movedOnly = enableMovedCursorOnlyDisplayFollow
        let restart = stateLock.withLock { () -> Bool in
            let prevCursorDisplay = lastCursorDisplayID
            lastCursorDisplayID = display
            guard !displayLocked else { return false }
            guard isRunning, backgroundTarget == nil, snapshotSource != nil, lastSuppressedReason == nil,
                  !isSwitchingStream, pendingPeek == nil, peekCursorDisplay != display,
                  cachedDisplays.count > 1, cachedDisplays.contains(where: { $0.displayId == display }) else { return false }
            peekCursorDisplay = nil
            guard Self.shouldFollowCursorDisplay(
                previousCursorDisplayID: prevCursorDisplay,
                currentCursorDisplayID: display,
                activeDisplayID: activeDisplayID,
                movedOnly: movedOnly,
                displayLocked: displayLocked
            ) else { return false }
            snapshotSource = nil
            clearFrameLocked()
            _ = frameFence.bumpGeneration()
            return true
        }
        if restart {
            onDisplayInvalidated?()
            Task { [weak self] in await self?.startOrSwitchStream(preferredDisplayID: display) }
        }
        return restart
    }

    private func bumpStreamEpochLocked() {
        streamEpoch &+= 1
        activatedPID = nil
    }

    private func screensChanged() {
        let restart = stateLock.withLock { () -> Bool in
            guard isRunning else { return false }
            pendingPeek = nil
            peekCursorDisplay = nil
            snapshotSource = nil
            clearFrameLocked()
            _ = frameFence.bumpGeneration()
            return true
        }
        if restart {
            onDisplayInvalidated?()
            let current = frontmostWindowDisplayID() ?? CGEvent(source: nil).flatMap { displayIDForPoint($0.location) }
            Task { [weak self] in await self?.startOrSwitchStream(preferredDisplayID: current) }
        }
    }

    public func setHostParentPID(_ pid: pid_t?) {
        let validPID = (pid ?? 0) > 1 ? pid : nil
        updateExclusions {
            guard self.hostParentPID != validPID else { return false }
            self.hostParentPID = validPID
            return true
        }
    }

    public func setExcludedWindowIDs(_ windowIDs: Set<CGWindowID>, exclusionEpoch: Int64? = nil,
                                     newSession: Bool = false) {
        let next = CaptureWindowExclusions(ids: windowIDs, epoch: exclusionEpoch)
        updateExclusions {
            guard self.exclusions.accepts(next, newSession: newSession) else { return false }
            self.exclusions = next
            return true
        }
    }

    // Do not wait for ScreenCaptureKit to restart. Once this call returns, no
    // image from the former window list may become a new input or ROI source.
    private func updateExclusions(_ update: () -> Bool) {
        let refresh = roiPublishGate.withLock {
            stateLock.withLock { () -> (invalidated: Bool, restart: Bool) in
                guard update() else { return (false, false) }
                snapshotSource = nil
                pendingPeek = nil
                peekCursorDisplay = nil
                postActionFrames = PostActionFrames()
                clearFrameLocked()
                guard isRunning else { return (false, false) }
                _ = frameFence.bumpGeneration()
                if isSwitchingStream { pendingStreamSwitch = true }
                return (true, !isSwitchingStream)
            }
        }
        if refresh.invalidated { onDisplayInvalidated?() }
        if refresh.restart {
            Task { [weak self] in await self?.startOrSwitchStream(preferredDisplayID: nil) }
        }
    }

    public func setCaptureTarget(mode: SkydiveMode, bundleID: String?, pid: pid_t?) {
        let shouldRestart: Bool = stateLock.withLock {
            let target = BackgroundCaptureTarget.updating(backgroundTarget, mode: mode, bundleID: bundleID, pid: pid)
            guard captureMode != mode || backgroundTarget != target else { return false }
            captureMode = mode
            pendingPeek = nil
            peekCursorDisplay = nil
            if mode != .drive { pendingPointerMarker = nil }
            readingLabels = false
            backgroundTarget = target
            targetUnavailable = false
            if isRunning {
                updateTargetMonitorLocked()
                clearFrameLocked()
                snapshotSource = nil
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

    func retainPlanningFrame(_ seq: UInt64?, prepareLabelsIn area: CGRect? = nil) {
        var refreshOwner: pid_t?
        let ticket = stateLock.withLock { () -> UUID? in
            clicks.retain(seq, surface: area)
            preparationID = nil
            preparedLabels = nil
            guard let area, let seq, isRunning, captureMode == .drive, let owner = latestTarget?.pid,
                  latestSnapshot?.displayRect.contains(area) == true else { return nil }
            guard seq == UInt64(frameSeq) else {
                // The changed frame may have arrived before the planning message.
                if clicks.replaced == seq { refreshOwner = owner }
                return nil
            }
            let id = UUID()
            preparationID = id
            return id
        }
        if let refreshOwner {
            requestPostActionFrame(after: SkydiveProtocolConstants.monotonicNowMs(), owner: refreshOwner)
        } else if let ticket, let area {
            captureQueue.async { [weak self] in
                self?.captureStill(.inspect(id: ticket.uuidString, tier: .standard, labelsIn: area), preparing: ticket)
            }
        }
    }

    func matchesClick(_ point: CGPoint, seq: UInt64) -> Bool {
        stateLock.withLock { clicks.matches(point, seq: seq) }
    }

    /// Only a one-shot sample from this request can supply a timestamp.
    /// Missing or foreign clocks fall back to the conservative start time.
    static func approvalSampleTime(start: Double, presentation: Double, received: Double) -> Double {
        guard presentation.isFinite, presentation >= start, presentation <= received else { return start }
        return presentation
    }

    static func approvalSamplesAreFresh(_ screen: Double, _ window: Double,
                                        notification: Double? = nil, now: Double) -> Bool {
        func fresh(_ time: Double) -> Bool { (0...250).contains(now - time) }
        return fresh(screen) && fresh(window) && (notification.map(fresh) ?? true)
    }

    /// The callback retains only the derived value and the sample time, never pixels.
    private func beginBeforeDownStill<Value: Sendable>(
        filter: SCContentFilter, config: SCStreamConfiguration, deadline: DispatchTime,
        read: @escaping @Sendable (CVPixelBuffer, Double) -> Value?
    ) -> () -> (value: Value?, timedOut: Bool) {
        guard DispatchTime.now() < deadline else { return { (nil, true) } }
        let token = beginInFlightCaptureToken()
        let result = OSAllocatedUnfairLock<Value?>(initialState: nil)
        let ready = DispatchSemaphore(value: 0)
        let start = SkydiveProtocolConstants.monotonicNowMs()
        SCScreenshotManager.captureSampleBuffer(contentFilter: filter, configuration: config) { sample, error in
            defer { ready.signal(); token.complete() }
            guard error == nil, let sample, sample.isValid, DispatchTime.now() < deadline,
                  let pixels = CMSampleBufferGetImageBuffer(sample),
                  CVPixelBufferGetPixelFormatType(pixels) == kCVPixelFormatType_32BGRA else { return }
            let attachments = CMSampleBufferGetSampleAttachmentsArray(sample, createIfNecessary: false)
                as? [[SCStreamFrameInfo: Any]]
            if let status = attachments?.first?[.status] as? Int, status != SCFrameStatus.complete.rawValue { return }
            let time = Self.approvalSampleTime(start: start, presentation: sample.presentationTimeStamp.seconds * 1_000,
                                               received: SkydiveProtocolConstants.monotonicNowMs())
            let value = read(pixels, time)
            result.withLock { $0 = value }
        }
        return {
            guard ready.wait(timeout: deadline) == .success, DispatchTime.now() < deadline else { return (nil, true) }
            return (result.withLock { $0 }, false)
        }
    }

    // A foreground or composer transition can clear the frame and resume
    // within one power generation. Use both existing invalidation counters.
    var approvalEpoch: (power: UInt64, frames: UInt64) {
        stateLock.withLock { (powerGeneration, streamEpoch) }
    }

    /// One alpha-only read of the verified system window. The regular capture
    /// stream can be scaled and its previous frame is never approval evidence.
    final class NotificationSample: NSObject, SCStreamOutput, SCStreamDelegate, @unchecked Sendable {
        typealias Result = (clearance: GuardianPatch.Capture.Clearance, time: Double, presentation: Double)
        let queue = DispatchQueue(label: "Skydive.NotificationSample", qos: .userInitiated)
        private let capture: GuardianPatch.Capture
        private let start = SkydiveProtocolConstants.monotonicNowMs()
        private let deadline: DispatchTime
        private let authorized: @Sendable () -> Bool
        private let ready = DispatchSemaphore(value: 0)
        // Only accessed on queue. A later sample can revoke, never renew.
        private var result: Result?
        private var lastPresentation: Double?
        private var closed = false

        init(_ capture: GuardianPatch.Capture, deadline: DispatchTime, authorized: @escaping @Sendable () -> Bool) {
            self.capture = capture
            self.deadline = deadline
            self.authorized = authorized
        }

        func stream(_ stream: SCStream, didStopWithError error: Error) {
            queue.async { self.reject() }
        }

        private func reject() {
            if !closed && result == nil { ready.signal() }
            result = nil
            closed = true
        }

        // ScreenCaptureKit may enqueue a buffer before the scheduled refresh.
        // Never approve before it was displayed. Age the proof from the earlier
        // of receipt and presentation, even when the callback arrived early.
        static func frameTime(start: Double, presentation: Double, received: Double, by end: Double) -> Double? {
            guard presentation.isFinite, presentation >= start, received >= start,
                  presentation <= end, received <= end else { return nil }
            return min(presentation, received)
        }

        func record(_ time: Double, read: () -> GuardianPatch.Capture.Clearance?) {
            dispatchPrecondition(condition: .onQueue(queue))
            guard !closed else { return }
            guard let stamp = Self.frameTime(start: lastPresentation ?? start, presentation: time,
                                            received: SkydiveProtocolConstants.monotonicNowMs(),
                                            by: Double(deadline.uptimeNanoseconds) / 1_000_000),
                  DispatchTime.now() < deadline, authorized(), let proof = read() else { return reject() }
            lastPresentation = time
            if result == nil {
                result = (proof, stamp, time)
                ready.signal()
            }
        }

        func stream(_ stream: SCStream, didOutputSampleBuffer sample: CMSampleBuffer,
                    of type: SCStreamOutputType) {
            guard type == .screen, !closed else { return }
            guard sample.isValid,
                  let info = CMSampleBufferGetSampleAttachmentsArray(sample, createIfNecessary: false)
                    as? [[SCStreamFrameInfo: Any]],
                  let status = info.first?[.status] as? Int else { return reject() }
            if status == SCFrameStatus.idle.rawValue { return }
            guard status == SCFrameStatus.complete.rawValue,
                  let ticks = info.first?[.displayTime] as? NSNumber else { return reject() }
            let time = CMClockMakeHostTimeFromSystemUnits(ticks.uint64Value).seconds * 1_000
            record(time) {
                guard let buffer = CMSampleBufferGetImageBuffer(sample) else { return nil }
                return capture.clearNotification(buffer)
            }
        }

        func finish(started: Bool, validating: () -> Bool) -> Result? {
            let valid = started && ready.wait(timeout: deadline) == .success && validating()
            // Drain any obstruction received while waiting for the raw window
            // or checking hit targets. No callback can read pixels after this.
            return queue.sync {
                defer { closed = true }
                guard valid, !closed, DispatchTime.now() < deadline, authorized(),
                      let result, result.presentation <= SkydiveProtocolConstants.monotonicNowMs() else { return nil }
                // Only the first displayed sample grants clearance. Later
                // callbacks (even for an upcoming refresh) can only veto it.
                return result
            }
        }
    }

    /// The extra read never modifies the desktop or contributes a model frame.
    /// Serial screenshot requests can make the first sample expire. Start this
    /// short-lived crop alongside the raw window proof, using the same deadline.
    private func beginNotificationSample(filter: SCContentFilter, config: SCStreamConfiguration,
                                         capture: GuardianPatch.Capture,
                                         epoch: (power: UInt64, frames: UInt64), deadline: DispatchTime)
        -> (() -> Bool) -> NotificationSample.Result? {
        guard DispatchTime.now() < deadline else { return { _ in nil } }
        let token = beginInFlightCaptureToken()
        config.shouldBeOpaque = false
        let output = NotificationSample(capture, deadline: deadline) { [weak self] in
            guard let self else { return false }
            return self.stateLock.withLock {
                (self.powerGeneration, self.streamEpoch) == epoch && self.isRunning && !self.isHibernatedState &&
                    !self.isSwitchingStream && !self.pendingStreamSwitch && self.captureMode == .drive &&
                    self.lastSuppressedReason == nil && !self.targetUnavailable
            }
        }
        let source = SCStream(filter: filter, configuration: config, delegate: output)
        do {
            try source.addStreamOutput(output, type: .screen, sampleHandlerQueue: output.queue)
        } catch {
            token.complete()
            return { _ in nil }
        }
        let started = DispatchGroup()
        let ok = OSAllocatedUnfairLock(initialState: false)
        started.enter()
        source.startCapture { error in
            ok.withLock { $0 = error == nil }
            started.leave()
        }
        return { [self] validate in
            defer {
                // If startup is late, do not race stop against it. Drain the same
                // token and retry failed stops through the normal teardown path.
                started.notify(queue: .global(qos: .userInitiated)) { [self] in
                    try? source.removeStreamOutput(output, type: .screen)
                    guard ok.withLock({ $0 }) else { token.complete(); return }
                    let stopping = launchStreamStopTask(source)
                    Task {
                        _ = await stopping.value
                        token.complete()
                    }
                }
            }
            let running = started.wait(timeout: deadline) == .success && ok.withLock({ $0 })
            return output.finish(started: running, validating: validate)
        }
    }

    /// Transparent drawing panels can span a whole display. Only AppKit can
    /// attest that one of our own panels is currently passing through input.
    private func guardianWindows(pid: pid_t, bundle: String, points: [CGPoint], deadline: DispatchTime)
        -> (panels: Set<CGWindowID>, hits: [CGWindowID], dockPID: pid_t?, notificationPID: pid_t?)? {
        let result = OSAllocatedUnfairLock<(Set<CGWindowID>, [CGWindowID], pid_t?, pid_t?)?>(initialState: nil)
        let ready = DispatchSemaphore(value: 0)
        DispatchQueue.main.async { [weak self] in
            defer { ready.signal() }
            guard let self, DispatchTime.now() < deadline, let app = NSApp,
                  let front = NSWorkspace.shared.frontmostApplication, !front.isTerminated,
                  front.processIdentifier == pid, front.bundleIdentifier == bundle, !bundle.isEmpty,
                  !self.privacyPolicy.isProtectedAppName(front.localizedName) else { return }
            for window in app.windows where window is NSPanel &&
                window.accessibilityIdentifier() == InkPresentation.closePanelAccessibilityIdentifier {
                window.ignoresMouseEvents = true
                if window.isVisible { window.orderOut(nil) }
            }
            let panels = app.windows.compactMap { window -> CGWindowID? in
                guard window is NSPanel, window.isVisible, window.ignoresMouseEvents, !window.isOpaque,
                      window.level.rawValue > NSWindow.Level.normal.rawValue,
                      window.backgroundColor.alphaComponent == 0 else { return nil }
                return CGWindowID(exactly: window.windowNumber)
            }
            var hits = [CGWindowID]()
            for point in points {
                let corners = [-15.5, 15.5].flatMap { dx in
                    [-15.5, 15.5].map { dy in CGPoint(x: point.x + dx, y: point.y + dy) }
                }
                guard DispatchTime.now() < deadline,
                      let hit = SharedPointer.hitWindow(at: point, alsoCovering: corners) else { return }
                hits.append(hit)
            }
            let dock = NSRunningApplication.runningApplications(withBundleIdentifier: "com.apple.dock").first {
                !$0.isTerminated && $0.executableURL?.path == "/System/Library/CoreServices/Dock.app/Contents/MacOS/Dock"
            }
            let notices = NSRunningApplication.runningApplications(withBundleIdentifier: "com.apple.notificationcenterui").filter {
                !$0.isTerminated && $0.executableURL?.path ==
                    "/System/Library/CoreServices/NotificationCenter.app/Contents/MacOS/NotificationCenter"
            }
            let proof = (Set(panels), hits, dock?.processIdentifier,
                         notices.count == 1 ? notices[0].processIdentifier : nil)
            result.withLock { $0 = proof }
        }
        guard ready.wait(timeout: deadline) == .success else { return nil }
        return result.withLock { $0 }
    }

    // Keep target-window pixels and notification alpha in independent filters.
    // Neither can replace the current filtered display proof.
    private struct GuardianFilters {
        let raw: SCContentFilter
        let notification: SCContentFilter?
    }

    private func guardianWindowFilter(_ capture: GuardianPatch.Capture, display: DisplayFrameSnapshot,
                                      deadline: DispatchTime) -> GuardianFilters? {
        let result = OSAllocatedUnfairLock<GuardianFilters?>(initialState: nil)
        let ready = DispatchSemaphore(value: 0)
        SCShareableContent.getExcludingDesktopWindows(true, onScreenWindowsOnly: true) { content, error in
            defer { ready.signal() }
            guard error == nil, let content, DispatchTime.now() < deadline,
                  let screen = content.displays.first(where: {
                      $0.displayID == display.displayID && $0.frame == display.displayRect
                  }) else { return }
            let windows = content.windows.filter { window in
                guard window.isOnScreen, let owner = window.owningApplication else { return false }
                return capture.permitsWindow(id: window.windowID, owner: owner.processID, bounds: window.frame)
            }
            guard !windows.isEmpty, Set(windows.map(\.windowID)) == capture.windowIDs else { return }
            let filter = SCContentFilter(display: screen, including: windows)
            guard Double(filter.pointPixelScale) == display.scale else { return }
            var notification: SCContentFilter?
            if let expected = capture.notificationWindow {
                guard #available(macOS 15.2, *) else { return }
                let matching = content.windows.filter { window in
                    guard window.isOnScreen, let owner = window.owningApplication,
                          owner.bundleIdentifier == "com.apple.notificationcenterui" else { return false }
                    return expected.matches(id: window.windowID, pid: owner.processID,
                                            layer: window.windowLayer, bounds: window.frame)
                }
                guard matching.count == 1 else { return }
                let notice = SCContentFilter(display: screen, including: matching)
                guard notice.includedWindows.map(\.windowID) == [expected.id],
                      Double(notice.pointPixelScale) == display.scale,
                      Set(filter.includedWindows.map(\.windowID)) == capture.windowIDs else { return }
                notification = notice
            }
            let filters = GuardianFilters(raw: filter, notification: notification)
            result.withLock { $0 = filters }
        }
        guard ready.wait(timeout: deadline) == .success, DispatchTime.now() < deadline else { return nil }
        return result.withLock { $0 }
    }

    /// Run on the input queue. A failed read never falls back to a stream frame,
    /// a different display, the unfiltered desktop or a partially visible target.
    func guardianPatches(_ points: [CGPoint], pid: pid_t, frameGen: UInt64) -> [GuardianPatch]? {
        guard !Thread.isMainThread, pid > 0, frameGen > 0, (1...2).contains(points.count),
              points.allSatisfy({ $0.x.isFinite && $0.y.isFinite }),
              let excludedOverlayRectsProvider, let masks = redaction(for: pid) else { return nil }
        var deadline = DispatchTime.now() + .milliseconds(250)
        let requestedAt = SkydiveProtocolConstants.monotonicNowMs()
        let epoch = approvalEpoch
        func active() -> (SCStream, SCContentFilter, DisplayFrameSnapshot, AXObservationQueue.Target)? {
            stateLock.withLock {
                guard (powerGeneration, streamEpoch) == epoch, isRunning,
                      !isSwitchingStream, !pendingStreamSwitch, !isHibernatedState,
                      captureMode == .drive, backgroundTarget == nil, activeCaptureRect == nil,
                      lastSuppressedReason == nil, composerGate.accepts(requestedAt), !targetUnavailable,
                      let stream, let source = snapshotSource, source.exclusions == exclusions,
                      let target = latestTarget, !target.background, target.pid == pid,
                      target.windowAccess == source.windowAccess, let display = latestSnapshot,
                      display.frameGen == frameGen, frameFence.currentSnapshot() == display,
                      display.displayID == activeDisplayID, source.display.displayID == activeDisplayID,
                      source.display.frame == display.displayRect else { return nil }
                return (stream, source.filter, display, target)
            }
        }
        guard let (stream, filter, display, target) = active(),
              Double(filter.pointPixelScale) == display.scale else { return nil }
        func currentTargets() -> GuardianPatch.Capture? {
            guard masks.valid(), DispatchTime.now() < deadline, AXIsProcessTrusted(), PermissionsManager.cachedScreenCaptureAccess(),
                  CGDisplayIsActive(display.displayID) != 0, CGDisplayBounds(display.displayID) == display.displayRect,
                  points.allSatisfy({ displayIDForPoint($0) == display.displayID }) else { return nil }
            guard let front = guardianWindows(pid: pid, bundle: target.bundleID, points: points, deadline: deadline),
                  privacyPolicy.evaluate(frontmostBundleID: target.bundleID) == .allowed,
                  let windows = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements],
                                                          kCGNullWindowID) as? [[String: Any]],
                  let capture = GuardianPatch.Capture(points: points, pid: pid, display: display,
                                                     access: target.windowAccess, windows: windows,
                                                     secure: masks.fields, overlays: excludedOverlayRectsProvider(),
                                                     passThroughPanels: front.panels, hitWindows: front.hits,
                                                     dockPID: front.dockPID, notificationPID: front.notificationPID),
                  let (liveStream, liveFilter, liveDisplay, liveTarget) = active(),
                  liveStream === stream, liveFilter === filter, liveDisplay == display, liveTarget == target,
                  DispatchTime.now() < deadline else { return nil }
            return capture
        }
        guard let capture = currentTargets() else { return nil }
        var windowFilter: GuardianFilters?
        if capture.needsWindowProof {
            guard let verified = guardianWindowFilter(capture, display: display, deadline: deadline),
                  currentTargets() == capture else { return nil }
            windowFilter = verified
            // ScreenCaptureKit can serialize delivery. Limit total wait
            // separately from the age of either sample at final validation.
            deadline = .now() + .milliseconds(500)
        }
        typealias Proof = (patches: [GuardianPatch], time: Double)
        func configuration() -> SCStreamConfiguration {
            let config = SCStreamConfiguration()
            config.pixelFormat = kCVPixelFormatType_32BGRA
            config.showsCursor = false
            config.sourceRect = capture.source.offsetBy(dx: -display.displayRect.minX, dy: -display.displayRect.minY)
            config.width = capture.width
            config.height = capture.height
            return config
        }
        func read(_ source: SCContentFilter) -> Proof? {
            let finish = beginBeforeDownStill(filter: source, config: configuration(), deadline: deadline) { buffer, time in
                capture.read(buffer).map { ($0, time) }
            }
            return finish().value
        }
        // Concurrent requests can leave a sampled window waiting in
        // ScreenCaptureKit's delivery queue. Request it only after the
        // display read completes. Both proofs must still be fresh together.
        guard let composed = read(filter), currentTargets() == capture else { return nil }
        guard let windowFilter else { return approvalEpoch == epoch ? composed.patches : nil }
        let finish = windowFilter.notification.map {
            beginNotificationSample(filter: $0, config: configuration(), capture: capture,
                                    epoch: epoch, deadline: deadline)
        }
        let window = read(windowFilter.raw)
        let notice: NotificationSample.Result?
        if let finish {
            notice = finish { window != nil && currentTargets() == capture }
        } else {
            guard currentTargets() == capture else { return nil }
            notice = nil
        }
        guard let raw = window, raw.patches.count == composed.patches.count,
              (capture.notificationWindow != nil) == (notice != nil) else { return nil }
        let bound = zip(composed.patches, raw.patches).compactMap { $0.bindingWindow($1, clearance: notice?.clearance) }
        guard bound.count == composed.patches.count, DispatchTime.now() < deadline,
              Self.approvalSamplesAreFresh(composed.time, raw.time, notification: notice?.time,
                                           now: SkydiveProtocolConstants.monotonicNowMs()),
              approvalEpoch == epoch else { return nil }
        return bound
    }

    /// Called on the serial input queue after hover and before mouse-down.
    /// The periodic stream can still show the old target for a full frame.
    func checkBeforeDown(_ point: CGPoint, seq: UInt64) -> ClickFrameResult {
        let needed = stateLock.withLock { captureMode == .drive && clicks.needsFreshPixels }
        guard needed else { return matchesClick(point, seq: seq) ? .valid : .changed }
        guard !Thread.isMainThread else { return .unavailable }
        guard AXIsProcessTrusted(), PermissionsManager.cachedScreenCaptureAccess() else { return .permission }
        let front = readFrontmostAndCursor()
        guard let pid = front.pid, captureAllowed(frontBundle: front.bundleID),
              let context = stateLock.withLock({ () -> (SCStream, SCDisplay, SCContentFilter, Int32, CGRect, CGRect?)? in
                  guard isRunning, !isSwitchingStream, let stream, let source = snapshotSource,
                        captureMode == .drive, latestTarget?.pid == pid, let rect = latestSnapshot?.displayRect,
                        clicks.matches(point, seq: seq) else { return nil }
                  return (stream, source.display, source.filter, targetFPS, rect, clicks.labelArea(for: seq))
              }) else { return .context }
        let (source, display, filter, fps, rect, area) = context
        let displayID = display.displayID
        let config = makeConfiguration(for: display, cropRect: nil, fps: fps, showsCursorOverride: false)
        let width = diffDetector.gridWidth, height = diffDetector.gridHeight
        // On a 4 fps stream the one-shot callback can take longer than 120 ms.
        // Bound it to one frame period. A timeout still rejects the click.
        guard let masks = redaction(for: pid) else { return .unavailable }
        let read = beginBeforeDownStill(filter: filter, config: config, deadline: .now() + .milliseconds(250)) {
            [weak self] pixels, _ -> ([UInt8], LabelFingerprint?)? in
            guard let grid = FrameChangeDetector.sampleBGRA(pixels, gridWidth: width, gridHeight: height) else { return nil }
            let key: LabelFingerprint?
            if let area {
                // Use the same cursor-free, redacted crop as the read. No OCR,
                // JPEG, frame publication or extra retained image on this path.
                guard let self, let raw = self.frameImage(pixels),
                      let image = CaptureRedaction.masking(raw, in: rect, fields: masks.fields) else { return nil }
                key = LabelFingerprint(image, displayID: displayID, pid: pid, display: rect, area: area)
            } else {
                key = nil
            }
            return (grid, key)
        }
        let result = read()
        guard !result.timedOut else { return .timeout }
        guard masks.valid(), let (grid, key) = result.value else { return .unavailable }
        guard AXIsProcessTrusted(), PermissionsManager.cachedScreenCaptureAccess() else { return .permission }
        let current = readFrontmostAndCursor()
        guard current.pid == pid, captureAllowed(frontBundle: current.bundleID) else { return .context }
        return stateLock.withLock {
            guard isRunning, !isSwitchingStream, stream === source, captureMode == .drive,
                  latestTarget?.pid == pid else { return .context }
            return clicks.matchesStill(point, seq: seq, grid: grid, labelKey: key) ? .valid : .changed
        }
    }

    private func clearFrameLocked() {
        bumpStreamEpochLocked()
        _ = frameFence.recordBackground(nil, seq: 0)
        pendingWakeProbe = nil
        clicks.clear()
        latestCGImage = nil
        latestStandard = nil
        postActionFrames.clearVerification()
        labelAnchor = nil
        preparationID = nil
        preparedLabels = nil
        latestSnapshot = nil
        latestTarget = nil
        pendingPointerMarker = nil
    }

    /// Records a one-shot landing point for a `drive`-mode click/double/drag so the
    /// next post-action VLM frame gets an in-memory red crosshair for calibration (B1).
    /// Strictly ignored outside `.drive` mode or while privacy suppression is active.
    public func recordPendingPointerMarker(
        globalPoint: CGPoint,
        recordedAtMs: Double = SkydiveProtocolConstants.monotonicNowMs()
    ) {
        guard globalPoint.x.isFinite, globalPoint.y.isFinite else { return }
        stateLock.withLock {
            guard captureMode == .drive, lastSuppressedReason == nil else {
                pendingPointerMarker = nil
                return
            }
            pendingPointerMarker = (point: globalPoint, recordedAtMs: recordedAtMs)
        }
    }

    public func clearPendingPointerMarker() {
        stateLock.withLock { pendingPointerMarker = nil }
    }

    /// Consumes the pending pointer marker once if active, in `.drive` mode, non-suppressed,
    /// and within TTL, projecting it into frame pixel coordinates `(px, py)`.
    func consumePendingPointerMarkerForFrame(
        captureMonoMs: Double,
        displayRect: CGRect,
        imageWidth: Int,
        imageHeight: Int
    ) -> CGPoint? {
        guard displayRect.width > 0, displayRect.height > 0, imageWidth > 0, imageHeight > 0 else {
            return nil
        }
        let marker: (point: CGPoint, recordedAtMs: Double)? = stateLock.withLock {
            guard captureMode == .drive, lastSuppressedReason == nil, let pending = pendingPointerMarker else {
                pendingPointerMarker = nil
                return nil
            }
            pendingPointerMarker = nil
            return pending
        }
        guard let marker else { return nil }
        let ageMs = captureMonoMs - marker.recordedAtMs
        guard ageMs >= -150.0, ageMs <= Self.pointerMarkerTTLMs else { return nil }
        guard displayRect.contains(marker.point) else { return nil }
        let px = ((marker.point.x - displayRect.origin.x) / displayRect.width) * CGFloat(imageWidth)
        let py = ((marker.point.y - displayRect.origin.y) / displayRect.height) * CGFloat(imageHeight)
        let clampedX = max(0.0, min(CGFloat(imageWidth - 1), px.rounded()))
        let clampedY = max(0.0, min(CGFloat(imageHeight - 1), py.rounded()))
        return CGPoint(x: clampedX, y: clampedY)
    }

    public init(
        privacyPolicy: PrivacyPolicy,
        frameFence: DisplayFrameFence,
        diffDetector: FrameChangeDetector = FrameChangeDetector(),
        useDisplayFrameRate: Bool = false,
        systemAudioPolicy: SystemAudioCaptureConfiguration = .disabled
    ) {
        self.useDisplayFrameRate = useDisplayFrameRate
        self.systemAudioPolicy = systemAudioPolicy
        self.privacyPolicy = privacyPolicy
        self.frameFence = frameFence
        self.diffDetector = diffDetector
        self.clicks = ClickObservation(columns: diffDetector.gridWidth, rows: diffDetector.gridHeight)
        super.init()
        if Thread.isMainThread {
            updateCachedFrontmostApp(NSWorkspace.shared.frontmostApplication)
        } else {
            DispatchQueue.main.async { [weak self] in
                self?.refreshCachedFrontmostAppOnMain()
            }
        }
    }

    deinit {
        visionShmRing.unlinkAll()
        if let screenObserver { NotificationCenter.default.removeObserver(screenObserver) }
        if let workspaceActivateObserver {
            NSWorkspace.shared.notificationCenter.removeObserver(workspaceActivateObserver)
        }
    }

    /// Applies an explicit opt-in system audio capture policy to `SCStreamConfiguration`.
    /// Leaves `capturesAudio == false` unless `policy.enabled` is explicitly `true`,
    /// and ALWAYS preserves `excludesCurrentProcessAudio = true` to avoid echo feedback.
    public static func applySystemAudioCapturePolicy(
        to config: SCStreamConfiguration,
        policy: SystemAudioCaptureConfiguration
    ) {
        config.capturesAudio = policy.enabled
        config.excludesCurrentProcessAudio = true
        if policy.enabled {
            config.sampleRate = policy.sampleRate
            config.channelCount = policy.channelCount
        }
    }

    public var systemAudioCapturePolicy: SystemAudioCaptureConfiguration {
        stateLock.withLock { systemAudioPolicy }
    }

    public var capturesSystemAudio: Bool {
        stateLock.withLock { systemAudioPolicy.enabled }
    }

    public func setCapturesSystemAudio(_ enabled: Bool) {
        let current = stateLock.withLock { systemAudioPolicy }
        let updated = SystemAudioCaptureConfiguration(
            enabled: enabled,
            excludesCurrentProcessAudio: true,
            sampleRate: current.sampleRate,
            channelCount: current.channelCount
        )
        setSystemAudioCapturePolicy(updated)
    }

    public func setSystemAudioCapturePolicy(_ policy: SystemAudioCaptureConfiguration) {
        let safePolicy = SystemAudioCaptureConfiguration(
            enabled: policy.enabled,
            excludesCurrentProcessAudio: true,
            sampleRate: policy.sampleRate,
            channelCount: policy.channelCount
        )
        let (changed, currentStream, currentDisplay, fps) = stateLock.withLock {
            () -> (Bool, SCStream?, CGDirectDisplayID, Int32) in
            let changed = systemAudioPolicy != safePolicy
            systemAudioPolicy = safePolicy
            return (changed, stream, activeDisplayID, targetFPS)
        }
        if changed, let currentStream, currentDisplay != 0 {
            Task { [weak self] in
                await self?.reconfigureStream(currentStream, displayID: currentDisplay, fps: fps)
            }
        }
    }

    public func setFrameRate(_ fps: Int) {
        let clamped = Int32(max(1, min(20, fps)))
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
        updateCursor(preference: show)
    }

    /// Cursor pixels can cover text. Only suppress them in capture, never on the desktop.
    func setReadingLabels(_ reading: Bool) {
        updateCursor(reading: reading)
    }

    private func updateCursor(preference: Bool? = nil, reading: Bool? = nil) {
        stateLock.lock()
        let before = showsCursor
        if let preference { cursorPreference = preference }
        if let reading { readingLabels = reading && captureMode == .drive }
        let changed = before != showsCursor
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
        guard captureAllowed(frontBundle: readFrontmostAndCursor().bundleID),
              checkBackgroundWindow() else { return nil }
        let (img, snap, source, epoch) = stateLock.withLock { (latestCGImage, latestSnapshot, stream, streamEpoch) }
        guard let original = img, let snap, let source, snap.displayRect.width > 0, snap.displayRect.height > 0,
              let masks = redaction(for: readFrontmostAndCursor().pid),
              let img = CaptureRedaction.masking(original, in: snap.displayRect, fields: masks.fields) else {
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
        guard CGImageDestinationFinalize(dest), masks.valid(),
              stateLock.withLock({ stream === source && snapshotSource != nil && latestSnapshot != nil && streamEpoch == epoch }),
              captureAllowed(frontBundle: readFrontmostAndCursor().bundleID) else {
            return nil
        }
        return mutableData as Data
    }

    // Refuse even a permission refresh or wake that passed the coordinator's
    // check just before disable. Stop admitting frames before waiting for drains.
    func setHostEnabled(_ enabled: Bool) {
        roiPublishGate.withLock {
            stateLock.withLock {
                hostEnabled = enabled
                if !enabled {
                    isRunning = false
                    clearFrameLocked()
                }
            }
        }
    }

    public func start() {
        roiPublishGate.lock()
        stateLock.lock()
        if !hostEnabled || stoppedByUser || (isRunning && !isHibernatedState) {
            stateLock.unlock()
            roiPublishGate.unlock()
            return
        }
        powerGeneration &+= 1
        isHibernatedState = false
        isRunning = true
        screenObserver = NotificationCenter.default.addObserver(
            forName: NSApplication.didChangeScreenParametersNotification, object: nil, queue: .main
        ) { [weak self] _ in self?.screensChanged() }
        if workspaceActivateObserver == nil {
            workspaceActivateObserver = NSWorkspace.shared.notificationCenter.addObserver(
                forName: NSWorkspace.didActivateApplicationNotification, object: nil, queue: .main
            ) { [weak self] note in
                let app = (note.userInfo?[NSWorkspace.applicationUserInfoKey] as? NSRunningApplication)
                    ?? NSWorkspace.shared.frontmostApplication
                self?.updateCachedFrontmostApp(app)
            }
        }
        if Thread.isMainThread {
            updateCachedFrontmostApp(NSWorkspace.shared.frontmostApplication)
        } else {
            DispatchQueue.main.async { [weak self] in
                self?.refreshCachedFrontmostAppOnMain()
            }
        }
        lastSuppressedReason = nil
        lastSuppressedBundleID = nil
        updateTargetMonitorLocked()
        let drainCallbacks = captureDrainCallbacks
        captureDrainCallbacks.removeAll()
        stateLock.unlock()
        roiPublishGate.unlock()
        visionShmRing.unlinkAll()
        for cb in drainCallbacks { cb() }
        diffDetector.reset()

        Task { [weak self] in
            await self?.startOrSwitchStream(preferredDisplayID: nil)
        }
    }

    public func stop() {
        roiPublishGate.lock()
        stateLock.lock()
        powerGeneration &+= 1
        isHibernatedState = false
        isRunning = false
        stoppedByUser = false
        updateDisplayMonitorLocked()
        if let screenObserver { NotificationCenter.default.removeObserver(screenObserver) }
        screenObserver = nil
        if let workspaceActivateObserver {
            NSWorkspace.shared.notificationCenter.removeObserver(workspaceActivateObserver)
        }
        workspaceActivateObserver = nil
        displayLocked = false
        lockedDisplayID = nil
        peekCursorDisplay = nil
        pendingPeek = nil
        readingLabels = false
        updateTargetMonitorLocked()
        cancelSuppressionRecoveryLocked()
        targetUnavailable = false
        backgroundTarget = nil
        let existing = stream
        let stopHook = simulatedStreamStopHookForTesting
        stream = nil
        snapshotSource = nil
        postActionFrames = PostActionFrames()
        activeDisplayID = 0
        lastCursorDisplayID = 0
        lastSuppressedReason = nil
        lastSuppressedBundleID = nil
        clearFrameLocked()
        activeCaptureRect = nil
        activeTargetAppPID = nil
        activeTargetAppBundleID = nil
        streamSwitch = nil
        pendingStreamSwitch = false
        pendingWakeInspectClosures.removeAll()
        let drainCallbacks = captureDrainCallbacks
        captureDrainCallbacks.removeAll()
        stateLock.unlock()
        roiPublishGate.unlock()
        visionShmRing.unlinkAll()

        for cb in drainCallbacks { cb() }
        if existing != nil || stopHook != nil || stateLock.withLock({ !unstoppedStreams.isEmpty }) {
            _ = launchStreamStopTask(existing, stopHook: stopHook)
        }
    }

    // An already-ended stream may reject stopCapture during replacement. Never
    // turn this error into a successful drain/hibernate acknowledgement.
    static func canRetireStream(after error: Error, detached: Bool, replacing: Bool) -> Bool {
        let failure = error as NSError
        return detached && replacing && failure.domain == SCStreamErrorDomain &&
            failure.code == SCStreamError.Code.attemptToStopStreamState.rawValue
    }

    @discardableResult
    private func launchStreamStopTask(
        _ oldStream: SCStream?,
        replacing: Bool = false,
        stopHook: (@Sendable () async throws -> Void)? = nil
    ) -> Task<Bool, Never> {
        let (previousStop, lingeringStreams) = stateLock.withLock {
            () -> (Task<Bool, Never>?, [SCStream]) in
            let prev = pendingStreamStopTask
            let lingering = unstoppedStreams
            unstoppedStreams.removeAll()
            return (prev, lingering)
        }
        let task = Task<Bool, Never> { [weak self] in
            _ = await previousStop?.value
            var candidates = lingeringStreams
            if let oldStream, !candidates.contains(where: { $0 === oldStream }) {
                candidates.append(oldStream)
            }
            var stillUnstopped: [SCStream] = []
            var allStopped = true
            for candidate in candidates {
                do {
                    try await candidate.stopCapture()
                } catch {
                    if let self, self.stateLock.withLock({
                        Self.canRetireStream(after: error, detached: self.stream !== candidate,
                                             replacing: replacing && self.isRunning && !self.isHibernatedState)
                    }) {
                        try? candidate.removeStreamOutput(self, type: .screen)
                        continue
                    }
                    stillUnstopped.append(candidate)
                    self?.onError?("scstream_stop_failed: \(error.localizedDescription)")
                    allStopped = false
                }
            }
            if !stillUnstopped.isEmpty {
                self?.stateLock.withLock {
                    guard let self else { return }
                    for failed in stillUnstopped where !self.unstoppedStreams.contains(where: { $0 === failed }) {
                        self.unstoppedStreams.append(failed)
                    }
                }
            }
            if let stopHook {
                do {
                    try await stopHook()
                } catch {
                    self?.onError?("scstream_stop_failed: \(error.localizedDescription)")
                    allStopped = false
                }
            }
            return allStopped
        }
        stateLock.withLock {
            pendingStreamStopTask = task
        }
        return task
    }

    struct WakeProbe: Equatable, Sendable {
        let requestedAt: Double
        let power: UInt64
        let epoch: UInt64
        let generation: UInt64
        let displayID: CGDirectDisplayID
        var lockedDisplayID: CGDirectDisplayID?
        let source: ObjectIdentifier?
    }

    private func wakeProbeLocked(at time: Double) -> WakeProbe {
        WakeProbe(requestedAt: time, power: powerGeneration, epoch: streamEpoch,
                  generation: frameFence.currentSnapshot().frameGen, displayID: activeDisplayID,
                  lockedDisplayID: displayLocked ? lockedDisplayID : nil, source: stream.map(ObjectIdentifier.init))
    }

    private var canInvalidateAfterWakeLocked: Bool {
        isRunning && !isHibernatedState && !stoppedByUser && !composerGate.paused &&
            !targetUnavailable && activeDisplayID != 0 &&
            (captureMode != .background || (activeTargetAppPID != nil && activeTargetAppPID == backgroundTarget?.pid))
    }

    private var canRefreshLocked: Bool {
        canInvalidateAfterWakeLocked && pendingHibernateDrainGen == nil && !pendingStreamSwitch && pendingPeek == nil &&
            (!displayLocked || lockedDisplayID == nil || lockedDisplayID == activeDisplayID)
    }

    // Fence the old observation immediately. An explicit standard request bypasses
    // idle pixel deduplication and can be satisfied by either the live stream or a still.
    func beginWakeRefresh(afterFailure failure: WakeProbe? = nil) -> WakeProbe? {
        roiPublishGate.withLock {
            let probe = stateLock.withLock { () -> WakeProbe? in
                // Display reconfiguration often overlaps unlock. Fence the host's
                // old plan now, but let the switch supply its own first frame.
                guard canInvalidateAfterWakeLocked, streamSwitch?.isRecovery != true,
                      lastSuppressedReason == nil else { return nil }
                // Privacy can span an app change, but never allow a deferred
                // restart to follow a new display, session, power cycle or stream.
                if let failure {
                    guard canRefreshLocked, !isSwitchingStream, captureMode != .background,
                          backgroundTarget == nil, stream == nil, failure.power == powerGeneration,
                          failure.displayID == activeDisplayID,
                          failure.generation == frameFence.currentSnapshot().frameGen else { return nil }
                }
                if let pendingWakeProbe, pendingWakeProbe == wakeProbeLocked(at: pendingWakeProbe.requestedAt) {
                    return nil
                }
                let time = SkydiveProtocolConstants.monotonicNowMs()
                guard postActionFrames.requestAfterWake(at: time) else { return nil }
                clearFrameLocked()
                _ = frameFence.bumpGeneration()
                let probe = wakeProbeLocked(at: time)
                pendingWakeProbe = probe
                return probe
            }
            if let probe {
                onDisplayInvalidated?()
                onWakeRefresh?(probe)
            }
            return probe
        }
    }

    private func stillStalledLocked(_ probe: WakeProbe) -> Bool {
        guard canRefreshLocked, lastSuppressedReason == nil,
              !postActionFrames.hasStandardFrame(since: probe.requestedAt) else { return false }
        // The interrupted task may unlock either kind of foreground stream.
        // A new same-display lock may also arrive while reporting a stream loss.
        var expected = probe
        if captureMode != .background, backgroundTarget == nil {
            if probe.lockedDisplayID == probe.displayID, !displayLocked {
                expected.lockedDisplayID = nil
            } else if probe.source == nil, probe.lockedDisplayID == nil,
                      displayLocked, lockedDisplayID == probe.displayID {
                expected.lockedDisplayID = probe.displayID
            }
        }
        return wakeProbeLocked(at: probe.requestedAt) == expected
    }

    func claimWakeRestart(_ probe: WakeProbe, permitted: Bool) -> WakeProbe? {
        stateLock.withLock {
            guard let pending = pendingWakeProbe, pending.requestedAt == probe.requestedAt else { return nil }
            pendingWakeProbe = nil
            guard permitted, !isSwitchingStream, stillStalledLocked(pending) else { return nil }
            return pending
        }
    }

    private struct WakeRestart: Sendable {
        let probe: WakeProbe
        let permitted: @Sendable () -> Bool
    }

    func checkCaptureAfterWake(afterFailure failure: WakeProbe? = nil, ownsSession: @escaping @Sendable () -> Bool) {
        guard ownsSession() else { return }
        // Unlock may arrive before the session dictionary reports a safe desktop.
        // Let the existing privacy gate resume this request once, even on an idle screen.
        let deferred = stateLock.withLock {
            guard canInvalidateAfterWakeLocked, lastSuppressedReason != nil else { return false }
            wakeAfterPrivacyClearance = DeferredWake(ownsSession: ownsSession, failure: failure)
            startSuppressionRecoveryLocked()
            return true
        }
        guard !deferred else { return }
        guard let probe = beginWakeRefresh(afterFailure: failure) else { return }
        scheduleWakeRecovery(probe, ownsSession: ownsSession)
    }

    private func scheduleWakeRecovery(_ probe: WakeProbe, ownsSession: @escaping @Sendable () -> Bool) {
        let permitted: @Sendable () -> Bool = { [weak self] in
            guard let self, ownsSession(), PermissionsManager.cachedScreenCaptureAccess() else { return false }
            let bundle = NSWorkspace.shared.frontmostApplication?.bundleIdentifier
            return self.privacyPolicy.evaluate(frontmostBundleID: bundle) == .allowed
        }
        if probe.source != nil {
            captureQueue.asyncAfter(deadline: .now() + .milliseconds(35)) { [weak self] in
                guard let self, self.stateLock.withLock({
                    self.pendingWakeProbe == probe && !self.isSwitchingStream && self.stillStalledLocked(probe)
                }), permitted() else { return }
                self.captureStill(.postAction(afterMs: probe.requestedAt))
            }
        }
        // One deadline per wake, on the sample queue so frames already being
        // encoded win. A late frame during SCShareableContent lookup also wins.
        captureQueue.asyncAfter(deadline: .now() + .milliseconds(750)) { [weak self] in
            guard let self, let current = self.claimWakeRestart(probe, permitted: permitted()) else { return }
            let restart = WakeRestart(probe: current, permitted: permitted)
            Task { [weak self] in
                await self?.startOrSwitchStream(preferredDisplayID: current.displayID, recovery: restart)
            }
        }
    }

    public var isHibernated: Bool {
        stateLock.withLock { isHibernatedState }
    }

    public var isStreamActive: Bool {
        stateLock.withLock { isRunning && !isHibernatedState && (stream != nil || simulatedStreamActiveForTesting) }
    }

    func setSimulatedStreamActiveForTesting(_ active: Bool) {
        stateLock.withLock {
            simulatedStreamActiveForTesting = active
            if active {
                isRunning = true
                isHibernatedState = false
            }
        }
    }

    /// Cancels any in-flight `drainAndHibernate` waiter without restarting an active stream.
    /// Called by `wakeCaptureIfNeeded` before its `isStreamActive` fast-path return so a
    /// pending capture drain cannot finalize and silently hibernate a live stream.
    public func cancelPendingHibernateDrain() {
        let callbacks: [@Sendable () -> Void] = roiPublishGate.withLock {
            stateLock.withLock {
                guard hostEnabled, pendingHibernateDrainGen != nil || !captureDrainCallbacks.isEmpty else { return [] }
                pendingHibernateDrainGen = nil
                powerGeneration &+= 1
                let cbs = captureDrainCallbacks
                captureDrainCallbacks.removeAll()
                return cbs
            }
        }
        for cb in callbacks { cb() }
    }

    var requiresFreshFrame: Bool {
        stateLock.withLock { stoppedByUser || wakeAfterPrivacyClearance != nil || postActionFrames.awaitingWakeFrame }
    }

    public var currentPowerGeneration: UInt64 {
        stateLock.withLock { powerGeneration }
    }

    public var inFlightCapturesCount: Int {
        stateLock.withLock { inFlightCaptureCount }
    }

    private func beginInFlightCaptureToken(retryOpen: StillFrameRequest? = nil) -> InFlightCaptureToken {
        stateLock.withLock {
            inFlightCaptureCount += 1
        }
        return InFlightCaptureToken { [weak self] in
            guard let self else { return }
            let callbacks: [@Sendable () -> Void] = self.stateLock.withLock {
                self.inFlightCaptureCount = max(0, self.inFlightCaptureCount - 1)
                guard self.inFlightCaptureCount == 0, !self.captureDrainCallbacks.isEmpty else {
                    return []
                }
                let list = self.captureDrainCallbacks
                self.captureDrainCallbacks.removeAll()
                return list
            }
            for cb in callbacks { cb() }
            if let retryOpen, self.stateLock.withLock({ self.postActionFrames.awaitingOpen(retryOpen) }) {
                openFrameLog.debug("Open sample incomplete. Retrying within the same receipt window.")
                // The window may still be animating, or the screenshot API may
                // return no pixels. Sample again only after the first read has
                // finished and only while the original waiter owns the request.
                self.captureQueue.asyncAfter(deadline: .now() + .milliseconds(35)) { [weak self] in
                    guard let self, self.stateLock.withLock({ self.postActionFrames.awaitingOpen(retryOpen) }) else { return }
                    self.captureStill(retryOpen)
                }
            }
        }
    }

    /// Test hook returning a release closure for a simulated in-flight ROI/still capture [D4-08].
    func simulateInFlightCaptureForTesting() -> @Sendable () -> Void {
        let token = beginInFlightCaptureToken()
        return { token.complete() }
    }

    /// Wakes `ScreenCaptureManager` from idle hibernation while preserving `captureMode`,
    /// `backgroundTarget`, `excludedWindowIDs`, `hostParentPID`, and `targetFPS` [D4-08].
    @discardableResult
    public func wakeFromHibernate(startStream: Bool = true) -> (woke: Bool, generation: UInt64) {
        roiPublishGate.lock()
        let (wasHibernated, gen, shouldLaunchStream, drainCallbacks) = stateLock.withLock {
            () -> (Bool, UInt64, Bool, [@Sendable () -> Void]) in
            guard hostEnabled, !stoppedByUser else { return (false, powerGeneration, false, []) }
            // An inspect during replacement must not invalidate its own power generation.
            if startStream && isRunning && isSwitchingStream && postActionFrames.awaitingWakeFrame {
                return (false, powerGeneration, false, [])
            }
            powerGeneration &+= 1
            pendingHibernateDrainGen = nil
            let g = powerGeneration
            let wasHib = isHibernatedState
            isHibernatedState = false
            let cbs = captureDrainCallbacks
            captureDrainCallbacks.removeAll()
            guard startStream else {
                return (wasHib, g, false, cbs)
            }
            let needStream = !isRunning || (stream == nil && !isSwitchingStream)
            isRunning = true
            lastSuppressedReason = nil
            lastSuppressedBundleID = nil
            updateTargetMonitorLocked()
            return (wasHib || needStream, g, needStream, cbs)
        }
        roiPublishGate.unlock()
        for cb in drainCallbacks { cb() }
        if shouldLaunchStream {
            diffDetector.reset()
            Task { [weak self] in
                await self?.startOrSwitchStream(preferredDisplayID: nil)
            }
        }
        return (wasHibernated, gen)
    }

    /// Waits for all in-flight ROI / still captures to complete (up to `timeoutMs`) before
    /// stopping `SCStream` and entering zero-idle-GPU hibernation, preserving session target
    /// settings and aborting cleanly if woken mid-drain [D4-08].
    public func drainAndHibernate(
        timeoutMs: Double = 1_500.0,
        completion: (@Sendable (_ hibernated: Bool, _ generation: UInt64, _ drainedCaptures: Int) -> Void)? = nil
    ) {
        let clampedBudgetMs = max(20.0, min(10_000.0, timeoutMs))
        let setup = roiPublishGate.withLock {
            stateLock.withLock { () -> (alreadyHibernated: Bool, gen: UInt64, initialInFlight: Int) in
                if isHibernatedState {
                    return (true, powerGeneration, 0)
                }
                powerGeneration &+= 1
                pendingHibernateDrainGen = powerGeneration
                return (false, powerGeneration, inFlightCaptureCount)
            }
        }
        if setup.alreadyHibernated {
            completion?(true, setup.gen, 0)
            return
        }

        let myGen = setup.gen
        let initialInFlight = setup.initialInFlight
        let settled = OSAllocatedUnfairLock(initialState: false)
        let timerBox = OSAllocatedUnfairLock<DispatchSourceTimer?>(initialState: nil)

        let finalize: @Sendable () -> Void = { [weak self] in
            let first = settled.withLock { done -> Bool in
                guard !done else { return false }
                done = true
                return true
            }
            guard first else { return }
            let timer = timerBox.withLock { t -> DispatchSourceTimer? in
                let old = t
                t = nil
                return old
            }
            timer?.cancel()

            guard let self else {
                completion?(false, myGen, 0)
                return
            }
            let (didHibernate, currentGen, oldStream, stopHook, hasLingeringUnstopped) = self.roiPublishGate.withLock {
                self.stateLock.withLock {
                    () -> (Bool, UInt64, SCStream?, (@Sendable () async throws -> Void)?, Bool) in
                    guard self.powerGeneration == myGen else {
                        if self.pendingHibernateDrainGen == myGen {
                            self.pendingHibernateDrainGen = nil
                        }
                        return (false, self.powerGeneration, nil, nil, false)
                    }
                    self.pendingHibernateDrainGen = nil
                    self.isHibernatedState = true
                    self.isRunning = false
                    self.simulatedStreamActiveForTesting = false
                    self.updateDisplayMonitorLocked()
                    self.displayLocked = false
                    self.lockedDisplayID = nil
                    self.peekCursorDisplay = nil
                    self.pendingPeek = nil
                    self.readingLabels = false
                    self.updateTargetMonitorLocked()
                    self.cancelSuppressionRecoveryLocked()
                    let existing = self.stream
                    let hook = self.simulatedStreamStopHookForTesting
                    let lingering = !self.unstoppedStreams.isEmpty
                    self.stream = nil
                    self.snapshotSource = nil
                    self.postActionFrames = PostActionFrames()
                    self.activeDisplayID = 0
                    self.lastSuppressedReason = nil
                    self.lastSuppressedBundleID = nil
                    self.clearFrameLocked()
                    self.activeCaptureRect = nil
                    self.activeTargetAppPID = nil
                    self.activeTargetAppBundleID = nil
                    self.streamSwitch = nil
                    self.pendingStreamSwitch = false
                    self.pendingWakeInspectClosures.removeAll()
                    return (true, myGen, existing, hook, lingering)
                }
            }
            if didHibernate && (oldStream != nil || stopHook != nil || hasLingeringUnstopped) {
                let stopTask = self.launchStreamStopTask(oldStream, stopHook: stopHook)
                Task { [weak self] in
                    let stoppedCleanly = await stopTask.value
                    let (stillHibernated, finalGen) = self?.roiPublishGate.withLock {
                        self?.stateLock.withLock {
                            () -> (Bool, UInt64) in
                            guard let self else { return (false, myGen) }
                            if !stoppedCleanly {
                                if self.powerGeneration == myGen {
                                    self.isHibernatedState = false
                                }
                                return (false, self.powerGeneration)
                            }
                            let ok = didHibernate && self.powerGeneration == myGen && self.isHibernatedState
                            return (ok, self.powerGeneration)
                        }
                    } ?? (false, myGen)
                    completion?(stillHibernated, finalGen, initialInFlight)
                }
            } else {
                completion?(didHibernate, currentGen, initialInFlight)
            }
        }

        if initialInFlight == 0 {
            finalize()
            return
        }

        let timer = DispatchSource.makeTimerSource(queue: captureQueue)
        timer.schedule(deadline: .now() + .milliseconds(Int(clampedBudgetMs.rounded(.up))))
        timer.setEventHandler {
            finalize()
        }
        timerBox.withLock { $0 = timer }
        timer.resume()

        let drainedSynchronously = stateLock.withLock { () -> Bool in
            if powerGeneration != myGen || inFlightCaptureCount == 0 {
                return true
            }
            captureDrainCallbacks.append(finalize)
            return false
        }
        if drainedSynchronously {
            finalize()
        }
    }

    // Vision can still be reading a frame when the frontmost app changes.
    // Use the same time fence at receipt and publication, including A → B → A.
    func foregroundChanged(at timeMs: Double, to pid: pid_t? = nil) {
        let pending: StillFrameRequest? = stateLock.withLock {
            guard isRunning, backgroundTarget == nil else { return nil }
            // Clear the previous app's pixels and advance the epoch. If there
            // is no stream to produce a new frame, keep the original deadline
            // for the same display. Privacy suppression still cancels it.
            let detached = pendingWakeProbe.flatMap {
                $0.source == nil && captureMode != .background && stillStalledLocked($0) ? $0 : nil
            }
            clearFrameLocked()
            activatedPID = pid
            if let detached { pendingWakeProbe = wakeProbeLocked(at: detached.requestedAt) }
            guard postActionFrames.request(after: timeMs) else { return nil }
            return postActionFrames.pending
        }
        forceNextKeyframe()
        if let pending {
            // An idle SCStream emits no frames on a stationary window after switching
            // away from a protected app; trigger a fresh still capture immediately.
            captureQueue.asyncAfter(deadline: .now() + .milliseconds(35)) { [weak self] in
                self?.captureStill(pending)
            }
        }
    }

    public func forceNextKeyframe() {
        diffDetector.reset()
    }

    func setComposerPause(_ reason: ComposerCaptureGate.Reason, active: Bool) -> Bool {
        let changed = stateLock.withLock {
            guard composerGate.change(reason, active: active,
                                      now: SkydiveProtocolConstants.monotonicNowMs()) else { return false }
            // Invalidate in-flight thumbnail and crop work at both boundaries.
            clearFrameLocked()
            return true
        }
        if changed { forceNextKeyframe() }
        return changed
    }

    var composerPaused: Bool { stateLock.withLock { composerGate.paused } }

    func acceptsCapture(_ time: Double) -> Bool { stateLock.withLock { composerGate.accepts(time) } }

    var currentWindowAccess: AXWindowAccess {
        stateLock.withLock { snapshotSource?.windowAccess ?? .unavailable }
    }

    // Share the JPEG/ROI gate so an old AX enqueue cannot race a filter
    // change and land behind the socket's synchronous queue invalidation.
    func publishAX(ifCurrent target: AXObservationQueue.Target, _ send: () -> Void) {
        roiPublishGate.withLock {
            guard stateLock.withLock({
                isRunning && lastSuppressedReason == nil && !composerGate.paused &&
                    latestTarget == target && snapshotSource?.windowAccess == target.windowAccess
            }) else { return }
            send()
        }
    }

    func observationTarget(for seq: UInt32) -> AXObservationQueue.Target? {
        stateLock.withLock {
            guard frameSeq == seq, snapshotSource != nil, latestSnapshot != nil else { return nil }
            return latestTarget
        }
    }

    private func observeBackgroundWindow() -> ObservedInputWindow? {
        let (pid, bundleID, access) = stateLock.withLock {
            (activeTargetAppPID, activeTargetAppBundleID, snapshotSource?.windowAccess)
        }
        guard let pid, let bundleID, let access else { return nil }
        return ObservedInputWindow.read(pid: pid, bundleID: bundleID, access: access)
    }

    func currentSettingsForTesting() -> (fps: Int, cursor: Bool, bundleID: String?) {
        stateLock.withLock { (Int(targetFPS), showsCursor, backgroundTarget?.bundleID) }
    }

    /// Warmup pre-capture (`PictureMode.warmup`) invoked on launcher open / speech onset
    /// so a fresh frame is ready before the user submits, without pinning `SCStream`'s surface pool (P0.2).
    public func requestWarmupFrame() {
        let nowMs = SkydiveProtocolConstants.monotonicNowMs()
        requestPostActionFrame(after: nowMs)
    }

    /// Computes true 1:1 native-Retina physical pixel dimensions for an ROI crop,
    /// avoiding `TileBudgetScaler.scaleToBudget` downscaling while capping only at
    /// `maxPixelEdge` (default 4096 px) to protect GPU/ImageIO texture limits.
    public static func computeNativeRetinaROISize(
        pointRect: CGRect,
        backingScale: Double,
        maxPixelEdge: Int = 4096
    ) -> (width: Int, height: Int, isNative1x: Bool) {
        let safeScale = max(1.0, backingScale)
        let nativeW = max(2.0, Double(pointRect.width) * safeScale)
        let nativeH = max(2.0, Double(pointRect.height) * safeScale)
        let cap = Double(max(64, maxPixelEdge))
        let maxDim = max(nativeW, nativeH)
        if maxDim <= cap {
            return (max(2, Int(nativeW.rounded())), max(2, Int(nativeH.rounded())), true)
        }
        let ratio = cap / maxDim
        return (
            max(2, Int((nativeW * ratio).rounded())),
            max(2, Int((nativeH * ratio).rounded())),
            false
        )
    }

    public func currentPublishedFrameSeq() -> UInt64 {
        stateLock.withLock { UInt64(frameSeq) }
    }

    private func nextMediaSeqLocked() -> UInt32 {
        mediaSeq &+= 1
        if mediaSeq == 0 { mediaSeq = 1 }
        return mediaSeq
    }

    /// Captures a safe 1:1 native-Retina ROI JPEG using `SCScreenshotManager` with the
    /// exact same `SelfExclusionHelper`-filtered `SCContentFilter` and ONLY after
    /// `captureAllowed(frontBundle:)` succeeds (P0.1). Never uses SLSHW or pins SCStream surfaces.
    public func captureRetinaROI(
        globalRect: CGRect,
        frameSeq: UInt32 = 0,
        requestId: String? = nil,
        completion: (@Sendable (_ jpeg: Data, _ roiRect: [Double]) -> Void)? = nil
    ) {
        let inFlightToken = beginInFlightCaptureToken()
        captureQueue.async { [weak self] in
            guard let self else {
                inFlightToken.complete()
                return
            }
            let context = self.stateLock.withLock {
                () -> (SCContentFilter, SCDisplay, Bool, CGDirectDisplayID, [DisplayDescriptor], CGRect?, UInt64, UInt64, CaptureWindowExclusions)? in
                guard self.isRunning, !self.isHibernatedState, !self.composerGate.paused,
                      frameSeq == 0 || (self.frameSeq == frameSeq && self.latestSnapshot != nil),
                      let source = self.snapshotSource else { return nil }
                return (
                    source.filter,
                    source.display,
                    self.captureMode != .background && self.showsCursor,
                    self.activeDisplayID,
                    self.cachedDisplays,
                    self.activeCaptureRect,
                    self.powerGeneration,
                    self.streamEpoch,
                    source.exclusions
                )
            }
            guard let (filter, display, cursor, currentDisplayID, displays, cropRect,
                       capturedPowerGen, epoch, capturedExclusions) = context else {
                inFlightToken.complete()
                return
            }
            guard PermissionsManager.cachedScreenCaptureAccess() else {
                inFlightToken.complete()
                return
            }
            let front = self.readFrontmostAndCursor()
            guard self.captureAllowed(frontBundle: front.bundleID) else {
                inFlightToken.complete()
                return
            }

            let activeBounds = cropRect ?? display.frame
            let clamped = globalRect.intersection(activeBounds).intersection(display.frame).integral
            guard !clamped.isNull, !clamped.isEmpty, clamped.width >= 32, clamped.height >= 32 else {
                inFlightToken.complete()
                return
            }
            let scale = self.displayBackingScale(displayID: display.displayID)
            let sized = Self.computeNativeRetinaROISize(pointRect: clamped, backingScale: scale)
            let cfg = SCStreamConfiguration()
            cfg.pixelFormat = kCVPixelFormatType_32BGRA
            cfg.showsCursor = cursor
            cfg.sourceRect = CGRect(
                x: clamped.origin.x - display.frame.origin.x,
                y: clamped.origin.y - display.frame.origin.y,
                width: clamped.width,
                height: clamped.height
            )
            cfg.width = sized.width
            cfg.height = sized.height

            let initialWindow = requestId != nil && cropRect != nil ? self.observeBackgroundWindow() : nil
            let captureMonoMs = SkydiveProtocolConstants.monotonicNowMs()
            let captureNtpMs = SkydiveProtocolConstants.ntpNowMs()
            SCScreenshotManager.captureSampleBuffer(contentFilter: filter, configuration: cfg) { [weak self] buffer, _ in
                defer { inFlightToken.complete() }
                guard let self, let buffer, buffer.isValid,
                      let pixels = CMSampleBufferGetImageBuffer(buffer),
                      self.stateLock.withLock({ self.snapshotSource?.filter === filter && (frameSeq == 0 || self.frameSeq == frameSeq) }),
                      self.captureAllowed(frontBundle: self.readFrontmostAndCursor().bundleID),
                      let masks = self.redaction(for: self.readFrontmostAndCursor().pid),
                      let raw = self.frameImage(pixels),
                      let image = CaptureRedaction.masking(raw, in: clamped, fields: masks.fields),
                      let jpeg = Self.encodeJPEG(cgImage: image, quality: Self.roiJpegQuality),
                      jpeg.count <= SkydiveProtocolConstants.maxScreenFrameBytes else { return }
                let frontAfter = self.readFrontmostAndCursor()
                let observedWindow = initialWindow == nil ? nil : self.observeBackgroundWindow()
                guard masks.valid(), self.captureAllowed(frontBundle: frontAfter.bundleID), PermissionsManager.cachedScreenCaptureAccess() else { return }
                let rectArr = [Double(clamped.origin.x), Double(clamped.origin.y), Double(clamped.width), Double(clamped.height)]
                _ = self.publishROIUnderGenerationFence(capturedGeneration: capturedPowerGen, epoch: epoch) {
                    guard self.stateLock.withLock({
                        self.snapshotSource?.filter === filter && self.composerGate.accepts(captureMonoMs) &&
                            (frameSeq == 0 || self.frameSeq == frameSeq)
                    }) else { return false }
                    if let requestId {
                        let roiPublication = self.stateLock.withLock { () -> (UInt32, UInt64, pid_t?, String?, CGWindowID?)? in
                            guard self.isRunning,
                                  !self.isHibernatedState,
                                  self.powerGeneration == capturedPowerGen,
                                  self.lastSuppressedReason == nil else { return nil }
                            let fGen = self.frameFence.currentSnapshot().frameGen
                            let seq = self.nextMediaSeqLocked()
                            let windowID = self.activeTargetAppPID == nil ? nil :
                                self.frameFence.recordBackground(observedWindow, seq: UInt64(seq), beforeCapture: initialWindow)
                            return (
                                seq,
                                fGen,
                                self.activeTargetAppPID ?? frontAfter.pid,
                                self.activeTargetAppBundleID ?? frontAfter.bundleID,
                                windowID
                            )
                        }
                        guard let (allocatedSeq, fGen, targetPid, targetBundle, windowID) = roiPublication else { return false }
                        let displayJSON: [JSONValue] = displays.map { d in
                            .object([
                                "display_id": .int(Int64(d.displayId)),
                                "rect": .array(d.rect.map { .double($0) }),
                                "scale": .double(d.scale),
                                "is_active": .bool(d.displayId == currentDisplayID),
                            ])
                        }
                        var meta: [String: JSONValue] = [
                            "seq": .int(Int64(allocatedSeq)),
                            "frame_gen": .int(Int64(fGen)),
                            "display_id": .int(Int64(currentDisplayID)),
                            "width": .int(Int64(image.width)),
                            "height": .int(Int64(image.height)),
                            "scale": .double(scale),
                            "active_display_rect": .array([
                                .double(Double(activeBounds.origin.x)),
                                .double(Double(activeBounds.origin.y)),
                                .double(Double(activeBounds.width)),
                                .double(Double(activeBounds.height)),
                            ]),
                            "displays": .array(displayJSON),
                            "cursor": .object([
                                "x": .double(Double(frontAfter.cursor.x)),
                                "y": .double(Double(frontAfter.cursor.y)),
                            ]),
                            "secure_input": .bool(false),
                            "capture_monotonic_ms": .double(captureMonoMs),
                            "capture_ntp_ms": .double(captureNtpMs),
                            "tile_budget_tier": .string(TileBudgetTier.inspect.rawValue),
                            "tile_count": .int(Int64(TileBudgetScaler.tileCount(width: image.width, height: image.height))),
                            "request_id": .string(requestId),
                            "roi_rect": .array(rectArr.map { .double($0) }),
                            "roi_native_1x": .bool(sized.isNative1x),
                        ]
                        capturedExclusions.stamp(&meta)
                        if let targetPid { meta["capture_pid"] = .int(Int64(targetPid)) }
                        if let targetBundle { meta["capture_bundle_id"] = .string(targetBundle) }
                        if let windowID { meta["capture_window_id"] = .int(Int64(windowID)) }
                        if let bundleID = frontAfter.bundleID { meta["frontmost_bundle_id"] = .string(bundleID) }
                        if let appName = frontAfter.appName { meta["frontmost_app"] = .string(appName) }
                        completion?(jpeg, rectArr)
                        self.onROIInspectFrameReady?(jpeg, meta, allocatedSeq)
                        return true
                    } else {
                        completion?(jpeg, rectArr)
                        self.onROIFeatureReady?(jpeg, frameSeq, rectArr)
                        return true
                    }
                }
            }
        }
    }

    /// Non-destructive static peek of a secondary display via `SCScreenshotManager.captureImage`
    /// without tearing down or replacing the primary display's `SCStream`.
    public func peekSecondaryDisplayStatic(
        displayID: CGDirectDisplayID,
        requestId: String,
        tier: TileBudgetTier = .standard,
        completion: (@Sendable (_ jpeg: Data, _ meta: [String: JSONValue], _ seq: UInt32) -> Void)? = nil
    ) {
        let inFlightToken = beginInFlightCaptureToken()
        captureQueue.async { [weak self] in
            guard let self else {
                inFlightToken.complete()
                return
            }
            let context = self.stateLock.withLock {
                () -> (CGDirectDisplayID, [DisplayDescriptor], Int32, Bool, UInt64, UInt64, pid_t?, CaptureWindowExclusions)? in
                guard self.isRunning, !self.isHibernatedState, !self.composerGate.paused,
                      self.lastSuppressedReason == nil else { return nil }
                return (
                    self.activeDisplayID,
                    self.cachedDisplays,
                    self.targetFPS,
                    self.captureMode != .background && self.showsCursor,
                    self.powerGeneration,
                    self.streamEpoch,
                    self.hostParentPID,
                    self.exclusions
                )
            }
            guard let (primaryDisplayID, displays, fps, showCursor, capturedPowerGen, epoch,
                       parentPID, capturedExclusions) = context else {
                inFlightToken.complete()
                return
            }
            if let mockHook = self.secondaryStaticPeekMockForTesting,
               let mocked = mockHook(displayID, requestId, tier) {
                defer { inFlightToken.complete() }
                let captureMonoMs = SkydiveProtocolConstants.monotonicNowMs()
                let captureNtpMs = SkydiveProtocolConstants.ntpNowMs()
                let frontAfter = self.readFrontmostAndCursor()
                let effectiveDisplays = displays.isEmpty
                    ? [
                        DisplayDescriptor(displayId: primaryDisplayID, rect: [0, 0, 1440, 900], scale: 2.0, isActive: true),
                        DisplayDescriptor(
                            displayId: displayID,
                            rect: [
                                Double(mocked.rect.origin.x),
                                Double(mocked.rect.origin.y),
                                Double(mocked.rect.width),
                                Double(mocked.rect.height),
                            ],
                            scale: mocked.scale,
                            isActive: false
                        ),
                    ]
                    : displays
                _ = self.publishROIUnderGenerationFence(capturedGeneration: capturedPowerGen, epoch: epoch) {
                    let pub = self.stateLock.withLock { () -> (UInt32, UInt64)? in
                        guard self.isRunning, !self.isHibernatedState,
                              self.powerGeneration == capturedPowerGen,
                              self.streamEpoch == epoch,
                              self.composerGate.accepts(captureMonoMs),
                              self.lastSuppressedReason == nil else { return nil }
                        return (self.nextMediaSeqLocked(), self.frameFence.currentSnapshot().frameGen)
                    }
                    guard let (allocatedSeq, fGen) = pub else { return false }
                    let displayJSON: [JSONValue] = effectiveDisplays.map { d in
                        .object([
                            "display_id": .int(Int64(d.displayId)),
                            "rect": .array(d.rect.map { .double($0) }),
                            "scale": .double(d.scale),
                            "is_active": .bool(d.displayId == primaryDisplayID),
                        ])
                    }
                    let sourcePixelW = max(mocked.width, Int((Double(mocked.rect.width) * mocked.scale).rounded()))
                    let sourcePixelH = max(mocked.height, Int((Double(mocked.rect.height) * mocked.scale).rounded()))
                    var meta: [String: JSONValue] = [
                        "seq": .int(Int64(allocatedSeq)),
                        "frame_gen": .int(Int64(fGen)),
                        "display_id": .int(Int64(displayID)),
                        "primary_display_id": .int(Int64(primaryDisplayID)),
                        "peek_static": .bool(true),
                        "request_id": .string(requestId),
                        "width": .int(Int64(mocked.width)),
                        "height": .int(Int64(mocked.height)),
                        "source_width": .int(Int64(sourcePixelW)),
                        "source_height": .int(Int64(sourcePixelH)),
                        "scale": .double(mocked.scale),
                        "active_display_rect": .array([
                            .double(Double(mocked.rect.origin.x)),
                            .double(Double(mocked.rect.origin.y)),
                            .double(Double(mocked.rect.width)),
                            .double(Double(mocked.rect.height)),
                        ]),
                        "displays": .array(displayJSON),
                        "cursor": .object([
                            "x": .double(Double(frontAfter.cursor.x)),
                            "y": .double(Double(frontAfter.cursor.y)),
                        ]),
                        "secure_input": .bool(false),
                        "capture_monotonic_ms": .double(captureMonoMs),
                        "capture_ntp_ms": .double(captureNtpMs),
                        "tile_budget_tier": .string(tier.rawValue),
                        "tile_count": .int(Int64(TileBudgetScaler.tileCount(width: mocked.width, height: mocked.height))),
                    ]
                    capturedExclusions.stamp(&meta)
                    if let bundleID = frontAfter.bundleID { meta["frontmost_bundle_id"] = .string(bundleID) }
                    if let appName = frontAfter.appName { meta["frontmost_app"] = .string(appName) }
                    completion?(mocked.jpeg, meta, allocatedSeq)
                    if let secondaryHandler = self.onSecondaryPeekFrameReady {
                        secondaryHandler(mocked.jpeg, meta, allocatedSeq)
                    } else {
                        self.onFrameReady?(mocked.jpeg, meta, allocatedSeq)
                    }
                    return true
                }
                return
            }
            guard PermissionsManager.cachedScreenCaptureAccess() else {
                inFlightToken.complete()
                return
            }
            let front = self.readFrontmostAndCursor()
            guard self.captureAllowed(frontBundle: front.bundleID) else {
                inFlightToken.complete()
                return
            }
            Task { [weak self] in
                guard let self else {
                    inFlightToken.complete()
                    return
                }
                do {
                    let content = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: true)
                    guard let targetDisplay = content.displays.first(where: { $0.displayID == displayID }) else {
                        inFlightToken.complete()
                        return
                    }
                    let own = SelfExclusionHelper.matchingSelfApplications(in: content.applications)
                    let excludedApps = content.applications.filter { app in
                        self.privacyPolicy.isProtectedBundleID(app.bundleIdentifier) ||
                            self.privacyPolicy.isProtectedAppName(app.applicationName) ||
                            own.contains { $0.processID == app.processID }
                    }
                    let excludedAppPIDs = Set(excludedApps.map(\.processID))
                    let excludedAppBundles = Set(
                        excludedApps
                            .map { $0.bundleIdentifier.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() }
                            .filter { !$0.isEmpty }
                    )
                    let excludedWindows = SelfExclusionHelper.matchingExcludedWindows(
                        in: content.windows,
                        excludedApplicationPIDs: excludedAppPIDs,
                        excludedApplicationBundleIDs: excludedAppBundles,
                        hostParentPID: parentPID,
                        explicitWindowIDs: capturedExclusions.ids
                    )
                    let filter = SCContentFilter(
                        display: targetDisplay,
                        excludingApplications: excludedApps,
                        exceptingWindows: excludedWindows
                    )
                    let cfg = self.makeConfiguration(
                        for: targetDisplay,
                        cropRect: nil,
                        fps: fps,
                        tier: tier,
                        showsCursorOverride: showCursor
                    )
                    let captureMonoMs = SkydiveProtocolConstants.monotonicNowMs()
                    let captureNtpMs = SkydiveProtocolConstants.ntpNowMs()
                    let targetDisplayID = targetDisplay.displayID
                    let targetDisplayFrame = targetDisplay.frame
                    let fallbackDisplays = displays.isEmpty
                        ? self.buildDisplayDescriptors(from: content.displays, activeID: primaryDisplayID)
                        : displays
                    defer { inFlightToken.complete() }
                    let cgImage = try await SCScreenshotManager.captureImage(contentFilter: filter, configuration: cfg)
                    let frontAfter = self.readFrontmostAndCursor()
                    guard PermissionsManager.cachedScreenCaptureAccess(),
                          self.captureAllowed(frontBundle: frontAfter.bundleID),
                          let masks = self.redaction(for: frontAfter.pid, use: .secondary),
                          let redacted = CaptureRedaction.masking(
                              cgImage,
                              in: targetDisplayFrame,
                              fields: masks.fields
                          ),
                          let jpeg = Self.encodeJPEG(cgImage: redacted, quality: Self.jpegQuality(tier)), masks.valid(),
                          jpeg.count <= SkydiveProtocolConstants.maxScreenFrameBytes else { return }

                    let scale = self.displayBackingScale(displayID: targetDisplayID)
                    let effectiveDisplays = fallbackDisplays
                    _ = self.publishROIUnderGenerationFence(capturedGeneration: capturedPowerGen, epoch: epoch) {
                        let pub = self.stateLock.withLock { () -> (UInt32, UInt64)? in
                            guard self.isRunning, !self.isHibernatedState,
                                  self.powerGeneration == capturedPowerGen,
                                  self.streamEpoch == epoch,
                                  self.composerGate.accepts(captureMonoMs),
                                  self.lastSuppressedReason == nil else { return nil }
                            return (self.nextMediaSeqLocked(), self.frameFence.currentSnapshot().frameGen)
                        }
                        guard let (allocatedSeq, fGen) = pub else { return false }
                        let displayJSON: [JSONValue] = effectiveDisplays.map { d in
                            .object([
                                "display_id": .int(Int64(d.displayId)),
                                "rect": .array(d.rect.map { .double($0) }),
                                "scale": .double(d.scale),
                                "is_active": .bool(d.displayId == primaryDisplayID),
                            ])
                        }
                        let sourcePixelW = max(redacted.width, Int((Double(targetDisplayFrame.width) * scale).rounded()))
                        let sourcePixelH = max(redacted.height, Int((Double(targetDisplayFrame.height) * scale).rounded()))
                        var meta: [String: JSONValue] = [
                            "seq": .int(Int64(allocatedSeq)),
                            "frame_gen": .int(Int64(fGen)),
                            "display_id": .int(Int64(displayID)),
                            "primary_display_id": .int(Int64(primaryDisplayID)),
                            "peek_static": .bool(true),
                            "request_id": .string(requestId),
                            "width": .int(Int64(redacted.width)),
                            "height": .int(Int64(redacted.height)),
                            "source_width": .int(Int64(sourcePixelW)),
                            "source_height": .int(Int64(sourcePixelH)),
                            "scale": .double(scale),
                            "active_display_rect": .array([
                                .double(Double(targetDisplayFrame.origin.x)),
                                .double(Double(targetDisplayFrame.origin.y)),
                                .double(Double(targetDisplayFrame.width)),
                                .double(Double(targetDisplayFrame.height)),
                            ]),
                            "displays": .array(displayJSON),
                            "cursor": .object([
                                "x": .double(Double(frontAfter.cursor.x)),
                                "y": .double(Double(frontAfter.cursor.y)),
                            ]),
                            "secure_input": .bool(false),
                            "capture_monotonic_ms": .double(captureMonoMs),
                            "capture_ntp_ms": .double(captureNtpMs),
                            "tile_budget_tier": .string(tier.rawValue),
                            "tile_count": .int(Int64(TileBudgetScaler.tileCount(width: redacted.width, height: redacted.height))),
                        ]
                        capturedExclusions.stamp(&meta)
                        if let bundleID = frontAfter.bundleID { meta["frontmost_bundle_id"] = .string(bundleID) }
                        if let appName = frontAfter.appName { meta["frontmost_app"] = .string(appName) }
                        completion?(jpeg, meta, allocatedSeq)
                        if let secondaryHandler = self.onSecondaryPeekFrameReady {
                            secondaryHandler(jpeg, meta, allocatedSeq)
                        } else {
                            self.onFrameReady?(jpeg, meta, allocatedSeq)
                        }
                        return true
                    }
                } catch {
                    self.onError?("secondary_peek_failed: \(error.localizedDescription)")
                    inFlightToken.complete()
                }
            }
        }
    }

    /// Holds `roiPublishGate` (`roiPublishGate -> stateLock` strict lock order) across BOTH
    /// `powerGeneration` validation AND ROI callback delivery so `drainAndHibernate`, `stop`,
    /// or `wakeFromHibernate` can NEVER interleave between validation and publication [Round-2 P1-6].
    @discardableResult
    func publishROIUnderGenerationFence(
        capturedGeneration: UInt64,
        epoch: UInt64? = nil,
        publish: () -> Bool
    ) -> Bool {
        roiPublishGate.lock()
        defer { roiPublishGate.unlock() }
        let valid = stateLock.withLock {
            isRunning && !isHibernatedState && powerGeneration == capturedGeneration &&
                (epoch == nil || epoch == streamEpoch) && lastSuppressedReason == nil
        }
        guard valid else { return false }
        return publish()
    }

    public func latestLumaGrid() -> [UInt8]? {
        stateLock.withLock { latestStandard?.grid }
    }

    public func idleMotionFilteredFrameCount() -> Int {
        stateLock.withLock { idleMotionMask.suppressedIdleFrameCount }
    }

    private var latestStandard: ActionFrameBaseline?

    func actionBaseline(cmdID: String) -> ActionFrameBaseline? {
        stateLock.withLock {
            guard isRunning, lastSuppressedReason == nil, !cmdID.isEmpty, let base = latestStandard,
                  base.epoch == streamEpoch, base.snapshot.frameGen == frameFence.currentSnapshot().frameGen,
                  base.pid == latestTarget?.pid else { return nil }
            return ActionFrameBaseline(cmdID: cmdID, seq: base.seq, snapshot: base.snapshot, pid: base.pid,
                                       grid: base.grid, epoch: base.epoch)
        }
    }

    func finishOpenVerification(_ cmdID: String) -> Bool {
        stateLock.withLock { postActionFrames.finishOpen(cmdID) }
    }

    func requestPostActionFrame(
        after timeMs: Double, readingFrom frame: UInt64? = nil, owner: pid_t? = nil,
        verification: ActionFrameBaseline? = nil, continuationOf seq: UInt64? = nil,
        interrupted: Bool = false
    ) {
        let request = stateLock.withLock { () -> StillFrameRequest? in
            guard isRunning else { return nil }
            let area = frame.flatMap { clicks.labelArea(for: $0) }
            let read = captureMode == .drive && owner != nil && latestTarget?.pid == owner
            let valid = lastSuppressedReason == nil
                ? verification?.forRequest(epoch: streamEpoch, activatedPID: activatedPID, owner: owner) : nil
            guard postActionFrames.request(after: timeMs, labelsIn: read ? area : nil, owner: owner,
                                           verification: valid, continuationOf: seq, interrupted: interrupted) else { return nil }
            return postActionFrames.pending
        }
        guard let request else { return }
        // Allow a display refresh and coalesce adjacent commands. An idle
        // SCStream emits no pixels, so resetting the diff alone is insufficient.
        captureQueue.asyncAfter(deadline: .now() + .milliseconds(35)) { [weak self] in
            self?.captureStill(request)
        }
    }

    private func startOrSwitchStream(preferredDisplayID: CGDirectDisplayID?, peekRequest: String? = nil,
                                     recovery: WakeRestart? = nil) async {
        guard recovery?.permitted() != false else { return }
        guard PermissionsManager.cachedScreenCaptureAccess(forceRefresh: true) else {
            if let target = stateLock.withLock({ backgroundTarget }) { markTargetUnavailable(target) }
            onError?("tcc_screen_recording_denied")
            return
        }

        let switchID = StreamSwitch(isRecovery: recovery != nil)
        let acquired = stateLock.withLock { () -> Bool in
            guard isRunning else { return false }
            if let recovery, isSwitchingStream || !stillStalledLocked(recovery.probe) { return false }
            if let peekRequest, pendingPeek?.request != peekRequest, snapshotSource != nil { return false }
            if isSwitchingStream {
                pendingStreamSwitch = true
                return false
            }
            streamSwitch = switchID
            pendingStreamSwitch = false
            return true
        }
        guard acquired else { return }
        defer {
            let retryTarget = stateLock.withLock { () -> (displayID: CGDirectDisplayID?, peekRequest: String?)? in
                guard streamSwitch == switchID else { return nil }
                streamSwitch = nil
                let peekFailed = peekRequest != nil && pendingPeek?.request == peekRequest && snapshotSource == nil
                if peekFailed {
                    pendingPeek = nil
                    peekCursorDisplay = nil
                }
                if (pendingStreamSwitch || peekFailed) && isRunning {
                    pendingStreamSwitch = false
                    return (pendingPeek?.id, pendingPeek?.request)
                }
                if stream == nil {
                    pendingWakeInspectClosures.removeAll()
                }
                return nil
            }
            if let retryTarget {
                Task { [weak self] in
                    await self?.startOrSwitchStream(
                        preferredDisplayID: retryTarget.displayID,
                        peekRequest: retryTarget.peekRequest
                    )
                }
            }
        }

        let inFlightStop = stateLock.withLock { pendingStreamStopTask }
        if let inFlightStop {
            let prevStopped = await inFlightStop.value
            if !prevStopped && stateLock.withLock({ !unstoppedStreams.isEmpty }) {
                let retryStopped = await launchStreamStopTask(nil, replacing: true).value
                guard retryStopped else { return }
            }
        } else if stateLock.withLock({ !unstoppedStreams.isEmpty }) {
            let retryStopped = await launchStreamStopTask(nil, replacing: true).value
            guard retryStopped else { return }
        }

        do {
            guard recovery?.permitted() != false,
                  stateLock.withLock({ streamSwitch == switchID && isRunning }) else { return }
            let content = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: true)
            guard stateLock.withLock({ streamSwitch == switchID && isRunning }) else { return }
            let displays = content.displays
            if let recovery, !displays.contains(where: { $0.displayID == recovery.probe.displayID }) { return }
            guard !displays.isEmpty else {
                if let target = stateLock.withLock({ backgroundTarget }) { markTargetUnavailable(target) }
                onError?("no_displays_available")
                return
            }

            let (mode, target, fps, baseShowsCursor) = stateLock.withLock {
                (captureMode, backgroundTarget, targetFPS, showsCursor)
            }

            guard mode != .background || target != nil else { return }
            var targetDisplay: SCDisplay
            let (latchedPeek, latchedLockID) = stateLock.withLock {
                (pendingPeek, displayLocked ? lockedDisplayID : nil)
            }
            let preferredTargetID: CGDirectDisplayID? = {
                if let peekRequest {
                    return latchedPeek?.request == peekRequest ? preferredDisplayID : latchedPeek?.id
                }
                return latchedPeek?.id ?? preferredDisplayID ?? latchedLockID
            }()
            let desiredID = preferredTargetID
                ?? frontmostWindowDisplayID()
                ?? CGEvent(source: nil).flatMap { displayIDForPoint($0.location) }
            if let desiredID, let match = displays.first(where: { $0.displayID == desiredID }) {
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
            let (parentPID, filterExclusions) = stateLock.withLock { (hostParentPID, exclusions) }
            let explicitWinIDs = filterExclusions.ids
            var omittedIDs = explicitWinIDs
            var excludedAppPIDs = Set<pid_t>()

            if let target {
                let ownPID = ProcessInfo.processInfo.processIdentifier
                guard let app = content.applications.first(where: {
                    $0.processID != ownPID && target.matches(pid: $0.processID, bundleID: $0.bundleIdentifier)
                }), !privacyPolicy.isProtectedBundleID(app.bundleIdentifier),
                    !privacyPolicy.isProtectedAppName(app.applicationName) else {
                    markTargetUnavailable(target)
                    return
                }
                // Pin even a minimized app. A second process sharing its
                // bundle must not take over while waiting for a visible window.
                let bound = BackgroundCaptureTarget(bundleID: app.bundleIdentifier, pid: app.processID)
                guard stateLock.withLock({
                    guard isRunning, !pendingStreamSwitch, backgroundTarget == target else { return false }
                    backgroundTarget = bound
                    return true
                }) else { return }
                // In an including filter, an exception from any other PID
                // would be re-included. Only subtract windows of this app.
                let omitted = SelfExclusionHelper.matchingExcludedWindows(
                    in: content.windows, includedApplicationPID: app.processID,
                    hostParentPID: parentPID, explicitWindowIDs: explicitWinIDs
                )
                omittedIDs.formUnion(omitted.map(\.windowID))
                let windows = content.windows.compactMap { w -> CGRect? in
                    guard w.owningApplication?.processID == app.processID, w.windowLayer == 0,
                          !omittedIDs.contains(w.windowID),
                          w.isOnScreen, w.frame.width >= 20, w.frame.height >= 20 else { return nil }
                    return w.frame
                }
                func overlap(_ display: SCDisplay) -> CGFloat {
                    windows.reduce(0) { area, rect in
                        let intersection = rect.intersection(display.frame)
                        return area + (intersection.isNull ? 0 : intersection.width * intersection.height)
                    }
                }
                guard let display = displays.max(by: { overlap($0) < overlap($1) }),
                      let crop = Self.computePaddedWindowCrop(windowRects: windows, displayRect: display.frame) else {
                    markTargetUnavailable(bound)
                    return
                }
                targetDisplay = display
                filter = SCContentFilter(display: display, including: [app], exceptingWindows: omitted)
                cropRect = crop
                matchedPID = app.processID
                matchedBundle = app.bundleIdentifier
            } else {
                let own = SelfExclusionHelper.matchingSelfApplications(in: content.applications)
                let excludedApps = content.applications.filter { app in
                    privacyPolicy.isProtectedBundleID(app.bundleIdentifier) ||
                        privacyPolicy.isProtectedAppName(app.applicationName) ||
                        own.contains { $0.processID == app.processID }
                }
                excludedAppPIDs = Set(excludedApps.map(\.processID))
                let excludedAppBundles = Set(
                    excludedApps
                        .map { $0.bundleIdentifier.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() }
                        .filter { !$0.isEmpty }
                )
                let excludedWindows = SelfExclusionHelper.matchingExcludedWindows(
                    in: content.windows,
                    excludedApplicationPIDs: excludedAppPIDs,
                    excludedApplicationBundleIDs: excludedAppBundles,
                    hostParentPID: parentPID,
                    explicitWindowIDs: explicitWinIDs
                )
                omittedIDs.formUnion(excludedWindows.map(\.windowID))
                filter = SCContentFilter(
                    display: targetDisplay,
                    excludingApplications: excludedApps,
                    exceptingWindows: excludedWindows
                )
            }

            // Resolve off-screen exclusions once, while installing this filter.
            // Never re-label an older frame using a later PID/window inventory.
            var owners: [CGWindowID: pid_t] = [:]
            if !omittedIDs.isEmpty {
                for window in content.windows {
                    owners[window.windowID] = window.owningApplication?.processID
                }
                let missing = omittedIDs.subtracting(owners.keys)
                if !missing.isEmpty {
                    let single = missing.count == 1 ? missing.first : nil
                    let metadata = CGWindowListCopyWindowInfo(single == nil ? .optionAll : .optionIncludingWindow,
                                                              single ?? kCGNullWindowID) as? [[String: Any]]
                    for info in metadata ?? [] {
                        guard let id = (info[kCGWindowNumber as String] as? NSNumber)?.uint32Value,
                              missing.contains(id) else { continue }
                        owners[id] = (info[kCGWindowOwnerPID as String] as? NSNumber)?.int32Value
                    }
                }
            }
            let windowAccess = AXWindowAccess(epoch: filterExclusions.epoch, excludedIDs: omittedIDs,
                                              excludedPIDs: excludedAppPIDs, owners: owners)

            let config = makeConfiguration(
                for: targetDisplay,
                cropRect: cropRect,
                fps: fps,
                showsCursorOverride: effectiveShowsCursor,
                includeSystemAudio: true
            )

            guard recovery?.permitted() != false else { return }
            let detached = stateLock.withLock { () -> (SCStream?, (@Sendable () async throws -> Void)?, WakeProbe?)? in
                guard streamSwitch == switchID, isRunning else { return nil }
                if let recovery, !stillStalledLocked(recovery.probe) { return nil }
                let s = stream
                stream = nil
                snapshotSource = nil
                clearFrameLocked()
                return (s, simulatedStreamStopHookForTesting, recovery.map { wakeProbeLocked(at: $0.probe.requestedAt) })
            }
            guard let (oldStream, stopHook, detachedProbe) = detached else { return }
            if oldStream != nil || stopHook != nil || stateLock.withLock({ !unstoppedStreams.isEmpty }) {
                let stopped = await launchStreamStopTask(oldStream, replacing: true, stopHook: stopHook).value
                guard stopped else { return }
            }

            guard recovery?.permitted() != false, stateLock.withLock({ isRunning && streamSwitch == switchID }) else { return }

            let newStream = SCStream(filter: filter, configuration: config, delegate: self)
            try newStream.addStreamOutput(self, type: .screen, sampleHandlerQueue: captureQueue)
            // The first complete frame may arrive before startCapture returns.
            let descriptors = buildDisplayDescriptors(from: displays, activeID: targetDisplay.displayID)
            let cursorAtStart = CGEvent(source: nil).flatMap { displayIDForPoint($0.location) } ?? targetDisplay.displayID
            let stillRunning = stateLock.withLock { () -> Bool in
                guard isRunning, streamSwitch == switchID, !pendingStreamSwitch, exclusions == filterExclusions,
                      hostParentPID == parentPID else { return false }
                if let detachedProbe, !stillStalledLocked(detachedProbe) { return false }
                if let currentPending = pendingPeek,
                   currentPending.id != targetDisplay.displayID,
                   displays.contains(where: { $0.displayID == currentPending.id }) {
                    pendingStreamSwitch = true
                    return false
                }
                stream = newStream
                snapshotSource = (targetDisplay, filter, filterExclusions, windowAccess)
                activeDisplayID = targetDisplay.displayID
                if displayLocked && lockedDisplayID == nil {
                    lockedDisplayID = targetDisplay.displayID
                }
                lastCursorDisplayID = cursorAtStart
                if pendingPeek?.id != activeDisplayID { pendingPeek = nil; peekCursorDisplay = nil }
                cachedDisplays = descriptors
                updateDisplayMonitorLocked()
                activeCaptureRect = cropRect
                activeTargetAppPID = matchedPID
                activeTargetAppBundleID = matchedBundle
                return true
            }
            guard stillRunning else { return }
            diffDetector.reset()
            do {
                try await newStream.startCapture()
            } catch {
                stateLock.withLock {
                    if stream === newStream {
                        stream = nil
                        snapshotSource = nil
                    }
                }
                throw error
            }
            if stateLock.withLock({ stream !== newStream || !isRunning }) {
                try? await newStream.stopCapture()
            } else {
                let queuedInspects: [@Sendable () -> Void] = stateLock.withLock {
                    guard !pendingWakeInspectClosures.isEmpty else { return [] }
                    let list = pendingWakeInspectClosures
                    pendingWakeInspectClosures.removeAll()
                    return list
                }
                for job in queuedInspects {
                    job()
                }
                if let pending = stateLock.withLock({ postActionFrames.pending }) {
                    // The original still request may have fired during the switch.
                    captureQueue.async { [weak self] in self?.captureStill(pending) }
                } else if stateLock.withLock({ latestCGImage == nil }) {
                    // External/static displays can stay idle right after SCStream startup until a window
                    // redraws; capture an immediate cold-start still so Frame 1 is always available.
                    requestPostActionFrame(after: SkydiveProtocolConstants.monotonicNowMs())
                }
            }
        } catch {
            guard stateLock.withLock({ streamSwitch == switchID && isRunning && !pendingStreamSwitch }) else { return }
            if let target = stateLock.withLock({ backgroundTarget }) {
                markTargetUnavailable(target)
            }
            onError?(error.localizedDescription)
        }
    }

    private func markTargetUnavailable(_ target: BackgroundCaptureTarget, source: SCStream? = nil) {
        let (notify, oldStream) = stateLock.withLock { () -> (Bool, SCStream?) in
            guard isRunning, backgroundTarget == target, !pendingStreamSwitch,
                  source == nil || (stream === source && snapshotSource != nil) else { return (false, nil) }
            let notify = !targetUnavailable
            targetUnavailable = true
            let old = stream
            stream = nil
            snapshotSource = nil
            clearFrameLocked()
            return (notify, old)
        }
        if notify { onBackgroundTargetUnavailable?() }
        if let oldStream { Task { try? await oldStream.stopCapture() } }
    }

    // SCStream goes idle when a window closes. Its callbacks alone cannot
    // invalidate held pixels or notice when a minimized window returns.
    private func updateTargetMonitorLocked() {
        targetMonitor?.cancel()
        targetMonitor = nil
        guard isRunning, backgroundTarget != nil else { return }
        let monitor = DispatchSource.makeTimerSource(queue: captureQueue)
        monitor.schedule(deadline: .now() + 1, repeating: 1, leeway: .milliseconds(100))
        monitor.setEventHandler { [weak self] in
            guard let self else { return }
            let missing = self.stateLock.withLock {
                self.isRunning && !self.isSwitchingStream && self.snapshotSource == nil ? self.backgroundTarget : nil
            }
            if let missing {
                if missing.pid != nil && self.backgroundWindows(for: missing).isEmpty { return }
                Task { await self.startOrSwitchStream(preferredDisplayID: nil) }
            } else {
                _ = self.checkBackgroundWindow()
            }
        }
        targetMonitor = monitor
        monitor.resume()
    }

    private func checkBackgroundWindow() -> Bool {
        let (target, source, displayID, crop) = stateLock.withLock {
            (backgroundTarget, snapshotSource == nil ? nil : stream, activeDisplayID, activeCaptureRect)
        }
        guard let target else { return true }
        guard let source, let crop else { return false }
        let windows = backgroundWindows(for: target)
        guard !windows.isEmpty else {
            markTargetUnavailable(target, source: source)
            return false
        }
        if let live = Self.computePaddedWindowCrop(windowRects: windows, displayRect: CGDisplayBounds(displayID)),
           abs(crop.minX - live.minX) <= 8, abs(crop.minY - live.minY) <= 8,
           abs(crop.width - live.width) <= 8, abs(crop.height - live.height) <= 8 {
            return true
        }
        // The app is still visible but its crop or display changed.
        let restart = stateLock.withLock {
            guard stream === source, snapshotSource != nil, !isSwitchingStream else { return false }
            snapshotSource = nil
            clearFrameLocked()
            return true
        }
        if restart { Task { [weak self] in await self?.startOrSwitchStream(preferredDisplayID: nil) } }
        return false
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
            showsCursorOverride: mode == .background ? false : showCursor,
            includeSystemAudio: true
        )
        try? await currentStream.updateConfiguration(cfg)
    }

    private func makeConfiguration(
        for display: SCDisplay,
        cropRect: CGRect?,
        fps: Int32,
        tier: TileBudgetTier = .standard,
        showsCursorOverride: Bool? = nil,
        includeSystemAudio: Bool = false
    ) -> SCStreamConfiguration {
        let cfg = SCStreamConfiguration()
        cfg.pixelFormat = kCVPixelFormatType_32BGRA
        cfg.showsCursor = showsCursorOverride ?? stateLock.withLock { showsCursor }
        cfg.queueDepth = Self.streamQueueDepth
        cfg.minimumFrameInterval = Self.minimumFrameInterval(fps: fps, useDisplayFrameRate: useDisplayFrameRate)
        let audioPolicy = includeSystemAudio ? stateLock.withLock { systemAudioPolicy } : .disabled
        Self.applySystemAudioCapturePolicy(to: cfg, policy: audioPolicy)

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
        let source = CGSize(width: sourceW, height: sourceH)
        let scaled = TileBudgetScaler.captureSize(source: source, tier: tier)
        cfg.width = max(2, Int(scaled.width))
        cfg.height = max(2, Int(scaled.height))
        return cfg
    }

    /// Inspect preserves the active capture rectangle so all coordinates remain
    /// relative to the same display, except when `roiNative1x` requests a true 1:1
    /// native-Retina ROI crop emitted via `.roiJPEG`.
    public func requestInspectFrame(
        requestId: String,
        rect: CGRect? = nil,
        tier: TileBudgetTier = .inspect,
        readLabels: Bool = false,
        roiNative1x: Bool = false
    ) {
        let deferredWhileWaking = stateLock.withLock { () -> Bool in
            guard isRunning && snapshotSource == nil else { return false }
            if pendingWakeInspectClosures.count >= 16 {
                pendingWakeInspectClosures.removeFirst()
            }
            pendingWakeInspectClosures.append { [weak self] in
                self?.requestInspectFrame(
                    requestId: requestId,
                    rect: rect,
                    tier: tier,
                    readLabels: readLabels,
                    roiNative1x: roiNative1x
                )
            }
            return true
        }
        if deferredWhileWaking {
            return
        }
        if (roiNative1x || requestId.hasPrefix("roi-")), let rect, !readLabels {
            captureRetinaROI(globalRect: rect, requestId: requestId)
            return
        }
        if readLabels && rect != nil { setReadingLabels(true) }
        captureQueue.async { [weak self] in
            self?.captureStill(.inspect(id: requestId, tier: tier, labelsIn: readLabels ? rect : nil))
        }
    }

    private func captureStill(_ request: StillFrameRequest, preparing ticket: UUID? = nil) {
        let opening = stateLock.withLock { postActionFrames.awaitingOpen(request) }
        if opening { openFrameLog.debug("Reading command-bound still") }
        let inFlightToken = beginInFlightCaptureToken(retryOpen: opening ? request : nil)
        let context = stateLock.withLock { () -> (SCStream, SCContentFilter, SCDisplay, CGRect?, Int32, Bool, UInt64)? in
            guard isRunning, let stream, let source = snapshotSource else { return nil }
            if case .postAction(let timeMs, _, _) = request, postActionFrames.pendingAfterMs != timeMs { return nil }
            return (stream, source.filter, source.display, activeCaptureRect, targetFPS,
                    captureMode != .background && showsCursor, streamEpoch)
        }
        guard let (stream, filter, display, crop, fps, cursor, epoch) = context else {
            inFlightToken.complete()
            return
        }
        guard PermissionsManager.cachedScreenCaptureAccess() else {
            inFlightToken.complete()
            onError?("tcc_screen_recording_denied")
            return
        }
        let front = readFrontmostAndCursor(live: opening)
        guard captureAllowed(frontBundle: front.bundleID) else {
            inFlightToken.complete()
            return
        }
        guard stateLock.withLock({
            self.stream === stream && request.acceptsOwner(front: front.pid, mode: captureMode,
                                                           target: backgroundTarget, streamPID: activeTargetAppPID)
        }) else {
            inFlightToken.complete()
            return
        }
        if let ticket, !stateLock.withLock({ preparationID == ticket && latestTarget?.pid == front.pid }) {
            inFlightToken.complete()
            return
        }
        let config = makeConfiguration(
            for: display, cropRect: crop, fps: fps, tier: request.tier, showsCursorOverride: cursor
        )
        if request.labelArea != nil { config.showsCursor = false }
        let beforeCapture: ObservedInputWindow?
        if crop != nil {
            beforeCapture = observeBackgroundWindow()
        } else if opening, let pid = front.pid, let bundleID = front.bundleID {
            beforeCapture = ObservedInputWindow.read(pid: pid, bundleID: bundleID, access: currentWindowAccess)
        } else {
            beforeCapture = nil
        }
        guard stateLock.withLock({ isRunning && self.stream === stream && streamEpoch == epoch }) else {
            inFlightToken.complete()
            return
        }
        let requestedAt = SkydiveProtocolConstants.monotonicNowMs()
        SCScreenshotManager.captureSampleBuffer(contentFilter: filter, configuration: config) { [weak self, weak stream] buffer, error in
            guard let buffer else {
                inFlightToken.complete()
                if ticket == nil, let self, let stream, let error,
                   self.stateLock.withLock({ self.stream === stream }) { self.onError?(error.localizedDescription) }
                return
            }
            if let ticket {
                defer { inFlightToken.complete() }
                // A speculative read never publishes a frame or advances the
                // display fence. Keep it off the live capture queue.
                guard let self, let stream, let area = request.labelArea, let pid = front.pid,
                      let pixels = CMSampleBufferGetImageBuffer(buffer), PermissionsManager.cachedScreenCaptureAccess(),
                      let rect = self.stateLock.withLock({ () -> CGRect? in
                          guard self.preparationID == ticket, self.stream === stream,
                                self.latestTarget?.pid == pid else { return nil }
                          return self.latestSnapshot?.displayRect
                      }), let masks = self.redaction(for: pid),
                      let raw = self.frameImage(pixels),
                      let image = CaptureRedaction.masking(raw, in: rect, fields: masks.fields) else { return }
                self.prepareLabels(ticket, image: image, displayID: display.displayID, pid: pid, display: rect, area: area, masks: masks)
                return
            }
            guard let self else {
                inFlightToken.complete()
                return
            }
            self.captureQueue.async { [weak self, weak stream] in
                defer { inFlightToken.complete() }
                guard let self, let stream else { return }
                self.consumeFrame(stream, buffer, request: request, requestedAt: requestedAt, expectedFrontPID: front.pid,
                                  requestedEpoch: epoch, beforeCapture: beforeCapture, checkingOpen: opening)
            }
        }
    }

    private func recognitionKey(_ surface: LabelFingerprint, pid: pid_t, displayID: CGDirectDisplayID,
                                area: CGRect) -> PreparedLabels.Key? {
        let state = stateLock.withLock { (latestSnapshot, snapshotSource?.windowAccess) }
        guard let snap = state.0, snap.displayID == displayID, let access = state.1,
              snap.frameGen == frameFence.currentSnapshot().frameGen,
              let windows = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements],
                                                       kCGNullWindowID) as? [[String: Any]],
              let id = PreparedLabels.window(in: windows, pid: pid, area: area, access: access) else { return nil }
        return .init(surface: surface, window: id, generation: snap.frameGen, filter: access.generation, scale: snap.scale)
    }

    private func prepareLabels(_ ticket: UUID, image: CGImage, displayID: CGDirectDisplayID,
                               pid: pid_t, display: CGRect, area: CGRect, masks: Redaction) {
        func stillAllowed() -> Bool {
            guard masks.valid() else { return false }
            let front = readFrontmostAndCursor()
            guard front.pid == pid, PermissionsManager.cachedScreenCaptureAccess(),
                  case .allowed = privacyPolicy.evaluate(frontmostBundleID: front.bundleID) else { return false }
            return stateLock.withLock {
                isRunning && captureMode == .drive && preparationID == ticket &&
                    latestTarget?.pid == pid && lastSuppressedReason == nil
            }
        }
        guard stillAllowed(),
              let surface = LabelFingerprint(image, displayID: displayID, pid: pid, display: display, area: area),
              let key = recognitionKey(surface, pid: pid, displayID: displayID, area: area) else { return }
        let observations = VisualLabels.recognize(image, display: display, area: area)
        guard !observations.isEmpty, stillAllowed(),
              key == recognitionKey(surface, pid: pid, displayID: displayID, area: area) else { return }
        stateLock.withLock {
            guard preparationID == ticket else { return }
            preparedLabels = PreparedLabels(key: key, observations: observations,
                                            preparedAtMs: SkydiveProtocolConstants.monotonicNowMs())
        }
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
        let failure = error as NSError
        let userStop = failure.domain == SCStreamErrorDomain &&
            (failure.code == SCStreamError.Code.userStopped.rawValue ||
             failure.code == SCStreamError.Code.userDeclined.rawValue)
        let ownsSession = userStop ? nil : captureSessionGuard?()
        let owned = ownsSession?() == true
        let retired = roiPublishGate.withLock {
            let retired = stateLock.withLock { () -> (background: Bool, notify: Bool, refresh: WakeProbe?)? in
                guard self.stream === stream else { return nil }
                let probing = pendingWakeProbe.flatMap { stillStalledLocked($0) ? $0 : nil }
                self.stream = nil
                snapshotSource = nil
                clearFrameLocked()
                _ = frameFence.bumpGeneration()
                var refresh: WakeProbe?
                if userStop {
                    stoppedByUser = true
                    isRunning = false
                    updateDisplayMonitorLocked()
                    updateTargetMonitorLocked()
                    cancelSuppressionRecoveryLocked()
                } else if let probing {
                    // The current stream ended during its probe. Keep that one
                    // deadline, now owned by the detached source, without retrying it.
                    pendingWakeProbe = wakeProbeLocked(at: probing.requestedAt)
                } else {
                    // Only the first failure since a good frame can start a recovery.
                    // In particular, a replacement dying on startup must not loop.
                    let alreadyWaiting = postActionFrames.awaitingWakeFrame
                    let now = SkydiveProtocolConstants.monotonicNowMs()
                    if postActionFrames.requestAfterWake(at: now), !alreadyWaiting, owned, let ownsSession,
                       backgroundTarget == nil, captureMode != .background, !isSwitchingStream, canRefreshLocked {
                        let probe = wakeProbeLocked(at: now)
                        if lastSuppressedReason != nil {
                            wakeAfterPrivacyClearance = DeferredWake(ownsSession: ownsSession, failure: probe)
                            startSuppressionRecoveryLocked()
                        } else {
                            // Arm before any invalidation callback can advance the epoch.
                            pendingWakeProbe = probe
                            refresh = probe
                        }
                    }
                }
                let notify = backgroundTarget != nil && !targetUnavailable
                if notify { targetUnavailable = true }
                return (backgroundTarget != nil, notify, refresh)
            }
            if let retired, !retired.background {
                onDisplayInvalidated?()
                if let probe = retired.refresh, ownsSession?() == true { onWakeRefresh?(probe) }
            }
            return retired
        }
        guard let retired else { return }
        if retired.notify { onBackgroundTargetUnavailable?() }
        if let probe = retired.refresh, let ownsSession {
            scheduleWakeRecovery(probe, ownsSession: ownsSession)
        }
        onError?(error.localizedDescription)
    }

    public func stream(
        _ stream: SCStream,
        didOutputSampleBuffer sampleBuffer: CMSampleBuffer,
        of type: SCStreamOutputType
    ) {
        guard type == .screen else { return }
        consumeFrame(stream, sampleBuffer)
    }

    private func captureAllowed(frontBundle: String?) -> Bool {
        let activeTargetBundle = stateLock.withLock { activeTargetAppBundleID }
        let frontDecision = privacyPolicy.evaluate(frontmostBundleID: frontBundle)
        let targetDecision: PrivacyGateDecision = activeTargetBundle.map {
            privacyPolicy.evaluate(frontmostBundleID: $0)
        } ?? .allowed
        let decision: PrivacyGateDecision = {
            if case .suppressed = frontDecision { return frontDecision }
            return targetDecision
        }()
        let suppressedBundle: String? = {
            if case .suppressed = frontDecision { return frontBundle }
            return activeTargetBundle
        }()
        return applyPrivacyDecision(decision, bundleID: suppressedBundle)
    }

    private func startSuppressionRecoveryLocked() {
        guard isRunning, backgroundTarget == nil || wakeAfterPrivacyClearance != nil,
              suppressionRecoveryTimer == nil else { return }
        let timer = DispatchSource.makeTimerSource(queue: captureQueue)
        timer.schedule(deadline: .now() + .milliseconds(400), repeating: .milliseconds(400), leeway: .milliseconds(80))
        timer.setEventHandler { [weak self] in
            guard let self else { return }
            let stillSuppressed = self.stateLock.withLock { self.isRunning && self.lastSuppressedReason != nil }
            guard stillSuppressed else {
                self.stateLock.withLock { self.cancelSuppressionRecoveryLocked() }
                return
            }
            let front = self.readFrontmostAndCursor()
            _ = self.captureAllowed(frontBundle: front.bundleID)
        }
        suppressionRecoveryTimer = timer
        timer.resume()
    }

    private func cancelSuppressionRecoveryLocked() {
        suppressionRecoveryTimer?.cancel()
        suppressionRecoveryTimer = nil
        wakeAfterPrivacyClearance = nil
    }

    func applyPrivacyDecision(_ decision: PrivacyGateDecision, bundleID suppressedBundle: String?) -> Bool {
        switch decision {
        case .suppressed(let reason):
            let shouldEmit = stateLock.withLock { () -> Bool in
                let changed = lastSuppressedReason != reason || lastSuppressedBundleID != suppressedBundle
                lastSuppressedReason = reason
                lastSuppressedBundleID = suppressedBundle
                pendingPeek = nil
                peekCursorDisplay = nil
                clearFrameLocked()
                startSuppressionRecoveryLocked()
                return changed
            }
            if shouldEmit {
                onPrivacySuppressed?(reason, suppressedBundle)
            }
            return false
        case .allowed:
            var deferredWake: DeferredWake?
            let recoveredRequest: StillFrameRequest? = stateLock.withLock { () -> StillFrameRequest? in
                let wasSuppressed = lastSuppressedReason != nil
                deferredWake = wakeAfterPrivacyClearance
                cancelSuppressionRecoveryLocked()
                lastSuppressedReason = nil
                lastSuppressedBundleID = nil
                guard wasSuppressed else { return nil }
                diffDetector.reset()
                guard isRunning, backgroundTarget == nil, deferredWake == nil else { return nil }
                let nowMs = SkydiveProtocolConstants.monotonicNowMs()
                guard postActionFrames.request(after: nowMs) else { return nil }
                return postActionFrames.pending
            }
            if let deferredWake {
                checkCaptureAfterWake(afterFailure: deferredWake.failure, ownsSession: deferredWake.ownsSession)
            } else if let recoveredRequest {
                captureQueue.asyncAfter(deadline: .now() + .milliseconds(35)) { [weak self] in
                    self?.captureStill(recoveredRequest)
                }
            }
            return true
        }
    }

    static func captureTimeMs(displayTime: UInt64?, receivedAt: Double, requestedAt: Double?) -> Double {
        // A still shot samples the current screen even if its last display
        // refresh predates the request. Queued stream buffers do not.
        if let requestedAt { return requestedAt }
        guard let displayTime, displayTime > 0 else { return receivedAt }
        let displayedAt = CMClockMakeHostTimeFromSystemUnits(displayTime).seconds * 1_000
        return min(receivedAt, displayedAt)
    }

    private func consumeFrame(
        _ stream: SCStream,
        _ sampleBuffer: CMSampleBuffer,
        request: StillFrameRequest? = nil,
        requestedAt: Double? = nil,
        expectedFrontPID: pid_t? = nil,
        requestedEpoch: UInt64? = nil,
        beforeCapture: ObservedInputWindow? = nil, checkingOpen: Bool = false
    ) {
        guard sampleBuffer.isValid, let pixelBuffer = CMSampleBufferGetImageBuffer(sampleBuffer) else { return }
        let attachments = CMSampleBufferGetSampleAttachmentsArray(sampleBuffer, createIfNecessary: false) as? [[SCStreamFrameInfo: Any]]
        if request == nil,
           let statusRaw = attachments?.first?[.status] as? Int,
           let status = SCFrameStatus(rawValue: statusRaw), status != .complete { return }
        let receivedAt = SkydiveProtocolConstants.monotonicNowMs()
        let displayTime = (attachments?.first?[.displayTime] as? NSNumber)?.uint64Value
        let captureMonoMs = Self.captureTimeMs(
            displayTime: displayTime,
            receivedAt: receivedAt,
            requestedAt: requestedAt
        )
        let captureNtpMs = SkydiveProtocolConstants.ntpNowMs() - (receivedAt - captureMonoMs)
        let hasCaptureTime = requestedAt != nil || (displayTime ?? 0) > 0
        let decision = stateLock.withLock { () -> PostActionFrames.Decision in
            guard isRunning, self.stream === stream, snapshotSource != nil,
                  request?.acceptsOwner(front: expectedFrontPID, mode: captureMode, target: backgroundTarget,
                                        streamPID: activeTargetAppPID) != false else { return .discard }
            return postActionFrames.decision(at: captureMonoMs, request: request,
                                             hasCaptureTime: hasCaptureTime)
        }
        guard decision != .discard else { return }
        let frontInfo = readFrontmostAndCursor(live: checkingOpen)
        guard captureAllowed(frontBundle: frontInfo.bundleID),
              request == nil || frontInfo.pid == expectedFrontPID else { return }

        guard acceptsCapture(captureMonoMs) else { return }
        if request != nil && !checkBackgroundWindow() { return }

        let (currentDisplayID, displays, cropRect, epoch, capturedExclusions) = stateLock.withLock {
            (activeDisplayID, cachedDisplays, activeCaptureRect, streamEpoch, snapshotSource?.exclusions)
        }
        guard let capturedExclusions else { return }
        if let requestedEpoch, requestedEpoch != epoch { return }
        if displays.count > 1 && switchToCursorDisplayIfNeeded(cursor: frontInfo.cursor) { return }
        let activeDesc = displays.first(where: { $0.displayId == currentDisplayID })
        let fullDisplayRect = activeDesc.flatMap { d -> CGRect? in
            guard d.rect.count >= 4 else { return nil }
            return CGRect(x: d.rect[0], y: d.rect[1], width: d.rect[2], height: d.rect[3])
        } ?? CGDisplayBounds(currentDisplayID)
        let displayRect = cropRect ?? fullDisplayRect
        let scale = activeDesc?.scale ?? displayBackingScale(displayID: currentDisplayID)

        let tier = request?.tier ?? .standard
        var diffBox: [Double]?
        guard let lumaGrid = FrameChangeDetector.sampleBGRA(
            pixelBuffer,
            gridWidth: diffDetector.gridWidth,
            gridHeight: diffDetector.gridHeight
        ) else { return }
        // A changed digit can fit between luma samples. While a label click
        // is pending only an exact comparison can suppress a live frame.
        let compareLabels = stateLock.withLock { () -> (LabelAnchor, CGImage)? in
            guard request == nil, decision == .changedOnly, readingLabels,
                  let anchor = labelAnchor, let original = latestCGImage else { return nil }
            return (anchor, original)
        }
        let excludedOverlayRects = excludedOverlayRectsProvider?() ?? []
        var normalizedExcluded: [CGRect] = []
        if tier == .standard {
            normalizedExcluded = {
                guard displayRect.width > 0, displayRect.height > 0, !excludedOverlayRects.isEmpty else {
                    return []
                }
                return excludedOverlayRects.compactMap { r -> CGRect? in
                    let clipped = r.intersection(displayRect)
                    guard !clipped.isNull, clipped.width > 1, clipped.height > 1 else { return nil }
                    return CGRect(
                        x: (clipped.minX - displayRect.minX) / displayRect.width,
                        y: (clipped.minY - displayRect.minY) / displayRect.height,
                        width: clipped.width / displayRect.width,
                        height: clipped.height / displayRect.height
                    )
                }
            }()
            let previousGridBeforeEval = stateLock.withLock { lastEvaluatedStandardGrid }
            let diff = diffDetector.evaluate(lumaGrid: lumaGrid, ignoreNormalizedRects: normalizedExcluded,
                                             allowKeepalive: false)
            if diff.changed || decision == .send {
                stateLock.withLock { lastEvaluatedStandardGrid = lumaGrid }
            }
            if !diff.changed && decision != .send && compareLabels == nil {
                // A repeated sequence has no distinct JPEG to settle against.
                return
            }
            let currentFrameGen = stateLock.withLock { frameFence.currentSnapshot().frameGen }
            let axConfirmed = isIdleAXConfirmedUnchanged?(frontInfo.pid) ?? false
            let suppressedByIdleMask = stateLock.withLock {
                idleMotionMask.shouldSuppressIdleFrame(
                    enabled: enableIdlePersistentMotionFilter && compareLabels == nil,
                    previousGrid: previousGridBeforeEval,
                    currentGrid: lumaGrid,
                    isIdleBranch: decision == .changedOnly,
                    isExplicitRequest: request != nil,
                    displayID: currentDisplayID,
                    frameGen: currentFrameGen,
                    ownerPID: frontInfo.pid,
                    axConfirmedUnchanged: axConfirmed,
                    menuBarExcludedRows: diffDetector.menuBarExcludedRows,
                    ignoreNormalizedRects: normalizedExcluded
                )
            }
            if suppressedByIdleMask {
                return
            }
            diffBox = diff.diffBox
        }

        let width = CVPixelBufferGetWidth(pixelBuffer)
        let height = CVPixelBufferGetHeight(pixelBuffer)
        guard width > 0, height > 0 else { return }

        if cropRect != nil, request == nil {
            let refresh = stateLock.withLock { () -> StillFrameRequest? in
                guard isRunning, self.stream === stream, streamEpoch == epoch, let owner = activeTargetAppPID else { return nil }
                return postActionFrames.backgroundRefresh(at: SkydiveProtocolConstants.monotonicNowMs(), owner: owner)
            }
            if let refresh { captureStill(refresh) }
            return
        }
        #if SKYDIVE_VOICE_LAB
        let rasterStarted = SkydiveProtocolConstants.monotonicNowMs()
        #endif
        let purpose = RedactionUse.frame(at: hasCaptureTime ? captureMonoMs : nil, request: request)
        guard let masks = redaction(for: frontInfo.pid, use: purpose) else { return }
        let quality = Self.jpegQuality(tier)
        guard let original = frameImage(pixelBuffer),
              let rawImage = CaptureRedaction.masking(original, in: displayRect,
                                                       fields: masks.fields) else { return }

        // B1: Optional one-shot in-memory red crosshair on post-action VLM JPEG copy
        // (never shown on desktop, never baked into `latestCGImage` used by OCR/inspect).
        var pointerMarkerPixels: [Int]?
        let imageForJPEG: CGImage
        if request?.labelArea == nil,
           let markerPt = consumePendingPointerMarkerForFrame(
               captureMonoMs: captureMonoMs,
               displayRect: displayRect,
               imageWidth: rawImage.width,
               imageHeight: rawImage.height
           ),
           let marked = PointerCrosshairRenderer.composite(onto: rawImage, point: markerPt) {
            imageForJPEG = marked
            pointerMarkerPixels = [Int(markerPt.x.rounded()), Int(markerPt.y.rounded())]
        } else {
            imageForJPEG = rawImage
        }
        let publishedImage = imageForJPEG
        #if SKYDIVE_VOICE_LAB
        let encodingStarted = SkydiveProtocolConstants.monotonicNowMs()
        #endif
        guard let jpegData = Self.encodeJPEG(cgImage: publishedImage, quality: quality),
              jpegData.count <= SkydiveProtocolConstants.maxScreenFrameBytes else {
            return
        }
        let lumaGrid64x36B64 = LumaGrid64x36.extract(from: publishedImage)?.base64EncodedString()
        #if SKYDIVE_VOICE_LAB
        let encodingFinished = SkydiveProtocolConstants.monotonicNowMs()
        #endif
        let encoded = (data: jpegData, image: rawImage)

        // The first live image can win the race against the fallback still.
        // Read it in place rather than capturing the same screen twice.
        let area = request == nil ? stateLock.withLock {
            postActionFrames.liveLabelArea(at: captureMonoMs, pid: frontInfo.pid)
        } : request?.labelArea
        if let (anchor, original) = compareLabels,
           anchor.unchanged(from: original, to: encoded.image, at: captureMonoMs,
                            display: displayRect, displayID: currentDisplayID, pid: frontInfo.pid) {
            return
        }
        var labels: VisualLabels?
        var labelKey: LabelFingerprint?
        if let area {
            guard stateLock.withLock({ captureMode == .drive }) else { return }
            let prepared = stateLock.withLock {
                defer {
                    preparationID = nil
                    preparedLabels = nil
                }
                return preparedLabels
            }
            if let pid = frontInfo.pid {
                labelKey = LabelFingerprint(encoded.image, displayID: currentDisplayID, pid: pid, display: displayRect, area: area)
            }
            let frontPID = frontInfo.pid
            var key: PreparedLabels.Key?
            if prepared != nil, let pid = frontPID, let surface = labelKey {
                key = recognitionKey(surface, pid: pid, displayID: currentDisplayID, area: area)
                if key?.scale != scale { key = nil }
            }
            let checker = axActionableChecker
            let cached = prepared?.matching(key, nowMs: SkydiveProtocolConstants.monotonicNowMs())
            labels = VisualLabels.read(
                encoded.image, display: displayRect, area: area, prepared: cached,
                excludedWindowRects: excludedOverlayRectsProvider?() ?? [],
                axActionableChecker: (checker != nil && frontPID != nil) ? { pt, box in checker!(frontPID!, pt, box) } : nil
            )
            // A text pass can outlast a focus or permission change.
            let front = readFrontmostAndCursor()
            guard front.pid == frontInfo.pid, captureAllowed(frontBundle: front.bundleID),
                  PermissionsManager.cachedScreenCaptureAccess() else { return }
        }
        guard masks.valid() else { return }
        guard privacyPolicy.evaluate(frontmostBundleID: frontInfo.bundleID) == .allowed else {
            _ = captureAllowed(frontBundle: frontInfo.bundleID)
            return
        }
        let observedWindow = beforeCapture.flatMap { before -> ObservedInputWindow? in
            if cropRect != nil { return observeBackgroundWindow() }
            guard frontInfo.pid == before.pid, frontInfo.bundleID == before.bundleID else { return nil }
            return ObservedInputWindow.read(pid: before.pid, bundleID: before.bundleID, access: currentWindowAccess)
        }
        let stableWindow = checkingOpen && beforeCapture == observedWindow ? observedWindow?.id : nil
        if checkingOpen {
            openFrameLog.debug("Window sample before=\(beforeCapture != nil) after=\(observedWindow != nil) stable=\(stableWindow != nil)")
        }
        var capturedWindowID: CGWindowID?
        let publication = stateLock.withLock {
            () -> (DisplayFrameSnapshot, UInt32, UInt64?, String?, ActionFrameBaseline?, ActionFrameBaseline?)? in
            if let window = postActionFrames.verification?.requiredOpenWindow {
                // Do not consume the binding on an unstable first sample.
                guard stableWindow == window else { return nil }
            }
            guard isRunning, self.stream === stream, let source = snapshotSource, lastSuppressedReason == nil,
                  composerGate.accepts(captureMonoMs), streamEpoch == epoch,
                  postActionFrames.publish(at: captureMonoMs, request: request) else { return nil }
            let (fenceSnap, _) = frameFence.recordFrame(
                displayID: currentDisplayID,
                displayRect: displayRect,
                frameWidth: width,
                frameHeight: height,
                scale: scale
            )
            latestCGImage = encoded.image
            if let labels, !labels.entries.isEmpty, let pid = frontInfo.pid {
                labelAnchor = LabelAnchor(atMs: captureMonoMs, pixels: labels.pixels, display: displayRect,
                                          displayID: currentDisplayID, pid: pid)
            } else {
                labelAnchor = nil
            }
            latestSnapshot = fenceSnap
            targetUnavailable = false
            if let pid = activeTargetAppPID ?? frontInfo.pid,
               let bundle = activeTargetAppBundleID ?? frontInfo.bundleID {
                latestTarget = .init(bundleID: bundle, pid: pid, background: activeTargetAppPID != nil,
                                     windowAccess: source.windowAccess)
            } else {
                latestTarget = nil
            }
            frameSeq = nextMediaSeqLocked()
            if activeTargetAppPID != nil {
                capturedWindowID = frameFence.recordBackground(observedWindow, seq: UInt64(frameSeq), beforeCapture: beforeCapture)
            }
            var verification: ActionFrameBaseline?
            if tier == .standard {
                latestStandard = ActionFrameBaseline(cmdID: "", seq: UInt64(frameSeq), snapshot: fenceSnap,
                                                     pid: latestTarget?.pid, grid: lumaGrid, epoch: streamEpoch)
                verification = postActionFrames.takeVerification(seq: UInt64(frameSeq))
            }
            clicks.publish(seq: UInt64(frameSeq), rect: displayRect, grid: lumaGrid, labelArea: area, labelKey: labelKey)
            let peek = pendingPeek?.id == currentDisplayID ? pendingPeek?.request : nil
            if peek != nil { pendingPeek = nil }
            return (fenceSnap, frameSeq, clicks.replaced, peek, verification, latestStandard)
        }
        guard let (fenceSnap, seq, replaced, peek, verification, observed) = publication else { return }

        let displayJSON: [JSONValue] = displays.map { d in
            .object([
                "display_id": .int(Int64(d.displayId)),
                "rect": .array(d.rect.map { .double($0) }),
                "scale": .double(d.scale),
                "is_active": .bool(d.displayId == currentDisplayID),
            ])
        }

        let tiles = TileBudgetScaler.tileCount(width: publishedImage.width, height: publishedImage.height)
        let sourcePixelW = max(publishedImage.width, Int((Double(displayRect.width) * scale).rounded()))
        let sourcePixelH = max(publishedImage.height, Int((Double(displayRect.height) * scale).rounded()))
        var meta: [String: JSONValue] = [
            "seq": .int(Int64(seq)),
            "frame_gen": .int(Int64(fenceSnap.frameGen)),
            "display_id": .int(Int64(currentDisplayID)),
            "width": .int(Int64(publishedImage.width)),
            "height": .int(Int64(publishedImage.height)),
            "source_width": .int(Int64(sourcePixelW)),
            "source_height": .int(Int64(sourcePixelH)),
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
            "capture_monotonic_ms": .double(captureMonoMs),
            "capture_ntp_ms": .double(captureNtpMs),
            "tile_budget_tier": .string(tier.rawValue),
            "tile_count": .int(Int64(tiles)),
        ]
        if displays.count > 1 {
            let otherWindows = visibleOtherDisplayWindows(excluding: currentDisplayID, displays: displays)
            if !otherWindows.isEmpty {
                meta["other_display_windows"] = .array(otherWindows)
            }
        }
        if let verification, let observed {
            if verification.requiredOpenWindow != nil {
                if verification.verifiesOpen(on: observed, before: beforeCapture, after: observedWindow) {
                    meta["verification_cmd_id"] = .string(verification.cmdID)
                    capturedWindowID = verification.requiredOpenWindow
                    openFrameLog.debug("Bound still to verified open window")
                }
            } else if let unchanged = verification.unchanged(on: observed, using: diffDetector, ignoring: normalizedExcluded) {
                meta["verification_cmd_id"] = .string(verification.cmdID)
                meta["screen_unchanged_after_action"] = .bool(unchanged)
            }
        }
        capturedExclusions.stamp(&meta)
        if let replaced { meta["replaced_surface_seq"] = .int(Int64(replaced)) }
        meta["can_read_labels"] = .bool(true)
        meta["can_verify_choice"] = .bool(true)
        if let labels { meta["visual_labels"] = .array(labels.entries) }
        if case .inspect(let id, _, _) = request {
            meta["request_id"] = .string(id)
        }
        if let peek { meta["request_id"] = .string(peek) }
        if let target = observationTarget(for: seq) {
            meta["capture_pid"] = .int(Int64(target.pid))
            meta["capture_bundle_id"] = .string(target.bundleID)
            // A newer frame can overtake the open receipt. Report its own
            // window even after settlement, never a cached launch target.
            if target.background || verification?.requiredOpenWindow != nil {
                if let capturedWindowID { meta["capture_window_id"] = .int(Int64(capturedWindowID)) }
            } else if tier == .standard,
                      let visible = SharedPointer.windows().first(where: { $0.owner == target.pid && $0.layer == 0 }),
                      displayRect.intersects(visible.bounds), target.windowAccess.permits(pid: target.pid, windowID: visible.id) {
                meta["capture_window_id"] = .int(Int64(visible.id))
            }
        }
        if let bundleID = frontInfo.bundleID {
            meta["frontmost_bundle_id"] = .string(bundleID)
        }
        if let appName = frontInfo.appName {
            meta["frontmost_app"] = .string(appName)
        }
        if let diffBox {
            meta["diff_box"] = .array(diffBox.map { .double($0) })
        }
        if let marker = pointerMarkerPixels, marker.count == 2 {
            meta["last_pointer_marker"] = .array([.int(Int64(marker[0])), .int(Int64(marker[1]))])
        }
        if let lumaGrid64x36B64 {
            meta["luma_grid_64x36_b64"] = .string(lumaGrid64x36B64)
        }
        if stateLock.withLock({ visionShmStagingEnabled }),
           let shmDesc = visionShmRing.stage(
               jpegData: jpegData,
               width: publishedImage.width,
               height: publishedImage.height
           ) {
            meta["vision_shm"] = shmDesc.toJSONValue()
        }

        // AX may block. Never hold the publication gate during a document read.
        if let command = verifiedPageCommand?(meta) {
            meta["verified_page_cmd_id"] = .string(command)
        }
        roiPublishGate.withLock {
            guard stateLock.withLock({
                self.stream === stream && snapshotSource != nil && latestSnapshot != nil && frameSeq == seq &&
                    streamEpoch == epoch && composerGate.accepts(captureMonoMs) && lastSuppressedReason == nil
            }) else { return }
            #if SKYDIVE_VOICE_LAB
            // ScreenCaptureKit scales at the source. For a stream sample
            // the first interval includes display age, not request latency.
            meta["lab_frame_ms"] = .array([
                .double(receivedAt - captureMonoMs),
                .double(rasterStarted - receivedAt),
                .double(encodingStarted - rasterStarted),
                .double(encodingFinished - encodingStarted),
                .double(SkydiveProtocolConstants.monotonicNowMs() - encodingFinished),
            ])
            meta["lab_still"] = .bool(requestedAt != nil)
            #endif
            onFrameReady?(jpegData, meta, seq)
            onLumaGridSampled?(lumaGrid, UInt64(seq), captureMonoMs)
        }
    }

    private func backgroundWindows(for target: BackgroundCaptureTarget) -> [CGRect] {
        guard let pid = target.pid,
              let app = NSRunningApplication(processIdentifier: pid), !app.isTerminated,
              let bundle = app.bundleIdentifier, target.matches(pid: pid, bundleID: bundle),
              let info = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements],
                                                   kCGNullWindowID) as? [[String: Any]] else { return [] }
        let ids = stateLock.withLock { exclusions.ids }
        return target.visibleWindowRects(in: info.filter {
            guard let id = ($0[kCGWindowNumber as String] as? NSNumber)?.uint32Value else { return false }
            return !ids.contains(id)
        })
    }

    private func updateCachedFrontmostApp(_ app: NSRunningApplication?) {
        let nowMs = SkydiveProtocolConstants.monotonicNowMs()
        let bundle = app?.bundleIdentifier
        let name = app?.localizedName
        let pid = app?.processIdentifier
        frontmostLock.withLock {
            cachedFrontmostApp = CachedFrontmostApp(
                bundleID: bundle,
                appName: name,
                pid: pid,
                updatedAtMs: nowMs,
                populated: true
            )
            frontmostRefreshInFlight = false
        }
    }

    private func refreshCachedFrontmostAppOnMain() {
        let app = NSWorkspace.shared.frontmostApplication
        updateCachedFrontmostApp(app)
    }

    package func seedCachedFrontmostAppForTesting(bundleID: String?, appName: String?, pid: pid_t?) {
        let nowMs = SkydiveProtocolConstants.monotonicNowMs()
        frontmostLock.withLock {
            cachedFrontmostApp = CachedFrontmostApp(
                bundleID: bundleID,
                appName: nameOrNil(appName),
                pid: pid,
                updatedAtMs: nowMs,
                populated: true
            )
            frontmostRefreshInFlight = false
        }
    }

    private func nameOrNil(_ raw: String?) -> String? {
        guard let trimmed = raw?.trimmingCharacters(in: .whitespacesAndNewlines), !trimmed.isEmpty else {
            return nil
        }
        return trimmed
    }

    package func readFrontmostAndCursorForTesting() -> (bundleID: String?, appName: String?, pid: pid_t?, cursor: CGPoint) {
        readFrontmostAndCursor()
    }

    private func readFrontmostAndCursor(live: Bool = false) -> (bundleID: String?, appName: String?, pid: pid_t?, cursor: CGPoint) {
        let cursor = CGEvent(source: nil)?.location ?? .zero
        if live || Thread.isMainThread {
            let app = NSWorkspace.shared.frontmostApplication
            if Thread.isMainThread { updateCachedFrontmostApp(app) }
            return (app?.bundleIdentifier, app?.localizedName, app?.processIdentifier, cursor)
        }
        let nowMs = SkydiveProtocolConstants.monotonicNowMs()
        let (snapshot, needsAsyncRefresh) = frontmostLock.withLock { () -> (CachedFrontmostApp, Bool) in
            let stale = !cachedFrontmostApp.populated || (nowMs - cachedFrontmostApp.updatedAtMs) > 250.0
            let shouldSchedule = stale && !frontmostRefreshInFlight
            if shouldSchedule {
                frontmostRefreshInFlight = true
            }
            return (cachedFrontmostApp, shouldSchedule)
        }
        if needsAsyncRefresh {
            DispatchQueue.main.async { [weak self] in
                self?.refreshCachedFrontmostAppOnMain()
            }
        }
        return (snapshot.bundleID, snapshot.appName, snapshot.pid, cursor)
    }

    private func visibleOtherDisplayWindows(
        excluding activeDisplayID: CGDirectDisplayID,
        displays: [DisplayDescriptor]
    ) -> [JSONValue] {
        guard displays.count > 1,
              let list = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] else {
            return []
        }
        let ownPID = getpid()
        let allowedDisplayIDs = Set(displays.map(\.displayId)).subtracting([activeDisplayID])
        var seen = Set<String>()
        var out: [JSONValue] = []
        for entry in list {
            guard out.count < 6 else { break }
            guard (entry[kCGWindowLayer as String] as? Int ?? -1) == 0,
                  let pid = (entry[kCGWindowOwnerPID as String] as? NSNumber)?.int32Value,
                  pid > 0, pid != ownPID,
                  let appName = (entry[kCGWindowOwnerName as String] as? String)?
                    .trimmingCharacters(in: .whitespacesAndNewlines),
                  !appName.isEmpty,
                  !privacyPolicy.isProtectedAppName(appName),
                  let bounds = entry[kCGWindowBounds as String] as? [String: Any],
                  let rect = CGRect(dictionaryRepresentation: bounds as CFDictionary),
                  rect.width >= 120, rect.height >= 80 else {
                continue
            }
            if let running = NSRunningApplication(processIdentifier: pid),
               let bundle = running.bundleIdentifier,
               privacyPolicy.isProtectedBundleID(bundle) {
                continue
            }
            let center = CGPoint(x: rect.midX, y: rect.midY)
            guard let displayID = displayIDForPoint(center),
                  allowedDisplayIDs.contains(displayID) else {
                continue
            }
            let dedupeKey = "\(displayID)|\(appName.lowercased())"
            guard seen.insert(dedupeKey).inserted else { continue }
            var obj: [String: JSONValue] = [
                "display_id": .int(Int64(displayID)),
                "app": .string(String(appName.prefix(48))),
            ]
            if let rawTitle = (entry[kCGWindowName as String] as? String)?
                .trimmingCharacters(in: .whitespacesAndNewlines),
               !rawTitle.isEmpty {
                obj["title"] = .string(String(rawTitle.prefix(64)))
            }
            out.append(.object(obj))
        }
        return out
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

    package static func encodeJPEG(cgImage: CGImage, quality: Double) -> Data? {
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
        return mutableData as Data
    }

    private func frameImage(_ pixelBuffer: CVPixelBuffer) -> CGImage? {
        let image = CIImage(cvPixelBuffer: pixelBuffer)
        return ciContext.createCGImage(image, from: image.extent, format: .RGBA8, colorSpace: CGColorSpaceCreateDeviceRGB())
    }

    private func encodeJPEGAndImage(pixelBuffer: CVPixelBuffer, quality: Double) -> (data: Data, image: CGImage)? {
        guard let cgImage = frameImage(pixelBuffer),
              let data = Self.encodeJPEG(cgImage: cgImage, quality: quality) else { return nil }
        return (data, cgImage)
    }
}

private extension NSLock {
    func withLock<T>(_ body: () -> T) -> T {
        lock()
        defer { unlock() }
        return body()
    }
}
