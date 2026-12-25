import CoreGraphics
import Foundation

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
