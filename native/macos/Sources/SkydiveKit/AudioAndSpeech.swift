import Accelerate
import AVFoundation
import CoreAudio
import Darwin
import Foundation
import Speech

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

    public mutating func processLevel(_ level: Double) -> VADEvent {
        let clamped = max(0.0, min(1.0, level))
        let effectiveStart = max(speechStartThreshold, min(0.75, noiseFloor + 0.12))
        let effectiveContinue = max(speechContinueThreshold, min(0.65, noiseFloor + 0.06))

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
        if clamped < effectiveContinue {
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
/// Apple Speech may finalize several segments during a single held shortcut.
/// This buffer is owned by the recognizer lock, just like its generation.
struct HeldDictation {
    let untilRelease: Bool
    private var parts = [String]()
    private(set) var pending: UInt64?

    init(untilRelease: Bool = false) { self.untilRelease = untilRelease }

    mutating func accept(_ text: String) -> String? {
        guard !text.isEmpty else { return nil }
        guard untilRelease else { return text }
        parts.append(text)
        return nil
    }

    mutating func finish(commit: Bool) -> String? {
        defer { parts.removeAll(); pending = nil }
        guard commit, !parts.isEmpty else { return nil }
        return parts.joined(separator: " ")
    }

    mutating func waitForFinal(generation: UInt64) {
        if untilRelease { pending = generation }
    }

    mutating func resolve(generation: UInt64, partial: String, commit: Bool) -> String? {
        guard pending == generation else { return nil }
        // A final result clears latestTranscript. A remaining partial can
        // still contain an unfinished negation or correction.
        return finish(commit: commit && partial.isEmpty)
    }
}

public final class NativeSpeechTranscriber: @unchecked Sendable {
    public typealias TranscriptHandler = @Sendable (String) -> Void
    public typealias UnavailableHandler = @Sendable (String) -> Void

    private let lock = NSLock()
    private let timerQueue = DispatchQueue(label: "com.heylinger.skydive.speech.timer", qos: .userInitiated)
    private var recognizer: SFSpeechRecognizer?
    private var recognitionRequest: SFSpeechAudioBufferRecognitionRequest?
    private var recognitionTask: SFSpeechRecognitionTask?
    private var transcriptCommitTimer: DispatchWorkItem?
    private let transcriptSilenceTimeout: TimeInterval = 1.35
    private var isListening = false
    private var isPausedForTTS = false
    private var generation: UInt64 = 0
    private var latestTranscript: String = ""
    private var submittedForGeneration = false
    private var hadTranscriptInCurrentTask = false
    private var errorRecovery = SpeechErrorRecoveryPolicy()
    private var dictation = HeldDictation()
    private var releaseCheck: (@Sendable () -> Bool)?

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

    public func startListening(untilRelease: Bool = false) {
        cancelPendingRelease()
        guard Self.hasSpeechUsageDescription() else {
            onUnavailable?("missing_speech_usage_description")
            return
        }

        lock.lock()
        dictation = HeldDictation(untilRelease: untilRelease)
        isListening = true
        isPausedForTTS = false
        errorRecovery.reset()
        lock.unlock()

        let authStatus = SFSpeechRecognizer.authorizationStatus()
        switch authStatus {
        case .authorized:
            beginRecognitionTask()
        case .notDetermined:
            SFSpeechRecognizer.requestAuthorization { [weak self] status in
                guard let self else { return }
                let stillListening = self.lock.withLock { self.isListening && !self.isPausedForTTS }
                guard stillListening else { return }
                if status == .authorized {
                    self.beginRecognitionTask()
                } else {
                    self.onUnavailable?("speech_recognition_denied")
                }
            }
        case .denied, .restricted:
            onUnavailable?("speech_recognition_denied")
        @unknown default:
            onUnavailable?("speech_recognition_unavailable")
        }
    }

    public func appendAudioBuffer(_ buffer: AVAudioPCMBuffer) {
        let req = lock.withLock { () -> SFSpeechAudioBufferRecognitionRequest? in
            guard isListening, !isPausedForTTS else { return nil }
            return recognitionRequest
        }
        req?.append(buffer)
    }

    /// Returns the latest non-empty partial transcript for the active utterance, if any.
    public func currentPartialTranscript() -> String? {
        lock.withLock {
            guard isListening, !isPausedForTTS, !submittedForGeneration else { return nil }
            let text = latestTranscript.trimmingCharacters(in: .whitespacesAndNewlines)
            return text.isEmpty ? nil : text
        }
    }

    public func pauseForTTS() {
        let (oldReq, oldTask, oldTimer) = lock.withLock {
            () -> (SFSpeechAudioBufferRecognitionRequest?, SFSpeechRecognitionTask?, DispatchWorkItem?) in
            isPausedForTTS = true
            generation &+= 1
            latestTranscript = ""
            submittedForGeneration = true
            let tuple = (recognitionRequest, recognitionTask, transcriptCommitTimer)
            recognitionRequest = nil
            recognitionTask = nil
            transcriptCommitTimer = nil
            return tuple
        }
        oldTimer?.cancel()
        oldReq?.endAudio()
        oldTask?.cancel()
    }

    public func resumeAfterTTS() {
        let shouldRestart = lock.withLock { () -> Bool in
            guard isPausedForTTS else { return false }
            isPausedForTTS = false
            return isListening
        }
        if shouldRestart && Self.hasSpeechUsageDescription() && SFSpeechRecognizer.authorizationStatus() == .authorized {
            beginRecognitionTask()
        }
    }

    /// Finalizes the current spoken utterance (e.g., on VAD silence or manual stop)
    /// and optionally restarts recognition for the next utterance while the mic stays open.
    @discardableResult
    public func finishCurrentUtterance(restartAfter: Bool) -> String? {
        let (transcript, oldReq, oldTask, oldTimer, shouldRestart) = lock.withLock {
            () -> (String, SFSpeechAudioBufferRecognitionRequest?, SFSpeechRecognitionTask?, DispatchWorkItem?, Bool) in
            guard dictation.pending == nil, !restartAfter || !dictation.untilRelease else {
                return ("", nil, nil, nil, false)
            }
            let text = submittedForGeneration
                ? ""
                : latestTranscript.trimmingCharacters(in: .whitespacesAndNewlines)
            submittedForGeneration = true
            latestTranscript = ""
            generation &+= 1
            let tuple = (recognitionRequest, recognitionTask, transcriptCommitTimer)
            recognitionRequest = nil
            recognitionTask = nil
            transcriptCommitTimer = nil
            let restart = restartAfter && isListening && !isPausedForTTS
            return (dictation.accept(text) ?? "", tuple.0, tuple.1, tuple.2, restart)
        }
        oldTimer?.cancel()
        oldReq?.endAudio()
        oldTask?.cancel()
        if !transcript.isEmpty {
            onFinalTranscript?(transcript)
        }
        if shouldRestart && Self.hasSpeechUsageDescription() && SFSpeechRecognizer.authorizationStatus() == .authorized {
            beginRecognitionTask()
        }
        return transcript.isEmpty ? nil : transcript
    }

    /// End the audio input before consuming the last hypotheses. Cancelling
    /// the task on key-up loses the last word, especially for short commands.
    private func requestFinalOnRelease(canSubmit: @escaping @Sendable () -> Bool) -> Bool {
        let pending = lock.withLock { () -> (UInt64, SFSpeechAudioBufferRecognitionRequest)? in
            guard dictation.untilRelease, isListening, !submittedForGeneration,
                  let request = recognitionRequest else { return nil }
            dictation.waitForFinal(generation: generation)
            releaseCheck = canSubmit
            isListening = false
            transcriptCommitTimer?.cancel()
            transcriptCommitTimer = nil
            return (generation, request)
        }
        guard let (token, request) = pending else { return false }
        request.endAudio()
        timerQueue.asyncAfter(deadline: .now() + 0.75) { [weak self] in
            self?.resolveRelease(token, commit: true)
        }
        return true
    }

    public func cancelPendingRelease() {
        if let token = lock.withLock({ dictation.pending }) {
            resolveRelease(token, commit: false)
        }
    }

    private func resolveRelease(_ token: UInt64, commit: Bool) {
        let (text, task, check) = lock.withLock { () -> (String?, SFSpeechRecognitionTask?, (@Sendable () -> Bool)?) in
            guard generation == token, dictation.pending == token else { return (nil, nil, nil) }
            let text = dictation.resolve(generation: token, partial: latestTranscript, commit: commit)
            generation &+= 1
            latestTranscript = ""
            submittedForGeneration = true
            recognitionRequest = nil
            defer { recognitionTask = nil; releaseCheck = nil }
            return (text, recognitionTask, releaseCheck)
        }
        task?.cancel()
        guard commit, check?() == true else { return }
        if let text { onFinalTranscript?(text) }
        else { onUnavailable?("speech_unconfirmed") }
    }

    public func stopListening(commitPending: Bool, canSubmit: @escaping @Sendable () -> Bool = { true }) {
        if commitPending && requestFinalOnRelease(canSubmit: canSubmit) { return }
        if commitPending, lock.withLock({ !dictation.untilRelease }) {
            _ = finishCurrentUtterance(restartAfter: false)
        }
        let (oldReq, oldTask, oldTimer, held) = lock.withLock {
            () -> (SFSpeechAudioBufferRecognitionRequest?, SFSpeechRecognitionTask?, DispatchWorkItem?, String?) in
            isListening = false
            isPausedForTTS = false
            generation &+= 1
            let complete = latestTranscript.isEmpty
            latestTranscript = ""
            submittedForGeneration = true
            let tuple = (recognitionRequest, recognitionTask, transcriptCommitTimer)
            recognitionRequest = nil
            recognitionTask = nil
            transcriptCommitTimer = nil
            releaseCheck = nil
            return (tuple.0, tuple.1, tuple.2, dictation.finish(commit: commitPending && complete))
        }
        oldTimer?.cancel()
        oldReq?.endAudio()
        oldTask?.cancel()
        if let held, canSubmit() { onFinalTranscript?(held) }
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

    private func scheduleTranscriptInactivityCommit(for expectedGen: UInt64) {
        guard lock.withLock({ !dictation.untilRelease && generation == expectedGen }) else { return }
        let item = DispatchWorkItem { [weak self] in
            guard let self else { return }
            let shouldCommit = self.lock.withLock {
                self.generation == expectedGen && !self.submittedForGeneration && !self.latestTranscript.isEmpty
            }
            if shouldCommit {
                let keepListening = self.lock.withLock { self.isListening && !self.isPausedForTTS }
                _ = self.finishCurrentUtterance(restartAfter: keepListening)
            }
        }
        let prev = lock.withLock { () -> DispatchWorkItem? in
            let old = transcriptCommitTimer
            transcriptCommitTimer = item
            return old
        }
        prev?.cancel()
        timerQueue.asyncAfter(deadline: .now() + transcriptSilenceTimeout, execute: item)
    }

    private func beginRecognitionTask() {
        let locale = Self.preferredLocale()
        guard let rec = SFSpeechRecognizer(locale: locale), rec.isAvailable else {
            onUnavailable?("speech_recognizer_unavailable")
            return
        }

        let (myGen, useOnDevice, oldReq, oldTask) = lock.withLock {
            () -> (UInt64, Bool, SFSpeechAudioBufferRecognitionRequest?, SFSpeechRecognitionTask?) in
            guard isListening, !isPausedForTTS else {
                return (0, false, nil, nil)
            }
            generation &+= 1
            let g = generation
            let prev = (recognitionRequest, recognitionTask)
            let onDevice = rec.supportsOnDeviceRecognition && errorRecovery.preferOnDevice
            recognizer = rec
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
        request.requiresOnDeviceRecognition = useOnDevice
        if #available(macOS 14.0, *) {
            request.addsPunctuation = true
        }

        let stillCurrent = lock.withLock { () -> Bool in
            guard generation == myGen, isListening, !isPausedForTTS else { return false }
            recognitionRequest = request
            return true
        }
        guard stillCurrent else { return }

        let task = rec.recognitionTask(with: request) { [weak self] result, error in
            guard let self else { return }
            if let result {
                let text = result.bestTranscription.formattedString
                    .trimmingCharacters(in: .whitespacesAndNewlines)
                let (isCurrent, shouldEmitFinal, submission) = self.lock.withLock { () -> (Bool, Bool, String?) in
                    guard self.generation == myGen, !self.submittedForGeneration else {
                        return (false, false, nil)
                    }
                    if !text.isEmpty {
                        self.latestTranscript = text
                        self.hadTranscriptInCurrentTask = true
                        self.errorRecovery.noteTranscriptReceived()
                    }
                    if result.isFinal && !text.isEmpty {
                        self.submittedForGeneration = true
                        self.latestTranscript = ""
                        self.recognitionRequest = nil
                        self.recognitionTask = nil
                        return (true, true, self.dictation.accept(text))
                    }
                    return (true, false, nil)
                }
                guard isCurrent else { return }
                if shouldEmitFinal {
                    let oldTimer = self.lock.withLock { () -> DispatchWorkItem? in
                        let t = self.transcriptCommitTimer
                        self.transcriptCommitTimer = nil
                        return t
                    }
                    oldTimer?.cancel()
                    self.resolveRelease(myGen, commit: true)
                    if let submission { self.onFinalTranscript?(submission) }
                    let stillActive = self.lock.withLock { self.isListening && !self.isPausedForTTS }
                    if stillActive {
                        self.beginRecognitionTask()
                    }
                } else if !text.isEmpty {
                    self.onPartialTranscript?(text)
                    self.scheduleTranscriptInactivityCommit(for: myGen)
                }
            }
            if error != nil {
                self.resolveRelease(myGen, commit: true)
                let recovery: SpeechRecoveryAction? = self.lock.withLock { () -> SpeechRecoveryAction? in
                    guard self.generation == myGen else { return nil }
                    self.recognitionRequest = nil
                    self.recognitionTask = nil
                    guard self.isListening && !self.isPausedForTTS else { return nil }
                    if self.dictation.untilRelease, !self.latestTranscript.isEmpty {
                        self.isListening = false
                        return .stopUnavailable("speech_unconfirmed")
                    }
                    let action = self.errorRecovery.evaluateError(
                        hadTranscriptInTask: self.hadTranscriptInCurrentTask,
                        usedOnDevice: useOnDevice
                    )
                    if case .stopUnavailable = action {
                        self.isListening = false
                    }
                    return action
                }
                switch recovery {
                case .retry(_, let delay):
                    DispatchQueue.global(qos: .utility).asyncAfter(deadline: .now() + delay) { [weak self] in
                        self?.beginRecognitionTask()
                    }
                case .stopUnavailable(let reason):
                    self.onUnavailable?(reason)
                case nil:
                    break
                }
            }
        }

        lock.withLock {
            if generation == myGen {
                recognitionTask = task
            } else {
                task.cancel()
            }
        }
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

    /// Computes RMS dBFS normalized into `0.0 ... 1.0` using Accelerate `vDSP_rmsqv`
    /// (`(dB + 50) / 50`) for low-overhead real-time SpeechBoundary detection.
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

    mutating func transition(to state: MicAudioState, now: UInt64 = mach_absolute_time()) {
        epoch &+= 1
        resumedAt = state == .listening ? now : nil
        resetConverter = true
    }

    mutating func begin(at hostTime: UInt64?) -> (epoch: UInt64, reset: Bool)? {
        guard let resumedAt, let hostTime, hostTime >= resumedAt else { return nil }
        defer { resetConverter = false }
        return (epoch, resetConverter)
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
    private var gate = MicrophoneGate()
    private var sampleWindow = MicSampleWindow()
    private var converter: AVAudioConverter?
    private let targetFormat = AVAudioFormat(
        commonFormat: .pcmFormatInt16,
        sampleRate: 24_000,
        channels: 1,
        interleaved: true
    )!

    public var onAudioChunk: ChunkHandler?
    public var onRawAudioBuffer: (@Sendable (AVAudioPCMBuffer) -> Void)?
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
        inputNode.installTap(onBus: 0, bufferSize: 2048, format: inputFormat) { [weak self] buffer, time in
            self?.processInputBuffer(buffer, hostTime: time.isHostTimeValid ? time.hostTime : nil)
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

    public func setMuted(_ muted: Bool) { changeGate { $0.muted = muted } }
    public func setPaused(_ paused: Bool) { changeGate { $0.playback = paused } }
    func setEditing(_ editing: Bool) { changeGate { $0.editing = editing } }
    func setMenuOpen(_ open: Bool) { changeGate { $0.menu = open } }
    func setHostUI(_ open: Bool) { changeGate { $0.hostUI = open } }

    private func changeGate(_ change: (inout MicrophoneGate) -> Void) {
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

    public func stop(flushRemainder: Bool = false, onFlush: ChunkHandler? = nil) {
        lock.lock()
        let active = (micState == .starting || micState == .listening || micState == .muted || micState == .paused)
        let wasListening = (micState == .listening)
        micState = .off
        sampleWindow.transition(to: .off)
        gate.stopped()
        converter = nil
        let remainder = chunker.flush()
        lock.unlock()

        if flushRemainder && wasListening, let remainder, !remainder.isEmpty {
            (onFlush ?? onAudioChunk)?(remainder)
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
        let next = newState == .listening ? gate.activeState : newState
        let changed = micState != next
        micState = next
        sampleWindow.transition(to: next)
        lock.unlock()
        if changed { onStateChanged?(next) }
    }

    private func processInputBuffer(_ buffer: AVAudioPCMBuffer, hostTime: UInt64?) {
        lock.lock()
        let window = sampleWindow.begin(at: hostTime)
        let conv = converter
        lock.unlock()
        guard let (epoch, reset) = window, let conv else { return }
        // Reset only on the tap thread, never concurrently with convert().
        if reset { conv.reset() }
        guard lock.withLock({ sampleWindow.epoch == epoch }) else { return }
        onRawAudioBuffer?(buffer)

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
        let chunks = lock.withLock {
            sampleWindow.epoch == epoch && micState == .listening ? chunker.append(rawData) : []
        }
        for chunk in chunks {
            guard lock.withLock({ sampleWindow.epoch == epoch && micState == .listening }) else { return }
            let level = PCMChunker.normalizedRmsLevel(pcm16: chunk)
            onLevelChanged?(level)
            onAudioChunk?(chunk)
        }
    }
}

public final class SpeechManager: NSObject, @unchecked Sendable, AVSpeechSynthesizerDelegate {
    private let synthesizer = AVSpeechSynthesizer()
    private let lock = NSLock()
    private let outputRouteProvider: @Sendable () -> AudioOutputRoute
    private var echoGate: AcousticEchoGate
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
    public var onPlaybackRouteStateChanged: (@Sendable (Bool, AudioOutputRoute, Int) -> Void)?

    public init(
        tailMs: Double = AcousticEchoGate.defaultTailMs,
        outputRouteProvider: @escaping @Sendable () -> AudioOutputRoute = { AudioRouteDetector.currentDefaultOutputRoute() }
    ) {
        self.echoGate = AcousticEchoGate(tailMs: tailMs)
        self.outputRouteProvider = outputRouteProvider
        super.init()
        synthesizer.delegate = self
    }

    public func currentOutputRoute() -> AudioOutputRoute {
        outputRouteProvider()
    }

    public func isEchoGated(
        route: AudioOutputRoute? = nil,
        nowMs: Double = SkydiveProtocolConstants.monotonicNowMs()
    ) -> Bool {
        let effectiveRoute = route ?? outputRouteProvider()
        return lock.withLock {
            echoGate.shouldGateMicInput(route: effectiveRoute, nowMs: nowMs)
        }
    }

    public func currentEchoGateForTesting() -> AcousticEchoGate {
        lock.withLock { echoGate }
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
            self.lock.withLock { self.echoGate.setSynthSpeaking(true) }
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
            echoGate.bufferScheduled()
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
            let nowMs = SkydiveProtocolConstants.monotonicNowMs()
            self.lock.lock()
            if self.clearGeneration == gen {
                self.playedPCMSamples += sampleCount
                self.pendingPCMCount = max(0, self.pendingPCMCount - 1)
                _ = self.echoGate.bufferPlayedBack(nowMs: nowMs)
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
            echoGate.resetImmediate()
            return (playbackStarted, ms, clearGeneration)
        }()

        if started {
            playerNode.stop()
            playerNode.reset()
        }
        setSpeaking(false, immediateClear: true)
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
        let nowMs = SkydiveProtocolConstants.monotonicNowMs()
        let hasPCM: Bool = {
            lock.lock()
            defer { lock.unlock() }
            echoGate.setSynthSpeaking(false, nowMs: nowMs)
            return pendingPCMCount > 0
        }()
        if !hasPCM {
            setSpeaking(false)
        }
    }

    public func speechSynthesizer(_ synthesizer: AVSpeechSynthesizer, didCancel utterance: AVSpeechUtterance) {
        let nowMs = SkydiveProtocolConstants.monotonicNowMs()
        let hasPCM: Bool = {
            lock.lock()
            defer { lock.unlock() }
            echoGate.setSynthSpeaking(false, nowMs: nowMs)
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

    private func setSpeaking(_ value: Bool, immediateClear: Bool = false) {
        let (changed, tailMs): (Bool, Int) = lock.withLock {
            let diff = speaking != value
            speaking = value
            return (diff, Int(echoGate.tailMs.rounded()))
        }
        if changed {
            onSpeakingStateChanged?(value)
            let route = outputRouteProvider()
            let effectiveTail = (!value && !immediateClear && route == .speaker) ? tailMs : 0
            onPlaybackRouteStateChanged?(value, route, effectiveTail)
        } else if immediateClear {
            let route = outputRouteProvider()
            onPlaybackRouteStateChanged?(false, route, 0)
        }
    }
}
