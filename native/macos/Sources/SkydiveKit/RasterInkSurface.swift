import AppKit
import CoreGraphics
import CoreText
import QuartzCore

/// Retain transparent raster pixels only inside the stroke bounds. An eraser
/// clears those pixels in place, including when the source window has moved.
@available(macOS 14.0, *)
@MainActor
final class RasterInkSurface {
    private struct Pen {
        let color: NSColor
        let width: CGFloat
        init(_ color: NSColor, _ width: CGFloat) { self.color = color; self.width = width }
    }

    private static let pens: [String: Pen] = [
        "pen": Pen(.systemPurple, 3), "pen2": Pen(.systemBlue, 3),
        "pen3": Pen(.systemTeal, 4), "pen4": Pen(.systemGreen, 4),
        "pen5": Pen(.systemOrange, 4), "pen6": Pen(.systemRed, 4),
        "pen7": Pen(.labelColor, 2), "marker": Pen(.systemYellow, 18),
        "text1": Pen(.labelColor, 2),
    ]
    private let context: CGContext
    private let frame: CGRect
    private let points: [CGPoint]
    private let thickness: CGFloat
    private let start = CACurrentMediaTime()
    private let length: CGFloat
    private var distance: CGFloat = 0
    private var nextPoint = 1
    private var tip: CGPoint?
    let layer = CALayer()
    var byteCount: Int { context.bytesPerRow * context.height }
    private(set) var isComplete = false

    static func attributedLabel(_ text: String, color: NSColor) -> NSAttributedString {
        let label = NSMutableAttributedString(string: text, attributes: [
            .font: NSFont.systemFont(ofSize: 18, weight: .medium),
            .foregroundColor: color,
        ])
        let rtl = NSMutableParagraphStyle()
        rtl.baseWritingDirection = .rightToLeft
        // Reuse the paragraph direction for wrapped rows. Keep the original
        // character order so Core Text shapes mixed scripts and numbers.
        text.enumerateSubstrings(in: text.startIndex..<text.endIndex, options: .byParagraphs) {
            _, range, enclosing, _ in
            let paragraph = label.attributedSubstring(from: NSRange(range, in: text))
            guard paragraph.length > 0 else { return }
            let line = CTLineCreateWithAttributedString(paragraph as CFAttributedString)
            if CTLineGetTypographicBounds(line, nil, nil, nil) > 0,
               CTLineGetOffsetForStringIndex(line, paragraph.length, nil) <= 0 {
                label.addAttribute(.paragraphStyle, value: rtl, range: NSRange(enclosing, in: text))
            }
        }
        return label
    }

    init?(tool: String, points: [CGPoint], text: String?, color: NSColor?,
          clip: CGRect, backingScale: CGFloat) {
        guard let pen = Self.pens[tool], let first = points.first, points.count <= 256,
              points.allSatisfy({ $0.x.isFinite && $0.y.isFinite }) else { return nil }
        self.points = points
        thickness = pen.width
        length = zip(points, points.dropFirst()).reduce(CGFloat(0)) { acc, pair in
            acc + hypot(pair.1.x - pair.0.x, pair.1.y - pair.0.y)
        }
        let label: NSAttributedString?
        let region: CGRect
        if tool == "text1" {
            guard let text, !text.isEmpty else { return nil }
            let attributed = Self.attributedLabel(String(text.prefix(300)), color: color ?? pen.color)
            label = attributed
            let size = attributed.boundingRect(with: CGSize(width: 500, height: 360),
                                                options: [.usesLineFragmentOrigin, .usesFontLeading], context: nil)
            region = CGRect(x: first.x, y: first.y - ceil(size.height),
                            width: ceil(size.width) + 2, height: ceil(size.height) + 2)
        } else {
            label = nil
            let box = points.reduce(CGRect.null) { $0.union(CGRect(origin: $1, size: CGSize(width: 1, height: 1))) }
            region = box.insetBy(dx: -pen.width, dy: -pen.width)
        }
        let frame = region.intersection(clip).integral
        guard !frame.isEmpty, frame.width.isFinite, frame.height.isFinite,
              frame.width < 16384, frame.height < 16384 else { return nil }
        let scale = min(max(1, backingScale), sqrt(4_000_000 / (frame.width * frame.height)))
        guard let context = CGContext(data: nil, width: max(1, Int(ceil(frame.width * scale))),
                                      height: max(1, Int(ceil(frame.height * scale))),
                                      bitsPerComponent: 8, bytesPerRow: 0, space: CGColorSpaceCreateDeviceRGB(),
                                      bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue) else { return nil }
        self.context = context
        self.frame = frame
        context.scaleBy(x: scale, y: scale)
        context.translateBy(x: -frame.minX, y: -frame.minY)
        context.setLineCap(.round)
        context.setLineJoin(.round)
        context.setLineWidth(pen.width)
        context.setStrokeColor((color ?? pen.color).cgColor)
        context.setFillColor((color ?? pen.color).cgColor)
        layer.frame = frame
        layer.contentsScale = scale
        if tool == "marker" { layer.opacity = 0.44 }
        if let label {
            NSGraphicsContext.saveGraphicsState()
            NSGraphicsContext.current = NSGraphicsContext(cgContext: context, flipped: false)
            label.draw(with: region, options: [.usesLineFragmentOrigin, .usesFontLeading], context: nil)
            NSGraphicsContext.restoreGraphicsState()
            isComplete = true
            layer.contents = context.makeImage()
        } else {
            advance(to: start)
        }
    }

    func advance(to now: CFTimeInterval) {
        guard !isComplete, let first = points.first else { return }
        let travel = min(length, max(0, CGFloat(now - start)) * max(1100, length / 1.4))
        if tip == nil {
            let radius = thickness / 2
            context.fillEllipse(in: CGRect(x: first.x - radius, y: first.y - radius, width: thickness, height: thickness))
            tip = first
        } else if travel <= distance { return }

        // Draw only the new distance. Repainting the entire antialiased path on
        // every display refresh would darken its edges as the stroke grows.
        var current = tip ?? first
        var remaining = travel - distance
        context.beginPath()
        context.move(to: current)
        while nextPoint < points.count && remaining > 0 {
            let end = points[nextPoint]
            let d = hypot(end.x - current.x, end.y - current.y)
            if d > remaining {
                current = CGPoint(x: current.x + (end.x - current.x) * remaining / d,
                                  y: current.y + (end.y - current.y) * remaining / d)
                context.addLine(to: current)
                break
            }
            context.addLine(to: end)
            remaining -= d
            current = end
            nextPoint += 1
        }
        context.strokePath()
        tip = current
        distance = travel
        isComplete = travel >= length
        layer.contents = context.makeImage()
    }

    struct Fragment {
        let image: CGImage
        let bounds: CGRect
        let outline: [CGPoint] // Lasso points normalized inside the selected bitmap.
    }

    init?(fragment: Fragment, in destination: CGRect) {
        guard !destination.isEmpty, let context = CGContext(
            data: nil, width: fragment.image.width, height: fragment.image.height,
            bitsPerComponent: 8, bytesPerRow: 0, space: CGColorSpaceCreateDeviceRGB(),
            bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
        ) else { return nil }
        self.context = context
        frame = destination
        points = []
        thickness = 0
        length = 0
        isComplete = true
        context.scaleBy(x: CGFloat(context.width) / destination.width, y: CGFloat(context.height) / destination.height)
        context.translateBy(x: -destination.minX, y: -destination.minY)
        context.draw(fragment.image, in: destination)
        layer.frame = destination
        layer.contents = context.makeImage()
    }

    /// No screen capture or system pasteboard is involved. Only the visible
    /// raster layers belonging to the same window contribute pixels.
    static func select(points: [CGPoint], clip: CGRect, scale: CGFloat,
                       sources: [(RasterInkSurface, CGPoint)]) -> Fragment? {
        guard points.count >= 3, !sources.isEmpty else { return nil }
        let path = CGMutablePath()
        path.addLines(between: points)
        path.closeSubpath()
        let box = path.boundingBox.intersection(clip).integral
        guard box.width >= 2, box.height >= 2, box.width < 16384, box.height < 16384 else { return nil }
        let factor = min(max(1, scale), sqrt(4_000_000 / (box.width * box.height)))
        guard let output = CGContext(data: nil, width: max(1, Int(ceil(box.width * factor))),
                                     height: max(1, Int(ceil(box.height * factor))), bitsPerComponent: 8, bytesPerRow: 0,
                                     space: CGColorSpaceCreateDeviceRGB(),
                                     bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue) else { return nil }
        output.scaleBy(x: CGFloat(output.width) / box.width, y: CGFloat(output.height) / box.height)
        output.translateBy(x: -box.minX, y: -box.minY)
        output.addPath(path)
        output.clip(using: .evenOdd)
        var selected: [(RasterInkSurface, CGRect)] = []
        for (surface, offset) in sources {
            let target = surface.layer.frame.offsetBy(dx: offset.x, dy: offset.y)
            guard target.intersects(box) else { continue }
            surface.advance(to: surface.start + 2)
            guard let image = surface.context.makeImage() else { continue }
            output.setAlpha(CGFloat(surface.layer.opacity))
            output.draw(image, in: target)
            selected.append((surface, target))
        }
        guard !selected.isEmpty, let data = output.data,
              UnsafeRawBufferPointer(start: data, count: output.bytesPerRow * output.height).contains(where: { $0 != 0 }),
              let image = output.makeImage() else { return nil }
        let outline = points.map { CGPoint(x: ($0.x - box.minX) / box.width, y: ($0.y - box.minY) / box.height) }
        let fragment = Fragment(image: image, bounds: box, outline: outline)
        for (surface, target) in selected {
            surface.edit(in: target) { context in
                context.addPath(path)
                context.clip(using: .evenOdd)
                context.clear(box)
            }
        }
        return fragment
    }

    private func edit(in target: CGRect, draw: (CGContext) -> Void) {
        guard !target.isEmpty else { return }
        context.saveGState()
        context.translateBy(x: frame.minX, y: frame.minY)
        context.scaleBy(x: frame.width / target.width, y: frame.height / target.height)
        context.translateBy(x: -target.minX, y: -target.minY)
        draw(context)
        context.restoreGState()
        layer.contents = context.makeImage()
    }

    func fragment(outline: [CGPoint]) -> Fragment? {
        context.makeImage().map { Fragment(image: $0, bounds: layer.frame, outline: outline) }
    }

    func erase(points: [CGPoint], translation: CGPoint, radius: CGFloat = 11) {
        guard let first = points.first else { return }
        let view = layer.frame.offsetBy(dx: translation.x, dy: translation.y)
        let box = points.reduce(CGRect.null) { $0.union(CGRect(origin: $1, size: CGSize(width: 1, height: 1))) }
        guard box.insetBy(dx: -radius, dy: -radius).intersects(view) else { return }
        advance(to: start + 2)
        edit(in: view) { context in
            context.setBlendMode(.clear)
            context.setLineWidth(radius * 2)
            context.setLineCap(.round)
            context.setLineJoin(.round)
            context.fillEllipse(in: CGRect(x: first.x - radius, y: first.y - radius, width: radius * 2, height: radius * 2))
            context.addLines(between: points)
            context.strokePath()
        }
    }
}
