import CoreGraphics
import CryptoKit
import Foundation
import Vision

/// The hit belongs to this capture only. No AX handle or text-field value
/// survives the native lookup, and no hit is stored in PreparedLabels.
public enum VisualLabelHit: Sendable {
    case text
    case unverifiedControl
    case control(pid: pid_t, AXElementEntry)
}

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

    struct Recognition {
        let text: String
        let box: CGRect
    }

    // The only reusable output is Vision text with normalized boxes.
    // Never cache hit tests, exclusions, image data or an execution binding.
    static func recognize(_ image: CGImage, display: CGRect, area: CGRect) -> [Recognition] {
        guard let crop = crop(image, display: display, area: area),
              let pixels = image.cropping(to: crop) else { return [] }
        let request = VNRecognizeTextRequest()
        request.recognitionLevel = .accurate
        request.automaticallyDetectsLanguage = true
        request.usesLanguageCorrection = true
        request.minimumTextHeight = 0.012
        do {
            try VNImageRequestHandler(cgImage: pixels).perform([request])
        } catch {
            return []
        }
        guard let items = request.results, items.count <= 80 else { return [] }
        return items.compactMap { observation in
            guard let result = observation.topCandidates(1).first,
                  result.confidence >= 0.9, !result.string.isEmpty,
                  result.string.utf8.count <= 160 else { return nil }
            return Recognition(text: result.string, box: observation.boundingBox)
        }
    }

    static func read(
        _ image: CGImage,
        display: CGRect,
        area: CGRect,
        prepared: [Recognition]? = nil,
        excludedWindowRects: [CGRect] = [],
        axActionableChecker: ((CGPoint, CGRect) -> VisualLabelHit)? = nil
    ) -> Self {
        guard let crop = crop(image, display: display, area: area) else { return Self() }
        let sx = CGFloat(image.width) / display.width
        let sy = CGFloat(image.height) / display.height
        var labels = Self()
        var margin: CGFloat = 0
        for observation in prepared ?? recognize(image, display: display, area: area) {
            let box = observation.box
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
                "text": .string(observation.text),
                "bounds": .array([rect.minX, rect.minY, rect.width, rect.height].map { .double(Double($0)) }),
            ]
            if let checker = axActionableChecker {
                let center = CGPoint(x: rect.midX, y: rect.midY)
                switch checker(center, rect) {
                case .text:
                    entry["ax_actionable"] = .bool(false)
                case .unverifiedControl:
                    // Retain the original hit bit. It grants no permission.
                    entry["ax_actionable"] = .bool(true)
                case let .control(pid, item):
                    entry["ax_actionable"] = .bool(true)
                    if let enabled = item.enabled, let isDefault = item.isDefault,
                       let isCancel = item.isCancel, let inDialog = item.inDialog,
                       let shortcut = item.shortcut {
                        var target: [String: JSONValue] = [
                            "pid": .int(Int64(pid)), "role": .string(item.role), "name": .string(item.name),
                            "bounds": .array(item.bounds.map { .double($0) }),
                            "actions": .array(item.actions.map { .string($0) }),
                            "enabled": .bool(enabled), "is_default": .bool(isDefault),
                            "is_cancel": .bool(isCancel), "in_dialog": .bool(inDialog),
                            "shortcut": .string(shortcut),
                        ]
                        if let id = item.axIdentifier, !id.isEmpty { target["ax_identifier"] = .string(id) }
                        entry["ax_target"] = .object(target)
                    }
                }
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

/// A single bounded, short-lived prefetch. Window identity is resolved
/// independently on the fresh frame; uncertainty always takes the cold path.
struct PreparedLabels {
    struct Key: Equatable {
        let surface: LabelFingerprint
        let window: CGWindowID
        let generation: UInt64
        let filter: UUID
        let scale: Double
    }

    let key: Key
    let observations: [VisualLabels.Recognition]
    let preparedAtMs: Double

    func matching(_ candidate: Key?, nowMs: Double) -> [VisualLabels.Recognition]? {
        guard nowMs >= preparedAtMs, nowMs - preparedAtMs <= 2_000, candidate == key else { return nil }
        return observations
    }

    static func window(in windows: [[String: Any]], pid: pid_t, area: CGRect, access: AXWindowAccess) -> CGWindowID? {
        for window in windows {
            guard let bounds = window[kCGWindowBounds as String] as? [String: Any],
                  let rect = CGRect(dictionaryRepresentation: bounds as CFDictionary) else { return nil }
            if !rect.intersects(area) { continue }
            // Reject overlapping windows, including same-app popovers.
            guard rect.contains(area), window[kCGWindowLayer as String] as? Int == 0,
                  (window[kCGWindowOwnerPID as String] as? NSNumber)?.int32Value == pid,
                  let id = (window[kCGWindowNumber as String] as? NSNumber)?.uint32Value, id != 0,
                  access.permits(pid: pid, windowID: id) else { return nil }
            return id
        }
        return nil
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
