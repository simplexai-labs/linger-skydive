import ApplicationServices
import Carbon
import XCTest
@testable import SkydiveKit

final class TimedKeyHoldTests: XCTestCase {
    private func executor(tracker: ModifierTracker = ModifierTracker()) -> CommandExecutor {
        let policy = PrivacyPolicy()
        let fence = DisplayFrameFence()
        _ = fence.recordFrame(displayID: 1, displayRect: CGRect(x: 0, y: 0, width: 400, height: 300),
                              frameWidth: 400, frameHeight: 300, scale: 1)
        return CommandExecutor(
            privacyPolicy: policy, frameFence: fence, axBuilder: AXSnapshotBuilder(privacyPolicy: policy),
            modifierTracker: tracker, inputTap: UserInputTap(), frontmostPIDProvider: { 42 },
            secureInputChecker: { false }, backgroundSecureFieldChecker: { _ in false }
        )
    }

    func testTimedKeyHoldReleasesAfterRequestedDuration() {
        let executor = executor()
        let generation = executor.currentCancellationGeneration()
        let owner = ModifierTracker.HoldOwner(mode: .drive, bundle: nil, batch: nil)
        var events: [(CGKeyCode, Bool)] = []
        let start = DispatchTime.now().uptimeNanoseconds
        let result = executor.performTimedKeyHold(
            key: "a", code: CGKeyCode(kVK_ANSI_A), flags: [], targetPID: nil,
            generation: generation, holdEpoch: executor.currentHoldEpoch(),
            interruption: executor.currentInterruptionRevision(), durationMs: 25,
            owner: owner, requireFrontmost: false, canDeliver: { true },
            post: { code, down, _, _ in events.append((code, down)); return true }
        )
        let elapsed = Double(DispatchTime.now().uptimeNanoseconds - start) / 1_000_000
        XCTAssertTrue(result.ok)
        XCTAssertEqual(result.observed["timed_release"], "a")
        XCTAssertEqual(events.map { $0.1 }, [true, false])
        XCTAssertGreaterThanOrEqual(elapsed, 20)
        XCTAssertLessThan(elapsed, 250)
    }

    func testFailedTimedKeyUpAndComboUpsRemainTrackedUntilStrictCleanupSucceeds() throws {
        let shift = try XCTUnwrap(ModifierTracker.keyCodeForModifier("shift"))
        let tab = try XCTUnwrap(KeyboardLayout.shared.resolveStroke("tab")?.code)
        for (label, failedCode) in [("key:a", CGKeyCode(kVK_ANSI_A)), ("key:tab", tab), ("shift", shift)] {
            var permitted = false
            var released: [CGKeyCode] = []
            let tracker = ModifierTracker(releasePermission: { permitted }) { event, _ in
                XCTAssertEqual(event.type, failedCode == shift ? .flagsChanged : .keyUp)
                released.append(CGKeyCode(event.getIntegerValueField(.keyboardEventKeycode)))
            }
            let driver = executor(tracker: tracker)
            let generation = driver.currentCancellationGeneration()
            func post(_ code: CGKeyCode, _ down: Bool, _ flags: CGEventFlags, _ pid: pid_t?) -> Bool {
                if code == shift && !down { XCTAssertFalse(flags.contains(.maskShift)) }
                return down || code != failedCode
            }
            if label == "key:a" {
                let result = driver.performTimedKeyHold(
                    key: "a", code: failedCode, flags: [], targetPID: nil, generation: generation,
                    holdEpoch: driver.currentHoldEpoch(), interruption: driver.currentInterruptionRevision(), durationMs: 1,
                    owner: .init(mode: .drive, bundle: nil, batch: nil), requireFrontmost: false, canDeliver: { true }, post: post)
                XCTAssertEqual(result.code, .effectUnknown)
            } else {
                XCTAssertEqual(driver.postKeyCombo("shift+tab", targetPID: nil, generation: generation, send: post), .partial)
            }
            XCTAssertEqual(tracker.snapshotHeld(), [label])
            for _ in 0..<2 {
                XCTAssertFalse(SkydiveCoordinator.releasePendingInputs(tracker, state: .working, strict: true))
                XCTAssertEqual(tracker.snapshotHeld(), [label])
            }
            permitted = true
            XCTAssertTrue(SkydiveCoordinator.releasePendingInputs(tracker, state: .working, strict: true))
            XCTAssertTrue(SkydiveCoordinator.releasePendingInputs(tracker, state: .working, strict: true))
            XCTAssertEqual(released, [failedCode])
        }
    }

    func testBindingCheckMayFinishAfterDeadlineAndStillPairsKeyUp() {
        let tracker = ModifierTracker()
        let executor = executor(tracker: tracker)
        let owner = ModifierTracker.HoldOwner(mode: .drive, bundle: nil, batch: nil)
        var checks = 0
        var events: [Bool] = []
        let result = executor.performTimedKeyHold(
            key: "space", code: CGKeyCode(kVK_Space), flags: [], targetPID: nil,
            generation: executor.currentCancellationGeneration(), holdEpoch: executor.currentHoldEpoch(),
            interruption: executor.currentInterruptionRevision(), durationMs: 10,
            owner: owner, requireFrontmost: false,
            canDeliver: {
                checks += 1
                if checks == 2 { Thread.sleep(forTimeInterval: 0.025) }
                return true
            },
            post: { _, down, _, _ in events.append(down); return true }
        )
        XCTAssertTrue(result.ok)
        XCTAssertEqual(result.observed["timed_release"], "space")
        XCTAssertEqual(events, [true, false])
        XCTAssertTrue(tracker.snapshotAIHeldKeys().isEmpty)
    }

    func testInterruptionImmediatelyPairsKeyUpAndReportsUnknownEffect() {
        let executor = executor()
        let generation = executor.currentCancellationGeneration()
        let owner = ModifierTracker.HoldOwner(mode: .drive, bundle: nil, batch: nil)
        var upCount = 0
        let result = executor.performTimedKeyHold(
            key: "a", code: CGKeyCode(kVK_ANSI_A), flags: [], targetPID: nil,
            generation: generation, holdEpoch: executor.currentHoldEpoch(),
            interruption: executor.currentInterruptionRevision(), durationMs: 500,
            owner: owner, requireFrontmost: false, canDeliver: { true },
            post: { _, down, _, _ in
                if down { executor.recordInterruption() } else { upCount += 1 }
                return true
            }
        )
        XCTAssertFalse(result.ok)
        XCTAssertEqual(result.code, .effectUnknown)
        XCTAssertEqual(upCount, 1)
    }

    func testEmergencyReleaseRaceDoesNotSendSecondKeyUp() {
        let lock = NSLock()
        let released = DispatchSemaphore(value: 0)
        var observedUps = 0
        let tracker = ModifierTracker(releasePermission: { true }) { _, _ in }
        let executor = executor(tracker: tracker)
        let generation = executor.currentCancellationGeneration()
        let owner = ModifierTracker.HoldOwner(mode: .drive, bundle: nil, batch: nil)
        let result = executor.performTimedKeyHold(
            key: "a", code: CGKeyCode(kVK_ANSI_A), flags: [], targetPID: nil,
            generation: generation, holdEpoch: executor.currentHoldEpoch(),
            interruption: executor.currentInterruptionRevision(), durationMs: 40,
            owner: owner, requireFrontmost: false, canDeliver: { true },
            post: { _, _, _, _ in
                if tracker.snapshotAIHeldKeys().contains("a") {
                    DispatchQueue.global().asyncAfter(deadline: .now() + .milliseconds(5)) {
                        _ = tracker.releaseAIHeldOnly(postEvents: false) { kind, _ in
                            if kind == "keyUp:key:a" {
                                lock.lock(); observedUps += 1; lock.unlock()
                                released.signal()
                            }
                        }
                    }
                }
                return true
            }
        )
        XCTAssertFalse(result.ok)
        XCTAssertEqual(result.code, .effectUnknown)
        XCTAssertEqual(released.wait(timeout: .now() + .seconds(1)), .success)
        lock.lock(); let count = observedUps; lock.unlock()
        XCTAssertEqual(count, 1)
    }
}
