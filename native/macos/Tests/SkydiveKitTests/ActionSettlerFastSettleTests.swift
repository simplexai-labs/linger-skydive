import Foundation
import XCTest
@testable import SkydiveKit

final class ActionSettlerFastSettleTests: XCTestCase {
    func testOnlyTheLastMenuTransitionOnTheTargetCountsAsOpen() {
        var machine = ActionSettlerStateMachine(
            baselineGrid: [50], targetPID: 88, startedAtMs: 1_000, timeoutMs: 180, requiredStableFrames: 2
        )
        machine.recordAXEvent(ObservedAXEvent(pid: 88, kind: .menuOpened, timestampMs: 1_010))
        machine.recordAXEvent(ObservedAXEvent(pid: 89, kind: .menuClosed, timestampMs: 1_020))
        XCTAssertTrue(machine.observedMenuOpened)
        machine.recordAXEvent(ObservedAXEvent(pid: 88, kind: .menuClosed, timestampMs: 1_030))
        XCTAssertFalse(machine.observedMenuOpened)
        XCTAssertTrue(machine.verifiedActionEffect)
        machine.recordAXEvent(ObservedAXEvent(pid: 88, kind: .menuOpened, timestampMs: 1_040))
        XCTAssertTrue(machine.observedMenuOpened)
    }

    func testSinglePostActionFrameWithBaselineChangeFastSettlesWithout180msOr380msTimeout() {
        let baseline = [UInt8](repeating: 32, count: 64)
        var changed = baseline
        changed[0] = 200
        changed[1] = 200

        var machine = ActionSettlerStateMachine(
            baselineGrid: baseline,
            targetPID: 42,
            startedAtMs: 1_000.0,
            timeoutMs: 380.0,
            requiredStableFrames: 2
        )

        // Post-action +35ms frame detects baseline change (stableCount = 1).
        XCTAssertEqual(machine.ingestFrame(grid: changed, frameSeq: 2, nowMs: 1_035.0), .pending)
        XCTAssertTrue(machine.sawBaselineChange)
        XCTAssertTrue(machine.canFastSettleOnSingleFrame)
        XCTAssertEqual(machine.fastSettleDeadlineMs, 1_080.0)

        // Before quiet window expires, still allows a second SCStream frame to arrive.
        XCTAssertEqual(machine.checkTimeout(nowMs: 1_060.0), .pending)

        // SCStream delivers no subsequent frame (static UI) -> fast-settles at 1_080ms (80ms << 380ms).
        XCTAssertEqual(
            machine.checkTimeout(nowMs: 1_080.0),
            .settled(reason: .framesStable, settledFrameSeq: 2, settleMs: 80.0)
        )
    }

    func testSinglePostActionFrameWithRelevantAXEventFastSettlesEvenWhenPixelsMatchBaseline() {
        let baseline = [UInt8](repeating: 50, count: 64)

        // Case A: default 2-frame config fast-settles after quiet window when AX event fired and UI is static.
        var machine = ActionSettlerStateMachine(
            baselineGrid: baseline,
            targetPID: 88,
            startedAtMs: 2_000.0,
            timeoutMs: 180.0,
            requiredStableFrames: 2
        )
        machine.recordAXEvent(ObservedAXEvent(pid: 88, kind: .focusChanged, timestampMs: 2_015.0))
        XCTAssertEqual(machine.ingestFrame(grid: baseline, frameSeq: 10, nowMs: 2_035.0), .pending)
        XCTAssertTrue(machine.canFastSettleOnSingleFrame)
        XCTAssertEqual(machine.checkTimeout(nowMs: 2_080.0), .settled(reason: .axAndFrames, settledFrameSeq: 10, settleMs: 80.0))

        // Case B: explicit 1-frame requiredStableFrames settles immediately on Frame 1 when AX event fired.
        var oneFrame = ActionSettlerStateMachine(
            baselineGrid: baseline,
            targetPID: 88,
            startedAtMs: 3_000.0,
            timeoutMs: 180.0,
            requiredStableFrames: 1
        )
        oneFrame.recordAXEvent(ObservedAXEvent(pid: 88, kind: .valueChanged, timestampMs: 3_010.0))
        XCTAssertEqual(
            oneFrame.ingestFrame(grid: baseline, frameSeq: 20, nowMs: 3_035.0),
            .settled(reason: .axAndFrames, settledFrameSeq: 20, settleMs: 35.0)
        )
    }

    func testQuietWithoutEffectAndWebLoadHoldAreNeverBypassedByFastSettle() {
        let baseline = [UInt8](repeating: 90, count: 64)
        var changed = baseline
        changed[5] = 220

        // 1. quiet != success: unchanged pixels + zero AX events MUST time out, never fast-settle.
        var silent = ActionSettlerStateMachine(
            baselineGrid: baseline,
            targetPID: 77,
            startedAtMs: 1_000.0,
            timeoutMs: 180.0,
            requiredStableFrames: 2
        )
        XCTAssertEqual(silent.ingestFrame(grid: baseline, frameSeq: 2, nowMs: 1_035.0), .pending)
        XCTAssertFalse(silent.verifiedActionEffect)
        XCTAssertFalse(silent.canFastSettleOnSingleFrame)
        XCTAssertNil(silent.fastSettleDeadlineMs)
        XCTAssertEqual(silent.checkTimeout(nowMs: 1_080.0), .pending)
        XCTAssertEqual(silent.checkTimeout(nowMs: 1_180.0), .timedOut(elapsed: 180.0))

        // 2. Web-load hold: while isWebLoading is true, fast-settle MUST remain disabled.
        var webHold = ActionSettlerStateMachine(
            baselineGrid: baseline,
            targetPID: 77,
            startedAtMs: 2_000.0,
            timeoutMs: 380.0,
            requiredStableFrames: 2
        )
        webHold.setWebLoading(true)
        webHold.recordAXEvent(ObservedAXEvent(pid: 77, kind: .focusChanged, timestampMs: 2_015.0))
        XCTAssertEqual(webHold.ingestFrame(grid: changed, frameSeq: 3, nowMs: 2_035.0), .pending)
        XCTAssertFalse(webHold.canFastSettleOnSingleFrame)
        XCTAssertNil(webHold.fastSettleDeadlineMs)
        XCTAssertEqual(webHold.checkTimeout(nowMs: 2_120.0), .pending)

        webHold.setWebLoading(false)
        XCTAssertEqual(webHold.ingestFrame(grid: changed, frameSeq: 4, nowMs: 2_150.0), .pending)
        XCTAssertTrue(webHold.sawBaselineChange)
        XCTAssertTrue(webHold.canFastSettleOnSingleFrame)
        XCTAssertEqual(
            webHold.checkTimeout(nowMs: 2_195.0),
            .settled(reason: .axAndFrames, settledFrameSeq: 4, settleMs: 195.0)
        )
    }

    func testActionReceiptWaiterFastSettlesStaticUIWellBefore380msCeiling() {
        let baseline = [UInt8](repeating: 20, count: 64)
        var changed = baseline
        changed[10] = 240

        let start = SkydiveProtocolConstants.monotonicNowMs()
        let timeoutMs = 800.0
        var arm = PreArmedActionSettler(
            cmdId: "fast-settle-waiter",
            cancelGeneration: 1,
            preActionFrameSeq: 5,
            baselineGrid: baseline,
            targetPID: 91,
            armedAtMs: start,
            timeoutMs: timeoutMs
        )
        arm.markExecutionCompleted(at: start)
        let waiter = ActionReceiptWaiter(frameGen: 2, settler: arm)

        // Deliver only a single +35ms frame on a high-QoS queue (static UI; SCStream emits no second frame).
        let publishLock = NSLock()
        var publishedAtMs: Double = start
        DispatchQueue(label: "com.heylinger.skydive.tests.fast-settle", qos: .userInteractive)
            .asyncAfter(deadline: .now() + .milliseconds(35)) {
                let now = SkydiveProtocolConstants.monotonicNowMs()
                publishLock.lock()
                publishedAtMs = now
                publishLock.unlock()
                _ = waiter.publish(
                    grid: changed,
                    seq: 6,
                    generation: 2,
                    capturedAt: now
                )
            }

        let decision = waiter.wait()
        let finishedAtMs = SkydiveProtocolConstants.monotonicNowMs()
        let wallElapsed = finishedAtMs - start
        publishLock.lock()
        let postPublishElapsed = finishedAtMs - publishedAtMs
        publishLock.unlock()
        guard case .settled(let reason, let settledSeq, _) = decision else {
            return XCTFail("Expected fast settle on static UI, got \(decision)")
        }
        XCTAssertEqual(reason, .framesStable)
        XCTAssertEqual(settledSeq, 6)
        XCTAssertLessThan(postPublishElapsed, 250.0, "Waiter must fast-settle shortly after single post-action frame")
        XCTAssertLessThan(wallElapsed, timeoutMs - 200.0, "Waiter must fast-settle well before full timeout ceiling")

        let post = waiter.enrich(nil, decision: decision)
        XCTAssertEqual(post.settledFrameSeq, 6)
        XCTAssertEqual(post.settleReason, SettleReason.framesStable.rawValue)
        XCTAssertNotNil(post.settleMs)
    }
}
