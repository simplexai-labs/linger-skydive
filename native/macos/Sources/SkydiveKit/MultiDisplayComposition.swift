import CoreGraphics
import Foundation

/// All rectangles use the JPEG's top-left origin. Only the large view maps to desktop input.
struct DisplayMosaic {
    struct Tile: Equatable {
        let id: CGDirectDisplayID
        let rect: CGRect

        var json: JSONValue {
            .object([
                "display_id": .int(Int64(id)),
                "pixel_rect": .array([rect.minX, rect.minY, rect.width, rect.height].map { .double($0) })
            ])
        }
    }

    static let defaultStrip = 112

    struct Layout {
        let size: CGSize
        let active: Tile
        let slots: [Tile]

        // The red preview is visual feedback only. Keep one wire target per display.
        var targets: [Tile] { [active] + slots.filter { $0.id != active.id } }

        func projectedDiff(_ diff: [Double]) -> [Double] {
            guard diff.count == 4 else { return diff }
            let sx = active.rect.width / size.width, sy = active.rect.height / size.height
            return [diff[0] * sx, diff[1] * sy, diff[2] * sx, diff[3] * sy]
        }

        func projectedMarker(_ point: CGPoint, source: CGSize) -> [Int] {
            let w = active.rect.width, h = active.rect.height
            return [Int(min(w - 1, max(0, (point.x * w / source.width).rounded()))),
                    Int(min(h - 1, max(0, (point.y * h / source.height).rounded())))]
        }
    }

    let image: CGImage
    let layout: Layout
    var tiles: [Tile] { layout.targets }

    static func layout(activeID: UInt32, source: CGSize, displays: [DisplayDescriptor], budget: Int,
                       strip: Int = defaultStrip) -> Layout? {
        guard (2...32).contains(displays.count), source.width.isFinite, source.height.isFinite,
              source.width >= 2, source.height >= 2, budget > 0,
              strip >= 2, strip.isMultiple(of: 2), strip < TileBudgetScaler.maxAxisTiles * TileBudgetScaler.patch,
              Set(displays.map(\.displayId)).count == displays.count,
              displays.allSatisfy({ $0.displayId > 0 && $0.rect.count == 4 && $0.rect.allSatisfy(\.isFinite)
                  && $0.rect[2] >= 1 && $0.rect[3] >= 1 }),
              let active = displays.first(where: { $0.displayId == activeID }) else { return nil }

        // Use the actual display orientation. Budget rounding can turn a near-square frame into a square.
        let right = active.rect[2] >= active.rect[3]
        let breadth = CGFloat(strip)
        let pad = CGSize(width: right ? breadth : 0, height: right ? 0 : breadth)
        let view = TileBudgetScaler.scaleToBudget(
            maxTiles: budget, srcW: source.width, srcH: source.height, padW: pad.width, padH: pad.height
        )
        let size = CGSize(width: view.width + pad.width, height: view.height + pad.height)
        guard TileBudgetScaler.isValidFrameSize(width: Int(size.width), height: Int(size.height),
                                                hardCap: min(budget, TileBudgetScaler.hardCap)) else { return nil }

        // Skydive 26.1217.1002610, 0x1000b8750...0x1000b89ac.
        let span = right ? view.height : view.width
        let side = min(breadth, floor(span / CGFloat(displays.count)))
        guard side >= 1 else { return nil }
        let gap = min((12 * breadth / CGFloat(defaultStrip)).rounded(), floor(side / 8))
        let edge = max(1, side - gap)
        let slots = displays.enumerated().map { index, display in
            let scale = edge / max(display.rect[2], display.rect[3])
            let w = max(1, (display.rect[2] * scale).rounded())
            let h = max(1, (display.rect[3] * scale).rounded())
            let along = side * (CGFloat(index) + 0.5)
            let centerX = right ? view.width + breadth / 2 : along
            let centerY = right ? along : view.height + breadth / 2
            return Tile(id: display.displayId, rect: CGRect(
                x: (centerX - w / 2).rounded(), y: (centerY - h / 2).rounded(), width: w, height: h
            ))
        }
        return Layout(size: size, active: Tile(id: activeID, rect: CGRect(origin: .zero, size: view)), slots: slots)
    }

    static func compose(activeID: UInt32, primary: CGImage, displays: [DisplayDescriptor],
                        thumbnails: [UInt32: CGImage], budget: Int, strip: Int = defaultStrip) -> DisplayMosaic? {
        guard let layout = layout(activeID: activeID, source: CGSize(width: primary.width, height: primary.height),
                                  displays: displays, budget: budget, strip: strip),
              let ctx = CaptureRedaction.context(width: Int(layout.size.width), height: Int(layout.size.height))
        else { return nil }
        ctx.interpolationQuality = .high
        ctx.setFillColor(gray: 0, alpha: 1)
        ctx.fill(CGRect(origin: .zero, size: layout.size))

        func bottomUp(_ rect: CGRect) -> CGRect {
            CGRect(x: rect.minX, y: layout.size.height - rect.maxY, width: rect.width, height: rect.height)
        }
        if let current = layout.slots.first(where: { $0.id == activeID }) {
            let thickness = min(3, floor(min(current.rect.width, current.rect.height) / 8))
            ctx.setFillColor(red: 1, green: 0, blue: 0, alpha: 1)
            ctx.fill(bottomUp(current.rect).insetBy(dx: -thickness, dy: -thickness))
        }

        // Use only the already redacted active frame, never a cached copy of the active display.
        ctx.draw(primary, in: bottomUp(layout.active.rect))
        for tile in layout.slots {
            let rect = bottomUp(tile.rect)
            if let image = tile.id == activeID ? primary : thumbnails[tile.id] {
                ctx.draw(image, in: rect)
            } else {
                ctx.setFillColor(red: 0.45, green: 0.45, blue: 0.45, alpha: 1)
                ctx.fill(rect)
            }
        }
        guard let image = ctx.makeImage() else { return nil }
        return DisplayMosaic(image: image, layout: layout)
    }
}

enum CaptureRedaction {
    static func context(width: Int, height: Int) -> CGContext? {
        CGContext(data: nil, width: width, height: height, bitsPerComponent: 8, bytesPerRow: 0,
                  space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue)
    }

    /// Input rects are global Quartz points. Draw an opaque guard before OCR, caching or encoding.
    static func masking(_ image: CGImage, in source: CGRect, fields: [CGRect]) -> CGImage? {
        guard source.width > 0, source.height > 0 else { return nil }
        let hidden = fields.map { $0.insetBy(dx: -4, dy: -4).intersection(source) }.filter { !$0.isEmpty }
        guard !hidden.isEmpty else { return image }
        guard let ctx = context(width: image.width, height: image.height) else { return nil }
        ctx.draw(image, in: CGRect(x: 0, y: 0, width: image.width, height: image.height))
        let sx = CGFloat(image.width)/source.width, sy = CGFloat(image.height)/source.height
        ctx.setFillColor(gray: 0, alpha: 1)
        for field in hidden {
            let rect = CGRect(x: (field.minX - source.minX) * sx, y: (source.maxY - field.maxY) * sy,
                              width: field.width * sx, height: field.height * sy).integral
            ctx.fill(rect)
        }
        return ctx.makeImage()
    }
}
