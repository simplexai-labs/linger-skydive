import CoreGraphics
import CoreMedia
import XCTest
@testable import SkydiveKit

final class ObservationTests: XCTestCase {
    private let foreground = AXObservationQueue.Target(bundleID: "app", pid: 21, background: false)

    private func snapshot(_ sequence: UInt64, bundle: String = "app", pid: Int32 = 21, label: String = "Next") -> AXSnapshotResult {
        AXSnapshotResult(
            tableId: "table-\(sequence)",
            frameSeq: sequence,
            targetBundleID: bundle,
            targetPID: pid,
            truncated: false,
            elements: [AXElementEntry(n: 1, role: "AXButton", name: label, bounds: [20, 32, 42, 15], actions: ["AXPress"])]
        )
    }

    func testOnDemandLabelsUseStandardFreshnessButNoCursor() {
        var frames = PostActionFrames()
        let read = StillFrameRequest.inspect(id: "read", tier: .standard, labelsIn: CGRect(x: 5, y: 6, width: 72, height: 55))
        XCTAssertNotNil(read.labelArea)
        XCTAssertNil(StillFrameRequest.inspect(id: "scan", tier: .standard).labelArea)
        XCTAssertNil(StillFrameRequest.postAction(afterMs: 8).labelArea)
        XCTAssertTrue(frames.publish(at: 10, request: nil))
        XCTAssertFalse(frames.publish(at: 9, request: read))
        XCTAssertTrue(frames.publish(at: 11, request: read))
        XCTAssertFalse(frames.publish(at: 10.5, request: nil))
    }

    private func frame(changedAt pixel: Int) throws -> CGImage {
        var bytes = [UInt8](repeating: 255, count: 1024)
        bytes[4 * pixel] = 0
        let provider = try XCTUnwrap(CGDataProvider(data: Data(bytes) as CFData))
        return try XCTUnwrap(CGImage(width: 16, height: 16, bitsPerComponent: 8, bitsPerPixel: 32, bytesPerRow: 64,
            space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGBitmapInfo(rawValue: CGImageAlphaInfo.noneSkipLast.rawValue),
            provider: provider, decode: nil, shouldInterpolate: false, intent: .defaultIntent))
    }

    func testStaticVerificationMatchesTheCapturedProcessRatherThanTheForegroundApp() throws {
        var frames = PostActionFrames()
        XCTAssertTrue(frames.request(after: 100, owner: 42))
        let request = try XCTUnwrap(frames.pending)
        let target = BackgroundCaptureTarget(bundleID: "editor", pid: 42)
        XCTAssertEqual(frames.decision(at: 135, request: request), .send)
        XCTAssertTrue(request.acceptsOwner(front: 21, mode: .background, target: target, streamPID: 42))
        XCTAssertFalse(request.acceptsOwner(front: 42, mode: .background, target: target, streamPID: 43))
        XCTAssertFalse(request.acceptsOwner(front: 42, mode: .background, target: nil, streamPID: 42))
        let replacement = BackgroundCaptureTarget(bundleID: "editor", pid: 43)
        XCTAssertFalse(request.acceptsOwner(front: 21, mode: .background, target: replacement, streamPID: 42))
        XCTAssertFalse(request.acceptsOwner(front: 21, mode: .drive, target: nil, streamPID: nil))
        XCTAssertTrue(request.acceptsOwner(front: 42, mode: .drive, target: nil, streamPID: nil))

        // Unpinned `.drive` post-action stills accept focus changes to another foreground app.
        let unpinned = StillFrameRequest.postAction(afterMs: 120, owner: nil)
        XCTAssertTrue(unpinned.acceptsOwner(front: 99, mode: .drive, target: nil, streamPID: nil))
    }

    func testStaticIdleNeverKeepsJPEGAliveButVerifiedActionsGetANewSequence() throws {
        let detector = FrameChangeDetector(gridWidth: 8, gridHeight: 8, maxKeepaliveInterval: 1)
        let base = [UInt8](repeating: 25, count: 64)
        XCTAssertTrue(detector.evaluate(lumaGrid: base, now: 1, allowKeepalive: false).changed)
        for t in 2...60 {
            XCTAssertFalse(detector.evaluate(lumaGrid: base, now: Double(t), allowKeepalive: false).changed)
        }
        let snap = DisplayFrameFence().recordFrame(displayID: 2, displayRect: CGRect(x: 0, y: 0, width: 8, height: 8),
                                                      frameWidth: 8, frameHeight: 8, scale: 1).snapshot
        func baseline(_ seq: UInt64, _ grid: [UInt8], pid: Int32 = 10, epoch: UInt64 = 1) -> ActionFrameBaseline {
            ActionFrameBaseline(cmdID: "click", seq: seq, snapshot: snap, pid: pid, grid: grid, epoch: epoch)
        }
        var frames = PostActionFrames()
        let before = baseline(1, base)
        XCTAssertTrue(frames.request(after: 12, verification: before))
        XCTAssertFalse(frames.publish(at: 11, request: nil))
        XCTAssertEqual(frames.decision(at: 13, request: nil), .send)
        XCTAssertTrue(frames.publish(at: 13, request: .inspect(id: "inspect")))
        XCTAssertEqual(frames.verification?.cmdID, "click")
        XCTAssertTrue(frames.publish(at: 14, request: nil))
        let first = try XCTUnwrap(frames.takeVerification(seq: 3))
        XCTAssertEqual(first.unchanged(on: baseline(3, base), using: detector, ignoring: []), true)
        XCTAssertTrue(frames.request(after: 15, continuationOf: 3))
        XCTAssertTrue(frames.publish(at: 16, request: nil))
        let stable = try XCTUnwrap(frames.takeVerification(seq: 4))
        XCTAssertEqual(stable.seq, 1)
        var changed = base
        changed[43] = 240
        _ = detector.evaluate(lumaGrid: changed, now: 70)
        XCTAssertEqual(stable.unchanged(on: baseline(4, changed), using: detector, ignoring: []), false)
        XCTAssertEqual(stable.unchanged(on: baseline(4, changed), using: detector, ignoring: [
            CGRect(x: 0.375, y: 0.625, width: 0.125, height: 0.125)
        ]), true)
        XCTAssertNil(stable.unchanged(on: baseline(1, base), using: detector, ignoring: []))
        XCTAssertNil(stable.unchanged(on: baseline(4, base, pid: 20), using: detector, ignoring: []))
        XCTAssertNil(stable.unchanged(on: baseline(4, base, epoch: 2), using: detector, ignoring: []))
        XCTAssertTrue(frames.request(after: 17))
        XCTAssertNil(frames.verification)
        XCTAssertFalse(frames.request(after: 18, continuationOf: 4))
        XCTAssertEqual(frames.pendingAfterMs, 17)
        XCTAssertTrue(frames.publish(at: 19, request: nil))
        XCTAssertNil(frames.takeVerification(seq: 5))
        XCTAssertTrue(frames.request(after: 20, verification: before))
        frames.clearVerification()
        XCTAssertTrue(frames.publish(at: 21, request: nil))
        XCTAssertNil(frames.takeVerification(seq: 6))
    }

    func testDialogScopeReachesNonDefaultButtonInTheAXTable() throws {
        let cases: [(String, String?, Bool?, Bool)] = [
            ("AXWindow", "AXStandardWindow", false, false),
            ("AXWindow", "AXDialog", false, true),
            ("AXWindow", "AXSystemDialog", false, true),
            ("AXWindow", "AXStandardWindow", true, true),
            ("AXWindow", "AXStandardWindow", nil, true),
            ("AXWindow", nil, false, true),
            ("AXSheet", nil, nil, true),
            ("AXDialog", nil, nil, true),
            ("AXGroup", "AXDialog", nil, true),
        ]
        for (role, subrole, modal, expected) in cases {
            let dialog = AXSnapshotBuilder.isInDialog(
                role: role, subrole: subrole, modal: modal, inherited: false
            )
            let button = AXElementEntry(
                n: 1, role: "AXButton", name: "\u{7EE7}\u{7EED}", enabled: true,
                bounds: [20, 32, 42, 15], actions: ["AXPress"], isDefault: false, isCancel: false,
                inDialog: AXSnapshotBuilder.isInDialog(
                    role: "AXButton", subrole: nil, modal: nil, inherited: dialog
                )
            )
            let table = AXSnapshotResult(
                tableId: "table", frameSeq: 1, targetBundleID: "app", targetPID: 21,
                truncated: false, elements: [button]
            )
            let entry = try XCTUnwrap(table.toJSONObject()["elements"]?.arrayValue?.first?.objectValue)
            XCTAssertEqual(entry["in_dialog"]?.boolValue ?? false, expected, "\(role) \(subrole ?? "")")
            XCTAssertNil(entry["is_default"])
            XCTAssertNil(entry["is_cancel"])
        }
    }

    func testRecognitionCacheRequiresCurrentWindowAndNeverReusesActionability() throws {
        let image = try frame(changedAt: 1)
        let rect = CGRect(x: 0, y: 0, width: 32, height: 32)
        let surface = try XCTUnwrap(LabelFingerprint(image, displayID: 3, pid: 6, display: rect, area: rect))
        let access = AXWindowAccess()
        func key(window: CGWindowID = 9, generation: UInt64 = 1, filter: UUID? = nil, scale: Double = 1) -> PreparedLabels.Key {
            .init(surface: surface, window: window, generation: generation, filter: filter ?? access.generation, scale: scale)
        }
        let cached = PreparedLabels(key: key(), observations: [
            .init(text: "A", box: CGRect(x: 0.25, y: 0.25, width: 0.5, height: 0.5))
        ], preparedAtMs: 10)
        for candidate in [nil, key(window: 8), key(generation: 2), key(filter: UUID()), key(scale: 2)] {
            XCTAssertNil(cached.matching(candidate, nowMs: 20))
        }
        XCTAssertNil(cached.matching(key(), nowMs: 2_011))
        let hit = try XCTUnwrap(cached.matching(key(), nowMs: 20))
        let button = AXElementEntry(
            n: 0, role: "AXButton", name: "A", value: "never include", enabled: false,
            bounds: [8, 8, 16, 16], actions: ["AXPress"], axIdentifier: "details",
            isDefault: true, isCancel: false, inDialog: true, shortcut: "Cmd+Delete"
        )
        for allowed in [true, false] {
            let labels = VisualLabels.read(image, display: rect, area: rect, prepared: hit) { _, _ in
                allowed ? .control(pid: 6, button) : .text
            }
            XCTAssertEqual(labels.entries.first?.objectValue?["ax_actionable"]?.boolValue, allowed)
            let target = labels.entries.first?.objectValue?["ax_target"]?.objectValue
            if allowed {
                XCTAssertEqual(target?["pid"], .int(6))
                XCTAssertEqual(target?["enabled"], .bool(false))
                XCTAssertEqual(target?["is_default"], .bool(true))
                XCTAssertEqual(target?["is_cancel"], .bool(false))
                XCTAssertEqual(target?["in_dialog"], .bool(true))
                XCTAssertEqual(target?["shortcut"], .string("Cmd+Delete"))
                XCTAssertEqual(target?["ax_identifier"], .string("details"))
                XCTAssertNil(target?["value"])
                XCTAssertNil(target?["n"])
            } else {
                XCTAssertNil(target)
            }
        }
        let unverified = VisualLabels.read(image, display: rect, area: rect, prepared: hit) { _, _ in .unverifiedControl }
        XCTAssertEqual(unverified.entries.first?.objectValue?["ax_actionable"], .bool(true))
        XCTAssertNil(unverified.entries.first?.objectValue?["ax_target"])
        let hidden = VisualLabels.read(image, display: rect, area: rect, prepared: hit, excludedWindowRects: [rect]) { _, _ in
            XCTFail("never check obscured labels")
            return .text
        }
        XCTAssertTrue(hidden.entries.isEmpty)
        let window: [String: Any] = [
            kCGWindowBounds as String: rect.dictionaryRepresentation, kCGWindowNumber as String: 9,
            kCGWindowOwnerPID as String: 6, kCGWindowLayer as String: 0,
        ]
        XCTAssertEqual(PreparedLabels.window(in: [window], pid: 6, area: rect, access: access), 9)
        XCTAssertNil(PreparedLabels.window(in: [window], pid: 7, area: rect, access: access))
        XCTAssertNil(PreparedLabels.window(in: [window], pid: 6, area: rect, access: .unavailable))
        var popover = window
        popover[kCGWindowBounds as String] = rect.insetBy(dx: 6, dy: 6).dictionaryRepresentation
        XCTAssertNil(PreparedLabels.window(in: [popover, window], pid: 6, area: rect, access: access))
    }

    func testOnlyUnrelatedAnimationCanCoalesceWithinTheSameOwnerAndDisplay() throws {
        let display = CGRect(x: -100, y: 0, width: 32, height: 32)
        let anchor = LabelAnchor(atMs: 100, pixels: CGRect(x: 4, y: 2, width: 8, height: 12),
                                 display: display, displayID: 11, pid: 8)
        let before = try frame(changedAt: 1)
        let area = CGRect(x: -92, y: 4, width: 16, height: 24)
        func fingerprint(_ pixel: Int, pid: pid_t = 8, displayID: UInt32 = 11,
                         region: CGRect? = nil) throws -> LabelFingerprint? {
            LabelFingerprint(try frame(changedAt: pixel), displayID: displayID, pid: pid,
                             display: display, area: region ?? area)
        }
        let prepared = try XCTUnwrap(fingerprint(1))
        XCTAssertEqual(try fingerprint(2), prepared)
        XCTAssertNotEqual(try fingerprint(16 * 2 + 4), prepared)
        XCTAssertNotEqual(try fingerprint(16 * 13 + 11), prepared)
        XCTAssertNotEqual(try fingerprint(1, pid: 9), prepared)
        XCTAssertNotEqual(try fingerprint(1, displayID: 12), prepared)
        XCTAssertNotEqual(try fingerprint(1, region: area.offsetBy(dx: 2, dy: 0)), prepared)
        XCTAssertNil(try fingerprint(1, region: area.offsetBy(dx: 10, dy: 0)))
        func unchanged(_ pixel: Int, ms: Double = 102, id: UInt32 = 11, pid: pid_t = 8) throws -> Bool {
            anchor.unchanged(from: before, to: try frame(changedAt: pixel), at: ms, display: display, displayID: id, pid: pid)
        }
        XCTAssertTrue(try unchanged(2))
        XCTAssertFalse(try unchanged(16 * 2 + 4))
        XCTAssertFalse(try unchanged(16 * 13 + 11))
        XCTAssertFalse(try unchanged(2, ms: 400))
        XCTAssertFalse(try unchanged(2, id: 12))
        XCTAssertFalse(try unchanged(2, pid: 9))
    }

    func testLabelClickRefusesAnotherFrameEvenIfOnlyTheHeadingChanged() {
        let screen = CGRect(x: 0, y: 0, width: 320, height: 160)
        let point = CGPoint(x: 175, y: 121)
        var clicks = ClickObservation(columns: 32, rows: 16)
        var grid = [UInt8](repeating: 210, count: 32 * 16)
        clicks.publish(seq: 5, rect: screen, grid: grid, labelArea: screen.insetBy(dx: 15, dy: 15))
        clicks.retain(5)
        XCTAssertFalse(clicks.matches(.zero, seq: 5))
        XCTAssertTrue(clicks.matches(point, seq: 5))
        grid[3 * 32 + 8] = 0
        clicks.publish(seq: 6, rect: screen, grid: grid)
        XCTAssertFalse(clicks.matches(point, seq: 5))
    }

    func testMouseDownRechecksVisualCueAndAlternativesBeforeNextPublishedFrame() throws {
        let display = CGRect(x: -100, y: 0, width: 32, height: 32)
        let area = CGRect(x: -92, y: 4, width: 16, height: 24)
        let point = CGPoint(x: -86, y: 22)
        let grid = [UInt8](repeating: 255, count: 4 * 4)
        var clicks = ClickObservation(columns: 4, rows: 4)
        func key(_ pixel: Int, pid: pid_t = 8, screen: UInt32 = 11) throws -> LabelFingerprint {
            let image = try frame(changedAt: pixel)
            return try XCTUnwrap(LabelFingerprint(image, displayID: screen, pid: pid, display: display, area: area))
        }
        let original = try key(0)
        clicks.publish(seq: 5, rect: display, grid: grid, labelArea: area, labelKey: original)
        clicks.retain(5)
        XCTAssertTrue(clicks.needsFreshPixels)
        XCTAssertTrue(clicks.matches(point, seq: 5))
        // The click point and coarse sample do not change during hover.
        XCTAssertFalse(try clicks.matchesStill(point, seq: 5, grid: grid, labelKey: key(16 * 3 + 5)))
        XCTAssertFalse(try clicks.matchesStill(point, seq: 5, grid: grid, labelKey: key(16 * 12 + 11)))
        XCTAssertFalse(try clicks.matchesStill(point, seq: 5, grid: grid, labelKey: key(0, pid: 9)))
        XCTAssertFalse(try clicks.matchesStill(point, seq: 5, grid: grid, labelKey: key(0, screen: 12)))
        XCTAssertFalse(clicks.matchesStill(point, seq: 5, grid: grid))
        XCTAssertTrue(try clicks.matchesStill(point, seq: 5, grid: grid, labelKey: key(15)))
        // A late still cannot revive a replaced read, even if the pixels match.
        clicks.publish(seq: 6, rect: display, grid: grid, labelArea: area, labelKey: original)
        XCTAssertFalse(clicks.matchesStill(point, seq: 5, grid: grid, labelKey: original))
    }

    func testCanvasReplacementIsScopedToOnePlanningFrameAndSkipsSmallOrDenseChanges() {
        let display = CGRect(x: -800, y: 20, width: 800, height: 600)
        let surface = display.insetBy(dx: 60, dy: 60)
        var observation = ClickObservation(columns: 80, rows: 60)
        var grid = [UInt8](repeating: 30, count: 80 * 60)
        func tile(_ x: Int, _ y: Int, _ value: UInt8) {
            for row in y..<(y + 6) {
                for col in x..<(x + 6) { grid[row * 80 + col] = value }
            }
        }
        tile(20, 20, 200)
        observation.publish(seq: 9, rect: display, grid: grid)
        observation.retain(9, surface: surface)
        tile(20, 20, 30)
        tile(0, 0, 200)
        XCTAssertNil(observation.replacedSurface(rect: display, grid: grid))
        tile(22, 21, 200)
        XCTAssertNil(observation.replacedSurface(rect: display, grid: grid))
        tile(22, 21, 30)
        tile(50, 38, 200)
        XCTAssertEqual(observation.replacedSurface(rect: display, grid: grid), 9)
        XCTAssertFalse(observation.matchesStill(CGPoint(x: -130, y: 300), seq: 9, grid: grid))
        XCTAssertNil(observation.replacedSurface(rect: .zero, grid: grid))
        XCTAssertNil(observation.replacedSurface(rect: display, grid: Array(repeating: 255, count: grid.count)))
        observation.retain(9)
        XCTAssertNil(observation.replacedSurface(rect: display, grid: grid))
        observation.publish(seq: 10, rect: display, grid: grid)
        // A planning request can trail the new frame. Even an unaffected
        // button is unsafe if the visible cue elsewhere was replaced.
        let point = CGPoint(x: -130, y: 300)
        XCTAssertTrue(observation.matches(point, seq: 9))
        observation.retain(9, surface: surface)
        XCTAssertEqual(observation.replaced, 9)
        XCTAssertFalse(observation.matches(point, seq: 9))
        observation.retain(10, surface: surface)
        XCTAssertNil(observation.replaced)
        XCTAssertTrue(observation.matches(point, seq: 10))
    }

    func testMouseDownStillRejectsAChangedPatchBeforePublicationAndNeverOverridesNewerEvidence() {
        let display = CGRect(x: -400, y: 80, width: 320, height: 160)
        let point = CGPoint(x: -240, y: 160)
        let first = [UInt8](repeating: 15, count: 32 * 16)
        var second = first
        for i in 12...20 { second[32 * 8 + i] = 210 }
        var clicks = ClickObservation(columns: 32, rows: 16)
        clicks.publish(seq: 10, rect: display, grid: first)
        XCTAssertFalse(clicks.needsFreshPixels)
        clicks.retain(10)
        XCTAssertTrue(clicks.needsFreshPixels)
        XCTAssertTrue(clicks.matchesStill(point, seq: 10, grid: first))
        XCTAssertFalse(clicks.matchesStill(point, seq: 10, grid: []))
        XCTAssertFalse(clicks.matchesStill(point, seq: 9, grid: first))
        XCTAssertFalse(clicks.matchesStill(point, seq: 10, grid: second))
        XCTAssertTrue(clicks.matches(point, seq: 10))
        clicks.publish(seq: 11, rect: display, grid: second)
        XCTAssertFalse(clicks.matchesStill(point, seq: 10, grid: first))
        clicks.clear()
        XCTAssertFalse(clicks.matchesStill(point, seq: 10, grid: first))
        clicks.publish(seq: 12, rect: display, grid: second, labelArea: display)
        clicks.retain(12)
        XCTAssertTrue(clicks.needsFreshPixels)
        XCTAssertFalse(clicks.matchesStill(point, seq: 12, grid: second))
    }

    func testCoordinateOnlyClicksIgnoreUnrelatedAnimationButRejectLocalReplacement() {
        let rect = CGRect(x: -400, y: 80, width: 320, height: 160)
        let target = CGPoint(x: -240, y: 160)
        var clicks = ClickObservation(columns: 32, rows: 16)
        var grid = [UInt8](repeating: 240, count: 32 * 16)
        clicks.publish(seq: 1, rect: rect, grid: grid)
        clicks.retain(1)
        for n in 2...12 {
            grid[n] = 0
            clicks.publish(seq: UInt64(n), rect: rect, grid: grid)
        }
        // A tint change or small pointer over the original control is allowed.
        for i in 0..<grid.count { grid[i] = min(grid[i], 216) }
        for x in 15...17 { for y in 7...9 { grid[y * 32 + x] = 10 } }
        clicks.publish(seq: 13, rect: rect, grid: grid)
        XCTAssertTrue(clicks.matches(target, seq: 1))
        XCTAssertFalse(clicks.matches(target, seq: 12))
        XCTAssertFalse(clicks.matches(CGPoint.zero, seq: 1))

        for x in 12...21 { grid[8 * 32 + x] = 0 }
        clicks.publish(seq: 14, rect: rect, grid: grid)
        XCTAssertFalse(clicks.matches(target, seq: 1))
        clicks.retain(14)
        XCTAssertTrue(clicks.matches(target, seq: 14))
        clicks.clear()
        XCTAssertFalse(clicks.matches(target, seq: 14))
        clicks.retain(nil)
        XCTAssertTrue(clicks.matches(target, seq: 14))
    }

    func testLateRetainAndRepeatedRetainSurviveBurstFramesWhenTargetPatchIsUnchanged() {
        let rect = CGRect(x: 0, y: 0, width: 320, height: 160)
        let target = CGPoint(x: 160, y: 80)
        var clicks = ClickObservation(columns: 32, rows: 16)
        var grid = [UInt8](repeating: 220, count: 32 * 16)
        clicks.publish(seq: 100, rect: rect, grid: grid)
        // Publish 12 unrelated frames before retain(100) arrives (simulating burst / queued voice turn).
        for n in 101...112 {
            grid[(n - 100) % 4] = UInt8((n * 7) % 100)
            clicks.publish(seq: UInt64(n), rect: rect, grid: grid)
        }
        clicks.retain(100)
        XCTAssertTrue(clicks.matches(target, seq: 100))

        // Re-retaining seq 100 after >48 more unrelated frames preserves the already-pinned sample.
        for n in 113...170 {
            grid[(n - 100) % 4] = UInt8((n * 11) % 100)
            clicks.publish(seq: UInt64(n), rect: rect, grid: grid)
        }
        clicks.retain(100)
        XCTAssertTrue(clicks.matches(target, seq: 100))

        // A real local change at the target still rejects the stale click.
        for x in 12...21 { grid[8 * 32 + x] = 0 }
        clicks.publish(seq: 171, rect: rect, grid: grid)
        XCTAssertFalse(clicks.matches(target, seq: 100))
    }

    func testRepeatedRetainPreservesStickyReplacedSurfaceLatch() {
        let display = CGRect(x: 0, y: 0, width: 800, height: 600)
        let surface = display.insetBy(dx: 60, dy: 60)
        var clicks = ClickObservation(columns: 80, rows: 60)
        var baseGrid = [UInt8](repeating: 30, count: 80 * 60)
        func tile(_ grid: inout [UInt8], _ x: Int, _ y: Int, _ value: UInt8) {
            for row in y..<(y + 6) {
                for col in x..<(x + 6) { grid[row * 80 + col] = value }
            }
        }
        tile(&baseGrid, 20, 20, 200)
        clicks.publish(seq: 200, rect: display, grid: baseGrid)
        clicks.retain(200, surface: surface)
        XCTAssertNil(clicks.replaced)

        // Sparse separated lightening and darkening inside `surface` latches `replaced = 200`.
        var sparseGrid = baseGrid
        tile(&sparseGrid, 20, 20, 30)
        tile(&sparseGrid, 50, 38, 200)
        clicks.publish(seq: 201, rect: display, grid: sparseGrid)
        XCTAssertEqual(clicks.replaced, 200)

        // A later broad change causes `replacedSurface` on `recent.last` to return `nil`,
        // yet re-retaining the same `(200, surface)` must keep the sticky latch.
        let broadGrid = [UInt8](repeating: 255, count: 80 * 60)
        clicks.publish(seq: 202, rect: display, grid: broadGrid)
        XCTAssertEqual(clicks.replaced, 200)
        clicks.retain(200, surface: surface)
        XCTAssertEqual(clicks.replaced, 200)
        XCTAssertFalse(clicks.matches(CGPoint(x: 400, y: 300), seq: 200))
    }

    func testReusedButtonAndHiddenTargetsRequireReobservation() {
        let bounds: [Double] = [10, 12, 80, 32]
        func stale(_ name: String, _ liveBounds: [Double], enabled: Bool? = true, role: String = "AXButton") -> String? {
            AXSnapshotBuilder.staleReason(
                role: role, name: "Next", bounds: bounds, liveName: name, liveBounds: liveBounds, enabled: enabled
            )
        }
        XCTAssertNil(stale("Next", bounds))
        XCTAssertEqual(stale("Other", bounds), "action_changed")
        XCTAssertEqual(stale("Next", bounds, enabled: false), "element_disabled")
        XCTAssertEqual(stale("Next", [10, 12, 0, 0]), "element_hidden")
        XCTAssertEqual(stale("Next", [100, 12, 80, 32]), "element_moved")
        XCTAssertNil(stale("Edited", bounds, role: "AXTextField"))
        XCTAssertEqual(stale("Other", bounds, role: "AXRow"), "action_changed")
        XCTAssertEqual(stale("Other", bounds, role: "AXCell"), "action_changed")
        XCTAssertEqual(AXSnapshotBuilder.staleReason(
            role: "AXButton", name: "Next", bounds: bounds,
            liveName: "Next", liveBounds: bounds, enabled: true, identifier: "next-1", liveIdentifier: "next-2"
        ), "identity_changed")
    }

    func testSameBundleRelaunchRejectsAnOldCaptureBeforeInput() throws {
        let policy = PrivacyPolicy()
        let fence = DisplayFrameFence()
        _ = fence.recordFrame(displayID: 1, displayRect: CGRect(x: 0, y: 0, width: 640, height: 480), frameWidth: 640, frameHeight: 480, scale: 1)
        let executor = CommandExecutor(
            privacyPolicy: policy, frameFence: fence,
            axBuilder: AXSnapshotBuilder(privacyPolicy: policy),
            modifierTracker: ModifierTracker(), inputTap: UserInputTap(),
            frontmostBundleIDProvider: { "app" }, frontmostPIDProvider: { 22 },
            secureInputChecker: { false }
        )
        let wire = #"{"cmd_id":"c","mode":"drive","frame_seq":1,"frame_gen":1,"input_capture_pid":21,"cmds":[{"line":"wait 5","verb":"wait","args":[5]}]}"#
        let payload = try JSONDecoder().decode(ComputerCommandsPayload.self, from: Data(wire.utf8))
        XCTAssertEqual(payload.inputCapturePID, 21)
        let outcome = executor.execute(payload: payload)
        XCTAssertEqual(outcome.status, .skipped)
        XCTAssertEqual(outcome.code, .staleContext)
        executor.setBoundTarget(bundleID: "app", pid: 21)
        executor.setBoundTarget(bundleID: "other")
        XCTAssertNil(executor.currentBackgroundTarget().pid)
    }

    func testBoundBackgroundTargetNeverFallsBackToAnotherProcess() throws {
        typealias Target = BackgroundCaptureTarget
        XCTAssertNil(Target.updating(nil, mode: .background, bundleID: " ", pid: 0))
        let bound = try XCTUnwrap(Target.updating(nil, mode: .background, bundleID: " app ", pid: 21))
        XCTAssertTrue(bound.matches(pid: 21, bundleID: "app"))
        XCTAssertFalse(bound.matches(pid: 21, bundleID: "other"))
        XCTAssertFalse(bound.matches(pid: 22, bundleID: "app"))
        XCTAssertEqual(Target.updating(bound, mode: .background, bundleID: nil, pid: nil), bound)
        XCTAssertEqual(Target.updating(bound, mode: .background, bundleID: "APP", pid: nil), bound)
        let rebound = try XCTUnwrap(Target.updating(bound, mode: .background, bundleID: "app", pid: 22))
        XCTAssertTrue(rebound.matches(pid: 22, bundleID: "app"))
        XCTAssertFalse(rebound.matches(pid: 21, bundleID: "app"))
        let switched = try XCTUnwrap(Target.updating(rebound, mode: .background, bundleID: "other", pid: nil))
        XCTAssertNil(switched.pid)
        XCTAssertTrue(switched.matches(pid: 44, bundleID: "other"))
        XCTAssertFalse(switched.matches(pid: 22, bundleID: "app"))
        XCTAssertNil(Target.updating(switched, mode: .drive, bundleID: "other", pid: 44))
    }

    func testPrivacyRecoveryRepublishesAnIdenticalFrameOnlyOnce() {
        let detector = FrameChangeDetector(gridWidth: 4, gridHeight: 4)
        let manager = ScreenCaptureManager(privacyPolicy: PrivacyPolicy(), frameFence: DisplayFrameFence(), diffDetector: detector)
        let still = Array(repeating: UInt8(80), count: 16)
        XCTAssertTrue(detector.evaluate(lumaGrid: still, now: 1).changed)
        XCTAssertFalse(detector.evaluate(lumaGrid: still, now: 2).changed)
        XCTAssertFalse(manager.applyPrivacyDecision(.suppressed(.secureInput), bundleID: "app"))
        XCTAssertTrue(manager.applyPrivacyDecision(.allowed, bundleID: nil))
        XCTAssertTrue(detector.evaluate(lumaGrid: still, now: 3).changed)
        XCTAssertTrue(manager.applyPrivacyDecision(.allowed, bundleID: nil))
        XCTAssertFalse(detector.evaluate(lumaGrid: still, now: 4).changed)
    }

    func testMinimizedBackgroundWindowCannotUseAnotherProcessOrOverlay() {
        let target = BackgroundCaptureTarget(bundleID: "app", pid: 42)
        func window(_ pid: Int, layer: Int = 0) -> [String: Any] {
            [
                kCGWindowOwnerPID as String: NSNumber(value: pid),
                kCGWindowLayer as String: NSNumber(value: layer),
                kCGWindowBounds as String: ["X": -200, "Y": 50, "Width": 180, "Height": 160],
            ]
        }
        let minimized = [window(11), window(42, layer: 2)]
        XCTAssertTrue(target.visibleWindowRects(in: minimized).isEmpty)
        let returned = target.visibleWindowRects(in: minimized + [window(42)])
        XCTAssertEqual(returned, [CGRect(x: -200, y: 50, width: 180, height: 160)])
    }

    func testDuplicateScansDoNotAllocatePublishedTableSlots() throws {
        var observations = AXObservationQueue()
        var published: [String] = []
        for seq: UInt64 in 1...12 {
            let request = try XCTUnwrap(observations.enqueue(frameSeq: seq, captureMs: Double(seq), target: foreground))
            let result = snapshot(seq, label: seq == 12 ? "Start" : "Next")
            if observations.accept(result, for: request) {
                published.append(result.tableId)
            }
        }
        XCTAssertEqual(published, ["table-1", "table-12"])
    }

    func testNavigationReceiptIsTransientAndContainsNoAddress() throws {
        let ref = ElementRef(tableId: "t1", index: 2)
        let from = try XCTUnwrap(URL(string: "https://example.org/"))
        let to = try XCTUnwrap(URL(string: "https://example.org/guide"))
        let proof = try XCTUnwrap(AXLinkArrival(ref: ref, pid: 7, from: from, to: to, now: 1))
        XCTAssertTrue(proof.matches(to, pid: 7, now: 2))
        let directory = try XCTUnwrap(URL(string: "https://example.org/guide/"))
        XCTAssertTrue(proof.matches(directory, pid: 7, now: 2))
        for path in ["guide//", "guide/other", "Guide", "guide?q=1", "guide#x"] {
            let other = try XCTUnwrap(URL(string: "https://example.org/" + path))
            XCTAssertFalse(proof.matches(other, pid: 7, now: 2))
        }
        XCTAssertFalse(proof.matches(from, pid: 7, now: 2))
        XCTAssertFalse(proof.matches(to, pid: 9, now: 2))
        XCTAssertFalse(proof.matches(to, pid: 7, now: 6))
        for s in ["https://example.org/", "https://u@example.org/a", "file:///a",
                  "https://example.org/guide?q=1", "https://example.org/guide#x"] {
            let dest = try XCTUnwrap(URL(string: s))
            XCTAssertNil(AXLinkArrival(ref: ref, pid: 7, from: from, to: dest, now: 1))
        }
        let snapshot = AXSnapshotResult(tableId: "t2", frameSeq: 2, targetBundleID: "app",
                                        targetPID: 7, truncated: false, elements: [], arrivedFrom: proof.ref)
        let receipt = try XCTUnwrap(snapshot.toJSONObject()["arrived_from"])
        XCTAssertEqual(receipt, .object(["table_id": .string("t1"), "index": .int(2)]))
    }

    func testLinkKeepsOnlyARealDistinctTitle() throws {
        let title = AXRawNode(role: "AXStaticText", name: "Library", bounds: [30, 20, 80, 20], sourceIndex: 2)
        func link(_ label: String) -> AXRawNode {
            AXRawNode(role: "AXLink", name: label, bounds: [20, 10, 100, 60], actions: ["AXPress"],
                      children: [title], sourceIndex: 1)
        }
        let extended = try XCTUnwrap(AXTreeCompactor.compact(root: link("Library 140 entries")))
        XCTAssertEqual(extended.children.first?.sourceIndex, 2)
        let leaf = AXRawNode(role: "AXStaticText", name: "", value: "Library", bounds: title.bounds, sourceIndex: 9)
        let wrapper = AXRawNode(role: "AXGroup", name: "", children: [leaf])
        let wrapped = AXRawNode(role: "AXLink", name: "Library 140 entries", bounds: [20, 10, 100, 60],
                                actions: ["AXPress"], children: [wrapper], sourceIndex: 1)
        let compacted = try XCTUnwrap(AXTreeCompactor.compact(root: wrapped))
        XCTAssertEqual(compacted.children.first?.name, "Library")
        XCTAssertEqual(compacted.children.first?.sourceIndex, 9)
        XCTAssertEqual(AXTreeCompactor.compact(root: link("Library"))?.children.count, 0)
        XCTAssertEqual(AXTreeCompactor.compact(root: link("LibraryPlus"))?.children.count, 0)
    }

    func testViewChoicesOnlyRefreshOnCurrentCompleteScans() throws {
        var queue = AXObservationQueue()
        let entry = AXElementEntry(n: 1, role: "AXRadioButton", name: "Board", value: "0",
                                   bounds: [20, 32, 42, 15], actions: ["AXPress"], selectionGroup: 4)
        func choice(_ seq: UInt64) -> AXSnapshotResult {
            AXSnapshotResult(tableId: "t\(seq)", frameSeq: seq, targetBundleID: "app", targetPID: 21,
                             truncated: false, elements: [entry])
        }
        let first = try XCTUnwrap(queue.enqueue(frameSeq: 1, captureMs: 1, target: foreground))
        XCTAssertTrue(queue.accept(choice(1), for: first))
        let late = try XCTUnwrap(queue.enqueue(frameSeq: 2, captureMs: 2, target: foreground))
        let now = try XCTUnwrap(queue.enqueue(frameSeq: 3, captureMs: 3, target: foreground))
        XCTAssertFalse(queue.accept(choice(2), for: late))
        XCTAssertTrue(queue.accept(choice(3), for: now))
        XCTAssertFalse(queue.accept(choice(3), for: now))
    }

    func testScrollRevalidationReferencesOnlyTheCurrentUnchangedTable() throws {
        var queue = AXObservationQueue()
        func table(_ seq: UInt64, _ y: Double) -> AXSnapshotResult {
            AXSnapshotResult(tableId: "t-\(seq)", frameSeq: seq, targetBundleID: "app", targetPID: 21,
                             truncated: false, elements: [
                AXElementEntry(n: 2, role: "AXScrollArea", name: "Private", bounds: [1, 2, 50, 60],
                               actions: [], windowId: 9, scrollY: y)])
        }
        let first = try XCTUnwrap(queue.enqueue(frameSeq: 1, captureMs: 10, target: foreground))
        XCTAssertTrue(queue.accept(table(1, 0.1), for: first))
        let second = try XCTUnwrap(queue.enqueue(frameSeq: 2, captureMs: 20, target: foreground))
        var duplicate: AXSnapshotResult?
        XCTAssertFalse(queue.accept(table(2, 0.1), for: second) { duplicate = $0 })
        let original = try XCTUnwrap(duplicate)
        let proof = try XCTUnwrap(queue.unchangedMessage(for: second, table: original))
        XCTAssertEqual(proof, ["table_id": .string("t-1"), "table_frame_seq": .int(1),
                               "frame_seq": .int(2), "target_pid": .int(21), "target_bundle_id": .string("app")])
        let third = try XCTUnwrap(queue.enqueue(frameSeq: 3, captureMs: 30, target: foreground))
        XCTAssertNil(queue.unchangedMessage(for: second, table: original))
        XCTAssertTrue(queue.accept(table(3, 0.2), for: third))
        XCTAssertNil(queue.unchangedMessage(for: third, table: original))
        queue.didAct(at: 40)
        XCTAssertNil(queue.unchangedMessage(for: third, table: original))
    }

    func testBusyScannerCoalescesPendingFramesAndNeverPublishesBackwards() throws {
        var observations = AXObservationQueue()
        let first = try XCTUnwrap(observations.enqueue(frameSeq: 1, captureMs: 10, target: foreground))
        XCTAssertTrue(observations.shouldScan(first))
        let skipped = try XCTUnwrap(observations.enqueue(frameSeq: 2, captureMs: 20, target: foreground))
        let latest = try XCTUnwrap(observations.enqueue(frameSeq: 3, captureMs: 30, target: foreground))
        XCTAssertFalse(observations.shouldScan(skipped))
        XCTAssertTrue(observations.shouldScan(latest))
        XCTAssertTrue(observations.accept(snapshot(1), for: first))
        XCTAssertTrue(observations.accept(snapshot(3, label: "Start"), for: latest))
        XCTAssertFalse(observations.accept(snapshot(2), for: skipped))
        XCTAssertNil(observations.enqueue(frameSeq: 4, captureMs: 24, target: foreground))
    }

    func testAXRejectsOldActionsAppsAndSessions() throws {
        var observations = AXObservationQueue()
        let old = try XCTUnwrap(observations.enqueue(frameSeq: 10, captureMs: 100, target: foreground))
        observations.didAct(at: 130)
        XCTAssertFalse(observations.accept(snapshot(10), for: old))
        XCTAssertNil(observations.enqueue(frameSeq: 11, captureMs: 120, target: foreground))
        let fresh = try XCTUnwrap(observations.enqueue(frameSeq: 12, captureMs: 132, target: foreground))
        XCTAssertFalse(observations.accept(snapshot(12, bundle: "other"), for: fresh))
        XCTAssertFalse(observations.accept(snapshot(12, pid: 44), for: fresh))
        XCTAssertFalse(observations.accept(snapshot(11), for: fresh))
        let other = try XCTUnwrap(observations.enqueue(frameSeq: 13, captureMs: 140, target: .init(bundleID: "other", pid: 22, background: true)))
        XCTAssertFalse(observations.accept(snapshot(12), for: fresh))
        XCTAssertFalse(observations.accept(snapshot(13, bundle: "other", pid: 21), for: other))
        XCTAssertTrue(observations.accept(snapshot(13, bundle: "other", pid: 22), for: other))
        observations.reset()
        XCTAssertFalse(observations.shouldScan(other))
        XCTAssertFalse(observations.accept(snapshot(13, bundle: "other", pid: 22), for: other))
    }

    func testEventDrivenScanRetainsAnchorAndRejectsInFlightResults() throws {
        var queue = AXObservationQueue()
        let first = try XCTUnwrap(queue.enqueue(frameSeq: 1, captureMs: 10, target: foreground))
        XCTAssertTrue(queue.accept(snapshot(1), for: first))
        XCTAssertNil(queue.invalidate(pid: 42))
        XCTAssertNotNil(queue.invalidate(pid: 21))
        let stale = try XCTUnwrap(queue.beginScan(at: 40))
        XCTAssertNil(queue.invalidate(pid: 21)) // Coalesced, but still a new generation.
        let updated = AXSnapshotResult(tableId: "new", frameSeq: 1, targetBundleID: "app", targetPID: 21,
                                       truncated: false, elements: snapshot(1, label: "Changed").elements)
        XCTAssertFalse(queue.accept(updated, for: stale))
        let fresh = try XCTUnwrap(queue.beginScan(at: 50))
        XCTAssertEqual(fresh.captureMs, 10)
        XCTAssertTrue(queue.accept(updated, for: fresh))
        XCTAssertEqual(queue.revision, 2)
        XCTAssertFalse(queue.dirty)
        XCTAssertFalse(queue.canPublish(snapshot(1), for: first))
        queue.reset()
        XCTAssertNil(queue.beginScan(at: 60))
        XCTAssertNil(queue.invalidate(pid: 21))
    }

    func testCoverageCheckCanRefreshAnUnchangedImageWithoutRebindingOldHandles() throws {
        var queue = AXObservationQueue()
        let first = try XCTUnwrap(queue.enqueue(frameSeq: 1, captureMs: 10, target: foreground))
        XCTAssertTrue(queue.accept(snapshot(1), for: first))
        var same: AXSnapshotResult?
        XCTAssertFalse(queue.accept(snapshot(1), for: first, recheck: true) { same = $0 })
        XCTAssertEqual(same?.tableId, "table-1")
        XCTAssertEqual(queue.revision, 1)
        let updated = AXSnapshotResult(tableId: "new", frameSeq: 1, targetBundleID: "app", targetPID: 21,
                                       truncated: false, elements: snapshot(1, label: "Changed").elements)
        XCTAssertTrue(queue.accept(updated, for: first, recheck: true))
        XCTAssertEqual(queue.revision, 2)
        XCTAssertNil(queue.unchangedMessage(for: first, table: updated))
    }

    func testOnlyAnExplicitRefreshCanReplaceALateTableForTheCurrentImage() throws {
        var observations = AXObservationQueue()
        let first = try XCTUnwrap(observations.enqueue(frameSeq: 4, captureMs: 50, target: foreground))
        XCTAssertTrue(observations.accept(snapshot(4), for: first))
        let refresh = try XCTUnwrap(observations.rescan(frameSeq: 4))
        let updated = AXSnapshotResult(tableId: "new", frameSeq: 4, targetBundleID: "app", targetPID: 21,
                                       truncated: false, elements: snapshot(4, label: "Changed").elements)
        XCTAssertFalse(observations.accept(updated, for: refresh))
        XCTAssertTrue(observations.accept(updated, for: refresh, force: true))
        XCTAssertFalse(observations.accept(updated, for: refresh, force: true))
        _ = observations.enqueue(frameSeq: 5, captureMs: 72, target: foreground)
        XCTAssertNil(observations.rescan(frameSeq: 4))
        XCTAssertFalse(observations.accept(snapshot(4), for: first, force: true))
        observations.didAct(at: 88)
        XCTAssertNil(observations.rescan(frameSeq: 5))
    }

    func testRequestedRescanPairsIdenticalControlsWithANewFrame() throws {
        var observations = AXObservationQueue()
        let first = try XCTUnwrap(observations.enqueue(frameSeq: 1, captureMs: 10, target: foreground))
        XCTAssertTrue(observations.accept(snapshot(1), for: first))
        let regular = try XCTUnwrap(observations.enqueue(frameSeq: 2, captureMs: 20, target: foreground))
        XCTAssertFalse(observations.accept(snapshot(2), for: regular))
        let refresh = try XCTUnwrap(observations.enqueue(frameSeq: 3, captureMs: 30, target: foreground))
        XCTAssertTrue(observations.accept(snapshot(3), for: refresh, force: true))
        XCTAssertFalse(observations.accept(snapshot(2), for: regular, force: true))
        observations.didAct(at: 40)
        XCTAssertFalse(observations.accept(snapshot(3), for: refresh, force: true))
    }

    func testLiveLabelReadIsLimitedToTheRequestOwnerAndConsumedOnce() {
        var frames = PostActionFrames()
        let area = CGRect(x: 11, y: 32, width: 94, height: 108)
        XCTAssertTrue(frames.request(after: 100, labelsIn: area, owner: 21))
        XCTAssertNil(frames.liveLabelArea(at: 112, pid: 21))
        XCTAssertNil(frames.liveLabelArea(at: 122, pid: 22))
        XCTAssertEqual(frames.liveLabelArea(at: 122, pid: 21), area)
        XCTAssertTrue(frames.publish(at: 122, request: nil))
        XCTAssertNil(frames.liveLabelArea(at: 132, pid: 21))
    }

    func testCursorPreferenceSurvivesAReadAndAModeSwitch() {
        let capture = ScreenCaptureManager(privacyPolicy: PrivacyPolicy(), frameFence: DisplayFrameFence())
        capture.setCaptureTarget(mode: .drive, bundleID: nil, pid: nil)
        capture.setReadingLabels(true)
        XCTAssertFalse(capture.currentSettingsForTesting().cursor)
        capture.setCaptureTarget(mode: .guide, bundleID: nil, pid: nil)
        XCTAssertTrue(capture.currentSettingsForTesting().cursor)
        capture.setCaptureTarget(mode: .drive, bundleID: nil, pid: nil)
        capture.setReadingLabels(true)
        capture.setShowsCursor(false)
        capture.setReadingLabels(false)
        XCTAssertFalse(capture.currentSettingsForTesting().cursor)
    }

    func testQueuedLabelsAndStillFramesCannotCrossTwoAppSwitches() {
        var frames = PostActionFrames()
        let area = CGRect(x: 10, y: 30, width: 400, height: 310)
        XCTAssertTrue(frames.request(after: 100, labelsIn: area, owner: 5))
        let old = frames.pending
        XCTAssertEqual(frames.liveLabelArea(at: 125, pid: 5), area)
        // A frame entered Vision at 125. Another app then took focus and lost it.
        XCTAssertTrue(frames.request(after: 140))
        XCTAssertTrue(frames.request(after: 160))
        XCTAssertFalse(frames.publish(at: 125, request: old))
        XCTAssertFalse(frames.publish(at: 149, request: nil))
        XCTAssertFalse(frames.publish(at: 150, request: .inspect(id: "queued")))
        XCTAssertNil(frames.liveLabelArea(at: 205, pid: 5))
        XCTAssertEqual(frames.decision(at: 205, request: nil), .send)
        XCTAssertTrue(frames.publish(at: 205, request: nil))
    }

    func testLateAXRetryKeepsTheOriginalStillUntilDeliveredOrSuperseded() throws {
        var frames = PostActionFrames()
        let area = CGRect(x: 10, y: 20, width: 40, height: 80)
        let probe = StillFrameRequest.inspect(id: "probe", tier: .standard)
        XCTAssertTrue(frames.request(after: 100, labelsIn: area, owner: 42))
        let original = try XCTUnwrap(frames.pending)
        XCTAssertTrue(frames.canRetry(original, since: 135))
        XCTAssertEqual(frames.liveLabelArea(at: 420, pid: 42), area)
        XCTAssertNil(frames.liveLabelArea(at: 420, pid: 43))
        XCTAssertTrue(frames.canRetry(probe, since: 135))
        XCTAssertTrue(frames.publish(at: 425, request: nil))
        XCTAssertFalse(frames.canRetry(original, since: 135))
        XCTAssertFalse(frames.canRetry(probe, since: 135))

        XCTAssertTrue(frames.request(after: 500))
        let newer = try XCTUnwrap(frames.pending)
        XCTAssertTrue(frames.request(after: 600))
        XCTAssertFalse(frames.canRetry(newer, since: 535))
        XCTAssertFalse(frames.canRetry(probe, since: 535))
    }

    func testPostActionFrameUsesLiveStreamWhenFreshAndDropsLateStill() {
        var frames = PostActionFrames()
        XCTAssertTrue(frames.request(after: 200))
        XCTAssertEqual(frames.decision(at: 199, request: nil), .discard)
        XCTAssertEqual(frames.decision(at: 215, request: nil), .send)
        XCTAssertTrue(frames.publish(at: 215, request: nil))
        XCTAssertFalse(frames.publish(at: 220, request: .postAction(afterMs: 200)))
        XCTAssertFalse(frames.request(after: 210))
        XCTAssertEqual(frames.decision(at: 230, request: nil), .changedOnly)
    }

    func testStillRefreshBypassesIdenticalFrameSuppressionOnceAndCoalescesCommands() {
        var frames = PostActionFrames()
        XCTAssertTrue(frames.request(after: 20))
        XCTAssertTrue(frames.request(after: 30))
        XCTAssertFalse(frames.publish(at: 40, request: .postAction(afterMs: 20)))
        XCTAssertFalse(frames.publish(at: 25, request: .inspect(id: "inspect-old")))
        XCTAssertTrue(frames.publish(at: 50, request: .inspect(id: "inspect-1")))
        XCTAssertEqual(frames.pendingAfterMs, 30)
        let shot = StillFrameRequest.postAction(afterMs: 30)
        XCTAssertEqual(frames.decision(at: 65, request: shot), .send)
        XCTAssertTrue(frames.publish(at: 65, request: shot))
        XCTAssertNil(frames.pendingAfterMs)
        XCTAssertFalse(frames.publish(at: 25, request: .inspect(id: "inspect-old")))
        XCTAssertEqual(frames.decision(at: 64, request: nil), .discard)
        XCTAssertEqual(frames.decision(at: 66, request: nil), .changedOnly)
    }

    func testStandardRefreshCanResampleAnIdleScreenButCannotReplaceANewerFrame() {
        var frames = PostActionFrames()
        let refresh = StillFrameRequest.inspect(id: "rescan", tier: .standard)
        XCTAssertEqual(refresh.tier, .standard)
        XCTAssertTrue(frames.request(after: 200))
        XCTAssertTrue(frames.publish(at: 220, request: nil))
        XCTAssertEqual(frames.decision(at: 230, request: refresh), .send)
        XCTAssertTrue(frames.publish(at: 230, request: refresh))
        XCTAssertFalse(frames.publish(at: 225, request: refresh))
        XCTAssertTrue(frames.request(after: 240))
        XCTAssertFalse(frames.publish(at: 235, request: refresh))
        XCTAssertEqual(frames.pendingAfterMs, 240)
    }

    func testCaptureClockUsesDisplayTimeForQueuedFramesAndRequestTimeForStillImages() {
        let displayTime = CMClockConvertHostTimeToSystemUnits(CMTime(value: 150, timescale: 1_000))
        XCTAssertEqual(ScreenCaptureManager.captureTimeMs(displayTime: displayTime, receivedAt: 300, requestedAt: nil), 150, accuracy: 0.01)
        XCTAssertEqual(ScreenCaptureManager.captureTimeMs(displayTime: displayTime, receivedAt: 300, requestedAt: 270), 270)
        XCTAssertEqual(ScreenCaptureManager.captureTimeMs(displayTime: nil, receivedAt: 300, requestedAt: nil), 300)
    }

    func testOnlyCompletedInputTriggersStandardRefresh() {
        func refresh(_ mode: SkydiveMode, verb: String? = nil, update: StreamingCommandUpdate? = nil) -> Bool {
            ComputerCommandsPayload(
                cmdId: "cmd",
                mode: mode,
                frameSeq: 1,
                frameGen: 1,
                cmds: verb.map { [ComputerCommand(line: $0, verb: $0)] } ?? [],
                streamUpdates: update.map { [$0] }
            ).needsPostActionFrame
        }
        XCTAssertTrue(refresh(.drive, verb: "click"))
        XCTAssertTrue(refresh(.background, verb: "press"))
        XCTAssertFalse(refresh(.dryRun, verb: "press"))
        XCTAssertFalse(refresh(.drive, verb: "inspect"))
        XCTAssertFalse(refresh(.guide, verb: "inspect"))
        XCTAssertFalse(refresh(.drive, update: .init(op: .ready, commandId: "1", commandType: "ink")))
        XCTAssertFalse(refresh(.drive, update: .init(op: .delta, commandId: "2", commandType: "type")))
        XCTAssertTrue(refresh(.drive, update: .init(op: .ready, commandId: "2", commandType: "type")))
    }

    func testDelayedCommandsCannotReplaceTheSelectedModeOrBackgroundTarget() {
        let coordinator = SkydiveCoordinator(socketPath: "/tmp/unconnected-mode", authToken: "fixture", shouldExitOnStop: false)
        var sequence: UInt64 = 0
        func deliver(_ type: String, _ data: [String: JSONValue]) {
            sequence += 1
            coordinator.handleEnvelopeForTesting(WireEnvelope(type: type, id: "test", seq: sequence, ts: 10, data: data))
        }
        deliver("session.created", [
            "mode": .string("background"),
            "target_bundle_id": .string("com.example.Target"),
            "capabilities": .object(["capture": .bool(false)]),
        ])
        let release: [String: JSONValue] = [
            "cmd_id": .string("cleanup"),
            "mode": .string("background"),
            "target_bundle_id": .string("com.example.Prior"),
            "cmds": .array([.object([
                "line": .string("release all"), "verb": .string("release"),
                "args": .array([.string("all")]),
            ])]),
        ]
        deliver("computer.commands", release)
        XCTAssertEqual(coordinator.currentCaptureSettingsForTesting().bundleID, "com.example.Target")
        deliver("settings.response", ["mode": .string("guide")])
        deliver("computer.commands", release)
        XCTAssertEqual(coordinator.currentCaptureSettingsForTesting().mode, .guide)
        deliver("computer.commands", [
            "cmd_id": .string("preview"),
            "mode": .string("drive"),
            "stream_updates": .array([.object([
                "op": .string("cancelled"), "command_id": .string("old"), "command_type": .string("ink"),
            ])]),
        ])
        XCTAssertEqual(coordinator.currentCaptureSettingsForTesting().mode, .guide)
        deliver("computer.commands", ["cmd_id": .string("diagnostic"), "mode": .string("dry-run")])
        XCTAssertEqual(coordinator.currentCaptureSettingsForTesting().mode, .guide)
        XCTAssertNil(coordinator.currentCaptureSettingsForTesting().bundleID)
    }

    func testLiveSettingsUpdateComposerModeAndKeepSameModeTarget() {
        let coordinator = SkydiveCoordinator(socketPath: "/tmp/unconnected-observer", authToken: "fixture", shouldExitOnStop: false)
        func deliver(_ type: String, _ seq: UInt64, _ data: [String: JSONValue]) {
            coordinator.handleEnvelopeForTesting(WireEnvelope(type: type, id: "test", seq: seq, ts: 10, data: data))
        }
        deliver("session.created", 1, [
            "mode": .string("background"),
            "target_bundle_id": .string("com.example.Target"),
            "capabilities": .object(["capture": .bool(false)]),
            "frame_rate": .int(4),
            "shows_cursor": .bool(true),
        ])
        deliver("settings.response", 2, [
            "mode": .string("background"),
            "frame_rate": .int(7),
            "shows_cursor": .bool(false),
        ])
        let background = coordinator.currentCaptureSettingsForTesting()
        XCTAssertEqual(background.mode, .background)
        XCTAssertEqual(background.bundleID, "com.example.Target")
        XCTAssertEqual(background.fps, 7)
        XCTAssertFalse(background.cursor)
        deliver("settings.response", 3, ["mode": .string("guide")])
        deliver("settings.response", 4, ["mode": .string("unknown")])
        let guide = coordinator.currentCaptureSettingsForTesting()
        XCTAssertEqual(guide.mode, .guide)
        XCTAssertNil(guide.bundleID)
        XCTAssertEqual(guide.fps, 7)
        XCTAssertFalse(guide.cursor)
    }

    func testExp03IdlePersistentMotionMaskFiltersOnlyConfirmedIdleMotionAndNeverMissesPopupOrVerification() {
        var mask = IdlePersistentMotionMask(
            gridWidth: 8,
            gridHeight: 8,
            cellDeltaCutoff: 8,
            persistenceStreakThreshold: 3,
            maxMaskedAreaFraction: 0.35
        )
        let base = [UInt8](repeating: 40, count: 64)
        var prev = base

        // Blinking cursor at cell 9 + moving subtitle at cells 50..52 (4 cells / 64 = 6.25% <= 35%)
        func animatedGrid(step: Int, withPopup: Bool = false) -> [UInt8] {
            var g = base
            let lum: UInt8 = (step % 2 == 1) ? 220 : 40
            g[9] = lum
            g[50] = lum
            g[51] = lum
            g[52] = lum
            if withPopup {
                // Single small popup cell at index 28 outside persistent region
                g[28] = 245
            }
            return g
        }

        // 1. Default OFF (`enabled: false`): NEVER suppresses even after 5 consecutive blinks
        for step in 1...5 {
            let cur = animatedGrid(step: step)
            let suppressed = mask.shouldSuppressIdleFrame(
                enabled: false,
                previousGrid: prev,
                currentGrid: cur,
                isIdleBranch: true,
                isExplicitRequest: false,
                displayID: 1,
                frameGen: 1,
                ownerPID: 42,
                axConfirmedUnchanged: true
            )
            XCTAssertFalse(suppressed)
            prev = cur
        }
        XCTAssertEqual(mask.suppressedIdleFrameCount, 0)

        // 2. Enabled (`enabled: true`) on idle branch: warms streak across steps 1..2, suppresses on step >= 3
        mask.reset()
        prev = base
        for step in 1...2 {
            let cur = animatedGrid(step: step)
            XCTAssertFalse(mask.shouldSuppressIdleFrame(
                enabled: true,
                previousGrid: prev,
                currentGrid: cur,
                isIdleBranch: true,
                isExplicitRequest: false,
                displayID: 1,
                frameGen: 1,
                ownerPID: 42,
                axConfirmedUnchanged: true
            ))
            prev = cur
        }
        let step3 = animatedGrid(step: 3)
        XCTAssertTrue(mask.shouldSuppressIdleFrame(
            enabled: true,
            previousGrid: prev,
            currentGrid: step3,
            isIdleBranch: true,
            isExplicitRequest: false,
            displayID: 1,
            frameGen: 1,
            ownerPID: 42,
            axConfirmedUnchanged: true
        ))
        prev = step3
        XCTAssertEqual(mask.suppressedIdleFrameCount, 1)

        // 3. Small 1-cell popup coexisting with blinking cursor/subtitles -> MUST NOT suppress (0 misses!)
        let popupGrid = animatedGrid(step: 4, withPopup: true)
        XCTAssertFalse(mask.shouldSuppressIdleFrame(
            enabled: true,
            previousGrid: prev,
            currentGrid: popupGrid,
            isIdleBranch: true,
            isExplicitRequest: false,
            displayID: 1,
            frameGen: 1,
            ownerPID: 42,
            axConfirmedUnchanged: true
        ))
        prev = popupGrid

        // 4. AX unconfirmed or changed -> MUST NOT suppress
        let step5 = animatedGrid(step: 5)
        XCTAssertFalse(mask.shouldSuppressIdleFrame(
            enabled: true,
            previousGrid: prev,
            currentGrid: step5,
            isIdleBranch: true,
            isExplicitRequest: false,
            displayID: 1,
            frameGen: 1,
            ownerPID: 42,
            axConfirmedUnchanged: false
        ))
        prev = step5

        // 5. Explicit inspect request, command-bound post-action verification (`isIdleBranch == false`),
        //    and display switch (`frameGen: 2`) -> ALL pass straight through!
        let step6 = animatedGrid(step: 6)
        XCTAssertFalse(mask.shouldSuppressIdleFrame(
            enabled: true,
            previousGrid: prev,
            currentGrid: step6,
            isIdleBranch: true,
            isExplicitRequest: true,
            displayID: 1,
            frameGen: 1,
            ownerPID: 42,
            axConfirmedUnchanged: true
        ))
        prev = step6

        let step7 = animatedGrid(step: 7)
        XCTAssertFalse(mask.shouldSuppressIdleFrame(
            enabled: true,
            previousGrid: prev,
            currentGrid: step7,
            isIdleBranch: false,
            isExplicitRequest: false,
            displayID: 1,
            frameGen: 1,
            ownerPID: 42,
            axConfirmedUnchanged: true
        ))
        prev = step7

        let step8 = animatedGrid(step: 8)
        XCTAssertFalse(mask.shouldSuppressIdleFrame(
            enabled: true,
            previousGrid: prev,
            currentGrid: step8,
            isIdleBranch: true,
            isExplicitRequest: false,
            displayID: 2,
            frameGen: 2,
            ownerPID: 42,
            axConfirmedUnchanged: true
        ))
    }

    func testExp03ActionSettlerArrivalRateAnd80msQuietWindowSeparateWebLoadAnimationAndZeroNotification() {
        let base = [UInt8](repeating: 30, count: 64)
        var changed = base
        for i in 0..<16 { changed[i] = 180 }

        var tracker = ActionSettlerArrivalTracker()

        // Case A: Standard AX notification arrives at t=15ms; 80ms quiet window settles at t=96ms (< 120ms baseline)
        var fastMachine = ActionSettlerStateMachine(
            baselineGrid: base,
            targetPID: 99,
            startedAtMs: 0,
            timeoutMs: 300,
            enable80msSettlerQuietWindow: true
        )
        XCTAssertEqual(fastMachine.quietWindowMs, 80.0)
        fastMachine.recordAXEvent(ObservedAXEvent(pid: 99, kind: .focusChanged, timestampMs: 15))
        XCTAssertEqual(fastMachine.ingestFrame(grid: changed, frameSeq: 2, nowMs: 50), .pending)
        let fastDecision = fastMachine.ingestFrame(grid: changed, frameSeq: 3, nowMs: 96)
        XCTAssertEqual(fastDecision, .settled(reason: .axQuietWindow, settledFrameSeq: 3, settleMs: 96))
        XCTAssertEqual(fastMachine.caseCategory, .standardAX)
        XCTAssertTrue(fastMachine.verifiedActionEffect)
        tracker.recordCompletedMachine(fastMachine, decision: fastDecision)

        // Case B: Web-load hold (`isWebLoading == true`) blocks premature 80ms settle until load finishes
        var webMachine = ActionSettlerStateMachine(
            baselineGrid: base,
            targetPID: 99,
            startedAtMs: 0,
            timeoutMs: 500,
            enable80msSettlerQuietWindow: true
        )
        webMachine.setWebLoading(true)
        webMachine.recordAXEvent(ObservedAXEvent(pid: 99, kind: .valueChanged, timestampMs: 10))
        XCTAssertEqual(webMachine.ingestFrame(grid: changed, frameSeq: 2, nowMs: 110), .pending)
        webMachine.setWebLoading(false)
        let webDecision = webMachine.ingestFrame(grid: changed, frameSeq: 3, nowMs: 140)
        XCTAssertEqual(webDecision, .settled(reason: .axQuietWindow, settledFrameSeq: 3, settleMs: 140))
        XCTAssertEqual(webMachine.caseCategory, .webLoad)
        tracker.recordCompletedMachine(webMachine, decision: webDecision)

        // Case C: Continuous animation caps cleanly at `noisyAnimationCapMs` rather than hanging forever
        var animMachine = ActionSettlerStateMachine(
            baselineGrid: base,
            targetPID: 99,
            startedAtMs: 0,
            timeoutMs: 800,
            enable80msSettlerQuietWindow: true,
            noisyAnimationCapMs: 220
        )
        animMachine.recordAXEvent(ObservedAXEvent(pid: 99, kind: .windowCreated, timestampMs: 20))
        var frameA = changed
        var frameB = changed
        for i in 16..<32 { frameA[i] = 10; frameB[i] = 240 }
        XCTAssertEqual(animMachine.ingestFrame(grid: frameA, frameSeq: 2, nowMs: 110), .pending)
        XCTAssertEqual(animMachine.ingestFrame(grid: frameB, frameSeq: 3, nowMs: 170), .pending)
        let animDecision = animMachine.ingestFrame(grid: frameA, frameSeq: 4, nowMs: 245)
        XCTAssertEqual(animDecision, .settled(reason: .axQuietWindow, settledFrameSeq: 4, settleMs: 245))
        XCTAssertTrue(animMachine.continuousAnimationCapped)
        XCTAssertEqual(animMachine.caseCategory, .continuousAnimation)
        tracker.recordCompletedMachine(animMachine, decision: animDecision)

        // Case D: Zero AX notifications AND zero pixel change (`quiet != success`!) -> MUST NOT settle, times out!
        var silentNoOp = ActionSettlerStateMachine(
            baselineGrid: base,
            targetPID: 99,
            startedAtMs: 0,
            timeoutMs: 180,
            enable80msSettlerQuietWindow: true
        )
        XCTAssertEqual(silentNoOp.ingestFrame(grid: base, frameSeq: 2, nowMs: 90), .pending)
        XCTAssertEqual(silentNoOp.ingestFrame(grid: base, frameSeq: 3, nowMs: 150), .pending)
        let silentDecision = silentNoOp.ingestFrame(grid: base, frameSeq: 4, nowMs: 185)
        XCTAssertEqual(silentDecision, .timedOut(elapsed: 185))
        XCTAssertFalse(silentNoOp.verifiedActionEffect)
        XCTAssertEqual(silentNoOp.caseCategory, .zeroAXNotification)
        tracker.recordCompletedMachine(silentNoOp, decision: silentDecision)

        XCTAssertEqual(tracker.totalActions, 4)
        XCTAssertEqual(tracker.actionsWithAXNotifications, 3)
        XCTAssertEqual(tracker.arrivalRate, 0.75, accuracy: 0.0001)
        XCTAssertEqual(tracker.webLoadCases, 1)
        XCTAssertEqual(tracker.continuousAnimationCases, 1)
        XCTAssertEqual(tracker.zeroAXNotificationCases, 1)
        XCTAssertEqual(tracker.standardAXCases, 1)
        XCTAssertEqual(tracker.unverifiedQuietRejections, 1)
    }
}
