import XCTest
@testable import SkydiveKit

final class HostMicrophoneGateTests: XCTestCase {
    func testVoiceOffBlocksSavedAndManualInputAndCancelsPendingStart() {
        var gate = HostMicrophoneGate()
        XCTAssertTrue(gate.beginStart())
        gate.setInputEnabled(false)
        XCTAssertFalse(gate.mayPublish)
        gate.endStart()
        XCTAssertFalse(gate.beginStart())
        for saved in [LauncherInput.voice, .voiceWithEditor] {
            let input = LauncherInput.resolve(saved: saved.rawValue, hasDraft: false, canRecord: gate.inputEnabled)
            XCTAssertEqual(input, .text)
        }
        gate.setInputEnabled(true)
        XCTAssertFalse(gate.mayPublish)
        XCTAssertTrue(gate.beginStart())
    }

    @available(macOS 14.0, *)
    func testTurningOffSpeechStopsCaptureBeforeChangingRecognizer() {
        let coordinator = SkydiveCoordinator(
            socketPath: "/unused", authToken: "test", shouldExitOnStop: false
        )
        coordinator.setSessionAndMicActiveForTesting(sttMode: .server)
        coordinator.handleEnvelopeForTesting(WireEnvelope(
            type: "settings.response", id: "disable", seq: 1, ts: 10,
            data: ["voice_input_enabled": .bool(false), "voice_stt_mode": .string("native")]
        ))
        XCTAssertFalse(coordinator.isMicStreamingForTesting())
        XCTAssertFalse(coordinator.isMicSuspendedByPrivacyForTesting())
        XCTAssertEqual(coordinator.currentVoiceSttModeForTesting(), .native)
        coordinator.stop(reason: "shutdown")
    }

    func testPreexistingHostTrackBlocksBothMicEntrancesUntilMatchingRelease() {
        var gate = HostMicrophoneGate()
        gate.configure(owner: "host")
        XCTAssertFalse(gate.beginStart())
        gate.release("stale")
        XCTAssertFalse(gate.beginStart())
        gate.release("host")
        XCTAssertTrue(gate.beginStart())
        XCTAssertTrue(gate.mayPublish)
        XCTAssertFalse(gate.beginStart())
        XCTAssertFalse(gate.reserve("host", streaming: false, state: .off))
        gate.cancelStart()
        XCTAssertFalse(gate.mayPublish)
        XCTAssertFalse(gate.reserve("host", streaming: false, state: .off))
        gate.endStart()
        XCTAssertTrue(gate.reserve("host", streaming: false, state: .off))
        XCTAssertFalse(gate.reserve("other", streaming: false, state: .off))
    }

    func testStoppedEngineRequiredEvenOnMutedAndPausedTracks() {
        var gate = HostMicrophoneGate()
        for state: MicAudioState in [.starting, .listening, .muted, .paused] {
            XCTAssertFalse(gate.reserve("call", streaming: false, state: state))
        }
        XCTAssertFalse(gate.reserve("call", streaming: true, state: .off))
        XCTAssertFalse(gate.reserve("", streaming: false, state: .off))
        XCTAssertTrue(gate.reserve("call", streaming: false, state: .unavailable))
        XCTAssertFalse(gate.beginStart())
        gate.release("call")
        XCTAssertTrue(gate.beginStart())
        gate.configure(owner: "reconnected")
        XCTAssertFalse(gate.mayPublish)
        gate.endStart()
        XCTAssertFalse(gate.beginStart())
    }
}
