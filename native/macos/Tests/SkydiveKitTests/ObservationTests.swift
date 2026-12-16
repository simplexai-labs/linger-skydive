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
}
