import Foundation

#if SKYDIVE_REQUIRE_AEC3 && !canImport(SkydiveAEC3)
#error("The native WebRTC audio processing library is required for this build.")
#endif

#if canImport(SkydiveAEC3)
import Accelerate
import SkydiveAEC3
#endif

/// One serial owner per continuous hardware route and playback generation.
/// The owner supplies actual playout, in order, and discards this instance on gaps.
final class WebRTCEchoCanceller {
    struct Result {
        let cleanedPCM16: Data
        let measuredErleDb: Double
        let verified: Bool
        let delayMs: Int?
        let windowFrames: Int
        let apmErleDb: Double?
        let residualEchoLikelihood: Double?
    }

    #if SKYDIVE_VOICE_LAB
    private(set) var labPath = "-"
    private(set) var labDrop = 0
    #endif

    #if canImport(SkydiveAEC3)
    static let isAvailable = true
    private static let samples = Int(SKYDIVE_AEC3_SAMPLES)
    private static let bytes = samples * MemoryLayout<Int16>.stride
    private static let maxDelayMs = 500
    private static let samplesPerMs = samples / 10
    private static let windowSize = 50
    private let processor: UnsafeMutableRawPointer
    private var failed = false
    private var pending: [Int16] = []
    private var history = [Float](repeating: 0, count: maxDelayMs * samplesPerMs)
    private var window: [Observation] = []
    private var holdFrames = 0
    private var freshFrames = 0
    private var quietFrames = 0
    private var verifiedLag: Int?

    init?() {
        guard let processor = skydive_aec3_create() else { return nil }
        self.processor = processor
    }

    deinit { skydive_aec3_destroy(processor) }

    // Data slices may begin at an odd byte address. Copy into aligned storage
    // before passing PCM16LE to the C ABI on either supported Mac architecture.
    private static func unpack(_ pcm: Data) -> [Int16] {
        var samples = [Int16](repeating: 0, count: pcm.count / MemoryLayout<Int16>.stride)
        _ = samples.withUnsafeMutableBytes { pcm.copyBytes(to: $0) }
        return samples
    }

    /// Queue complete 10 ms frames. A backlog beyond one second is stale.
    func render(_ pcm: Data) -> Bool {
        guard !failed, !pcm.isEmpty, pcm.count % Self.bytes == 0,
              pcm.count <= (24_000 - pending.count) * MemoryLayout<Int16>.stride else {
            failed = true
            return false
        }
        pending.append(contentsOf: Self.unpack(pcm))
        return true
    }

    func capture(_ pcm: Data, delayMs: Int, clockedRender: Bool = false) -> Result? {
        guard !failed, (0...Self.maxDelayMs).contains(delayMs), !pcm.isEmpty,
              pcm.count % Self.bytes == 0, pcm.count <= pending.count * MemoryLayout<Int16>.stride else {
            failed = true
            return nil
        }
        #if SKYDIVE_VOICE_LAB
        labDrop = 0
        #endif
        let mic = Self.unpack(pcm)
        var output = [Int16](repeating: 0, count: mic.count)
        var stats = SkydiveAEC3Stats()
        var delay: Int?
        var measured = 0.0
        var verified = true
        // A quiet 10 ms boundary embedded in a clocked 40 ms speech packet
        // is distinct from a whole packet of weak/ambiguous reference.
        let voicedPacket = clockedRender && mic.count == 4 * Self.samples &&
            stride(from: 0, to: mic.count, by: Self.samples).filter { offset in
                Self.isBroadband(pending[offset..<(offset + Self.samples)].map(Float.init))
            }.count >= 3
        for start in stride(from: 0, to: mic.count, by: Self.samples) {
            let range = start..<(start + Self.samples)
            let reference = pending[range]
            let input = mic[range]
            // Interleave reverse and forward processing even with 40 ms callbacks.
            let rendered = reference.withUnsafeBufferPointer {
                skydive_aec3_render(processor, $0.baseAddress, $0.count)
            }
            guard rendered == 0, input.withUnsafeBufferPointer({ samples in
                output.withUnsafeMutableBufferPointer { buffer in
                    skydive_aec3_capture(processor, samples.baseAddress, samples.count,
                                         Int32(delayMs), buffer.baseAddress?.advanced(by: start))
                }
            }) == 0, skydive_aec3_stats(processor, &stats) == 0 else {
                failed = true
                return nil
            }
            delay = stats.valid & UInt32(SKYDIVE_AEC3_DELAY) == 0 ? nil : Int(stats.delay_ms)
            measured = observe(reference: reference, input: input, output: output[range],
                               delay: delay, expectedDelay: delayMs, clockedRender: clockedRender,
                               voicedPacket: voicedPacket)
            // No earlier unverified samples may ride along with a later unlock.
            verified = verified && holdFrames > 0
        }
        pending.removeFirst(mic.count)
        return Result(
            cleanedPCM16: output.withUnsafeBytes { Data($0) },
            measuredErleDb: measured,
            verified: verified,
            delayMs: delay,
            windowFrames: window.count,
            apmErleDb: stats.valid & UInt32(SKYDIVE_AEC3_ERLE) == 0 ? nil : stats.erle_db,
            residualEchoLikelihood: stats.valid & UInt32(SKYDIVE_AEC3_RESIDUAL) == 0
                ? nil : stats.residual_echo_likelihood
        )
    }

    private struct Observation {
        let inputPower: Double
        let outputPower: Double
        let echoLag: Int?
    }

    private func observe(
        reference: ArraySlice<Int16>, input: ArraySlice<Int16>, output: ArraySlice<Int16>,
        delay: Int?, expectedDelay: Int, clockedRender: Bool, voicedPacket: Bool
    ) -> Double {
        #if SKYDIVE_VOICE_LAB
        labPath = "-"
        #endif
        let far = reference.map(Float.init)
        history.append(contentsOf: far)
        defer { history.removeFirst(Self.samples) }
        let before = input.reduce(0.0) { $0 + Double($1) * Double($1) }
        let after = output.reduce(0.0) { $0 + Double($1) * Double($1) }
        let broadband = Self.isBroadband(far)
        if voicedPacket, !broadband, before > Double(Self.samples) * 16,
           let delay, abs(delay - expectedDelay) <= 30,
           far.reduce(0.0, { $0 + Double($1) * Double($1) }) < Double(Self.samples) * 128 * 128 {
            // Age the evidence by one frame without treating a word boundary
            // as either an absent reference or positive attenuation. Its
            // residual still counts against verification.
            holdFrames = max(0, holdFrames - 1)
            if window.count == Self.windowSize { window.removeFirst() }
            window.append(Observation(inputPower: 0, outputPower: after, echoLag: nil))
            return 0
        }
        // A clocked zero buffer after a verified playback is a known render,
        // unlike a missing frame or a weak, ambiguous signal. Never open on
        // silence and never renew the 500 ms interruption budget with it.
        if clockedRender, holdFrames > 0, far.allSatisfy({ $0 == 0 }), before > 0,
           let delay, abs(delay - expectedDelay) <= 30 {
            holdFrames -= 1
            window.removeAll(keepingCapacity: true)
            return 0
        }
        guard let delay, (0...Self.maxDelayMs).contains(delay),
              abs(delay - expectedDelay) <= 30, before > Double(Self.samples) * 4 * 4,
              broadband else {
            #if SKYDIVE_VOICE_LAB
            if labDrop == 0, holdFrames > 0 || !window.isEmpty {
                let peak = far.map { abs($0) }.max() ?? 0
                let reason = abs((delay ?? -1000) - expectedDelay) > 30 ? 1 :
                    before <= Double(Self.samples) * 16 ? 2 :
                    peak == 0 ? 3 : peak <= 32 ? 4 : peak <= 128 ? 5 : 6
                labDrop = reason + (holdFrames > 0 ? 100 : 0)
            }
            #endif
            // A timestamped word boundary is not a capture gap. Close the
            // gate now, but let preceding observations age in place for up
            // to 100 ms. Reopening requires fresh physical matches. A bad
            // clock, delay, or microphone must erase all evidence.
            holdFrames = 0
            freshFrames = 0
            verifiedLag = nil
            if clockedRender, !broadband, !window.isEmpty,
               let delay, abs(delay - expectedDelay) <= 30,
               before > Double(Self.samples) * 16, quietFrames < 10 {
                quietFrames += 1
                if window.count == Self.windowSize { window.removeFirst() }
                window.append(Observation(inputPower: 0, outputPower: after, echoLag: nil))
            } else {
                window.removeAll(keepingCapacity: true)
            }
            return 0
        }
        quietFrames = 0
        freshFrames = min(10, freshFrames + 1)
        let lag = echoLag(input, delay: delay)
        if window.count == Self.windowSize { window.removeFirst() }
        window.append(Observation(inputPower: before, outputPower: after, echoLag: lag))
        let energy = window.reduce(0.0) { $0 + $1.inputPower }
        let residual = window.reduce(0.0) { $0 + $1.outputPower }
        let measured = 10 * log10(energy / max(1, residual))

        // WebRTC can mute unrelated audio during startup. Require sustained
        // attenuation AND a repeatable physical echo path across 500 ms.
        if let lag, window.count == Self.windowSize, measured >= 12,
           window.filter({ $0.inputPower > 4 * $0.outputPower }).count >= 35,
           hasConsistentEcho(at: lag) {
            holdFrames = 50
        } else {
            // A real interruption adds near-end energy. Keep a short, bounded
            // opportunity for recognition while all references remain present.
            holdFrames = max(0, holdFrames - 1)
        }
        return measured
    }

    // A sine wave satisfies x[n-k]+x[n+k] = a*x[n] for each fixed k.
    // At k=1, real low-pitched vowels can satisfy that identity within
    // rounding error. Check a wider spacing before calling them ambiguous.
    static func isBroadband(_ samples: [Float]) -> Bool {
        guard samples.count == Self.samples else { return false }
        for spacing in [1, 8] {
            var xx = 0.0, xy = 0.0, yy = 0.0
            for i in spacing..<(samples.count - spacing) {
                let x = Double(samples[i])
                let y = Double(samples[i - spacing] + samples[i + spacing])
                xx += x * x
                xy += x * y
                yy += y * y
            }
            guard xx > Double(samples.count) * 8 * 8 else { return false }
            if yy - xy * xy / xx > Double(samples.count) * 4 { return true }
        }
        return false
    }

    // Limit the peak search to a neighborhood of the WebRTC estimate.
    // Only render samples enter the history.
    private func echoLag(_ input: ArraySlice<Int16>, delay: Int) -> Int? {
        let shortest = max(0, delay - 12) * Self.samplesPerMs
        let longest = min(Self.maxDelayMs, delay + 12) * Self.samplesPerMs
        var correlation = [Float](repeating: 0, count: longest - shortest + 1)
        let mean = Float(input.reduce(0) { $0 + Int($1) }) / Float(Self.samples)
        let mic = input.map { Float($0) - mean }
        let end = history.count - Self.samples
        history.withUnsafeBufferPointer { buffer in
            guard let base = buffer.baseAddress else { return }
            vDSP_conv(base.advanced(by: end - longest), 1, mic, 1, &correlation, 1,
                      vDSP_Length(correlation.count), vDSP_Length(Self.samples))
        }
        // An unnormalized maximum prefers a louder adjacent syllable over
        // the actual echo. Slide the reference energy along the same lags
        // and compare the DC-free normalized correlation instead.
        let first = end - longest
        let count = Float(Self.samples)
        let micEnergy = mic.reduce(Float.zero) { $0 + $1 * $1 }
        guard micEnergy > count * 16 else { return nil }
        var total = history[first..<(first + Self.samples)].reduce(0.0) { $0 + Double($1) }
        var energy = history[first..<(first + Self.samples)].reduce(0.0) { $0 + Double($1) * Double($1) }
        var best: Float = 0, anchored: Float = 0
        var lag = shortest, anchoredLag = shortest
        for offset in correlation.indices {
            if offset > 0 {
                let previous = first + offset - 1
                let a = Double(history[previous]), b = Double(history[previous + Self.samples])
                energy += b * b - a * a
                total += b - a
            }
            let power = Float(energy - total * total / Double(Self.samples))
            guard power > count * 64 else { continue }
            let dot = correlation[offset]
            let score = dot * dot / (power * micEnergy)
            if score > best { best = score; lag = longest - offset }
            if holdFrames > 0, let verifiedLag,
               abs(longest - offset - verifiedLag) <= Self.samplesPerMs / 2,
               score > anchored {
                anchored = score
                anchoredLag = longest - offset
            }
        }
        // Adjacent pitch periods can have nearly identical peaks. Prefer
        // the proven delay only for a strong correlation close to the best.
        if anchored >= 0.5 * 0.5, anchored >= best * 0.85 * 0.85 {
            best = anchored
            lag = anchoredLag
        }
        #if SKYDIVE_VOICE_LAB
        labPath = "\(delay)/\(lag)/\(Int((sqrt(best) * 100).rounded()))/\(holdFrames)/\(verifiedLag ?? -1)"
        #endif
        // In a wide lag search, a weak peak can occur by chance on a
        // disconnected microphone. Never combine it with pre-gap evidence.
        return best >= 0.5 * 0.5 ? lag : nil
    }

    private func hasConsistentEcho(at lag: Int) -> Bool {
        // Initial proof must tolerate one millisecond of clock jitter. Once
        // established, a match within half a millisecond of that fixed path
        // may renew it, but only with multiple recent observations. Do not
        // move the anchor on a renewal or revive a lapsed verification.
        // Old high-attenuation frames must not renew a disconnected path
        // on one accidental correlation with unrelated near-end audio.
        let evidence = window.suffix(freshFrames).compactMap(\.echoLag)
        guard evidence.filter({ abs($0 - lag) <= Self.samplesPerMs }).count >= 3 else { return false }
        let estimates = window.compactMap(\.echoLag)
        if estimates.filter({ abs($0 - lag) <= Self.samplesPerMs }).count >= 15 {
            verifiedLag = lag
            return true
        }
        guard holdFrames > 0, let verifiedLag else { return false }
        let tolerance = Self.samplesPerMs / 2
        guard abs(verifiedLag - lag) <= tolerance else { return false }
        let recent = window.suffix(20).compactMap(\.echoLag)
        return recent.filter { abs($0 - verifiedLag) <= tolerance }.count >= 4
    }
    #else
    static let isAvailable = false
    init?() { return nil }
    func render(_ pcm: Data) -> Bool { false }
    func capture(_ pcm: Data, delayMs: Int, clockedRender: Bool = false) -> Result? { nil }
    #endif
}
