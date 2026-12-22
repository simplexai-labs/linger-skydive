import AVFoundation
import Foundation
import Speech

// A stop can be spoken in a different language from the system recognizer.
// This short-lived decoder is owned by NativeSpeechTranscriber. It never
// opens the microphone, submits a turn, requests an asset or sends audio.
final class AlternateStopRecognition {
    private let writer: AsyncStream<Data>.Continuation
    private let worker: Task<Void, Never>
    let sequence: UInt64
    private var remaining = 45

    static func locale(for primary: Locale) -> String? {
        switch primary.language.languageCode?.identifier {
        case "en": return "zh_CN"
        case "zh": return "en_US"
        default: return nil
        }
    }

    static func matches(_ text: String, locale: String) -> Bool {
        guard SpeechStopWindow.isStop(text) else { return false }
        let hasHan = text.unicodeScalars.contains { (0x4e00...0x9fff).contains($0.value) }
        return locale == (hasHan ? "zh_CN" : "en_US")
    }

    init?(primary: Locale, sequence: UInt64, report: @escaping @Sendable (String) -> Void) {
        #if compiler(>=6.2)
        guard #available(macOS 26, *), let locale = Self.locale(for: primary) else { return nil }
        self.sequence = sequence
        let (packets, writer) = AsyncStream.makeStream(of: Data.self, bufferingPolicy: .bufferingOldest(45))
        self.writer = writer
        worker = Task.detached(priority: .userInitiated) {
            await Self.recognize(locale, packets: packets, report: report)
        }
        #else
        return nil
        #endif
    }

    func append(_ data: Data) {
        guard remaining > 0 else { return }
        remaining -= 1
        writer.yield(data)
        if remaining == 0 { writer.finish() }
    }

    // Ask the local decoder for its current hypothesis at the existing
    // short pause. The primary recognizer still owns the full utterance.
    func finishInput() {
        remaining = 0
        writer.finish()
    }

    deinit {
        worker.cancel()
        writer.finish()
    }

    #if compiler(>=6.2)
    @available(macOS 26, *)
    private static func recognize(_ identifier: String, packets: AsyncStream<Data>,
                                  report: @escaping @Sendable (String) -> Void) async {
        guard !Task.isCancelled, SFSpeechRecognizer.authorizationStatus() == .authorized else { return }
        func installed(_ locales: [Locale]) -> Locale? {
            locales.first { $0.identifier.replacingOccurrences(of: "-", with: "_") == identifier }
        }
        let module: any SpeechModule
        if SpeechTranscriber.isAvailable, let locale = installed(await SpeechTranscriber.installedLocales) {
            module = SpeechTranscriber(locale: locale, transcriptionOptions: [],
                                        reportingOptions: [.fastResults, .volatileResults], attributeOptions: [])
        } else if let locale = installed(await DictationTranscriber.installedLocales) {
            module = DictationTranscriber(locale: locale, contentHints: [.shortForm],
                transcriptionOptions: [], reportingOptions: [.volatileResults], attributeOptions: [])
        } else { return }
        guard let format = await SpeechAnalyzer.bestAvailableAudioFormat(compatibleWith: [module]),
              format.channelCount == 1, format.commonFormat == .pcmFormatInt16,
              !Task.isCancelled else { return }
        let analyzer = SpeechAnalyzer(modules: [module])
        let (inputs, writer) = AsyncStream.makeStream(of: AnalyzerInput.self, bufferingPolicy: .bufferingOldest(45))
        let listener = Task {
            func accepted(_ text: String) -> Bool {
                guard !Task.isCancelled else { return true }
                if matches(text, locale: identifier) {
                    report(text)
                    return true
                }
                return false
            }
            // Never treat a second segment as a standalone stop.
            if let speech = module as? SpeechTranscriber {
                for try await hypothesis in speech.results {
                    if accepted(String(hypothesis.text.characters)) || hypothesis.isFinal { return }
                }
            } else if let dictation = module as? DictationTranscriber {
                for try await hypothesis in dictation.results {
                    if accepted(String(hypothesis.text.characters)) || hypothesis.isFinal { return }
                }
            }
        }
        do {
            let context = AnalysisContext()
            context.contextualStrings[.general] = identifier == "zh_CN"
                ? ["\u{505C}", "\u{505C}\u{6B62}", "\u{505C}\u{4E0B}", "\u{53D6}\u{6D88}", "\u{4E0D}\u{8981}\u{505C}"]
                : ["Stop", "Cancel", "Don't stop"]
            try? await analyzer.setContext(context)
            try await analyzer.prepareToAnalyze(in: format)
            try Task.checkCancellation()
            try await analyzer.start(inputSequence: inputs)
            let converter = MonoPCM16Converter(output: format)
            for await pcm in packets {
                guard !Task.isCancelled, let buffer = NativeSpeechTranscriber.pcmBuffer(pcm),
                      let converted = converter.convertedBuffer(buffer) else { throw CancellationError() }
                writer.yield(AnalyzerInput(buffer: converted))
            }
            try Task.checkCancellation()
            writer.finish()
            try await analyzer.finalizeAndFinishThroughEndOfInput()
            try await listener.value
            return
        } catch {
            // The primary recognizer retains sole authority over normal text.
        }
        listener.cancel()
        writer.finish()
        await analyzer.cancelAndFinishNow()
    }
    #endif
}
