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
        let released = DispatchSemaphore(value: 0)
        var awaitingRelease = false
        let tracker = ModifierTracker(releasePermission: { true }) { _, _ in }
        let executor = executor(tracker: tracker)
        let generation = executor.currentCancellationGeneration()
        let owner = ModifierTracker.HoldOwner(mode: .drive, bundle: nil, batch: nil)
        let result = executor.performTimedKeyHold(
            key: "a", code: CGKeyCode(kVK_ANSI_A), flags: [], targetPID: nil,
            generation: generation, holdEpoch: executor.currentHoldEpoch(),
            interruption: executor.currentInterruptionRevision(), durationMs: 40,
            owner: owner, requireFrontmost: false,
            canDeliver: {
                // Key-down posts under the tracker lock. Wait at the next binding
                // check so the emergency release can acquire it before timed key-up.
                if awaitingRelease {
                    awaitingRelease = false
                    XCTAssertEqual(released.wait(timeout: .now() + .seconds(2)), .success)
                }
                return true
            },
            post: { _, down, _, _ in
                guard down else {
                    XCTFail("Timed key-up duplicated the emergency release")
                    return false
                }
                awaitingRelease = true
                DispatchQueue.global().async {
                    var events: [String] = []
                    tracker.releaseAIHeldOnly(postEvents: false) { kind, _ in events.append(kind) }
                    XCTAssertEqual(events, ["keyUp:key:a"])
                    released.signal()
                }
                return true
            }
        )
        XCTAssertFalse(result.ok)
        XCTAssertEqual(result.code, .effectUnknown)
        XCTAssertTrue(tracker.snapshotAIHeldKeys().isEmpty)
    }
}
