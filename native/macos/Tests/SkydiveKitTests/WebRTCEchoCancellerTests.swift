import Foundation
import XCTest
@testable import SkydiveKit

final class WebRTCEchoCancellerTests: XCTestCase {
    #if canImport(SkydiveAEC3)
    // Synthetic 24 kHz PCM only. Never open a device or write any audio.
    private struct Signal {
        enum Kind { case echo, overlap, unrelated, tone, constant, weak, silentRender, silentMic }
        private var seed: UInt32 = 317
        private var far = 0.0
        private var near = 0.0
        private var history = [Int16](repeating: 0, count: 960 + 132)

        private mutating func random() -> Double {
            seed = 1_664_525 &* seed &+ 1_013_904_223
            return Double(seed >> 16) / 32_768.0 - 1
        }

        mutating func pcm(_ kind: Kind, frames: Int = 1) -> (Data, Data) {
            var render: [Int16] = []
            var mic: [Int16] = []
            for _ in 0..<(240 * frames) {
                let t = history.count
                far = 0.68 * far + random() * 10_400
                near = 0.88 * near + random() * 4_600
                let tone = 12_000 * sin(2 * Double.pi * 787 * Double(t) / 24_000)
                let reference = Int16(clamping: Int((kind == .tone ? tone : far).rounded()))
                let echo = 0.53 * Double(history[t - 960]) + 0.12 * Double(history[t - 1_092])
                history.append(reference)
                switch kind {
                case .silentRender: render.append(0)
                case .constant: render.append(770)
                case .weak: render.append(reference / 4_096)
                default: render.append(reference)
                }
                let input: Double
                switch kind {
                case .silentMic: input = 0
                case .unrelated: input = near
                case .overlap: input = echo + near
                default: input = echo
                }
                mic.append(Int16(clamping: Int(input.rounded())))
            }
            return (render.withUnsafeBytes { Data($0) }, mic.withUnsafeBytes { Data($0) })
        }
    }

    private func process(
        _ processor: WebRTCEchoCanceller,
        _ pair: (Data, Data), delay: Int = 40
    ) throws -> WebRTCEchoCanceller.Result {
        XCTAssertTrue(processor.render(pair.0))
        return try XCTUnwrap(processor.capture(pair.1, delayMs: delay))
    }

    func testWarmupIsContinuousAndLocalToOnePlayback() throws {
        XCTAssertTrue(WebRTCEchoCanceller.isAvailable)
        let processor = try XCTUnwrap(WebRTCEchoCanceller())
        var signal = Signal()
        var latest: WebRTCEchoCanceller.Result?
        for frame in 1...120 {
            let result = try process(processor, signal.pcm(.echo))
            if frame < 50 || result.windowFrames < 50 { XCTAssertFalse(result.verified) }
            latest = result
        }
        let verified = try XCTUnwrap(latest)
        XCTAssertTrue(verified.verified)
        XCTAssertGreaterThanOrEqual(verified.measuredErleDb, 12)
        XCTAssertEqual(verified.windowFrames, 50)
        XCTAssertNotNil(verified.delayMs)
        XCTAssertNotNil(verified.apmErleDb)
        XCTAssertNotNil(verified.residualEchoLikelihood)

        let fresh = try XCTUnwrap(WebRTCEchoCanceller())
        let muted = try process(processor, signal.pcm(.silentRender))
        XCTAssertFalse(muted.verified)
        XCTAssertEqual(muted.windowFrames, 0)
        for _ in 0..<49 {
            let pair = signal.pcm(.echo)
            XCTAssertFalse(try process(processor, pair).verified)
            XCTAssertFalse(try process(fresh, pair).verified)
        }
    }

    func testLowVoicedHarmonicsAreDistinctFromQuantizedPureTones() {
        for frequency in [90.0, 140, 210, 440, 787, 2500] {
            let samples = (0..<240).map { 2 * Double.pi * frequency * Double($0) / 24_000 }
            for gain in [8.0, 128, 1_600, 14_000] {
                let tone = samples.map { Float((gain * sin($0)).rounded()) }
                XCTAssertFalse(WebRTCEchoCanceller.isBroadband(tone))
            }
            if frequency >= 140, frequency <= 440 {
                let voiced = samples.map { (phase: Double) -> Float in
                    let fundamental = 260.0 * sin(phase)
                    let second = 95.0 * sin(2.0 * phase)
                    let third = 46.0 * sin(3.0 * phase)
                    return Float((fundamental + second + third).rounded())
                }
                XCTAssertTrue(WebRTCEchoCanceller.isBroadband(voiced), "\(frequency)")
            }
        }
    }

    func testRejectsAmbiguousOrAbsentEchoEvenWhenOutputIsSuppressed() throws {
        for kind in [Signal.Kind.tone, .unrelated, .silentRender, .silentMic] {
            let processor = try XCTUnwrap(WebRTCEchoCanceller())
            var signal = Signal()
            var misleadingAttenuation = false
            for _ in 0..<150 {
                let result = try process(processor, signal.pcm(kind))
                XCTAssertFalse(result.verified, "\(kind) must not validate a playback route")
                if result.windowFrames == 50 && result.measuredErleDb > 12 {
                    misleadingAttenuation = true
                }
            }
            if kind == .unrelated { XCTAssertTrue(misleadingAttenuation) }
        }
    }

    func testVerifiedRouteRejectsNewAmbiguousOrInvalidReferencesImmediately() throws {
        for kind in [Signal.Kind.tone, .constant, .weak, .silentMic] {
            let processor = try XCTUnwrap(WebRTCEchoCanceller())
            var signal = Signal()
            for _ in 0..<80 { _ = try process(processor, signal.pcm(.echo)) }
            XCTAssertTrue(try process(processor, signal.pcm(.echo)).verified)
            let result = try process(processor, signal.pcm(kind))
            XCTAssertFalse(result.verified, "\(kind) must revoke old observations")
            XCTAssertEqual(result.windowFrames, 0)
        }
    }

    func testClockedSilenceCanOnlyDrainAnExistingVerificationBudget() throws {
        let processor = try XCTUnwrap(WebRTCEchoCanceller())
        var signal = Signal()
        for _ in 0..<80 { _ = try process(processor, signal.pcm(.echo)) }
        func silence() throws -> WebRTCEchoCanceller.Result {
            let pair = signal.pcm(.silentRender)
            XCTAssertTrue(processor.render(pair.0))
            return try XCTUnwrap(processor.capture(pair.1, delayMs: 40, clockedRender: true))
        }
        let cut = try silence()
        XCTAssertTrue(cut.verified)
        XCTAssertEqual(cut.windowFrames, 0)
        for _ in 0..<50 { _ = try silence() }
        XCTAssertFalse(try silence().verified)
    }

    func testUnrelatedSignalCannotKeepOrReviveAnEstablishedRoute() throws {
        let processor = try XCTUnwrap(WebRTCEchoCanceller())
        var signal = Signal()
        for _ in 0..<100 { _ = try process(processor, signal.pcm(.echo)) }
        XCTAssertTrue(try process(processor, signal.pcm(.echo)).verified)
        for frame in 0..<500 {
            let result = try process(processor, signal.pcm(.unrelated))
            if frame >= 60 { XCTAssertFalse(result.verified, "frame \(frame)") }
        }
    }

    func testOneQuietBoundaryDoesNotEraseAdjacentEvidenceDuringWarmup() throws {
        let processor = try XCTUnwrap(WebRTCEchoCanceller())
        var signal = Signal()
        var opened = false
        // Every 240 ms a single 10 ms quiet packet borders a voiced passage.
        // Never count it as a positive observation or open before 500 ms.
        for packet in 0..<60 {
            let a = signal.pcm(packet % 6 == 5 ? .weak : .echo)
            let b = signal.pcm(.echo, frames: 3)
            XCTAssertTrue(processor.render(a.0 + b.0))
            let result = try XCTUnwrap(processor.capture(a.1 + b.1, delayMs: 40, clockedRender: true))
            if packet < 12 { XCTAssertFalse(result.verified) }
            opened = opened || result.verified
        }
        XCTAssertTrue(opened)
    }

    func testClockedWordBoundaryRequiresFreshEvidenceBeforeReopening() throws {
        let processor = try XCTUnwrap(WebRTCEchoCanceller())
        var signal = Signal()
        func packet(_ kind: Signal.Kind) throws -> Bool {
            let pair = signal.pcm(kind, frames: 4)
            XCTAssertTrue(processor.render(pair.0))
            return try XCTUnwrap(processor.capture(pair.1, delayMs: 40, clockedRender: true)).verified
        }
        for _ in 0..<30 { _ = try packet(.echo) }
        XCTAssertTrue(try packet(.echo))
        XCTAssertFalse(try packet(.weak))
        XCTAssertFalse(try packet(.echo)) // No carry-over from the previous word.
        var reopened = false
        for _ in 0..<8 {
            let active = try packet(.echo)
            reopened = reopened || active
        }
        XCTAssertTrue(reopened)
        XCTAssertFalse(try packet(.tone))
        for _ in 0..<20 { XCTAssertFalse(try packet(.unrelated)) }
        for _ in 0..<20 { XCTAssertFalse(try packet(.weak)) }
        for _ in 0..<12 { XCTAssertFalse(try packet(.echo)) }
    }

    func testOnlyAnIsolatedQuietBoundaryMayConsumeExistingProof() throws {
        for kind in [Signal.Kind.weak, .tone, .silentMic] {
            let processor = try XCTUnwrap(WebRTCEchoCanceller())
            var signal = Signal()
            for _ in 0..<100 { _ = try process(processor, signal.pcm(.echo)) }
            func packet(_ count: Int) throws -> WebRTCEchoCanceller.Result {
                let a = signal.pcm(kind, frames: count)
                let b = signal.pcm(.echo, frames: 4 - count)
                XCTAssertTrue(processor.render(a.0 + b.0))
                return try XCTUnwrap(processor.capture(a.1 + b.1, delayMs: 40, clockedRender: true))
            }
            XCTAssertEqual(try packet(1).verified, kind == .weak)
            XCTAssertFalse(try packet(2).verified)
            XCTAssertFalse(try packet(4).verified)
        }
    }

    func testMismatchedHardwareDelayCannotAuthorizePreviouslyVerifiedRoute() throws {
        let processor = try XCTUnwrap(WebRTCEchoCanceller())
        var signal = Signal()
        for _ in 0..<80 { _ = try process(processor, signal.pcm(.echo)) }
        XCTAssertTrue(try process(processor, signal.pcm(.echo)).verified)
        let result = try process(processor, signal.pcm(.echo), delay: 350)
        XCTAssertFalse(result.verified)
        XCTAssertEqual(result.windowFrames, 0)
    }

    func testNearEndInterruptionHasBoundedRecognitionTime() throws {
        let processor = try XCTUnwrap(WebRTCEchoCanceller())
        var signal = Signal()
        for _ in 0..<300 { _ = try process(processor, signal.pcm(.echo)) }
        var last: WebRTCEchoCanceller.Result?
        func energy(_ pcm: Data) -> Double {
            pcm.withUnsafeBytes { bytes in
                stride(from: 0, to: bytes.count, by: 2).reduce(0.0) { sum, offset in
                    let value = Double(bytes.loadUnaligned(fromByteOffset: offset, as: Int16.self))
                    return sum + value * value
                }
            }
        }
        var inputEnergy = 0.0
        var cleanedEnergy = 0.0
        var sawLowErle = false
        for frame in 1...100 {
            let pair = signal.pcm(.overlap)
            let result = try process(processor, pair)
            if frame <= 35 {
                XCTAssertTrue(result.verified)
                sawLowErle = sawLowErle || result.measuredErleDb < 12
                if frame > 5 {
                    inputEnergy += energy(pair.1)
                    cleanedEnergy += energy(result.cleanedPCM16)
                }
            }
            last = result
        }
        XCTAssertTrue(sawLowErle)
        XCTAssertGreaterThan(cleanedEnergy, 0.05 * inputEnergy)
        XCTAssertFalse(try XCTUnwrap(last).verified)
    }

    func testFortyMillisecondCaptureMatchesInterleavedTenMillisecondProcessing() throws {
        let batched = try XCTUnwrap(WebRTCEchoCanceller())
        let single = try XCTUnwrap(WebRTCEchoCanceller())
        var signal = Signal()
        for _ in 0..<30 {
            let (far, mic) = signal.pcm(.echo, frames: 4)
            var expected = Data()
            var allVerified = true
            for start in stride(from: 0, to: far.count, by: 480) {
                let range = start..<(start + 480)
                let result = try process(single, (far[range], mic[range]))
                expected.append(result.cleanedPCM16)
                allVerified = allVerified && result.verified
            }
            let result = try process(batched, ((Data([0]) + far).dropFirst(), (Data([0]) + mic).dropFirst()))
            XCTAssertEqual(result.cleanedPCM16, expected)
            XCTAssertEqual(result.verified, allVerified)
        }
    }

    func testMissingReferenceOrInvalidFramePermanentlyClosesTheInstance() throws {
        let frame = Data(repeating: 0, count: 480)
        for invalid in [Data(), frame.dropLast(), frame + Data([0, 0])] {
            let processor = try XCTUnwrap(WebRTCEchoCanceller())
            XCTAssertFalse(processor.render(invalid))
            XCTAssertFalse(processor.render(frame))
            let other = try XCTUnwrap(WebRTCEchoCanceller())
            XCTAssertTrue(other.render(frame))
            XCTAssertNil(other.capture(invalid, delayMs: 40))
            XCTAssertFalse(other.render(frame))
        }
        for invalidDelay in [-1, 501] {
            let processor = try XCTUnwrap(WebRTCEchoCanceller())
            XCTAssertTrue(processor.render(frame))
            XCTAssertNil(processor.capture(frame, delayMs: invalidDelay))
            XCTAssertFalse(processor.render(frame))
        }
        let processor = try XCTUnwrap(WebRTCEchoCanceller())
        XCTAssertTrue(processor.render(frame))
        XCTAssertNotNil(processor.capture(frame, delayMs: 40))
        XCTAssertNil(processor.capture(frame, delayMs: 40))
        XCTAssertFalse(processor.render(frame))
    }
    #else
    func testMissingNativeLibraryCannotVerifyAnyRoute() {
        XCTAssertFalse(WebRTCEchoCanceller.isAvailable)
        XCTAssertNil(WebRTCEchoCanceller())
    }
    #endif
}
