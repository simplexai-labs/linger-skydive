import Foundation
import ImageIO
import Vision

/// A read-only lookup on an existing frame. No screen capture, AX session,
/// network or on-disk image. Input is a UTF-8 literal, LF, then JPEG.
enum ScreenTextLookup {
    static func run() throws {
        let input = try FileHandle.standardInput.readToEnd() ?? Data()
        guard input.count <= 8 * 1024 * 1024,
              let end = input.firstIndex(of: 10), (1...512).contains(end),
              let literal = String(data: input.prefix(end), encoding: .utf8),
              let source = CGImageSourceCreateWithData(input.dropFirst(end + 1) as CFData, nil),
              let info = CGImageSourceCopyPropertiesAtIndex(source, 0, nil) as? [CFString: Any],
              let w = info[kCGImagePropertyPixelWidth] as? Int, (1...8192).contains(w),
              let h = info[kCGImagePropertyPixelHeight] as? Int, (1...8192).contains(h),
              let image = CGImageSourceCreateImageAtIndex(source, 0, nil)
        else { throw CocoaError(.fileReadCorruptFile) }
        let request = VNRecognizeTextRequest()
        request.recognitionLevel = .accurate
        request.automaticallyDetectsLanguage = true
        request.usesLanguageCorrection = true
        request.minimumTextHeight = 0.009
        try VNImageRequestHandler(cgImage: image).perform([request])
        var hits: [[Double]] = []
        for observation in request.results ?? [] {
            // Vision scores the entire line, including unrelated numbers or
            // trailing punctuation. A multi-character literal is extra evidence.
            // These results authorize only transient, read-only annotations.
            guard let candidate = observation.topCandidates(1).first,
                  candidate.confidence >= (literal.count >= 2 ? 0.5 : 0.9) else { continue }
            let line = candidate.string
            var start = line.startIndex
            while start < line.endIndex,
                  let range = line.range(of: literal, options: [.caseInsensitive, .widthInsensitive],
                                         range: start..<line.endIndex), !range.isEmpty {
                start = range.upperBound
                guard let region = try candidate.boundingBox(for: range) else { continue }
                let box = region.boundingBox
                // Never substitute a whole line for a small phrase.
                if line.count > line[range].count * 2 && box.width > observation.boundingBox.width * 0.92 { continue }
                hits.append([box.minX, 1 - box.maxY, box.width, box.height])
                if hits.count > 80 { throw CocoaError(.fileReadTooLarge) }
            }
        }
        FileHandle.standardOutput.write(try JSONEncoder().encode(hits))
    }
}
