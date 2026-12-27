import CoreGraphics
import XCTest
@testable import SkydiveKit

final class WindowGeometryTests: XCTestCase {
    // Live dual-monitor layout reproduced from Canary WHI-1993:
    // screen[0] Built-in Retina Display: frame=(0,0,1470,956), AppKit visible=(0,85,1470,838) -> Quartz visible=(0,33,1470,838)
    // screen[1] External 27Q Display:    frame=(1470,-484,2560,1440), AppKit visible=(1470,0,2560,1440) -> Quartz visible=(1470,-484,2560,1440)
    private let screen0Visible = CGRect(x: 0, y: 33, width: 1470, height: 838)
    private let screen0Frame = CGRect(x: 0, y: 0, width: 1470, height: 956)
    private let screen1Frame = CGRect(x: 1470, y: -484, width: 2560, height: 1440)
    private let screen1Visible = CGRect(x: 1470, y: -484, width: 2560, height: 1440)

    func testAppKitToQuartzVisibleRectConvertsPrimaryAndNegativeYSecondaryDisplays() {
        let q0 = WindowGeometryClamp.appKitToQuartzVisibleRect(
            visibleFrame: CGRect(x: 0, y: 85, width: 1470, height: 838),
            screenFrame: CGRect(x: 0, y: 0, width: 1470, height: 956),
            primaryHeight: 956
        )
        XCTAssertEqual(q0, CGRect(x: 0, y: 33, width: 1470, height: 838))

        let q1 = WindowGeometryClamp.appKitToQuartzVisibleRect(
            visibleFrame: CGRect(x: 1470, y: 0, width: 2560, height: 1440),
            screenFrame: CGRect(x: 1470, y: 0, width: 2560, height: 1440),
            primaryHeight: 956
        )
        XCTAssertEqual(q1, CGRect(x: 1470, y: -484, width: 2560, height: 1440))
    }

    func testScaleHalfStrictlyShrinksChromeAndNeverEnlarges() {
        let chrome = CGRect(x: 0, y: 33, width: 1470, height: 838)
        let target = WindowGeometryClamp.computeTarget(
            current: chrome,
            visible: screen0Visible,
            op: .scale(sx: 0.5, sy: 0.5)
        )
        XCTAssertTrue(target.changesSize)
        XCTAssertTrue(target.shrinks)
        XCTAssertEqual(target.rect.width, 735)
        XCTAssertEqual(target.rect.height, 419)
        XCTAssertLessThan(target.rect.width, chrome.width)
        XCTAssertLessThanOrEqual(target.rect.maxX, screen0Visible.maxX)
        XCTAssertLessThanOrEqual(target.rect.maxY, screen0Visible.maxY)
    }

    func testSnapRightClampsChromeAndCalculatorStrictlyInsideCurrentDisplayOnDualMonitor() {
        // Chrome width 820pt -> must land at x=650 (650+820=1470), NEVER x=1100 spilling onto screen[1].
        let chrome = CGRect(x: 100, y: 130, width: 820, height: 500)
        let chromeSnap = WindowGeometryClamp.computeTarget(
            current: chrome,
            visible: screen0Visible,
            op: .snap(.right)
        )
        XCTAssertFalse(chromeSnap.changesSize)
        XCTAssertEqual(chromeSnap.rect.minX, 650)
        XCTAssertEqual(chromeSnap.rect.maxX, 1470)
        XCTAssertLessThanOrEqual(chromeSnap.rect.maxX, screen0Frame.maxX)

        // Calculator width 232pt -> must land at x=1238 (1238+232=1470), NEVER x=1400 spilling onto screen[1].
        let calc = CGRect(x: 500, y: 130, width: 232, height: 320)
        let calcSnap = WindowGeometryClamp.computeTarget(
            current: calc,
            visible: screen0Visible,
            op: .snap(.right)
        )
        XCTAssertFalse(calcSnap.changesSize)
        XCTAssertEqual(calcSnap.rect.minX, 1238)
        XCTAssertEqual(calcSnap.rect.maxX, 1470)
    }

    func testReclampOriginPullsBackWhenAppEnforcesLargerMinimumWidth() {
        // Requested right-snap with 300pt width, but app enforces 500pt minimum width -> must re-clamp to x=970.
        let origin = WindowGeometryClamp.reclampOrigin(
            desiredOrigin: CGPoint(x: 1170, y: 100),
            actualSize: CGSize(width: 500, height: 400),
            visible: screen0Visible,
            op: .snap(.right)
        )
        XCTAssertEqual(origin.x, 970)
        XCTAssertEqual(origin.x + 500, screen0Visible.maxX)
    }

    func testSelectTargetDisplayPullsOverhangingWindowBackOntoActiveDisplay() {
        let displays = [
            DisplayVisibleBounds(displayID: 1, frame: screen0Frame, visible: screen0Visible),
            DisplayVisibleBounds(displayID: 2, frame: screen1Frame, visible: screen1Visible),
        ]
        // Chrome was previously pushed halfway off screen[0] onto screen[1]: x=1100, w=820.
        let overhanging = CGRect(x: 1100, y: 130, width: 820, height: 500)
        let chosen = WindowGeometryClamp.selectTargetDisplayVisibleRect(
            windowRect: overhanging,
            activeDisplayID: 1,
            displays: displays
        )
        XCTAssertEqual(chosen, screen0Visible)
        let pulledBack = WindowGeometryClamp.computeTarget(
            current: overhanging,
            visible: chosen!,
            op: .snap(.right)
        )
        XCTAssertEqual(pulledBack.rect.minX, 650)
        XCTAssertEqual(pulledBack.rect.maxX, 1470)
    }

    func testNudgeRightNeverPushesWindowOffActiveDisplay() {
        let calc = CGRect(x: 1200, y: 130, width: 232, height: 320)
        let nudged = WindowGeometryClamp.computeTarget(
            current: calc,
            visible: screen0Visible,
            op: .nudge(.right, percent: 20)
        )
        XCTAssertEqual(nudged.rect.minX, 1238)
        XCTAssertEqual(nudged.rect.maxX, 1470)
    }

    func testWindowCommandParserAndProtectedAppRejection() {
        let snap = WindowGeometryClamp.parse(args: [.string("snap"), .string("right"), .string("Google Chrome")])
        XCTAssertEqual(snap, ParsedWindowCommand(op: .snap(.right), appName: "Google Chrome"))

        let scale = WindowGeometryClamp.parse(args: [.string("scale"), .double(0.5), .double(0.5)])
        XCTAssertEqual(scale, ParsedWindowCommand(op: .scale(sx: 0.5, sy: 0.5), appName: nil))

        let nudge = WindowGeometryClamp.parse(args: [.string("nudge"), .string("right"), .int(15), .string("Calculator")])
        XCTAssertEqual(nudge, ParsedWindowCommand(op: .nudge(.right, percent: 15), appName: "Calculator"))

        let fence = DisplayFrameFence()
        _ = fence.recordFrame(displayID: 1, displayRect: screen0Frame, frameWidth: 1084, frameHeight: 704, scale: 2)
        let policy = PrivacyPolicy()
        let executor = CommandExecutor(
            privacyPolicy: policy,
            frameFence: fence,
            axBuilder: AXSnapshotBuilder(privacyPolicy: policy),
            modifierTracker: ModifierTracker(),
            inputTap: UserInputTap()
        )
        let protectedPayload = ComputerCommandsPayload(
            cmdId: "win-protected",
            mode: .drive,
            frameSeq: 1,
            frameGen: 1,
            cmds: [ComputerCommand(line: "window snap right \"System Settings\"", verb: "window", args: [.string("snap"), .string("right"), .string("System Settings")])]
        )
        let outcome = executor.execute(payload: protectedPayload)
        XCTAssertFalse(outcome.ok)
        XCTAssertEqual(outcome.error, "protected_app")
    }

    func testApplyWithOpsDisablesAXEnhancedUIAndSkipsRedundantPositionOnShrink() {
        // Reproduces real-hardware macOS Chrome bug: when AXEnhancedUserInterface is true,
        // an immediate setPosition right after setSize reverts the window size back to its
        // pre-animation dimensions.
        let displays = [
            DisplayVisibleBounds(displayID: 1, frame: screen0Frame, visible: screen0Visible),
            DisplayVisibleBounds(displayID: 2, frame: screen1Frame, visible: screen1Visible),
        ]
        var rect = CGRect(x: 60, y: 50, width: 1200, height: 730)
        var enhancedUI = true
        var enhancedTransitions: [Bool] = []
        var positionCalls = 0
        var sizeCalls = 0

        let ops = AXWindowGeometryHelper.MutationOps(
            readRect: { rect },
            setPosition: { pt in
                positionCalls += 1
                if enhancedUI {
                    // Simulate Chromium reverting size back to pre-animation dimensions
                    rect = CGRect(origin: pt, size: CGSize(width: 1200, height: 730))
                } else {
                    rect.origin = pt
                }
                return .success
            },
            setSize: { sz in
                sizeCalls += 1
                rect.size = sz
                return .success
            },
            readEnhancedUI: { enhancedUI },
            setEnhancedUI: { enabled in
                enhancedUI = enabled
                enhancedTransitions.append(enabled)
            },
            waitForSettle: { _ in }
        )

        let res = AXWindowGeometryHelper.applyWithOps(
            op: .scale(sx: 0.5, sy: 0.5),
            activeDisplayID: 1,
            displays: displays,
            ops: ops,
            canAct: { true }
        )

        XCTAssertTrue(res.ok)
        XCTAssertEqual(sizeCalls, 1)
        XCTAssertEqual(positionCalls, 0, "scale at unchanged valid origin must not emit redundant setPosition")
        XCTAssertEqual(enhancedTransitions, [false, true], "must temporarily disable and restore AXEnhancedUserInterface")
        XCTAssertTrue(enhancedUI, "AXEnhancedUserInterface must be restored after apply")
        XCTAssertEqual(rect, CGRect(x: 60, y: 50, width: 600, height: 365))
    }

    func testApplyWithOpsRightHalfWaitsAndTogglesEnhancedUIWithoutSpillingToSecondDisplay() {
        // Reproduces Test 2 real-hardware Chrome right_half spill bug (right=1735 > 1470).
        let displays = [
            DisplayVisibleBounds(displayID: 1, frame: screen0Frame, visible: screen0Visible),
            DisplayVisibleBounds(displayID: 2, frame: screen1Frame, visible: screen1Visible),
        ]
        var rect = CGRect(x: 60, y: 50, width: 1000, height: 700)
        var enhancedUI = true
        var settleWaits = 0
        var animatingResize = false

        let ops = AXWindowGeometryHelper.MutationOps(
            readRect: { rect },
            setPosition: { pt in
                if enhancedUI || animatingResize {
                    // Simulate Chromium canceling resize animation and keeping old width=1000
                    rect = CGRect(origin: pt, size: CGSize(width: 1000, height: 700))
                } else {
                    rect.origin = pt
                }
                return .success
            },
            setSize: { sz in
                if enhancedUI {
                    animatingResize = true
                }
                rect.size = sz
                return .success
            },
            readEnhancedUI: { enhancedUI },
            setEnhancedUI: { enabled in
                enhancedUI = enabled
            },
            waitForSettle: { _ in
                settleWaits += 1
                animatingResize = false
            }
        )

        let res = AXWindowGeometryHelper.applyWithOps(
            op: .snap(.rightHalf),
            activeDisplayID: 1,
            displays: displays,
            ops: ops,
            canAct: { true }
        )

        XCTAssertTrue(res.ok)
        XCTAssertTrue(enhancedUI)
        XCTAssertGreaterThanOrEqual(settleWaits, 1)
        XCTAssertEqual(rect, CGRect(x: 735, y: 33, width: 735, height: 838))
        XCTAssertLessThanOrEqual(rect.maxX, screen0Visible.maxX)
    }
}
