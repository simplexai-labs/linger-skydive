import CoreGraphics
import Darwin
import Foundation
import os
import XCTest
@testable import SkydiveKit

@available(macOS 14.0, *)
final class C3BReleaseSafetyGatesTests: XCTestCase {
    func testCanonicalPackagingPathsCapabilitiesFDTokenAndTCCPlistGates_G01_G02_G03_G05() throws {
        // G01 & G02 [D4-05]: Single locked nested bundle location for both darwin-arm64 & darwin-x64
        XCTAssertEqual(
            SkydiveProtocolConstants.packagedExecutableRelativePath,
            "Contents/Resources/skydive/LingerSkydive.app/Contents/MacOS/linger-skydive"
        )
        XCTAssertEqual(SkydiveProtocolConstants.companionAppName, "LingerSkydive.app")
        XCTAssertEqual(SkydiveProtocolConstants.companionBundleIdentifier, "com.heylinger.skydive")
        XCTAssertEqual(SkydiveProtocolConstants.companionExecutableName, "linger-skydive")
        XCTAssertEqual(SkydiveProtocolConstants.protocolVersion, 1)
        XCTAssertEqual(SkydiveProtocolConstants.protocolMinorVersion, 1)
        XCTAssertEqual(SkydiveProtocolConstants.protocolVersionString, "1.1")

        let requiredCaps: [String] = [
            "protocol.v1.1",
            "binary.roi_jpeg",
            "roi.native_1x",
            "settler.atomic_frame_seq",
            "nack.correlated",
            "auth.fd_token",
            "lease.actuator_epoch",
            "watchdog.kqueue_parent",
            "audio.playback_gen",
            "voice.dual_track",
            "capture.idle_hibernate",
            "capture.exclusion_epoch",
        ]
        for cap in requiredCaps {
            XCTAssertTrue(
                SkydiveProtocolConstants.companionCapabilities.contains(cap),
                "Missing mandatory v2.0 capability: \(cap)"
            )
        }

        // G03 [D1-06]: Parse the REAL companion Info.plist XML from scripts/package-macos-app.sh and verify SkydiveTCCMatrix
        XCTAssertEqual(
            SkydiveTCCMatrix.requiredCompanionUsageKeys,
            [
                "NSScreenCaptureUsageDescription",
                "NSMicrophoneUsageDescription",
                "NSSpeechRecognitionUsageDescription",
                "NSAppleEventsUsageDescription",
            ]
        )
        let sourceURL = URL(fileURLWithPath: #filePath)
        let repoRoot = sourceURL
            .deletingLastPathComponent() // SkydiveKitTests
            .deletingLastPathComponent() // Tests
            .deletingLastPathComponent() // macos
            .deletingLastPathComponent() // native
            .deletingLastPathComponent() // repo root
        let packageScriptURL = repoRoot.appendingPathComponent("scripts/package-macos-app.sh")
        let packageText = try String(contentsOf: packageScriptURL, encoding: .utf8)
        let plistStart = try XCTUnwrap(packageText.range(of: "<?xml version=\"1.0\" encoding=\"UTF-8\"?>"))
        let plistEnd = try XCTUnwrap(packageText.range(of: "</plist>", range: plistStart.lowerBound..<packageText.endIndex))
        let plistXML = String(packageText[plistStart.lowerBound..<plistEnd.upperBound])
            .replacingOccurrences(of: "<$background/>", with: "<true/>")
        let plistObj = try XCTUnwrap(
            PropertyListSerialization.propertyList(
                from: Data(plistXML.utf8),
                format: nil
            ) as? [String: Any]
        )
        func missingKeys(_ plist: [String: Any]) -> Set<String> {
            SkydiveTCCMatrix.requiredCompanionUsageKeys.filter {
                (plist[$0] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty != false
            }
        }
        XCTAssertEqual(missingKeys(plistObj), [])
        for requiredKey in SkydiveTCCMatrix.requiredCompanionUsageKeys {
            var missing = plistObj
            missing.removeValue(forKey: requiredKey)
            XCTAssertEqual(missingKeys(missing), [requiredKey])
            let usage = (plistObj[requiredKey] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            XCTAssertFalse(usage.isEmpty, "Real companion Info.plist missing \(requiredKey)")
        }

        // G05 [D1-05]: Verify one-shot POSIX pipe FD token loading closes FD immediately and rejects empty/bad FDs
        var fds: [Int32] = [0, 0]
        XCTAssertEqual(Darwin.pipe(&fds), 0)
        let secret = "c3b-fd3-token-0123456789abcdef0123456789abcdef0123456789abcdef"
        secret.withCString { ptr in
            _ = Darwin.write(fds[1], ptr, strlen(ptr))
        }
        _ = Darwin.close(fds[1])
        let loaded = try ControlTokenLoader.load(environment: [
            "SKYDIVE_CONTROL_TOKEN_FD": String(fds[0]),
        ])
        XCTAssertEqual(loaded, secret)
        XCTAssertEqual(Darwin.fcntl(fds[0], F_GETFD), -1)
        XCTAssertEqual(errno, EBADF)

        var emptyFDs: [Int32] = [0, 0]
        XCTAssertEqual(Darwin.pipe(&emptyFDs), 0)
        _ = Darwin.close(emptyFDs[1])
        XCTAssertThrowsError(
            try ControlTokenLoader.load(environment: [
                "SKYDIVE_CONTROL_TOKEN_FD": String(emptyFDs[0]),
                "SKYDIVE_CONTROL_TOKEN": UUID().uuidString,
            ])
        )
    }

    func testSIGKILLParentWatchdogDirectParentCheckReaperAnd200msModifierRelease_G04() throws {
        // 1. Verify `verifyDirectParent: true` honours our actual `getppid()` without false-positive exit
        let liveParentWatchdog = ParentDeathWatchdog()
        let unexpectedFire = OSAllocatedUnfairLock(initialState: false)
        let realPPID = Darwin.getppid()
        if realPPID > 1 {
            liveParentWatchdog.start(
                parentPID: realPPID,
                verifyDirectParent: true,
                expectedIdentity: ParentDeathWatchdog.queryProcessIdentity(pid: realPPID)
            ) {
                unexpectedFire.withLock { $0 = true }
            }
            Thread.sleep(forTimeInterval: 0.040)
            liveParentWatchdog.stop()
            XCTAssertFalse(unexpectedFire.withLock { $0 })
        }

        // 2. Spawn a real process, first verify `verifyDirectParent: true` immediately rejects a non-parent PID
        let proc = Process()
        proc.executableURL = URL(fileURLWithPath: "/bin/sleep")
        proc.arguments = ["15"]
        try proc.run()
        let watchedPID = proc.processIdentifier
        defer {
            if proc.isRunning {
                Darwin.kill(watchedPID, SIGKILL)
            }
            proc.waitUntilExit()
        }

        let directMismatchWatchdog = ParentDeathWatchdog()
        let mismatchExp = expectation(description: "verifyDirectParent=true rejects non-parent PID immediately")
        directMismatchWatchdog.start(
            parentPID: watchedPID,
            verifyDirectParent: true,
            expectedIdentity: ParentDeathWatchdog.queryProcessIdentity(pid: watchedPID)
        ) {
            mismatchExp.fulfill()
        }
        wait(for: [mismatchExp], timeout: 0.25)
        directMismatchWatchdog.stop()

        // 3. Now arm kqueue EVFILT_PROC NOTE_EXIT on `watchedPID`, send SIGKILL, reap child cleanly, and verify <200ms AI-only modifier release
        let tracker = ModifierTracker { _, _ in }
        tracker.markModifierDown("shift")
        tracker.markModifierDown("cmd")
        tracker.markKeyDown("w", code: 13)
        XCTAssertEqual(tracker.snapshotAIHeldModifiers(), ["cmd", "shift"])

        let watchdog = ParentDeathWatchdog()
        let exitedExp = expectation(description: "kqueue EVFILT_PROC NOTE_EXIT fires < 200ms on SIGKILL")
        let elapsedMsBox = OSAllocatedUnfairLock<Double>(initialState: -1.0)
        let releasedBox = OSAllocatedUnfairLock<[String]>(initialState: [])
        let killTimeBox = OSAllocatedUnfairLock<Double>(initialState: 0.0)
        let terminatedFlag = OSAllocatedUnfairLock(initialState: false)

        let baselineIdentity = try XCTUnwrap(ParentDeathWatchdog.queryProcessIdentity(pid: watchedPID))
        watchdog.start(
            parentPID: watchedPID,
            verifyDirectParent: false,
            expectedIdentity: baselineIdentity
        ) {
            let now = SkydiveProtocolConstants.monotonicNowMs()
            let t0 = killTimeBox.withLock { $0 }
            elapsedMsBox.withLock { $0 = max(0.0, now - t0) }
            let released = tracker.releaseAIHeldOnly(postEvents: false)
            releasedBox.withLock { $0 = released }
            terminatedFlag.withLock { $0 = true }
            exitedExp.fulfill()
        }

        killTimeBox.withLock { $0 = SkydiveProtocolConstants.monotonicNowMs() }
        Darwin.kill(watchedPID, SIGKILL)

        wait(for: [exitedExp], timeout: 1.0)
        watchdog.stop()
        proc.waitUntilExit()

        XCTAssertEqual(proc.terminationReason, .uncaughtSignal)
        XCTAssertTrue(terminatedFlag.withLock { $0 })
        let elapsedMs = elapsedMsBox.withLock { $0 }
        let released = releasedBox.withLock { $0 }
        XCTAssertGreaterThanOrEqual(elapsedMs, 0.0)
        XCTAssertLessThan(elapsedMs, 200.0, "SIGKILL watchdog must fire in < 200ms, took \(elapsedMs)ms")
        XCTAssertTrue(released.contains("shift"))
        XCTAssertTrue(released.contains("cmd"))
        XCTAssertTrue(tracker.snapshotHeld().isEmpty)
    }

    func testRetina1xROIScalingCJKChunkingAndHardwareAEC3UnverifiedGate_G08_G09_G11() {
        // G11: True 1:1 native-Retina ROI pixel dimensions on 4K 2x display without downscaling
        let smallIconRect = CGRect(x: 120, y: 80, width: 160, height: 160)
        let retina2x = ScreenCaptureManager.computeNativeRetinaROISize(
            pointRect: smallIconRect,
            backingScale: 2.0
        )
        XCTAssertEqual(retina2x.width, 320)
        XCTAssertEqual(retina2x.height, 320)
        XCTAssertTrue(retina2x.isNative1x)

        let hugeCrop = CGRect(x: 0, y: 0, width: 3000, height: 2000)
        let capped = ScreenCaptureManager.computeNativeRetinaROISize(
            pointRect: hugeCrop,
            backingScale: 2.0,
            maxPixelEdge: 4096
        )
        XCTAssertEqual(capped.width, 4096)
        XCTAssertFalse(capped.isNative1x)

        // G08: Exercise REAL CommandExecutor.chunkUnicodeForCGEvent (virtualKey 0xFF != kVK_ANSI_A 0x00)
        // across mixed ASCII, CJK, surrogate-pair Emoji, Tab, Newline, and trailing digits
        XCTAssertEqual(CommandExecutor.unicodeInjectionVirtualKey, 0xFF)
        let cjkSample = "Skydive\t\u{4E2D}\u{6587}\u{62FC}\u{97F3}\u{1F680}20260\nOK"
        let pieces = CommandExecutor.chunkUnicodeForCGEvent(cjkSample, maxUnits: 8)
        XCTAssertTrue(pieces.contains(.controlKey("\t")))
        XCTAssertTrue(pieces.contains(.controlKey("\n")))
        var rebuilt = ""
        for piece in pieces {
            switch piece {
            case .controlKey(let ch):
                rebuilt.append(ch)
            case .utf16Chunk(let units):
                XCTAssertLessThanOrEqual(units.count, 8)
                // Surrogate pair must never be split across chunk boundary
                let chunkStr = String(utf16CodeUnits: units, count: units.count)
                XCTAssertFalse(chunkStr.contains("\u{FFFD}"), "Split UTF-16 surrogate detected in \(units)")
                rebuilt.append(chunkStr)
            }
        }
        XCTAssertEqual(rebuilt, cjkSample)

        // G09 [D2-05]: SpeechManager refuses to unlock full-duplex speaker AEC3 without verified live ERLE telemetry
        // and keeps speaker echo-gating enabled during active playback fail-closed!
        let speech = SpeechManager()
        XCTAssertFalse(speech.isAEC3FullDuplexActive)
        XCTAssertFalse(speech.evaluateAndUnlockHardwareAEC3FromLiveTelemetry())
        XCTAssertFalse(speech.isAEC3FullDuplexActive)
        var playbackGate = PlaybackGenerationStateMachine(tailMs: 450.0)
        _ = playbackGate.schedulePCMBuffer(
            route: .speaker,
            aecFullDuplex: speech.isAEC3FullDuplexActive
        )
        XCTAssertTrue(playbackGate.shouldGateMicInput(route: .speaker, nowMs: 1_000.0))
        XCTAssertFalse(playbackGate.shouldGateMicInput(route: .headphones, nowMs: 1_000.0))
    }
}
