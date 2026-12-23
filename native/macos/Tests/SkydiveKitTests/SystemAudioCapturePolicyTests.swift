import ScreenCaptureKit
import XCTest
@testable import SkydiveKit

@available(macOS 14.0, *)
final class SystemAudioCapturePolicyTests: XCTestCase {
    func testDefaultPolicyDisablesSystemAudioAndExcludesCurrentProcess() {
        let policy = SystemAudioCaptureConfiguration()
        XCTAssertFalse(policy.enabled)
        XCTAssertTrue(policy.excludesCurrentProcessAudio)
        XCTAssertEqual(policy.sampleRate, 24_000)
        XCTAssertEqual(policy.channelCount, 1)
        XCTAssertEqual(policy, .disabled)
    }

    func testApplyingDefaultPolicyLeavesCapturesAudioDisabled() {
        let config = SCStreamConfiguration()
        config.capturesAudio = true
        config.excludesCurrentProcessAudio = false

        ScreenCaptureManager.applySystemAudioCapturePolicy(
            to: config,
            policy: SystemAudioCaptureConfiguration()
        )

        XCTAssertFalse(config.capturesAudio)
        XCTAssertTrue(config.excludesCurrentProcessAudio)
    }

    func testApplyingOptInPolicyEnablesCapturesAudioWhileExcludingCurrentProcess() {
        let config = SCStreamConfiguration()
        let optIn = SystemAudioCaptureConfiguration(enabled: true)

        ScreenCaptureManager.applySystemAudioCapturePolicy(
            to: config,
            policy: optIn
        )

        XCTAssertTrue(config.capturesAudio)
        XCTAssertTrue(config.excludesCurrentProcessAudio)
        XCTAssertEqual(config.sampleRate, 24_000)
        XCTAssertEqual(config.channelCount, 1)
    }

    func testScreenCaptureManagerDefaultsToDisabledSystemAudioPolicyUnlessOptedIn() {
        let manager = ScreenCaptureManager(
            privacyPolicy: PrivacyPolicy(),
            frameFence: DisplayFrameFence()
        )
        XCTAssertFalse(manager.systemAudioCapturePolicy.enabled)
        XCTAssertTrue(manager.systemAudioCapturePolicy.excludesCurrentProcessAudio)

        let optIn = SystemAudioCaptureConfiguration(
            enabled: true,
            excludesCurrentProcessAudio: true,
            sampleRate: 48_000,
            channelCount: 2
        )
        manager.setSystemAudioCapturePolicy(optIn)
        XCTAssertEqual(manager.systemAudioCapturePolicy, optIn)

        let config = SCStreamConfiguration()
        ScreenCaptureManager.applySystemAudioCapturePolicy(
            to: config,
            policy: manager.systemAudioCapturePolicy
        )
        XCTAssertTrue(config.capturesAudio)
        XCTAssertTrue(config.excludesCurrentProcessAudio)
        XCTAssertEqual(config.sampleRate, 48_000)
        XCTAssertEqual(config.channelCount, 2)
    }

    func testRuntimeToggleAlwaysPreservesCurrentProcessAudioExclusion() {
        let manager = ScreenCaptureManager(
            privacyPolicy: PrivacyPolicy(),
            frameFence: DisplayFrameFence()
        )
        XCTAssertFalse(manager.capturesSystemAudio)
        XCTAssertTrue(manager.systemAudioCapturePolicy.excludesCurrentProcessAudio)

        manager.setCapturesSystemAudio(true)
        XCTAssertTrue(manager.capturesSystemAudio)
        XCTAssertTrue(manager.systemAudioCapturePolicy.excludesCurrentProcessAudio)

        let enabledConfig = SCStreamConfiguration()
        enabledConfig.excludesCurrentProcessAudio = false
        ScreenCaptureManager.applySystemAudioCapturePolicy(
            to: enabledConfig,
            policy: SystemAudioCaptureConfiguration(
                enabled: true,
                excludesCurrentProcessAudio: false
            )
        )
        XCTAssertTrue(enabledConfig.capturesAudio)
        XCTAssertTrue(enabledConfig.excludesCurrentProcessAudio)

        manager.setCapturesSystemAudio(false)
        XCTAssertFalse(manager.capturesSystemAudio)
        XCTAssertTrue(manager.systemAudioCapturePolicy.excludesCurrentProcessAudio)
    }
}
