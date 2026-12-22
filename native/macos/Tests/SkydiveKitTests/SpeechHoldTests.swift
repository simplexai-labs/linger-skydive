import AppKit
import XCTest
@testable import SkydiveKit

final class SpeechHoldTests: XCTestCase {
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
        XCTAssertNil(live.accept("open Notes, no, do not open it"))
        XCTAssertNil(live.resolve(generation: 7, partial: "", commit: true))
        XCTAssertEqual(live.resolve(generation: 8, partial: "", commit: true), "open Notes, no, do not open it")
        XCTAssertNil(live.resolve(generation: 8, partial: "", commit: true))
        live.waitForFinal(generation: 10)
        XCTAssertNil(live.resolve(generation: 10, partial: "open Notes", commit: true))
        XCTAssertNil(live.finish(commit: true))
        live.waitForFinal(generation: 11)
        XCTAssertNil(live.accept("open Notes"))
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
        XCTAssertNil(held.accept("Open mail"))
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
}
