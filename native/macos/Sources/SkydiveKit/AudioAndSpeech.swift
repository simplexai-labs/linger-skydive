import Accelerate
import AVFoundation
import CoreAudio
import Darwin
import Foundation
import Speech

#if SKYDIVE_VOICE_LAB
import OSLog

// Acoustic trials need endpoint timing, never audio or transcribed words.
private let endpointTrace = Logger(subsystem: "com.heylinger.skydive.codexpreview", category: "SpeechEndpoint")
#endif

public enum AudioOutputRoute: String, Codable, Sendable, Equatable {
    case speaker
    case headphones
}

/// CoreAudio default output route classifier so built-in/external speakers engage
/// acoustic echo gating while Bluetooth / wired headphones preserve full-duplex
/// barge-in (and keep `VoiceProcessingIO` bypassed so Bluetooth stays on A2DP).
public enum AudioRouteDetector {
    public static let headphoneDataSourceFourCC: UInt32 = 0x6864706E // 'hdpn'
    public static let internalSpeakerDataSourceFourCC: UInt32 = 0x6973706B // 'ispk'

    public static func classify(transportType: UInt32, dataSource: UInt32? = nil) -> AudioOutputRoute {
        if transportType == kAudioDeviceTransportTypeBluetooth ||
            transportType == kAudioDeviceTransportTypeBluetoothLE {
            return .headphones
        }
        if dataSource == headphoneDataSourceFourCC {
            return .headphones
        }
        if transportType == kAudioDeviceTransportTypeBuiltIn {
            return .speaker
        }
        return .speaker
    }

    public static func currentDefaultOutputRoute() -> AudioOutputRoute {
        var deviceID = AudioDeviceID(kAudioObjectUnknown)
        var size = UInt32(MemoryLayout<AudioDeviceID>.size)
        var defaultAddr = AudioObjectPropertyAddress(
            mSelector: kAudioHardwarePropertyDefaultOutputDevice,
            mScope: kAudioObjectPropertyScopeGlobal,
            mElement: kAudioObjectPropertyElementMain
        )
        let status = AudioObjectGetPropertyData(
            AudioObjectID(kAudioObjectSystemObject),
            &defaultAddr,
            0,
            nil,
            &size,
            &deviceID
        )
        guard status == noErr, deviceID != AudioDeviceID(kAudioObjectUnknown) else {
            return .speaker
        }

        var transportType: UInt32 = kAudioDeviceTransportTypeUnknown
        var transportSize = UInt32(MemoryLayout<UInt32>.size)
        var transportAddr = AudioObjectPropertyAddress(
            mSelector: kAudioDevicePropertyTransportType,
            mScope: kAudioObjectPropertyScopeGlobal,
            mElement: kAudioObjectPropertyElementMain
        )
        _ = AudioObjectGetPropertyData(deviceID, &transportAddr, 0, nil, &transportSize, &transportType)

        var dataSource: UInt32 = 0
        var sourceSize = UInt32(MemoryLayout<UInt32>.size)
        var sourceAddr = AudioObjectPropertyAddress(
            mSelector: kAudioDevicePropertyDataSource,
            mScope: kAudioObjectPropertyScopeOutput,
            mElement: kAudioObjectPropertyElementMain
        )
        let hasSource = AudioObjectGetPropertyData(deviceID, &sourceAddr, 0, nil, &sourceSize, &dataSource) == noErr
        return classify(transportType: transportType, dataSource: hasSource ? dataSource : nil)
    }
}

/// Deterministic speaker playout + acoustic decay tail tracker.
/// Suppresses speaker-to-mic self-interruption while audio plays out of built-in
/// speakers plus a 450 ms decay tail, releases immediately on `audio.clear`, and
/// stays wide open on headphones / Bluetooth A2DP.
public struct AcousticEchoGate: Sendable {
    public static let defaultTailMs: Double = 450.0

    public let tailMs: Double
    public private(set) var pendingBuffers: Int = 0
    public private(set) var synthSpeaking: Bool = false
    public private(set) var lastPlayoutEndedMonotonicMs: Double?

    public init(tailMs: Double = AcousticEchoGate.defaultTailMs) {
        self.tailMs = max(0.0, tailMs)
    }

    public var isPlaying: Bool {
        pendingBuffers > 0 || synthSpeaking
    }

    public mutating func bufferScheduled() {
        pendingBuffers += 1
        lastPlayoutEndedMonotonicMs = nil
    }

    @discardableResult
    public mutating func bufferPlayedBack(nowMs: Double = SkydiveProtocolConstants.monotonicNowMs()) -> Bool {
        let wasPlaying = isPlaying
        pendingBuffers = max(0, pendingBuffers - 1)
        if wasPlaying && !isPlaying {
            lastPlayoutEndedMonotonicMs = nowMs
            return true
        }
        return false
    }

    public mutating func setSynthSpeaking(_ active: Bool, nowMs: Double = SkydiveProtocolConstants.monotonicNowMs()) {
        let wasPlaying = isPlaying
        synthSpeaking = active
        if active {
            lastPlayoutEndedMonotonicMs = nil
        } else if wasPlaying && !isPlaying {
            lastPlayoutEndedMonotonicMs = nowMs
        }
    }

    public mutating func resetImmediate() {
        pendingBuffers = 0
        synthSpeaking = false
        lastPlayoutEndedMonotonicMs = nil
    }

    public func isPlayingOrInAcousticTail(nowMs: Double = SkydiveProtocolConstants.monotonicNowMs()) -> Bool {
        if isPlaying {
            return true
        }
        guard let endedAt = lastPlayoutEndedMonotonicMs else {
            return false
        }
        let elapsed = nowMs - endedAt
        return elapsed >= 0.0 && elapsed < tailMs
    }

    public func shouldGateMicInput(
        route: AudioOutputRoute,
        nowMs: Double = SkydiveProtocolConstants.monotonicNowMs()
    ) -> Bool {
        guard route == .speaker else { return false }
        return isPlayingOrInAcousticTail(nowMs: nowMs)
    }
}

public enum VoiceSttMode: String, Codable, Sendable, Equatable {
    case native
    case server
}

public enum VADEvent: Equatable, Sendable {
    case none
    case speechStarted
    case speculativePause(pauseMs: Double)
    case speechResumed
    case utteranceEnded(reason: String)
    case idleReset
}

/// Pure deterministic Voice Activity Detection endpointing on 40 ms RMS frames.
/// Detects speech onset, early speculative pauses (~360-400 ms) with speech-resumed
/// cancellation, commits after trailing silence (~1.2 s), reports the maximum
/// utterance duration (25 s) separately, and resets prolonged idle silence.
public struct VoiceActivityEndpointDetector: Sendable {
    public let speechStartThreshold: Double
    public let speechContinueThreshold: Double
    public let minSpeechChunks: Int
    public let speculativePauseChunks: Int
    public let silenceCommitChunks: Int
    public let maxUtteranceChunks: Int
    public let idleWatchdogChunks: Int
    public let chunkDurationMs: Double

    public private(set) var inSpeech: Bool = false
    public private(set) var noiseFloor: Double = 0.08
    private var speechOnsetChunks: Int = 0
    private var utteranceChunks: Int = 0
    private var trailingSilenceChunks: Int = 0
    private var speculativePauseEmitted: Bool = false
    private var idleChunks: Int = 0

    public init(
        speechStartThreshold: Double = 0.16,
        speechContinueThreshold: Double = 0.10,
        minSpeechChunks: Int = 3,
        speculativePauseChunks: Int = 10,
        silenceCommitChunks: Int = 30,
        maxUtteranceChunks: Int = 625,
        idleWatchdogChunks: Int = 500,
        initialNoiseFloor: Double = 0.08,
        chunkDurationMs: Double = 40.0
    ) {
        self.speechStartThreshold = speechStartThreshold
        self.speechContinueThreshold = speechContinueThreshold
        self.minSpeechChunks = max(1, minSpeechChunks)
        self.silenceCommitChunks = max(1, silenceCommitChunks)
        self.speculativePauseChunks = max(0, speculativePauseChunks)
        self.maxUtteranceChunks = max(10, maxUtteranceChunks)
        self.idleWatchdogChunks = max(10, idleWatchdogChunks)
        self.noiseFloor = max(0.04, min(0.45, initialNoiseFloor))
        self.chunkDurationMs = max(1.0, chunkDurationMs)
    }

    public mutating func reset() {
        inSpeech = false
        speechOnsetChunks = 0
        utteranceChunks = 0
        trailingSilenceChunks = 0
        speculativePauseEmitted = false
        idleChunks = 0
    }

    func requiresDelivery(_ level: Double) -> Bool {
        inSpeech || speechOnsetChunks > 0 || level >= max(speechContinueThreshold, noiseFloor + 0.06)
    }

    func containsSpeech(_ level: Double) -> Bool {
        level >= max(speechContinueThreshold, min(0.65, noiseFloor + 0.06))
    }

    public mutating func processLevel(_ level: Double) -> VADEvent {
        let clamped = max(0.0, min(1.0, level))
        let effectiveStart = max(speechStartThreshold, min(0.75, noiseFloor + 0.12))

        if !inSpeech {
            if clamped >= effectiveStart {
                speechOnsetChunks += 1
                idleChunks = 0
                if speechOnsetChunks >= minSpeechChunks {
                    inSpeech = true
                    utteranceChunks = speechOnsetChunks
                    trailingSilenceChunks = 0
                    speculativePauseEmitted = false
                    speechOnsetChunks = 0
                    return .speechStarted
                }
                return .none
            }
            speechOnsetChunks = 0
            // Adapt ambient noise floor during non-speech so real MacBook room/AC noise
            // never prevents silence endpointing.
            noiseFloor = max(0.04, min(0.45, noiseFloor * 0.92 + min(clamped, noiseFloor + 0.12) * 0.08))
            idleChunks += 1
            if idleChunks >= idleWatchdogChunks {
                idleChunks = 0
                return .idleReset
            }
            return .none
        }

        utteranceChunks += 1
        if utteranceChunks >= maxUtteranceChunks {
            reset()
            return .utteranceEnded(reason: "max_utterance")
        }
        if !containsSpeech(clamped) {
            trailingSilenceChunks += 1
            if trailingSilenceChunks >= silenceCommitChunks {
                reset()
                return .utteranceEnded(reason: "silence")
            }
            if !speculativePauseEmitted &&
                speculativePauseChunks > 0 &&
                speculativePauseChunks < silenceCommitChunks &&
                trailingSilenceChunks == speculativePauseChunks {
                speculativePauseEmitted = true
                return .speculativePause(pauseMs: Double(trailingSilenceChunks) * chunkDurationMs)
            }
        } else {
            trailingSilenceChunks = 0
            if speculativePauseEmitted {
                speculativePauseEmitted = false
                return .speechResumed
            }
        }
        return .none
    }
}

public enum SpeechRecoveryAction: Equatable, Sendable {
    case retry(useOnDevice: Bool, delaySeconds: TimeInterval)
    case stopUnavailable(String)
}

/// Deterministic error-recovery policy for `SFSpeechRecognizer`:
/// falls back from `requiresOnDeviceRecognition = true` to standard recognition on an
/// immediate empty-transcript failure (e.g., undownloaded offline dictation asset) and
/// bounds consecutive empty-transcript retries so recognition never spins indefinitely.
public struct SpeechErrorRecoveryPolicy: Sendable {
    public private(set) var preferOnDevice: Bool = true
    public private(set) var consecutiveImmediateErrors: Int = 0
    public let maxConsecutiveImmediateErrors: Int

    public init(maxConsecutiveImmediateErrors: Int = 4) {
        self.maxConsecutiveImmediateErrors = max(1, maxConsecutiveImmediateErrors)
    }

    public mutating func reset() {
        preferOnDevice = true
        consecutiveImmediateErrors = 0
    }

    public mutating func noteTranscriptReceived() {
        consecutiveImmediateErrors = 0
    }

    public mutating func evaluateError(hadTranscriptInTask: Bool, usedOnDevice: Bool) -> SpeechRecoveryAction {
        if hadTranscriptInTask {
            consecutiveImmediateErrors = 0
            return .retry(useOnDevice: preferOnDevice, delaySeconds: 0.25)
        }
        if usedOnDevice && preferOnDevice {
            preferOnDevice = false
            consecutiveImmediateErrors += 1
            if consecutiveImmediateErrors >= maxConsecutiveImmediateErrors {
                return .stopUnavailable("speech_recognition_error")
            }
            return .retry(useOnDevice: false, delaySeconds: 0.15)
        }
        consecutiveImmediateErrors += 1
        if consecutiveImmediateErrors >= maxConsecutiveImmediateErrors {
            return .stopUnavailable("speech_recognition_error")
        }
        return .retry(useOnDevice: preferOnDevice, delaySeconds: 0.25 * Double(consecutiveImmediateErrors))
    }
}

/// Built-in zero-config macOS on-device speech recognizer backed by `Speech.framework`.
/// Guards TCC access behind `NSSpeechRecognitionUsageDescription` so unsigned/CLI runs
/// without an app bundle never crash, prefers on-device Apple Silicon recognition with
/// automatic fallback when offline assets are absent, and deduplicates final utterances.
/// Apple Speech may finalize several segments before the microphone's endpoint.
/// This buffer is owned by the recognizer lock, just like its generation.
struct HeldDictation {
    // Only already gated 24 kHz mono audio may cross a decoder handoff.
    // Retain a short quiet attack, then at most 24 x 40 ms (46,080 bytes).
    struct Handoff {
        struct Packet {
            let data: Data
            let time: Double
        }
        private(set) var packets = [Packet]()
        private var bytes = 0
        private(set) var hasSpeech = false
        var restartAfterEnd: Bool?

        func fresh(at ms: Double) -> Bool {
            guard let first = packets.first else { return true }
            return (0...960).contains(ms - first.time)
        }

        mutating func append(_ pcm: Data, speech: Bool, at ms: Double) -> Bool {
            guard !pcm.isEmpty, pcm.count.isMultiple(of: 2), pcm.count <= PCMChunker.defaultChunkBytes,
                  ms.isFinite, ms >= (packets.last?.time ?? ms) else { return false }
            if !hasSpeech {
                while !fresh(at: ms) || (!speech && packets.count == 3) { bytes -= packets.removeFirst().data.count }
            }
            guard fresh(at: ms), packets.count < 24, bytes + pcm.count <= 24 * PCMChunker.defaultChunkBytes else { return false }
            hasSpeech = hasSpeech || speech
            packets.append(Packet(data: pcm, time: ms))
            bytes += pcm.count
            return true
        }
    }

    let untilRelease: Bool
    private var parts = [String]()
    private(set) var pending: UInt64?
    private(set) var handoff: Handoff?
    private(set) var confirmedEnd = false
    private(set) var hasVoicedInput = false
    private var idleReset = false

    init(untilRelease: Bool = false) { self.untilRelease = untilRelease }

    var hasBufferedWords: Bool { !parts.isEmpty }

    mutating func noteVoicedInput() { hasVoicedInput = true }

    // Only a successful blank result on a genuinely silent request can
    // wait for the next onset without consuming the decoder's error budget.
    mutating func recoverEmptyRequest(failed: Bool, hadTranscript: Bool, usedOnDevice: Bool,
                                      policy: inout SpeechErrorRecoveryPolicy) -> SpeechRecoveryAction? {
        guard !hasVoicedInput, !hadTranscript, !hasBufferedWords else {
            _ = finish(commit: false)
            return .stopUnavailable("speech_unconfirmed")
        }
        guard failed else {
            startHandoff()
            return nil
        }
        return policy.evaluateError(hadTranscriptInTask: false, usedOnDevice: usedOnDevice)
    }

    mutating func appendFinal(_ text: String) {
        guard !text.isEmpty else { return }
        parts.append(text)
        confirmedEnd = true
        if pending == nil { handoff = Handoff() }
    }

    func preview(_ partial: String) -> String {
        (parts + (partial.isEmpty ? [] : [partial])).joined(separator: " ")
    }

    enum Delivery: Equatable { case active, queued, restart, gap }

    mutating func deliver(_ pcm: Data, speech: Bool, at ms: Double) -> Delivery {
        guard let hadSpeech = handoff?.hasSpeech else { return .active }
        guard handoff?.append(pcm, speech: speech, at: ms) == true else {
            _ = finish(commit: false)
            return .gap
        }
        return pending == nil && !hadSpeech && speech ? .restart : .queued
    }

    mutating func startHandoff() { handoff = Handoff() }

    mutating func deferEnd(restartAfter: Bool) {
        guard handoff?.restartAfterEnd != false else { return }
        handoff?.restartAfterEnd = restartAfter
    }

    mutating func resumeIfSpoken(generation: UInt64, confirmed: Bool, hadTranscript: Bool) -> Bool {
        guard pending == generation, handoff?.hasSpeech == true else { return false }
        // A watchdog rotation has no command to confirm. Audio received
        // after endAudio belongs exclusively to the next request.
        let silent = idleReset && !hasVoicedInput && !hadTranscript && !hasBufferedWords
        guard (confirmed && confirmedEnd) || silent else { return false }
        pending = nil
        idleReset = false
        return true
    }

    mutating func takeHandoff() -> Handoff? {
        defer { handoff = nil }
        hasVoicedInput = handoff?.hasSpeech == true
        if hasVoicedInput { confirmedEnd = false }
        return handoff
    }

    mutating func finish(commit: Bool) -> String? {
        defer {
            parts.removeAll(); pending = nil; handoff = nil
            confirmedEnd = false; hasVoicedInput = false; idleReset = false
        }
        guard commit, confirmedEnd, !parts.isEmpty, handoff?.hasSpeech != true else { return nil }
        return parts.joined(separator: " ")
    }

    mutating func waitForFinal(generation: UInt64, idleReset: Bool = false) {
        pending = generation
        self.idleReset = idleReset
        if handoff == nil { handoff = Handoff() }
    }

    mutating func resolve(generation: UInt64, partial: String, commit: Bool) -> String? {
        guard pending == generation else { return nil }
        // A final result clears latestTranscript. A remaining partial can
        // still contain an unfinished negation or correction.
        return finish(commit: commit && partial.isEmpty)
    }
}

// The permission dialog belongs to a listening session. Pausing for
// playback rotates the recognizer generation but does not end that session.
struct SpeechPrompt {
    enum Decision: Equatable { case ignore, denied, waitForResume, start(UInt64) }
    var pending: UInt64?

    mutating func resolve(_ id: UInt64, authorized: Bool, listening: Bool,
                          paused: Bool, generation: UInt64) -> Decision {
        guard pending == id else { return .ignore }
        pending = nil
        guard listening else { return .ignore }
        guard authorized else { return .denied }
        return paused ? .waitForResume : .start(generation)
    }
}

public final class NativeSpeechTranscriber: @unchecked Sendable {
    public typealias TranscriptHandler = @Sendable (String) -> Void
    public typealias UnavailableHandler = @Sendable (String) -> Void

    private let lock = NSLock()
    private let timerQueue = DispatchQueue(label: "com.heylinger.skydive.speech.timer", qos: .userInitiated)
    private var recognizer: SFSpeechRecognizer?
    private var dictationLocale: Locale?
    private var recognitionRequest: SFSpeechAudioBufferRecognitionRequest?
    private var recognitionTask: SFSpeechRecognitionTask?
    private var isListening = false
    private var isPausedForTTS = false
    private var prompt = SpeechPrompt()
    private var generation: UInt64 = 0 {
        didSet { discardAlternateStop() }
    }
    private var alternateStop: AlternateStopRecognition?
    private var alternateText: String?
    private var onsetPackets: [Data] = []
    private var latestTranscript: String = ""
    private var submittedForGeneration = false
    private var hadTranscriptInCurrentTask = false
    private var errorRecovery = SpeechErrorRecoveryPolicy()
    private var dictation = HeldDictation()
    private var releaseCheck: (@Sendable () -> Bool)?

    var onAlternateStop: (@Sendable (String, UInt64) -> Void)?
    public var onPartialTranscript: TranscriptHandler?
    public var onFinalTranscript: TranscriptHandler?
    public var onUnavailable: UnavailableHandler?

    public init() {}

    /// True only when running inside a real macOS `.app` bundle that declares
    /// `NSSpeechRecognitionUsageDescription` (prevents TCC `SIGABRT` in CLI / `xctest` binaries).
    public static func hasSpeechUsageDescription(bundle: Bundle = .main) -> Bool {
        hasSpeechUsageDescription(
            bundleExtension: bundle.bundleURL.pathExtension,
            usageDescription: bundle.object(forInfoDictionaryKey: "NSSpeechRecognitionUsageDescription") as? String
        )
    }

    public static func hasSpeechUsageDescription(bundleExtension: String, usageDescription: String?) -> Bool {
        guard bundleExtension.lowercased() == "app",
              let desc = usageDescription else {
            return false
        }
        return !desc.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }

    /// Resolves the preferred recognizer locale (system locale first for Chinese/English/etc.,
    /// falling back to `en-US` if unsupported).
    public static func preferredLocale(current: Locale = .current) -> Locale {
        if SFSpeechRecognizer(locale: current) != nil {
            return current
        }
        return Locale(identifier: "en-US")
    }

    static func startupFailure(for status: SFSpeechRecognizerAuthorizationStatus,
                               canPrompt: @autoclosure () -> Bool) -> String? {
        switch status {
        case .authorized: return nil
        case .notDetermined: return canPrompt() ? nil : "missing_speech_usage_description"
        case .denied, .restricted: return "speech_recognition_denied"
        @unknown default: return "speech_recognition_unavailable"
        }
    }

    static var startupFailure: String? {
        guard hasSpeechUsageDescription() else { return "missing_speech_usage_description" }
        return startupFailure(for: SFSpeechRecognizer.authorizationStatus(), canPrompt: AudioPrivacyPrompt.speech.canPrompt)
    }

    public func startListening(untilRelease: Bool = false) {
        startListening(untilRelease: untilRelease, onAuthorized: nil)
    }

    func startListening(untilRelease: Bool = false, onAuthorized: (@Sendable () -> Void)?) {
        cancelPendingRelease()
        guard Self.hasSpeechUsageDescription() else {
            onUnavailable?("missing_speech_usage_description")
            return
        }
        let authStatus = SFSpeechRecognizer.authorizationStatus()
        if let failure = Self.startupFailure(for: authStatus, canPrompt: AudioPrivacyPrompt.speech.canPrompt) {
            onUnavailable?(failure)
            return
        }

        lock.lock()
        generation &+= 1
        let started = generation
        prompt.pending = authStatus == .notDetermined ? started : nil
        dictationLocale = nil
        dictation = HeldDictation(untilRelease: untilRelease)
        isListening = true
        isPausedForTTS = false
        errorRecovery.reset()
        lock.unlock()

        if authStatus == .authorized {
            beginRecognitionTask(ifCurrent: started)
            onAuthorized?()
        } else {
            SFSpeechRecognizer.requestAuthorization { [weak self] status in
                DispatchQueue.main.async { [weak self] in
                    guard let self else { return }
                    let decision = self.lock.withLock {
                        self.prompt.resolve(started, authorized: status == .authorized, listening: self.isListening,
                                            paused: self.isPausedForTTS, generation: self.generation)
                    }
                    switch decision {
                    case .ignore: return
                    case .denied: self.onUnavailable?("speech_recognition_denied")
                    case .waitForResume: onAuthorized?()
                    case .start(let current):
                        self.beginRecognitionTask(ifCurrent: current)
                        onAuthorized?()
                    }
                }
            }
        }
    }

    // Feed the same post-gate signal used by VAD. Never tee the original
    // hardware tap into recognition during speaker playback.
    static func pcmBuffer(_ pcm: Data) -> AVAudioPCMBuffer? {
        guard !pcm.isEmpty, pcm.count % 2 == 0,
              let n = AVAudioFrameCount(exactly: pcm.count / 2),
              let format = AVAudioFormat(commonFormat: .pcmFormatInt16, sampleRate: 24_000,
                                         channels: 1, interleaved: false),
              let buffer = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: n),
              let dst = buffer.int16ChannelData?[0] else { return nil }
        buffer.frameLength = n
        pcm.copyBytes(to: UnsafeMutableRawBufferPointer(start: dst, count: pcm.count))
        return buffer
    }

    @discardableResult
    func appendPCM16(_ pcm: Data, listenForStop: Bool, containsSpeech: Bool? = nil) -> Bool {
        guard let buffer = Self.pcmBuffer(pcm) else { return false }
        // A manual release may flush a short final packet outside the VAD loop.
        let voiced = containsSpeech ?? (PCMChunker.normalizedRmsLevel(pcm16: pcm) >= VoiceActivityEndpointDetector().speechContinueThreshold)
        var restart: UInt64?
        let accepted = lock.withLock { () -> Bool in
            guard isListening, !isPausedForTTS else { return false }
            switch dictation.deliver(pcm, speech: voiced, at: SkydiveProtocolConstants.monotonicNowMs()) {
            case .active:
                guard !submittedForGeneration, let recognitionRequest else { return false }
                if voiced { dictation.noteVoicedInput() }
                recognitionRequest.append(buffer)
            case .queued: break
            case .restart:
                #if SKYDIVE_VOICE_LAB
                endpointTrace.notice("handoff gen=\(self.generation) buffered=\(self.dictation.hasBufferedWords)")
                #endif
                restart = generation
            case .gap:
                #if SKYDIVE_VOICE_LAB
                endpointTrace.notice("gap gen=\(self.generation)")
                #endif
                generation &+= 1
                submittedForGeneration = true
                releaseCheck = nil
                return false
            }
            if !listenForStop || pcm.count != PCMChunker.defaultChunkSamples * 2 {
                discardAlternateStop()
            } else if let alternateStop {
                alternateStop.append(pcm)
            } else {
                // Include the attack preceding the three 40 ms VAD chunks.
                if onsetPackets.count >= 7 { onsetPackets.removeFirst() }
                onsetPackets.append(pcm)
            }
            return true
        }
        if let restart { beginRecognitionTask(ifCurrent: restart) }
        return accepted
    }

    // All decoder state is scoped to the primary request under its lock.
    private func discardAlternateStop() {
        alternateStop = nil
        alternateText = nil
        onsetPackets.removeAll()
    }

    func recognizeAlternateStop(sequence: UInt64) {
        lock.withLock {
            guard isListening, !isPausedForTTS, let primary = recognizer?.locale,
                  recognitionRequest != nil || dictation.handoff != nil,
                  !onsetPackets.isEmpty, alternateStop == nil else { return }
            let token = generation
            alternateStop = AlternateStopRecognition(primary: primary, sequence: sequence) { [weak self] text in
                guard let self else { return }
                let current = self.lock.withLock {
                    guard self.generation == token, self.alternateStop?.sequence == sequence,
                          self.isListening, !self.isPausedForTTS,
                          self.recognitionRequest != nil || self.dictation.handoff != nil else { return false }
                    self.alternateText = text
                    return true
                }
                if current { self.onAlternateStop?(text, sequence) }
            }
            for packet in onsetPackets { alternateStop?.append(packet) }
            onsetPackets.removeAll()
        }
    }

    func cancelAlternateStop() {
        lock.withLock { discardAlternateStop() }
    }

    func finishAlternateStopInput() {
        lock.withLock { alternateStop?.finishInput() }
    }

    public func appendAudioBuffer(_ buffer: AVAudioPCMBuffer) {
        let req = lock.withLock { () -> SFSpeechAudioBufferRecognitionRequest? in
            guard isListening, !isPausedForTTS, recognitionRequest != nil, dictation.pending == nil else { return nil }
            // Untagged buffers cannot establish that the request was silent.
            dictation.noteVoicedInput()
            return recognitionRequest
        }
        req?.append(buffer)
    }

    var hasUnsubmittedSpeech: Bool {
        lock.withLock {
            dictation.pending != nil || (isListening && (hadTranscriptInCurrentTask || dictation.hasBufferedWords))
        }
    }

    /// Returns the latest non-empty partial transcript for the active utterance, if any.
    public func currentPartialTranscript(alternateFor sequence: UInt64? = nil) -> String? {
        lock.withLock {
            guard isListening, !isPausedForTTS else { return nil }
            if let sequence { return alternateStop?.sequence == sequence ? alternateText : nil }
            guard dictation.pending == nil, dictation.handoff?.hasSpeech != true else { return nil }
            let text = dictation.preview(latestTranscript).trimmingCharacters(in: .whitespacesAndNewlines)
            return text.isEmpty ? nil : text
        }
    }

    public func pauseForTTS() {
        let (oldReq, oldTask) = lock.withLock {
            () -> (SFSpeechAudioBufferRecognitionRequest?, SFSpeechRecognitionTask?) in
            isPausedForTTS = true
            if dictation.handoff?.restartAfterEnd == false { isListening = false }
            _ = dictation.finish(commit: false)
            releaseCheck = nil
            generation &+= 1
            latestTranscript = ""
            submittedForGeneration = true
            let tuple = (recognitionRequest, recognitionTask)
            recognitionRequest = nil
            recognitionTask = nil
            return tuple
        }
        oldReq?.endAudio()
        oldTask?.cancel()
    }

    public func resumeAfterTTS() {
        let restart = lock.withLock { () -> UInt64? in
            guard isPausedForTTS else { return nil }
            isPausedForTTS = false
            return isListening && prompt.pending == nil ? generation : nil
        }
        if let restart, Self.hasSpeechUsageDescription(), SFSpeechRecognizer.authorizationStatus() == .authorized {
            beginRecognitionTask(ifCurrent: restart)
        }
    }

    /// Silence ends audio, not recognition. A partial may still be corrected.
    public func finishCurrentUtterance(restartAfter: Bool, idleReset: Bool = false,
                                       canSubmit: @escaping @Sendable () -> Bool = { true }) {
        _ = requestFinalOnRelease(restartAfter: restartAfter, idleReset: idleReset, canSubmit: canSubmit)
    }

    private func requestFinalOnRelease(restartAfter: Bool, idleReset: Bool = false,
                                       canSubmit: @escaping @Sendable () -> Bool) -> Bool {
        let pending = lock.withLock { () -> (UInt64, SFSpeechAudioBufferRecognitionRequest?, Bool)? in
            guard !isPausedForTTS, !restartAfter || !dictation.untilRelease else { return nil }
            if isListening, dictation.handoff?.hasSpeech == true {
                // The user released during a decoder transition. Seal only
                // after those audio packets have reached the next request.
                dictation.deferEnd(restartAfter: restartAfter)
                let previous = releaseCheck
                releaseCheck = { previous?() != false && canSubmit() }
                return (generation, nil, false)
            }
            if let token = dictation.pending {
                // A manual stop may follow the silence endpoint for the same utterance.
                if !restartAfter {
                    isListening = false
                    let previous = releaseCheck
                    releaseCheck = { previous?() == true && canSubmit() }
                }
                return (token, nil, false)
            }
            guard isListening else { return nil }
            let confirmed = dictation.confirmedEnd && dictation.handoff != nil
            guard confirmed || (!submittedForGeneration && recognitionRequest != nil) else { return nil }
            discardAlternateStop()
            #if SKYDIVE_VOICE_LAB
            endpointTrace.notice("seal gen=\(self.generation) idle=\(idleReset) confirmed=\(confirmed) partial=\(self.hadTranscriptInCurrentTask)")
            #endif
            dictation.waitForFinal(generation: generation, idleReset: idleReset && restartAfter)
            releaseCheck = canSubmit
            isListening = restartAfter
            return (generation, recognitionRequest, confirmed)
        }
        guard let (token, request, confirmed) = pending else { return false }
        if confirmed {
            resolveRelease(token, confirmed: true)
            return true
        }
        guard let request else { return true }
        endRequest(request, generation: token)
        return true
    }

    private func endRequest(_ request: SFSpeechAudioBufferRecognitionRequest, generation token: UInt64) {
        request.endAudio()
        timerQueue.asyncAfter(deadline: .now() + 1.5) { [weak self] in
            self?.resolveRelease(token, confirmed: false)
        }
    }

    public func cancelPendingRelease(discardCurrentRequest: Bool = false) {
        // Cancellation races both a pending decoder and a confirmed final
        // already queued on main. Retire either under the same lock.
        let retired = lock.withLock { () -> (SFSpeechRecognitionTask?, UInt64?)? in
            guard dictation.handoff != nil || submittedForGeneration || dictation.hasVoicedInput || dictation.hasBufferedWords ||
                    hadTranscriptInCurrentTask || (discardCurrentRequest && recognitionRequest != nil)
            else { return nil }
            if dictation.handoff?.restartAfterEnd == false { isListening = false }
            generation &+= 1
            _ = dictation.finish(commit: false)
            latestTranscript = ""
            hadTranscriptInCurrentTask = false
            submittedForGeneration = true
            recognitionRequest = nil
            releaseCheck = nil
            discardAlternateStop()
            defer { recognitionTask = nil }
            return (recognitionTask, isListening && !isPausedForTTS ? generation : nil)
        }
        retired?.0?.cancel()
        if let token = retired?.1 {
            DispatchQueue.main.async { [weak self] in self?.beginRecognitionTask(ifCurrent: token) }
        }
    }

    /// A timeout or decoder error is never permission to submit buffered words.
    private func resolveRelease(_ token: UInt64, confirmed: Bool) {
        DispatchQueue.main.async { [weak self] in self?.completeRelease(token, confirmed: confirmed) }
    }

    private func completeRelease(_ token: UInt64, confirmed: Bool) {
        var resume = false
        let resolution = lock.withLock { () -> (String?, SFSpeechRecognitionTask?, (@Sendable () -> Bool)?, UInt64, Bool)? in
            guard generation == token, dictation.pending == token else { return nil }
            if latestTranscript.isEmpty, dictation.resumeIfSpoken(
                generation: token, confirmed: confirmed, hadTranscript: hadTranscriptInCurrentTask
            ) {
                resume = true
                return nil
            }
            let report = hadTranscriptInCurrentTask || !latestTranscript.isEmpty ||
                dictation.hasBufferedWords || dictation.handoff?.hasSpeech == true
            if dictation.handoff?.restartAfterEnd == false { isListening = false }
            let text = dictation.resolve(generation: token, partial: latestTranscript, commit: confirmed)
            #if SKYDIVE_VOICE_LAB
            endpointTrace.notice("resolve gen=\(token) confirmed=\(confirmed) ready=\(text != nil) report=\(report)")
            #endif
            generation &+= 1
            if isListening { dictation.startHandoff() }
            latestTranscript = ""
            submittedForGeneration = true
            recognitionRequest = nil
            defer { recognitionTask = nil; releaseCheck = nil }
            return (text, recognitionTask, releaseCheck, generation, report)
        }
        if resume { beginRecognitionTask(ifCurrent: token); return }
        guard let (text, task, check, current, report) = resolution else { return }
        task?.cancel()
        // On main, recheck cancellation after the host's privacy check.
        if check?() == true, lock.withLock({ generation == current }) {
            if let text { onFinalTranscript?(text) }
            else if report { onUnavailable?("speech_unconfirmed") }
        }
        if lock.withLock({ generation == current && isListening && !isPausedForTTS }) {
            beginRecognitionTask(ifCurrent: current)
        }
    }

    public func stopListening(commitPending: Bool, canSubmit: @escaping @Sendable () -> Bool = { true }) {
        if commitPending && requestFinalOnRelease(restartAfter: false, canSubmit: canSubmit) { return }
        let (oldReq, oldTask) = lock.withLock {
            () -> (SFSpeechAudioBufferRecognitionRequest?, SFSpeechRecognitionTask?) in
            isListening = false
            isPausedForTTS = false
            prompt.pending = nil
            generation &+= 1
            latestTranscript = ""
            submittedForGeneration = true
            let tuple = (recognitionRequest, recognitionTask)
            recognitionRequest = nil
            recognitionTask = nil
            releaseCheck = nil
            _ = dictation.finish(commit: false)
            return tuple
        }
        oldReq?.endAudio()
        oldTask?.cancel()
    }

    /// An audio cap can cut off a correction. Drop the partial now, but let
    /// the main queue tear down the tap, never the tap callback itself.
    func discardOverlongUtterance() {
        stopListening(commitPending: false)
        let stopped = lock.withLock { generation }
        DispatchQueue.main.async { [weak self] in
            guard let self, self.lock.withLock({ self.generation == stopped && !self.isListening }) else { return }
            self.onUnavailable?("speech_unconfirmed")
        }
    }

    private func beginRecognitionTask(ifCurrent expected: UInt64? = nil) {
        if let expected, !lock.withLock({ generation == expected && isListening && !isPausedForTTS }) { return }
        // Input source services require the main thread. Freeze the selected
        // language for one listening session, including recognition restarts.
        let token = lock.withLock { generation }
        guard Thread.isMainThread else {
            DispatchQueue.main.async { [weak self] in self?.beginRecognitionTask(ifCurrent: expected ?? token) }
            return
        }
        let locale = lock.withLock { dictationLocale } ?? DictationLanguage.current() ?? Self.preferredLocale()
        guard let rec = SFSpeechRecognizer(locale: locale), rec.isAvailable else {
            onUnavailable?("speech_recognizer_unavailable")
            return
        }

        let (myGen, useOnDevice, oldReq, oldTask) = lock.withLock {
            () -> (UInt64, Bool, SFSpeechAudioBufferRecognitionRequest?, SFSpeechRecognitionTask?) in
            guard isListening, !isPausedForTTS, dictation.pending == nil,
                  expected == generation || (expected == nil && dictation.handoff == nil) else {
                return (0, false, nil, nil)
            }
            generation &+= 1
            let g = generation
            let prev = (recognitionRequest, recognitionTask)
            let onDevice = rec.supportsOnDeviceRecognition && errorRecovery.preferOnDevice
            recognizer = rec
            dictationLocale = locale
            recognitionRequest = nil
            recognitionTask = nil
            latestTranscript = ""
            submittedForGeneration = false
            hadTranscriptInCurrentTask = false
            return (g, onDevice, prev.0, prev.1)
        }
        oldReq?.endAudio()
        oldTask?.cancel()
        guard myGen != 0 else { return }

        let request = SFSpeechAudioBufferRecognitionRequest()
        request.shouldReportPartialResults = true
        request.contextualStrings = ["Stop", "Cancel", "\u{505c}", "\u{505c}\u{6b62}", "\u{505c}\u{4e0b}",
                                     "\u{53d6}\u{6d88}", "Don't stop", "\u{4e0d}\u{8981}\u{505c}"]
        #if SKYDIVE_VOICE_LAB
        // The acoustic trial must never send room audio to a remote service.
        guard rec.supportsOnDeviceRecognition else {
            onUnavailable?("speech_recognizer_unavailable")
            return
        }
        request.requiresOnDeviceRecognition = true
        let chinese = rec.locale.language.languageCode?.identifier == "zh"
        endpointTrace.notice("begin gen=\(myGen) chinese=\(chinese)")
        #else
        request.requiresOnDeviceRecognition = useOnDevice
        #endif
        if #available(macOS 14.0, *) {
            // Preserve literal command boundaries. Punctuation may turn an
            // imperative into a question before intent classification.
            request.addsPunctuation = false
        }

        var seal = false
        var missingAudio = false
        let stillCurrent = lock.withLock { () -> Bool in
            guard generation == myGen, isListening, !isPausedForTTS else { return false }
            if let queued = dictation.takeHandoff() {
                // Drain under the same lock as live delivery, in arrival order.
                let buffers = queued.packets.compactMap { Self.pcmBuffer($0.data) }
                guard queued.fresh(at: SkydiveProtocolConstants.monotonicNowMs()),
                      buffers.count == queued.packets.count else {
                    missingAudio = true
                    _ = dictation.finish(commit: false)
                    return false
                }
                for buffer in buffers { request.append(buffer) }
                if let restart = queued.restartAfterEnd {
                    seal = true
                    dictation.waitForFinal(generation: myGen)
                    isListening = restart
                }
            }
            recognitionRequest = request
            return true
        }
        if missingAudio { discardOverlongUtterance() }
        guard stillCurrent else { return }

        let task = rec.recognitionTask(with: request) { [weak self] result, error in
            guard let self else { return }
            if let result, error == nil {
                let text = result.bestTranscription.formattedString
                    .trimmingCharacters(in: .whitespacesAndNewlines)
                if !text.isEmpty {
                    let preview = self.lock.withLock { () -> String? in
                        guard self.generation == myGen, !self.submittedForGeneration else { return nil }
                        #if SKYDIVE_VOICE_LAB
                        if !self.hadTranscriptInCurrentTask || result.isFinal {
                            endpointTrace.notice("words gen=\(myGen) final=\(result.isFinal)")
                        }
                        #endif
                        self.latestTranscript = text
                        self.hadTranscriptInCurrentTask = true
                        self.errorRecovery.noteTranscriptReceived()
                        if result.isFinal {
                            self.discardAlternateStop()
                            self.submittedForGeneration = true
                            self.latestTranscript = ""
                            self.recognitionRequest = nil
                            self.recognitionTask = nil
                            self.dictation.appendFinal(text)
                            if self.dictation.pending == myGen {
                                self.resolveRelease(myGen, confirmed: true)
                                return nil
                            }
                        }
                        guard self.dictation.pending == nil else { return nil }
                        return self.dictation.preview(self.latestTranscript)
                    }
                    // Even an early final can be a stop word. Only the VAD or
                    // manual endpoint can publish a command to the host.
                    if let preview { self.onPartialTranscript?(preview) }
                    return
                }
            }
            if error != nil || result?.isFinal == true {
                let recovery: SpeechRecoveryAction? = self.lock.withLock { () -> SpeechRecoveryAction? in
                    guard self.generation == myGen, !self.submittedForGeneration else { return nil }
                    #if SKYDIVE_VOICE_LAB
                    let code = (error as NSError?)?.code ?? 0
                    let segments = result?.bestTranscription.segments.count ?? 0
                    let alternatives = result?.transcriptions.count ?? 0
                    endpointTrace.notice("empty gen=\(myGen) error=\(code) partial=\(self.hadTranscriptInCurrentTask) buffered=\(self.dictation.hasBufferedWords) segments=\(segments) alternatives=\(alternatives)")
                    #endif
                    // A failed callback may carry text. It is evidence against
                    // silence, never a transcript to publish.
                    if error != nil, let result,
                       !result.bestTranscription.formattedString.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                        self.hadTranscriptInCurrentTask = true
                    }
                    self.submittedForGeneration = true
                    if self.dictation.pending == myGen {
                        self.resolveRelease(myGen, confirmed: false)
                        return nil
                    }
                    self.discardAlternateStop()
                    self.recognitionRequest = nil
                    self.recognitionTask = nil
                    guard self.isListening && !self.isPausedForTTS else { return nil }
                    let action = self.dictation.recoverEmptyRequest(
                        failed: error != nil, hadTranscript: self.hadTranscriptInCurrentTask || !self.latestTranscript.isEmpty,
                        usedOnDevice: useOnDevice, policy: &self.errorRecovery
                    )
                    if case .stopUnavailable? = action {
                        self.isListening = false
                    }
                    return action
                }
                switch recovery {
                case .retry(_, let delay):
                    DispatchQueue.global(qos: .utility).asyncAfter(deadline: .now() + delay) { [weak self] in
                        self?.beginRecognitionTask(ifCurrent: myGen)
                    }
                case .stopUnavailable(let reason):
                    DispatchQueue.main.async { [weak self] in
                        guard let self, self.lock.withLock({ self.generation == myGen }) else { return }
                        self.onUnavailable?(reason)
                    }
                case nil:
                    break
                }
            }
        }

        let installed = lock.withLock { () -> Bool in
            if generation == myGen, !submittedForGeneration {
                recognitionTask = task
                return true
            } else {
                return false
            }
        }
        if !installed { task.cancel() }
        else if seal { endRequest(request, generation: myGen) }
    }
}

private extension NSLock {
    func withLock<T>(_ body: () -> T) -> T {
        lock()
        defer { unlock() }
        return body()
    }
}

public enum MicAudioState: String, Codable, Sendable, Equatable {
    case off
    case starting
    case listening
    case muted
    case paused
    case unavailable

    var accessibilityValue: String {
        switch self {
        case .off: return ""
        case .starting: return "Starting voice…"
        case .listening: return "Listening"
        case .muted: return "Microphone muted"
        case .paused: return "Voice paused"
        case .unavailable: return "Voice unavailable"
        }
    }

    func buttonAction(showsStop: Bool) -> MicButtonAction {
        switch self {
        case .off, .unavailable: return .start
        case .starting: return .cancel
        case .muted: return showsStop ? .unmute : .stop
        case .listening, .paused: return showsStop ? .mute : .stop
        }
    }
}

enum MicButtonAction: String, Sendable {
    case start = "Speak to Skydive"
    case cancel = "Cancel voice connection"
    case unmute = "Unmute microphone"
    case mute = "Mute microphone"
    case stop = "Stop Voice"

    // Recheck availability without turning a stale button into its opposite.
    func accepts(_ state: MicAudioState, streaming: Bool) -> Bool {
        switch self {
        case .start: return !streaming && (state == .off || state == .unavailable)
        case .cancel, .stop: return streaming
        case .unmute: return streaming && state == .muted
        case .mute: return streaming && (state == .listening || state == .paused)
        }
    }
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

    var pendingSamples: Int { lock.withLock { buffer.count / MemoryLayout<Int16>.size } }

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

    /// Restore quiet near-end speech after WebRTC suppression. Limit the
    /// gain by the actual peak and never amplify an unverified dry signal.
    static func normalizedVerifiedSpeech(_ pcm: Data) -> Data {
        guard !pcm.isEmpty, pcm.count.isMultiple(of: 2) else { return Data() }
        var samples = [Int16](repeating: 0, count: pcm.count / 2)
        _ = samples.withUnsafeMutableBytes { pcm.copyBytes(to: $0) }
        let peak = samples.reduce(0) { max($0, abs(Int($1))) }
        guard peak > 0, peak < 30_000 else { return pcm }
        let factor = min(2.5, 30_000.0 / Double(peak))
        for i in samples.indices { samples[i] = Int16((Double(samples[i]) * factor).rounded()) }
        return samples.withUnsafeBytes { Data($0) }
    }

    /// Map RMS dBFS to 0...1 with (dB + 50) / 50.
    public static func normalizedRmsLevel(pcm16 data: Data) -> Double {
        let sampleCount = data.count / MemoryLayout<Int16>.size
        guard sampleCount > 0 else { return 0.0 }
        var rmsFloat: Float = 0.0
        data.withUnsafeBytes { raw in
            guard let base = raw.baseAddress?.assumingMemoryBound(to: Int16.self) else { return }
            var floats = [Float](repeating: 0, count: sampleCount)
            vDSP_vflt16(base, 1, &floats, 1, vDSP_Length(sampleCount))
            var scale: Float = 1.0 / 32768.0
            vDSP_vsmul(floats, 1, &scale, &floats, 1, vDSP_Length(sampleCount))
            vDSP_rmsqv(floats, 1, &rmsFloat, vDSP_Length(sampleCount))
        }
        let db = 20.0 * log10(max(Double(rmsFloat), 1e-6))
        return max(0.0, min(1.0, (db + 50.0) / 50.0))
    }
}

/// Separate user intent from transient suppression. Closing a menu must not
/// unmute a microphone or undo a playback pause.
struct MicrophoneGate {
    var muted = false
    var playback = false
    var editing = false
    var menu = false
    var hostUI = false

    var activeState: MicAudioState {
        if muted { return .muted }
        if editing || menu || hostUI || playback { return .paused }
        return .listening
    }

    mutating func stopped() {
        muted = false
        playback = false
    }
}

/// AudioEngine may deliver a buffer after focus returns even though its first
/// sample predates the resume. Host time here and AVAudioTime use Mach ticks.
struct MicSampleWindow {
    private(set) var epoch: UInt64 = 0
    private var resumedAt: UInt64?
    private(set) var resetConverter = false
    private var pending = 0
    private(set) var interrupted = false

    mutating func enqueue(_ count: Int) { pending += count }

    mutating func delivered(epoch: UInt64) {
        if self.epoch == epoch && pending > 0 { pending -= 1 }
    }

    mutating func drop(epoch: UInt64) -> Bool {
        guard self.epoch == epoch, resumedAt != nil, !interrupted else { return false }
        interrupted = true
        return true
    }

    // Seal before turning off the streaming flag. Late conversions cannot
    // append a suffix and no tap or main thread waits for the delivery queue.
    mutating func seal() -> Bool {
        let complete = resumedAt != nil && !interrupted && pending == 0
        epoch &+= 1
        resumedAt = nil
        return complete
    }

    mutating func transition(to state: MicAudioState, now: UInt64 = mach_absolute_time()) {
        epoch &+= 1
        resumedAt = state == .listening ? now : nil
        pending = 0
        interrupted = false
        resetConverter = true
    }

    // An observed application or mode change must retire queued samples
    // without reopening a muted, sealed or already interrupted recording.
    mutating func retarget(now: UInt64 = mach_absolute_time()) -> Bool {
        guard accepts(epoch) else { return false }
        transition(to: .listening, now: now)
        return true
    }

    func accepts(_ epoch: UInt64) -> Bool {
        self.epoch == epoch && resumedAt != nil && !interrupted
    }

    mutating func begin(at hostTime: UInt64?) -> (epoch: UInt64, reset: Bool)? {
        guard !interrupted, let resumedAt, let hostTime, hostTime >= resumedAt else { return nil }
        defer { resetConverter = false }
        return (epoch, resetConverter)
    }
}

/// Estimates CoreAudio round-trip hardware playout + capture latency and uniquely
/// identifies the active default output/input device pair for hardware-gated AEC3 [D2-04].
public enum CoreAudioLatencyEstimator {
    public static let defaultFallbackDelayMs: Double = 42.0

    public static func currentDefaultDeviceID(isInput: Bool) -> AudioDeviceID {
        var deviceID = AudioDeviceID(kAudioObjectUnknown)
        var size = UInt32(MemoryLayout<AudioDeviceID>.size)
        var addr = AudioObjectPropertyAddress(
            mSelector: isInput
                ? kAudioHardwarePropertyDefaultInputDevice
                : kAudioHardwarePropertyDefaultOutputDevice,
            mScope: kAudioObjectPropertyScopeGlobal,
            mElement: kAudioObjectPropertyElementMain
        )
        let status = AudioObjectGetPropertyData(
            AudioObjectID(kAudioObjectSystemObject),
            &addr,
            0,
            nil,
            &size,
            &deviceID
        )
        guard status == noErr else { return AudioDeviceID(kAudioObjectUnknown) }
        return deviceID
    }

    public static func currentDeviceProfileID() -> String {
        let outID = currentDefaultDeviceID(isInput: false)
        let inID = currentDefaultDeviceID(isInput: true)
        return "out:\(outID)-in:\(inID)"
    }

    /// Rejects `kAudioObjectUnknown` (`0`) or malformed profile IDs [C2B P1-2].
    public static func isValidDeviceProfileID(_ profile: String) -> Bool {
        let trimmed = profile.trimmingCharacters(in: .whitespacesAndNewlines)
        guard trimmed.hasPrefix("out:"),
              let sepRange = trimmed.range(of: "-in:") else {
            return false
        }
        let outPart = String(trimmed[trimmed.index(trimmed.startIndex, offsetBy: 4)..<sepRange.lowerBound])
        let inPart = String(trimmed[sepRange.upperBound...])
        guard !outPart.isEmpty, !inPart.isEmpty,
              outPart != "0", inPart != "0" else {
            return false
        }
        return true
    }

    /// Verifies that a live, active CoreAudio default input or output device with >= 1 channel
    /// exists before touching `AVAudioEngine` nodes so device yank races never hit AVFAudio
    /// Objective-C preconditions [C2B P1-7].
    public static func isAudioDeviceAlive(isInput: Bool) -> Bool {
        let deviceID = currentDefaultDeviceID(isInput: isInput)
        guard deviceID != AudioDeviceID(kAudioObjectUnknown) else { return false }

        var alive: UInt32 = 0
        var aliveSize = UInt32(MemoryLayout<UInt32>.size)
        var aliveAddr = AudioObjectPropertyAddress(
            mSelector: kAudioDevicePropertyDeviceIsAlive,
            mScope: kAudioObjectPropertyScopeGlobal,
            mElement: kAudioObjectPropertyElementMain
        )
        let aliveStatus = AudioObjectGetPropertyData(deviceID, &aliveAddr, 0, nil, &aliveSize, &alive)
        if aliveStatus == noErr && alive == 0 {
            return false
        }

        let scope = isInput ? kAudioObjectPropertyScopeInput : kAudioObjectPropertyScopeOutput
        var streamCfgSize: UInt32 = 0
        var cfgAddr = AudioObjectPropertyAddress(
            mSelector: kAudioDevicePropertyStreamConfiguration,
            mScope: scope,
            mElement: kAudioObjectPropertyElementMain
        )
        guard AudioObjectGetPropertyDataSize(deviceID, &cfgAddr, 0, nil, &streamCfgSize) == noErr,
              streamCfgSize >= UInt32(MemoryLayout<AudioBufferList>.size) else {
            return false
        }
        let rawPtr = UnsafeMutableRawPointer.allocate(
            byteCount: Int(streamCfgSize),
            alignment: MemoryLayout<AudioBufferList>.alignment
        )
        defer { rawPtr.deallocate() }
        guard AudioObjectGetPropertyData(deviceID, &cfgAddr, 0, nil, &streamCfgSize, rawPtr) == noErr else {
            return false
        }
        let ablPtr = rawPtr.assumingMemoryBound(to: AudioBufferList.self)
        let buffers = UnsafeMutableAudioBufferListPointer(ablPtr)
        var totalChannels: UInt32 = 0
        for buf in buffers {
            totalChannels &+= buf.mNumberChannels
        }
        return totalChannels > 0
    }

    public static func estimateRoundTripDelayMs() -> Double {
        let outID = currentDefaultDeviceID(isInput: false)
        let inID = currentDefaultDeviceID(isInput: true)
        guard outID != AudioDeviceID(kAudioObjectUnknown),
              inID != AudioDeviceID(kAudioObjectUnknown) else {
            return defaultFallbackDelayMs
        }
        let outMs = deviceSingleStreamDelayMs(deviceID: outID, isInput: false)
        let inMs = deviceSingleStreamDelayMs(deviceID: inID, isInput: true)
        let total = outMs + inMs + 12.0 // acoustic air-path + mixer scheduling cushion
        return max(5.0, min(250.0, total))
    }

    private static func deviceSingleStreamDelayMs(deviceID: AudioDeviceID, isInput: Bool) -> Double {
        let scope = isInput ? kAudioObjectPropertyScopeInput : kAudioObjectPropertyScopeOutput
        var sampleRate: Float64 = 48_000.0
        var srSize = UInt32(MemoryLayout<Float64>.size)
        var srAddr = AudioObjectPropertyAddress(
            mSelector: kAudioDevicePropertyNominalSampleRate,
            mScope: kAudioObjectPropertyScopeGlobal,
            mElement: kAudioObjectPropertyElementMain
        )
        _ = AudioObjectGetPropertyData(deviceID, &srAddr, 0, nil, &srSize, &sampleRate)
        if sampleRate <= 0 { sampleRate = 48_000.0 }

        func readUInt32(_ selector: AudioObjectPropertySelector) -> UInt32 {
            var val: UInt32 = 0
            var sz = UInt32(MemoryLayout<UInt32>.size)
            var addr = AudioObjectPropertyAddress(
                mSelector: selector,
                mScope: scope,
                mElement: kAudioObjectPropertyElementMain
            )
            let ok = AudioObjectGetPropertyData(deviceID, &addr, 0, nil, &sz, &val)
            return ok == noErr ? val : 0
        }

        let latencyFrames = readUInt32(kAudioDevicePropertyLatency)
        let safetyFrames = readUInt32(kAudioDevicePropertySafetyOffset)
        let bufferFrames = readUInt32(kAudioDevicePropertyBufferFrameSize)
        let totalFrames = Double(latencyFrames + safetyFrames + bufferFrames)
        guard totalFrames > 0 else { return 15.0 }
        return (totalFrames / sampleRate) * 1000.0
    }
}

public struct AEC3ProcessingTelemetry: Sendable, Equatable {
    public let aligned10msFramesProcessed: UInt64
    public let lockedDelaySamples: Int
    public let estimatedHardwareDelayMs: Double
    public let estimatedClockDriftPpm: Double
    public let lastMeasuredErleDb: Double
    public let peakErleDb: Double
    public let doubleTalkFrames: UInt64
    public let selfExcitationCount: Int
    public let isStable: Bool
}

public struct AEC3CaptureProcessResult: Sendable {
    public let cleanedPCM16: Data
    public let measuredErleDb: Double
    public let doubleTalkDetected: Bool
    public let selfExcitationTripped: Bool
}

/// 10 ms (`240`-sample @ `24 kHz`) reference-aligned Acoustic Echo Canceller (`AEC3`-inspired)
/// with CoreAudio hardware latency seeding, `vDSP` normalized cross-correlation coarse delay
/// lock, fractional linear-interpolated clock-drift compensation (`±500 ppm`), NLMS adaptive
/// filter, double-talk detector, and self-excitation safety monitor [D2-04].
public struct ReferenceAlignedAEC3Processor: Sendable {
    public static let sampleRate: Int = 24_000
    public static let frameSamples: Int = 240 // exact 10 ms frame alignment @ 24 kHz
    public static let filterTaps: Int = 360 // 15 ms room impulse window
    public static let maxHistorySamples: Int = 24_000 * 2 // 2.0 s @ 24 kHz
    public static let maxAllowedDriftPpm: Double = 500.0

    public private(set) var estimatedHardwareDelayMs: Double
    public private(set) var lockedDelaySamples: Int
    public private(set) var estimatedClockDriftPpm: Double
    public private(set) var aligned10msFramesProcessed: UInt64 = 0
    public private(set) var lastMeasuredErleDb: Double = 0.0
    public private(set) var peakErleDb: Double = 0.0
    public private(set) var doubleTalkFrames: UInt64 = 0
    public private(set) var selfExcitationCount: Int = 0

    private var farHistory: [Float] = []
    private var farPendingFrame: [Float] = []
    private var farHistoryStartSample: Int64 = 0
    private var nearPendingSamples: [Float] = []
    private var nearCursorSample: Int64 = 0
    private var weights: [Float]
    private var fractionalDriftAccumulator: Double = 0.0
    private var lastRenderTimestampMs: Double?
    private var firstCaptureTimestampMs: Double?
    private var lastCaptureTimestampMs: Double?
    private var firstCaptureChunkSamples: Int64 = 0
    private var cumulativeCaptureSamplesForDrift: Int64 = 0
    private var consecutiveDriftViolations: Int = 0
    private var delayLockedOnce: Bool = false

    public init(
        estimatedHardwareDelayMs: Double = CoreAudioLatencyEstimator.defaultFallbackDelayMs,
        initialClockDriftPpm: Double = 0.0
    ) {
        let clampedDelayMs = max(0.0, min(250.0, estimatedHardwareDelayMs))
        self.estimatedHardwareDelayMs = clampedDelayMs
        self.lockedDelaySamples = Int((clampedDelayMs * Double(Self.sampleRate) / 1000.0).rounded())
        self.estimatedClockDriftPpm = initialClockDriftPpm
        self.weights = [Float](repeating: 0.0, count: Self.filterTaps)
    }

    public mutating func reset(estimatedHardwareDelayMs: Double? = nil) {
        if let delayMs = estimatedHardwareDelayMs {
            let clamped = max(0.0, min(250.0, delayMs))
            self.estimatedHardwareDelayMs = clamped
            self.lockedDelaySamples = Int((clamped * Double(Self.sampleRate) / 1000.0).rounded())
        }
        farHistory.removeAll(keepingCapacity: true)
        farPendingFrame.removeAll(keepingCapacity: true)
        farHistoryStartSample = 0
        nearPendingSamples.removeAll(keepingCapacity: true)
        nearCursorSample = 0
        for i in 0..<weights.count { weights[i] = 0.0 }
        fractionalDriftAccumulator = 0.0
        lastRenderTimestampMs = nil
        firstCaptureTimestampMs = nil
        lastCaptureTimestampMs = nil
        firstCaptureChunkSamples = 0
        cumulativeCaptureSamplesForDrift = 0
        consecutiveDriftViolations = 0
        delayLockedOnce = false
    }

    public mutating func setClockDriftPpm(_ ppm: Double) {
        estimatedClockDriftPpm = ppm
    }

    public func telemetry() -> AEC3ProcessingTelemetry {
        AEC3ProcessingTelemetry(
            aligned10msFramesProcessed: aligned10msFramesProcessed,
            lockedDelaySamples: lockedDelaySamples,
            estimatedHardwareDelayMs: estimatedHardwareDelayMs,
            estimatedClockDriftPpm: estimatedClockDriftPpm,
            lastMeasuredErleDb: lastMeasuredErleDb,
            peakErleDb: peakErleDb,
            doubleTalkFrames: doubleTalkFrames,
            selfExcitationCount: selfExcitationCount,
            isStable: selfExcitationCount == 0 && abs(estimatedClockDriftPpm) <= Self.maxAllowedDriftPpm
        )
    }

    /// Slices far-end 24 kHz mono Int16LE playout audio into exact 10 ms (`240`-sample)
    /// reference frames in the bounded reference ring buffer.
    public mutating func enqueueFarEndReference(pcm16: Data, renderTimestampMs: Double? = nil) {
        let count = pcm16.count / MemoryLayout<Int16>.size
        guard count > 0 else { return }
        if let ts = renderTimestampMs {
            lastRenderTimestampMs = ts
        }
        if farHistory.isEmpty && farPendingFrame.isEmpty {
            farHistoryStartSample = nearCursorSample
        }
        pcm16.withUnsafeBytes { raw in
            guard let base = raw.baseAddress?.assumingMemoryBound(to: Int16.self) else { return }
            farPendingFrame.reserveCapacity(farPendingFrame.count + count)
            for i in 0..<count {
                farPendingFrame.append(Float(base[i]) / 32768.0)
            }
        }
        while farPendingFrame.count >= Self.frameSamples {
            farHistory.append(contentsOf: farPendingFrame.prefix(Self.frameSamples))
            farPendingFrame.removeFirst(Self.frameSamples)
        }
        if farHistory.count > Self.maxHistorySamples {
            let excess = farHistory.count - Self.maxHistorySamples
            farHistory.removeFirst(excess)
            farHistoryStartSample += Int64(excess)
        }
    }

    /// Processes near-end 24 kHz mono Int16LE mic capture in exact 10 ms (`240`-sample)
    /// aligned blocks against the drift-compensated far-end reference stream.
    public mutating func processNearEndCapture(
        pcm16: Data,
        captureTimestampMs: Double? = nil
    ) -> AEC3CaptureProcessResult {
        let totalSamples = pcm16.count / MemoryLayout<Int16>.size
        guard totalSamples > 0 else {
            return AEC3CaptureProcessResult(
                cleanedPCM16: pcm16,
                measuredErleDb: lastMeasuredErleDb,
                doubleTalkDetected: false,
                selfExcitationTripped: false
            )
        }

        if let capTs = captureTimestampMs {
            let chunkDurationMs = (Double(totalSamples) / Double(Self.sampleRate)) * 1000.0
            let maxContinuousGapMs = max(300.0, chunkDurationMs * 6.0)
            if let anchorTs = firstCaptureTimestampMs,
               let prevTs = lastCaptureTimestampMs,
               capTs >= prevTs,
               (capTs - prevTs) <= maxContinuousGapMs {
                lastCaptureTimestampMs = capTs
                cumulativeCaptureSamplesForDrift += Int64(totalSamples)
                // Reconcile both end-of-chunk (`sum_{1..k} N_i`) and start-of-chunk (`sum_{0..k-1} N_i`)
                // timestamp conventions so variable chunk sizes (e.g. `[250, 240, 240, ...]`) never introduce
                // a constant `(N_0 - N_k)` offset into crystal drift estimation [C2B R2 P2-1].
                let expectedEndMs = (Double(cumulativeCaptureSamplesForDrift) / Double(Self.sampleRate)) * 1000.0
                let samplesStartAnchored = max(
                    1,
                    cumulativeCaptureSamplesForDrift + firstCaptureChunkSamples - Int64(totalSamples)
                )
                let expectedStartMs = (Double(samplesStartAnchored) / Double(Self.sampleRate)) * 1000.0
                let actualElapsedMs = capTs - anchorTs
                let expectedElapsedMs = abs(actualElapsedMs - expectedStartMs) < abs(actualElapsedMs - expectedEndMs)
                    ? expectedStartMs
                    : expectedEndMs

                // Measure true crystal clock skew over a >= 400 ms cumulative window so normal
                // macOS dispatch scheduling jitter (±5..15 ms) or offline faster-than-realtime
                // loops never masquerade as oscillator drift.
                if expectedElapsedMs >= 400.0 &&
                    actualElapsedMs >= expectedElapsedMs * 0.5 &&
                    actualElapsedMs <= expectedElapsedMs * 1.5 {
                    let cumulativePpm = ((actualElapsedMs - expectedElapsedMs) / expectedElapsedMs) * 1_000_000.0
                    estimatedClockDriftPpm = estimatedClockDriftPpm * 0.75 + cumulativePpm * 0.25
                    if abs(estimatedClockDriftPpm) > Self.maxAllowedDriftPpm {
                        consecutiveDriftViolations += 1
                    } else {
                        consecutiveDriftViolations = 0
                    }
                }
            } else {
                // Initial timestamp or stream pause/resume discontinuity: (re-)anchor drift window cleanly.
                firstCaptureTimestampMs = capTs
                lastCaptureTimestampMs = capTs
                firstCaptureChunkSamples = Int64(totalSamples)
                cumulativeCaptureSamplesForDrift = 0
                consecutiveDriftViolations = 0
            }
        }

        if !estimatedClockDriftPpm.isFinite ||
            (abs(estimatedClockDriftPpm) > Self.maxAllowedDriftPpm &&
                (captureTimestampMs == nil || consecutiveDriftViolations >= 3)) {
            selfExcitationCount += 1
            for i in 0..<weights.count { weights[i] = 0.0 }
            return AEC3CaptureProcessResult(
                cleanedPCM16: pcm16,
                measuredErleDb: 0.0,
                doubleTalkDetected: false,
                selfExcitationTripped: true
            )
        }

        var micFloats = [Float](repeating: 0.0, count: totalSamples)
        pcm16.withUnsafeBytes { raw in
            guard let base = raw.baseAddress?.assumingMemoryBound(to: Int16.self) else { return }
            vDSP_vflt16(base, 1, &micFloats, 1, vDSP_Length(totalSamples))
            var scale: Float = 1.0 / 32768.0
            vDSP_vsmul(micFloats, 1, &scale, &micFloats, 1, vDSP_Length(totalSamples))
        }

        // Preserve sub-10ms (<240-sample) remainders across calls so non-240-multiple
        // chunks never lose 10ms physical alignment against farHistory [C2B P2-8].
        nearPendingSamples.append(contentsOf: micFloats)
        let alignedBlockCount = nearPendingSamples.count / Self.frameSamples
        guard alignedBlockCount > 0 else {
            return AEC3CaptureProcessResult(
                cleanedPCM16: Data(),
                measuredErleDb: lastMeasuredErleDb,
                doubleTalkDetected: false,
                selfExcitationTripped: false
            )
        }

        let alignedSampleCount = alignedBlockCount * Self.frameSamples
        var outFloats = [Float](repeating: 0.0, count: alignedSampleCount)
        var anyDoubleTalk = false
        var anyExcitation = false
        var erleSum = 0.0
        var erleFrames = 0

        var offset = 0
        while offset + Self.frameSamples <= alignedSampleCount {
            let nearStart = nearCursorSample
            nearCursorSample += Int64(Self.frameSamples)
            let blockResult = process10msSubframe(
                micSlice: Array(nearPendingSamples[offset..<(offset + Self.frameSamples)]),
                nearFrameStartSample: nearStart
            )
            for i in 0..<Self.frameSamples {
                outFloats[offset + i] = blockResult.cleaned[i]
            }
            if blockResult.doubleTalk { anyDoubleTalk = true }
            if blockResult.selfExcitation { anyExcitation = true }
            if blockResult.erleSampled {
                erleSum += blockResult.erleDb
                erleFrames += 1
            }
            offset += Self.frameSamples
        }
        nearPendingSamples.removeFirst(alignedSampleCount)

        if erleFrames > 0 {
            lastMeasuredErleDb = erleSum / Double(erleFrames)
            if lastMeasuredErleDb > peakErleDb {
                peakErleDb = lastMeasuredErleDb
            }
        }

        var outInt16 = [Int16](repeating: 0, count: alignedSampleCount)
        for i in 0..<alignedSampleCount {
            let clamped = max(-1.0, min(0.999969, Double(outFloats[i])))
            outInt16[i] = Int16((clamped * 32768.0).rounded())
        }
        let outData = outInt16.withUnsafeBufferPointer { Data(buffer: $0) }
        return AEC3CaptureProcessResult(
            cleanedPCM16: outData,
            measuredErleDb: lastMeasuredErleDb,
            doubleTalkDetected: anyDoubleTalk,
            selfExcitationTripped: anyExcitation
        )
    }

    private mutating func process10msSubframe(
        micSlice: [Float],
        nearFrameStartSample: Int64
    ) -> (cleaned: [Float], erleDb: Double, erleSampled: Bool, doubleTalk: Bool, selfExcitation: Bool) {
        aligned10msFramesProcessed &+= 1
        let n = Self.frameSamples
        let taps = Self.filterTaps
        guard farHistory.count >= n + taps else {
            return (micSlice, lastMeasuredErleDb, false, false, false)
        }

        var micEnergy: Float = 0.0
        vDSP_svesq(micSlice, 1, &micEnergy, vDSP_Length(n))
        if micEnergy < 1e-8 {
            // Still advance drift accumulator across silent near-end frames
            fractionalDriftAccumulator += (estimatedClockDriftPpm * 1e-6) * Double(n)
            return (micSlice, lastMeasuredErleDb, false, false, false)
        }

        // One-time coarse delay lock around hardware latency estimate using vDSP cross-correlation
        // before NLMS filter weights adapt (prevents mid-stream delay jumps from invalidating weights).
        if !delayLockedOnce {
            refineCoarseDelay(micSlice: micSlice, micEnergy: micEnergy, nearFrameStartSample: nearFrameStartSample)
        }

        // Advance fractional drift accumulator (samples per 10 ms frame)
        let driftStepPerSample = estimatedClockDriftPpm * 1e-6
        fractionalDriftAccumulator += driftStepPerSample * Double(n)
        if abs(fractionalDriftAccumulator) > 480.0 {
            fractionalDriftAccumulator = max(-480.0, min(480.0, fractionalDriftAccumulator))
        }

        // Stream-exact base index in farHistory corresponding to sample 0 of this 10 ms subframe
        // (100% invariant to pre-buffered TTS lookahead or odd-sized chunk remainders).
        let targetFarSample = Double(nearFrameStartSample - Int64(lockedDelaySamples)) - fractionalDriftAccumulator
        let idealStart = targetFarSample - Double(farHistoryStartSample)
        let minStart = Double(taps - 1)
        let maxStart = Double(farHistory.count - n - 2)
        guard idealStart >= minStart, idealStart <= maxStart else {
            return (micSlice, lastMeasuredErleDb, false, false, false)
        }
        let basePos = idealStart

        // Build drift-compensated far-end window `[basePos - taps + 1 ... basePos + n - 1]`
        let winLen = taps + n
        var xWin = [Float](repeating: 0.0, count: winLen)
        let firstPos = basePos - Double(taps - 1)
        for k in 0..<winLen {
            let pos = firstPos + Double(k)
            let idx0 = max(0, min(farHistory.count - 2, Int(floor(pos))))
            let frac = Float(max(0.0, min(1.0, pos - Double(idx0))))
            xWin[k] = farHistory[idx0] * (1.0 - frac) + farHistory[idx0 + 1] * frac
        }

        var farFrameEnergy: Float = 0.0
        xWin.withUnsafeBufferPointer { buf in
            guard let ptr = buf.baseAddress else { return }
            vDSP_svesq(ptr.advanced(by: taps - 1), 1, &farFrameEnergy, vDSP_Length(n))
        }
        if farFrameEnergy < 1e-7 {
            return (micSlice, lastMeasuredErleDb, false, false, false)
        }

        // First-pass prediction to classify single-talk echo vs near-end human double-talk
        var predicted = [Float](repeating: 0.0, count: n)
        var rawResidual = [Float](repeating: 0.0, count: n)
        xWin.withUnsafeBufferPointer { xBuf in
            weights.withUnsafeBufferPointer { wBuf in
                guard let xBase = xBuf.baseAddress, let wBase = wBuf.baseAddress else { return }
                for i in 0..<n {
                    // Convolve weights[0..<taps] with reversed x[i ... i + taps - 1]
                    var yHat: Float = 0.0
                    // w[0] corresponds to most recent sample x[i + taps - 1]
                    vDSP_dotpr(xBase.advanced(by: i), 1, wBase, 1, &yHat, vDSP_Length(taps))
                    predicted[i] = yHat
                    rawResidual[i] = micSlice[i] - yHat
                }
            }
        }

        var predEnergy: Float = 0.0
        var rawResEnergy: Float = 0.0
        var micPredCross: Float = 0.0
        vDSP_svesq(predicted, 1, &predEnergy, vDSP_Length(n))
        vDSP_svesq(rawResidual, 1, &rawResEnergy, vDSP_Length(n))
        vDSP_dotpr(micSlice, 1, predicted, 1, &micPredCross, vDSP_Length(n))

        let coherence: Float = (predEnergy > 1e-6 && micEnergy > 1e-6)
            ? abs(micPredCross) / sqrt(micEnergy * predEnergy)
            : 0.0
        // Double-talk detected when filter has converged (predEnergy > 1e-5) AND residual
        // near-end speech energy significantly exceeds echo residual with low echo coherence.
        let isDoubleTalk = predEnergy > 1e-5 &&
            rawResEnergy > predEnergy * 0.85 &&
            coherence < 0.72
        if isDoubleTalk {
            doubleTalkFrames &+= 1
        }

        var out = [Float](repeating: 0.0, count: n)
        let mu: Float = isDoubleTalk ? 0.0 : 0.45
        let reg: Float = 1e-4

        for i in 0..<n {
            var yHat: Float = 0.0
            var tapNorm: Float = reg
            xWin.withUnsafeBufferPointer { xBuf in
                weights.withUnsafeBufferPointer { wBuf in
                    guard let xPtr = xBuf.baseAddress?.advanced(by: i),
                          let wPtr = wBuf.baseAddress else { return }
                    vDSP_dotpr(xPtr, 1, wPtr, 1, &yHat, vDSP_Length(taps))
                    var sq: Float = 0.0
                    vDSP_svesq(xPtr, 1, &sq, vDSP_Length(taps))
                    tapNorm += sq
                }
            }
            let err = micSlice[i] - yHat
            out[i] = err
            if mu > 0.0 {
                var gain = (mu * err) / tapNorm
                xWin.withUnsafeBufferPointer { xBuf in
                    guard let xPtr = xBuf.baseAddress?.advanced(by: i) else { return }
                    vDSP_vsma(xPtr, 1, &gain, weights, 1, &weights, 1, vDSP_Length(taps))
                }
            }
        }

        var postEnergy: Float = 0.0
        vDSP_svesq(out, 1, &postEnergy, vDSP_Length(n))

        // Self-excitation / divergence safety fuse: never amplify mic energy or emit NaN/Inf!
        if !postEnergy.isFinite || weights.contains(where: { !$0.isFinite }) ||
            (postEnergy > micEnergy * 1.35 && micEnergy > 1e-5) {
            selfExcitationCount += 1
            for k in 0..<weights.count { weights[k] = 0.0 }
            return (micSlice, 0.0, false, isDoubleTalk, true)
        }

        // Mild non-linear residual echo suppression ONLY during single-talk echo after convergence
        if !isDoubleTalk && postEnergy < micEnergy * 0.35 {
            var nlpGain: Float = max(0.15, sqrt(postEnergy / max(micEnergy, 1e-7)) * 0.55)
            vDSP_vsmul(out, 1, &nlpGain, &out, 1, vDSP_Length(n))
            vDSP_svesq(out, 1, &postEnergy, vDSP_Length(n))
        }

        let erleSampled = !isDoubleTalk && farFrameEnergy > 1e-4 && micEnergy > 1e-5
        let erleDb = erleSampled
            ? max(0.0, 10.0 * log10(Double(micEnergy) / max(Double(postEnergy), 1e-10)))
            : lastMeasuredErleDb
        return (out, erleDb, erleSampled, isDoubleTalk, false)
    }

    private mutating func refineCoarseDelay(
        micSlice: [Float],
        micEnergy: Float,
        nearFrameStartSample: Int64
    ) {
        let n = Self.frameSamples
        let maxDelayByHistory = Int(nearFrameStartSample - farHistoryStartSample)
        let maxSearchSamples = min(
            Int(0.220 * Double(Self.sampleRate)),
            maxDelayByHistory
        )
        guard maxSearchSamples >= 0 else { return }

        let center = Int((estimatedHardwareDelayMs * Double(Self.sampleRate) / 1000.0).rounded())
        // Wait until farHistory spans at least `center + 40 ms` before locking coarse delay
        // so delays slightly above `estimatedHardwareDelayMs` (e.g. 42 ms vs 40 ms) are in view!
        guard maxDelayByHistory >= center + 960 else { return }
        let lo = max(0, center - 1440)
        let hi = min(maxSearchSamples, center + 2400)
        guard hi >= lo else { return }

        var bestCorr: Float = -1.0
        var bestDelay = lockedDelaySamples
        let step = 12 // 0.5 ms search resolution; filterTaps (15 ms) spans fine sub-delay + room tail!

        farHistory.withUnsafeBufferPointer { farBuf in
            micSlice.withUnsafeBufferPointer { micBuf in
                guard let farBase = farBuf.baseAddress, let micBase = micBuf.baseAddress else { return }
                var cand = lo
                while cand <= hi {
                    let startIdx = Int(nearFrameStartSample - Int64(cand) - farHistoryStartSample)
                    if startIdx >= 0 && startIdx + n <= farHistory.count {
                        let ptr = farBase.advanced(by: startIdx)
                        var farE: Float = 0.0
                        vDSP_svesq(ptr, 1, &farE, vDSP_Length(n))
                        if farE > 1e-5 {
                            var dot: Float = 0.0
                            vDSP_dotpr(ptr, 1, micBase, 1, &dot, vDSP_Length(n))
                            let normCorr = abs(dot) / sqrt(farE * micEnergy)
                            if normCorr > bestCorr {
                                bestCorr = normCorr
                                bestDelay = cand
                            }
                        }
                    }
                    cand += step
                }
            }
        }

        if bestCorr >= 0.60 {
            // Position coarse delay ~3 ms before correlation peak so causal filterTaps capture main peak + reflections,
            // and reset pre-lock weights whenever coarse delay shifts so phase never jumps under non-zero taps!
            let nextLocked = max(0, bestDelay - 72)
            if nextLocked != lockedDelaySamples {
                for k in 0..<weights.count { weights[k] = 0.0 }
                lockedDelaySamples = nextLocked
            }
            delayLockedOnce = true
        }
    }
}

/// Hardware verification gate enforcing `[D2-04]`:
/// Speaker echo protection (`AcousticEchoGate` pause + 450 ms tail) remains ON by default
/// until the active device profile passes zero-self-excitation ERLE verification, and
/// automatically trips back to safe speaker pause on any runtime instability or route change.
public struct HardwareAEC3VerificationGate: Sendable, Equatable {
    public static let defaultMinimumErleDb: Double = 12.0
    public static let minimumVerified10msFrames: UInt64 = 50

    public let minimumRequiredErleDb: Double
    public private(set) var verifiedDeviceProfiles: Set<String> = []
    public private(set) var autoFallbackTripCount: Int = 0
    public private(set) var lastFallbackReason: String?

    public init(minimumRequiredErleDb: Double = HardwareAEC3VerificationGate.defaultMinimumErleDb) {
        self.minimumRequiredErleDb = max(6.0, minimumRequiredErleDb)
    }

    @discardableResult
    public mutating func recordHardwareVerificationFromTelemetry(
        deviceProfileId: String,
        telemetry: AEC3ProcessingTelemetry
    ) -> Bool {
        let trimmed = deviceProfileId.trimmingCharacters(in: .whitespacesAndNewlines)
        let effectiveErle = max(telemetry.lastMeasuredErleDb, telemetry.peakErleDb)
        guard CoreAudioLatencyEstimator.isValidDeviceProfileID(trimmed),
              telemetry.aligned10msFramesProcessed >= Self.minimumVerified10msFrames,
              effectiveErle.isFinite,
              effectiveErle >= minimumRequiredErleDb,
              telemetry.selfExcitationCount == 0,
              telemetry.isStable,
              telemetry.estimatedClockDriftPpm.isFinite,
              abs(telemetry.estimatedClockDriftPpm) <= ReferenceAlignedAEC3Processor.maxAllowedDriftPpm else {
            verifiedDeviceProfiles.remove(trimmed)
            lastFallbackReason = "verification_criteria_not_met"
            return false
        }
        verifiedDeviceProfiles.insert(trimmed)
        lastFallbackReason = nil
        return true
    }

    fileprivate mutating func recordVerifiedPlayback(device: String) {
        guard CoreAudioLatencyEstimator.isValidDeviceProfileID(device) else { return }
        verifiedDeviceProfiles = [device]
        lastFallbackReason = nil
    }

    fileprivate mutating func endPlayback() { verifiedDeviceProfiles.removeAll() }

    public mutating func tripRuntimeSafetyFallback(deviceProfileId: String? = nil, reason: String) {
        if let id = deviceProfileId {
            verifiedDeviceProfiles.remove(id)
        } else {
            verifiedDeviceProfiles.removeAll()
        }
        autoFallbackTripCount += 1
        lastFallbackReason = reason
    }

    public func isSpeakerFullDuplexUnlocked(deviceProfileId: String) -> Bool {
        verifiedDeviceProfiles.contains(deviceProfileId)
    }
}

public enum PlaybackLifecyclePhase: Sendable, Equatable {
    case idle
    case playing(generation: UInt64)
    case acousticTail(generation: UInt64, endedAtMs: Double, dueAtMs: Double)
}

public enum TailPollOutcome: Sendable, Equatable {
    case staleGeneration
    case remaining(ms: Double)
    case released(generation: UInt64)
}

/// Deterministic serial audio state machine unifying `AVAudioPlayerNode` buffer tracking,
/// `AVSpeechSynthesizer` utterance ownership, 450 ms speaker decay tail scheduling,
/// route hot-swap transitions, and monotonic `playbackGeneration` [D2-03].
public struct PlaybackGenerationStateMachine: Sendable {
    public let tailMs: Double
    public private(set) var playbackGeneration: UInt64 = 0
    public private(set) var clearGeneration: UInt64 = 0
    public private(set) var phase: PlaybackLifecyclePhase = .idle
    public private(set) var pendingPCMCount: Int = 0
    public private(set) var playedPCMSamples: Int = 0
    public private(set) var synthSpeaking: Bool = false
    public private(set) var currentRoute: AudioOutputRoute = .speaker
    public private(set) var aecFullDuplexActive: Bool = false
    public private(set) var echoGate: AcousticEchoGate

    public init(tailMs: Double = AcousticEchoGate.defaultTailMs) {
        self.tailMs = max(0.0, tailMs)
        self.echoGate = AcousticEchoGate(tailMs: tailMs)
    }

    public var isSpeaking: Bool {
        if case .playing = phase { return true }
        return pendingPCMCount > 0 || synthSpeaking
    }

    public var playedMs: Double {
        (Double(playedPCMSamples) / 24_000.0) * 1000.0
    }

    public func shouldGateMicInput(
        route: AudioOutputRoute? = nil,
        nowMs: Double = SkydiveProtocolConstants.monotonicNowMs()
    ) -> Bool {
        let effectiveRoute = route ?? currentRoute
        guard effectiveRoute == .speaker, !aecFullDuplexActive else { return false }
        switch phase {
        case .idle:
            return false
        case .playing:
            return true
        case .acousticTail(_, let endedAt, let dueAt):
            return nowMs >= endedAt && nowMs < dueAt
        }
    }

    public mutating func beginSynthUtterance(
        route: AudioOutputRoute,
        aecFullDuplex: Bool
    ) -> UInt64 {
        playbackGeneration &+= 1
        currentRoute = route
        aecFullDuplexActive = aecFullDuplex
        pendingPCMCount = 0
        playedPCMSamples = 0
        synthSpeaking = true
        echoGate.resetImmediate()
        echoGate.setSynthSpeaking(true)
        phase = .playing(generation: playbackGeneration)
        return playbackGeneration
    }

    public mutating func schedulePCMBuffer(
        route: AudioOutputRoute,
        aecFullDuplex: Bool
    ) -> (generation: UInt64, wasFirstBuffer: Bool) {
        let wasFirst: Bool
        if case .playing = phase {
            wasFirst = (pendingPCMCount == 0 && playedPCMSamples == 0)
        } else {
            playbackGeneration &+= 1
            playedPCMSamples = 0
            pendingPCMCount = 0
            wasFirst = true
        }
        currentRoute = route
        aecFullDuplexActive = aecFullDuplex
        pendingPCMCount += 1
        echoGate.bufferScheduled()
        phase = .playing(generation: playbackGeneration)
        return (playbackGeneration, wasFirst)
    }

    public mutating func completePCMBuffer(
        generation: UInt64,
        sampleCount: Int,
        route: AudioOutputRoute,
        aecFullDuplex: Bool,
        nowMs: Double
    ) -> (accepted: Bool, finishedPlayout: Bool, tailDelayMs: Double, totalPlayedMs: Double) {
        guard generation == playbackGeneration else {
            return (false, false, 0.0, playedMs)
        }
        currentRoute = route
        aecFullDuplexActive = aecFullDuplex
        playedPCMSamples += max(0, sampleCount)
        let finalPlayedMs = playedMs
        pendingPCMCount = max(0, pendingPCMCount - 1)
        _ = echoGate.bufferPlayedBack(nowMs: nowMs)
        if pendingPCMCount == 0 && !synthSpeaking {
            playedPCMSamples = 0
            let needsTail = (route == .speaker && !aecFullDuplex && tailMs > 0.0)
            if needsTail {
                phase = .acousticTail(generation: generation, endedAtMs: nowMs, dueAtMs: nowMs + tailMs)
                return (true, true, tailMs, finalPlayedMs)
            } else {
                echoGate.resetImmediate()
                phase = .idle
                return (true, true, 0.0, finalPlayedMs)
            }
        }
        return (true, false, 0.0, finalPlayedMs)
    }

    public mutating func completeSynthUtterance(
        generation: UInt64,
        route: AudioOutputRoute,
        aecFullDuplex: Bool,
        nowMs: Double
    ) -> (accepted: Bool, finishedPlayout: Bool, tailDelayMs: Double) {
        guard generation == playbackGeneration else {
            return (false, false, 0.0)
        }
        currentRoute = route
        aecFullDuplexActive = aecFullDuplex
        synthSpeaking = false
        echoGate.setSynthSpeaking(false, nowMs: nowMs)
        if pendingPCMCount == 0 {
            playedPCMSamples = 0
            let needsTail = (route == .speaker && !aecFullDuplex && tailMs > 0.0)
            if needsTail {
                phase = .acousticTail(generation: generation, endedAtMs: nowMs, dueAtMs: nowMs + tailMs)
                return (true, true, tailMs)
            } else {
                echoGate.resetImmediate()
                phase = .idle
                return (true, true, 0.0)
            }
        }
        return (true, false, 0.0)
    }

    /// Evaluates an acoustic tail timer wakeup without ever losing the wakeup when
    /// `DispatchTime` fires sub-millisecond early [D2-03].
    public mutating func pollOrCompleteAcousticTail(
        expectedGeneration: UInt64,
        nowMs: Double
    ) -> TailPollOutcome {
        guard expectedGeneration == playbackGeneration,
              case .acousticTail(let gen, _, let dueAtMs) = phase,
              gen == expectedGeneration else {
            return .staleGeneration
        }
        let remaining = dueAtMs - nowMs
        if remaining > 0.25 {
            return .remaining(ms: remaining)
        }
        echoGate.resetImmediate()
        phase = .idle
        return .released(generation: expectedGeneration)
    }

    public mutating func clearImmediate(
        route: AudioOutputRoute,
        aecFullDuplex: Bool
    ) -> (playbackGen: UInt64, clearGen: UInt64, interruptedPlayedMs: Double) {
        let lastPlayed = playedMs
        clearGeneration &+= 1
        playbackGeneration &+= 1
        currentRoute = route
        aecFullDuplexActive = aecFullDuplex
        pendingPCMCount = 0
        playedPCMSamples = 0
        synthSpeaking = false
        echoGate.resetImmediate()
        phase = .idle
        return (playbackGeneration, clearGeneration, lastPlayed)
    }

    public mutating func handleRouteOrEngineChange(
        newRoute: AudioOutputRoute,
        aecFullDuplex: Bool,
        engineStopped: Bool
    ) -> UInt64 {
        currentRoute = newRoute
        aecFullDuplexActive = aecFullDuplex
        if engineStopped {
            // Engine halted: flush all pending buffers and synth state under a new generation [C2B P1-4].
            playbackGeneration &+= 1
            pendingPCMCount = 0
            playedPCMSamples = 0
            synthSpeaking = false
            echoGate.resetImmediate()
            phase = .idle
            return playbackGeneration
        }
        // Non-halting route/device metadata change (e.g. Speaker A -> Speaker B or Speaker -> Headphones):
        // NEVER bump `playbackGeneration` while `.playing` or during an active speaker `.acousticTail`,
        // otherwise in-flight buffer completions and tail timers become `.staleGeneration` and strand!
        if newRoute == .headphones || aecFullDuplex {
            if case .acousticTail = phase {
                playbackGeneration &+= 1
                echoGate.resetImmediate()
                phase = .idle
            }
        }
        return playbackGeneration
    }
}

/// Deduplicates `kAudioHardwarePropertyDefaultInputDevice` + `.AVAudioEngineConfigurationChange`
/// hot-swap notifications with a `0.75 s` post-start self-trigger guard, a `0.30 s` debounce
/// coalescing window (`0.25–0.40 s`), and a `2.0 s` storm backoff when `>= 4` route changes
/// occur within `8.0 s`.
public struct MicHotSwapDeduplicator: Sendable {
    public enum Decision: Equatable, Sendable {
        case ignoreSelfTrigger
        case coalescedIntoPending
        case scheduleAfter(delaySeconds: TimeInterval)
    }

    public static let defaultSelfTriggerGuardSeconds: TimeInterval = 0.75
    public static let defaultCoalesceDelaySeconds: TimeInterval = 0.30
    public static let defaultStormWindowSeconds: TimeInterval = 8.0
    public static let defaultStormThresholdCount: Int = 4
    public static let defaultStormBackoffSeconds: TimeInterval = 2.0

    public let selfTriggerGuardSeconds: TimeInterval
    public let coalesceDelaySeconds: TimeInterval
    public let stormWindowSeconds: TimeInterval
    public let stormThresholdCount: Int
    public let stormBackoffSeconds: TimeInterval

    public private(set) var lastEngineStartedAt: TimeInterval?
    public private(set) var activeDeviceID: AudioDeviceID = 0
    public private(set) var isPendingScheduled: Bool = false
    public private(set) var recentRouteChangeTimes: [TimeInterval] = []

    public init(
        selfTriggerGuardSeconds: TimeInterval = MicHotSwapDeduplicator.defaultSelfTriggerGuardSeconds,
        coalesceDelaySeconds: TimeInterval = MicHotSwapDeduplicator.defaultCoalesceDelaySeconds,
        stormWindowSeconds: TimeInterval = MicHotSwapDeduplicator.defaultStormWindowSeconds,
        stormThresholdCount: Int = MicHotSwapDeduplicator.defaultStormThresholdCount,
        stormBackoffSeconds: TimeInterval = MicHotSwapDeduplicator.defaultStormBackoffSeconds
    ) {
        self.selfTriggerGuardSeconds = max(0.0, selfTriggerGuardSeconds)
        self.coalesceDelaySeconds = max(0.0, coalesceDelaySeconds)
        self.stormWindowSeconds = max(0.1, stormWindowSeconds)
        self.stormThresholdCount = max(1, stormThresholdCount)
        self.stormBackoffSeconds = max(self.coalesceDelaySeconds, stormBackoffSeconds)
    }

    public mutating func noteEngineStarted(at now: TimeInterval, deviceID: AudioDeviceID) {
        lastEngineStartedAt = now
        activeDeviceID = deviceID
    }

    public mutating func evaluateNotification(
        at now: TimeInterval,
        currentDeviceID: AudioDeviceID,
        engineIsRunning: Bool
    ) -> Decision {
        guard now.isFinite else { return .ignoreSelfTrigger }
        if isPendingScheduled {
            return .coalescedIntoPending
        }
        if let startedAt = lastEngineStartedAt,
           now >= startedAt,
           (now - startedAt) < selfTriggerGuardSeconds {
            let deviceChanged = currentDeviceID != 0 && activeDeviceID != 0 && currentDeviceID != activeDeviceID
            if !deviceChanged && engineIsRunning {
                return .ignoreSelfTrigger
            }
        }
        let cutoff = now - stormWindowSeconds
        recentRouteChangeTimes.removeAll { $0 < cutoff }
        recentRouteChangeTimes.append(now)
        isPendingScheduled = true
        let delay = recentRouteChangeTimes.count >= stormThresholdCount
            ? stormBackoffSeconds
            : coalesceDelaySeconds
        return .scheduleAfter(delaySeconds: delay)
    }

    public mutating func markPendingFired() {
        isPendingScheduled = false
    }

    public mutating func cancelPending() {
        isPendingScheduled = false
    }

    public mutating func reset() {
        lastEngineStartedAt = nil
        activeDeviceID = 0
        isPendingScheduled = false
        recentRouteChangeTimes.removeAll()
    }
}

/// Pure-uplink microphone capture that intentionally avoids `VoiceProcessingIO`
/// playout attachment so macOS Bluetooth headphones stay on A2DP instead of
/// downgrading to low-bitrate HFP/SCO, with automatic `.AVAudioEngineConfigurationChange`
/// and CoreAudio default-input hot-swap recovery [D2-03].
public final class MicAudioCapture: @unchecked Sendable {
    public typealias ChunkHandler = @Sendable (Data) -> Void
    public typealias LevelHandler = @Sendable (Double) -> Void
    public typealias StateHandler = @Sendable (MicAudioState) -> Void

    private var engine = AVAudioEngine()
    private let lock = NSLock()
    private let recoveryQueue = DispatchQueue(label: "com.heylinger.skydive.mic.recovery", qos: .userInitiated)
    // Never stop a player from AVFAudio's tap queue. Even a synchronous
    // dispatch to another queue may execute inline on that same audio thread.
    private let deliveryQueue = DispatchQueue(label: "com.heylinger.skydive.mic.delivery", qos: .userInitiated)
    private let deliverySlots = DispatchSemaphore(value: 6)
    private let micQueueSpecificKey = DispatchSpecificKey<Bool>()
    private let micOwnerThreadLock = NSLock()
    private var micQueueOwnerThread: pthread_t?
    private let chunker = PCMChunker(chunkSamples: PCMChunker.defaultChunkSamples)
    private let converterFactory: @Sendable (AVAudioFormat, AVAudioFormat) -> AVAudioConverter?
    private let authorizationProvider: @Sendable () -> Bool
    private let tapStarterOverride: (@Sendable () -> Bool)?
    private let hotSwapRetryDelays: [TimeInterval]
    private let startRetryDelaySeconds: TimeInterval
    private var micState: MicAudioState = .off
    private var gate = MicrophoneGate()
    private var sampleWindow = MicSampleWindow()
    private var remainderStartMs: Double?
    private var tapInstalled = false
    private var engineTouchedInputNode = false
    private var converter: AVAudioConverter?
    private var monoSourceFormat: AVAudioFormat?
    private var converterSourceSampleRate: Double = 0.0
    private var converterSourceChannels: AVAudioChannelCount = 0
    public static let zeroSilenceWarningThresholdBuffers: Int = 75

    private var configObserver: NSObjectProtocol?
    private var coreAudioInputListenerBlock: AudioObjectPropertyListenerBlock?
    private var reconfigurationCount: Int = 0
    private var hotSwapRetryGeneration: UInt64 = 0
    private var pendingHotSwapRetry: DispatchWorkItem?
    private var pendingHotSwapState: MicAudioState?
    private var hotSwapDeduplicator = MicHotSwapDeduplicator()
    private var hotSwapDebounceGeneration: UInt64 = 0
    private var pendingHotSwapDebounce: DispatchWorkItem?
    private var consecutiveZeroBufferCount: Int = 0
    private var deliveringZeroSilence: Bool = false
    private let targetFormat = AVAudioFormat(
        commonFormat: .pcmFormatInt16,
        sampleRate: 24_000,
        channels: 1,
        interleaved: true
    )!

    public var onAudioChunk: ChunkHandler?
    public var onZeroSilenceChanged: (@Sendable (Bool) -> Void)?
    var onCapturedChunk: (@Sendable (Data, Double?, UInt64) -> Void)?
    var onAudioGap: (@Sendable () -> Void)?
    var onInputDeviceReset: (@Sendable () -> Void)?

    public var isDeliveringZeroSilence: Bool {
        lock.withLock { deliveringZeroSilence }
    }

    var consecutiveZeroBuffersForTesting: Int {
        lock.withLock { consecutiveZeroBufferCount }
    }

    public static func isAllZeroPCM16(_ pcm16: Data) -> Bool {
        let sampleCount = pcm16.count / MemoryLayout<Int16>.size
        guard sampleCount > 0 else { return false }
        return pcm16.withUnsafeBytes { raw in
            let byteCount = sampleCount * MemoryLayout<Int16>.size
            return raw.prefix(byteCount).allSatisfy { $0 == 0 }
        }
    }

    private func resetZeroSilenceTrackingLocked() {
        consecutiveZeroBufferCount = 0
        deliveringZeroSilence = false
    }

    func recordPCMChunkZeroSilence(_ pcm16: Data) {
        guard pcm16.count >= MemoryLayout<Int16>.size else { return }
        if Self.isAllZeroPCM16(pcm16) {
            let becameZeroSilent = lock.withLock { () -> Bool in
                consecutiveZeroBufferCount += 1
                guard consecutiveZeroBufferCount >= Self.zeroSilenceWarningThresholdBuffers,
                      !deliveringZeroSilence else {
                    return false
                }
                deliveringZeroSilence = true
                return true
            }
            if becameZeroSilent {
                fputs(
                    "skydive.mic: warning: \(Self.zeroSilenceWarningThresholdBuffers) consecutive all-zero PCM buffers (~3.0s digital silence); input device may be muted or dead\n",
                    stderr
                )
                onZeroSilenceChanged?(true)
            }
        } else {
            let clearedZeroSilence = lock.withLock { () -> Bool in
                let wasZeroSilent = deliveringZeroSilence
                consecutiveZeroBufferCount = 0
                deliveringZeroSilence = false
                return wasZeroSilent
            }
            if clearedZeroSilence {
                fputs("skydive.mic: non-zero audio resumed after digital zero-silence episode\n", stderr)
                onZeroSilenceChanged?(false)
            }
        }
    }

    func ingestPCMChunkForZeroSilenceTesting(_ pcm16: Data) {
        recordPCMChunkZeroSilence(pcm16)
    }

    func setStateForTesting(_ newState: MicAudioState) {
        lock.withLock {
            if newState == .muted {
                gate.muted = true
            } else if newState == .listening {
                gate.muted = false
            } else if newState == .off {
                gate.stopped()
            }
            micState = newState
            sampleWindow.transition(to: newState)
        }
    }

    func sealInput() -> Bool {
        lock.withLock { sampleWindow.seal() }
    }

    func acceptsChunk(epoch: UInt64) -> Bool {
        lock.withLock { sampleWindow.accepts(epoch) && micState == .listening }
    }

    var interrupted: Bool { lock.withLock { sampleWindow.interrupted } }

    func retireQueuedInput() {
        lock.withLock {
            if micState == .listening && sampleWindow.retarget() { chunker.reset() }
        }
    }

    func recoverFromTransientGap() {
        lock.withLock {
            guard micState == .listening else { return }
            sampleWindow.transition(to: .listening)
            chunker.reset()
        }
    }

    func invalidateInput() {
        let epoch = lock.withLock { sampleWindow.epoch }
        reportGap(epoch: epoch)
    }

    func reportGap(epoch: UInt64) {
        guard lock.withLock({ sampleWindow.drop(epoch: epoch) }) else { return }
        DispatchQueue.main.async { [weak self] in
            guard let self, self.lock.withLock({
                self.sampleWindow.epoch == epoch && self.sampleWindow.interrupted
            }) else { return }
            self.onAudioGap?()
        }
    }
    public var onLevelChanged: LevelHandler?
    public var onStateChanged: StateHandler?

    public convenience init(
        converterFactory: @escaping @Sendable (AVAudioFormat, AVAudioFormat) -> AVAudioConverter? = {
            AVAudioConverter(from: $0, to: $1)
        }
    ) {
        self.init(
            converterFactory: converterFactory,
            authorizationProvider: { AVCaptureDevice.authorizationStatus(for: .audio) == .authorized },
            tapStarterOverride: nil,
            hotSwapRetryDelays: [0.25, 0.55, 1.0],
            startRetryDelaySeconds: 0.15
        )
    }

    init(
        converterFactory: @escaping @Sendable (AVAudioFormat, AVAudioFormat) -> AVAudioConverter? = {
            AVAudioConverter(from: $0, to: $1)
        },
        authorizationProvider: @escaping @Sendable () -> Bool,
        tapStarterOverride: (@Sendable () -> Bool)?,
        hotSwapRetryDelays: [TimeInterval],
        startRetryDelaySeconds: TimeInterval
    ) {
        self.converterFactory = converterFactory
        self.authorizationProvider = authorizationProvider
        self.tapStarterOverride = tapStarterOverride
        self.hotSwapRetryDelays = hotSwapRetryDelays
        self.startRetryDelaySeconds = startRetryDelaySeconds
        recoveryQueue.setSpecific(key: micQueueSpecificKey, value: true)
        installEngineConfigObserver(for: engine)
        var inputAddr = AudioObjectPropertyAddress(
            mSelector: kAudioHardwarePropertyDefaultInputDevice,
            mScope: kAudioObjectPropertyScopeGlobal,
            mElement: kAudioObjectPropertyElementMain
        )
        let listener: AudioObjectPropertyListenerBlock = { [weak self] (
            _ inNumberAddresses: UInt32,
            _ inAddresses: UnsafePointer<AudioObjectPropertyAddress>
        ) in
            self?.scheduleHotSwapRecovery(for: nil)
        }
        coreAudioInputListenerBlock = listener
        _ = AudioObjectAddPropertyListenerBlock(
            AudioObjectID(kAudioObjectSystemObject),
            &inputAddr,
            recoveryQueue,
            listener
        )
    }

    deinit {
        pendingHotSwapDebounce?.cancel()
        pendingHotSwapRetry?.cancel()
        let observer = lock.withLock { () -> NSObjectProtocol? in
            let current = configObserver
            configObserver = nil
            return current
        }
        if let obs = observer {
            NotificationCenter.default.removeObserver(obs)
        }
        if let listener = coreAudioInputListenerBlock {
            var inputAddr = AudioObjectPropertyAddress(
                mSelector: kAudioHardwarePropertyDefaultInputDevice,
                mScope: kAudioObjectPropertyScopeGlobal,
                mElement: kAudioObjectPropertyElementMain
            )
            _ = AudioObjectRemovePropertyListenerBlock(
                AudioObjectID(kAudioObjectSystemObject),
                &inputAddr,
                recoveryQueue,
                listener
            )
        }
    }

    private func installEngineConfigObserver(for targetEngine: AVAudioEngine) {
        let previous = lock.withLock { () -> NSObjectProtocol? in
            let prev = configObserver
            configObserver = nil
            return prev
        }
        if let previous {
            NotificationCenter.default.removeObserver(previous)
        }
        let observer = NotificationCenter.default.addObserver(
            forName: .AVAudioEngineConfigurationChange,
            object: targetEngine,
            queue: nil
        ) { [weak self, weak targetEngine] _ in
            guard let self, let observedEngine = targetEngine else { return }
            self.scheduleHotSwapRecovery(for: observedEngine)
        }
        lock.withLock {
            configObserver = observer
        }
    }

    private func runWithMicOwnerThread<T>(_ body: () -> T) -> T {
        let current = pthread_self()
        let previous = micOwnerThreadLock.withLock { () -> pthread_t? in
            let prev = micQueueOwnerThread
            micQueueOwnerThread = current
            return prev
        }
        defer { micOwnerThreadLock.withLock { micQueueOwnerThread = previous } }
        return body()
    }

    private func performOnMicQueueSync<T>(_ body: () -> T) -> T {
        let selfThread = pthread_self()
        let alreadyOwnedByThread = micOwnerThreadLock.withLock { micQueueOwnerThread == selfThread }
        if DispatchQueue.getSpecific(key: micQueueSpecificKey) == true || alreadyOwnedByThread {
            return runWithMicOwnerThread(body)
        }
        return recoveryQueue.sync {
            self.runWithMicOwnerThread(body)
        }
    }

    public var state: MicAudioState {
        lock.lock()
        defer { lock.unlock() }
        return micState
    }

    public var hotSwapRecoveryCountForTesting: Int {
        lock.withLock { reconfigurationCount }
    }

    /// True when VoiceProcessingIO is disabled on the capture input node (Bluetooth-safe).
    /// Never lazily instantiates `engine.inputNode` (`AUHAL` bind) while microphone TCC is not
    /// `.authorized` or while capture is `.off` (prevents `coreaudiod` IPC stall & surprise orange mic dot).
    public var isVoiceProcessingDisabled: Bool {
        let (isActiveCapture, activeEngine) = lock.withLock {
            (micState == .listening || micState == .muted || micState == .paused, engine)
        }
        guard isActiveCapture,
              authorizationProvider(),
              CoreAudioLatencyEstimator.isAudioDeviceAlive(isInput: true) else {
            return true
        }
        return !activeEngine.inputNode.isVoiceProcessingEnabled
    }

    @discardableResult
    public func start() -> Bool {
        performOnMicQueueSync { () -> Bool in
            guard authorizationProvider() else {
                cancelPendingHotSwapRetryOnQueue()
                if setMicStateLocked(.unavailable) {
                    onStateChanged?(.unavailable)
                }
                return false
            }
            let current = lock.withLock { micState }
            if current == .listening || current == .starting || current == .muted || current == .paused {
                return true
            }
            cancelPendingHotSwapRetryOnQueue()
            lock.withLock { resetZeroSilenceTrackingLocked() }
            if setMicStateLocked(.starting) {
                onStateChanged?(.starting)
            }
            guard configureAndStartWithFreshEngineFallbackOnQueue() else {
                rebuildEngineOnQueue()
                if setMicStateLocked(.unavailable) {
                    onStateChanged?(.unavailable)
                }
                return false
            }
            if setMicStateLocked(.listening) {
                onStateChanged?(state)
            }
            return true
        }
    }

    /// Synchronously exercises the input device hot-swap recovery path for deterministic tests.
    public func simulateEngineConfigurationChangeForTesting(
        engineStopped: Bool = true,
        allowAsyncRetry: Bool = false
    ) {
        _ = engineStopped
        performOnMicQueueSync {
            if let st = self.recoverFromHotSwapOnQueue(allowAsyncRetry: allowAsyncRetry) {
                self.onStateChanged?(st)
            }
        }
    }

    private func scheduleHotSwapRecovery(for observedEngine: AVAudioEngine?) {
        recoveryQueue.async { [weak self] in
            guard let self else { return }
            if let observedEngine {
                let matchesCurrent = self.lock.withLock { self.engine === observedEngine }
                guard matchesCurrent else { return }
            }
            let nowSeconds = SkydiveProtocolConstants.monotonicNowMs() / 1_000.0
            let currentDevID = CoreAudioLatencyEstimator.currentDefaultDeviceID(isInput: true)
            let engineRunning: Bool
            if let observedEngine {
                engineRunning = observedEngine.isRunning
            } else {
                engineRunning = self.lock.withLock { self.engine.isRunning || self.tapStarterOverride != nil }
            }
            let decision = self.hotSwapDeduplicator.evaluateNotification(
                at: nowSeconds,
                currentDeviceID: currentDevID,
                engineIsRunning: engineRunning
            )
            switch decision {
            case .ignoreSelfTrigger, .coalescedIntoPending:
                return
            case .scheduleAfter(let delaySeconds):
                self.hotSwapDebounceGeneration &+= 1
                let gen = self.hotSwapDebounceGeneration
                let item = DispatchWorkItem { [weak self] in
                    guard let self, self.hotSwapDebounceGeneration == gen else { return }
                    self.pendingHotSwapDebounce = nil
                    self.hotSwapDeduplicator.markPendingFired()
                    if let st = self.recoverFromHotSwapOnQueue(allowAsyncRetry: true) {
                        self.onStateChanged?(st)
                    }
                }
                self.pendingHotSwapDebounce = item
                self.recoveryQueue.asyncAfter(deadline: .now() + delaySeconds, execute: item)
            }
        }
    }

    private func cancelPendingHotSwapRetryOnQueue() {
        hotSwapDebounceGeneration &+= 1
        pendingHotSwapDebounce?.cancel()
        pendingHotSwapDebounce = nil
        hotSwapDeduplicator.cancelPending()
        hotSwapRetryGeneration &+= 1
        pendingHotSwapRetry?.cancel()
        pendingHotSwapRetry = nil
        pendingHotSwapState = nil
    }

    /// Runs strictly serialized on `recoveryQueue` alongside `start()` and `stop()` so
    /// hot-swap recovery can NEVER resurrect a stopped microphone or collide on bus 0 [C2B P1-5, P1-7].
    private func recoverFromHotSwapOnQueue(allowAsyncRetry: Bool = true) -> MicAudioState? {
        let preservedState = lock.withLock { () -> MicAudioState? in
            reconfigurationCount += 1
            resetZeroSilenceTrackingLocked()
            if let pending = pendingHotSwapState {
                sampleWindow.transition(to: .off)
                converter = nil
                monoSourceFormat = nil
                converterSourceSampleRate = 0.0
                converterSourceChannels = 0
                return pending
            }
            guard micState == .listening || micState == .muted || micState == .paused else {
                return nil
            }
            sampleWindow.transition(to: .off)
            converter = nil
            monoSourceFormat = nil
            converterSourceSampleRate = 0.0
            converterSourceChannels = 0
            return micState
        }
        guard let preservedState else {
            // Even while idle, drop any previously bound AUHAL graph so the next `start()`
            // binds cleanly to newly connected headphones / input hardware.
            if engineTouchedInputNode || tapInstalled || engine.isRunning {
                rebuildEngineOnQueue()
            }
            return nil
        }

        cancelPendingHotSwapRetryOnQueue()
        // An utterance cannot span physical input devices. Invalidate the
        // recognition immediately, before starting a replacement tap.
        if preservedState == .listening { onInputDeviceReset?() }

        rebuildEngineOnQueue()
        chunker.reset()

        guard authorizationProvider() else {
            return setMicStateLocked(.unavailable) ? .unavailable : nil
        }
        if configureAndStartInputTapOnQueue() {
            let restored = restoreActiveMicStateLocked(fallback: preservedState)
            return restored
        }
        if allowAsyncRetry && !hotSwapRetryDelays.isEmpty {
            pendingHotSwapState = preservedState
            let changed = setMicStateLocked(.starting)
            scheduleHotSwapRetryOnQueue(attemptIndex: 0, generation: hotSwapRetryGeneration)
            return changed ? .starting : nil
        }
        return setMicStateLocked(.unavailable) ? .unavailable : nil
    }

    private func scheduleHotSwapRetryOnQueue(attemptIndex: Int, generation: UInt64) {
        guard attemptIndex < hotSwapRetryDelays.count else { return }
        let delay = max(0.0, hotSwapRetryDelays[attemptIndex])
        let workItem = DispatchWorkItem { [weak self] in
            guard let self else { return }
            guard self.hotSwapRetryGeneration == generation,
                  let preservedState = self.pendingHotSwapState else {
                return
            }
            guard self.authorizationProvider() else {
                self.cancelPendingHotSwapRetryOnQueue()
                if self.setMicStateLocked(.unavailable) {
                    self.onStateChanged?(.unavailable)
                }
                return
            }
            self.rebuildEngineOnQueue()
            self.chunker.reset()
            if self.configureAndStartInputTapOnQueue() {
                self.pendingHotSwapRetry = nil
                self.pendingHotSwapState = nil
                let restored = self.restoreActiveMicStateLocked(fallback: preservedState)
                self.onStateChanged?(restored)
                return
            }
            if attemptIndex + 1 < self.hotSwapRetryDelays.count {
                self.scheduleHotSwapRetryOnQueue(attemptIndex: attemptIndex + 1, generation: generation)
            } else {
                self.pendingHotSwapRetry = nil
                self.pendingHotSwapState = nil
                if self.setMicStateLocked(.unavailable) {
                    self.onStateChanged?(.unavailable)
                }
            }
        }
        pendingHotSwapRetry = workItem
        recoveryQueue.asyncAfter(deadline: .now() + delay, execute: workItem)
    }

    private func teardownInputTapOnQueue() {
        let currentEngine = lock.withLock { engine }
        if tapInstalled {
            currentEngine.inputNode.removeTap(onBus: 0)
            tapInstalled = false
        }
        if currentEngine.isRunning {
            currentEngine.stop()
        }
        if engineTouchedInputNode {
            currentEngine.reset()
            engineTouchedInputNode = false
        }
    }

    /// Tears down and replaces `AVAudioEngine` on `recoveryQueue` so macOS CoreAudio/AUHAL
    /// drops stale device/sample-rate bindings after Bluetooth or USB headset transitions.
    private func rebuildEngineOnQueue() {
        teardownInputTapOnQueue()
        let freshEngine = AVAudioEngine()
        lock.withLock {
            engine = freshEngine
        }
        installEngineConfigObserver(for: freshEngine)
    }

    private func configureAndStartWithFreshEngineFallbackOnQueue() -> Bool {
        if configureAndStartInputTapOnQueue() {
            return true
        }
        rebuildEngineOnQueue()
        if configureAndStartInputTapOnQueue() {
            return true
        }
        if startRetryDelaySeconds > 0 {
            Thread.sleep(forTimeInterval: startRetryDelaySeconds)
            guard authorizationProvider() else { return false }
            rebuildEngineOnQueue()
            return configureAndStartInputTapOnQueue()
        }
        return false
    }

    private func configureAndStartInputTapOnQueue() -> Bool {
        if let tapStarterOverride {
            let ok = tapStarterOverride()
            if ok {
                hotSwapDeduplicator.noteEngineStarted(
                    at: SkydiveProtocolConstants.monotonicNowMs() / 1_000.0,
                    deviceID: CoreAudioLatencyEstimator.currentDefaultDeviceID(isInput: true)
                )
            }
            return ok
        }
        guard CoreAudioLatencyEstimator.isAudioDeviceAlive(isInput: true) else {
            fputs("skydive.mic: configure skipped (default input device not alive)\n", stderr)
            return false
        }
        teardownInputTapOnQueue()
        let currentEngine = lock.withLock { engine }
        let inputNode = currentEngine.inputNode
        engineTouchedInputNode = true
        // Never enable VoiceProcessingIO on the uplink-only capture engine to prevent
        // Bluetooth A2DP -> HFP downgrade when headphones are connected.
        if inputNode.isVoiceProcessingEnabled {
            try? inputNode.setVoiceProcessingEnabled(false)
        }
        let inputFormat = inputNode.outputFormat(forBus: 0)
        guard inputFormat.sampleRate > 0, inputFormat.channelCount > 0 else {
            fputs("skydive.mic: invalid input format sr=\(inputFormat.sampleRate) ch=\(inputFormat.channelCount)\n", stderr)
            return false
        }

        let (initialConverter, initialMonoFormat) = makeConverter(for: inputFormat)
        guard let initialConverter else {
            fputs("skydive.mic: converter creation failed for sr=\(inputFormat.sampleRate) ch=\(inputFormat.channelCount)\n", stderr)
            lock.withLock {
                converter = nil
                monoSourceFormat = nil
                converterSourceSampleRate = 0.0
                converterSourceChannels = 0
            }
            return false
        }

        chunker.reset()
        lock.withLock {
            converter = initialConverter
            monoSourceFormat = initialMonoFormat
            converterSourceSampleRate = inputFormat.sampleRate
            converterSourceChannels = inputFormat.channelCount
        }

        // Pass `format: nil` so AVAudioEngine binds atomically to the live hardware bus format
        // instead of throwing an Objective-C precondition exception if sample rate shifts mid-call [C2B P1-7].
        inputNode.installTap(onBus: 0, bufferSize: 2048, format: nil) { [weak self] buffer, time in
            self?.processInputBuffer(buffer, hostTime: time.isHostTimeValid ? time.hostTime : nil)
        }
        tapInstalled = true

        do {
            try currentEngine.start()
            hotSwapDeduplicator.noteEngineStarted(
                at: SkydiveProtocolConstants.monotonicNowMs() / 1_000.0,
                deviceID: CoreAudioLatencyEstimator.currentDefaultDeviceID(isInput: true)
            )
            return true
        } catch {
            fputs("skydive.mic: AVAudioEngine.start() failed: \(error)\n", stderr)
            teardownInputTapOnQueue()
            lock.withLock {
                converter = nil
                monoSourceFormat = nil
                converterSourceSampleRate = 0.0
                converterSourceChannels = 0
            }
            return false
        }
    }

    /// Apple Silicon built-in mics (3-channel beamformed arrays) and multi-channel
    /// USB/virtual interfaces expose >1 deinterleaved Float32 channels without a
    /// standard AVAudioChannelLayout. Passing them straight to AVAudioConverter
    /// targeting 1-channel Int16 silently outputs all-zero digital silence.
    /// Extract an active mono Float32 channel first before resampling.
    private func makeConverter(for inputFormat: AVAudioFormat) -> (AVAudioConverter?, AVAudioFormat?) {
        if inputFormat.channelCount > 1,
           inputFormat.commonFormat == .pcmFormatFloat32,
           !inputFormat.isInterleaved,
           let mono = AVAudioFormat(standardFormatWithSampleRate: inputFormat.sampleRate, channels: 1),
           let conv = converterFactory(mono, targetFormat) {
            return (conv, mono)
        }
        guard let conv = converterFactory(inputFormat, targetFormat) else {
            return (nil, nil)
        }
        if inputFormat.channelCount > 1 {
            conv.channelMap = [0]
        }
        return (conv, nil)
    }

    public func setMuted(_ muted: Bool) { changeGate { $0.muted = muted } }
    public func setPaused(_ paused: Bool) { changeGate { $0.playback = paused } }
    func setEditing(_ editing: Bool) { changeGate { $0.editing = editing } }
    func setMenuOpen(_ open: Bool) { changeGate { $0.menu = open } }
    func setHostUI(_ open: Bool) { changeGate { $0.hostUI = open } }

    private func changeGate(_ change: (inout MicrophoneGate) -> Void) {
        performOnMicQueueSync {
            lock.lock()
            change(&gate)
            let next = gate.activeState
            guard [.muted, .paused, .listening].contains(micState), next != micState else {
                lock.unlock()
                return
            }
            micState = next
            sampleWindow.transition(to: next)
            chunker.reset()
            lock.unlock()
            if next != .listening { onLevelChanged?(0) }
            onStateChanged?(next)
        }
    }

    public func stop(flushRemainder: Bool = false, onFlush: ChunkHandler? = nil) {
        if let onFlush {
            stopCapture(flushRemainder: flushRemainder) { pcm, _ in
                onFlush(pcm)
                return true
            }
        } else {
            stopCapture(flushRemainder: flushRemainder, onFlush: nil)
        }
    }

    @discardableResult
    func stopCapture(flushRemainder: Bool, onFlush: (@Sendable (Data, Double?) -> Bool)?) -> Bool {
        performOnMicQueueSync {
            cancelPendingHotSwapRetryOnQueue()
            let (active, wasListening) = lock.withLock { () -> (Bool, Bool) in
                let act = (micState == .starting || micState == .listening || micState == .muted || micState == .paused)
                let list = (micState == .listening)
                micState = .off
                sampleWindow.transition(to: .off)
                gate.stopped()
                resetZeroSilenceTrackingLocked()
                converter = nil
                monoSourceFormat = nil
                converterSourceSampleRate = 0.0
                converterSourceChannels = 0
                return (act, list)
            }
            var accepted = flushRemainder && wasListening
            let remainderToEmit: Data?
            if flushRemainder && wasListening, let flushed = chunker.flush(), !flushed.isEmpty {
                remainderToEmit = flushed
            } else {
                chunker.reset()
                remainderToEmit = nil
            }
            if active || tapInstalled || engineTouchedInputNode || engine.isRunning {
                rebuildEngineOnQueue()
            }
            if let remainder = remainderToEmit {
                let level = PCMChunker.normalizedRmsLevel(pcm16: remainder)
                onLevelChanged?(level)
                if let onFlush {
                    accepted = onFlush(remainder, remainderStartMs)
                } else {
                    onAudioChunk?(remainder)
                }
            }
            onLevelChanged?(0.0)
            onStateChanged?(.off)
            return accepted
        }
    }

    @discardableResult
    private func restoreActiveMicStateLocked(fallback: MicAudioState) -> MicAudioState {
        lock.withLock {
            let next: MicAudioState
            if fallback == .listening || fallback == .muted || fallback == .paused {
                next = gate.activeState
            } else {
                next = fallback
            }
            micState = next
            sampleWindow.transition(to: next)
            return next
        }
    }

    @discardableResult
    private func setMicStateLocked(_ newState: MicAudioState) -> Bool {
        lock.withLock {
            let next = newState == .listening ? gate.activeState : newState
            let changed = micState != next
            micState = next
            sampleWindow.transition(to: next)
            return changed
        }
    }

    /// Deterministic test hook evaluating input format -> 24 kHz PCM16 converter creation
    /// and ensuring converter failure transitions cleanly to `.unavailable` instead of silent `.listening` [C2B R2 P1-2].
    func validateOrTransitionUnavailableOnConverterFailureForTesting(inputFormat: AVAudioFormat) -> Bool {
        performOnMicQueueSync {
            if let created = converterFactory(inputFormat, targetFormat) {
                lock.withLock {
                    converter = created
                    converterSourceSampleRate = inputFormat.sampleRate
                    converterSourceChannels = inputFormat.channelCount
                }
                return true
            }
            lock.withLock {
                converter = nil
                converterSourceSampleRate = 0.0
                converterSourceChannels = 0
            }
            teardownInputTapOnQueue()
            chunker.reset()
            if setMicStateLocked(.unavailable) {
                onLevelChanged?(0.0)
                onStateChanged?(.unavailable)
            }
            return false
        }
    }

    private func processInputBuffer(_ buffer: AVAudioPCMBuffer, hostTime: UInt64?) {
        guard let (epoch, reset) = lock.withLock({
            let sample = sampleWindow.begin(at: hostTime)
            if sample != nil { sampleWindow.enqueue(1) }
            return sample
        }) else { return }
        defer { lock.withLock { sampleWindow.delivered(epoch: epoch) } }
        let bufFormat = buffer.format
        guard bufFormat.sampleRate > 0, bufFormat.channelCount > 0 else {
            reportGap(epoch: epoch)
            return
        }
        let (conv, activeMonoFmt, failedWhileListening) = lock.withLock { () -> (AVAudioConverter?, AVAudioFormat?, Bool) in
            guard micState == .listening, sampleWindow.epoch == epoch else { return (nil, nil, false) }
            if converter == nil ||
                converterSourceSampleRate != bufFormat.sampleRate ||
                converterSourceChannels != bufFormat.channelCount {
                let (rebuilt, rebuiltMono) = makeConverter(for: bufFormat)
                converter = rebuilt
                monoSourceFormat = rebuiltMono
                converterSourceSampleRate = rebuilt != nil ? bufFormat.sampleRate : 0.0
                converterSourceChannels = rebuilt != nil ? bufFormat.channelCount : 0
                if rebuilt == nil {
                    return (nil, nil, true)
                }
            }
            return (converter, monoSourceFormat, false)
        }
        if failedWhileListening {
            reportGap(epoch: epoch)
            recoveryQueue.async { [weak self] in
                guard let self else { return }
                let stillActive = self.lock.withLock {
                    self.micState == .listening && self.converter == nil
                }
                guard stillActive else { return }
                self.teardownInputTapOnQueue()
                self.chunker.reset()
                if self.setMicStateLocked(.unavailable) {
                    self.onLevelChanged?(0.0)
                    self.onStateChanged?(.unavailable)
                }
            }
            return
        }
        guard let conv else { return }
        if reset { conv.reset() }
        guard lock.withLock({ sampleWindow.epoch == epoch && micState == .listening }) else { return }

        var sourceBuffer = buffer
        if let monoFmt = activeMonoFmt,
           let srcChannels = buffer.floatChannelData,
           buffer.frameLength > 0,
           let monoBuf = AVAudioPCMBuffer(pcmFormat: monoFmt, frameCapacity: buffer.frameLength),
           let dstChannels = monoBuf.floatChannelData {
            monoBuf.frameLength = buffer.frameLength
            let chCount = Int(buffer.format.channelCount)
            let frameLen = Int(buffer.frameLength)
            var bestCh = 0
            var bestPeak: Float = 0
            let probeCount = min(frameLen, 128)
            for c in 0..<max(1, chCount) {
                var peak: Float = 0
                for i in 0..<probeCount {
                    let v = abs(srcChannels[c][i])
                    if v > peak { peak = v }
                }
                if peak > bestPeak {
                    bestPeak = peak
                    bestCh = c
                    if c == 0 && peak > 1e-5 { break }
                }
            }
            memcpy(dstChannels[0], srcChannels[bestCh], frameLen * MemoryLayout<Float>.size)
            sourceBuffer = monoBuf
        }

        let ratio = targetFormat.sampleRate / max(1.0, sourceBuffer.format.sampleRate)
        let capacity = AVAudioFrameCount(max(256, Int((Double(sourceBuffer.frameLength) * ratio).rounded(.up))))
        guard let outBuffer = AVAudioPCMBuffer(pcmFormat: targetFormat, frameCapacity: capacity) else {
            reportGap(epoch: epoch)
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
            return sourceBuffer
        }

        guard status == .haveData || status == .inputRanDry,
              error == nil,
              outBuffer.frameLength > 0,
              let int16Ptr = outBuffer.int16ChannelData?[0] else {
            reportGap(epoch: epoch)
            return
        }

        let sampleCount = Int(outBuffer.frameLength)
        let byteCount = sampleCount * MemoryLayout<Int16>.size
        let rawData = Data(bytes: int16Ptr, count: byteCount)
        let captureEnd = hostTime.map {
            AVAudioTime.seconds(forHostTime: $0) * 1_000 + Double(buffer.frameLength) * 1_000 / bufFormat.sampleRate
        }
        let (chunks, endMs) = lock.withLock { () -> ([Data], Double?) in
            guard sampleWindow.epoch == epoch && micState == .listening else { return ([], nil) }
            let prior = chunker.pendingSamples
            let chunks = chunker.append(rawData)
            sampleWindow.enqueue(chunks.count)
            let pending = chunker.pendingSamples
            let end = captureEnd.map { $0 - Double(pending) / 24 }
            if prior == 0 || !chunks.isEmpty { remainderStartMs = pending > 0 ? end : nil }
            return (chunks, end)
        }
        // An input tap may deliver multiple 40 ms chunks at once. Wall-clock
        // callback time would assign all of them to the same speaker samples.
        for (index, chunk) in chunks.enumerated() {
            guard lock.withLock({ sampleWindow.epoch == epoch && micState == .listening }) else { return }
            let remainingSamples = (chunks.count - 1 - index) * chunk.count / 2
            let chunkEndMs = endMs.map { $0 - Double(remainingSamples) / 24 }
            guard deliverySlots.wait(timeout: .now()) == .success else {
                reportGap(epoch: epoch)
                return
            }
            deliveryQueue.async { [weak self, deliverySlots] in
                defer { deliverySlots.signal() }
                guard let self, self.acceptsChunk(epoch: epoch) else { return }
                defer { self.lock.withLock { self.sampleWindow.delivered(epoch: epoch) } }
                if let chunkEndMs, SkydiveProtocolConstants.monotonicNowMs() - chunkEndMs >= 250 {
                    self.reportGap(epoch: epoch)
                    return
                }
                self.recordPCMChunkZeroSilence(chunk)
                self.onLevelChanged?(PCMChunker.normalizedRmsLevel(pcm16: chunk))
                // A level observer can stop and re-open the input synchronously.
                guard self.acceptsChunk(epoch: epoch) else { return }
                if let onCapturedChunk = self.onCapturedChunk {
                    onCapturedChunk(chunk, chunkEndMs, epoch)
                } else {
                    self.onAudioChunk?(chunk)
                }
            }
        }
    }
}

public final class SpeechManager: NSObject, @unchecked Sendable, AVSpeechSynthesizerDelegate {
    private struct PlaybackSnapshot: Sendable {
        var playbackGeneration: UInt64 = 0
        var clearGeneration: UInt64 = 0
        var speaking: Bool = false
        var playedMs: Double = 0.0
        var route: AudioOutputRoute = .speaker
        var verifiedDeviceProfiles: Set<String> = []
        var echoGate: AcousticEchoGate
        var phase: PlaybackLifecyclePhase = .idle
        var engineReconfigCount: Int = 0
        var playerNodeFlushCount: Int = 0
        var rawCaptureBlockedUntilMs: Double = -.infinity
    }

    private let synthesizer = AVSpeechSynthesizer()
    private let audioStateQueue = DispatchQueue(
        label: "com.heylinger.skydive.audio.state",
        qos: .userInteractive
    )
    private let audioQueueSpecificKey = DispatchSpecificKey<Bool>()
    private let audioOwnerThreadLock = NSLock()
    private var audioQueueOwnerThread: pthread_t?
    private let snapshotLock = NSLock()
    private let outputRouteProvider: @Sendable () -> AudioOutputRoute
    private let deviceProfileProvider: @Sendable () -> String
    private let monotonicClock: @Sendable () -> Double

    private var stateMachine: PlaybackGenerationStateMachine
    private var aecProcessor: ReferenceAlignedAEC3Processor
    private var aecGate: HardwareAEC3VerificationGate
    private var playbackReference: PlaybackReference?
    private var webRTC: WebRTCEchoCanceller?
    private var simulatedPlayback = false
    private var lastFilteredCaptureMs: Double?
    private var interruptedTail: InterruptedPlaybackTail?
    private var snapshot: PlaybackSnapshot
    private var tailWorkItem: DispatchWorkItem?
    private var utteranceGenerations: [ObjectIdentifier: UInt64] = [:]
    private var renderingUtterance: ObjectIdentifier?

    private let playbackEngine = AVAudioEngine()
    private let playerNode = AVAudioPlayerNode()
    private var playerAttached = false
    private var playbackStarted = false
    private var engineConfigObserver: NSObjectProtocol?
    private var coreAudioOutputListenerBlock: AudioObjectPropertyListenerBlock?
    private let pcmFormat = AVAudioFormat(
        commonFormat: .pcmFormatFloat32,
        sampleRate: 24_000,
        channels: 1,
        interleaved: false
    )!

    public var onSpeakingStateChanged: (@Sendable (Bool) -> Void)?
    public var onPlaybackProgressChanged: (@Sendable (Bool, Double, UInt64) -> Void)?
    public var onPlaybackRouteStateChanged: (@Sendable (Bool, AudioOutputRoute, Int) -> Void)?
    public var onPlaybackRouteStateChangedWithGen: (@Sendable (Bool, AudioOutputRoute, Int, UInt64, Bool) -> Void)?
    public var onEchoGateStateChanged: (@Sendable (Bool, UInt64) -> Void)?

    public init(
        tailMs: Double = AcousticEchoGate.defaultTailMs,
        outputRouteProvider: @escaping @Sendable () -> AudioOutputRoute = { AudioRouteDetector.currentDefaultOutputRoute() },
        deviceProfileProvider: @escaping @Sendable () -> String = { CoreAudioLatencyEstimator.currentDeviceProfileID() },
        estimatedHardwareDelayMs: Double = CoreAudioLatencyEstimator.estimateRoundTripDelayMs(),
        monotonicClock: @escaping @Sendable () -> Double = { SkydiveProtocolConstants.monotonicNowMs() }
    ) {
        let initialMachine = PlaybackGenerationStateMachine(tailMs: tailMs)
        self.stateMachine = initialMachine
        self.aecProcessor = ReferenceAlignedAEC3Processor(estimatedHardwareDelayMs: estimatedHardwareDelayMs)
        self.aecGate = HardwareAEC3VerificationGate()
        self.outputRouteProvider = outputRouteProvider
        self.deviceProfileProvider = deviceProfileProvider
        self.monotonicClock = monotonicClock
        self.snapshot = PlaybackSnapshot(echoGate: initialMachine.echoGate)
        super.init()
        audioStateQueue.setSpecific(key: audioQueueSpecificKey, value: true)
        synthesizer.delegate = self

        engineConfigObserver = NotificationCenter.default.addObserver(
            forName: .AVAudioEngineConfigurationChange,
            object: playbackEngine,
            queue: nil
        ) { [weak self] _ in
            self?.scheduleEngineOrRouteReconfiguration(engineStopped: true)
        }
        var outAddr = AudioObjectPropertyAddress(
            mSelector: kAudioHardwarePropertyDefaultOutputDevice,
            mScope: kAudioObjectPropertyScopeGlobal,
            mElement: kAudioObjectPropertyElementMain
        )
        let listener: AudioObjectPropertyListenerBlock = { [weak self] (
            _ inNumberAddresses: UInt32,
            _ inAddresses: UnsafePointer<AudioObjectPropertyAddress>
        ) in
            self?.scheduleEngineOrRouteReconfiguration(engineStopped: false)
        }
        coreAudioOutputListenerBlock = listener
        _ = AudioObjectAddPropertyListenerBlock(
            AudioObjectID(kAudioObjectSystemObject),
            &outAddr,
            audioStateQueue,
            listener
        )
    }

    deinit {
        if let obs = engineConfigObserver {
            NotificationCenter.default.removeObserver(obs)
        }
        if let listener = coreAudioOutputListenerBlock {
            var outAddr = AudioObjectPropertyAddress(
                mSelector: kAudioHardwarePropertyDefaultOutputDevice,
                mScope: kAudioObjectPropertyScopeGlobal,
                mElement: kAudioObjectPropertyElementMain
            )
            _ = AudioObjectRemovePropertyListenerBlock(
                AudioObjectID(kAudioObjectSystemObject),
                &outAddr,
                audioStateQueue,
                listener
            )
        }
    }

    private func runWithAudioOwnerThread<T>(_ body: () -> T) -> T {
        let current = pthread_self()
        let previous = audioOwnerThreadLock.withLock { () -> pthread_t? in
            let prev = audioQueueOwnerThread
            audioQueueOwnerThread = current
            return prev
        }
        defer { audioOwnerThreadLock.withLock { audioQueueOwnerThread = previous } }
        return body()
    }

    private func performOnAudioQueueSync<T>(_ body: () -> T) -> T {
        let selfThread = pthread_self()
        let alreadyOwnedByThread = audioOwnerThreadLock.withLock { audioQueueOwnerThread == selfThread }
        if DispatchQueue.getSpecific(key: audioQueueSpecificKey) == true || alreadyOwnedByThread {
            return runWithAudioOwnerThread(body)
        }
        return audioStateQueue.sync {
            self.runWithAudioOwnerThread(body)
        }
    }

    /// Regression test helper simulating an Apple framework (`AVFAudio` `-[AVAudioPlayerNode stop]`)
    /// synchronously invoking a completion callback via an internal `dispatch_sync` lane from BOTH
    /// external `performOnAudioQueueSync` entry AND `audioStateQueue.async` (`getSpecific == true`) entry.
    func invokeNestedFrameworkQueueReentrancyForTesting() -> UInt64 {
        let frameworkInternalQueue = DispatchQueue(label: "com.apple.avfaudio.simulated-completion")
        _ = performOnAudioQueueSync {
            frameworkInternalQueue.sync {
                self.performOnAudioQueueSync {
                    self.stateMachine.playbackGeneration
                }
            }
        }
        let sem = DispatchSemaphore(value: 0)
        let box = NSLock()
        var asyncGen: UInt64 = 0
        audioStateQueue.async {
            let g = self.performOnAudioQueueSync {
                frameworkInternalQueue.sync {
                    self.performOnAudioQueueSync {
                        self.stateMachine.playbackGeneration
                    }
                }
            }
            box.lock()
            asyncGen = g
            box.unlock()
            sem.signal()
        }
        _ = sem.wait(timeout: .now() + .seconds(2))
        box.lock()
        defer { box.unlock() }
        return asyncGen
    }

    private func publishSnapshotOnQueue(engineReconfigDelta: Int = 0, playerFlushDelta: Int = 0) {
        let prior = snapshotLock.withLock { snapshot }
        let reconfigCount = prior.engineReconfigCount + engineReconfigDelta
        let flushCount = prior.playerNodeFlushCount + playerFlushDelta
        var rawCaptureBlockedUntilMs = prior.rawCaptureBlockedUntilMs
        if prior.speaking && prior.route == .speaker &&
            (!stateMachine.isSpeaking || stateMachine.currentRoute != .speaker) {
            rawCaptureBlockedUntilMs = max(rawCaptureBlockedUntilMs, monotonicClock() + stateMachine.tailMs)
        }
        let next = PlaybackSnapshot(
            playbackGeneration: stateMachine.playbackGeneration,
            clearGeneration: stateMachine.clearGeneration,
            speaking: stateMachine.isSpeaking,
            playedMs: stateMachine.playedMs,
            route: stateMachine.currentRoute,
            verifiedDeviceProfiles: aecGate.verifiedDeviceProfiles,
            echoGate: stateMachine.echoGate,
            phase: stateMachine.phase,
            engineReconfigCount: reconfigCount,
            playerNodeFlushCount: flushCount,
            rawCaptureBlockedUntilMs: rawCaptureBlockedUntilMs
        )
        snapshotLock.withLock { snapshot = next }
    }

    public var playerNodeFlushCountForTesting: Int {
        snapshotLock.withLock { snapshot.playerNodeFlushCount }
    }

    /// Purges all scheduled buffers on `playerNode` even when CoreAudio has ALREADY stopped
    /// `playbackEngine` (`playbackEngine.isRunning == false`) prior to `.AVAudioEngineConfigurationChange` [C2B R2 P1-3].
    @discardableResult
    private func flushPlayerNodeBuffersOnQueue(detachWhenStopped: Bool = false) -> Bool {
        guard playbackEngine.attachedNodes.contains(playerNode),
              playerNode.engine === playbackEngine else {
            playerAttached = false
            return false
        }
        let hasConnection = !playbackEngine.outputConnectionPoints(for: playerNode, outputBus: 0).isEmpty
        if hasConnection {
            playerNode.stop()
            playerNode.reset()
            if detachWhenStopped {
                playbackEngine.detach(playerNode)
                playbackEngine.reset()
                playerAttached = false
            }
            return true
        }
        if detachWhenStopped {
            playbackEngine.detach(playerNode)
            playbackEngine.reset()
            playerAttached = false
            return true
        }
        return false
    }

    private func isFullDuplexActiveOnQueue(for route: AudioOutputRoute) -> Bool {
        guard route == .speaker else { return true }
        let profile = deviceProfileProvider()
        guard CoreAudioLatencyEstimator.isValidDeviceProfileID(profile) else { return false }
        return aecGate.isSpeakerFullDuplexUnlocked(deviceProfileId: profile)
    }

    public func currentOutputRoute() -> AudioOutputRoute {
        outputRouteProvider()
    }

    public func isEchoGated(
        route: AudioOutputRoute? = nil,
        nowMs: Double? = nil
    ) -> Bool {
        let effectiveRoute = route ?? outputRouteProvider()
        guard effectiveRoute == .speaker else { return false }
        let liveProfile = deviceProfileProvider()
        let effectiveNow = nowMs ?? monotonicClock()
        let snap = snapshotLock.withLock { snapshot }
        let liveSpeakerFullDuplex = CoreAudioLatencyEstimator.isValidDeviceProfileID(liveProfile) &&
            snap.verifiedDeviceProfiles.contains(liveProfile)
        guard !liveSpeakerFullDuplex else { return false }
        switch snap.phase {
        case .idle:
            return false
        case .playing:
            return true
        case .acousticTail(_, let endedAt, let dueAt):
            return effectiveNow >= endedAt && effectiveNow < dueAt
        }
    }

    // A short final packet is not a complete AEC3 processing block. It must
    // not use a full-duplex grant intended only for filtered samples.
    func permitsRawRemainder(startMs: Double?) -> Bool {
        let now = monotonicClock()
        guard let startMs, startMs.isFinite, (-10...250).contains(now - startMs) else { return false }
        let snap = snapshotLock.withLock { snapshot }
        return startMs > snap.rawCaptureBlockedUntilMs &&
            !(snap.speaking && (snap.route == .speaker || outputRouteProvider() == .speaker))
    }

    public func currentEchoGateForTesting() -> AcousticEchoGate {
        snapshotLock.withLock { snapshot.echoGate }
    }

    var isSpeakingThreadSafe: Bool {
        snapshotLock.withLock { snapshot.speaking }
    }

    public var isSpeaking: Bool {
        let snapSpeaking = snapshotLock.withLock { snapshot.speaking }
        if snapSpeaking { return true }
        return Thread.isMainThread ? synthesizer.isSpeaking : false
    }

    public var currentClearGeneration: UInt64 {
        snapshotLock.withLock { snapshot.clearGeneration }
    }

    public var currentPlaybackGeneration: UInt64 {
        snapshotLock.withLock { snapshot.playbackGeneration }
    }

    public var currentPlayedMs: Double {
        snapshotLock.withLock { snapshot.playedMs }
    }

    public var isAEC3FullDuplexActive: Bool {
        let route = outputRouteProvider()
        guard route == .speaker else { return false }
        let profile = deviceProfileProvider()
        guard CoreAudioLatencyEstimator.isValidDeviceProfileID(profile) else { return false }
        return snapshotLock.withLock { snapshot.verifiedDeviceProfiles.contains(profile) }
    }

    public var engineReconfigurationCountForTesting: Int {
        snapshotLock.withLock { snapshot.engineReconfigCount }
    }

    public func aec3TelemetrySnapshot() -> (telemetry: AEC3ProcessingTelemetry, gate: HardwareAEC3VerificationGate) {
        performOnAudioQueueSync {
            (aecProcessor.telemetry(), aecGate)
        }
    }

    /// Evaluates the live `aecProcessor.telemetry()` accumulated on `audioStateQueue` against
    /// the current active device profile (`deviceProfileProvider()`) — never trusting caller-supplied
    /// ERLE or forged `"out:0-in:0"` IDs [C2B P1-2, D2-04].
    @discardableResult
    public func evaluateAndUnlockHardwareAEC3FromLiveTelemetry() -> Bool {
        let (unlocked, route, gen, nowSpeaking, shouldReleaseGate) = performOnAudioQueueSync {
            () -> (Bool, AudioOutputRoute, UInt64, Bool, Bool) in
            let liveProfile = deviceProfileProvider()
            guard simulatedPlayback else {
                return (false, outputRouteProvider(), stateMachine.playbackGeneration, stateMachine.isSpeaking, false)
            }
            let liveTelemetry = aecProcessor.telemetry()
            let ok = aecGate.recordHardwareVerificationFromTelemetry(
                deviceProfileId: liveProfile,
                telemetry: liveTelemetry
            )
            let r = outputRouteProvider()
            let fullDuplex = isFullDuplexActiveOnQueue(for: r)
            let wasGated = stateMachine.shouldGateMicInput(route: r, nowMs: monotonicClock())
            let nextGen = stateMachine.handleRouteOrEngineChange(
                newRoute: r,
                aecFullDuplex: fullDuplex,
                engineStopped: false
            )
            if fullDuplex {
                cancelTailTimerOnQueue()
            }
            publishSnapshotOnQueue()
            let nowGated = stateMachine.shouldGateMicInput(route: r, nowMs: monotonicClock())
            return (ok, r, nextGen, stateMachine.isSpeaking, wasGated && !nowGated)
        }
        if shouldReleaseGate {
            onEchoGateStateChanged?(false, gen)
            onPlaybackRouteStateChanged?(nowSpeaking, route, 0)
            onPlaybackRouteStateChangedWithGen?(nowSpeaking, route, 0, gen, unlocked)
        }
        return unlocked
    }

    private func resetLiveEchoOnQueue() {
        playbackReference = nil
        lastFilteredCaptureMs = nil
        webRTC = nil
        aecGate.endPlayback()
        simulatedPlayback = false
    }

    /// Only actual player time can unlock a hardware playback generation.
    /// Lost clocks, changed routes and gaps require a new convergence window.
    private func filterRenderedAudioOnQueue(
        _ pcm: Data, captureEndMs: Double?, route: AudioOutputRoute
    ) -> (cleaned: Data, erle: Double, verified: Bool) {
        func reject(_ reason: String) -> (Data, Double, Bool) {
            webRTC = nil
            liveEchoStats.rejected += 1
            liveEchoStats.lastRejection = reason
            return (Data(), 0, false)
        }
        guard route == .speaker, stateMachine.isSpeaking, playbackReference != nil,
              let captureEndMs else { return reject("missing_reference") }
        guard playbackReference?.device == deviceProfileProvider(),
              playbackReference?.generation == stateMachine.playbackGeneration else {
            playbackReference = nil
            return reject("route_changed")
        }
        guard playerNode.isPlaying, let when = playerNode.lastRenderTime, when.isHostTimeValid,
              let position = playerNode.playerTime(forNodeTime: when),
              position.isSampleTimeValid, position.sampleRate == 24_000,
              let rendered = Int(exactly: position.sampleTime), rendered >= 0 else {
            return reject("player_clock")
        }
        let renderMs = AVAudioTime.seconds(forHostTime: when.hostTime) * 1_000
        #if SKYDIVE_VOICE_LAB
        if liveEchoStats.snapshots.count < 8, let ref = playbackReference,
           liveEchoStats.rejected < 5 || liveEchoStats.rejected % 25 == 0 && liveEchoStats.frames == 0 {
            let delta = Int((renderMs - captureEndMs).rounded())
            let age = Int((monotonicClock() - captureEndMs).rounded())
            liveEchoStats.snapshots.append("\(rendered)/\(ref.scheduled)/\(delta)/\(age)/\(ref.discarded)")
        }
        #endif
        guard let far = playbackReference?.take(count: pcm.count / 2, rendered: rendered,
                                                 renderMs: renderMs, captureEndMs: captureEndMs,
                                                 nowMs: monotonicClock()) else {
            return reject("reference_gap")
        }
        if webRTC == nil { webRTC = WebRTCEchoCanceller() }
        guard let webRTC else { return reject("unavailable") }
        let delay = Int(aecProcessor.estimatedHardwareDelayMs.rounded())
        guard webRTC.render(far), let out = webRTC.capture(pcm, delayMs: delay, clockedRender: true),
              out.cleanedPCM16.count == pcm.count else { return reject("filter") }
        let filtered = out.cleanedPCM16, verified = out.verified, erle = out.measuredErleDb
        liveEchoStats.frames += pcm.count / 480
        liveEchoStats.windowFrames = out.windowFrames
        liveEchoStats.delayMs = out.delayMs
        liveEchoStats.erleDb = erle
        #if SKYDIVE_VOICE_LAB
        if liveEchoStats.levels.count < 400, let start = liveEchoStats.startedMs {
            func level(_ data: Data) -> Int { Int((PCMChunker.normalizedRmsLevel(pcm16: data) * 100).rounded()) }
            let ms = Int((captureEndMs - start).rounded())
            liveEchoStats.levels.append("\(ms)/\(level(far))/\(level(pcm))/\(level(filtered))/\(verified ? 1 : 0)/\(liveEchoStats.windowFrames)/\(webRTC.labPath)/\(webRTC.labDrop)")
        }
        #endif
        lastFilteredCaptureMs = captureEndMs
        if verified { liveEchoStats.verifiedFrames += pcm.count / 480 }
        return (filtered, erle, verified)
    }

    /// Signal measurements only. Never retain microphone samples or text.
    struct LiveEchoStats: Sendable {
        #if SKYDIVE_VOICE_LAB
        var snapshots = [String]()
        var levels = [String]()
        var startedMs: Double?
        #endif
        var frames = 0
        var verifiedFrames = 0
        var windowFrames = 0
        var delayMs: Int?
        var erleDb = 0.0
        var rejected = 0
        var lastRejection: String?
    }
    private var liveEchoStats = LiveEchoStats()

    func echoStats() -> LiveEchoStats { performOnAudioQueueSync { liveEchoStats } }

    public func processMicCapturePCM16(
        _ pcm16: Data,
        captureTimestampMs: Double? = nil
    ) -> (cleanedPCM16: Data, shouldGateMic: Bool, measuredErleDb: Double, trippedFallback: Bool) {
        let (cleaned, shouldGate, erleDb, tripped, changed, gen, route, active) = performOnAudioQueueSync {
            () -> (Data, Bool, Double, Bool, Bool, UInt64, AudioOutputRoute, Bool) in
            let route = outputRouteProvider()
            let now = simulatedPlayback ? captureTimestampMs ?? monotonicClock() : monotonicClock()
            if interruptedTail != nil {
                if !stateMachine.isSpeaking,
                   interruptedTail?.includes(end: captureTimestampMs, samples: pcm16.count / 2, now: now) == true {
                    let tail = interruptedTail?.process(pcm16, end: captureTimestampMs, profile: deviceProfileProvider(),
                                                        delay: Int(aecProcessor.estimatedHardwareDelayMs.rounded()))
                    return (tail.map(PCMChunker.normalizedVerifiedSpeech) ?? Data(), tail == nil,
                            0, false, false, stateMachine.playbackGeneration, route, false)
                }
                interruptedTail = nil
            }
            // A delayed delivery can cross a playback completion, clear or
            // route change. Judge it by capture time, not delivery time.
            if !simulatedPlayback, let end = captureTimestampMs,
               end - Double(pcm16.count) / 48 <= snapshotLock.withLock({ snapshot.rawCaptureBlockedUntilMs }),
               !stateMachine.isSpeaking || route != .speaker {
                return (Data(), true, 0, false, false, stateMachine.playbackGeneration, route, false)
            }
            let previous = stateMachine.aecFullDuplexActive && stateMachine.currentRoute == .speaker
            var out = pcm16
            var erle = 0.0
            var tripped = false
            if simulatedPlayback {
                // Deterministic calibration exercises the legacy drift and safety
                // model. A real schedule always resets this isolated state.
                let sim = aecProcessor.processNearEndCapture(pcm16: pcm16, captureTimestampMs: now)
                if sim.selfExcitationTripped {
                    aecGate.tripRuntimeSafetyFallback(reason: "aec3_self_excitation")
                    tripped = true
                }
                out = sim.cleanedPCM16
                erle = sim.measuredErleDb
            } else if stateMachine.isSpeaking && route == .speaker {
                let result = filterRenderedAudioOnQueue(pcm16, captureEndMs: captureTimestampMs, route: route)
                let device = deviceProfileProvider()
                if result.verified, let ref = playbackReference, ref.device == device {
                    aecGate.recordVerifiedPlayback(device: device)
                } else if previous {
                    aecGate.tripRuntimeSafetyFallback(reason: "aec3_verification_lost")
                    tripped = true
                }
                out = result.verified ? PCMChunker.normalizedVerifiedSpeech(result.cleaned) : Data()
                erle = result.erle
            } else if playbackReference != nil {
                resetLiveEchoOnQueue()
            }
            let active = isFullDuplexActiveOnQueue(for: route)
            let changed = stateMachine.aecFullDuplexActive != active || stateMachine.currentRoute != route
            if changed {
                _ = stateMachine.handleRouteOrEngineChange(newRoute: route, aecFullDuplex: active, engineStopped: false)
                publishSnapshotOnQueue()
            }
            let gated = stateMachine.shouldGateMicInput(route: route, nowMs: now)
            let data = gated ? Data() : (route == .speaker && active ? out : pcm16)
            return (data, gated, erle, tripped, changed, stateMachine.playbackGeneration, route, active)
        }
        if changed {
            onEchoGateStateChanged?(shouldGate, gen)
            onPlaybackRouteStateChangedWithGen?(isSpeaking, route, 0, gen, active)
        }
        return (cleaned, shouldGate, erleDb, tripped)
    }
    public func speak(_ text: String, listening: Bool = false) {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }

        let (utteranceGen, wasSpeaking, route, fullDuplex, gatedNow) = performOnAudioQueueSync {
            () -> (UInt64, Bool, AudioOutputRoute, Bool, Bool) in
            cancelTailTimerOnQueue()
            let prevSpeaking = stateMachine.isSpeaking
            let r = outputRouteProvider()
            resetLiveEchoOnQueue()
            let fd = isFullDuplexActiveOnQueue(for: r)
            renderingUtterance = nil
            utteranceGenerations.removeAll()
            #if SKYDIVE_VOICE_LAB
            liveEchoStats = LiveEchoStats()
            liveEchoStats.startedMs = monotonicClock()
            #endif
            let gen = stateMachine.beginSynthUtterance(route: r, aecFullDuplex: fd)
            let flushed = flushPlayerNodeBuffersOnQueue(detachWhenStopped: false)
            publishSnapshotOnQueue(playerFlushDelta: flushed ? 1 : 0)
            let gated = stateMachine.shouldGateMicInput(route: r, nowMs: monotonicClock())
            return (gen, prevSpeaking, r, fd, gated)
        }

        if !wasSpeaking {
            onSpeakingStateChanged?(true)
        }
        if gatedNow {
            onEchoGateStateChanged?(true, utteranceGen)
        }
        onPlaybackRouteStateChanged?(true, route, 0)
        onPlaybackRouteStateChangedWithGen?(true, route, 0, utteranceGen, fullDuplex)

        DispatchQueue.main.async { [weak self] in
            guard let self else { return }
            let utterance = AVSpeechUtterance(string: trimmed)
            utterance.rate = AVSpeechUtteranceDefaultSpeechRate
            let renderPCM = route == .speaker && WebRTCEchoCanceller.isAvailable
            let key = ObjectIdentifier(utterance)
            let stillCurrent = self.performOnAudioQueueSync { () -> Bool in
                guard self.stateMachine.playbackGeneration == utteranceGen else { return false }
                self.utteranceGenerations[key] = utteranceGen
                self.renderingUtterance = renderPCM ? key : nil
                return true
            }
            guard stillCurrent else { return }
            if self.synthesizer.isSpeaking {
                self.synthesizer.stopSpeaking(at: .immediate)
            }
            guard renderPCM else {
                self.synthesizer.speak(utterance)
                return
            }
            let converter = MonoPCM16Converter()
            self.synthesizer.write(utterance) { [weak self] buffer in
                guard let self else { return }
                self.performOnAudioQueueSync {
                    guard self.stateMachine.playbackGeneration == utteranceGen,
                          self.renderingUtterance == key, self.utteranceGenerations[key] == utteranceGen else { return }
                    guard let input = buffer as? AVAudioPCMBuffer, input.frameLength > 0,
                          let data = converter.convert(input) else {
                        self.handleSynthesizerUtteranceEnded(utterance, fromWriter: true)
                        return
                    }
                    self.schedulePCM(data, scheduleOnAudioHardware: true, synthesized: true, listening: listening)
                }
            }
        }
    }

    public func enqueuePCM16Audio(
        _ pcmData: Data,
        scheduleOnAudioHardware: Bool = true, listening: Bool = false
    ) {
        schedulePCM(pcmData, scheduleOnAudioHardware: scheduleOnAudioHardware, synthesized: false, listening: listening)
    }

    // Leave headroom for a near-end voice on an open microphone. Apply gain
    // before splitting playback and reference, never to the system volume.
    static func speakerSamples(_ input: Data, listening: Bool, route: AudioOutputRoute) -> Data {
        guard listening, route == .speaker, input.count.isMultiple(of: 2) else { return input }
        var samples = [Int16](repeating: 0, count: input.count / 2)
        _ = samples.withUnsafeMutableBytes { input.copyBytes(to: $0) }
        for i in samples.indices { samples[i] /= 4 }
        // Quantization noise in speech pauses can invalidate a known
        // reference. Convert complete 10 ms blocks below -60 dBFS to
        // silence in BOTH the speaker samples and the matching reference.
        for i in stride(from: 0, to: samples.count, by: 240) where i + 240 <= samples.count {
            let block = i..<(i + 240)
            if samples[block].allSatisfy({ abs(Int($0)) <= 32 }) {
                for j in block { samples[j] = 0 }
            }
        }
        return samples.withUnsafeBytes { Data($0) }
    }

    private func schedulePCM(_ input: Data, scheduleOnAudioHardware: Bool, synthesized: Bool, listening: Bool) {
        guard !input.isEmpty, input.count.isMultiple(of: 2) else { return }
        let pcmData = listening && scheduleOnAudioHardware && WebRTCEchoCanceller.isAvailable
            ? Self.speakerSamples(input, listening: true, route: outputRouteProvider()) : input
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

        let (gen, wasFirstBuffer, wasSpeaking, route, fullDuplex, gatedNow, engineReady) = performOnAudioQueueSync {
            () -> (UInt64, Bool, Bool, AudioOutputRoute, Bool, Bool, Bool) in
            cancelTailTimerOnQueue()
            let prevSpeaking = stateMachine.isSpeaking
            let r = outputRouteProvider()
            if !prevSpeaking || simulatedPlayback == scheduleOnAudioHardware {
                resetLiveEchoOnQueue()
                simulatedPlayback = !scheduleOnAudioHardware
                aecProcessor.reset(estimatedHardwareDelayMs: aecProcessor.estimatedHardwareDelayMs)
            }
            let ready = scheduleOnAudioHardware ? ensurePlaybackStartedOnQueue() : false
            let fd = isFullDuplexActiveOnQueue(for: r)
            let (g, first) = stateMachine.schedulePCMBuffer(route: r, aecFullDuplex: fd)
            if simulatedPlayback {
                aecProcessor.enqueueFarEndReference(pcm16: pcmData, renderTimestampMs: monotonicClock())
            }
            if ready {
                if first {
                    // stop resets the sample clock, including any previous silent interval.
                    if playerNode.isPlaying { playerNode.stop() }
                    let profile = deviceProfileProvider()
                    if r == .speaker && WebRTCEchoCanceller.isAvailable &&
                        CoreAudioLatencyEstimator.isValidDeviceProfileID(profile) {
                        playbackReference = PlaybackReference(device: profile, generation: g)
                    }
                }
                if playbackReference != nil {
                    let rendered = playerNode.lastRenderTime
                        .flatMap { playerNode.playerTime(forNodeTime: $0) }
                        .flatMap { Int(exactly: $0.sampleTime) }
                    // A player scheduled ahead of its first output quantum reports
                    // negative sample time. No reference has been rendered yet.
                    playbackReference?.schedule(pcmData, rendered: first ? 0 : max(0, rendered ?? 0))
                }
                // Always hop asynchronously onto `audioStateQueue` from `AVAudioPlayerNode`'s hardware
                // completion callback: `-[AVAudioPlayerNode stop]` drains pending completion handlers
                // synchronously via AVFAudio's internal barrier queue while `clearAudio()` already owns
                // `audioStateQueue` on the calling thread.
                playerNode.scheduleBuffer(buffer, completionCallbackType: .dataPlayedBack) { [weak self] _ in
                    self?.audioStateQueue.async { [weak self] in
                        self?.handlePCMBufferCompleted(generation: g, sampleCount: sampleCount)
                    }
                }
                if !playerNode.isPlaying && playbackEngine.isRunning {
                    playerNode.play()
                }
            }
            publishSnapshotOnQueue()
            let gated = stateMachine.shouldGateMicInput(route: r, nowMs: monotonicClock())
            return (g, first, prevSpeaking, r, fd, gated, ready)
        }

        if wasFirstBuffer && !synthesized {
            DispatchQueue.main.async { [weak self] in
                guard let self, self.currentPlaybackGeneration == gen, self.synthesizer.isSpeaking else { return }
                self.synthesizer.stopSpeaking(at: .immediate)
            }
        }
        if !wasSpeaking {
            onSpeakingStateChanged?(true)
        }
        if gatedNow {
            onEchoGateStateChanged?(true, gen)
        }
        onPlaybackRouteStateChanged?(true, route, 0)
        onPlaybackRouteStateChangedWithGen?(true, route, 0, gen, fullDuplex)

        // If running headless without an active CoreAudio output device, complete deterministically
        if scheduleOnAudioHardware && !engineReady {
            audioStateQueue.async { [weak self] in
                self?.handlePCMBufferCompleted(generation: gen, sampleCount: sampleCount)
            }
        }
    }

    /// Deterministic test hook completing a scheduled PCM buffer under a specific generation.
    public func completeScheduledPCMBufferForTesting(generation: UInt64, sampleCount: Int) {
        handlePCMBufferCompleted(generation: generation, sampleCount: sampleCount)
    }

    private func handlePCMBufferCompleted(generation: UInt64, sampleCount: Int) {
        let outcome = performOnAudioQueueSync {
            () -> (accepted: Bool, finished: Bool, tailDelayMs: Double, playedMs: Double, route: AudioOutputRoute, fullDuplex: Bool, gatedAfter: Bool) in
            let nowMs = monotonicClock()
            let r = outputRouteProvider()
            // No raw audio during the physical tail after the final sample.
            if generation == stateMachine.playbackGeneration && stateMachine.pendingPCMCount == 1 {
                resetLiveEchoOnQueue()
            }
            let fd = isFullDuplexActiveOnQueue(for: r)
            let res = stateMachine.completePCMBuffer(
                generation: generation,
                sampleCount: sampleCount,
                route: r,
                aecFullDuplex: fd,
                nowMs: nowMs
            )
            if res.accepted && res.finishedPlayout && res.tailDelayMs > 0 {
                scheduleAcousticTailTimerOnQueue(generation: generation, delayMs: res.tailDelayMs)
            }
            publishSnapshotOnQueue()
            let gated = stateMachine.shouldGateMicInput(route: r, nowMs: nowMs)
            return (res.accepted, res.finishedPlayout, res.tailDelayMs, res.totalPlayedMs, r, fd, gated)
        }
        guard outcome.accepted else { return }
        if outcome.finished {
            onSpeakingStateChanged?(false)
            let tailInt = Int(outcome.tailDelayMs.rounded())
            onPlaybackRouteStateChanged?(false, outcome.route, tailInt)
            onPlaybackRouteStateChangedWithGen?(false, outcome.route, tailInt, generation, outcome.fullDuplex)
            onEchoGateStateChanged?(outcome.gatedAfter, generation)
            onPlaybackProgressChanged?(false, outcome.playedMs, generation)
        } else {
            onPlaybackProgressChanged?(true, outcome.playedMs, generation)
        }
    }

    /// Immediately stops TTS speech synthesis and flushes all queued `AVAudioPlayerNode`
    /// playout buffers on `audioStateQueue` (called on `audio.clear`, Escape, or barge-in).
    public func clearAudio() {
        let (wasSpeaking, playedMs, nextPlaybackGen, route, fullDuplex) = performOnAudioQueueSync {
            () -> (Bool, Double, UInt64, AudioOutputRoute, Bool) in
            cancelTailTimerOnQueue()
            let prevSpeaking = stateMachine.isSpeaking
            let r = outputRouteProvider()
            if prevSpeaking, r == .speaker, !simulatedPlayback {
                // A queued utterance can be cancelled before the player is
                // attached. AVAudioNode raises an exception on lastRenderTime
                // for detached nodes, even when clear is called immediately.
                let attached = playbackReference != nil && playerAttached && playerNode.engine === playbackEngine &&
                    playbackEngine.attachedNodes.contains(playerNode)
                let position = attached ? playerNode.lastRenderTime
                    .flatMap { playerNode.playerTime(forNodeTime: $0) }
                    .flatMap { Int(exactly: $0.sampleTime) } : nil
                let rendered = position.flatMap { playbackReference?.remainingRendered(through: $0) }
                let device = deviceProfileProvider()
                let verified = device == playbackReference?.device && isFullDuplexActiveOnQueue(for: .speaker)
                interruptedTail = InterruptedPlaybackTail(at: monotonicClock(), duration: stateMachine.tailMs,
                    device: device, filter: verified ? webRTC : nil, reference: rendered, lastCapture: lastFilteredCaptureMs)
            }
            resetLiveEchoOnQueue()
            let fd = isFullDuplexActiveOnQueue(for: r)
            let cleared = stateMachine.clearImmediate(route: r, aecFullDuplex: fd)
            utteranceGenerations.removeAll()
            renderingUtterance = nil
            aecProcessor.reset(estimatedHardwareDelayMs: aecProcessor.estimatedHardwareDelayMs)
            let flushed = flushPlayerNodeBuffersOnQueue(detachWhenStopped: false)
            publishSnapshotOnQueue(playerFlushDelta: flushed ? 1 : 0)
            return (prevSpeaking, cleared.interruptedPlayedMs, cleared.playbackGen, r, fd)
        }

        if wasSpeaking {
            onSpeakingStateChanged?(false)
        }
        onEchoGateStateChanged?(false, nextPlaybackGen)
        onPlaybackRouteStateChanged?(false, route, 0)
        onPlaybackRouteStateChangedWithGen?(false, route, 0, nextPlaybackGen, fullDuplex)
        onPlaybackProgressChanged?(false, playedMs, nextPlaybackGen)

        let stopSynth = { [weak self] in
            guard let self, self.currentPlaybackGeneration == nextPlaybackGen else { return }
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

    /// Synchronously exercises output device hot-swap / `AVAudioEngineConfigurationChange`
    /// recovery on `audioStateQueue` for deterministic tests [D2-03].
    public func simulateEngineConfigurationChangeForTesting(engineStopped: Bool = true) {
        handleEngineOrRouteReconfiguration(engineStopped: engineStopped)
    }

    private func scheduleEngineOrRouteReconfiguration(engineStopped: Bool) {
        audioStateQueue.async { [weak self] in
            self?.handleEngineOrRouteReconfiguration(engineStopped: engineStopped)
        }
    }

    private func handleEngineOrRouteReconfiguration(engineStopped: Bool) {
        let (wasSpeaking, nowSpeaking, wasGated, nowGated, route, fullDuplex, nextGen) = performOnAudioQueueSync {
            () -> (Bool, Bool, Bool, Bool, AudioOutputRoute, Bool, UInt64) in
            let nowMs = monotonicClock()
            let prevSpeaking = stateMachine.isSpeaking
            let prevGated = stateMachine.shouldGateMicInput(nowMs: nowMs)
            let newRoute = outputRouteProvider()
            resetLiveEchoOnQueue()
            let fd = isFullDuplexActiveOnQueue(for: newRoute)

            var flushedDelta = 0
            if engineStopped {
                cancelTailTimerOnQueue()
                utteranceGenerations.removeAll()
                renderingUtterance = nil
                if playbackEngine.isRunning {
                    playbackEngine.stop()
                }
                if flushPlayerNodeBuffersOnQueue(detachWhenStopped: true) {
                    flushedDelta += 1
                } else {
                    playbackEngine.reset()
                    flushedDelta += 1
                }
                playbackStarted = false
                aecProcessor.reset(estimatedHardwareDelayMs: CoreAudioLatencyEstimator.estimateRoundTripDelayMs())
                if ensurePlaybackStartedOnQueue() {
                    // Guarantee freshly re-attached/connected playerNode has zero residual buffers before resuming.
                    _ = flushPlayerNodeBuffersOnQueue(detachWhenStopped: false)
                }
            } else if newRoute == .headphones || fd {
                cancelTailTimerOnQueue()
            }

            let gen = stateMachine.handleRouteOrEngineChange(
                newRoute: newRoute,
                aecFullDuplex: fd,
                engineStopped: engineStopped
            )
            publishSnapshotOnQueue(engineReconfigDelta: 1, playerFlushDelta: flushedDelta)
            let curSpeaking = stateMachine.isSpeaking
            let curGated = stateMachine.shouldGateMicInput(route: newRoute, nowMs: nowMs)
            return (prevSpeaking, curSpeaking, prevGated, curGated, newRoute, fd, gen)
        }

        if engineStopped {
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
        if wasSpeaking != nowSpeaking {
            onSpeakingStateChanged?(nowSpeaking)
        }
        if wasGated != nowGated || !nowGated {
            onEchoGateStateChanged?(nowGated, nextGen)
        }
        onPlaybackRouteStateChanged?(nowSpeaking, route, 0)
        onPlaybackRouteStateChangedWithGen?(nowSpeaking, route, 0, nextGen, fullDuplex)
    }

    public func speechSynthesizer(_ synthesizer: AVSpeechSynthesizer, didFinish utterance: AVSpeechUtterance) {
        handleSynthesizerUtteranceEnded(utterance)
    }

    public func speechSynthesizer(_ synthesizer: AVSpeechSynthesizer, didCancel utterance: AVSpeechUtterance) {
        handleSynthesizerUtteranceEnded(utterance, fromWriter: true)
    }

    private func handleSynthesizerUtteranceEnded(_ utterance: AVSpeechUtterance, fromWriter: Bool = false) {
        let key = ObjectIdentifier(utterance)
        audioStateQueue.async { [weak self] in
            guard let self else { return }
            guard fromWriter || self.renderingUtterance != key else { return }
            if self.renderingUtterance == key { self.renderingUtterance = nil }
            guard let boundGen = self.utteranceGenerations.removeValue(forKey: key) else {
                return
            }
            let nowMs = self.monotonicClock()
            let r = self.outputRouteProvider()
            if boundGen == self.stateMachine.playbackGeneration && self.stateMachine.pendingPCMCount == 0 {
                self.resetLiveEchoOnQueue()
            }
            let fd = self.isFullDuplexActiveOnQueue(for: r)
            let res = self.stateMachine.completeSynthUtterance(
                generation: boundGen,
                route: r,
                aecFullDuplex: fd,
                nowMs: nowMs
            )
            guard res.accepted else { return }
            if res.finishedPlayout && res.tailDelayMs > 0 {
                self.scheduleAcousticTailTimerOnQueue(generation: boundGen, delayMs: res.tailDelayMs)
            }
            self.publishSnapshotOnQueue()
            let gatedAfter = self.stateMachine.shouldGateMicInput(route: r, nowMs: nowMs)
            if res.finishedPlayout {
                self.onSpeakingStateChanged?(false)
                let tailInt = Int(res.tailDelayMs.rounded())
                self.onPlaybackRouteStateChanged?(false, r, tailInt)
                self.onPlaybackRouteStateChangedWithGen?(false, r, tailInt, boundGen, fd)
                if !gatedAfter {
                    self.onEchoGateStateChanged?(false, boundGen)
                }
            }
        }
    }

    private func cancelTailTimerOnQueue() {
        tailWorkItem?.cancel()
        tailWorkItem = nil
    }

    private func scheduleAcousticTailTimerOnQueue(generation: UInt64, delayMs: Double) {
        cancelTailTimerOnQueue()
        let item = DispatchWorkItem { [weak self] in
            guard let self else { return }
            let nowMs = self.monotonicClock()
            switch self.stateMachine.pollOrCompleteAcousticTail(
                expectedGeneration: generation,
                nowMs: nowMs
            ) {
            case .staleGeneration:
                break
            case .remaining(let remMs):
                self.scheduleAcousticTailTimerOnQueue(generation: generation, delayMs: max(1.0, remMs))
            case .released(let releasedGen):
                self.tailWorkItem = nil
                self.publishSnapshotOnQueue()
                let r = self.outputRouteProvider()
                let fd = self.isFullDuplexActiveOnQueue(for: r)
                self.onEchoGateStateChanged?(false, releasedGen)
                self.onPlaybackRouteStateChanged?(false, r, 0)
                self.onPlaybackRouteStateChangedWithGen?(false, r, 0, releasedGen, fd)
            }
        }
        tailWorkItem = item
        audioStateQueue.asyncAfter(deadline: .now() + max(0.001, delayMs / 1000.0), execute: item)
    }

    @discardableResult
    private func ensurePlaybackStartedOnQueue() -> Bool {
        if playbackStarted && playbackEngine.isRunning && playerNode.engine === playbackEngine {
            return true
        }
        guard CoreAudioLatencyEstimator.isAudioDeviceAlive(isInput: false) else {
            playbackStarted = false
            return false
        }
        let outFormat = playbackEngine.outputNode.outputFormat(forBus: 0)
        guard outFormat.sampleRate > 0, outFormat.channelCount > 0 else {
            playbackStarted = false
            return false
        }
        if !playbackEngine.attachedNodes.contains(playerNode) {
            playbackEngine.attach(playerNode)
        }
        playerAttached = true
        let mixerFormat = playbackEngine.mainMixerNode.outputFormat(forBus: 0)
        guard mixerFormat.sampleRate > 0, mixerFormat.channelCount > 0 else {
            playbackStarted = false
            return false
        }
        if playbackEngine.outputConnectionPoints(for: playerNode, outputBus: 0).isEmpty {
            playbackEngine.connect(playerNode, to: playbackEngine.mainMixerNode, format: pcmFormat)
        }
        do {
            try playbackEngine.start()
            playbackStarted = true
            return true
        } catch {
            playbackStarted = false
            return false
        }
    }
}
