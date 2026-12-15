import AVFoundation
import Foundation

public final class MicAudioCapture: @unchecked Sendable {
    public typealias ChunkHandler = @Sendable (Data) -> Void
    public typealias LevelHandler = @Sendable (Double) -> Void

    private let engine = AVAudioEngine()
    private let lock = NSLock()
    private var isCapturing = false
    private var converter: AVAudioConverter?
    private let targetFormat = AVAudioFormat(
        commonFormat: .pcmFormatInt16,
        sampleRate: 24_000,
        channels: 1,
        interleaved: true
    )!

    public var onAudioChunk: ChunkHandler?
    public var onLevelChanged: LevelHandler?

    public init() {}

    @discardableResult
    public func start() -> Bool {
        guard AVCaptureDevice.authorizationStatus(for: .audio) == .authorized else {
            return false
        }
        lock.lock()
        if isCapturing {
            lock.unlock()
            return true
        }
        lock.unlock()

        let inputNode = engine.inputNode
        let inputFormat = inputNode.outputFormat(forBus: 0)
        guard inputFormat.sampleRate > 0, inputFormat.channelCount > 0 else {
            return false
        }
        guard let conv = AVAudioConverter(from: inputFormat, to: targetFormat) else {
            return false
        }

        lock.lock()
        converter = conv
        lock.unlock()

        inputNode.removeTap(onBus: 0)
        inputNode.installTap(onBus: 0, bufferSize: 2048, format: inputFormat) { [weak self] buffer, _ in
            self?.processInputBuffer(buffer)
        }

        do {
            try engine.start()
            lock.lock()
            isCapturing = true
            lock.unlock()
            return true
        } catch {
            inputNode.removeTap(onBus: 0)
            return false
        }
    }

    public func stop() {
        lock.lock()
        let active = isCapturing
        isCapturing = false
        converter = nil
        lock.unlock()

        if active {
            engine.inputNode.removeTap(onBus: 0)
            engine.stop()
        }
        onLevelChanged?(0.0)
    }

    private func processInputBuffer(_ buffer: AVAudioPCMBuffer) {
        lock.lock()
        let active = isCapturing
        let conv = converter
        lock.unlock()
        guard active, let conv else { return }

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
        var sumSq: Double = 0
        for i in 0..<sampleCount {
            let v = Double(int16Ptr[i]) / 32768.0
            sumSq += v * v
        }
        let rms = sqrt(sumSq / Double(max(1, sampleCount)))
        onLevelChanged?(min(1.0, rms * 4.5))

        let byteCount = sampleCount * MemoryLayout<Int16>.size
        let data = Data(bytes: int16Ptr, count: byteCount)
        onAudioChunk?(data)
    }
}

public final class SpeechManager: NSObject, @unchecked Sendable, AVSpeechSynthesizerDelegate {
    private let synthesizer = AVSpeechSynthesizer()
    private let lock = NSLock()
    private var speaking = false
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

    public override init() {
        super.init()
        synthesizer.delegate = self
    }

    public var isSpeaking: Bool {
        lock.lock()
        defer { lock.unlock() }
        return speaking || synthesizer.isSpeaking
    }

    public func speak(_ text: String) {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }

        DispatchQueue.main.async { [weak self] in
            guard let self else { return }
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
        setSpeaking(true)
        playerNode.scheduleBuffer(buffer) { [weak self] in
            self?.setSpeaking(false)
        }
        if !playerNode.isPlaying {
            playerNode.play()
        }
    }

    public func stopSpeaking() {
        DispatchQueue.main.async { [weak self] in
            guard let self else { return }
            if self.synthesizer.isSpeaking {
                self.synthesizer.stopSpeaking(at: .immediate)
            }
            self.playerNode.stop()
            self.setSpeaking(false)
        }
    }

    public func speechSynthesizer(_ synthesizer: AVSpeechSynthesizer, didFinish utterance: AVSpeechUtterance) {
        setSpeaking(false)
    }

    public func speechSynthesizer(_ synthesizer: AVSpeechSynthesizer, didCancel utterance: AVSpeechUtterance) {
        setSpeaking(false)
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
