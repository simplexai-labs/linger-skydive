import AppKit
import XCTest
@testable import SkydiveKit

private final class TestReviewDisplay: ClickReviewDisplay, @unchecked Sendable {
    let onShow: (ClickReview) -> Void
    private(set) var hidden = false

    init(onShow: @escaping (ClickReview) -> Void) { self.onShow = onShow }
    func showReview(_ review: ClickReview) { onShow(review) }
    func hideReview(_ review: ClickReview, dismissed: @escaping @Sendable () -> Void) {
        hidden = true
        dismissed()
    }
}

final class ClickPacingTests: XCTestCase {
    func testInvalidOrDuplicateESCDoesNotMoveTheWindow() {
        let detector = EscKillswitchDetector()
        XCTAssertEqual(detector.recordEscape(at: 12, ttsSpeaking: false), .none)
        XCTAssertEqual(detector.recordEscape(at: 11, ttsSpeaking: false), .none)
        XCTAssertEqual(detector.recordEscape(at: 12, ttsSpeaking: true), .none)
        XCTAssertEqual(detector.recordEscape(at: 12.45, ttsSpeaking: false), .doubleEscapeKillswitch)
        XCTAssertEqual(detector.recordEscape(at: 20, ttsSpeaking: false), .none)
        XCTAssertEqual(detector.recordEscape(at: 20.46, ttsSpeaking: false), .none)
    }

    func testTabIsIgnoredUntilVisibleAndNeverAcceptedAfterExpiry() throws {
        let review = try XCTUnwrap(ClickReview(point: .zero, milliseconds: 500, action: "continue", showsTab: true))
        XCTAssertFalse(review.finish(tab: true, now: 1))
        XCTAssertTrue(review.presented(now: 2))
        XCTAssertFalse(review.finish(tab: true, now: 2.5))
        XCTAssertEqual(review.state(now: 2.5), .elapsed)
        XCTAssertFalse(review.finish(tab: true, now: 2.6))
        let unavailable = try XCTUnwrap(ClickReview(point: .zero, milliseconds: 500, action: "\nPay 3", showsTab: false))
        XCTAssertEqual(unavailable.action, "continue")
        XCTAssertTrue(unavailable.presented(now: 1))
        XCTAssertFalse(unavailable.finish(tab: true, now: 1.01))
        XCTAssertTrue(unavailable.finish(tab: false, now: 1.02))
        XCTAssertFalse(unavailable.presented(now: 1.03))
        XCTAssertNil(ClickReview(point: .zero, milliseconds: .nan, action: "click", showsTab: true))
        XCTAssertNil(ClickReview(point: .zero, milliseconds: 10001, action: "click", showsTab: true))
    }

    func testEndOfReviewNeverProducesAGuardianPermitOrAPointerEffect() async throws {
        for reason: ClickReview.Phase in [.cancelled, .continued, .elapsed] {
            let pacing = ClickPacing()
            let review = try XCTUnwrap(ClickReview(point: CGPoint(x: 1, y: 1), milliseconds: 75, action: "点击", showsTab: true))
            let display = TestReviewDisplay { item in
                XCTAssertTrue(item.presented())
                if reason != .elapsed { XCTAssertTrue(pacing.finish(tab: reason == .continued)) }
            }
            let outcome = await Task.detached {
                pacing.perform(review, display: display, valid: { true }, requestPicture: {})
            }.value
            XCTAssertTrue(display.hidden)
            XCTAssertFalse(pacing.active)
            XCTAssertFalse(pacing.finish(tab: true))
            XCTAssertNil(outcome.lastPointerPoint)
            XCTAssertEqual(outcome.code, reason == .cancelled ? .reviewCancelled : .ok)
            XCTAssertEqual(review.state(), reason)
            XCTAssertEqual(outcome.observed["review"] != nil, reason != .cancelled)
        }
    }

    @MainActor
    func testReviewUsesVisibleFrameAndFlipsOnBothEdges() {
        let visible = CGRect(x: -900, y: 200, width: 700, height: 500)
        let size = CGSize(width: 185, height: 36)
        XCTAssertEqual(ClickPausePill.origin(at: CGPoint(x: -700, y: 400), size: size, bounds: visible),
                       CGPoint(x: -688, y: 351))
        XCTAssertEqual(ClickPausePill.origin(at: CGPoint(x: -220, y: 210), size: size, bounds: visible),
                       CGPoint(x: -417, y: 223))
    }
}
