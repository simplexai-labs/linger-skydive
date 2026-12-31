import AppKit
import ApplicationServices
import CoreGraphics
import XCTest
@testable import SkydiveKit

final class InputOwnershipTests: XCTestCase {
    @MainActor
    func testLiveScreenInsetsWithoutMovingThePointer() throws {
        guard let directory = ProcessInfo.processInfo.environment["SKYDIVE_SNAPSHOT_DIR"] else { return }
        _ = NSApplication.shared
        let display = try XCTUnwrap(NSScreen.screens.first)
        let screen = CGDisplayBounds(CGMainDisplayID())
        let top = CGPoint(x: screen.midX, y: screen.minY)
        let bottom = CGPoint(x: screen.midX, y: screen.maxY - 0.25)
        let safeTop = try XCTUnwrap(PointerBoundary.destination(top, freeMove: true))
        let safeBottom = try XCTUnwrap(PointerBoundary.destination(bottom, freeMove: true))
        XCTAssertGreaterThan(safeTop.y, top.y)
        XCTAssertNil(PointerBoundary.destination(top))
        XCTAssertEqual(PointerBoundary.destination(safeTop), safeTop)
        XCTAssertEqual(PointerBoundary.destination(safeBottom), safeBottom)
        XCTAssertGreaterThanOrEqual(safeTop.y - top.y,
                                    display.safeAreaInsets.top * screen.height / display.frame.height)
        let data: [String: CGFloat] = [
            "width": screen.width, "height": screen.height, "scale": display.backingScaleFactor,
            "safeAreaTop": display.safeAreaInsets.top, "statusBar": NSStatusBar.system.thickness,
            "insetTop": display.frame.maxY - display.visibleFrame.maxY,
            "insetBottom": display.visibleFrame.minY - display.frame.minY,
            "firstY": safeTop.y, "lastY": safeBottom.y,
        ]
        try JSONEncoder().encode(data).write(to: URL(fileURLWithPath: directory)
            .appendingPathComponent("screen-insets.json"), options: .atomic)
    }

    func testScreenEdgesMoveTheFreePointerButNeverRedirectAnActivation() throws {
        let screen = CGRect(x: 0, y: 0, width: 1512, height: 982)
        let bounds = try XCTUnwrap(PointerBoundary(
            screen: screen, frame: screen, visible: CGRect(x: 0, y: 66, width: 1512, height: 886),
            scale: 2, safeTop: 32, statusBar: 24, hasSystemBars: true, dock: .bottom))
        let menu = CGPoint(x: 400, y: 4)
        let dock = CGPoint(x: 400, y: 945)
        XCTAssertEqual(bounds.destination(menu, freeMove: true), CGPoint(x: 400, y: 33))
        XCTAssertEqual(bounds.destination(dock, freeMove: true), CGPoint(x: 400, y: 915))
        XCTAssertNil(bounds.destination(menu, freeMove: false))
        XCTAssertNil(bounds.destination(dock, freeMove: false))
        XCTAssertEqual(bounds.destination(CGPoint(x: 400, y: 982), freeMove: true), CGPoint(x: 400, y: 915))
        XCTAssertNil(bounds.destination(CGPoint(x: 400, y: 982), freeMove: false))
        XCTAssertNil(bounds.destination(CGPoint(x: 400, y: 983), freeMove: true))
        XCTAssertEqual(bounds.destination(CGPoint(x: 25, y: 915), freeMove: false), CGPoint(x: 25, y: 915))
    }

    func testScreenEdgesScaleSideDocksWithoutBorrowingThePrimaryScreensOrigin() throws {
        let screen = CGRect(x: -1920, y: -480, width: 1920, height: 1080)
        let frame = CGRect(x: -1280, y: 240, width: 1280, height: 720)
        func limits(_ side: PointerBoundary.DockSide, inset: CGFloat, bars: Bool = true) throws -> PointerBoundary {
            let visible = CGRect(x: frame.minX + (side == .left ? inset : 0), y: frame.minY,
                                 width: frame.width - inset, height: frame.height - 28)
            return try XCTUnwrap(PointerBoundary(screen: screen, frame: frame, visible: visible, scale: 1.5,
                                                safeTop: 0, statusBar: 24, hasSystemBars: bars, dock: side))
        }
        let left = try limits(.left, inset: 40)
        XCTAssertEqual(left.minX, -1858)
        XCTAssertEqual(left.minY, -436)
        let right = try limits(.right, inset: 40)
        XCTAssertEqual(right.maxX, -62)
        XCTAssertEqual(right.destination(CGPoint(x: 0, y: 20), freeMove: true), CGPoint(x: -62, y: 20))
        XCTAssertNil(right.destination(CGPoint(x: 0, y: 20), freeMove: false))
        XCTAssertEqual(try limits(.right, inset: 0).maxX, -2)
        let other = try limits(.left, inset: 40, bars: false)
        XCTAssertEqual(other.minX, screen.minX)
        XCTAssertEqual(other.minY, screen.minY)
        let p = CGPoint(x: -1919, y: -475)
        XCTAssertEqual(other.destination(p, freeMove: false), p)
        XCTAssertNil(left.destination(p, freeMove: false))
    }

    func testHoldCannotReuseClippedOrInterruptedPosition() {
        let policy = PrivacyPolicy()
        let executor = CommandExecutor(
            privacyPolicy: policy, frameFence: DisplayFrameFence(), axBuilder: AXSnapshotBuilder(privacyPolicy: policy),
            modifierTracker: ModifierTracker(), inputTap: UserInputTap(), secureInputChecker: { false })
        let generation = executor.currentCancellationGeneration()
        let target = CGPoint(x: 400, y: 48)
        func move(adjusted: Bool, delivered: Bool = true) -> CommandExecutionOutcome? {
            executor.movePointer(to: target, duration: 0, generation: generation, frameGen: 0,
                                 interpolate: false, mode: .background,
                                 destination: adjusted ? nil : .init(pid: 42, windowID: 78)) { _ in delivered }
        }
        func blocked() -> Bool {
            executor.preparePointer(at: target, targetPID: 42, inputPID: 42,
                                    generation: executor.currentCancellationGeneration(), startingHold: true)?.error == "pointer_position_required"
        }
        XCTAssertTrue(blocked())
        XCTAssertNil(move(adjusted: true))
        XCTAssertTrue(blocked())
        XCTAssertNotNil(move(adjusted: false, delivered: false))
        XCTAssertTrue(blocked())
        XCTAssertNil(move(adjusted: false))
        XCTAssertFalse(blocked())
        XCTAssertNotNil(move(adjusted: false, delivered: false))
        XCTAssertTrue(blocked())
        XCTAssertNil(move(adjusted: false))
        _ = executor.cancelCurrentExecution()
        XCTAssertTrue(blocked())
    }

    func testSameCoordinatesCannotTransferAPlacementToAnotherWindowOrMode() {
        let target = SharedPointer.Destination(pid: 72, windowID: 110)
        let placed = SharedPointer.Placement(mode: .drive, destination: target, frameGen: 4, generation: 20)
        func eligible(_ destination: SharedPointer.Destination?, mode: SkydiveMode = .drive,
                      frame: UInt64 = 4, generation: UInt64 = 20) -> Bool {
            placed.matches(.init(button: .left, origin: CGPoint(x: 400, y: 48), mode: mode,
                                 owner: destination?.pid ?? 72, destination: destination,
                                 displayID: 1, frameGen: frame, generation: generation))
        }
        XCTAssertTrue(eligible(target))
        XCTAssertFalse(eligible(nil))
        XCTAssertFalse(eligible(.init(pid: 72, windowID: 111)))
        XCTAssertFalse(eligible(.init(pid: 73, windowID: 110)))
        XCTAssertFalse(eligible(target, mode: .background))
        XCTAssertFalse(eligible(target, frame: 5))
        XCTAssertFalse(eligible(target, generation: 21))
    }

    func testRefusingAnInvalidSegmentAfterMouseDownLeavesAnUnknownEffect() {
        let fence = DisplayFrameFence()
        let frame = fence.recordFrame(displayID: 1, displayRect: CGRect(x: 0, y: 0, width: 900, height: 600),
                                      frameWidth: 900, frameHeight: 600, scale: 1).snapshot
        let policy = PrivacyPolicy()
        var events: [CGEventType] = []
        let tracker = ModifierTracker(releasePermission: { true }) { event, _ in events.append(event.type) }
        let executor = CommandExecutor(
            privacyPolicy: policy, frameFence: fence, axBuilder: AXSnapshotBuilder(privacyPolicy: policy),
            modifierTracker: tracker, inputTap: UserInputTap(),
            frontmostBundleIDProvider: { "com.example.board" }, secureInputChecker: { false })
        let hold = SharedPointer.Hold(button: .left, origin: CGPoint(x: 54, y: 54), mode: .drive,
            owner: 42, destination: nil, displayID: frame.displayID, frameGen: frame.frameGen,
            generation: executor.currentCancellationGeneration())
        XCTAssertTrue(executor.postHeldDown(hold))
        let result = executor.execute(payload: ComputerCommandsPayload(
            cmdId: "invalid-segment", mode: .drive, frameSeq: 1, frameGen: frame.frameGen,
            cmds: [ComputerCommand(line: "move", verb: "move", args: [])]))
        XCTAssertEqual(result.code, .effectUnknown)
        if tracker.currentMouseHold() != nil { executor.cancelHeldMouse(hold) }
        XCTAssertEqual(events, [.leftMouseDown, .leftMouseUp])
    }

    func testStaleCleanupOnlyPostsPairedUpsToTheOriginalReceiver() {
        for mode in [SkydiveMode.drive, .background] {
            let fence = DisplayFrameFence()
            let first = fence.recordFrame(displayID: 1, displayRect: CGRect(x: -800, y: 0, width: 800, height: 600),
                                          frameWidth: 800, frameHeight: 600, scale: 1).snapshot
            let policy = PrivacyPolicy()
            var events: [(CGEvent, pid_t?)] = []
            let tracker = ModifierTracker(releasePermission: { true }) { events.append(($0, $1)) }
            let executor = CommandExecutor(
                privacyPolicy: policy, frameFence: fence, axBuilder: AXSnapshotBuilder(privacyPolicy: policy),
                modifierTracker: tracker, inputTap: UserInputTap(),
                frontmostBundleIDProvider: { "com.apple.keychainaccess" }, secureInputChecker: { true })
            let receiver: pid_t? = mode == .background ? 42 : nil
            let destination = receiver.map { SharedPointer.Destination(pid: $0, windowID: 471) }
            let owner = ModifierTracker.HoldOwner(mode: mode, bundle: "previous", batch: 7)
            let generation = executor.currentCancellationGeneration()
            let hold = SharedPointer.Hold(button: .left, origin: CGPoint(x: -35, y: 61), mode: mode, owner: 42,
                                          destination: destination, displayID: 1, frameGen: first.frameGen,
                                          generation: generation)
            XCTAssertTrue(executor.beginKeyPress(.key("w"), code: 13, flags: [], targetPID: receiver,
                                                 generation: generation, owner: owner) { _, _, _, _ in true })
            XCTAssertTrue(executor.postHeldDown(hold, owner: owner))
            XCTAssertTrue(executor.postHeldDrag(hold, to: CGPoint(x: -95, y: 40)))
            events.removeAll()
            _ = fence.recordFrame(displayID: 2, displayRect: CGRect(x: 0, y: 0, width: 800, height: 600),
                                  frameWidth: 800, frameHeight: 600, scale: 1)
            executor.setBoundTarget(bundleID: "new", pid: 99)
            let cleanup = ComputerCommandsPayload(
                cmdId: "final", mode: mode, frameSeq: 1, frameGen: first.frameGen, targetBundleId: "previous",
                cmds: [ComputerCommand(line: "release all", verb: "release", args: [.string("all")])], batchSeq: 8)
            XCTAssertFalse(fence.validate(commandFrameGen: first.frameGen))
            XCTAssertTrue(cleanup.isHeldInputCleanup)
            XCTAssertTrue(cleanup.isCleanupOnly)
            XCTAssertFalse(cleanup.usesPhysicalHID)
            XCTAssertFalse(cleanup.needsPostActionFrame)
            let result = executor.execute(payload: cleanup, turnGeneration: generation)
            XCTAssertTrue(result.ok)
            XCTAssertNil(result.nackReason)
            XCTAssertEqual(result.observed["via"], "release_all")
            XCTAssertTrue(tracker.snapshotHeld().isEmpty)
            XCTAssertTrue(executor.execute(payload: cleanup, turnGeneration: generation).ok)
            XCTAssertEqual(events.map { $0.0.type }, [.keyUp, .leftMouseUp])
            XCTAssertEqual(events.map { $0.1 }, [receiver, receiver])
            XCTAssertEqual(events.last?.0.location, hold.origin)
            if let destination, let field = CGEventField(rawValue: 91) {
                XCTAssertEqual(events.last?.0.getIntegerValueField(field), Int64(destination.windowID))
            }
            XCTAssertEqual(executor.currentBackgroundTarget().pid, 99)
            XCTAssertEqual(executor.currentBackgroundTarget().bundleID, "new")
        }
    }

    func testOnlyTheSingleUnadornedReleaseAllCanCrossTheDisplayFence() {
        let fence = DisplayFrameFence()
        _ = fence.bumpGeneration()
        _ = fence.bumpGeneration()
        let policy = PrivacyPolicy()
        let tracker = ModifierTracker(releasePermission: { true }) { _, _ in XCTFail("Unexpected up") }
        tracker.markKeyDown("w", code: 13, targetPID: 42)
        let executor = CommandExecutor(
            privacyPolicy: policy, frameFence: fence, axBuilder: AXSnapshotBuilder(privacyPolicy: policy),
            modifierTracker: tracker, inputTap: UserInputTap(), secureInputChecker: { false })
        let release = ComputerCommand(line: "release all", verb: "release", args: [.string("all")])
        let press = ComputerCommand(line: "press tab", verb: "press", args: [.string("tab")])
        func payload(_ cmds: [ComputerCommand], mode: SkydiveMode = .drive, pid: pid_t? = nil,
                     mono: Double? = nil, ntp: Double? = nil, updates: [StreamingCommandUpdate]? = nil,
                     check: String? = nil) -> ComputerCommandsPayload {
            ComputerCommandsPayload(cmdId: "stale", checkId: check, mode: mode, frameSeq: 1, frameGen: 1,
                                    inputCapturePID: pid, cmds: cmds, inputCaptureMonotonicMs: mono,
                                    inputCaptureNtpMs: ntp, streamUpdates: updates)
        }
        for invalid in [
            payload([]), payload([release, press]), payload([press, release]), payload([release, release]),
            payload([release], mode: .guide), payload([release], mode: .dryRun), payload([release], pid: 42),
            payload([release], mono: 1), payload([release], ntp: 1),
            payload([release], updates: [StreamingCommandUpdate(op: .cancelled, commandId: "preview")]),
            payload([release], updates: [StreamingCommandUpdate(op: .ready, commandId: "press", command: press)]),
            payload([ComputerCommand(line: "release w", verb: "release", args: [.string("w")])]),
            payload([ComputerCommand(line: "press tab", verb: "release", args: [.string("all")])]),
            payload([ComputerCommand(line: "release all", verb: "release", args: [.string("all"), .string("w")])]),
            payload([ComputerCommand(line: "release all", verb: "release", args: [.string("all")], clickCount: 2)]),
        ] {
            XCTAssertFalse(invalid.isHeldInputCleanup)
            XCTAssertFalse(invalid.isCleanupOnly)
            XCTAssertEqual(executor.execute(payload: invalid).code, .staleDisplayFrame)
        }
        let checked = payload([release], check: "approval")
        XCTAssertFalse(checked.isHeldInputCleanup)
        XCTAssertEqual(executor.execute(payload: checked).code, .staleContext)
        XCTAssertEqual(tracker.snapshotHeld(), ["key:w"])
    }

    func testCleanupChecksGenerationOwnerSequenceAndPermissionWithoutLosingThePress() {
        var permitted = false
        var receivers: [pid_t?] = []
        let tracker = ModifierTracker(releasePermission: { permitted }) { _, pid in receivers.append(pid) }
        let policy = PrivacyPolicy()
        let executor = CommandExecutor(
            privacyPolicy: policy, frameFence: DisplayFrameFence(), axBuilder: AXSnapshotBuilder(privacyPolicy: policy),
            modifierTracker: tracker, inputTap: UserInputTap())
        let cancelled = executor.currentCancellationGeneration()
        let current = executor.cancelCurrentExecution()
        let owner = ModifierTracker.HoldOwner(mode: .background, bundle: "app", batch: 3)
        XCTAssertTrue(executor.beginKeyPress(.modifier("shift"), code: 56, flags: .maskShift, targetPID: 42,
                                             generation: current, owner: owner) { _, _, _, _ in true })
        func payload(_ batch: UInt64, mode: SkydiveMode = .background, bundle: String = "app") -> ComputerCommandsPayload {
            ComputerCommandsPayload(cmdId: "final", mode: mode, frameSeq: 1, frameGen: 1, targetBundleId: bundle,
                                    cmds: [ComputerCommand(line: "release all", verb: "release", args: [.string("all")])],
                                    batchSeq: batch)
        }
        XCTAssertEqual(executor.execute(payload: payload(4), turnGeneration: cancelled).code, .cancelled)
        XCTAssertEqual(executor.execute(payload: payload(2)).code, .staleContext)
        XCTAssertEqual(executor.execute(payload: payload(3)).code, .staleContext)
        XCTAssertEqual(executor.execute(payload: payload(4, mode: .drive)).code, .staleContext)
        XCTAssertEqual(executor.execute(payload: payload(4, bundle: "new")).code, .staleContext)
        let denied = executor.execute(payload: payload(4))
        XCTAssertFalse(denied.ok)
        XCTAssertEqual(denied.code, .tccDenied)
        XCTAssertNil(denied.nackReason)
        XCTAssertEqual(denied.heldModifiers, ["shift"])
        XCTAssertEqual(tracker.snapshotHeld(), ["shift"])
        XCTAssertTrue(receivers.isEmpty)
        permitted = true
        XCTAssertTrue(executor.execute(payload: payload(5)).ok)
        XCTAssertEqual(receivers, [42])
        XCTAssertTrue(tracker.snapshotHeld().isEmpty)
    }

    func testBoundaryAndNormalReleaseRetainHoldsUntilPermissionReturns() {
        var permitted = false
        var events: [CGEventType] = []
        let tracker = ModifierTracker(releasePermission: { permitted }) { event, _ in events.append(event.type) }
        let policy = PrivacyPolicy()
        let executor = CommandExecutor(
            privacyPolicy: policy, frameFence: DisplayFrameFence(), axBuilder: AXSnapshotBuilder(privacyPolicy: policy),
            modifierTracker: tracker, inputTap: UserInputTap(),
            frontmostBundleIDProvider: { "test.fixture" }, secureInputChecker: { false })
        let action = ComputerCommandsPayload(
            cmdId: "manual", mode: .drive, frameSeq: 1, frameGen: 1,
            cmds: [ComputerCommand(line: "release all", verb: "release", args: [.string("all")])],
            inputCaptureMonotonicMs: 1)
        XCTAssertFalse(action.isHeldInputCleanup)
        tracker.markMouseDown("left", at: CGPoint(x: 20, y: 80))
        XCTAssertTrue(tracker.releaseIfPermitted().isEmpty)
        let denied = executor.execute(payload: action)
        XCTAssertEqual(denied.code, .tccDenied)
        XCTAssertFalse(denied.ok)
        XCTAssertEqual(tracker.snapshotHeld(), ["mouse:left"])
        XCTAssertTrue(events.isEmpty)
        permitted = true
        XCTAssertTrue(executor.execute(payload: action).ok)
        XCTAssertEqual(events, [.mouseMoved, .leftMouseUp])
        tracker.markKeyDown("w", code: 13, targetPID: 42)
        XCTAssertEqual(tracker.releaseIfPermitted(), ["key:w"])
        XCTAssertTrue(tracker.releaseIfPermitted().isEmpty)
        XCTAssertEqual(events, [.mouseMoved, .leftMouseUp, .keyUp])
        permitted = false
        tracker.markModifierDown("shift")
        XCTAssertEqual(tracker.releaseAIHeldOnly(postEvents: false), ["shift"])
        XCTAssertTrue(tracker.snapshotHeld().isEmpty)
        XCTAssertEqual(events.count, 3)
    }

    func testExplicitMoveUsesGlobalPointDistanceAndRejectsOverBudgetBeforeAnimation() {
        let policy = PrivacyPolicy()
        let fence = DisplayFrameFence()
        _ = fence.recordFrame(displayID: 1, displayRect: CGRect(x: -90, y: 0, width: 1000, height: 1000),
                              frameWidth: 2000, frameHeight: 2000, scale: 2)
        let executor = CommandExecutor(
            privacyPolicy: policy, frameFence: fence, axBuilder: AXSnapshotBuilder(privacyPolicy: policy),
            modifierTracker: ModifierTracker(), inputTap: UserInputTap(),
            frontmostBundleIDProvider: { "com.example.FixtureApp" }, secureInputChecker: { false })
        executor.setPointerSpeedMode(.fast)
        func move(_ x: Double, speed: JSONValue) -> CommandExecutionOutcome {
            let cmd = ComputerCommand(line: "move", verb: "move", args: [.double(x), .int(400), speed],
                                      target: CommandTargetPoint(x: x, y: 400, display: 1, space: "norm1000"))
            return executor.execute(payload: ComputerCommandsPayload(
                cmdId: "move", mode: .dryRun, frameSeq: 1, frameGen: 1, cmds: [cmd]))
        }
        for speed: JSONValue in [.double(.nan), .double(.infinity), .double(0.9), .int(0), .string("1")] {
            XCTAssertEqual(move(800, speed: speed).error, "invalid_move_speed")
        }
        // The virtual cursor starts at global (400,400). Rejecting a target must leave that origin intact.
        XCTAssertEqual(move(600, speed: .int(1)).error, "move_duration_exceeded")
        XCTAssertTrue(move(500, speed: .int(1)).ok)
        XCTAssertEqual(move(511, speed: .int(1)).error, "move_duration_exceeded")
    }

    func testPhysicalTakeoverAndDisplayChangesStopMovementBeforeTheEndpoint() {
        let policy = PrivacyPolicy()
        let fence = DisplayFrameFence()
        let executor = CommandExecutor(
            privacyPolicy: policy, frameFence: fence, axBuilder: AXSnapshotBuilder(privacyPolicy: policy),
            modifierTracker: ModifierTracker(), inputTap: UserInputTap(), secureInputChecker: { false })
        let target = CGPoint(x: 1200, y: 50)
        var sent: [CGPoint] = []
        let gen = executor.currentCancellationGeneration()
        let partial = executor.movePointer(to: target, duration: 10, generation: gen, frameGen: 0,
                                           interpolate: true) { point in
            sent.append(point)
            executor.recordInterruption()
            return true
        }
        XCTAssertEqual(partial?.code, .effectUnknown)
        XCTAssertEqual(sent.count, 1)
        XCTAssertFalse(sent.contains(target))
        let cancelled = executor.movePointer(to: target, duration: 10, generation: gen, frameGen: 0,
                                             interpolate: false) { point in sent.append(point); return true }
        XCTAssertEqual(cancelled?.code, .cancelled)
        _ = fence.bumpGeneration()
        let stale = executor.movePointer(to: target, duration: 0, generation: executor.currentCancellationGeneration(),
                                         frameGen: 0, interpolate: false) { point in sent.append(point); return true }
        XCTAssertEqual(stale?.code, .staleContext)
        XCTAssertEqual(sent.count, 1)
    }

    func testSharedPointerRequiresTheSameForegroundWindowAtBothEnds() {
        let bounds = CGRect(x: -480, y: 10, width: 480, height: 400)
        let target = SharedPointer.Window(id: 11, owner: 20, layer: 0, bounds: bounds)
        let overlay = SharedPointer.Window(id: 50, owner: 42, layer: 30, bounds: bounds)
        let menu = SharedPointer.Window(id: 91, owner: 20, layer: 12, bounds: bounds)
        let other = SharedPointer.Window(id: 14, owner: 21, layer: 0, bounds: bounds)
        let adjacent = SharedPointer.Window(id: 15, owner: 20, layer: 0, bounds: bounds.offsetBy(dx: 480, dy: 0))
        func recipient(_ windows: [SharedPointer.Window], end: CGPoint? = nil, front: pid_t = 20) -> SharedPointer.Destination? {
            SharedPointer.target(from: CGPoint(x: -30, y: 85), to: end, captured: 20, front: front, own: 42, windows: windows)
        }
        let route = SharedPointer.Destination(pid: 20, windowID: 11)
        XCTAssertEqual(recipient([overlay, target]), route)
        XCTAssertEqual(recipient([target], end: CGPoint(x: -10, y: 70)), route)
        let sheet = SharedPointer.Window(id: 12, owner: 20, layer: 0, bounds: bounds)
        XCTAssertNotEqual(recipient([sheet, target]), route)
        XCTAssertNil(recipient([menu, target]))
        XCTAssertNil(recipient([other, target]))
        XCTAssertNil(recipient([target, adjacent], end: CGPoint(x: 10, y: 85)))
        XCTAssertNil(recipient([target], front: 21))
    }

    func testActualWindowHitDistinguishesTransparentSurfacesFromCoveredControls() {
        let bounds = CGRect(x: -100, y: 10, width: 950, height: 600)
        let point = CGPoint(x: -30, y: 85)
        let hud = SharedPointer.Window(id: 8, owner: 42, layer: 104, bounds: bounds)
        let transparent = SharedPointer.Window(id: 9, owner: 17, layer: 21, bounds: bounds)
        let covered = SharedPointer.Window(id: 10, owner: 30, layer: 0, bounds: bounds)
        let sheet = SharedPointer.Window(id: 11, owner: 30, layer: 0, bounds: bounds)
        let stack = [hud, transparent, sheet, covered]
        func live(_ id: CGWindowID, end: CGPoint? = nil) -> [SharedPointer.Window] {
            SharedPointer.foreground(id: id, at: point, to: end, own: 42, windows: stack)
        }
        XCTAssertEqual(SharedPointer.target(from: point, captured: 30, front: 30, own: 42,
                                            windows: live(10))?.windowID, 10)
        XCTAssertEqual(live(11).first?.id, 11)
        XCTAssertEqual(SharedPointer.globalCheck(at: point, expectedOwner: 30, own: 42,
                                                 windows: live(9), isProtected: { _ in false }), .stale)
        XCTAssertTrue(live(8).isEmpty)
        XCTAssertTrue(live(0).isEmpty)
        XCTAssertTrue(live(12).isEmpty)
        XCTAssertTrue(live(10, end: CGPoint(x: 880, y: 85)).isEmpty)
    }

    func testGlobalFallbackRefusesProtectedFloatingWindowsAndCoveredElementOwners() {
        let bounds = CGRect(x: -500, y: 10, width: 500, height: 400)
        let target = SharedPointer.Window(id: 11, owner: 20, layer: 0, bounds: bounds)
        let overlay = SharedPointer.Window(id: 12, owner: 42, layer: 45, bounds: bounds)
        let floating = SharedPointer.Window(id: 13, owner: 51, layer: 24, bounds: bounds)
        let unrelated = SharedPointer.Window(id: 14, owner: 60, layer: 12, bounds: bounds)
        func check(_ stack: [SharedPointer.Window], owner: pid_t? = nil) -> SharedPointer.GlobalCheck {
            SharedPointer.globalCheck(at: CGPoint(x: -200, y: 110), expectedOwner: owner,
                                      own: 42, windows: stack, isProtected: { $0 == 51 })
        }
        XCTAssertEqual(check([overlay, target], owner: 20), .allowed)
        XCTAssertEqual(check([overlay, floating, target]), .protectedApp)
        XCTAssertEqual(check([unrelated, target], owner: 20), .stale)
        XCTAssertEqual(check([floating, target], owner: 20), .stale)
        let menu = SharedPointer.Window(id: 15, owner: 20, layer: 12, bounds: bounds)
        let pin = SharedPointer.Destination(pid: menu.owner, windowID: menu.id)
        for top in [menu, target, unrelated] {
            let check = SharedPointer.globalCheck(at: CGPoint(x: -200, y: 110), expectedOwner: nil, pinned: pin,
                                                  own: 42, windows: [top], isProtected: { _ in false })
            XCTAssertEqual(check, top.id == menu.id ? .allowed : .stale)
        }
        XCTAssertEqual(check([], owner: 20), .stale)
        XCTAssertEqual(check([]), .stale)
    }

    func testSplitDragCannotChangeDisplayWindowOrChannel() {
        let rect = CGRect(x: -900, y: 0, width: 900, height: 700)
        let start = CGPoint(x: -410, y: 250)
        let target = SharedPointer.Window(id: 11, owner: 20, layer: 0, bounds: rect)
        let cover = SharedPointer.Window(id: 12, owner: 25, layer: 10, bounds: rect)
        let sheet = SharedPointer.Window(id: 13, owner: 20, layer: 0, bounds: rect)
        let snapshot = DisplayFrameSnapshot(frameGen: 3, displayID: 9, displayRect: rect,
                                            frameWidth: 1800, frameHeight: 1400, scale: 2)
        func accepts(_ windows: [SharedPointer.Window], mode: SkydiveMode = .drive, display: UInt32 = 9,
                     generation: UInt64 = 4, point: CGPoint = CGPoint(x: -300, y: 80),
                     destination: SharedPointer.Destination? = .init(pid: 20, windowID: 11)) -> Bool {
            let hold = SharedPointer.Hold(button: .left, origin: start, mode: mode, owner: 20,
                                          destination: destination, displayID: 9, frameGen: 3, generation: 4)
            return hold.accepts(point, mode: mode, captured: 20, display: display, snapshot: snapshot,
                                generation: generation, front: 20, own: 42, windows: windows)
        }
        XCTAssertTrue(accepts([target]))
        XCTAssertFalse(accepts([target], display: 7))
        XCTAssertFalse(accepts([target], generation: 5))
        XCTAssertFalse(accepts([target], point: CGPoint(x: 20, y: 80)))
        XCTAssertFalse(accepts([cover, target]))
        XCTAssertFalse(accepts([cover, target], destination: nil))
        XCTAssertFalse(accepts([sheet, target]))
        XCTAssertTrue(accepts([cover, target], mode: .background))
        XCTAssertFalse(accepts([sheet, target], mode: .background))
        XCTAssertFalse(accepts([target], mode: .background, destination: nil))
    }

    func testForegroundPointerRespectsOverlayInteractionAndOwnership() {
        final class Overlay: OverlayCommandVisuals {
            var prepared: [CGPoint] = []
            func prepareForPointerInput(at point: CGPoint) -> Bool {
                prepared.append(point)
                return false
            }
            func animateCursorMove(to point: CGPoint, duration: TimeInterval) {}
            func animateCursorClick(at point: CGPoint) {}
            func drawInk(payload: InkDrawPayload) {}
            func clearInk() {}
            func speakText(_ text: String) {}
        }
        let policy = PrivacyPolicy()
        let overlay = Overlay()
        let executor = CommandExecutor(
            privacyPolicy: policy, frameFence: DisplayFrameFence(),
            axBuilder: AXSnapshotBuilder(privacyPolicy: policy),
            modifierTracker: ModifierTracker(), inputTap: UserInputTap(),
            visuals: overlay, frontmostPIDProvider: { 51 }
        )
        executor.pointerBoundaryOverride = { point, _, _ in point }
        let gen = executor.currentCancellationGeneration()
        let point = CGPoint(x: 18, y: 43)
        XCTAssertEqual(executor.preparePointer(at: point, targetPID: nil, inputPID: 51, generation: gen)?.code, .staleContext)
        XCTAssertNil(executor.preparePointer(at: point, targetPID: 32, inputPID: 32, generation: gen))
        XCTAssertEqual(executor.preparePointer(at: point, targetPID: nil, inputPID: 51, generation: gen + 1)?.code, .cancelled)
        XCTAssertEqual(overlay.prepared, [point])
        executor.setVisuals(nil)
        XCTAssertEqual(executor.preparePointer(at: point, targetPID: nil, inputPID: 32, generation: gen)?.code, .staleContext)
        XCTAssertNil(executor.preparePointer(at: point, targetPID: nil, inputPID: 51, generation: gen))
    }

    func testCoveredPointerTargetDisplacesOnlyTheCapsuleThatWouldCatchIt() {
        for screen in [CGRect(x: 0, y: 24, width: 1512, height: 880),
                       CGRect(x: -1920, y: -300, width: 1920, height: 1080)] {
            for y in [screen.minY + 24, screen.maxY - 58] {
                let anchor = CGRect(x: screen.midX - 132, y: y, width: 264, height: 42)
                let point = CGPoint(x: anchor.midX, y: anchor.midY)
                let displaced = OverlayWindowController.capsuleFrame(anchor, avoidingY: point.y, in: screen)
                XCTAssertTrue(screen.contains(displaced))
                XCTAssertFalse(displaced.contains(point))
                let idle = anchor.insetBy(dx: 22, dy: 0)
                let compact = OverlayWindowController.capsuleFrame(idle, avoidingY: point.y, in: screen)
                XCTAssertEqual(compact.midY, displaced.midY)
                let next = CGPoint(x: displaced.midX, y: displaced.midY)
                XCTAssertEqual(OverlayWindowController.capsuleFrame(anchor, avoidingY: next.y, in: screen), anchor)
            }
        }
    }

    func testWebEditorsRequireVerifiedValueWithoutWritingTheSelection() throws {
        // AXSelectedText can report success on an empty browser textarea
        // even though no text reaches the page. A lost write must not replay.
        for applies in [true, false] {
            var writes: [String] = []
            var field = ""
            let input = "\u{9EC4}\u{4EC1}\u{52CB}"
            let result = AXSnapshotBuilder.insertText(
                input, webEditor: true, canAct: { true }, isSettable: { _ in true },
                value: { field }, selection: { nil }, write: { attribute, value in
                    writes.append(attribute)
                    if applies && attribute == kAXValueAttribute { field = value }
                    return .success
                }
            )
            XCTAssertEqual(writes, [kAXValueAttribute])
            if applies { try result.get(); XCTAssertEqual(field, input) }
            else { XCTAssertThrowsError(try result.get()) { XCTAssertEqual($0 as? AXExecutionError, .effectUnknown) } }
        }
        let nonempty = AXSnapshotBuilder.insertText(
            "x", webEditor: true, canAct: { true }, isSettable: { _ in true },
            value: { "draft" }, selection: { nil },
            write: { _, _ in XCTFail("Do not overwrite an existing rich-text draft"); return .success }
        )
        guard case .failure(.actionUnsupported) = nonempty else { return XCTFail("Require bound key delivery") }
        for role in ["AXTextArea", "AXComboBox", "AXTextField", "AXSearchField"] {
            XCTAssertTrue(AXSnapshotBuilder.needsValueReadback(role: role, webEditor: true))
        }
        XCTAssertFalse(AXSnapshotBuilder.needsValueReadback(role: "AXTextArea", webEditor: false))
    }

    func testTypeRejectsActionControlsWithoutLosingTextAndEditableWebFields() {
        for role in ["AXButton", "AXCheckBox", "AXLink", "AXMenuItem"] {
            XCTAssertEqual(
                AXSnapshotBuilder.typeTargetError(role: role, canSetSelectedText: true),
                .staleTarget("not_text_input")
            )
        }
        for role in ["AXTextField", "AXSearchField", "AXTextArea", "AXComboBox"] {
            XCTAssertNil(AXSnapshotBuilder.typeTargetError(role: role, canSetSelectedText: false))
        }
        XCTAssertNil(AXSnapshotBuilder.typeTargetError(role: "AXWebArea", canSetSelectedText: true))
        XCTAssertEqual(
            AXSnapshotBuilder.typeTargetError(role: "AXWebArea", canSetSelectedText: false),
            .staleTarget("not_text_input")
        )
    }

    func testAXKeyTimeoutIsTerminalAndCannotPostAnotherKey() throws {
        let policy = PrivacyPolicy()
        let executor = CommandExecutor(
            privacyPolicy: policy, frameFence: DisplayFrameFence(),
            axBuilder: AXSnapshotBuilder(privacyPolicy: policy),
            modifierTracker: ModifierTracker(), inputTap: UserInputTap()
        )
        for via in ["ax-confirm", "ax-cancel", "ax-select-all", "ax-delete"] {
            let timeout = try XCTUnwrap(AXSnapshotBuilder.keyActionResult(.cannotComplete, via: via))
            let outcome = try XCTUnwrap(executor.backgroundAXOutcome(
                timeout, pid: 42, generation: executor.currentCancellationGeneration()
            ))
            XCTAssertFalse(outcome.ok)
            XCTAssertEqual(outcome.code, .effectUnknown)
            XCTAssertEqual(AXSnapshotBuilder.keyActionResult(.success, via: via), .handled(via))
            XCTAssertNil(AXSnapshotBuilder.keyActionResult(.actionUnsupported, via: via))
        }
    }

    func testComboKeepsPreviouslyHeldModifierAndUsesOnlyTargetFlags() throws {
        let policy = PrivacyPolicy()
        let tracker = ModifierTracker { _, _ in XCTFail("Unexpected emergency release") }
        let executor = CommandExecutor(
            privacyPolicy: policy, frameFence: DisplayFrameFence(),
            axBuilder: AXSnapshotBuilder(privacyPolicy: policy),
            modifierTracker: tracker, inputTap: UserInputTap()
        )
        let tab = try XCTUnwrap(KeyboardLayout.shared.resolveStroke("tab")?.code)
        let generation = executor.currentCancellationGeneration()
        tracker.markModifierDown("cmd", targetPID: 51)
        for target: pid_t? in [nil, 41] {
            tracker.markModifierDown("shift", targetPID: target)
            for combo in ["shift+tab", "tab"] {
                var events: [Bool] = []
                XCTAssertEqual(executor.postKeyCombo(combo, targetPID: target, generation: generation) { code, down, flags, pid in
                    XCTAssertEqual(code, tab)
                    XCTAssertEqual(pid, target)
                    XCTAssertEqual(flags, .maskShift)
                    events.append(down)
                    return true
                }, .complete)
                XCTAssertEqual(events, [true, false])
            }
            XCTAssertNotNil(tracker.takePress(.modifier("shift"), preferredPID: target, exactPID: true))
        }
        XCTAssertEqual(tracker.snapshotHeld(), ["cmd"])
        let effective = (tracker.activeModifiers(targetPID: 51) + ["tab"]).joined(separator: "+")
        XCTAssertEqual(ModePolicy.backgroundShortcutError(effective), "background_mode_global_shortcut_denied")
    }

    func testStopDuringComboPreventsFurtherDownsAndReleasesEachKeyOnce() throws {
        let policy = PrivacyPolicy()
        let shift = try XCTUnwrap(ModifierTracker.keyCodeForModifier("shift"))
        let option = try XCTUnwrap(ModifierTracker.keyCodeForModifier("option"))
        let tab = try XCTUnwrap(KeyboardLayout.shared.resolveStroke("tab")?.code)
        for stopAfter in [shift, option, tab] {
            for emergencyDrain in [false, true] {
                var downs: [CGKeyCode] = []
                var ups: [CGKeyCode] = []
                let tracker = ModifierTracker { event, pid in
                    XCTAssertEqual(pid, 41)
                    ups.append(CGKeyCode(event.getIntegerValueField(.keyboardEventKeycode)))
                }
                let executor = CommandExecutor(
                    privacyPolicy: policy, frameFence: DisplayFrameFence(),
                    axBuilder: AXSnapshotBuilder(privacyPolicy: policy),
                    modifierTracker: tracker, inputTap: UserInputTap()
                )
                let completed = executor.postKeyCombo(
                    "shift+option+tab", targetPID: 41, generation: executor.currentCancellationGeneration()
                ) { code, down, _, pid in
                    XCTAssertEqual(pid, 41)
                    if !down { ups.append(code); return true }
                    downs.append(code)
                    if code == stopAfter {
                        executor.recordInterruption()
                        if emergencyDrain { _ = tracker.releaseAIHeldOnly() }
                    }
                    return true
                }
                XCTAssertEqual(completed, .partial)
                XCTAssertEqual(downs, stopAfter == shift ? [shift] : stopAfter == option ? [shift, option] : [shift, option, tab])
                XCTAssertEqual(ups.sorted(), downs.sorted())
                XCTAssertTrue(tracker.snapshotHeld().isEmpty)
            }
        }
    }

    func testStopDuringAXQueryPreventsWriteAndSyntheticFallback() {
        let policy = PrivacyPolicy()
        let executor = CommandExecutor(
            privacyPolicy: policy, frameFence: DisplayFrameFence(),
            axBuilder: AXSnapshotBuilder(privacyPolicy: policy),
            modifierTracker: ModifierTracker(), inputTap: UserInputTap()
        )
        for selectedText in [true, false] {
            let generation = executor.currentCancellationGeneration()
            let result = AXSnapshotBuilder.insertText(
                "x", canAct: { executor.currentCancellationGeneration() == generation },
                isSettable: { attribute in
                    if selectedText { executor.recordInterruption() }
                    return selectedText || attribute == kAXValueAttribute
                },
                value: { "old" },
                selection: {
                    executor.recordInterruption()
                    return CFRange(location: 3, length: 0)
                },
                write: { _, _ in XCTFail("Unexpected write after interruption"); return .success }
            )
            XCTAssertThrowsError(try result.get()) { XCTAssertEqual($0 as? AXExecutionError, .cancelled) }
            let stale = executor.backgroundAXOutcome(.unsupported, pid: 42, generation: generation)
            XCTAssertEqual(stale?.status, .skipped)
            XCTAssertEqual(stale?.code, .cancelled)
            XCTAssertNil(executor.backgroundAXOutcome(
                .unsupported, pid: 42, generation: executor.currentCancellationGeneration()
            ))
        }
    }

    func testAXSelectionWriteNeverRetriesWhileReadbackLags() throws {
        for outcome in [AXError.success, .cannotComplete] {
            var writes: [String] = []
            let result = AXSnapshotBuilder.insertText(
                "new", canAct: { true }, isSettable: { _ in true },
                value: { XCTFail("A delayed value must not trigger reinsertion"); return "old" },
                selection: { nil },
                write: { attribute, text in
                    writes.append(attribute)
                    XCTAssertEqual(text, "new")
                    return outcome
                }
            )
            if outcome == .success {
                try result.get()
            } else {
                XCTAssertThrowsError(try result.get()) {
                    XCTAssertEqual($0 as? AXExecutionError, .effectUnknown)
                }
            }
            XCTAssertEqual(writes, [kAXSelectedTextAttribute])
        }
    }

    func testPlainFieldRequiresReadbackAndDoesNotReplayAnUnconfirmedWrite() throws {
        for delay in [0, 1, 100] {
            var writes: [String] = []
            var readsAfterWrite = 0
            let result = AXSnapshotBuilder.insertText(
                "ABC", singleLine: true, canAct: { true }, isSettable: { _ in true },
                value: {
                    guard !writes.isEmpty else { return "old" }
                    readsAfterWrite += 1
                    return readsAfterWrite > delay ? "ABC" : "old"
                },
                selection: { CFRange(location: 0, length: 3) },
                write: { attribute, text in
                    writes.append(attribute)
                    XCTAssertEqual(text, "ABC")
                    return .success
                }
            )
            XCTAssertEqual(writes, [kAXValueAttribute])
            if delay == 100 {
                XCTAssertThrowsError(try result.get()) {
                    XCTAssertEqual($0 as? AXExecutionError, .effectUnknown)
                }
            } else {
                try result.get()
                XCTAssertGreaterThan(readsAfterWrite, delay)
            }
        }
    }

    func testPlainFieldRejectsInterveningEditsAndCancellationDuringVerification() {
        for changed in [true, false] {
            var active = true
            var reads = 0
            var writes = 0
            let result = AXSnapshotBuilder.insertText(
                "new", singleLine: true, canAct: { active }, isSettable: { _ in true },
                value: {
                    reads += 1
                    if writes > 0 { active = false }
                    return changed && reads > 1 ? "edit" : ""
                },
                selection: { CFRange(location: 0, length: 0) },
                write: { _, _ in writes += 1; return .success }
            )
            XCTAssertEqual(writes, changed ? 0 : 1)
            XCTAssertThrowsError(try result.get()) {
                XCTAssertEqual($0 as? AXExecutionError, changed ? .staleTarget("field_changed") : .effectUnknown)
            }
        }
    }

    func testKeyboardReceiptRequiresSameFocusAndTheWholeUTF16Value() {
        let original = "A🎤B"
        XCTAssertEqual(AXSnapshotBuilder.expectedInsertion(
            before: original, selected: CFRange(location: 1, length: 2), text: "Mic"
        ), "AMicB")
        XCTAssertNil(AXSnapshotBuilder.expectedInsertion(
            before: original, selected: CFRange(location: 2, length: 1), text: "partial"
        ))
        XCTAssertNil(AXSnapshotBuilder.expectedInsertion(
            before: "e\u{301}!", selected: CFRange(location: 1, length: 0), text: "partial"
        ))
        XCTAssertNil(AXSnapshotBuilder.expectedInsertion(before: original, selected: nil, text: "unknown"))
        var values = ["AMicB", "AM", "A"]
        XCTAssertTrue(AXSnapshotBuilder.awaitValue("AMicB", canAct: { true }, read: { values.popLast() }))
        var focused = true
        XCTAssertFalse(AXSnapshotBuilder.awaitValue("AMicB", canAct: { focused }, read: {
            focused = false
            return "AMicB"
        }))
        XCTAssertFalse(AXSnapshotBuilder.awaitValue("AMicB", canAct: { true }, read: { nil }))
    }

    func testAXValueFallbackPreservesTextBeyondPreviewAndHonorsUTF16Caret() throws {
        let prefix = String(repeating: "a", count: 5000) + "\u{1F4CC}"
        for length in [0, 3] {
            var writes: [String] = []
            try AXSnapshotBuilder.insertText(
                "new", canAct: { true }, isSettable: { $0 == kAXValueAttribute },
                value: { prefix + "old-tail" },
                selection: { CFRange(location: prefix.utf16.count, length: length) },
                write: { attribute, text in
                    XCTAssertEqual(attribute, kAXValueAttribute)
                    writes.append(text)
                    return .success
                }
            ).get()
            XCTAssertEqual(writes, [prefix + (length == 0 ? "newold-tail" : "new-tail")])
        }
    }

    func testAXValueFallbackNeverOverwritesUnreadableOrChangedText() {
        for current in [nil, "short"] {
            let result = AXSnapshotBuilder.insertText(
                "new", canAct: { true }, isSettable: { $0 == kAXValueAttribute },
                value: { current }, selection: { CFRange(location: 10, length: 0) },
                write: { _, _ in XCTFail("Unexpected full replacement"); return .success }
            )
            XCTAssertThrowsError(try result.get()) {
                XCTAssertEqual($0 as? AXExecutionError, current == nil ? .actionUnsupported("AXType") : .staleTarget("selection_changed"))
            }
        }
    }

    func testOverlappingBackgroundWindowsCannotRedirectSecondClickOrScroll() throws {
        let policy = PrivacyPolicy()
        let executor = CommandExecutor(
            privacyPolicy: policy, frameFence: DisplayFrameFence(),
            axBuilder: AXSnapshotBuilder(privacyPolicy: policy),
            modifierTracker: ModifierTracker(), inputTap: UserInputTap()
        )
        let generation = executor.currentCancellationGeneration()
        let bounds = CGRect(x: 40, y: 40, width: 150, height: 100)
        let point = CGPoint(x: 70, y: 70)
        let first = SharedPointer.Window(id: 11, owner: 20, layer: 0, bounds: bounds)
        let second = SharedPointer.Window(id: 12, owner: 20, layer: 0, bounds: bounds)
        var windows = [first, second]
        let target = try XCTUnwrap(SharedPointer.backgroundTarget(at: point, pid: 20, windows: windows))
        XCTAssertFalse(target.matchesBackground(at: .zero, windows: windows))
        XCTAssertFalse(target.matchesBackground(at: point, windows: []))
        var sent = 0
        func dispatch() -> Bool {
            guard target.matchesBackground(at: point, windows: windows) else { return false }
            sent += 1
            windows = [second]
            return true
        }
        let clicks = executor.sendClickSteps(count: 2, generation: generation) { _ in dispatch() }
        XCTAssertEqual(sent, 1)
        XCTAssertEqual(clicks, .partial)
        let stale = CommandExecutionOutcome(ok: false, error: "stale_context", status: .skipped, code: .staleContext)
        let partial = try XCTUnwrap(clicks.failure(beforeStart: stale))
        let result = executor.checkedClickOutcome(partial, superseded: true, generation: generation)
        XCTAssertEqual(result.code, .effectUnknown)
        XCTAssertNil(result.observed["skipped_before_down"])
        let before = executor.checkedClickOutcome(stale, superseded: true, generation: generation)
        XCTAssertEqual(before.observed["skipped_before_down"], "image_superseded")
        windows = [first, second]
        let scroll = executor.sendScrollSteps(dx: 0, dy: 360, generation: generation) { _, _ in dispatch() }
        XCTAssertEqual(sent, 2)
        XCTAssertEqual(scroll, .partial)
        XCTAssertEqual(scroll.failure(beforeStart: stale)?.code, .effectUnknown)
    }

    func testInterruptionBetweenClicksPreventsNextMouseDown() {
        let policy = PrivacyPolicy()
        let executor = CommandExecutor(
            privacyPolicy: policy, frameFence: DisplayFrameFence(),
            axBuilder: AXSnapshotBuilder(privacyPolicy: policy),
            modifierTracker: ModifierTracker(), inputTap: UserInputTap()
        )
        let initial = executor.currentCancellationGeneration()
        var emitted: [Int] = []
        XCTAssertEqual(executor.sendClickSteps(count: 2, generation: initial) { index in
            emitted.append(index)
            executor.recordInterruption(monotonicMs: 12)
            return true
        }, .partial)
        XCTAssertEqual(emitted, [1])
        XCTAssertTrue(executor.isStaleContext(captureMonotonicMs: 11, captureNtpMs: nil))
        XCTAssertEqual(executor.sendClickSteps(count: 1, generation: initial) { _ in
            XCTFail("Posted a click after cancellation")
            return true
        }, .notStarted)
        XCTAssertEqual(executor.sendClickSteps(count: 2, generation: executor.currentCancellationGeneration()) { index in
            emitted.append(index)
            return true
        }, .complete)
        XCTAssertEqual(emitted, [1, 1, 2])
    }

    func testBoundProcessCannotBeReplacedByAnOverlappingWindowOrSameBundle() {
        let policy = PrivacyPolicy()
        let executor = CommandExecutor(
            privacyPolicy: policy, frameFence: DisplayFrameFence(),
            axBuilder: AXSnapshotBuilder(privacyPolicy: policy),
            modifierTracker: ModifierTracker(), inputTap: UserInputTap()
        )
        executor.setBoundTarget(bundleID: "com.apple.finder", pid: Int32.max)
        XCTAssertNil(executor.resolveBackgroundPID(
            at: .zero, preferredBundleID: "com.apple.finder", capturePID: Int32.max
        ))
        XCTAssertNil(executor.resolveBackgroundPID(
            at: .zero, preferredBundleID: "com.apple.finder", capturePID: nil
        ))
        XCTAssertEqual(executor.currentBackgroundTarget().pid, Int32.max)
    }

    func testUnpairedNamedReleaseFailsWithoutDisturbingOtherHeldInputs() {
        let tracker = ModifierTracker { _, _ in XCTFail("Unexpected release") }
        let policy = PrivacyPolicy()
        let executor = CommandExecutor(
            privacyPolicy: policy, frameFence: DisplayFrameFence(),
            axBuilder: AXSnapshotBuilder(privacyPolicy: policy),
            modifierTracker: tracker, inputTap: UserInputTap(),
            frontmostBundleIDProvider: { "com.example.FixtureApp" },
            secureInputChecker: { false }
        )
        tracker.markModifierDown("cmd", targetPID: 41)
        for mode in [SkydiveMode.background, .drive] {
            for key in ["mouse", "w", "shift"] {
                let result = executor.execute(payload: ComputerCommandsPayload(
                    cmdId: "unpaired-\(key)", mode: mode, frameSeq: 1, frameGen: 1,
                    targetBundleId: "com.nonexistent.bundle.id",
                    cmds: [ComputerCommand(line: "release \(key)", verb: "release", args: [.string(key)])]
                ))
                XCTAssertFalse(result.ok)
                XCTAssertEqual(result.error, mode == .background ? "no_target_app" : "input_not_held")
            }
        }
        XCTAssertEqual(tracker.takePress(.modifier("cmd"), consume: false)?.targetPID, 41)
        XCTAssertEqual(tracker.takePress(.modifier("cmd"), preferredPID: 51)?.targetPID, 41)
        XCTAssertTrue(tracker.snapshotHeld().isEmpty)
    }

    func testEmergencyReleaseUsesEachOriginalTargetAndNeverMovesTheRealCursorForBackground() {
        var events: [(CGEventType, pid_t?, CGPoint)] = []
        var pinned = [Int64]()
        let tracker = ModifierTracker { event, pid in
            events.append((event.type, pid, event.location))
            if event.type == .leftMouseUp {
                pinned = [91, 92].map { event.getIntegerValueField(CGEventField(rawValue: $0)!) }
            }
        }
        let start = CGPoint(x: 102, y: 77)
        tracker.markModifierDown("shift", targetPID: 31)
        tracker.markKeyDown("w", code: 13, targetPID: 41)
        tracker.markMouseDown("left", at: start, targetPID: 51, windowID: 844)
        XCTAssertTrue(tracker.activeModifierFlags(targetPID: 31).contains(.maskShift))
        XCTAssertFalse(tracker.activeModifierFlags(targetPID: 41).contains(.maskShift))
        XCTAssertFalse(tracker.activeModifierFlags().contains(.maskShift))

        // A stale or missing coordinator target cannot redirect release events.
        XCTAssertEqual(tracker.releaseAIHeldOnly(targetPID: 99), ["key:w", "shift", "mouse:left"])
        // Quartz reports a modifier release as a flags change.
        XCTAssertEqual(events.map { $0.0.rawValue }, [CGEventType.keyUp, .flagsChanged, .leftMouseUp].map(\.rawValue))
        XCTAssertEqual(events.map { $0.1 }, [41, 31, 51])
        XCTAssertEqual(events.last?.2, start)
        XCTAssertEqual(pinned, [844, 844])
        XCTAssertTrue(tracker.releaseAIHeldOnly().isEmpty)
        XCTAssertEqual(events.count, 3)
    }

    func testTwoProcessesCanHoldTheSameKeyAndAChangedTargetCannotStealRelease() {
        var targets: [pid_t?] = []
        let tracker = ModifierTracker { _, pid in targets.append(pid) }
        tracker.markKeyDown("arrowup", code: 126, targetPID: 41)
        tracker.markKeyDown("arrowup", code: 126, targetPID: 51)
        let pressed = tracker.takePress(.key("up"), code: 126, preferredPID: 41)
        XCTAssertEqual(pressed?.targetPID, 41)
        XCTAssertEqual(pressed?.code, 126)
        tracker.markMouseDown("right", at: .zero, targetPID: 51)
        XCTAssertEqual(tracker.takePress(.mouseButton("right"), preferredPID: 99)?.targetPID, 51)
        XCTAssertEqual(tracker.releaseAllHeld(), ["key:arrowup"])
        XCTAssertEqual(targets, [51])
    }

    func testForegroundRollbackStaysOnHIDAfterSwitchingToBackground() {
        var events: [(CGEventType, pid_t?)] = []
        let tracker = ModifierTracker { event, pid in events.append((event.type, pid)) }
        tracker.markMouseDown("left", at: CGPoint(x: 200, y: 100))
        tracker.markMouseDown("right", at: CGPoint(x: 300, y: 150), targetPID: 61)
        _ = tracker.releaseAllHeld(targetPID: 61)
        XCTAssertEqual(events.map { $0.0 }, [.mouseMoved, .leftMouseUp, .rightMouseUp])
        XCTAssertEqual(events.map { $0.1 }, [nil, nil, 61])
    }

    func testScrollStopsAtInterruptionAndNextGenerationPreservesBothAxes() {
        let policy = PrivacyPolicy()
        let executor = CommandExecutor(
            privacyPolicy: policy, frameFence: DisplayFrameFence(),
            axBuilder: AXSnapshotBuilder(privacyPolicy: policy),
            modifierTracker: ModifierTracker(), inputTap: UserInputTap()
        )
        let first = executor.currentCancellationGeneration()
        var count = 0
        let completed = executor.sendScrollSteps(dx: 0, dy: 5000, generation: first) { _, _ in
            count += 1
            if count == 2 { executor.recordInterruption() }
            return true
        }
        XCTAssertEqual(completed, .partial)
        XCTAssertEqual(count, 2)
        XCTAssertEqual(executor.sendScrollSteps(dx: 0, dy: 10, generation: first) { _, _ in
            XCTFail("Posted a scroll from a cancelled generation")
            return true
        }, .notStarted)
        var sumX: Int32 = 0
        var sumY: Int32 = 0
        let next = executor.currentCancellationGeneration()
        XCTAssertEqual(executor.sendScrollSteps(dx: -150, dy: 255, generation: next) { x, y in
            XCTAssertLessThanOrEqual(abs(x), 120)
            XCTAssertLessThanOrEqual(abs(y), 120)
            sumX += x
            sumY += y
            return true
        }, .complete)
        XCTAssertEqual(sumX, 150)
        XCTAssertEqual(sumY, -255)
    }

    func testForegroundTypeSkipsAXInsertForWebEditorsOnly() {
        XCTAssertFalse(CommandExecutor.shouldUseAXInsertForForegroundType(role: "AXTextArea", webEditor: true))
        XCTAssertFalse(CommandExecutor.shouldUseAXInsertForForegroundType(role: "AXTextField", webEditor: true))
        XCTAssertFalse(CommandExecutor.shouldUseAXInsertForForegroundType(role: "AXSearchField", webEditor: true))
        XCTAssertFalse(CommandExecutor.shouldUseAXInsertForForegroundType(role: "AXComboBox", webEditor: true))
        XCTAssertTrue(CommandExecutor.shouldUseAXInsertForForegroundType(role: "AXTextArea", webEditor: false))
        XCTAssertTrue(CommandExecutor.shouldUseAXInsertForForegroundType(role: "AXTextField", webEditor: false))
        XCTAssertTrue(CommandExecutor.shouldUseAXInsertForForegroundType(role: "AXSearchField", webEditor: false))
        XCTAssertTrue(CommandExecutor.shouldUseAXInsertForForegroundType(role: "AXComboBox", webEditor: false))
        XCTAssertTrue(AXSnapshotBuilder.shouldUseProcessUnicodeForForegroundWebEditor(
            webEditor: true, foregroundBundle: "com.google.Chrome", text: "陈东东"
        ))
        XCTAssertTrue(AXSnapshotBuilder.shouldUseProcessUnicodeForForegroundWebEditor(
            webEditor: true, foregroundBundle: "com.apple.Safari", text: "NBA 赛程"
        ))
        XCTAssertFalse(AXSnapshotBuilder.shouldUseProcessUnicodeForForegroundWebEditor(
            webEditor: false, foregroundBundle: "com.google.Chrome", text: "陈东东"
        ))
        XCTAssertFalse(AXSnapshotBuilder.shouldUseProcessUnicodeForForegroundWebEditor(
            webEditor: true, foregroundBundle: nil, text: "陈东东"
        ))
        XCTAssertFalse(AXSnapshotBuilder.shouldUseProcessUnicodeForForegroundWebEditor(
            webEditor: true, foregroundBundle: "com.google.Chrome", text: "line1\nline2"
        ))
    }

    func testRichTextWebEditorReadbackToleratesEmptyParagraphAndTrailingNewline() {
        let chinese = "你的代码写得真漂亮！"
        XCTAssertEqual(
            AXSnapshotBuilder.expectedInsertion(before: "\n", selected: nil, text: chinese),
            chinese
        )
        XCTAssertEqual(
            AXSnapshotBuilder.expectedInsertion(before: "\r\n", selected: nil, text: chinese),
            chinese
        )
        XCTAssertEqual(
            AXSnapshotBuilder.expectedInsertion(
                before: "\n",
                selected: CFRange(location: 0, length: 0),
                text: chinese,
                allowRichTextEmptyPlaceholder: true
            ),
            chinese
        )
        XCTAssertEqual(
            AXSnapshotBuilder.expectedInsertion(
                before: "\r\n",
                selected: CFRange(location: 0, length: 2),
                text: chinese,
                allowRichTextEmptyPlaceholder: true
            ),
            chinese
        )
        // Default strict expectedInsertion still preserves existing newline when caret is at 0.
        XCTAssertEqual(
            AXSnapshotBuilder.expectedInsertion(
                before: "\n",
                selected: CFRange(location: 0, length: 0),
                text: chinese
            ),
            chinese + "\n"
        )
        XCTAssertNil(AXSnapshotBuilder.expectedInsertion(before: "\n", selected: nil, text: "\nmore"))
        XCTAssertNil(AXSnapshotBuilder.expectedInsertion(before: "existing draft", selected: nil, text: chinese))

        // Rich-text web editors (e.g. Feishu / ProseMirror) may append a trailing newline or normalize NBSP.
        XCTAssertTrue(AXSnapshotBuilder.matchesReadbackValue(
            observed: chinese + "\n",
            expected: chinese,
            allowRichTextNormalization: true
        ))
        XCTAssertTrue(AXSnapshotBuilder.matchesReadbackValue(
            observed: "hello\u{00A0}world\r\n",
            expected: "hello world",
            allowRichTextNormalization: true
        ))
        // Dropped trailing Return or zero-mutation `type "\n"` must NEVER falsely match.
        XCTAssertFalse(AXSnapshotBuilder.matchesReadbackValue(
            observed: "draft",
            expected: "draft\n",
            allowRichTextNormalization: true
        ))
        XCTAssertFalse(AXSnapshotBuilder.matchesReadbackValue(
            observed: "hello",
            expected: "hello\n",
            allowRichTextNormalization: true
        ))
        XCTAssertFalse(AXSnapshotBuilder.matchesReadbackValue(
            observed: "",
            expected: chinese,
            allowRichTextNormalization: true
        ))
        XCTAssertFalse(AXSnapshotBuilder.matchesReadbackValue(
            observed: "你的代码",
            expected: chinese,
            allowRichTextNormalization: true
        ))
        // Strict mode for single-line / native fields stays exact.
        XCTAssertFalse(AXSnapshotBuilder.matchesReadbackValue(
            observed: chinese + "\n",
            expected: chinese,
            allowRichTextNormalization: false
        ))
        var samples = [chinese + "\n", "", ""]
        XCTAssertTrue(AXSnapshotBuilder.awaitValue(
            chinese,
            canAct: { true },
            read: { samples.popLast() },
            allowRichTextNormalization: true
        ))
    }
}
