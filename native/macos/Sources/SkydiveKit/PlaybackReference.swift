import AVFoundation
import Foundation

/// Audio scheduled on a player is not evidence of what has played. Align its
/// sample clock with the input tap's host clock before handing frames to AEC3.
/// All mutations are serialized on SpeechManager's existing audio queue.
struct PlaybackReference {
    let device: String
    let generation: UInt64
    private var start = 0
    private var samples = Data()
    private var next: Int?
    private var lastRender = 0
    private(set) var discarded = false
    #if SKYDIVE_VOICE_LAB
    var scheduled: Int { start + samples.count / 2 }
    #endif

    init(device: String, generation: UInt64) {
        self.device = device
        self.generation = generation
    }

    mutating func schedule(_ data: Data, rendered: Int) {
        guard !discarded else { return }
        // An underrun creates a hole in the player's timeline. A future
        // buffer cannot supply a reference for the silent interval.
        guard rendered >= 0, rendered <= start + samples.count / 2,
              data.count % 2 == 0, samples.count + data.count <= 48_000 * 60 else {
            discarded = true
            samples.removeAll()
            return
        }
        samples.append(data)
    }

    func remainingRendered(through cursor: Int) -> Data? {
        guard !discarded, next != nil, cursor >= start, cursor >= lastRender,
              cursor - start <= 24 * 250, cursor - start <= samples.count / 2 else { return nil }
        return Data(samples.prefix((cursor - start) * 2))
    }

    /// Fail closed on missing timestamps, clock jumps and unavailable audio.
    /// The next call can start a fresh filter from the new aligned position.
    mutating func take(count: Int, rendered: Int, renderMs: Double, captureEndMs: Double,
                       nowMs: Double) -> Data? {
        defer { lastRender = rendered }
        let delta = renderMs - captureEndMs
        guard !discarded, count > 0, count <= 4_800, count.isMultiple(of: 240),
              delta.isFinite, abs(delta) < 250, (-10...250).contains(nowMs - captureEndMs),
              rendered >= lastRender, rendered <= start + samples.count / 2 else {
            next = nil
            return nil
        }
        let end = min(rendered, rendered - Int((delta * 24).rounded()))
        let aligned = end - count
        let first = next ?? aligned
        guard aligned >= 0, first >= start, abs(first - aligned) <= 240, first + count <= rendered else {
            next = nil
            return nil
        }
        samples.removeFirst((first - start) * 2)
        let data = Data(samples.prefix(count * 2))
        samples.removeFirst(count * 2)
        start = first + count
        next = start
        return data
    }
}

/// Stream one channel into a chosen PCM16 format without losing partial packets.
final class MonoPCM16Converter {
    private let output: AVAudioFormat
    private var converter: AVAudioConverter?

    init(output: AVAudioFormat = AVAudioFormat(commonFormat: .pcmFormatInt16,
         sampleRate: 24_000, channels: 1, interleaved: false)!) {
        self.output = output
    }

    /// The actual player and AEC3 receive the same bytes.
    func convert(_ input: AVAudioPCMBuffer) -> Data? {
        guard let buffer = convertedBuffer(input), let ptr = buffer.int16ChannelData?[0] else { return nil }
        return Data(bytes: ptr, count: Int(buffer.frameLength) * MemoryLayout<Int16>.size)
    }

    func convertedBuffer(_ input: AVAudioPCMBuffer) -> AVAudioPCMBuffer? {
        guard input.frameLength > 0, input.format.sampleRate > 0, input.format.channelCount > 0 else { return nil }
        if converter?.inputFormat != input.format {
            converter = AVAudioConverter(from: input.format, to: output)
            converter?.primeMethod = .none
        }
        let samples = ceil(Double(input.frameLength) * output.sampleRate / input.format.sampleRate)
        guard let converter, let n = AVAudioFrameCount(exactly: samples), n <= 24_000 * 60,
              let buffer = AVAudioPCMBuffer(pcmFormat: output, frameCapacity: n + 64) else { return nil }
        var error: NSError?
        var consumed: AVAudioFrameCount = 0
        let status = converter.convert(to: buffer, error: &error) { requested, state in
            let remaining = input.frameLength - consumed
            guard remaining > 0, requested > 0 else {
                state.pointee = .noDataNow
                return nil
            }
            let frames = min(remaining, requested)
            if frames == input.frameLength {
                consumed += frames
                state.pointee = .haveData
                return input
            }
            // Returning more packets than requested silently drops the tail
            // of long utterances on the system sample-rate converter.
            guard let part = AVAudioPCMBuffer(pcmFormat: input.format, frameCapacity: frames) else {
                state.pointee = .noDataNow
                return nil
            }
            part.frameLength = frames
            let stride = Int(input.format.streamDescription.pointee.mBytesPerFrame)
            let source = UnsafeMutableAudioBufferListPointer(input.mutableAudioBufferList)
            let output = UnsafeMutableAudioBufferListPointer(part.mutableAudioBufferList)
            for index in source.indices {
                guard let from = source[index].mData, let to = output[index].mData else {
                    state.pointee = .noDataNow
                    return nil
                }
                to.copyMemory(from: from.advanced(by: Int(consumed) * stride), byteCount: Int(frames) * stride)
            }
            consumed += frames
            state.pointee = .haveData
            return part
        }
        guard consumed == input.frameLength, error == nil, status == .haveData || status == .inputRanDry,
              buffer.frameLength > 0, buffer.int16ChannelData != nil else { return nil }
        return buffer
    }
}

/// A clear stops future rendering, not already captured microphone buffers.
/// Drain only the samples that actually reached the player, followed by
/// known digital silence. A stale or unverified tail is dropped, never dry.
struct InterruptedPlaybackTail {
    let untilMs: Double
    let device: String
    private var filter: WebRTCEchoCanceller?
    private var reference = Data()
    private var lastCapture: Double?

    init(at now: Double, duration: Double, device: String, filter: WebRTCEchoCanceller?,
         reference: Data?, lastCapture: Double?) {
        untilMs = now + duration
        self.device = device
        if let reference, let lastCapture, (-10...250).contains(now - lastCapture) {
            self.reference = reference
            self.lastCapture = lastCapture
            self.filter = filter
        }
    }

    func includes(end: Double?, samples: Int, now: Double) -> Bool {
        guard let end, end.isFinite else { return now <= untilMs + 250 }
        return end - Double(samples) / 24 < untilMs
    }

    mutating func process(_ mic: Data, end: Double?, profile: String, delay: Int) -> Data? {
        guard let end, let lastCapture, profile == device, !mic.isEmpty,
              mic.count <= 4_800, mic.count.isMultiple(of: 480),
              abs(end - lastCapture - Double(mic.count) / 48) < 10,
              let filter else {
            self.filter = nil
            return nil
        }
        self.lastCapture = end
        let count = min(mic.count, reference.count)
        var far = Data(reference.prefix(count))
        reference.removeFirst(count)
        far.append(Data(count: mic.count - count))
        guard filter.render(far), let out = filter.capture(mic, delayMs: delay, clockedRender: true), out.verified else {
            self.filter = nil
            return nil
        }
        return out.cleanedPCM16
    }
}
