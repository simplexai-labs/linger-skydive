// Build with swiftc -O LocateLabel.swift -o skydive-locate-label.
// Local only. Receive one label and one already-admitted JPEG via stdin.
// Return only matching points, never a dump of the window's OCR text.
import Foundation
import Vision

struct Query: Decodable {
    let label: String
    let jpeg: Data
    let contact: Bool
}
struct Match: Encodable {
    let x, y: Double
    let alternative: String?
}
func normalize(_ text: String) -> String {
    text.precomposedStringWithCompatibilityMapping.lowercased()
        .trimmingCharacters(in: CharacterSet.whitespacesAndNewlines.union(CharacterSet(charactersIn: "•·◦")))
}
func pronunciation(_ name: String) -> String? {
    name.applyingTransform(.mandarinToLatin, reverse: false)?
        .folding(options: .diacriticInsensitive, locale: Locale(identifier: "zh_CN"))
}
func locate(_ query: Query) throws -> [Match] {
    let label = normalize(query.label)
    guard !label.isEmpty, label.count <= 48, query.jpeg.count <= 8388608 else { return [] }
    let request = VNRecognizeTextRequest()
    request.recognitionLevel = .accurate
    request.recognitionLanguages = label.utf8.allSatisfy { $0 < 128 } ? ["en-US"] : ["zh-Hans", "en-US"]
    request.usesLanguageCorrection = false
    request.minimumTextHeight = 0.006
    try VNImageRequestHandler(data: query.jpeg).perform([request])
    let sound = query.contact ? pronunciation(label) : nil
    return (request.results ?? []).compactMap { item -> Match? in
        guard let candidate = item.topCandidates(1).first, candidate.confidence >= 0.9 else { return nil }
        let name = normalize(candidate.string)
        let exact = name == label
        if !exact {
            guard let sound, name.count == label.count, name.range(of: #"^\p{Han}{2,6}$"#, options: .regularExpression) != nil,
                  pronunciation(name) == sound else { return nil }
        }
        return Match(x: item.boundingBox.midX, y: 1 - item.boundingBox.midY, alternative: exact ? nil : name)
    }
}
do {
    let query = try JSONDecoder().decode(Query.self, from: FileHandle.standardInput.readDataToEndOfFile())
    let hits = try locate(query)
    FileHandle.standardOutput.write(try JSONEncoder().encode(hits.count <= 12 ? hits : []))
} catch {
    exit(1)
}
