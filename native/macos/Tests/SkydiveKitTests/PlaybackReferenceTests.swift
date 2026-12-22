import AVFoundation
import XCTest
@testable import SkydiveKit

final class PlaybackReferenceTests: XCTestCase {
    func testPlayerClockCannotReadAheadAndBatchedInputMapsToDistinctSamples() {
        var ref = PlaybackReference(device: "out:1-in:2", generation: 8)
        let first = Data(repeating: 1, count: 1920)
        let second = Data(repeating: 2, count: 1920)
        ref.schedule(first + second, rendered: 0)
        XCTAssertNil(ref.take(count: 960, rendered: 120, renderMs: 5, captureEndMs: 40, nowMs: 100))
        XCTAssertEqual(ref.take(count: 960, rendered: 1920, renderMs: 80, captureEndMs: 40, nowMs: 100), first)
        XCTAssertEqual(ref.take(count: 960, rendered: 1920, renderMs: 80, captureEndMs: 80, nowMs: 100), second)
        XCTAssertNil(ref.take(count: 960, rendered: 1920, renderMs: 80, captureEndMs: 80, nowMs: 100))
    }

    func testStaleCaptureAndUnderrunFailClosed() {
        var ref = PlaybackReference(device: "out:1-in:2", generation: 9)
        let packet = Data(repeating: 1, count: 1920)
        ref.schedule(packet, rendered: 0)
        XCTAssertNil(ref.take(count: 960, rendered: 960, renderMs: 40, captureEndMs: 40, nowMs: 350))
        XCTAssertNil(ref.take(count: 960, rendered: 960, renderMs: .infinity, captureEndMs: 40, nowMs: 100))
        ref.schedule(packet, rendered: 961)
        XCTAssertTrue(ref.discarded)
        XCTAssertNil(ref.take(count: 960, rendered: 1920, renderMs: 80, captureEndMs: 80, nowMs: 100))
    }

    func testClockGapResetsBeforeReusingFutureAudio() {
        var ref = PlaybackReference(device: "out:1-in:2", generation: 10)
        ref.schedule(Data(repeating: 5, count: 1920 * 4), rendered: 0)
        XCTAssertNotNil(ref.take(count: 960, rendered: 960, renderMs: 40, captureEndMs: 40, nowMs: 50))
        XCTAssertNil(ref.take(count: 960, rendered: 2880, renderMs: 120, captureEndMs: 120, nowMs: 140))
        XCTAssertNotNil(ref.take(count: 960, rendered: 3840, renderMs: 160, captureEndMs: 160, nowMs: 180))
    }

    func testSpeakerHeadroomLeavesHeadphonesAndClosedMicUnchanged() {
        let samples: [Int16] = [.min, 0, 200, .max]
        let data = samples.withUnsafeBytes { Data($0) }
        let expected = samples.map { $0 / 4 }.withUnsafeBytes { Data($0) }
        XCTAssertEqual(SpeechManager.speakerSamples(data, listening: false, route: .speaker), data)
        XCTAssertEqual(SpeechManager.speakerSamples(data, listening: true, route: .headphones), data)
        XCTAssertEqual(SpeechManager.speakerSamples(data, listening: true, route: .speaker), expected)
    }

    func testOnlyACompleteInaudibleSpeakerBlockBecomesActualSilence() {
        let quiet = [Int16](repeating: -128, count: 240)
        var speech = quiet
        speech[239] = 132
        let samples = quiet + speech + quiet.prefix(30)
        let input = samples.withUnsafeBytes { Data($0) }
        let expected = [Int16](repeating: 0, count: 240) + samples.dropFirst(240).map { $0 / 4 }
        XCTAssertEqual(SpeechManager.speakerSamples(input, listening: true, route: .speaker),
                       expected.withUnsafeBytes { Data($0) })
        XCTAssertEqual(SpeechManager.speakerSamples(input, listening: false, route: .speaker), input)
    }

    func testVerifiedSpeechReaches120msWithoutClipping() {
        let silence = Data(count: 1920)
        let strong = [Int16.min, 0, Int16.max].withUnsafeBytes { Data($0) }
        XCTAssertEqual(PCMChunker.normalizedVerifiedSpeech(silence), silence)
        XCTAssertEqual(PCMChunker.normalizedVerifiedSpeech(strong), strong)
        var vad = VoiceActivityEndpointDetector()
        // Measured near-end levels of 0.14, 0.10 and 0.17 before gain.
        for (index, amplitude) in [232, 184, 275].enumerated() {
            let mic = [Int16](repeating: Int16(amplitude), count: 960).withUnsafeBytes { Data($0) }
            XCTAssertLessThan(PCMChunker.normalizedRmsLevel(pcm16: mic), 0.2)
            let level = PCMChunker.normalizedRmsLevel(pcm16: PCMChunker.normalizedVerifiedSpeech(mic))
            XCTAssertEqual(vad.processLevel(level), index < 2 ? .none : .speechStarted)
        }
    }

    func testClearCannotFeedUnverifiedBufferedOrTailAudioToRecognition() {
        var tail = InterruptedPlaybackTail(at: 1000, duration: 450, device: "A",
            filter: nil, reference: nil, lastCapture: nil)
        let mic = Data(repeating: 99, count: 1920)
        for t in [950.0, 1020, 1350, 1489] {
            XCTAssertTrue(tail.includes(end: t, samples: 960, now: 1500))
            XCTAssertNil(tail.process(mic, end: t, profile: "A", delay: 40))
        }
        XCTAssertTrue(tail.includes(end: nil, samples: 960, now: 1500))
        XCTAssertFalse(tail.includes(end: 1490, samples: 960, now: 1500))
    }

    func testRawRemainderCannotCrossPlaybackClearOrAcousticTail() {
        final class Clock: @unchecked Sendable { var now = 1000.0 }
        let clock = Clock()
        let speaker = SpeechManager(tailMs: 450, outputRouteProvider: { .speaker }, monotonicClock: { clock.now })
        let frame = Data(repeating: 2, count: 1920)
        XCTAssertTrue(speaker.permitsRawRemainder(startMs: 970))
        XCTAssertFalse(speaker.permitsRawRemainder(startMs: nil))
        XCTAssertFalse(speaker.permitsRawRemainder(startMs: 500))
        speaker.enqueuePCM16Audio(frame, scheduleOnAudioHardware: false)
        XCTAssertFalse(speaker.permitsRawRemainder(startMs: 990))
        speaker.clearAudio()
        XCTAssertFalse(speaker.isEchoGated())
        XCTAssertFalse(speaker.permitsRawRemainder(startMs: 990))
        clock.now = 1470
        XCTAssertFalse(speaker.permitsRawRemainder(startMs: 1440))
        XCTAssertTrue(speaker.processMicCapturePCM16(frame, captureTimestampMs: 1460).shouldGateMic)
        XCTAssertTrue(speaker.permitsRawRemainder(startMs: 1460))
        let headset = SpeechManager(outputRouteProvider: { .headphones }, monotonicClock: { 1000 })
        headset.enqueuePCM16Audio(frame, scheduleOnAudioHardware: false)
        XCTAssertTrue(headset.permitsRawRemainder(startMs: 980))
        headset.clearAudio()
    }

    func testClearNeverUsesFutureScheduledReference() {
        var ref = PlaybackReference(device: "A", generation: 8)
        ref.schedule(Data(repeating: 1, count: 1920) + Data(repeating: 2, count: 1920), rendered: 0)
        XCTAssertNil(ref.remainingRendered(through: 960))
        XCTAssertNotNil(ref.take(count: 960, rendered: 1050, renderMs: 43.75, captureEndMs: 40, nowMs: 100))
        XCTAssertNil(ref.remainingRendered(through: 1049))
        XCTAssertEqual(ref.remainingRendered(through: 1100), Data(repeating: 2, count: 280))
        XCTAssertNil(ref.remainingRendered(through: 2050))
    }

    func testSynthesizerOutputPreservesRateAndFirstSamplePolarity() throws {
        let format = try XCTUnwrap(AVAudioFormat(standardFormatWithSampleRate: 48_000, channels: 1))
        let pcm = try XCTUnwrap(AVAudioPCMBuffer(pcmFormat: format, frameCapacity: 4_800))
        pcm.frameLength = 4_800
        let input = try XCTUnwrap(pcm.floatChannelData?[0])
        for index in 0..<4_800 { input[index] = 0.25 }
        let converter = MonoPCM16Converter()
        let out = try XCTUnwrap(converter.convert(pcm))
        XCTAssertEqual(out.count, 4800, accuracy: 256)
        XCTAssertEqual(out.withUnsafeBytes { $0.bindMemory(to: Int16.self)[500] }, 8192, accuracy: 64)
        pcm.frameLength = 0
        XCTAssertNil(converter.convert(pcm))
    }
}
