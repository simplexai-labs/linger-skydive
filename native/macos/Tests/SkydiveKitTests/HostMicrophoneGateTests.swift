import Foundation
import Speech
import XCTest
@testable import SkydiveKit

final class HostMicrophoneGateTests: XCTestCase {
    func testLateMicrophonePermissionCannotRestartAfterStopOrHandoff() {
        var gate = HostMicrophoneGate()
        let beforeStop = gate.startRevision
        gate.cancelStart()
        XCTAssertFalse(gate.beginStart(ifCurrent: beforeStop))
        let beforeHandoff = gate.startRevision
        XCTAssertTrue(gate.reserve("call", streaming: false, state: .off))
        gate.release("call")
        XCTAssertFalse(gate.beginStart(ifCurrent: beforeHandoff))
        let permitted = gate.startRevision
        XCTAssertTrue(gate.beginStart(ifCurrent: permitted))
        XCTAssertTrue(gate.mayPublish)
        gate.endStart()
        XCTAssertFalse(gate.beginStart(ifCurrent: permitted))
        XCTAssertTrue(gate.beginStart(ifCurrent: gate.startRevision))
    }

    func testUnmuteAndDelayedPermissionDoNotOverrideTextChoice() {
        XCTAssertFalse(HostMicrophoneGate.canRememberVoice(.native, state: .muted, authorized: true))
        XCTAssertFalse(HostMicrophoneGate.canRememberVoice(.native, state: .listening, authorized: false))
        XCTAssertFalse(HostMicrophoneGate.canRememberVoice(.native, state: .off, authorized: true))
        XCTAssertTrue(HostMicrophoneGate.canRememberVoice(.native, state: .listening, authorized: true))
        XCTAssertTrue(HostMicrophoneGate.canRememberVoice(.server, state: .listening, authorized: false))
    }

    func testServerStartFailsAfterDisableOrRecognitionChange() {
        var gate = HostMicrophoneGate()
        XCTAssertTrue(gate.beginStart())
        XCTAssertTrue(gate.canSendAudioStart(.server, streaming: true))
        XCTAssertFalse(gate.canSendAudioStart(.native, streaming: true))
        XCTAssertFalse(gate.canSendAudioStart(.server, streaming: false))
        gate.cancelStart()
        XCTAssertFalse(gate.canSendAudioStart(.server, streaming: true, forStart: true))
        gate.endStart()
        gate.configure(owner: "host")
        XCTAssertFalse(gate.canSendAudioStart(.server, streaming: true))
    }

    func testMicStartCannotPublishToAnotherTranscriptionMode() {
        var gate = HostMicrophoneGate()
        XCTAssertTrue(gate.beginStart())
        XCTAssertTrue(gate.mayPublish(startedWith: .native, current: .native))
        XCTAssertFalse(gate.mayPublish(startedWith: .native, current: .server))
        XCTAssertFalse(gate.mayPublish(startedWith: .server, current: .native))
        gate.cancelStart()
        XCTAssertFalse(gate.mayPublish(startedWith: .server, current: .server))
    }

    func testFirstSpeechPromptSurvivesPauseButNeverReactivatesAnOldSession() {
        var prompt = SpeechPrompt()
        prompt.pending = 5
        XCTAssertEqual(prompt.resolve(5, authorized: true, listening: true, paused: false, generation: 7), .start(7))
        XCTAssertNil(prompt.pending)
        XCTAssertEqual(prompt.resolve(5, authorized: true, listening: true, paused: false, generation: 7), .ignore)
        prompt.pending = 9
        XCTAssertEqual(prompt.resolve(5, authorized: false, listening: true, paused: false, generation: 9), .ignore)
        XCTAssertEqual(prompt.pending, 9)
        XCTAssertEqual(prompt.resolve(9, authorized: true, listening: true, paused: true, generation: 10), .waitForResume)
        XCTAssertNil(prompt.pending)
        prompt.pending = 12
        XCTAssertEqual(prompt.resolve(12, authorized: false, listening: true, paused: true, generation: 13), .denied)
        prompt.pending = 15
        XCTAssertEqual(prompt.resolve(15, authorized: true, listening: false, paused: false, generation: 16), .ignore)
    }

    func testEmbeddedHelperCannotSupplyTheOuterAppsMissingUsage() {
        let app = URL(fileURLWithPath: "/Applications/Outer.app")
        let helper = app.appendingPathComponent("Contents/Frameworks/Helper.app")
        let usage = "Use voice input"
        XCTAssertNil(AudioPrivacyPrompt.usage(in: helper) { $0.lastPathComponent == "Helper.app" ? usage : nil })
        XCTAssertNil(AudioPrivacyPrompt.usage(in: helper) { $0.lastPathComponent == "Outer.app" ? usage : " " })
        XCTAssertEqual(AudioPrivacyPrompt.usage(in: helper) { _ in usage }, usage)
        XCTAssertEqual(AudioPrivacyPrompt.usage(in: app) { _ in usage }, usage)
        XCTAssertNil(AudioPrivacyPrompt.usage(in: URL(fileURLWithPath: "/usr/bin/tool")) { _ in usage })
    }

    func testNativeSpeechChecksAttributionOnlyForFirstPrompt() {
        var checks = 0
        func unavailable() -> Bool { checks += 1; return false }
        XCTAssertNil(NativeSpeechTranscriber.startupFailure(for: .authorized, canPrompt: unavailable()))
        for status: SFSpeechRecognizerAuthorizationStatus in [.denied, .restricted] {
            XCTAssertEqual(NativeSpeechTranscriber.startupFailure(for: status, canPrompt: unavailable()),
                           "speech_recognition_denied")
        }
        XCTAssertEqual(checks, 0)
        XCTAssertEqual(NativeSpeechTranscriber.startupFailure(for: .notDetermined, canPrompt: unavailable()),
                       "missing_speech_usage_description")
        XCTAssertEqual(checks, 1)
        XCTAssertNil(NativeSpeechTranscriber.startupFailure(for: .notDetermined, canPrompt: true))
    }

    func testFirstAudioPromptRequiresUsageInBothCompanionAndLaunchingApp() {
        let declared = "Transcribe spoken commands"
        XCTAssertTrue(AudioPrivacyPrompt.permitsPrompt(usage: declared, parent: 1) { _ in nil })
        XCTAssertFalse(AudioPrivacyPrompt.permitsPrompt(usage: nil, parent: 1) { _ in nil })
        XCTAssertFalse(AudioPrivacyPrompt.permitsPrompt(usage: " ", parent: 9) { _ in .application(declared) })
        for usage in [nil, "", "  ", declared] {
            let result = AudioPrivacyPrompt.permitsPrompt(usage: declared, parent: 42) { pid in
                pid == 42 ? .process(parent: 7) : .application(usage)
            }
            XCTAssertEqual(result, usage == declared)
        }
        XCTAssertFalse(AudioPrivacyPrompt.permitsPrompt(usage: declared, parent: 42) { _ in nil })
        XCTAssertFalse(AudioPrivacyPrompt.permitsPrompt(usage: declared, parent: 42) { _ in .process(parent: 1) })
        XCTAssertFalse(AudioPrivacyPrompt.permitsPrompt(usage: declared, parent: 42) { .process(parent: $0) })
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
