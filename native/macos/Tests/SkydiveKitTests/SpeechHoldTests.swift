import AppKit
import XCTest
@testable import SkydiveKit

final class SpeechHoldTests: XCTestCase {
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
