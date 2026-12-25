import AppKit
import XCTest
@testable import SkydiveKit

final class SpeechHoldTests: XCTestCase {
    func testEarlyFinalDuringAShortPauseKeepsTheCorrectionInOneUtterance() throws {
        var vad = VoiceActivityEndpointDetector()
        var held = HeldDictation()
        let audio = Data(repeating: 1, count: PCMChunker.defaultChunkBytes)
        let quiet = Data(repeating: 0, count: PCMChunker.defaultChunkBytes)
        for _ in 0..<3 { _ = vad.processLevel(0.9) }
        XCTAssertTrue(vad.inSpeech)
        held.appendFinal("open Notes")
        for i in 0..<10 {
            // The coordinator checks delivery before advancing the VAD.
            XCTAssertTrue(vad.requiresDelivery(0))
            XCTAssertEqual(held.deliver(quiet, speech: vad.containsSpeech(0), at: Double(i * 40)), .queued)
            let event = vad.processLevel(0)
            if i == 9 { XCTAssertEqual(event, .speculativePause(pauseMs: 400)) }
        }
        XCTAssertNil(held.pending)
        XCTAssertEqual(held.deliver(audio, speech: vad.containsSpeech(0.9), at: 400), .restart)
        XCTAssertEqual(vad.processLevel(0.9), .speechResumed)
        XCTAssertEqual(held.deliver(audio, speech: true, at: 440), .queued)
        XCTAssertEqual(try XCTUnwrap(held.takeHandoff()).packets.map(\.data), [quiet, quiet, quiet, audio, audio])
        XCTAssertFalse(held.confirmedEnd)
        XCTAssertEqual(held.preview("no"), "open Notes no")
        _ = vad.processLevel(0.9)
        for _ in 0..<29 { _ = vad.processLevel(0) }
        XCTAssertEqual(vad.processLevel(0), .utteranceEnded(reason: "silence"))
        held.waitForFinal(generation: 2)
        held.appendFinal("no, do not open it")
        XCTAssertEqual(held.resolve(generation: 2, partial: "", commit: true), "open Notes no, do not open it")
        XCTAssertNil(held.resolve(generation: 2, partial: "", commit: true))
    }

    func testEarlyFinalWithOnlyTrailingSilenceDoesNotRequireAnotherTranscript() {
        var held = HeldDictation()
        held.appendFinal("read the heading")
        let silence = Data(repeating: 0, count: PCMChunker.defaultChunkBytes)
        for i in 0..<30 {
            XCTAssertEqual(held.deliver(silence, speech: false, at: Double(i * 40)), .queued)
        }
        XCTAssertTrue(held.confirmedEnd)
        XCTAssertEqual(held.handoff?.packets.count, 3)
        held.waitForFinal(generation: 6)
        XCTAssertFalse(held.resumeIfSpoken(generation: 6, confirmed: true, hadTranscript: true))
        XCTAssertEqual(held.resolve(generation: 6, partial: "", commit: true), "read the heading")
        XCTAssertNil(held.handoff)
    }

    func testLateFinalWithSpeechResumingBeforeReleaseWaitsForTheNewDecoder() throws {
        var held = HeldDictation()
        held.waitForFinal(generation: 11)
        let correction = Data(repeating: 1, count: 160)
        XCTAssertEqual(held.deliver(correction, speech: true, at: 20), .queued)
        held.deferEnd(restartAfter: false)
        // A late VAD callback cannot reopen a microphone the user closed.
        held.deferEnd(restartAfter: true)
        held.appendFinal("turn it on")
        XCTAssertFalse(held.resumeIfSpoken(generation: 10, confirmed: true, hadTranscript: true))
        XCTAssertTrue(held.resumeIfSpoken(generation: 11, confirmed: true, hadTranscript: true))
        XCTAssertNil(held.resolve(generation: 11, partial: "", commit: true))
        let handoff = try XCTUnwrap(held.takeHandoff())
        XCTAssertEqual(handoff.packets.map(\.data), [correction])
        XCTAssertEqual(handoff.restartAfterEnd, false)
        held.waitForFinal(generation: 12)
        held.appendFinal("actually leave it off")
        XCTAssertEqual(held.resolve(generation: 12, partial: "", commit: true), "turn it on actually leave it off")
        XCTAssertNil(held.resolve(generation: 12, partial: "", commit: true))
    }

    func testSilentWatchdogKeepsNewOnsetAcrossAnEmptyResultErrorOrTimeout() throws {
        var vad = VoiceActivityEndpointDetector()
        for _ in 0..<499 { XCTAssertEqual(vad.processLevel(0), .none) }
        let end = vad.processLevel(0)
        XCTAssertEqual(end, .idleReset)
        var held = HeldDictation()
        held.waitForFinal(generation: 3, idleReset: end == .idleReset)
        let attack = Data(repeating: 1, count: PCMChunker.defaultChunkBytes)
        for i in 0..<18 {
            XCTAssertEqual(held.deliver(attack, speech: true, at: Double(i * 40)), .queued)
            let event = vad.processLevel(0.8)
            if i == 2 { XCTAssertEqual(event, .speechStarted) }
        }
        // Blank final, decoder error and 750 ms timeout all have confirmed=false.
        XCTAssertTrue(held.resumeIfSpoken(generation: 3, confirmed: false, hadTranscript: false))
        XCTAssertNil(held.resolve(generation: 3, partial: "", commit: true))
        let handoff = try XCTUnwrap(held.takeHandoff())
        XCTAssertTrue(handoff.fresh(at: 750))
        XCTAssertEqual(handoff.packets.map(\.data), Array(repeating: attack, count: 18))
        XCTAssertTrue(held.hasVoicedInput)
        XCTAssertFalse(held.confirmedEnd)
        held.waitForFinal(generation: 4)
        held.appendFinal("open Notes")
        XCTAssertEqual(held.resolve(generation: 4, partial: "", commit: true), "open Notes")
    }

    func testWatchdogCannotResumeAfterUnconfirmedSpeechOrARealGap() {
        for reason in ["endpoint", "voice", "words", "partial", "gap", "cancel"] {
            var held = HeldDictation()
            if reason == "voice" { held.noteVoicedInput() }
            if reason == "words" { held.appendFinal("open") }
            held.waitForFinal(generation: 7, idleReset: reason != "endpoint")
            XCTAssertEqual(held.deliver(Data([1, 0]), speech: true, at: 0), .queued)
            if reason == "gap" { XCTAssertEqual(held.deliver(Data([1, 0]), speech: true, at: 961), .gap) }
            if reason == "cancel" { _ = held.finish(commit: false) }
            XCTAssertFalse(held.resumeIfSpoken(generation: 7, confirmed: false, hadTranscript: reason == "partial"), reason)
            XCTAssertNil(held.resolve(generation: 7, partial: "", commit: false))
            XCTAssertNil(held.handoff)
        }
    }

    func testBlankIdleFinalDoesNotConsumeOnDeviceRetriesButRealErrorsDo() {
        var policy = SpeechErrorRecoveryPolicy()
        var held = HeldDictation()
        for _ in 0..<5 {
            XCTAssertNil(held.recoverEmptyRequest(failed: false, hadTranscript: false, usedOnDevice: true, policy: &policy))
            XCTAssertNotNil(held.takeHandoff())
        }
        XCTAssertTrue(policy.preferOnDevice)
        XCTAssertEqual(policy.consecutiveImmediateErrors, 0)
        for i in 1...4 {
            let recovery = held.recoverEmptyRequest(failed: true, hadTranscript: false, usedOnDevice: i == 1, policy: &policy)
            XCTAssertFalse(policy.preferOnDevice)
            XCTAssertEqual(policy.consecutiveImmediateErrors, i)
            if i == 4 { XCTAssertEqual(recovery, .stopUnavailable("speech_recognition_error")) }
        }
    }

    func testEmptyFinalCannotLoseSpeechAndRunOnlyTheNextWords() {
        var policy = SpeechErrorRecoveryPolicy()
        for reason in ["voice", "partial", "words", "errorWithText"] {
            var held = HeldDictation()
            if reason == "voice" { held.noteVoicedInput() }
            if reason == "words" { held.appendFinal("do not") }
            XCTAssertEqual(held.recoverEmptyRequest(failed: reason == "errorWithText",
                                                    hadTranscript: reason == "partial" || reason == "errorWithText",
                                                    usedOnDevice: true, policy: &policy),
                           .stopUnavailable("speech_unconfirmed"), reason)
            XCTAssertNil(held.handoff)
            XCTAssertNil(held.finish(commit: true))
        }
    }

    func testAConfirmedPrefixCannotOutliveAnUnconfirmedTailOrCancellation() {
        for partial in ["", "don't"] {
            var held = HeldDictation()
            held.appendFinal("open Notes")
            XCTAssertEqual(held.deliver(Data([1, 0]), speech: true, at: 0), .restart)
            XCTAssertNotNil(held.takeHandoff())
            held.waitForFinal(generation: 8)
            XCTAssertNil(held.resolve(generation: 8, partial: partial, commit: true))
            XCTAssertFalse(held.hasBufferedWords)
        }
        var cancelled = HeldDictation()
        cancelled.appendFinal("stop")
        XCTAssertEqual(cancelled.preview(""), "stop")
        cancelled.waitForFinal(generation: 5)
        _ = cancelled.deliver(Data([1, 0]), speech: true, at: 0)
        XCTAssertNil(cancelled.finish(commit: false))
        XCTAssertNil(cancelled.handoff)
        XCTAssertNil(cancelled.resolve(generation: 5, partial: "", commit: true))
    }

    func testDecoderHandoffRejectsExpiredExcessOrMalformedAudioInsteadOfDroppingWords() {
        let packet = Data(repeating: 1, count: PCMChunker.defaultChunkBytes)
        var held = HeldDictation()
        held.appendFinal("open")
        XCTAssertEqual(held.deliver(packet, speech: true, at: 0), .restart)
        for i in 1..<24 {
            XCTAssertEqual(held.deliver(packet, speech: false, at: Double(i * 40)), .queued)
        }
        XCTAssertEqual(held.handoff?.packets.count, 24)
        XCTAssertEqual(held.deliver(packet, speech: true, at: 960), .gap)
        XCTAssertNil(held.finish(commit: true))
        for (data, time) in [(packet, 961.0), (packet + Data([1, 1]), 40.0), (Data([1]), 40.0)] {
            held.appendFinal("open")
            XCTAssertEqual(held.deliver(packet, speech: true, at: 0), .restart)
            XCTAssertEqual(held.deliver(data, speech: true, at: time), .gap)
            XCTAssertFalse(held.hasBufferedWords)
            XCTAssertNil(held.handoff)
        }
    }

    func testAlternateLocaleOnlyRecognizesExactStopRequestsInTheOtherLanguage() {
        let chinese = AlternateStopRecognition.locale(for: Locale(identifier: "en-CN"))
        XCTAssertEqual(chinese, "zh_CN")
        XCTAssertEqual(AlternateStopRecognition.locale(for: Locale(identifier: "zh-Hans")), "en_US")
        XCTAssertNil(AlternateStopRecognition.locale(for: Locale(identifier: "de-DE")))
        XCTAssertTrue(AlternateStopRecognition.matches("Stop!", locale: "en_US"))
        XCTAssertTrue(AlternateStopRecognition.matches("\u{505C}\u{6B62}", locale: "zh_CN"))
        XCTAssertFalse(AlternateStopRecognition.matches("Stop!", locale: "zh_CN"))
        XCTAssertFalse(AlternateStopRecognition.matches("Please don't stop", locale: "en_US"))
        XCTAssertFalse(AlternateStopRecognition.matches("\u{4E0D}\u{8981}\u{505C}", locale: "zh_CN"))
        XCTAssertFalse(AlternateStopRecognition.matches("cancel the meeting", locale: "en_US"))
    }

    func testOrdinaryReleaseWaitsForTheCorrectedFinalAndDiscardsAnUnconfirmedSuffix() {
        var live = HeldDictation()
        live.waitForFinal(generation: 8)
        XCTAssertEqual(live.pending, 8)
        live.appendFinal("open Notes, no, do not open it")
        XCTAssertNil(live.resolve(generation: 7, partial: "", commit: true))
        XCTAssertEqual(live.resolve(generation: 8, partial: "", commit: true), "open Notes, no, do not open it")
        XCTAssertNil(live.resolve(generation: 8, partial: "", commit: true))
        live.waitForFinal(generation: 10)
        XCTAssertNil(live.resolve(generation: 10, partial: "open Notes", commit: true))
        XCTAssertNil(live.finish(commit: true))
        live.waitForFinal(generation: 11)
        live.appendFinal("open Notes")
        XCTAssertNil(live.resolve(generation: 11, partial: "", commit: false))
        XCTAssertNil(live.resolve(generation: 11, partial: "", commit: true))
    }

    func testAppAndModeSwitchRetireSpeechWithoutReopeningInterruptedCapture() {
        var window = MicSampleWindow()
        window.transition(to: .listening, now: 5)
        let old = window.epoch
        window.enqueue(1)
        XCTAssertTrue(window.retarget(now: 9))
        XCTAssertNil(window.begin(at: 8))
        XCTAssertFalse(window.accepts(old))
        XCTAssertTrue(window.accepts(window.epoch))
        XCTAssertTrue(window.drop(epoch: window.epoch))
        XCTAssertFalse(window.retarget(now: 10))
        XCTAssertNil(window.begin(at: 11))
        window.transition(to: .listening, now: 12)
        XCTAssertTrue(window.seal())
        XCTAssertFalse(window.retarget(now: 13))
        window.transition(to: .muted, now: 14)
        XCTAssertFalse(window.retarget(now: 15))
    }

    func testInputRouteChangeBetweenMeterAndDeliveryRetiresTheBlock() {
        var window = MicSampleWindow()
        window.transition(to: .listening, now: 1)
        let old = window.epoch
        XCTAssertTrue(window.accepts(old))
        window.transition(to: .off, now: 2)
        window.transition(to: .listening, now: 3)
        XCTAssertFalse(window.accepts(old))
        XCTAssertFalse(window.drop(epoch: old))
        XCTAssertTrue(window.accepts(window.epoch))
        XCTAssertTrue(window.drop(epoch: window.epoch))
        XCTAssertFalse(window.accepts(window.epoch))

        var detector = VoiceActivityEndpointDetector()
        XCTAssertFalse(detector.requiresDelivery(0))
        XCTAssertTrue(detector.requiresDelivery(0.93))
        _ = detector.processLevel(0.93)
        XCTAssertTrue(detector.requiresDelivery(0))
        detector.reset()
        XCTAssertFalse(detector.requiresDelivery(0))

        var held = HeldDictation(untilRelease: true)
        held.appendFinal("Open mail")
        XCTAssertTrue(held.hasBufferedWords)
        held.waitForFinal(generation: 12)
        XCTAssertNil(held.finish(commit: false))
        XCTAssertNil(held.resolve(generation: 12, partial: "", commit: true))
        XCTAssertFalse(held.hasBufferedWords)
    }

    func testDroppedOrLateAudioCannotBecomeAnEarlierCommandOnRelease() {
        var window = MicSampleWindow()
        window.transition(to: .listening, now: 10)
        let first = window.epoch
        window.enqueue(2)
        window.delivered(epoch: first)
        XCTAssertFalse(window.seal(), "A queued correction is still missing")
        XCTAssertNil(window.begin(at: 13))
        window.transition(to: .listening, now: 20)
        window.enqueue(1)
        window.delivered(epoch: first)
        XCTAssertFalse(window.seal(), "A stale acknowledgement cannot drain the new recording")
        window.transition(to: .listening, now: 30)
        let second = window.epoch
        XCTAssertTrue(window.drop(epoch: second))
        XCTAssertFalse(window.drop(epoch: second))
        XCTAssertNil(window.begin(at: 35), "Do not bridge VAD across missing audio")
        XCTAssertFalse(window.seal())
        window.transition(to: .listening, now: 40)
        window.enqueue(2)
        window.delivered(epoch: window.epoch)
        window.delivered(epoch: window.epoch)
        XCTAssertFalse(window.drop(epoch: second))
        XCTAssertTrue(window.seal())
        XCTAssertFalse(window.seal())
    }

    func testResumedSpeechRevokesAlternateEvenAfterItReadTheOldResult() {
        var window = SpeechStopWindow()
        window.begin(4)
        window.resume()
        XCTAssertFalse(window.claim("stop", current: "stop", sequence: 4, alternate: true))
        XCTAssertFalse(window.claim("stop", current: "don't stop", sequence: 4))
        XCTAssertFalse(window.consumed)
        XCTAssertTrue(window.claim("stop!", current: "stop!", sequence: 4))
        window.begin(6)
        XCTAssertTrue(window.claim("\u{505c}", current: "\u{505c}", sequence: 6, alternate: true))
        window.resume()
        XCTAssertTrue(window.consumed)
        XCTAssertFalse(window.claim("stop!", current: "stop!", sequence: 6))
    }

    func testPartialStopOnlyClaimsOneCurrentWholeUtterance() {
        for text in ["stop!", "Cancel", "stop, STOP", "\u{505c}", "\u{505c}\u{6b62}",
                     "\u{505c}\u{4e0b}", "\u{53d6}\u{6d88}\u{3002}"] {
            var window = SpeechStopWindow()
            XCTAssertFalse(window.claim(text, current: text, sequence: 7))
            window.begin(7)
            XCTAssertFalse(window.claim(text, current: nil, sequence: 7))
            XCTAssertFalse(window.claim(text, current: "no", sequence: 7))
            XCTAssertFalse(window.claim(text, current: text, sequence: 6))
            XCTAssertTrue(window.claim(text, current: text, sequence: 7))
            XCTAssertFalse(window.claim(text, current: text, sequence: 7))
            window.end()
            XCTAssertTrue(window.consumed)
            window.begin(11)
            XCTAssertFalse(window.consumed)
            XCTAssertFalse(window.claim(text, current: text, sequence: 7))
            window.end()
            XCTAssertFalse(window.claim(text, current: text, sequence: 11))
        }
        for phrase in ["", "...", "cancel my order", "do not stop", "bus stop", "unstoppable",
                       "\u{4e0d}\u{8981}\u{505c}", "\u{53d6}\u{6d88}\u{8ba2}\u{5355}", "stop?",
                       String(repeating: "stop, ", count: 32)] {
            XCTAssertFalse(SpeechStopWindow.isStop(phrase))
        }
    }

    @MainActor
    func testDiscardingOverlongSpeechDoesNotStopALaterConversation() {
        let old = NativeSpeechTranscriber()
        let current = NativeSpeechTranscriber()
        let reported = expectation(description: "current recording rejected")
        old.onUnavailable = { _ in XCTFail("stale limit notification") }
        current.onUnavailable = { reason in
            XCTAssertEqual(reason, "speech_unconfirmed")
            reported.fulfill()
        }
        old.discardOverlongUtterance()
        old.stopListening(commitPending: false)
        current.discardOverlongUtterance()
        wait(for: [reported], timeout: 1)
    }

    private func executor() -> CommandExecutor {
        let fence = DisplayFrameFence()
        _ = fence.recordFrame(displayID: 1, displayRect: CGRect(x: 0, y: 0, width: 800, height: 600),
                              frameWidth: 800, frameHeight: 600, scale: 1)
        let policy = PrivacyPolicy()
        return CommandExecutor(
            privacyPolicy: policy, frameFence: fence, axBuilder: AXSnapshotBuilder(privacyPolicy: policy),
            modifierTracker: ModifierTracker(), inputTap: UserInputTap(),
            frontmostBundleIDProvider: { "com.example.Normal" }, secureInputChecker: { false }
        )
    }

    private func waitCommand(_ mono: Double?, ntp: Double? = nil) -> ComputerCommandsPayload {
        ComputerCommandsPayload(cmdId: "test", mode: .drive, frameSeq: 1, frameGen: 1,
                                cmds: [ComputerCommand(line: "wait 1", verb: "wait", args: [.int(1)])],
                                inputCaptureMonotonicMs: mono, inputCaptureNtpMs: ntp)
    }

    func testLateBatchCannotBorrowNewCancellationGenerationOrBypassUsingMissingTime() {
        let exec = executor()
        let old = exec.currentCancellationGeneration()
        exec.bumpHoldEpochForSpeechOnset(sequence: 0, monotonicMs: 100, ntpMs: 1000)
        XCTAssertGreaterThan(exec.currentCancellationGeneration(), old)
        XCTAssertTrue(exec.awaitsSpeechReply(0))
        XCTAssertEqual(exec.execute(payload: waitCommand(110), turnGeneration: old).code, .cancelled)
        XCTAssertEqual(exec.execute(payload: waitCommand(110)).code, .staleContext)
        XCTAssertTrue(exec.receiveSpeechHold(epoch: 0, held: false, sequence: 0))
        XCTAssertFalse(exec.isHeldForVoice())
        for stale in [waitCommand(nil), waitCommand(100), waitCommand(99, ntp: 1002), waitCommand(nil, ntp: 999)] {
            XCTAssertEqual(exec.execute(payload: stale).code, .staleContext)
        }
        XCTAssertTrue(exec.execute(payload: waitCommand(101)).ok)
        XCTAssertEqual(exec.execute(payload: waitCommand(nil, ntp: 1001)).code, .staleContext)
    }

    func testFirstDisplayFrameIsUsableButPhysicalInterruptWinsTies() {
        let exec = executor()
        exec.recordDisplayBoundary(firstCaptureMs: 100)
        XCTAssertTrue(exec.isStaleContext(captureMonotonicMs: 100.0.nextDown, captureNtpMs: nil))
        XCTAssertFalse(exec.isStaleContext(captureMonotonicMs: 100, captureNtpMs: nil))
        XCTAssertTrue(exec.isStaleContext(captureMonotonicMs: nil, captureNtpMs: 10000))
        exec.recordInterruption(monotonicMs: 100)
        XCTAssertTrue(exec.isStaleContext(captureMonotonicMs: 100, captureNtpMs: nil))
        XCTAssertFalse(exec.isStaleContext(captureMonotonicMs: 100.0.nextUp, captureNtpMs: nil))
        exec.recordDisplayBoundary(firstCaptureMs: 100)
        XCTAssertTrue(exec.isStaleContext(captureMonotonicMs: 100, captureNtpMs: nil))
    }

    func testFutureNetworkTimeCannotBypassInterrupt() {
        let exec = executor()
        exec.recordInterruption(monotonicMs: 100, ntpMs: 1000)
        XCTAssertTrue(exec.isStaleContext(captureMonotonicMs: nil, captureNtpMs: 2000))
        XCTAssertTrue(exec.isStaleContext(captureMonotonicMs: nil, captureNtpMs: nil))
        XCTAssertFalse(exec.isStaleContext(captureMonotonicMs: 101, captureNtpMs: 1))
    }

    func testEarlierReleaseCannotEndLaterUtteranceAtSameHostEpoch() {
        let exec = executor()
        exec.bumpHoldEpochForSpeechOnset(sequence: 4, monotonicMs: 100)
        XCTAssertTrue(exec.receiveSpeechHold(epoch: 1, held: true, sequence: 4))
        exec.bumpHoldEpochForSpeechOnset(sequence: 9, monotonicMs: 200)
        XCTAssertFalse(exec.receiveSpeechHold(epoch: 1, held: false, sequence: 4))
        XCTAssertFalse(exec.receiveSpeechHold(epoch: 1, held: false, sequence: nil))
        XCTAssertTrue(exec.receiveSpeechHold(epoch: 1, held: true, sequence: 9))
        XCTAssertFalse(exec.receiveSpeechHold(epoch: 0, held: false, sequence: 9))
        XCTAssertTrue(exec.isHeldForVoice())
        XCTAssertTrue(exec.receiveSpeechHold(epoch: 1, held: false, sequence: 9))
        XCTAssertFalse(exec.receiveSpeechHold(epoch: 1, held: true, sequence: 9))
        XCTAssertFalse(exec.isHeldForVoice())
        XCTAssertEqual(exec.execute(payload: waitCommand(110)).code, .staleContext)
        XCTAssertTrue(exec.execute(payload: waitCommand(210)).ok)
    }

    func testCompatibilityAndReconnectDoNotLosePhysicalOrAcousticBoundaries() {
        let exec = executor()
        exec.bumpHoldEpochForSpeechOnset(sequence: 12, awaitAcknowledgement: false, monotonicMs: 200)
        XCTAssertFalse(exec.isHeldForVoice())
        XCTAssertTrue(exec.execute(payload: waitCommand(201)).ok)
        exec.setHoldEpoch(9, held: true)
        XCTAssertTrue(exec.isHeldForVoice())
        exec.setHoldEpoch(9, held: false)
        XCTAssertFalse(exec.isHeldForVoice())
        exec.recordInterruption(monotonicMs: 300)
        exec.bumpHoldEpochForSpeechOnset(sequence: 14, monotonicMs: 250)
        exec.resetHostSpeechHold()
        XCTAssertFalse(exec.isHeldForVoice())
        XCTAssertFalse(exec.receiveSpeechHold(epoch: 9, held: false, sequence: 14))
        XCTAssertEqual(exec.execute(payload: waitCommand(210)).code, .staleContext)
        XCTAssertEqual(exec.execute(payload: waitCommand(290)).code, .staleContext)
        XCTAssertTrue(exec.execute(payload: waitCommand(310)).ok)
    }

    func testStreamingCannotHideAnOlderObservationAndCleanupStillRuns() {
        let exec = executor()
        exec.bumpHoldEpochForSpeechOnset(sequence: 2, monotonicMs: 100)
        let release = ComputerCommand(line: "release all", verb: "release", args: [.string("all")])
        XCTAssertTrue(exec.execute(payload: ComputerCommandsPayload(
            cmdId: "cleanup", mode: .drive, frameSeq: 1, frameGen: 1, cmds: [release]
        )).ok)
        func update(_ op: StreamCommandOp) -> ComputerCommandsPayload {
            ComputerCommandsPayload(cmdId: "stream", mode: .drive, frameSeq: 1, frameGen: 1,
                                    inputCaptureMonotonicMs: 105,
                                    streamUpdates: [StreamingCommandUpdate(
                                        op: op, commandId: "typing", commandType: "type", inputCaptureMonotonicMs: 90
                                    )])
        }
        XCTAssertTrue(exec.execute(payload: update(.cancelled)).ok)
        XCTAssertTrue(exec.receiveSpeechHold(epoch: 1, held: false, sequence: 2))
        for op in [StreamCommandOp.begin, .delta, .ready] {
            XCTAssertEqual(exec.execute(payload: update(op)).code, .staleContext)
        }
    }

    func testOnlyMatchingNegotiatedAudioFlushKeepsVoiceWarmupFrame() {
        for v2 in [false, true] {
            let coordinator = SkydiveCoordinator(socketPath: "/tmp/offline", authToken: "fixture", shouldExitOnStop: false)
            func deliver(_ type: String, _ data: [String: JSONValue]) {
                coordinator.handleEnvelopeForTesting(WireEnvelope(type: type, id: "test", seq: 1, ts: 10, data: data))
            }
            deliver("session.created", [
                "mode": .string("dry-run"),
                "capabilities": .array(v2 ? [.string("speech_hold_v2")] : [.string("hold_epoch")]),
            ])
            let initial = coordinator.currentInterruptionRevisionForTesting()
            for _ in 0..<3 { coordinator.feedMicLevelForTesting(0.45) }
            deliver("audio.clear", ["reason": .string("user_barge_in"), "cleared_before_seq": .int(1)])
            XCTAssertEqual(coordinator.currentInterruptionRevisionForTesting(), initial + (v2 ? 0 : 1))
            let before = coordinator.currentInterruptionRevisionForTesting()
            deliver("audio.clear", ["reason": .string("user_barge_in"), "cleared_before_seq": .int(2)])
            XCTAssertEqual(coordinator.currentInterruptionRevisionForTesting(), before + 1)
            deliver("turn.cancel", ["reason": .string("user_barge_in")])
            XCTAssertEqual(coordinator.currentInterruptionRevisionForTesting(), before + 2)
        }
    }

    func testHostReplacementCancelsQueuedBatchesWithoutForgingPhysicalInput() {
        let coordinator = SkydiveCoordinator(socketPath: "/tmp/offline", authToken: "fixture", shouldExitOnStop: false)
        func deliver(_ type: String, _ data: [String: JSONValue]) {
            coordinator.handleEnvelopeForTesting(WireEnvelope(type: type, id: "test", seq: 1, ts: 10, data: data))
        }
        let initial = coordinator.currentInterruptionRevisionForTesting()
        for reason in ["superseded_by_new_turn", "voice_correction"] {
            let before = coordinator.currentCancelGenerationForTesting()
            deliver("turn.cancel", ["reason": .string(reason)])
            XCTAssertGreaterThan(coordinator.currentCancelGenerationForTesting(), before)
            XCTAssertEqual(coordinator.currentInterruptionRevisionForTesting(), initial)
        }
        deliver("computer.hold", ["held": .bool(true), "hold_epoch": .int(1)])
        XCTAssertEqual(coordinator.currentInterruptionRevisionForTesting(), initial)
        deliver("turn.cancel", ["reason": .string("user_barge_in")])
        XCTAssertGreaterThan(coordinator.currentInterruptionRevisionForTesting(), initial)
    }

    func testTsSpeechGateSkipsOnsetCancelWhileExplicitComputerHoldCancelsAndUnlocks() {
        let coordinator = SkydiveCoordinator(socketPath: "/tmp/offline", authToken: "fixture", shouldExitOnStop: false)
        func deliver(_ type: String, _ data: [String: JSONValue]) {
            coordinator.handleEnvelopeForTesting(WireEnvelope(type: type, id: "test", seq: 1, ts: 10, data: data))
        }
        deliver("session.created", [
            "mode": .string("dry-run"),
            "capabilities": .array([.string("speech_hold_v2"), .string("speech_gate_ts_v1")]),
        ])
        let beforeGen = coordinator.currentCancelGenerationForTesting()
        let beforeInterrupt = coordinator.currentInterruptionRevisionForTesting()

        // Physical microphone speech onset must NOT cancel active typing/execution when TS speech gate is negotiated.
        for _ in 0..<3 { coordinator.feedMicLevelForTesting(0.45) }
        XCTAssertEqual(coordinator.currentCancelGenerationForTesting(), beforeGen)
        XCTAssertEqual(coordinator.currentInterruptionRevisionForTesting(), beforeInterrupt)
        XCTAssertFalse(coordinator.isHeldForVoiceForTesting())

        // Explicit spoken stop (`U4`) sends `computer.hold(true)` -> cancels active execution immediately,
        // followed by `computer.hold(false)` -> unlocks companion for subsequent turns.
        deliver("computer.hold", ["held": .bool(true), "hold_epoch": .int(1)])
        XCTAssertGreaterThan(coordinator.currentCancelGenerationForTesting(), beforeGen)
        XCTAssertTrue(coordinator.isHeldForVoiceForTesting())

        deliver("computer.hold", ["held": .bool(false), "hold_epoch": .int(2)])
        XCTAssertFalse(coordinator.isHeldForVoiceForTesting())
    }
}
