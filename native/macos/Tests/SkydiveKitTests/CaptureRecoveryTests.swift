import Foundation
import ScreenCaptureKit
import XCTest
@testable import SkydiveKit

@available(macOS 14.0, *)
final class CaptureRecoveryTests: XCTestCase {
    func testWakeRestartRequiresSameStalledStreamAndPermission() {
        let probe = CaptureWakeProbe(power: 2, displayGeneration: 7, frame: 4936)
        XCTAssertTrue(probe.needsRestart(current: probe, allowed: true, switching: false))
        XCTAssertFalse(probe.needsRestart(current: probe, allowed: false, switching: false))
        XCTAssertFalse(probe.needsRestart(current: probe, allowed: true, switching: true))
        for next in [
            CaptureWakeProbe(power: 2, displayGeneration: 7, frame: 4937),
            CaptureWakeProbe(power: 2, displayGeneration: 8, frame: 4936),
            CaptureWakeProbe(power: 3, displayGeneration: 7, frame: 4936),
        ] {
            XCTAssertFalse(probe.needsRestart(current: next, allowed: true, switching: false))
        }
    }

    func testInvalidStopStateOnlyRetiresDetachedStreamBeingReplaced() {
        let invalid = NSError(domain: SCStreamErrorDomain, code: -3808)
        XCTAssertTrue(ScreenCaptureManager.canRetireStream(after: invalid, detached: true, replacing: true))
        XCTAssertFalse(ScreenCaptureManager.canRetireStream(after: invalid, detached: false, replacing: true))
        XCTAssertFalse(ScreenCaptureManager.canRetireStream(after: invalid, detached: true, replacing: false))
        for error in [
            NSError(domain: SCStreamErrorDomain, code: SCStreamError.Code.userStopped.rawValue),
            NSError(domain: SCStreamErrorDomain, code: -3811),
            NSError(domain: NSCocoaErrorDomain, code: -3808),
        ] {
            XCTAssertFalse(ScreenCaptureManager.canRetireStream(after: error, detached: true, replacing: true))
        }
    }
}
