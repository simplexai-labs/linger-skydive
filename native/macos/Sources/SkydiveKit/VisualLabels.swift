import CoreGraphics
import CryptoKit
import Foundation
import Vision

/// On-demand, local-only text boxes inside the selected drawing surface.
struct VisualLabels {
    var entries: [JSONValue] = []
    var pixels = CGRect.null

    static func crop(_ image: CGImage, display: CGRect, area: CGRect) -> CGRect? {
        guard display.width > 0, display.height > 0, area.width > 0, area.height > 0,
              display.contains(area) else { return nil }
        let sx = CGFloat(image.width) / display.width
        let sy = CGFloat(image.height) / display.height
        let rect = CGRect(x: (area.minX - display.minX) * sx, y: (area.minY - display.minY) * sy,
                          width: area.width * sx, height: area.height * sy).integral
        guard CGRect(x: 0, y: 0, width: image.width, height: image.height).contains(rect) else { return nil }
        return rect
    }

    /// Reads local-only OCR labels inside `area`, masking out any hit overlapping
    /// `excludedWindowRects` (our own overlay windows per P0.1) and optionally annotating
    /// `ax_actionable` via `axActionableChecker` (per P0.6).
    static func read(
        _ image: CGImage,
        display: CGRect,
        area: CGRect,
        excludedWindowRects: [CGRect] = [],
        axActionableChecker: ((CGPoint, CGRect) -> Bool)? = nil
    ) -> Self {
        guard let crop = crop(image, display: display, area: area),
              let pixels = image.cropping(to: crop) else { return Self() }
        let sx = CGFloat(image.width) / display.width
        let sy = CGFloat(image.height) / display.height
        let request = VNRecognizeTextRequest()
        request.recognitionLevel = .accurate
        request.automaticallyDetectsLanguage = true
        request.usesLanguageCorrection = true
        request.minimumTextHeight = 0.012
        do {
            try VNImageRequestHandler(cgImage: pixels).perform([request])
        } catch {
            return Self()
        }
        guard let items = request.results, items.count <= 80 else { return Self() }
        var labels = Self()
        var margin: CGFloat = 0
        for observation in items {
            guard let result = observation.topCandidates(1).first,
                  result.confidence >= 0.9, !result.string.isEmpty, result.string.utf8.count <= 160 else { continue }
            let box = observation.boundingBox
            let rect = CGRect(
                x: display.minX + (crop.minX + box.minX * crop.width) / sx,
                y: display.minY + (crop.minY + (1 - box.maxY) * crop.height) / sy,
                width: box.width * crop.width / sx, height: box.height * crop.height / sy
            )
            guard area.contains(rect), rect.width > 0, rect.height > 0 else { continue }
            if Self.overlapsExcludedWindows(rect, excludedWindowRects: excludedWindowRects) {
                continue
            }
            let pixelBox = CGRect(x: (rect.minX - display.minX) * sx, y: (rect.minY - display.minY) * sy,
                                  width: rect.width * sx, height: rect.height * sy)
            labels.pixels = labels.pixels.union(pixelBox)
            margin = max(margin, pixelBox.height * 2)
            var entry: [String: JSONValue] = [
                "text": .string(result.string),
                "bounds": .array([rect.minX, rect.minY, rect.width, rect.height].map { .double(Double($0)) }),
            ]
            if let checker = axActionableChecker {
                let center = CGPoint(x: rect.midX, y: rect.midY)
                entry["ax_actionable"] = .bool(checker(center, rect))
            }
            labels.entries.append(.object(entry))
        }
        labels.pixels = labels.pixels.insetBy(dx: -margin, dy: -margin).integral.intersection(crop)
        return labels
    }

    /// Returns true if an OCR text box overlaps any of our own overlay windows (P0.1).
    static func overlapsExcludedWindows(_ rect: CGRect, excludedWindowRects: [CGRect]) -> Bool {
        for excluded in excludedWindowRects where excluded.width > 0 && excluded.height > 0 {
            if rect.intersects(excluded.insetBy(dx: -2.0, dy: -2.0)) {
                return true
            }
        }
        return false
    }
}

/// Identity of the complete, cursor-free drawing surface. Keep no screenshot
/// from preparation. A later explicit read must capture and match every row.
struct LabelFingerprint: Equatable {
    private let displayID: CGDirectDisplayID
    private let pid: pid_t
    private let display: CGRect
    private let area: CGRect
    private let width: Int
    private let height: Int
    private let format: CGBitmapInfo
    private let digest: SHA256.Digest

    init?(_ image: CGImage, displayID: CGDirectDisplayID, pid: pid_t, display: CGRect, area: CGRect) {
        guard image.bitsPerPixel == 32, image.bitsPerComponent == 8,
              let rect = VisualLabels.crop(image, display: display, area: area),
              image.bytesPerRow >= image.width * 4,
              let data = image.dataProvider?.data, CFDataGetLength(data) >= image.bytesPerRow * image.height,
              let bytes = CFDataGetBytePtr(data) else { return nil }
        self.displayID = displayID
        self.pid = pid
        self.display = display
        self.area = area
        width = image.width
        height = image.height
        format = image.bitmapInfo
        var hash = SHA256()
        for row in Int(rect.minY)..<Int(rect.maxY) {
            let start = row * image.bytesPerRow + Int(rect.minX) * 4
            hash.update(bufferPointer: UnsafeRawBufferPointer(start: bytes.advanced(by: start), count: Int(rect.width) * 4))
        }
        digest = hash.finalize()
    }
}

/// A short-lived read must not be displaced by unrelated desktop animations.
/// Compare the complete text region including gaps and margins, byte for byte.
struct LabelAnchor {
    let atMs: Double
    let pixels: CGRect
    let display: CGRect
    let displayID: CGDirectDisplayID
    let pid: pid_t

    func unchanged(from original: CGImage, to image: CGImage, at ms: Double, display: CGRect,
                   displayID: CGDirectDisplayID, pid: pid_t?) -> Bool {
        guard ms >= atMs, ms - atMs < 300, pid == self.pid, displayID == self.displayID, display == self.display,
              !pixels.isEmpty, CGRect(x: 0, y: 0, width: image.width, height: image.height).contains(pixels),
              original.width == image.width, original.height == image.height,
              original.bitsPerPixel == 32, image.bitsPerPixel == 32, original.bitmapInfo == image.bitmapInfo,
              original.bytesPerRow == image.bytesPerRow, image.bytesPerRow >= image.width * 4,
              let a = original.dataProvider?.data as Data?, let b = image.dataProvider?.data as Data?,
              a.count >= image.height * image.bytesPerRow, a.count == b.count else { return false }
        let length = Int(pixels.width) * 4
        for row in Int(pixels.minY)..<Int(pixels.maxY) {
            let start = row * image.bytesPerRow + Int(pixels.minX) * 4
            let range = start..<(start + length)
            if a[range] != b[range] { return false }
        }
        return true
    }
}
