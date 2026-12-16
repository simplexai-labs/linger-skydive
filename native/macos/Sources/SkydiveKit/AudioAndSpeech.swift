import AVFoundation
import Foundation

public enum MicAudioState: String, Codable, Sendable, Equatable {
    case off
    case starting
    case listening
    case muted
    case paused
    case unavailable
}

/// Accumulates raw 24 kHz mono Int16LE PCM samples and slices them into fixed
/// 40 ms frames (`960` samples = `1,920` bytes) for deterministic VAD/STT streaming.
public final class PCMChunker: @unchecked Sendable {
    public static let defaultSampleRate: Int = 24_000
    public static let defaultChunkSamples: Int = 960 // 40 ms at 24 kHz
    public static let defaultChunkBytes: Int = defaultChunkSamples * MemoryLayout<Int16>.size

    public let chunkBytes: Int
    private let lock = NSLock()
    private var buffer = Data()

    public init(chunkSamples: Int = PCMChunker.defaultChunkSamples) {
        self.chunkBytes = max(2, chunkSamples * MemoryLayout<Int16>.size)
    }

    public func append(_ data: Data) -> [Data] {
        guard !data.isEmpty else { return [] }
        lock.lock()
        defer { lock.unlock() }
        buffer.append(data)
        var out: [Data] = []
        while buffer.count >= chunkBytes {
            let chunk = Data(buffer.prefix(chunkBytes))
            buffer.removeFirst(chunkBytes)
            out.append(chunk)
        }
        return out
    }

    public func flush() -> Data? {
        lock.lock()
        defer { lock.unlock() }
        guard !buffer.isEmpty else { return nil }
        let rem = buffer
        buffer.removeAll()
        return rem
    }

    public func reset() {
        lock.lock()
        buffer.removeAll()
        lock.unlock()
    }

    /// Computes RMS dBFS normalized into `0.0 ... 1.0` using `(dB + 50) / 50`.
    public static func normalizedRmsLevel(pcm16 data: Data) -> Double {
        let sampleCount = data.count / MemoryLayout<Int16>.size
        guard sampleCount > 0 else { return 0.0 }
        var sumSq: Double = 0.0
        data.withUnsafeBytes { raw in
            let samples = raw.bindMemory(to: Int16.self)
            for i in 0..<sampleCount {
                let v = Double(samples[i]) / 32768.0
                sumSq += v * v
            }
        }
        let rms = sqrt(sumSq / Double(sampleCount))
        let db = 20.0 * log10(max(rms, 1e-6))
        return max(0.0, min(1.0, (db + 50.0) / 50.0))
    }
}

/// Pure-uplink microphone capture that intentionally avoids `VoiceProcessingIO`
/// playout attachment so macOS Bluetooth headphones stay on A2DP instead of
/// downgrading to low-bitrate HFP/SCO.
public final class MicAudioCapture: @unchecked Sendable {
    public typealias ChunkHandler = @Sendable (Data) -> Void
    public typealias LevelHandler = @Sendable (Double) -> Void
    public typealias StateHandler = @Sendable (MicAudioState) -> Void

    private let engine = AVAudioEngine()
    private let lock = NSLock()
    private let chunker = PCMChunker(chunkSamples: PCMChunker.defaultChunkSamples)
    private var micState: MicAudioState = .off
    private var converter: AVAudioConverter?
    private let targetFormat = AVAudioFormat(
        commonFormat: .pcmFormatInt16,
        sampleRate: 24_000,
        channels: 1,
        interleaved: true
    )!

    public var onAudioChunk: ChunkHandler?
    public var onLevelChanged: LevelHandler?
    public var onStateChanged: StateHandler?

    public init() {}

    public var state: MicAudioState {
        lock.lock()
        defer { lock.unlock() }
        return micState
    }

    /// True when VoiceProcessingIO is disabled on the capture input node (Bluetooth-safe).
    public var isVoiceProcessingDisabled: Bool {
        !engine.inputNode.isVoiceProcessingEnabled
    }

    @discardableResult
    public func start() -> Bool {
        guard AVCaptureDevice.authorizationStatus(for: .audio) == .authorized else {
            transitionState(.unavailable)
            return false
        }
        lock.lock()
        if micState == .listening || micState == .starting || micState == .muted || micState == .paused {
            lock.unlock()
            return true
        }
        micState = .starting
        lock.unlock()
        onStateChanged?(.starting)

        let inputNode = engine.inputNode
        // Never enable VoiceProcessingIO on the uplink-only capture engine to prevent
        // Bluetooth A2DP -> HFP downgrade when headphones are connected.
        if inputNode.isVoiceProcessingEnabled {
            try? inputNode.setVoiceProcessingEnabled(false)
        }
        let inputFormat = inputNode.outputFormat(forBus: 0)
        guard inputFormat.sampleRate > 0, inputFormat.channelCount > 0 else {
            transitionState(.unavailable)
            return false
        }
        guard let conv = AVAudioConverter(from: inputFormat, to: targetFormat) else {
            transitionState(.unavailable)
            return false
        }

        chunker.reset()
        lock.lock()
        converter = conv
        lock.unlock()

        inputNode.removeTap(onBus: 0)
        inputNode.installTap(onBus: 0, bufferSize: 2048, format: inputFormat) { [weak self] buffer, _ in
            self?.processInputBuffer(buffer)
        }

        do {
            try engine.start()
            transitionState(.listening)
            return true
        } catch {
            inputNode.removeTap(onBus: 0)
            lock.lock()
            converter = nil
            lock.unlock()
            transitionState(.unavailable)
            return false
        }
    }

    public func setMuted(_ muted: Bool) {
        lock.lock()
        let next: MicAudioState?
        if muted && micState == .listening {
            micState = .muted
            next = .muted
        } else if !muted && micState == .muted {
            micState = .listening
            next = .listening
        } else {
            next = nil
        }
        lock.unlock()
        if let next {
            if next == .muted {
                onLevelChanged?(0.0)
            }
            onStateChanged?(next)
        }
    }

    public func setPaused(_ paused: Bool) {
        lock.lock()
        let next: MicAudioState?
        if paused && (micState == .listening || micState == .muted) {
            micState = .paused
            next = .paused
        } else if !paused && micState == .paused {
            micState = .listening
            next = .listening
        } else {
            next = nil
        }
        lock.unlock()
        if let next {
            if next == .paused {
                onLevelChanged?(0.0)
            }
            onStateChanged?(next)
        }
    }

    public func stop(flushRemainder: Bool = false) {
        lock.lock()
        let active = (micState == .starting || micState == .listening || micState == .muted || micState == .paused)
        let wasListening = (micState == .listening)
        micState = .off
        converter = nil
        lock.unlock()

        if flushRemainder && wasListening, let remainder = chunker.flush(), !remainder.isEmpty {
            let level = PCMChunker.normalizedRmsLevel(pcm16: remainder)
            onLevelChanged?(level)
            onAudioChunk?(remainder)
        } else {
            chunker.reset()
        }
        if active {
            engine.inputNode.removeTap(onBus: 0)
            engine.stop()
        }
        onLevelChanged?(0.0)
        onStateChanged?(.off)
    }

    private func transitionState(_ newState: MicAudioState) {
        lock.lock()
        let changed = micState != newState
        micState = newState
        lock.unlock()
        if changed {
            onStateChanged?(newState)
        }
    }

    private func processInputBuffer(_ buffer: AVAudioPCMBuffer) {
        lock.lock()
        let currentState = micState
        let conv = converter
        lock.unlock()
        guard currentState == .listening, let conv else { return }

        let ratio = targetFormat.sampleRate / max(1.0, buffer.format.sampleRate)
        let capacity = AVAudioFrameCount(max(256, Int((Double(buffer.frameLength) * ratio).rounded(.up))))
        guard let outBuffer = AVAudioPCMBuffer(pcmFormat: targetFormat, frameCapacity: capacity) else {
            return
        }

        var error: NSError?
        var provided = false
        let status = conv.convert(to: outBuffer, error: &error) { _, outStatus in
            if provided {
                outStatus.pointee = .noDataNow
                return nil
            }
            provided = true
            outStatus.pointee = .haveData
            return buffer
        }

        guard status == .haveData || status == .inputRanDry,
              error == nil,
              outBuffer.frameLength > 0,
              let int16Ptr = outBuffer.int16ChannelData?[0] else {
            return
        }

        let sampleCount = Int(outBuffer.frameLength)
        let byteCount = sampleCount * MemoryLayout<Int16>.size
        let rawData = Data(bytes: int16Ptr, count: byteCount)
        let chunks = chunker.append(rawData)
        for chunk in chunks {
            let level = PCMChunker.normalizedRmsLevel(pcm16: chunk)
            onLevelChanged?(level)
            onAudioChunk?(chunk)
        }
    }
}

public final class SpeechManager: NSObject, @unchecked Sendable, AVSpeechSynthesizerDelegate {
    private let synthesizer = AVSpeechSynthesizer()
    private let lock = NSLock()
    private var speaking = false
    private var clearGeneration: UInt64 = 0
    private var pendingPCMCount: Int = 0
    private var playedPCMSamples: Int = 0
    private let playbackEngine = AVAudioEngine()
    private let playerNode = AVAudioPlayerNode()
    private var playbackStarted = false
    private let pcmFormat = AVAudioFormat(
        commonFormat: .pcmFormatFloat32,
        sampleRate: 24_000,
        channels: 1,
        interleaved: false
    )!

    public var onSpeakingStateChanged: (@Sendable (Bool) -> Void)?
    public var onPlaybackProgressChanged: (@Sendable (Bool, Double, UInt64) -> Void)?

    public override init() {
        super.init()
        synthesizer.delegate = self
    }

    public var isSpeaking: Bool {
        lock.lock()
        defer { lock.unlock() }
        return speaking || synthesizer.isSpeaking
    }

    public var currentClearGeneration: UInt64 {
        lock.lock()
        defer { lock.unlock() }
        return clearGeneration
    }

    public func speak(_ text: String) {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }

        let expectedGen: UInt64 = {
            lock.lock()
            defer { lock.unlock() }
            pendingPCMCount = 0
            playedPCMSamples = 0
            return clearGeneration
        }()

        DispatchQueue.main.async { [weak self] in
            guard let self else { return }
            let stillValid: Bool = {
                self.lock.lock()
                defer { self.lock.unlock() }
                return self.clearGeneration == expectedGen
            }()
            guard stillValid else { return }
            if self.playbackStarted {
                self.playerNode.stop()
                self.playerNode.reset()
            }
            if self.synthesizer.isSpeaking {
                self.synthesizer.stopSpeaking(at: .immediate)
            }
            let utterance = AVSpeechUtterance(string: trimmed)
            utterance.rate = AVSpeechUtteranceDefaultSpeechRate
            self.setSpeaking(true)
            self.synthesizer.speak(utterance)
        }
    }

    public func enqueuePCM16Audio(_ pcmData: Data) {
        guard !pcmData.isEmpty else { return }
        let sampleCount = pcmData.count / MemoryLayout<Int16>.size
        guard sampleCount > 0,
              let buffer = AVAudioPCMBuffer(pcmFormat: pcmFormat, frameCapacity: AVAudioFrameCount(sampleCount)),
              let dst = buffer.floatChannelData?[0] else {
            return
        }
        buffer.frameLength = AVAudioFrameCount(sampleCount)
        pcmData.withUnsafeBytes { raw in
            let src = raw.bindMemory(to: Int16.self)
            for i in 0..<sampleCount {
                dst[i] = Float(src[i]) / 32768.0
            }
        }

        ensurePlaybackStarted()
        let (gen, wasFirstBuffer): (UInt64, Bool) = {
            lock.lock()
            defer { lock.unlock() }
            let first = (pendingPCMCount == 0 && playedPCMSamples == 0)
            pendingPCMCount += 1
            return (clearGeneration, first)
        }()
        if wasFirstBuffer {
            DispatchQueue.main.async { [weak self] in
                guard let self, self.synthesizer.isSpeaking else { return }
                self.synthesizer.stopSpeaking(at: .immediate)
            }
        }
        setSpeaking(true)
        playerNode.scheduleBuffer(buffer, completionCallbackType: .dataPlayedBack) { [weak self] _ in
            guard let self else { return }
            var shouldClearSpeaking = false
            var reportProgress: (Bool, Double, UInt64)?
            self.lock.lock()
            if self.clearGeneration == gen {
                self.playedPCMSamples += sampleCount
                self.pendingPCMCount = max(0, self.pendingPCMCount - 1)
                let playedMs = (Double(self.playedPCMSamples) / 24_000.0) * 1000.0
                if self.pendingPCMCount == 0 && !self.synthesizer.isSpeaking {
                    self.playedPCMSamples = 0
                    shouldClearSpeaking = true
                    reportProgress = (false, playedMs, gen)
                } else {
                    reportProgress = (true, playedMs, gen)
                }
            }
            self.lock.unlock()
            if shouldClearSpeaking {
                self.setSpeaking(false)
            }
            if let (spk, ms, g) = reportProgress {
                self.onPlaybackProgressChanged?(spk, ms, g)
            }
        }
        if !playerNode.isPlaying {
            playerNode.play()
        }
    }

    /// Immediately stops TTS speech synthesis and flushes all queued `AVAudioPlayerNode`
    /// playout buffers (called on `audio.clear`, Escape, or barge-in).
    public func clearAudio() {
        let (started, playedMs, nextGen): (Bool, Double, UInt64) = {
            lock.lock()
            defer { lock.unlock() }
            let ms = (Double(playedPCMSamples) / 24_000.0) * 1000.0
            clearGeneration &+= 1
            pendingPCMCount = 0
            playedPCMSamples = 0
            return (playbackStarted, ms, clearGeneration)
        }()

        if started {
            playerNode.stop()
            playerNode.reset()
        }
        setSpeaking(false)
        onPlaybackProgressChanged?(false, playedMs, nextGen)

        let stopSynth = { [weak self] in
            guard let self else { return }
            if self.synthesizer.isSpeaking {
                self.synthesizer.stopSpeaking(at: .immediate)
            }
        }
        if Thread.isMainThread {
            stopSynth()
        } else {
            DispatchQueue.main.async(execute: stopSynth)
        }
    }

    public func stopSpeaking() {
        clearAudio()
    }

    public func speechSynthesizer(_ synthesizer: AVSpeechSynthesizer, didFinish utterance: AVSpeechUtterance) {
        let hasPCM: Bool = {
            lock.lock()
            defer { lock.unlock() }
            return pendingPCMCount > 0
        }()
        if !hasPCM {
            setSpeaking(false)
        }
    }

    public func speechSynthesizer(_ synthesizer: AVSpeechSynthesizer, didCancel utterance: AVSpeechUtterance) {
        let hasPCM: Bool = {
            lock.lock()
            defer { lock.unlock() }
            return pendingPCMCount > 0
        }()
        if !hasPCM {
            setSpeaking(false)
        }
    }

    private func ensurePlaybackStarted() {
        lock.lock()
        defer { lock.unlock() }
        guard !playbackStarted else { return }
        playbackEngine.attach(playerNode)
        playbackEngine.connect(playerNode, to: playbackEngine.mainMixerNode, format: pcmFormat)
        try? playbackEngine.start()
        playbackStarted = true
    }

    private func setSpeaking(_ value: Bool) {
        lock.lock()
        let changed = speaking != value
        speaking = value
        lock.unlock()
        if changed {
            onSpeakingStateChanged?(value)
        }
    }
}
