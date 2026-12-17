import CoreGraphics
import Foundation
import Vision

/// On-demand, local-only text boxes inside the selected drawing surface.
struct VisualLabels {
    var entries: [JSONValue] = []
    var pixels = CGRect.null

    static func read(_ image: CGImage, display: CGRect, area: CGRect) -> Self {
        guard display.width > 0, display.height > 0, area.width > 0, area.height > 0,
              display.contains(area) else { return Self() }
        let sx = CGFloat(image.width) / display.width
        let sy = CGFloat(image.height) / display.height
        let crop = CGRect(x: (area.minX - display.minX) * sx, y: (area.minY - display.minY) * sy,
                          width: area.width * sx, height: area.height * sy).integral
        guard let pixels = image.cropping(to: crop) else { return Self() }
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
            let pixelBox = CGRect(x: (rect.minX - display.minX) * sx, y: (rect.minY - display.minY) * sy,
                                  width: rect.width * sx, height: rect.height * sy)
            labels.pixels = labels.pixels.union(pixelBox)
            margin = max(margin, pixelBox.height * 2)
            labels.entries.append(.object([
                "text": .string(result.string),
                "bounds": .array([rect.minX, rect.minY, rect.width, rect.height].map { .double(Double($0)) })
            ]))
        }
        labels.pixels = labels.pixels.insetBy(dx: -margin, dy: -margin).integral.intersection(crop)
        return labels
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
