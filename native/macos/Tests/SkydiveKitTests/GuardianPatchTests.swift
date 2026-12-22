import CoreGraphics
import CoreVideo
import XCTest
@testable import SkydiveKit

final class GuardianPatchTests: XCTestCase {
    private typealias Capture = GuardianPatch.Capture
    private typealias Pixel = (UInt8, UInt8, UInt8, UInt8)
    private let screen = CGRect(x: -220, y: -80, width: 280, height: 210)
    private let point = CGPoint(x: -170, y: -30)
    private let access = AXWindowAccess(epoch: 7)

    private func window(_ id: Int = 31, pid: Int = 42, bounds: CGRect? = nil) -> [String: Any] {
        [kCGWindowBounds as String: (bounds ?? screen).dictionaryRepresentation,
         kCGWindowNumber as String: id, kCGWindowLayer as String: 0, kCGWindowOwnerPID as String: pid,
         kCGWindowSharingState as String: 1, kCGWindowAlpha as String: 1.0]
    }

    private func capture(_ points: [CGPoint]? = nil, pid: pid_t = 42, scale: Double = 2,
                         frame: UInt64 = 4, display: UInt32 = 5, access: AXWindowAccess? = nil,
                         windows: [[String: Any]]? = nil, secure: [CGRect] = [], overlays: [CGRect] = [],
                         panels: Set<CGWindowID> = [], hits: [CGWindowID]? = nil, dockPID: pid_t? = nil,
                         notificationPID: pid_t? = nil) -> Capture? {
        let snapshot = DisplayFrameSnapshot(frameGen: frame, displayID: display, displayRect: screen,
                                            frameWidth: 280, frameHeight: 210, scale: scale)
        return Capture(points: points ?? [point], pid: pid, display: snapshot, access: access ?? self.access,
                       windows: windows ?? [window()], secure: secure, overlays: overlays, passThroughPanels: panels, hitWindows: hits,
                       dockPID: dockPID, notificationPID: notificationPID)
    }

    private func image(_ capture: Capture, color: Pixel = (0, 0, 0, 255),
                       edit: (Int, Int, Pixel)? = nil) throws -> CVPixelBuffer {
        var output: CVPixelBuffer?
        let status = CVPixelBufferCreate(nil, capture.width, capture.height, kCVPixelFormatType_32BGRA, nil, &output)
        XCTAssertEqual(status, kCVReturnSuccess)
        let buffer = try XCTUnwrap(output)
        XCTAssertEqual(CVPixelBufferLockBaseAddress(buffer, []), kCVReturnSuccess)
        defer { CVPixelBufferUnlockBaseAddress(buffer, []) }
        let bytes = try XCTUnwrap(CVPixelBufferGetBaseAddress(buffer)).assumingMemoryBound(to: UInt8.self)
        for y in 0..<capture.height {
            let row = bytes.advanced(by: y * CVPixelBufferGetBytesPerRow(buffer))
            for x in 0..<capture.width {
                var pixel = color
                if let edit, edit.0 == x, edit.1 == y { pixel = edit.2 }
                row[x * 4] = pixel.0
                row[x * 4 + 1] = pixel.1
                row[x * 4 + 2] = pixel.2
                row[x * 4 + 3] = pixel.3
            }
        }
        return buffer
    }

    func testLumaHashCoversEveryCellAndSeparatesUniformDarkAndLight() throws {
        let dark = [UInt8](repeating: 0, count: 256)
        let black = try XCTUnwrap(GuardianPatch(luma: dark))
        XCTAssertNil(GuardianPatch(luma: []))
        XCTAssertNil(GuardianPatch(luma: dark + [0]))
        for index in dark.indices {
            var changed = dark
            changed[index] = 1
            let patch = try XCTUnwrap(GuardianPatch(luma: changed))
            XCTAssertNotEqual(black.targetPatchHash, patch.targetPatchHash)
            XCTAssertFalse(black.matches(patch))
        }
        for scale in [1.0, 2.0] {
            let region = try XCTUnwrap(capture(scale: scale))
            XCTAssertEqual(region.source, CGRect(x: -186, y: -46, width: 32, height: 32))
            let first = try XCTUnwrap(region.read(image(region))?.first)
            let second = try XCTUnwrap(region.read(image(region))?.first)
            let light = try XCTUnwrap(region.read(image(region, color: (255, 255, 255, 255)))?.first)
            XCTAssertTrue(first.matches(second))
            XCTAssertEqual(first.targetPatchHash, black.targetPatchHash)
            XCTAssertFalse(first.matches(black))
            XCTAssertNotEqual(first.targetPatchHash, light.targetPatchHash)
            XCTAssertFalse(first.matches(light))
        }
    }

    func testIdenticalLumaRejectsColorSwapAndOneChangedNativePixel() throws {
        let region = try XCTUnwrap(capture())
        // Equal weighted luminance: 150 * 77 == 77 * 150.
        let green: Pixel = (0, 77, 0, 255)
        let original = try XCTUnwrap(region.read(image(region, color: green))?.first)
        let red = try XCTUnwrap(region.read(image(region, color: (0, 0, 150, 255)))?.first)
        let edit = try XCTUnwrap(region.read(image(region, color: green, edit: (63, 63, (1, 77, 0, 255))))?.first)
        for replacement in [red, edit] {
            XCTAssertEqual(original.targetPatchHash, replacement.targetPatchHash)
            XCTAssertFalse(original.matches(replacement))
        }
        XCTAssertNil(try region.read(image(region, edit: (32, 32, (0, 0, 0, 0)))))
        XCTAssertNil(try region.read(image(XCTUnwrap(capture(scale: 1)))))
    }

    func testDragReadsBothTargetsInOrderAndIgnoresUnrelatedPixelsBetweenThem() throws {
        let a = CGPoint(x: -170.5, y: -30.5)
        let b = CGPoint(x: -40.5, y: 6.5)
        let region = try XCTUnwrap(capture([a, b]))
        XCTAssertEqual(region.source, CGRect(x: -187, y: -47, width: 163, height: 70))
        let baseline = try XCTUnwrap(region.read(image(region)))
        XCTAssertEqual(baseline.count, 2)
        XCTAssertFalse(baseline[0].matches(baseline[1]))
        let white: Pixel = (255, 255, 255, 255)
        let changed = try image(region, edit: (324, 138, white))
        let now = try XCTUnwrap(region.read(changed))
        XCTAssertTrue(now[0].matches(baseline[0]))
        XCTAssertFalse(now[1].matches(baseline[1]))
        let reverse = try XCTUnwrap(capture([b, a]))
        XCTAssertEqual(reverse.read(changed), Array(now.reversed()))
        XCTAssertEqual(try region.read(image(region, edit: (95, 30, white))), baseline)
    }

    func testEqualPixelsCannotMoveAnApprovalBetweenTargetsOrCaptureGenerations() throws {
        let region = try XCTUnwrap(capture())
        let buffer = try image(region)
        let original = try XCTUnwrap(region.read(buffer)?.first)
        for changed in [
            capture([CGPoint(x: -169, y: -30)]), capture(pid: 55, windows: [window(pid: 55)]),
            capture(windows: [window(32)]), capture(windows: [window(bounds: screen.insetBy(dx: 2, dy: 2))]),
            capture(access: AXWindowAccess(epoch: 7)), capture(frame: 5), capture(display: 6),
        ] {
            let patch = try XCTUnwrap(changed?.read(buffer)?.first)
            XCTAssertEqual(original.targetPatchHash, patch.targetPatchHash)
            XCTAssertFalse(original.matches(patch))
        }
    }

    func testOnlyKnownLocalPassThroughPanelsCanBeIgnoredOutsideVisibleControls() {
        var panel = window(77, pid: Int(getpid()))
        panel[kCGWindowLayer as String] = 100
        let controls = CGRect(x: -180, y: -30, width: 10, height: 10)
        XCTAssertNil(capture(windows: [panel, window()]))
        XCTAssertNotNil(capture(windows: [panel, window()], panels: [77]))
        XCTAssertNil(capture(windows: [panel, window()], overlays: [controls], panels: [77]))
        panel[kCGWindowOwnerPID as String] = getpid() + 1
        XCTAssertNil(capture(windows: [panel, window()], panels: [77]))
    }

    func testDisplayOverlaysNeedIndependentHitProofAndStableIdentity() throws {
        var surface = window(81, pid: 44)
        surface[kCGWindowLayer as String] = 25
        surface[kCGWindowAlpha as String] = 0.5
        let layered = [surface, window()]
        XCTAssertNil(capture(windows: layered))
        XCTAssertNil(capture(windows: layered, hits: [81]))
        XCTAssertNil(capture(windows: layered, hits: []))
        let planned = try XCTUnwrap(capture(windows: layered, hits: [31]))
        let patch = try XCTUnwrap(planned.read(try image(planned))?.first)
        XCTAssertTrue(planned.needsWindowProof)
        XCTAssertTrue(planned.permitsWindow(id: 31, owner: 42, bounds: screen))
        XCTAssertFalse(planned.permitsWindow(id: 31, owner: 44, bounds: screen))
        XCTAssertFalse(planned.permitsWindow(id: 31, owner: 42, bounds: screen.offsetBy(dx: 1, dy: 1)))
        XCTAssertFalse(patch.matches(patch))
        let original = try XCTUnwrap(planned.read(try image(planned, color: (64, 32, 16, 255)))?.first)
        let replacement = try XCTUnwrap(planned.read(try image(planned, color: (64, 32, 17, 255)))?.first)
        let approved = try XCTUnwrap(patch.bindingWindow(original))
        XCTAssertTrue(approved.matches(try XCTUnwrap(patch.bindingWindow(original))))
        XCTAssertFalse(approved.matches(try XCTUnwrap(patch.bindingWindow(replacement))))
        XCTAssertFalse(approved.matches(patch))
        XCTAssertNil(capture(windows: [surface, surface, window()], hits: [31]))
        surface[kCGWindowNumber as String] = 84
        let changed = try XCTUnwrap(capture(windows: [surface, window()], hits: [31]))
        let newPatch = try XCTUnwrap(changed.read(try image(changed))?.first)
        XCTAssertNil(patch.bindingWindow(newPatch))
        XCTAssertFalse(approved.matches(try XCTUnwrap(newPatch.bindingWindow(newPatch))))
        surface[kCGWindowBounds as String] = screen.insetBy(dx: 1, dy: 1).dictionaryRepresentation
        XCTAssertNil(capture(windows: [surface, window()], hits: [31]))
        surface[kCGWindowBounds as String] = screen.dictionaryRepresentation
        surface[kCGWindowLayer as String] = 0
        XCTAssertNil(capture(windows: [surface, window()], hits: [31]))
        surface[kCGWindowLayer as String] = 25
        surface[kCGWindowOwnerPID as String] = 42
        XCTAssertNil(capture(windows: [surface, window()], hits: [31]))
    }

    func testDelayedWindowCallbackCannotExtendTheLifeOfEitherProof() {
        let sample = ScreenCaptureManager.approvalSampleTime
        let fresh = { ScreenCaptureManager.approvalSamplesAreFresh($0, $1, now: $2) }
        let display = sample(10, 120, 137), window = sample(10, 215, 314)
        XCTAssertTrue(fresh(display, window, 321))
        XCTAssertTrue(fresh(display, window, 370))
        XCTAssertFalse(fresh(display, window, 370.1))
        XCTAssertFalse(fresh(window, display, 371))
        XCTAssertFalse(fresh(display, window, 214))
        for invalid in [Double.nan, .infinity, 0, 315] {
            let fallback = sample(10, invalid, 314)
            XCTAssertEqual(fallback, 10)
            XCTAssertFalse(fresh(fallback, window, 321))
        }
    }

    private func banner(_ id: Int = 81) -> [String: Any] {
        var data = window(id, pid: 44)
        data[kCGWindowLayer as String] = 21
        return data
    }

    func testNotificationClearanceDoesNotRenewAnExpiredSample() {
        XCTAssertTrue(ScreenCaptureManager.approvalSamplesAreFresh(100, 102, notification: 103, now: 350))
        XCTAssertFalse(ScreenCaptureManager.approvalSamplesAreFresh(99, 102, notification: 349, now: 350))
        XCTAssertFalse(ScreenCaptureManager.approvalSamplesAreFresh(102, 348, notification: 99, now: 350))
        XCTAssertFalse(ScreenCaptureManager.approvalSamplesAreFresh(102, 348, notification: 351, now: 350))
        XCTAssertFalse(ScreenCaptureManager.approvalSamplesAreFresh(102, 348, notification: .nan, now: 350))
    }

    func testNotificationFrameCannotBeRenewedOrClearedAfterAnObstruction() throws {
        let c = try XCTUnwrap(capture(windows: [banner(), window()], hits: [31], notificationPID: 44))
        let clear = try image(c, color: (0, 0, 0, 0))
        let covered = try image(c, color: (0, 0, 0, 0), edit: (0, 0, (0, 0, 0, 1)))
        for obstructed in [false, true] {
            let sample = ScreenCaptureManager.NotificationSample(c, deadline: .now() + .seconds(1)) { true }
            let time = SkydiveProtocolConstants.monotonicNowMs()
            sample.queue.sync { sample.record(time) { c.clearNotification(clear) } }
            let result = sample.finish(started: true) {
                sample.queue.sync {
                    if obstructed { sample.record(time) { c.clearNotification(covered) } }
                    sample.record(SkydiveProtocolConstants.monotonicNowMs()) { c.clearNotification(clear) }
                }
                return true
            }
            if obstructed { XCTAssertNil(result) } else { XCTAssertEqual(result?.time, time) }
            sample.queue.sync {
                sample.record(time) { XCTFail("read after closing"); return nil }
            }
        }
    }

    func testReopeningTheComposerDuringValidationRevokesTheNotificationProof() throws {
        let manager = ScreenCaptureManager(privacyPolicy: PrivacyPolicy(), frameFence: DisplayFrameFence())
        for delivered in [false, true] {
            let epoch = manager.approvalEpoch
            let c = try XCTUnwrap(capture(windows: [banner(), window()], hits: [31], notificationPID: 44))
            let clear = try image(c, color: (0, 0, 0, 0))
            let sample = ScreenCaptureManager.NotificationSample(c, deadline: .now() + .seconds(1)) {
                manager.approvalEpoch == epoch
            }
            sample.queue.sync {
                sample.record(SkydiveProtocolConstants.monotonicNowMs()) { c.clearNotification(clear) }
            }
            XCTAssertNil(sample.finish(started: true) {
                XCTAssertTrue(manager.setComposerPause(.composing, active: true))
                XCTAssertTrue(manager.setComposerPause(.composing, active: false))
                XCTAssertEqual(manager.approvalEpoch.power, epoch.power)
                XCTAssertNotEqual(manager.approvalEpoch.frames, epoch.frames)
                guard delivered else { return true }
                sample.queue.sync {
                    sample.record(SkydiveProtocolConstants.monotonicNowMs()) {
                        XCTFail("read after privacy boundary"); return nil
                    }
                }
                return true
            })
        }
    }

    func testScheduledFramesMayRevokeButCannotProvideTheInitialProof() throws {
        let c = try XCTUnwrap(capture(windows: [banner(), window()], hits: [31], notificationPID: 44))
        let clear = try image(c, color: (0, 0, 0, 0))
        let covered = try image(c, color: (0, 0, 0, 0), edit: (0, 0, (0, 0, 0, 1)))
        for hasDisplayedProof in [true, false] {
            for obstructed in [false, true] {
                let sample = ScreenCaptureManager.NotificationSample(c, deadline: .now() + .seconds(1)) { true }
                let first = SkydiveProtocolConstants.monotonicNowMs()
                sample.queue.sync {
                    if hasDisplayedProof {
                        for _ in 0..<5 { sample.record(first) { c.clearNotification(clear) } }
                    }
                    sample.record(first + 100) { c.clearNotification(obstructed ? covered : clear) }
                }
                let result = sample.finish(started: true) { true }
                if hasDisplayedProof && !obstructed {
                    XCTAssertEqual(result?.time, first)
                } else {
                    XCTAssertNil(result)
                }
            }
        }
    }

    func testEarlyCallbackRequiresActualDisplayByFinalCheck() {
        let valid = ScreenCaptureManager.NotificationSample.frameTime
        // ScreenCaptureKit on M5 delivered the frame 4.7 ms before presentation.
        XCTAssertEqual(valid(100, 201.1, 196.4, 205), 196.4)
        XCTAssertNil(valid(100, 201.1, 196.4, 201))
        XCTAssertEqual(valid(100, 190, 196.4, 205), 190)
        XCTAssertNil(valid(100, 99, 196.4, 205))
        XCTAssertNil(valid(100, .nan, 196.4, 205))
        XCTAssertNil(valid(100, 190, 206, 205))
    }

    func testNotificationStreamRejectsInvalidClockAndLateOrRevokedReads() throws {
        let c = try XCTUnwrap(capture(windows: [banner(), window()], hits: [31], notificationPID: 44))
        func check(_ deadline: DispatchTime, _ authorized: Bool, _ time: Double?) {
            let sample = ScreenCaptureManager.NotificationSample(c, deadline: deadline) { authorized }
            sample.queue.sync {
                sample.record(time ?? SkydiveProtocolConstants.monotonicNowMs()) {
                    XCTFail("invalid notification frame read"); return nil
                }
            }
            XCTAssertNil(sample.finish(started: true) { true })
        }
        for invalid in [0, Double.nan, .infinity, SkydiveProtocolConstants.monotonicNowMs() + 10_000] {
            check(.now() + .seconds(1), true, invalid)
        }
        check(.now(), true, nil)
        check(.now() + .seconds(1), false, nil)
    }

    func testNotificationCenterNeedsTheActualClearLayerBeforeBinding() throws {
        var tint = window(83, pid: 45)
        tint[kCGWindowLayer as String] = 25
        tint[kCGWindowAlpha as String] = 0.5
        var dock = window(11, pid: 43)
        dock[kCGWindowLayer as String] = 20
        let scene = [tint, banner(), dock, window()]
        let c = try XCTUnwrap(capture(windows: scene, hits: [31], dockPID: 43, notificationPID: 44))
        XCTAssertTrue(c.needsWindowProof)
        let layer = try XCTUnwrap(c.notificationWindow)
        XCTAssertEqual(layer.id, 81)
        XCTAssertEqual(layer.pid, 44)
        XCTAssertTrue(layer.matches(id: 81, pid: 44, layer: 21, bounds: screen))
        XCTAssertFalse(layer.matches(id: 80, pid: 44, layer: 21, bounds: screen))
        XCTAssertFalse(layer.matches(id: 81, pid: 45, layer: 21, bounds: screen))
        XCTAssertFalse(layer.matches(id: 81, pid: 44, layer: 20, bounds: screen))
        XCTAssertFalse(layer.matches(id: 81, pid: 44, layer: 21, bounds: screen.offsetBy(dx: 1, dy: 0)))
        let composed = try XCTUnwrap(c.read(image(c))?.first)
        let raw = try XCTUnwrap(c.read(image(c, color: (64, 32, 16, 255)))?.first)
        XCTAssertNil(composed.bindingWindow(raw))
        let clear = try XCTUnwrap(c.clearNotification(image(c, color: (0, 0, 0, 0))))
        let bound = try XCTUnwrap(composed.bindingWindow(raw, clearance: clear))
        XCTAssertTrue(bound.matches(try XCTUnwrap(composed.bindingWindow(raw, clearance: clear))))
        let changed = try XCTUnwrap(c.read(image(c, color: (64, 32, 17, 255)))?.first)
        XCTAssertFalse(bound.matches(try XCTUnwrap(composed.bindingWindow(changed, clearance: clear))))
        let other = try XCTUnwrap(capture(windows: [tint, banner(82), dock, window()], hits: [31],
                                           dockPID: 43, notificationPID: 44))
        let changedLayer = try XCTUnwrap(other.clearNotification(image(other, color: (0, 0, 0, 0))))
        XCTAssertNil(composed.bindingWindow(raw, clearance: changedLayer))
        XCTAssertNil(capture(windows: [tint, tint, banner(), window()], hits: [31], notificationPID: 44))
    }

    func testNotificationCenterDoesNotExemptUnverifiedOrHiddenWindows() throws {
        let scene = [banner(), window()]
        XCTAssertNil(capture(windows: scene, hits: [31]))
        XCTAssertNil(capture(windows: scene, hits: [31], notificationPID: 45))
        XCTAssertNil(capture(windows: scene, notificationPID: 44))
        XCTAssertNil(capture(windows: scene, hits: [81], notificationPID: 44))
        XCTAssertNil(capture(windows: [banner(), banner(82), window()], hits: [31], notificationPID: 44))
        let excluded = AXWindowAccess(excludedIDs: [81], owners: [81: 44])
        XCTAssertNil(capture(access: excluded, windows: scene, hits: [31], notificationPID: 44))
        var layer = banner()
        layer[kCGWindowSharingState as String] = 0
        XCTAssertNil(capture(windows: [layer, window()], hits: [31], notificationPID: 44))
        layer = banner()
        layer[kCGWindowLayer as String] = 25
        XCTAssertNil(capture(windows: [layer, window()], hits: [31], notificationPID: 44))
        layer = banner()
        layer[kCGWindowBounds as String] = screen.insetBy(dx: 1, dy: 1).dictionaryRepresentation
        XCTAssertNil(capture(windows: [layer, window()], hits: [31], notificationPID: 44))
        var extra = window(88, pid: 46)
        extra[kCGWindowLayer as String] = 25
        XCTAssertNil(capture(windows: [extra, banner(), window()], hits: [31], notificationPID: 44))
        let ordinary = try XCTUnwrap(capture())
        XCTAssertNil(ordinary.clearNotification(try image(ordinary, color: (0, 0, 0, 0))))
    }

    func testNotificationClearanceChecksFractionalEdgesAndBothDragPoints() throws {
        let a = CGPoint(x: -170.5, y: -30.5)
        let b = CGPoint(x: -40.5, y: 6.5)
        let transparent: Pixel = (0, 0, 0, 0)
        let faint: Pixel = (0, 0, 0, 1)
        for scale in [1.0, 2.0] {
            let c = try XCTUnwrap(capture([a, b], scale: scale, windows: [banner(), window()],
                                         hits: [31, 31], notificationPID: 44))
            XCTAssertNotNil(c.clearNotification(try image(c, color: transparent)))
            XCTAssertNil(c.clearNotification(try image(c, color: transparent, edit: (0, 0, faint))))
            XCTAssertNil(c.clearNotification(try image(c, color: transparent, edit: (c.width-1, c.height-1, faint))))
            XCTAssertNil(c.clearNotification(try image(c)))
            let other = try XCTUnwrap(capture())
            XCTAssertNil(c.clearNotification(try image(other, color: transparent)))
        }
    }

    func testOpaqueFullScreenPassThroughIsRejectedEvenWithAValidHit() throws {
        var layer = window(81, pid: 44)
        layer[kCGWindowLayer as String] = 25
        XCTAssertNil(capture(windows: [layer, window()], hits: [31]))
        XCTAssertNil(capture(windows: [layer, window()], hits: [31], dockPID: 44))
        layer[kCGWindowLayer as String] = 20
        XCTAssertNil(capture(windows: [layer, window()], hits: [31], dockPID: 45))
        let dock = try XCTUnwrap(capture(windows: [layer, window()], hits: [31], dockPID: 44))
        XCTAssertTrue(dock.needsWindowProof)
    }

    func testRefusesUncertainWindowsClippingAndRedactedOrOccludedRegions() {
        let popover = CGRect(x: -186, y: -46, width: 4, height: 4)
        let excluded = AXWindowAccess(excludedIDs: [31], owners: [31: 42])
        XCTAssertNil(capture(access: excluded))
        XCTAssertNil(capture(access: .unavailable))
        XCTAssertNil(capture(windows: []))
        XCTAssertNil(capture(windows: [window(pid: 55)]))
        XCTAssertNil(capture(windows: [window(32, bounds: popover), window()]))
        XCTAssertNil(capture(overlays: [popover]))
        XCTAssertNil(capture(secure: [popover.offsetBy(dx: -7, dy: 0)]))
        XCTAssertNil(capture([point, CGPoint(x: -215, y: -30)]))
        XCTAssertNil(capture([CGPoint(x: CGFloat.nan, y: 0)]))
        XCTAssertNil(capture([]))
        XCTAssertNil(capture([point, point, point]))
        XCTAssertNil(capture(scale: 1.5))
        XCTAssertNil(capture(frame: 0))
        XCTAssertNil(capture(display: 0))
        for key in [kCGWindowAlpha, kCGWindowSharingState, kCGWindowBounds, kCGWindowNumber] {
            var incomplete = window()
            incomplete.removeValue(forKey: key as String)
            XCTAssertNil(capture(windows: [incomplete]))
        }
    }
}
