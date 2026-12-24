import AppKit
import Darwin
import Foundation
import XCTest
@testable import SkydiveKit

@available(macOS 14.0, *)
final class C0BNativeConvergenceTests: XCTestCase {
    func testPreArmedActionSettlerCapturesMidExecutionAXEventsAndWaitsForPostActionSeq() {
        let baseline = [UInt8](repeating: 40, count: 64)
        let changed = [UInt8](repeating: 92, count: 64)

        var preArmed = PreArmedActionSettler(
            cmdId: "cmd-atomic-1",
            cancelGeneration: 7,
            preActionFrameSeq: 10,
            baselineGrid: baseline,
            targetPID: 4242,
            armedAtMs: 1_000.0,
            timeoutMs: 180.0
        )

        // AX notification arrives DURING commandExecutor.execute(...) before completion.
        preArmed.recordAXEvent(
            ObservedAXEvent(pid: 4242, kind: .windowCreated, timestampMs: 1_012.0)
        )
        // Live frame arriving mid-execution must NOT settle before execution completes.
        XCTAssertEqual(
            preArmed.ingestFrame(grid: changed, frameSeq: 11, nowMs: 1_015.0),
            .pending
        )

        preArmed.markExecutionCompleted(at: 1_020.0)

        // Pre-action frame sequence (<= 10) cannot satisfy post-action settlement before timeout.
        XCTAssertEqual(
            preArmed.ingestFrame(grid: changed, frameSeq: 10, nowMs: 1_035.0),
            .pending
        )

        // First post-action frame (seq 12) diverges from pre-action baseline -> stableCount = 1.
        XCTAssertEqual(
            preArmed.ingestFrame(grid: changed, frameSeq: 12, nowMs: 1_055.0),
            .pending
        )

        // Replaying the same image cannot be a second stability observation.
        XCTAssertEqual(preArmed.ingestFrame(grid: changed, frameSeq: 12, nowMs: 1_085.0), .pending)
        let decision = preArmed.ingestFrame(grid: changed, frameSeq: 13, nowMs: 1_095.0)
        XCTAssertEqual(
            decision,
            .settled(reason: .axAndFrames, settledFrameSeq: 13, settleMs: 75.0)
        )

        let post = preArmed.enrichPostState(nil, decision: decision)
        XCTAssertEqual(post.windowOpened, true)
        XCTAssertEqual(post.settledFrameSeq, 13)
        XCTAssertEqual(post.settleReason, "ax_and_frames")
        XCTAssertEqual(post.settleMs, 75.0)
    }

    func testComputeNativeRetinaROISizePreservesTrue1xBackingPixelsOn4K5K() {
        let smallRetina = ScreenCaptureManager.computeNativeRetinaROISize(
            pointRect: CGRect(x: 100, y: 120, width: 256, height: 256),
            backingScale: 2.0
        )
        XCTAssertEqual(smallRetina.width, 512)
        XCTAssertEqual(smallRetina.height, 512)
        XCTAssertTrue(smallRetina.isNative1x)

        // A 720x480 pt region on a 4K/5K 2x display is 1440x960 physical pixels (> 4 tiles)
        // and MUST stay 1:1 native pixels rather than downscaling via TileBudgetScaler.
        let wideRetina = ScreenCaptureManager.computeNativeRetinaROISize(
            pointRect: CGRect(x: 0, y: 0, width: 720, height: 480),
            backingScale: 2.0
        )
        XCTAssertEqual(wideRetina.width, 1440)
        XCTAssertEqual(wideRetina.height, 960)
        XCTAssertTrue(wideRetina.isNative1x)

        // Extreme region exceeding 4096 px clamps proportionally and reports isNative1x == false.
        let clamped = ScreenCaptureManager.computeNativeRetinaROISize(
            pointRect: CGRect(x: 0, y: 0, width: 3000, height: 1500),
            backingScale: 2.0,
            maxPixelEdge: 4096
        )
        XCTAssertEqual(clamped.width, 4096)
        XCTAssertEqual(clamped.height, 2048)
        XCTAssertFalse(clamped.isNative1x)
    }

    func testOutboundFrameSchedulerPrioritizesControlOverROIAndShedsStaleVideo() {
        var scheduler = OutboundFrameScheduler(maxInFlightUnits: 1, maxQueuedVideoUnits: 1)

        // Occupy the single in-flight slot so subsequent frames queue under backpressure.
        scheduler.enqueue(
            OutboundScheduledUnit(
                priority: .video,
                frameSeq: 1,
                chunks: [.init(opcode: 0x2, payload: Data([0x01]))]
            )
        )
        XCTAssertEqual(scheduler.popNextForSend()?.frameSeq, 1)
        XCTAssertEqual(scheduler.inFlightUnits, 1)

        // Enqueue 3 bursty video frames (seq 2, 3, 4), 1 ROI frame (seq 50), and 1 Control NACK.
        for seq: UInt32 in [2, 3, 4] {
            scheduler.enqueue(
                OutboundScheduledUnit(
                    priority: .video,
                    frameSeq: seq,
                    chunks: [
                        .init(opcode: 0x1, payload: Data("meta-\(seq)".utf8)),
                        .init(opcode: 0x2, payload: Data([UInt8(seq)])),
                    ]
                )
            )
        }
        XCTAssertEqual(scheduler.droppedVideoFrames, 2)
        XCTAssertEqual(scheduler.queuedVideoCount, 1)

        scheduler.enqueue(
            OutboundScheduledUnit(
                priority: .roi,
                frameSeq: 50,
                chunks: [.init(opcode: 0x2, payload: Data([0x50]))]
            )
        )
        scheduler.enqueue(
            OutboundScheduledUnit(
                priority: .control,
                chunks: [.init(opcode: 0x1, payload: Data("nack".utf8))]
            )
        )

        // Complete in-flight send and verify drain order: Control -> ROI -> freshest Video (seq 4).
        scheduler.didCompleteSend()
        let first = scheduler.popNextForSend()
        XCTAssertEqual(first?.priority, .control)
        XCTAssertEqual(first?.chunks.first?.payload, Data("nack".utf8))

        scheduler.didCompleteSend()
        let second = scheduler.popNextForSend()
        XCTAssertEqual(second?.priority, .roi)
        XCTAssertEqual(second?.frameSeq, 50)

        scheduler.didCompleteSend()
        let third = scheduler.popNextForSend()
        XCTAssertEqual(third?.priority, .video)
        XCTAssertEqual(third?.frameSeq, 4)
        scheduler.didCompleteSend()

        // Verify pinVideoFrame promotes a settled video frame into .control ahead of command.results.
        scheduler.enqueue(
            OutboundScheduledUnit(
                priority: .control,
                chunks: [.init(opcode: 0x1, payload: Data("inflight".utf8))]
            )
        )
        _ = scheduler.popNextForSend()

        scheduler.enqueue(
            OutboundScheduledUnit(
                priority: .video,
                frameSeq: 77,
                chunks: [.init(opcode: 0x2, payload: Data([0x77]))]
            )
        )
        XCTAssertTrue(scheduler.pinVideoFrame(seq: 77))
        scheduler.enqueue(
            OutboundScheduledUnit(
                priority: .control,
                chunks: [.init(opcode: 0x1, payload: Data("command.results(77)".utf8))]
            )
        )

        scheduler.didCompleteSend()
        let promoted = scheduler.popNextForSend()
        XCTAssertEqual(promoted?.priority, .control)
        XCTAssertEqual(promoted?.frameSeq, 77)

        scheduler.didCompleteSend()
        let receipt = scheduler.popNextForSend()
        XCTAssertEqual(receipt?.chunks.first?.payload, Data("command.results(77)".utf8))
        scheduler.didCompleteSend()

        // If frame 80 was shed by newer frame 81 under backpressure, resolveOrPinSettledVideoFrame(80)
        // substitutes & promotes frame 81 so settled_frame_seq never references a dropped frame.
        scheduler.enqueue(
            OutboundScheduledUnit(
                priority: .control,
                chunks: [.init(opcode: 0x1, payload: Data("busy".utf8))]
            )
        )
        _ = scheduler.popNextForSend()
        scheduler.enqueue(
            OutboundScheduledUnit(
                priority: .video,
                frameSeq: 80,
                chunks: [.init(opcode: 0x2, payload: Data([0x80]))]
            )
        )
        scheduler.enqueue(
            OutboundScheduledUnit(
                priority: .video,
                frameSeq: 81,
                chunks: [.init(opcode: 0x2, payload: Data([0x81]))]
            )
        )
        XCTAssertEqual(scheduler.resolveOrPinSettledVideoFrame(seq: 80), .substituted(81))
        scheduler.didCompleteSend()
        let substituted = scheduler.popNextForSend()
        XCTAssertEqual(substituted?.priority, .control)
        XCTAssertEqual(substituted?.frameSeq, 81)
    }

    func testAXNeverOvertakesOrMigratesFromItsOwnScreenSequence() {
        var scheduler = OutboundFrameScheduler(maxInFlightUnits: 1)
        func frame(_ seq: UInt32) -> OutboundScheduledUnit {
            .init(priority: .video, frameSeq: seq, chunks: [
                .init(opcode: 1, payload: Data("meta".utf8)),
                .init(opcode: 2, payload: Data("jpeg".utf8))
            ])
        }
        let ax = Data("ax".utf8)
        scheduler.enqueue(frame(1))
        scheduler.enqueue(frame(2))
        XCTAssertFalse(scheduler.enqueueAX(ax, after: 1))
        XCTAssertTrue(scheduler.enqueueAX(ax, after: 2))
        XCTAssertEqual(scheduler.popNextForSend()?.chunks.map(\.payload), [Data("meta".utf8), Data("jpeg".utf8), ax])
        XCTAssertTrue(scheduler.enqueueAX(ax, after: 2))
        scheduler.invalidateCapture()
        scheduler.didCompleteSend()
        XCTAssertNil(scheduler.popNextForSend())
        XCTAssertFalse(scheduler.enqueueAX(ax, after: 2))
    }

    func testInvalidatedWindowListPurgesVideoAndROIButPreservesPendingReceipts() {
        var scheduler = OutboundFrameScheduler(maxInFlightUnits: 1)
        let data = [OutboundScheduledUnit.WireChunk(opcode: 1, payload: Data([1]))]
        scheduler.enqueue(.init(priority: .roi, frameSeq: 10, chunks: data))
        XCTAssertEqual(scheduler.popNextForSend()?.frameSeq, 10)
        XCTAssertEqual(scheduler.resolveOrPinSettledVideoFrame(seq: 10), .unavailable)
        scheduler.enqueue(.init(priority: .video, frameSeq: 11, chunks: data))
        XCTAssertEqual(scheduler.resolveOrPinSettledVideoFrame(seq: 11), .promoted(11))
        scheduler.enqueue(.init(priority: .video, frameSeq: 12, chunks: data))
        scheduler.enqueue(.init(priority: .roi, frameSeq: 13, chunks: data))
        let receipt = OutboundScheduledUnit(priority: .control, chunks: data)
        scheduler.enqueue(receipt)
        scheduler.invalidateCapture()
        XCTAssertNil(scheduler.popNextForSend())
        scheduler.didCompleteSend()
        XCTAssertEqual(scheduler.popNextForSend(), receipt)
        scheduler.didCompleteSend()
        XCTAssertNil(scheduler.popNextForSend())
        XCTAssertEqual(scheduler.resolveOrPinSettledVideoFrame(seq: 11), .unavailable)
    }

    func testParentDeathWatchdogFiresAndTerminatesCompanionWithin200MsOnSIGKILL() throws {
        // 1. Direct unit check on ParentDeathWatchdog with a real SIGKILLed subprocess.
        let dummyParent = Process()
        dummyParent.executableURL = URL(fileURLWithPath: "/bin/sleep")
        dummyParent.arguments = ["30"]
        try dummyParent.run()
        let dummyPID = dummyParent.processIdentifier
        XCTAssertGreaterThan(dummyPID, 1)

        let fired = expectation(description: "watchdog detected SIGKILL")
        let watchdog = ParentDeathWatchdog()
        final class TimingBox: @unchecked Sendable {
            let lock = NSLock()
            var killTimeMs: Double = 0
            var fireTimeMs: Double = 0
        }
        let timing = TimingBox()
        watchdog.start(parentPID: dummyPID, verifyDirectParent: false) {
            timing.lock.lock()
            timing.fireTimeMs = SkydiveProtocolConstants.monotonicNowMs()
            timing.lock.unlock()
            fired.fulfill()
        }

        timing.lock.lock()
        timing.killTimeMs = SkydiveProtocolConstants.monotonicNowMs()
        timing.lock.unlock()
        _ = Darwin.kill(dummyPID, SIGKILL)
        dummyParent.waitUntilExit()

        wait(for: [fired], timeout: 1.0)
        timing.lock.lock()
        let fireLatencyMs = max(0.0, timing.fireTimeMs - timing.killTimeMs)
        timing.lock.unlock()
        XCTAssertLessThan(fireLatencyMs, 200.0, "kqueue watchdog took \(fireLatencyMs) ms (> 200 ms SLA)")
        watchdog.stop()

        // Verify PID-reuse TOCTOU protection: mismatched expectedIdentity start timestamp fires immediately.
        let selfPID = ProcessInfo.processInfo.processIdentifier
        let realIdentity = ParentDeathWatchdog.queryProcessIdentity(pid: selfPID)
        XCTAssertNotNil(realIdentity)
        XCTAssertEqual(realIdentity?.isZombie, false)

        let pidReuseDetected = expectation(description: "detects recycled PID start-time mismatch")
        let reuseWatchdog = ParentDeathWatchdog()
        reuseWatchdog.start(
            parentPID: selfPID,
            verifyDirectParent: false,
            expectedIdentity: WatchedProcessIdentity(
                pid: selfPID,
                startTimeSec: (realIdentity?.startTimeSec ?? 0) - 999,
                startTimeUsec: 0,
                isZombie: false
            )
        ) {
            pidReuseDetected.fulfill()
        }
        wait(for: [pidReuseDetected], timeout: 0.5)
        reuseWatchdog.stop()

        // 2. Real OS subprocess check on LingerSkydiveOverlay binary if present in build directory.
        let testBundleURL = Bundle(for: Self.self).bundleURL
        let buildBinDir = testBundleURL.deletingLastPathComponent()
        let overlayBin = buildBinDir.appendingPathComponent("LingerSkydiveOverlay")
        if FileManager.default.isExecutableFile(atPath: overlayBin.path) {
            let parentProc = Process()
            parentProc.executableURL = URL(fileURLWithPath: "/bin/sleep")
            parentProc.arguments = ["30"]
            try parentProc.run()

            let sockPath = "/tmp/skydive-wd-\(UUID().uuidString.prefix(8)).sock"
            // Keep a passive UNIX domain socket open so companion does not immediately exit on ENOENT.
            let listenFD = Darwin.socket(AF_UNIX, SOCK_STREAM, 0)
            XCTAssertGreaterThanOrEqual(listenFD, 0)
            defer {
                if listenFD >= 0 { _ = Darwin.close(listenFD) }
                _ = Darwin.unlink(sockPath)
            }
            var addr = sockaddr_un()
            addr.sun_family = sa_family_t(AF_UNIX)
            let maxSunLen = MemoryLayout.size(ofValue: addr.sun_path) - 1
            _ = sockPath.withCString { cstr in
                withUnsafeMutablePointer(to: &addr.sun_path) { ptr in
                    let raw = UnsafeMutableRawPointer(ptr).assumingMemoryBound(to: CChar.self)
                    return strncpy(raw, cstr, maxSunLen)
                }
            }
            let bindRes = withUnsafePointer(to: &addr) {
                $0.withMemoryRebound(to: sockaddr.self, capacity: 1) {
                    Darwin.bind(listenFD, $0, socklen_t(MemoryLayout<sockaddr_un>.size))
                }
            }
            XCTAssertEqual(bindRes, 0)
            XCTAssertEqual(Darwin.listen(listenFD, 4), 0)

            let companion = Process()
            companion.executableURL = overlayBin
            companion.arguments = [
                "--control-socket", sockPath,
                "--parent-pid", "\(parentProc.processIdentifier)",
            ]
            var env = ProcessInfo.processInfo.environment
            env["SKYDIVE_CONTROL_TOKEN"] = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"
            companion.environment = env
            try companion.run()

            // Wait until companion finishes dyld/AppKit startup and connects to the UDS socket.
            var pfd = pollfd(fd: listenFD, events: Int16(POLLIN), revents: 0)
            let pollRes = Darwin.poll(&pfd, 1, 3_000)
            XCTAssertGreaterThan(pollRes, 0, "Companion failed to connect to UDS within 3s")
            let acceptedFD = Darwin.accept(listenFD, nil, nil)
            defer {
                if acceptedFD >= 0 { _ = Darwin.close(acceptedFD) }
            }
            XCTAssertTrue(companion.isRunning)

            let parentPID = parentProc.processIdentifier
            let companionPID = companion.processIdentifier
            let sigkillStart = SkydiveProtocolConstants.monotonicNowMs()
            _ = Darwin.kill(parentPID, SIGKILL)
            var companionStatus: Int32 = 0
            _ = Darwin.waitpid(companionPID, &companionStatus, 0)
            let exitElapsedMs = SkydiveProtocolConstants.monotonicNowMs() - sigkillStart
            var parentStatus: Int32 = 0
            _ = Darwin.waitpid(parentPID, &parentStatus, 0)

            XCTAssertLessThan(
                exitElapsedMs,
                200.0,
                "LingerSkydiveOverlay self-exit after parent SIGKILL took \(exitElapsedMs) ms (> 200 ms)"
            )
        }
    }

    func testMultiDisplayPanelSelectionAndPasteboardAndDriveComposerGuards() {
        let primary = CGRect(x: 0, y: 0, width: 1728, height: 1117)
        let external4K = CGRect(x: 1728, y: 0, width: 3840, height: 2160)

        let chosenPrimary = OverlayWindowController.selectDisplayFrame(
            containing: CGPoint(x: 600, y: 400),
            screenFrames: [primary, external4K]
        )
        XCTAssertEqual(chosenPrimary, primary)

        let chosenExternal = OverlayWindowController.selectDisplayFrame(
            containing: CGPoint(x: 2400, y: 900),
            screenFrames: [primary, external4K]
        )
        XCTAssertEqual(chosenExternal, external4K)

        // Pasteboard read guard: ONLY Cmd+V reads NSPasteboard.general.
        XCTAssertTrue(
            OverlayWindowController.shouldReadPasteboardForVirtualKey(
                keyCode: 9,
                flags: .maskCommand
            )
        )
        XCTAssertFalse(
            OverlayWindowController.shouldReadPasteboardForVirtualKey(
                keyCode: 9,
                flags: []
            )
        )
        XCTAssertFalse(
            OverlayWindowController.shouldReadPasteboardForVirtualKey(
                keyCode: 8, // Cmd+C
                flags: .maskCommand
            )
        )
        XCTAssertFalse(
            OverlayWindowController.shouldReadPasteboardForVirtualKey(
                keyCode: 9,
                flags: [.maskCommand, .maskAlternate]
            )
        )

        // Drive-mode active turn composer focus-steal guard.
        XCTAssertFalse(
            OverlayWindowController.shouldAllowComposerFocus(
                mode: .drive,
                state: .working,
                userInitiated: false
            )
        )
        XCTAssertFalse(
            OverlayWindowController.shouldAllowComposerFocus(
                mode: .drive,
                state: .thinking,
                userInitiated: false
            )
        )
        XCTAssertTrue(
            OverlayWindowController.shouldAllowComposerFocus(
                mode: .drive,
                state: .working,
                userInitiated: true
            )
        )
        XCTAssertTrue(
            OverlayWindowController.shouldAllowComposerFocus(
                mode: .drive,
                state: .idle,
                userInitiated: false
            )
        )
    }

    func testAXTreeCompactorRedactsSensitiveSiblingRowValuesAndAssociatesTitleLabels() {
        let root = AXRawNode(
            role: "AXWindow",
            name: "Sign In",
            bounds: [0, 0, 600, 400],
            actions: [],
            children: [
                AXRawNode(
                    role: "AXGroup",
                    name: "",
                    bounds: [20, 60, 400, 32],
                    actions: [],
                    children: [
                        AXRawNode(
                            role: "AXStaticText",
                            name: "Username",
                            bounds: [20, 64, 90, 20],
                            actions: []
                        ),
                        AXRawNode(
                            role: "AXTextField",
                            name: "",
                            value: "alice@example.com",
                            bounds: [120, 60, 240, 28],
                            actions: ["AXConfirm"]
                        ),
                    ]
                ),
                AXRawNode(
                    role: "AXRow",
                    name: "",
                    value: "hunter2-row-leak",
                    bounds: [20, 110, 400, 32],
                    actions: [],
                    children: [
                        AXRawNode(
                            role: "AXStaticText",
                            name: "Password",
                            value: "hunter2-static-leak",
                            bounds: [20, 114, 90, 20],
                            actions: []
                        ),
                        AXRawNode(
                            role: "AXTextField",
                            name: "Reveal field",
                            value: "hunter2-plaintext-sibling",
                            bounds: [120, 110, 180, 28],
                            actions: []
                        ),
                        AXRawNode(
                            role: "AXGroup",
                            name: "Nested secure wrapper",
                            bounds: [305, 110, 110, 28],
                            actions: [],
                            children: [
                                AXRawNode(
                                    role: "AXTextField",
                                    subrole: "AXSecureTextField",
                                    name: "Password",
                                    value: "hunter2-secure",
                                    bounds: [310, 110, 100, 28],
                                    actions: []
                                ),
                            ]
                        ),
                    ]
                ),
            ]
        )

        let compacted = AXTreeCompactor.compact(root: root)
        XCTAssertNotNil(compacted)
        let flat = flattenNodes(compacted!)
        // Secure field stripped completely.
        XCTAssertFalse(flat.contains { $0.subrole == "AXSecureTextField" })
        // Zero password leak across parent row or sibling text fields.
        for node in flat {
            XCTAssertFalse((node.value ?? "").contains("hunter2"), "Leaked sensitive sibling value in \(node)")
        }
        // Adjacent "Username" label bound onto unnamed AXTextField.
        let usernameField = flat.first { $0.role == "AXTextField" && $0.value == "alice@example.com" }
        XCTAssertEqual(usernameField?.name, "Username")

        // Deeply nested (5 levels) and wide (> 36 siblings) secure field inside AXRow still redacts siblings.
        var wideChildren: [AXRawNode] = (0..<40).map { idx in
            AXRawNode(
                role: "AXStaticText",
                name: "Label-\(idx)",
                value: idx == 0 ? "deep-wide-sibling-secret" : nil,
                bounds: [Double(idx * 8), 200, 7, 16],
                actions: []
            )
        }
        let deepSecure = AXRawNode(
            role: "AXGroup", name: "g1", bounds: [0, 200, 50, 20], actions: [],
            children: [
                AXRawNode(
                    role: "AXGroup", name: "g2", bounds: [0, 200, 50, 20], actions: [],
                    children: [
                        AXRawNode(
                            role: "AXGroup", name: "g3", bounds: [0, 200, 50, 20], actions: [],
                            children: [
                                AXRawNode(
                                    role: "AXGroup", name: "g4", bounds: [0, 200, 50, 20], actions: [],
                                    children: [
                                        AXRawNode(
                                            role: "AXTextField",
                                            subrole: "AXSecureTextField",
                                            name: "PIN",
                                            value: "9999",
                                            bounds: [0, 200, 50, 20],
                                            actions: []
                                        ),
                                    ]
                                ),
                            ]
                        ),
                    ]
                ),
            ]
        )
        wideChildren.append(deepSecure)
        let deepRoot = AXRawNode(
            role: "AXWindow",
            name: "Deep Vault",
            bounds: [0, 0, 800, 600],
            actions: [],
            children: [
                AXRawNode(role: "AXRow", name: "", bounds: [0, 200, 500, 24], actions: [], children: wideChildren),
            ]
        )
        let deepCompacted = AXTreeCompactor.compact(root: deepRoot)
        let deepFlat = deepCompacted.map(flattenNodes) ?? []
        for node in deepFlat {
            XCTAssertFalse((node.value ?? "").contains("deep-wide-sibling-secret"))
        }
    }

    func testUnicodeCGEventChunkingAvoidsVirtualKeyZeroAndPreservesCJKAndDigits() {
        // virtualKey 0 is kVK_ANSI_A, which causes macOS SCIM Pinyin IME to swallow trailing digits like '0'.
        XCTAssertNotEqual(CommandExecutor.unicodeInjectionVirtualKey, 0)
        XCTAssertEqual(CommandExecutor.unicodeInjectionVirtualKey, 0xFF)

        let sample = "SkydivePhase0\t你好，凌格🚀测试1234567890\nDone"
        let pieces = CommandExecutor.chunkUnicodeForCGEvent(sample, maxUnits: 16)
        XCTAssertTrue(pieces.contains(.controlKey("\t")))
        XCTAssertTrue(pieces.contains(.controlKey("\n")))

        var reconstructed = ""
        for piece in pieces {
            switch piece {
            case .controlKey(let c):
                reconstructed.append(c)
            case .utf16Chunk(let units):
                XCTAssertLessThanOrEqual(units.count, 16)
                reconstructed.append(String(utf16CodeUnits: units, count: units.count))
            }
        }
        XCTAssertEqual(reconstructed, sample)
    }

    private func flattenNodes(_ node: AXRawNode) -> [AXRawNode] {
        var result = [node]
        for child in node.children {
            result.append(contentsOf: flattenNodes(child))
        }
        return result
    }
}
