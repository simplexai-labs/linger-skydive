import CoreGraphics
import Foundation
import XCTest
@testable import SkydiveKit

final class LocalVisualTrackerTests: XCTestCase {
    private static let gridW = 320
    private static let gridH = 180
    private static let displayRect = CGRect(x: 0, y: 0, width: 1280, height: 720) // 4x grid scale

    /// Draws a high-contrast textured sprite centered at `(gridX, gridY)` on a dark canvas.
    private func makeScene(
        spriteX: Int?,
        spriteY: Int?,
        bgShiftX: Int = 0
    ) -> [UInt8] {
        var buf = [UInt8](repeating: 24, count: Self.gridW * Self.gridH)
        // Subtle background grid markers to test resilience to background motion.
        for y in stride(from: 20, to: Self.gridH - 10, by: 28) {
            for x in stride(from: 20, to: Self.gridW - 10, by: 36) {
                let bx = x + bgShiftX
                if bx >= 2 && bx < Self.gridW - 2 {
                    buf[y * Self.gridW + bx] = 56
                    buf[y * Self.gridW + bx + 1] = 56
                }
            }
        }
        if let sx = spriteX, let sy = spriteY {
            // Distinctive asymmetric 13x13 textured sprite.
            for dy in -6...6 {
                let py = sy + dy
                guard py >= 0, py < Self.gridH else { continue }
                for dx in -6...6 {
                    let px = sx + dx
                    guard px >= 0, px < Self.gridW else { continue }
                    let val: UInt8
                    if abs(dx) == 6 || abs(dy) == 6 {
                        val = 235
                    } else if dx < 0 && dy < 0 {
                        val = 215
                    } else if dx >= 0 && dy >= 0 {
                        val = 90
                    } else {
                        val = 175
                    }
                    buf[py * Self.gridW + px] = val
                }
            }
        }
        return buf
    }

    private func makeFrame(
        localSeq: UInt64,
        publishedSeq: UInt64?,
        monoMs: Double,
        spriteX: Int?,
        spriteY: Int?,
        globalDx: Double = 0,
        globalConf: Double = 0
    ) -> LocalVisualFrame {
        LocalVisualFrame(
            localSeq: localSeq,
            publishedSeq: publishedSeq,
            frameGen: 1,
            displayID: 1,
            displayRect: Self.displayRect,
            scale: 2.0,
            captureMonotonicMs: monoMs,
            width: Self.gridW,
            height: Self.gridH,
            gray: makeScene(spriteX: spriteX, spriteY: spriteY),
            globalMotionDx: globalDx,
            globalMotionDy: 0,
            globalMotionConfidence: globalConf
        )
    }

    func testBacktrackTracksMovingTargetWithinBudgetAndAppliesLeadCompensation() {
        // Sprite moves right at +4 grid px per 50ms (= +16 display px / 50ms = 320 pt/s):
        // F0: gridX=80 (320 pt) -> F1: 84 -> F2: 88 -> F3: 92 -> F4 (F_now): 96 (384 pt)
        let frames = (0..<5).map { i in
            makeFrame(
                localSeq: UInt64(i + 1),
                publishedSeq: i == 0 ? 10 : nil,
                monoMs: Double(1000 + i * 50),
                spriteX: 80 + i * 4,
                spriteY: 90
            )
        }
        let spec = VisualPrimitiveSpec(
            operation: "trigger_once",
            condition: "cross_x",
            anchor: VisualPrimitiveAnchor(x: 320, y: 360),
            threshold: 392, // 8pt ahead of 384pt -> within 35ms lead at 320pt/s (11.2pt lead)
            direction: "increasing",
            referenceFrameSeq: 10,
            timeoutMs: 1500,
            key: "space"
        )
        let tracker = TemplateLocalTargetTracker()
        let result = VisualPrimitiveEvaluator.runBacktrack(spec: spec, frames: frames, tracker: tracker)
        XCTAssertEqual(result.status, .ready)
        XCTAssertEqual(result.framesProcessed, 5)
        XCTAssertLessThanOrEqual(result.backtrackMs, 30.0)
        XCTAssertNotNil(result.latestSample)
        XCTAssertEqual(result.latestSample?.state, .tracking)
        XCTAssertLessThanOrEqual(abs((result.latestSample?.globalPoint.x ?? 0) - 384.0), 4.0)
        XCTAssertTrue(result.conditionMetAtNow)
        XCTAssertGreaterThan(result.leadCompensationMs, 0)
        XCTAssertLessThanOrEqual(result.leadCompensationMs, 80.0)
    }

    func testBacktrackReportsMissedHistoricalAndNeverFiresRetroactively() {
        // Target already crossed threshold x=350 on F2 (x=352) and kept moving to x=384 by F_now.
        let frames = (0..<5).map { i in
            makeFrame(
                localSeq: UInt64(i + 1),
                publishedSeq: i == 0 ? 20 : nil,
                monoMs: Double(2000 + i * 50),
                spriteX: 80 + i * 4,
                spriteY: 90
            )
        }
        let spec = VisualPrimitiveSpec(
            operation: "trigger_once",
            condition: "cross_x",
            anchor: VisualPrimitiveAnchor(x: 320, y: 360),
            threshold: 350,
            direction: "increasing",
            referenceFrameSeq: 20,
            timeoutMs: 1500,
            key: "space"
        )
        let tracker = TemplateLocalTargetTracker()
        let result = VisualPrimitiveEvaluator.runBacktrack(spec: spec, frames: frames, tracker: tracker)
        XCTAssertEqual(result.status, .missedHistorical)
        XCTAssertFalse(result.conditionMetAtNow)
    }

    func testOcclusionTransitionsToLostImmediately() {
        let f0 = makeFrame(localSeq: 1, publishedSeq: 30, monoMs: 3000, spriteX: 100, spriteY: 90)
        let f1 = makeFrame(localSeq: 2, publishedSeq: nil, monoMs: 3050, spriteX: 104, spriteY: 90)
        let fOccluded = makeFrame(localSeq: 3, publishedSeq: nil, monoMs: 3100, spriteX: nil, spriteY: nil)

        let tracker = TemplateLocalTargetTracker()
        XCTAssertTrue(tracker.initialize(on: f0, globalAnchor: CGPoint(x: 400, y: 360), globalBbox: nil))
        XCTAssertEqual(tracker.update(with: f1).state, .tracking)
        let lostSample = tracker.update(with: fOccluded)
        XCTAssertEqual(lostSample.state, .lost)
        XCTAssertEqual(tracker.state, .lost)
    }

    func testEnterConditionTriggersWhenTargetEntersRegion() {
        let f0 = makeFrame(localSeq: 1, publishedSeq: 40, monoMs: 4000, spriteX: 60, spriteY: 90)
        let f1 = makeFrame(localSeq: 2, publishedSeq: nil, monoMs: 4050, spriteX: 70, spriteY: 90)
        let f2 = makeFrame(localSeq: 3, publishedSeq: nil, monoMs: 4100, spriteX: 80, spriteY: 90)

        let spec = VisualPrimitiveSpec(
            operation: "hold_until",
            condition: "enter",
            anchor: VisualPrimitiveAnchor(x: 240, y: 360),
            region: [300, 320, 60, 80], // grid x in [75..90], y in [80..100]
            referenceFrameSeq: 40,
            timeoutMs: 1500,
            key: "right"
        )
        let tracker = TemplateLocalTargetTracker()
        XCTAssertTrue(tracker.initialize(on: f0, globalAnchor: CGPoint(x: 240, y: 360), globalBbox: nil))
        let s1 = tracker.update(with: f1)
        XCTAssertFalse(VisualPrimitiveEvaluator.evaluateCondition(spec: spec, current: s1, previous: nil, allowLeadCompensation: false).satisfied)
        let s2 = tracker.update(with: f2)
        XCTAssertTrue(VisualPrimitiveEvaluator.evaluateCondition(spec: spec, current: s2, previous: s1, allowLeadCompensation: true).satisfied)
    }

    func testDenseBacktrackAndOddPixelTwinPeakPrecisionStayWellUnderBudget() {
        // 15-frame backtrack (~750ms at 20 FPS) must finish comfortably within the 30ms budget
        // even in Debug builds, while tracking odd-pixel shifts without stride-2 aliasing.
        let frames = (0..<15).map { i in
            makeFrame(
                localSeq: UInt64(i + 1),
                publishedSeq: i == 0 ? 50 : nil,
                monoMs: Double(5000 + i * 50),
                spriteX: 40 + i * 3,
                spriteY: 90 + (i % 2)
            )
        }
        let spec = VisualPrimitiveSpec(
            operation: "trigger_once",
            condition: "cross_x",
            anchor: VisualPrimitiveAnchor(x: 160, y: 360),
            threshold: 800,
            direction: "increasing",
            referenceFrameSeq: 50,
            timeoutMs: 1500,
            key: "space"
        )
        let tracker = TemplateLocalTargetTracker()
        let result = VisualPrimitiveEvaluator.runBacktrack(spec: spec, frames: frames, tracker: tracker)
        XCTAssertEqual(result.status, .ready)
        XCTAssertEqual(result.framesProcessed, 15)
        XCTAssertLessThanOrEqual(result.backtrackMs, 30.0)
        XCTAssertEqual(result.latestSample?.gridPoint, CGPoint(x: 40 + 14 * 3, y: 90))

        // Competing distant twin peak must be detected at full 1px resolution, and flat bright
        // occlusion must fail closed to `.lost` with zero confidence.
        let f0 = makeFrame(localSeq: 1, publishedSeq: 60, monoMs: 6000, spriteX: 100, spriteY: 90)
        var twinGray = makeScene(spriteX: 103, spriteY: 91)
        let twinOverlay = makeScene(spriteX: 115, spriteY: 91)
        for i in 0..<twinGray.count where twinOverlay[i] > 56 {
            twinGray[i] = twinOverlay[i]
        }
        let fTwin = LocalVisualFrame(
            localSeq: 2,
            publishedSeq: nil,
            frameGen: 1,
            displayID: 1,
            displayRect: Self.displayRect,
            scale: 2.0,
            captureMonotonicMs: 6050,
            width: Self.gridW,
            height: Self.gridH,
            gray: twinGray
        )
        let flat255 = LocalVisualFrame(
            localSeq: 3,
            publishedSeq: nil,
            frameGen: 1,
            displayID: 1,
            displayRect: Self.displayRect,
            scale: 2.0,
            captureMonotonicMs: 6100,
            width: Self.gridW,
            height: Self.gridH,
            gray: [UInt8](repeating: 255, count: Self.gridW * Self.gridH)
        )
        let twinTracker = TemplateLocalTargetTracker()
        XCTAssertTrue(twinTracker.initialize(on: f0, globalAnchor: CGPoint(x: 400, y: 360), globalBbox: nil))
        let twinSample = twinTracker.update(with: fTwin)
        XCTAssertGreaterThan(twinSample.confidence, 0.98)
        XCTAssertGreaterThan(twinSample.secondPeakConfidence, 0.95)
        XCTAssertEqual(twinSample.state, .uncertain)
        let flatSample = twinTracker.update(with: flat255)
        XCTAssertEqual(flatSample.state, .lost)
        XCTAssertEqual(flatSample.confidence, 0.0)
    }

    func testNativeGuardianCoversVisualPrimitiveKeys() {
        func makeVisualCmd(_ verb: String, key: String) -> ComputerCommand {
            ComputerCommand(
                line: "\(verb) \(key)",
                verb: verb,
                args: [],
                visualPrimitive: VisualPrimitiveSpec(
                    operation: verb,
                    condition: "cross_x",
                    anchor: VisualPrimitiveAnchor(x: 100, y: 100),
                    threshold: 200,
                    direction: "increasing",
                    referenceFrameSeq: 1,
                    timeoutMs: 1000,
                    key: key
                )
            )
        }

        // Activation keys must be detected so blocksUnapprovedInput applies on focused buttons.
        XCTAssertNotNil(NativeGuardian.activationKey(makeVisualCmd("trigger_once", key: "return")))
        XCTAssertNotNil(NativeGuardian.activationKey(makeVisualCmd("trigger_once", key: "space")))
        XCTAssertNotNil(NativeGuardian.activationKey(makeVisualCmd("hold_until", key: "enter")))
        XCTAssertNil(NativeGuardian.activationKey(makeVisualCmd("hold_until", key: "right")))

        // Destructive delete keys must trigger delete/approval gates and never get plain-delete exemption.
        let triggerDel = makeVisualCmd("trigger_once", key: "delete")
        let holdBackspace = makeVisualCmd("hold_until", key: "backspace")
        XCTAssertTrue(NativeGuardian.isDeleteKey(triggerDel))
        XCTAssertTrue(NativeGuardian.isDeleteKey(holdBackspace))
        XCTAssertFalse(NativeGuardian.isPlainDelete(triggerDel, held: []))
        XCTAssertTrue(NativeGuardian.requiresApproval(triggerDel, bundle: "com.apple.mail", held: []))
        XCTAssertTrue(NativeGuardian.requiresApproval(triggerDel, bundle: "com.apple.finder", held: []))
        XCTAssertTrue(NativeGuardian.requiresApproval(makeVisualCmd("trigger_once", key: "return"), bundle: nil, held: ["cmd"]))

        // Mail editor protection applies to single-character visual primitive keys too.
        XCTAssertTrue(NativeGuardian.requiresMailEditor(makeVisualCmd("trigger_once", key: "a"), held: []))
        XCTAssertFalse(NativeGuardian.requiresMailEditor(makeVisualCmd("hold_until", key: "right"), held: []))
    }

    private final class MockVisualContext: VisualPrimitiveContext {
        let visualBuffer: LocalVisualRingBuffer?
        var supported = true
        var axTrusted = true
        var cancelAfterSleep = false
        private var didSleep = false
        var stillBoundResult = true
        var events: [String] = []

        init(visualBuffer: LocalVisualRingBuffer?) {
            self.visualBuffer = visualBuffer
        }

        func isSupported() -> Bool { supported }
        func isAXTrusted() -> Bool { axTrusted }
        func resolveHoldKeyStroke(_ rawKey: String) -> ResolvedKeyStroke? {
            ["space", "up", "down", "left", "right", "a", "d", "w", "s"].contains(rawKey.lowercased())
                ? ResolvedKeyStroke(code: 49, flags: [])
                : nil
        }
        func resolveTriggerKeyStroke(_ rawKey: String) -> ResolvedKeyStroke? {
            ResolvedKeyStroke(code: 49, flags: [])
        }
        func waitForClickQuiet() -> Bool { true }
        func waitForKeyboardQuiet() -> Bool { true }
        func isCancelled() -> Bool { cancelAfterSleep && didSleep }
        func isFrontmostValidAndBound() -> Bool { true }
        func isFrontmostProtected() -> Bool { false }
        func stillBound(clickPoint: CGPoint?, canDeliver: () -> Bool, mayDeliver: (CGPoint?) -> Bool) -> Bool {
            stillBoundResult
        }
        func setLocalControlBoost(_ active: Bool) { events.append(active ? "boost:on" : "boost:off") }
        func pressKeyDown(name: String, stroke: ResolvedKeyStroke, permitLive: () -> Bool) -> Bool {
            events.append("down:\(name)")
            return true
        }
        func releaseKeyUp(name: String, stroke: ResolvedKeyStroke) -> Bool {
            events.append("up:\(name)")
            return true
        }
        func sleepInterruptible(_ duration: TimeInterval) -> Bool {
            events.append("sleep")
            if cancelAfterSleep {
                didSleep = true
                return false
            }
            return true
        }
        func performClick(
            at point: CGPoint,
            mayDeliver: (CGPoint?) -> Bool,
            permitLive: () -> Bool,
            validate: () -> Bool
        ) -> CommandExecutionOutcome {
            events.append("click:\(Int(point.x)),\(Int(point.y))")
            return CommandExecutionOutcome(ok: true, lastPointerPoint: point)
        }
        func makeTracker() -> LocalTargetTracker { TemplateLocalTargetTracker() }
    }

    func testVisualPrimitiveRunnerSafetyGatesBoostLifecycleAndInterruptedHold() {
        let buffer = LocalVisualRingBuffer()
        let f0 = makeFrame(localSeq: 1, publishedSeq: 70, monoMs: 7000, spriteX: 80, spriteY: 90)
        _ = buffer.append(
            gray: f0.gray,
            width: f0.width,
            height: f0.height,
            displayID: f0.displayID,
            displayRect: f0.displayRect,
            scale: f0.scale,
            frameGen: f0.frameGen,
            captureMonotonicMs: f0.captureMonotonicMs,
            publishedSeq: f0.publishedSeq
        )

        // 1) Out-of-display anchor fails closed instead of clamping to the screen edge.
        XCTAssertNil(TemplateLocalTargetTracker.globalToGrid(point: CGPoint(x: -50, y: 100), in: f0))
        XCTAssertNil(TemplateLocalTargetTracker.globalToGrid(point: CGPoint(x: 1500, y: 100), in: f0))

        // 2) Unsupported capability gate blocks before touching boost or input.
        let triggerCmd = ComputerCommand(
            line: "trigger_once space",
            verb: "trigger_once",
            args: [],
            visualPrimitive: VisualPrimitiveSpec(
                operation: "trigger_once",
                condition: "cross_x",
                anchor: VisualPrimitiveAnchor(x: 320, y: 360),
                threshold: 300, // already satisfied at F_now=320
                direction: "increasing",
                referenceFrameSeq: 70,
                timeoutMs: 1000,
                key: "space"
            )
        )
        let deniedCtx = MockVisualContext(visualBuffer: buffer)
        deniedCtx.supported = false
        let denied = VisualPrimitiveRunner.run(
            verb: "trigger_once", cmd: triggerCmd, mode: .drive, context: deniedCtx,
            canDeliver: { true }, mayDeliver: { _ in true }, permitLive: { true }
        )
        XCTAssertFalse(denied.ok)
        XCTAssertEqual(denied.error, "unsupported_visual_primitive")
        XCTAssertEqual(deniedCtx.events, [])

        // 3) Invalid condition spec (enter missing region) and non-whitelisted hold key fail closed upfront.
        let invalidCondCmd = ComputerCommand(
            line: "hold_until d",
            verb: "hold_until",
            args: [],
            visualPrimitive: VisualPrimitiveSpec(
                operation: "hold_until",
                condition: "enter",
                anchor: VisualPrimitiveAnchor(x: 320, y: 360),
                region: nil,
                referenceFrameSeq: 70,
                timeoutMs: 1000,
                key: "d"
            )
        )
        let badCondCtx = MockVisualContext(visualBuffer: buffer)
        let badCond = VisualPrimitiveRunner.run(
            verb: "hold_until", cmd: invalidCondCmd, mode: .drive, context: badCondCtx,
            canDeliver: { true }, mayDeliver: { _ in true }, permitLive: { true }
        )
        XCTAssertFalse(badCond.ok)
        XCTAssertEqual(badCond.error, "invalid_visual_primitive")
        XCTAssertEqual(badCondCtx.events, [])

        let badHoldKeyCmd = ComputerCommand(
            line: "hold_until delete",
            verb: "hold_until",
            args: [],
            visualPrimitive: VisualPrimitiveSpec(
                operation: "hold_until",
                condition: "cross_x",
                anchor: VisualPrimitiveAnchor(x: 320, y: 360),
                threshold: 500,
                direction: "increasing",
                referenceFrameSeq: 70,
                timeoutMs: 1000,
                key: "delete"
            )
        )
        let badKeyCtx = MockVisualContext(visualBuffer: buffer)
        let badKey = VisualPrimitiveRunner.run(
            verb: "hold_until", cmd: badHoldKeyCmd, mode: .drive, context: badKeyCtx,
            canDeliver: { true }, mayDeliver: { _ in true }, permitLive: { true }
        )
        XCTAssertFalse(badKey.ok)
        XCTAssertEqual(badKey.error, "unsupported_hold_key")
        XCTAssertEqual(badKeyCtx.events, [])

        // 4) Immediate F_now hit fires interruptible press/sleep/release WITHOUT spinning up 20 FPS boost.
        let immediateCtx = MockVisualContext(visualBuffer: buffer)
        let ok = VisualPrimitiveRunner.run(
            verb: "trigger_once", cmd: triggerCmd, mode: .drive, context: immediateCtx,
            canDeliver: { true }, mayDeliver: { _ in true }, permitLive: { true }
        )
        XCTAssertTrue(ok.ok)
        XCTAssertEqual(ok.visualOutcome?.status, "triggered")
        XCTAssertEqual(immediateCtx.events, ["down:space", "sleep", "up:space"])

        // 5) Interrupted hold_until after keyDown returns .error/.effectUnknown, pairs key-up, and disables boost.
        let holdCmd = ComputerCommand(
            line: "hold_until d",
            verb: "hold_until",
            args: [],
            visualPrimitive: VisualPrimitiveSpec(
                operation: "hold_until",
                condition: "cross_x",
                anchor: VisualPrimitiveAnchor(x: 320, y: 360),
                threshold: 600,
                direction: "increasing",
                referenceFrameSeq: 70,
                timeoutMs: 1000,
                key: "d"
            )
        )
        let interruptedCtx = MockVisualContext(visualBuffer: buffer)
        interruptedCtx.cancelAfterSleep = true
        let interrupted = VisualPrimitiveRunner.run(
            verb: "hold_until", cmd: holdCmd, mode: .drive, context: interruptedCtx,
            canDeliver: { true }, mayDeliver: { _ in true }, permitLive: { true }
        )
        XCTAssertFalse(interrupted.ok)
        XCTAssertEqual(interrupted.status, .error)
        XCTAssertEqual(interrupted.code, .effectUnknown)
        XCTAssertEqual(interrupted.visualOutcome?.status, "cancelled")
        XCTAssertEqual(interruptedCtx.events, ["boost:on", "down:d", "sleep", "up:d", "boost:off"])

        // 6) Both visual primitive verbs count as physical HID so human takeover stays armed in drive mode.
        let hidPayload = ComputerCommandsPayload(
            cmdId: "hid-1", mode: .drive, frameSeq: 70, frameGen: 1,
            cmds: [holdCmd]
        )
        XCTAssertTrue(hidPayload.usesPhysicalHID)
    }

    func testTwoTargetRelativeGapXTriggersAsObjectsCloseAndCancelsScroll() {
        let frames = (0..<5).map { i -> LocalVisualFrame in
            var buf = makeScene(spriteX: 80, spriteY: 90, bgShiftX: -i * 6)
            let bx = 160 - i * 15
            for dy in -6...6 {
                let py = 90 + dy
                for dx in -6...6 {
                    let px = bx + dx
                    guard px >= 0, px < Self.gridW, py >= 0, py < Self.gridH else { continue }
                    let v: UInt8 = (dx + dy) % 2 == 0 ? 245 : 70
                    buf[py * Self.gridW + px] = v
                }
            }
            return LocalVisualFrame(
                localSeq: UInt64(i + 1),
                publishedSeq: i == 0 ? 50 : nil,
                frameGen: 1,
                displayID: 1,
                displayRect: Self.displayRect,
                scale: 2.0,
                captureMonotonicMs: Double(5000 + i * 50),
                width: Self.gridW,
                height: Self.gridH,
                gray: buf,
                globalMotionDx: -6,
                globalMotionDy: 0,
                globalMotionConfidence: 0.85
            )
        }
        let spec = VisualPrimitiveSpec(
            operation: "trigger_once",
            condition: "gap_x_lt",
            anchor: VisualPrimitiveAnchor(x: 320, y: 360),
            secondAnchor: VisualPrimitiveAnchor(x: 640, y: 360),
            threshold: 100,
            referenceFrameSeq: 50,
            timeoutMs: 2000,
            key: "up",
            holdMs: 220,
            whileHeld: "right"
        )
        let t1 = TemplateLocalTargetTracker()
        let t2 = TemplateLocalTargetTracker()
        let bt = VisualPrimitiveEvaluator.runBacktrack(spec: spec, frames: frames, tracker: t1, secondTracker: t2)
        XCTAssertEqual(bt.status, .ready)
        XCTAssertTrue(bt.conditionMetAtNow)
        XCTAssertNotNil(bt.latestSecondSample)
        XCTAssertLessThanOrEqual(abs((bt.latestSample?.globalPoint.x ?? 0) - 320), 6.0)
        XCTAssertLessThanOrEqual(abs((bt.latestSecondSample?.globalPoint.x ?? 0) - 400), 8.0)
    }

    func testRelativeConditionRejectsSeparatingAndStationaryPairsInsideThreshold() {
        let spec = VisualPrimitiveSpec(
            operation: "trigger_once",
            condition: "gap_x_lt",
            anchor: VisualPrimitiveAnchor(x: 300, y: 360),
            secondAnchor: VisualPrimitiveAnchor(x: 370, y: 360),
            threshold: 100,
            referenceFrameSeq: 60,
            timeoutMs: 1500,
            key: "space"
        )
        let prevA = VisualTrackSample(localSeq: 1, monotonicMs: 1000, globalPoint: CGPoint(x: 300, y: 360), gridPoint: CGPoint(x: 75, y: 90), velocityGlobalPerSec: .zero, confidence: 0.95, secondPeakConfidence: 0.3, state: .tracking)
        let prevB = VisualTrackSample(localSeq: 1, monotonicMs: 1000, globalPoint: CGPoint(x: 370, y: 360), gridPoint: CGPoint(x: 92.5, y: 90), velocityGlobalPerSec: .zero, confidence: 0.95, secondPeakConfidence: 0.3, state: .tracking)
        let sepB = VisualTrackSample(localSeq: 2, monotonicMs: 1050, globalPoint: CGPoint(x: 390, y: 360), gridPoint: CGPoint(x: 97.5, y: 90), velocityGlobalPerSec: CGVector(dx: 400, dy: 0), confidence: 0.95, secondPeakConfidence: 0.3, state: .tracking)
        XCTAssertFalse(VisualPrimitiveEvaluator.evaluateCondition(spec: spec, current: prevA, previous: prevA, currentSecond: sepB, previousSecond: prevB, allowLeadCompensation: true).satisfied)
        XCTAssertFalse(VisualPrimitiveEvaluator.evaluateCondition(spec: spec, current: prevA, previous: prevA, currentSecond: prevB, previousSecond: prevB, allowLeadCompensation: true).satisfied)
        let outsideB = VisualTrackSample(localSeq: 1, monotonicMs: 1000, globalPoint: CGPoint(x: 440, y: 360), gridPoint: CGPoint(x: 110, y: 90), velocityGlobalPerSec: .zero, confidence: 0.95, secondPeakConfidence: 0.3, state: .tracking)
        let insideB = VisualTrackSample(localSeq: 2, monotonicMs: 1050, globalPoint: CGPoint(x: 390, y: 360), gridPoint: CGPoint(x: 97.5, y: 90), velocityGlobalPerSec: CGVector(dx: -1000, dy: 0), confidence: 0.95, secondPeakConfidence: 0.3, state: .tracking)
        XCTAssertTrue(VisualPrimitiveEvaluator.evaluateCondition(spec: spec, current: prevA, previous: prevA, currentSecond: insideB, previousSecond: outsideB, allowLeadCompensation: true).satisfied)
    }
}
