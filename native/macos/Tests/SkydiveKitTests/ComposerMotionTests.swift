import AppKit
import Metal
import XCTest
@testable import SkydiveKit

final class ComposerMotionTests: XCTestCase {
    func testSubmitClockUsesWallTimeAndRemovesInkBeforeScaleCompletes() {
        let midway = SubmitMotion(elapsed: 0.1375)
        XCTAssertEqual(midway.blur, 1.19051, accuracy: 0.00001)
        XCTAssertEqual(midway.opacity, 0.54829, accuracy: 0.00001)
        XCTAssertEqual(SubmitMotion(elapsed: 0.225).scale, 0.96, accuracy: 0.00001)
        let end = SubmitMotion(elapsed: 0.2725)
        XCTAssertEqual(end.opacity, 0, accuracy: 0.00001)
        XCTAssertEqual(end.scale, 0.97102, accuracy: 0.00001)
        XCTAssertEqual(SubmitMotion(elapsed: 0.3625).scale, 1, accuracy: 0.00001)
    }

    @MainActor func testSubmitRendersOnlyTheVisibleViewportAndReleasesItsImage() throws {
        _ = NSApplication.shared
        let editor = ComposerEditor(frame: CGRect(x: 0, y: 0, width: 300, height: 20))
        let viewport = editor.makeViewport()
        editor.replacePrompt("输入一段文字 123")
        let view = NSView(frame: CGRect(x: 0, y: 0, width: 330, height: 60))
        view.addSubview(viewport)
        viewport.isHidden = true
        XCTAssertNil(SubmitMotion.capture(viewport))
        viewport.isHidden = false
        let image = SubmitMotion.capture(viewport)
        if NSWorkspace.shared.accessibilityDisplayShouldReduceMotion {
            XCTAssertNil(image)
            return
        }
        let layer = try XCTUnwrap(image)
        XCTAssertEqual(layer.frame, viewport.frame)
        let capsule = CALayer()
        SubmitMotion.play(layer, in: capsule, label: nil, target: CGRect(x: 12, y: 8, width: 128, height: 24))
        XCTAssertNotNil(layer.animation(forKey: "fade"))
        XCTAssertNotNil(layer.animation(forKey: "blur"))
        XCTAssertEqual(capsule.sublayers?.count, 1)
        RunLoop.main.run(until: Date().addingTimeInterval(0.4))
        XCTAssertTrue(capsule.sublayers?.isEmpty ?? true)
    }

    func testWorkingPillDelaysActivityAndAlwaysCleansUp() {
        var pill = WorkingPillState()
        pill.advance(.thinking, visible: true, now: 1)
        XCTAssertEqual(pill.phase, .blossom)
        pill.advance(.working, visible: true, now: 1.35)
        XCTAssertEqual(pill.phase, .delaying)
        XCTAssertEqual(pill.deadline, 1.85)
        pill.advance(.working, visible: true, now: 1.5)
        XCTAssertEqual(pill.deadline, 1.85)
        pill.advance(.working, visible: true, now: 1.86)
        XCTAssertEqual(pill.phase, .visible)
        pill.advance(.done, visible: true, now: 2)
        XCTAssertEqual(pill.phase, .returningToStandby)
        pill.advance(.idle, visible: true, now: 2.2)
        XCTAssertEqual(pill.phase, .returningToStandby)
        pill.advance(.idle, visible: true, now: 2.5)
        XCTAssertEqual(pill.phase, .hidden)
        pill.advance(.listening, visible: true, now: 4)
        XCTAssertEqual(pill.phase, .visible)
        pill.advance(.working, visible: false, now: 5)
        XCTAssertEqual(pill.phase, .hidden)
    }

    func testShortUpdatesKeepTheOriginalDeadlineAndPauseIsImmediate() {
        var pill = WorkingPillState()
        pill.advance(.thinking, visible: true, now: 3)
        pill.advance(.thinking, visible: true, now: 3.95)
        XCTAssertEqual(pill.deadline, 4)
        pill.advance(.working, visible: true, now: 3.99)
        XCTAssertEqual(pill.deadline, 4)
        pill.advance(.paused, visible: true, now: 3.995)
        XCTAssertEqual(pill.phase, .visible)
        XCTAssertNil(pill.deadline)
        pill.advance(.listening, visible: false, now: 5)
        pill.advance(.working, visible: true, now: 5.1)
        XCTAssertEqual(pill.phase, .delaying)
    }

    func testSnapRespectsTheOtherScreenAndDragDistance() {
        let bounds = CGRect(x: -1600, y: 100, width: 1600, height: 800)
        let frame = CGRect(x: -920, y: 820, width: 220, height: 42)
        XCTAssertEqual(ComposerMotion.snapped(frame, in: bounds), CGPoint(x: -910, y: 842))
        let end = CGPoint(x: -500, y: 102)
        XCTAssertFalse(ComposerMotion.dockSwipe(start: CGPoint(x: -550, y: 115), end: end, screen: bounds, visible: bounds))
        XCTAssertTrue(ComposerMotion.dockSwipe(start: CGPoint(x: -550, y: 363), end: end, screen: bounds, visible: bounds))
        let flight = ComposerMotion.flight(to: end, diameter: 22, from: frame, opening: true)
        let last = (flight.values?.last as? NSValue)?.caTransform3DValue
        XCTAssertTrue(last.map(CATransform3DIsIdentity) ?? false)
    }

    func testMetalCompilesOnThisDevice() throws {
        guard let device = MTLCreateSystemDefaultDevice() else { throw XCTSkip("GPU unavailable") }
        _ = try BlossomView.makePipeline(device)
    }
}
