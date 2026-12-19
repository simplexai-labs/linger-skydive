// Synthesize two original short, quiet UI cues at package time.
import AVFoundation
import Foundation

let sampleRate = 48_000.0
let format = AVAudioFormat(standardFormatWithSampleRate: sampleRate, channels: 2)!
for (name, pitches) in [("start", [493.88, 739.99]), ("end", [659.25, 493.88])] {
    let output = URL(fileURLWithPath: CommandLine.arguments[1]).appendingPathComponent(name + ".caf")
    var settings = format.settings
    settings[AVLinearPCMIsNonInterleaved] = false
    let file = try AVAudioFile(forWriting: output, settings: settings)
    let count = AVAudioFrameCount(sampleRate * 0.28)
    let buffer = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: count)!
    buffer.frameLength = count
    for i in 0..<Int(count) {
        let time = Double(i) / sampleRate
        var signal = 0.0
        for (j, pitch) in pitches.enumerated() {
            let t = time - 0.059 * Double(j)
            guard t > 0 else { continue }
            let envelope = (1 - exp(-t * 270)) * exp(-t * 23) * min(1, (0.28 - time) * 100)
            signal += 0.075 * sin(2 * .pi * pitch * t) * envelope
        }
        for channel in 0...1 { buffer.floatChannelData![channel][i] = Float(signal) }
    }
    try file.write(from: buffer)
}
