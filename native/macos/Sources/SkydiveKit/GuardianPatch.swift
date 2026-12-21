import CoreGraphics
import CoreVideo
import CryptoKit
import Foundation

/// A permit keeps identity and digests only. No screenshot or luma grid survives the read.
struct GuardianPatch: Equatable, Sendable {
    let targetPatchHash: UInt64
    private let pixels: SHA256.Digest
    private let target: Target?
    private var windowPixels: SHA256.Digest?

    // A pass-through overlay can hide a repaint of the window receiving the
    // click. Bind both the composited display and the window under the pointer.
    func bindingWindow(_ raw: Self) -> Self? {
        guard let target, target == raw.target, raw.windowPixels == nil else { return nil }
        var result = self
        if !target.overlays.isEmpty { result.windowPixels = raw.pixels }
        return result
    }

    private struct Overlay: Equatable, Sendable {
        let owner: pid_t
        let id: CGWindowID
        let layer: Int
        let alpha: Double
    }

    private struct Target: Equatable, Sendable {
        let overlays: [Overlay]
        let point: CGPoint
        let pid: pid_t
        let window: CGWindowID
        let bounds: CGRect
        let display: DisplayFrameSnapshot
        let filter: UUID
    }

    private init(luma: [UInt8], pixels: SHA256.Digest, target: Target?) {
        targetPatchHash = SHA256.hash(data: Data(luma)).prefix(8).reduce(UInt64(0)) { ($0 << 8) | UInt64($1) }
        self.pixels = pixels
        self.target = target
    }

    // A synthetic grid cannot match an approval bound to a real desktop.
    init?(luma: [UInt8]) {
        guard luma.count == 16 * 16 else { return nil }
        self.init(luma: luma, pixels: SHA256.hash(data: Data(luma)), target: nil)
    }

    func matches(_ other: Self) -> Bool {
        // Zero Hamming tolerance for approvals. A one-pixel edit can change
        // the action yet disappear in the grid average, as can a color swap.
        (targetPatchHash ^ other.targetPatchHash).nonzeroBitCount == 0 &&
            target == other.target && pixels == other.pixels &&
            (target?.overlays.isEmpty != false || windowPixels != nil) && windowPixels == other.windowPixels
    }

    /// One native-resolution capture covers both ends of a drag. Only the
    /// 32-point squares are read, even if the bounding box spans other UI.
    struct Capture: Equatable, Sendable {
        let source: CGRect
        let width: Int
        let height: Int
        private let targets: [Target]
        private let scale: Int

        var needsWindowProof: Bool { targets.contains { !$0.overlays.isEmpty } }

        func permitsWindow(id: CGWindowID, owner: pid_t, bounds: CGRect) -> Bool {
            targets.contains { $0.window == id && $0.pid == owner && $0.bounds == bounds }
        }

        var windowIDs: Set<CGWindowID> { Set(targets.map(\.window)) }

        init?(points: [CGPoint], pid: pid_t, display: DisplayFrameSnapshot, access: AXWindowAccess,
              windows: [[String: Any]], secure: [CGRect], overlays: [CGRect],
              passThroughPanels: Set<CGWindowID> = [], hitWindows: [CGWindowID]? = nil, dockPID: pid_t? = nil) {
            guard hitWindows == nil || hitWindows?.count == points.count,
                  (1...2).contains(points.count), access.allowsProcess(pid),
                  display.frameGen > 0, display.displayID != 0,
                  display.scale == 1 || display.scale == 2 else { return nil }
            var result: [Target] = []
            var region = CGRect.null
            let visible = windows.filter { info in
                guard (info[kCGWindowOwnerPID as String] as? NSNumber)?.int32Value == getpid(),
                      let id = (info[kCGWindowNumber as String] as? NSNumber)?.uint32Value else { return true }
                return !passThroughPanels.contains(id)
            }
            for (index, point) in points.enumerated() {
                guard point.x.isFinite, point.y.isFinite else { return nil }
                // Cover fractional points conservatively when checking edges and occlusion.
                let area = CGRect(x: point.x - 16, y: point.y - 16, width: 32, height: 32).integral
                let hit = hitWindows?[index]
                var layers = [Overlay]()
                var above = true
                var transmission = 1.0
                // The Dock and full-display overlays can cover the screen in
                // window metadata without taking a hit. Only skip those exact
                // bounds after AppKit attests all five hit points. Keep them
                // in the filtered screenshot and bind their identity as well.
                let candidates = visible.filter { item in
                    guard let hit, hit > 0, above,
                          let id = (item[kCGWindowNumber as String] as? NSNumber)?.uint32Value else { return true }
                    if id == hit { above = false; return true }
                    guard let owner = (item[kCGWindowOwnerPID as String] as? NSNumber)?.int32Value,
                          owner > 0, owner != pid, owner != getpid(), access.permits(pid: owner, windowID: id),
                          let layer = item[kCGWindowLayer as String] as? Int, layer >= 20,
                          let alpha = (item[kCGWindowAlpha as String] as? NSNumber)?.doubleValue,
                          (0...1).contains(alpha),
                          let bounds = item[kCGWindowBounds as String] as? NSDictionary,
                          CGRect(dictionaryRepresentation: bounds) == display.displayRect else { return true }
                    // Only the system Dock may report an opaque display-sized
                    // surface. Bound the combined opacity of all other layers.
                    if owner != dockPID || layer != 20 {
                        transmission *= 1 - alpha
                        guard transmission >= 0.5 else { return true }
                    }
                    layers.append(Overlay(owner: owner, id: id, layer: layer, alpha: alpha))
                    return false
                }
                guard transmission >= 0.5, display.displayRect.contains(area),
                      !secure.contains(where: { $0.insetBy(dx: -4, dy: -4).intersects(area) }),
                      !overlays.contains(where: { $0.intersects(area) }),
                      !access.containsExcludedPoint(point, windows: windows),
                      let id = PreparedLabels.window(in: candidates, pid: pid, area: area, access: access),
                      hit == nil || hit == id,
                      let window = visible.first(where: {
                          ($0[kCGWindowNumber as String] as? NSNumber)?.uint32Value == id
                      }),
                      (window[kCGWindowAlpha as String] as? NSNumber)?.doubleValue == 1,
                      let sharing = window[kCGWindowSharingState as String] as? NSNumber, sharing.intValue > 0,
                      let bounds = window[kCGWindowBounds as String] as? NSDictionary,
                      let rect = CGRect(dictionaryRepresentation: bounds) else { return nil }
                result.append(Target(overlays: layers, point: point, pid: pid, window: id, bounds: rect,
                                     display: display, filter: access.generation))
                region = region.union(area)
            }
            guard let width = Int(exactly: region.width * display.scale), width > 0,
                  let height = Int(exactly: region.height * display.scale), height > 0 else { return nil }
            self.width = width
            self.height = height
            source = region
            targets = result
            scale = Int(display.scale)
        }

        func read(_ buffer: CVPixelBuffer) -> [GuardianPatch]? {
            guard CVPixelBufferGetPixelFormatType(buffer) == kCVPixelFormatType_32BGRA,
                  CVPixelBufferGetWidth(buffer) == width, CVPixelBufferGetHeight(buffer) == height,
                  CVPixelBufferLockBaseAddress(buffer, .readOnly) == kCVReturnSuccess else { return nil }
            defer { CVPixelBufferUnlockBaseAddress(buffer, .readOnly) }
            let stride = CVPixelBufferGetBytesPerRow(buffer)
            guard stride / 4 >= width, CVPixelBufferGetDataSize(buffer) / stride >= height,
                  let bytes = CVPixelBufferGetBaseAddress(buffer)?.assumingMemoryBound(to: UInt8.self) else { return nil }
            let edge = 32 * scale, cell = 2 * scale
            var result: [GuardianPatch] = []
            for target in targets {
                let left = Int(((target.point.x - source.minX - 16) * CGFloat(scale)).rounded())
                let top = Int(((target.point.y - source.minY - 16) * CGFloat(scale)).rounded())
                guard left >= 0, top >= 0, left <= width - edge, top <= height - edge else { return nil }
                var sums = [Int](repeating: 0, count: 16 * 16)
                var digest = SHA256()
                for y in 0..<edge {
                    let row = bytes.advanced(by: (top + y) * stride + left * 4)
                    digest.update(bufferPointer: UnsafeRawBufferPointer(start: row, count: edge * 4))
                    for x in 0..<edge {
                        let pixel = row.advanced(by: x * 4)
                        guard pixel[3] == 255 else { return nil }
                        let luma = 77 * Int(pixel[2]) + 150 * Int(pixel[1]) + 29 * Int(pixel[0])
                        sums[(y / cell) * 16 + x / cell] += luma
                    }
                }
                let grid = sums.map { UInt8($0 / (256 * cell * cell)) }
                result.append(GuardianPatch(luma: grid, pixels: digest.finalize(), target: target))
            }
            return result
        }
    }
}
