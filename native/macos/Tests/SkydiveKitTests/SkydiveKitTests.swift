import AVFoundation
import Carbon
import CommonCrypto
import CoreAudio
import CoreGraphics
import Darwin
import Foundation
import XCTest
@testable import SkydiveKit

final class SkydiveKitTests: XCTestCase {
    func testMediaFrameBinaryCodecRoundTripAndExactBytes() throws {
        let payload = Data([0xFF, 0xD8, 0xFF, 0xE0, 0x01, 0x02])
        let ts = 1700000123.5
        let seq: UInt32 = 0x01020304
        let frame = MediaFrame(kind: .screenJPEG, timestamp: ts, seq: seq, payload: payload)

        let encoded = try MediaFrameCodec.encode(frame)
        XCTAssertEqual(encoded.count, 13 + payload.count)
        XCTAssertEqual(encoded[0], 1)
        // Verify big-endian seq at bytes 9..12
        XCTAssertEqual(Array(encoded[9..<13]), [0x01, 0x02, 0x03, 0x04])

        let decoded = try MediaFrameCodec.decode(encoded)
        XCTAssertEqual(decoded, frame)

        // Verify kind=2 and kind=3
        let mic = MediaFrame(kind: .micPCM16, timestamp: 42.25, seq: 9, payload: Data([0x10, 0x20]))
        XCTAssertEqual(try MediaFrameCodec.decode(try MediaFrameCodec.encode(mic)), mic)

        let tts = MediaFrame(kind: .ttsPCM16, timestamp: 43.75, seq: 10, payload: Data([0x30, 0x40]))
        XCTAssertEqual(try MediaFrameCodec.decode(try MediaFrameCodec.encode(tts)), tts)
    }

    func testMediaFrameRejectsOversizedScreenFrameAndTruncatedHeader() {
        let oversized = Data(repeating: 0xAA, count: SkydiveProtocolConstants.maxScreenFrameBytes + 1)
        let frame = MediaFrame(kind: .screenJPEG, timestamp: 1.0, seq: 1, payload: oversized)
        XCTAssertThrowsError(try MediaFrameCodec.encode(frame)) { err in
            XCTAssertEqual(err as? MediaFrameCodecError, .payloadTooLarge(oversized.count))
        }
        XCTAssertThrowsError(try MediaFrameCodec.decode(Data([1, 2, 3]))) { err in
            XCTAssertEqual(err as? MediaFrameCodecError, .truncatedHeader)
        }
    }

    func testControlTokenLoaderPriorityFDFileUnlinkAndEnv() throws {
        // 1. Pipe FD takes highest priority
        var fds: [Int32] = [0, 0]
        XCTAssertEqual(Darwin.pipe(&fds), 0)
        let tokenBytes = Data("pipe-secret-token\n".utf8)
        tokenBytes.withUnsafeBytes { raw in
            _ = Darwin.write(fds[1], raw.baseAddress, raw.count)
        }
        Darwin.close(fds[1])

        let tempFile = FileManager.default.temporaryDirectory
            .appendingPathComponent("skydive-tok-\(UUID().uuidString)")
        try Data("file-secret-token\n".utf8).write(to: tempFile)

        let fromFD = try ControlTokenLoader.load(environment: [
            "SKYDIVE_CONTROL_TOKEN_FD": "\(fds[0])",
            "SKYDIVE_CONTROL_TOKEN_FILE": tempFile.path,
            "SKYDIVE_CONTROL_TOKEN": "env-secret-token",
        ])
        XCTAssertEqual(fromFD, "pipe-secret-token")
        // File was not unlinked because FD succeeded first
        XCTAssertTrue(FileManager.default.fileExists(atPath: tempFile.path))

        // 2. File takes priority over ENV and is unlinked after read
        let fromFile = try ControlTokenLoader.load(environment: [
            "SKYDIVE_CONTROL_TOKEN_FILE": tempFile.path,
            "SKYDIVE_CONTROL_TOKEN": "env-secret-token",
        ])
        XCTAssertEqual(fromFile, "file-secret-token")
        XCTAssertFalse(FileManager.default.fileExists(atPath: tempFile.path))

        // 3. ENV fallback
        let fromEnv = try ControlTokenLoader.load(environment: [
            "SKYDIVE_CONTROL_TOKEN": "  env-secret-token \n",
        ])
        XCTAssertEqual(fromEnv, "env-secret-token")

        // 4. Missing throws
        XCTAssertThrowsError(try ControlTokenLoader.load(environment: [:]))
    }

    func testOnlyDirectHostLaunchAcceptsInheritedSettings() {
        let fixture = ["SKYDIVE_SETTINGS_SOCKET": "/tmp/example/settings.sock",
                       "SKYDIVE_SETTINGS_TOKEN": String(repeating: "a", count: 64)]
        XCTAssertNotNil(HostSettingsSocket(environment: fixture, parentPID: 123))
        XCTAssertNil(HostSettingsSocket(environment: fixture, parentPID: 1))
        XCTAssertNil(HostSettingsSocket(environment: [:], parentPID: 123))
        XCTAssertNil(HostSettingsSocket(environment: ["SKYDIVE_SETTINGS_SOCKET": "/tmp/example/settings.sock"],
                                        parentPID: 123))
    }

    func testStandaloneSettingsPanelOnlyOpensInStandaloneMode() {
        let baseEnv = ["SKYDIVE_SETTINGS_SOCKET": "/tmp/example/settings.sock",
                       "SKYDIVE_SETTINGS_TOKEN": String(repeating: "a", count: 64)]

        // Non-standalone (Linger Desktop / embedded host): must NEVER open standalone settings window.
        let hostSocket = HostSettingsSocket(environment: baseEnv, parentPID: 123)!
        let hostExp = expectation(description: "host falls back to menu, never standalone")
        hostSocket.openSettings(
            openStandalone: { XCTFail("Standalone settings window must not open for host sessions") },
            fallbackMenu: { hostExp.fulfill() }
        )
        wait(for: [hostExp], timeout: 2.0)

        // Standalone CLI (`SKYDIVE_STANDALONE_SETTINGS=1`): opens standalone settings window.
        var standaloneEnv = baseEnv
        standaloneEnv["SKYDIVE_STANDALONE_SETTINGS"] = "1"
        let standaloneSocket = HostSettingsSocket(environment: standaloneEnv, parentPID: 123)!
        let standaloneExp = expectation(description: "standalone opens standalone settings window")
        standaloneSocket.openSettings(
            openStandalone: { standaloneExp.fulfill() },
            fallbackMenu: { XCTFail("Standalone session should open standalone settings window") }
        )
        wait(for: [standaloneExp], timeout: 2.0)
    }

    func testLumaGrid64x36ExtractsTopDownGrayscaleGrid() {
        var rgba = [UInt8](repeating: 0, count: 128 * 72 * 4)
        for y in 0..<36 {
            for x in 0..<128 {
                let idx = (y * 128 + x) * 4
                rgba[idx] = 255
                rgba[idx + 1] = 255
                rgba[idx + 2] = 255
                rgba[idx + 3] = 255
            }
        }
        for y in 36..<72 {
            for x in 0..<128 {
                rgba[(y * 128 + x) * 4 + 3] = 255
            }
        }
        guard let ctx = CGContext(
            data: &rgba,
            width: 128,
            height: 72,
            bitsPerComponent: 8,
            bytesPerRow: 128 * 4,
            space: CGColorSpaceCreateDeviceRGB(),
            bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
        ), let img = ctx.makeImage(),
              let grid = LumaGrid64x36.extract(from: img) else {
            return XCTFail("Failed to extract 64x36 luma grid")
        }
        XCTAssertEqual(grid.count, LumaGrid64x36.byteCount)
        XCTAssertGreaterThan(grid[0], 240)
        XCTAssertLessThan(grid[35 * 64 + 32], 15)
    }

    func testLockedSessionBlocksOrdinaryAndBackgroundSurfacesEvenWithoutSecureInput() {
        XCTAssertTrue(PrivacyPolicy.unavailable(nil))
        XCTAssertTrue(PrivacyPolicy.unavailable([kCGSessionOnConsoleKey: false]))
        XCTAssertTrue(PrivacyPolicy.unavailable([kCGSessionOnConsoleKey: true, "CGSSessionScreenIsLocked": true]))
        XCTAssertFalse(PrivacyPolicy.unavailable([kCGSessionOnConsoleKey: true]))
        let policy = PrivacyPolicy(sessionBlocked: { true })
        for id in ["com.apple.TextEdit", "test.preview"] {
            XCTAssertEqual(policy.evaluate(frontmostBundleID: id, secureInputChecker: { false }), .suppressed(.secureInput))
        }
    }

    func testPrivacyPolicyProtectedBundleIDsAndSecureInput() {
        let policy = PrivacyPolicy(additionalBundleIDs: ["com.1password.1password"])
        XCTAssertEqual(
            policy.evaluate(frontmostBundleID: "com.apple.KeychainAccess", secureInputChecker: { false }),
            .suppressed(.protectedApp)
        )
        XCTAssertEqual(
            policy.evaluate(frontmostBundleID: "com.apple.systempreferences", secureInputChecker: { false }),
            .suppressed(.protectedApp)
        )
        XCTAssertEqual(
            policy.evaluate(frontmostBundleID: "com.apple.SecurityAgent", secureInputChecker: { false }),
            .suppressed(.protectedApp)
        )
        XCTAssertEqual(
            policy.evaluate(frontmostBundleID: "com.apple.UserNotificationCenter", secureInputChecker: { false }),
            .suppressed(.protectedApp)
        )
        XCTAssertEqual(
            policy.evaluate(frontmostBundleID: "com.apple.Passwords", secureInputChecker: { false }),
            .suppressed(.protectedApp)
        )
        XCTAssertEqual(
            policy.evaluate(frontmostBundleID: "com.1password.1password", secureInputChecker: { false }),
            .suppressed(.protectedApp)
        )
        XCTAssertEqual(
            policy.evaluate(frontmostBundleID: "com.apple.TextEdit", secureInputChecker: { true }),
            .suppressed(.secureInput)
        )
        XCTAssertEqual(
            policy.evaluate(frontmostBundleID: "com.apple.TextEdit", secureInputChecker: { false }),
            .allowed
        )
    }

    func testDisplayFrameFenceAndCoordinateMapper() {
        let fence = DisplayFrameFence()
        let (snap1, switched1) = fence.recordFrame(
            displayID: 1,
            displayRect: CGRect(x: 0, y: 0, width: 1440, height: 900),
            frameWidth: 1536,
            frameHeight: 960,
            scale: 2.0
        )
        XCTAssertTrue(switched1)
        XCTAssertEqual(snap1.frameGen, 1)
        XCTAssertTrue(fence.validate(commandFrameGen: 1))

        let (snap2, switched2) = fence.recordFrame(
            displayID: 2,
            displayRect: CGRect(x: 1440, y: 0, width: 1920, height: 1080),
            frameWidth: 1536,
            frameHeight: 864,
            scale: 2.0
        )
        XCTAssertTrue(switched2)
        XCTAssertEqual(snap2.frameGen, 2)
        XCTAssertFalse(fence.validate(commandFrameGen: 1))
        XCTAssertTrue(fence.validate(commandFrameGen: 2))

        let mapped = CoordinateMapper.toGlobalPoint(x: 500, y: 500, space: .norm1000, snapshot: snap2)
        XCTAssertEqual(mapped.x, 1440 + 960, accuracy: 0.5)
        XCTAssertEqual(mapped.y, 540, accuracy: 0.5)
    }

    func testFrameChangeDetectorSuppressesIdenticalFrames() {
        let detector = FrameChangeDetector(gridWidth: 8, gridHeight: 4, deltaThreshold: 2.0, maxKeepaliveInterval: 10.0)
        let frameA = [UInt8](repeating: 40, count: 32)
        let r1 = detector.evaluate(lumaGrid: frameA, now: 100.0)
        XCTAssertTrue(r1.changed)

        let r2 = detector.evaluate(lumaGrid: frameA, now: 101.0)
        XCTAssertFalse(r2.changed)

        var frameB = frameA
        frameB[10] = 200
        let r3 = detector.evaluate(lumaGrid: frameB, now: 101.5)
        XCTAssertTrue(r3.changed)
        XCTAssertNotNil(r3.diffBox)
    }

    func testAXSecurityFilterStripsSecureTextFieldAndDescendants() {
        let root = AXRawNode(
            role: "AXWindow",
            name: "LingerSkydive Fixture",
            children: [
                AXRawNode(role: "AXButton", name: "Click Target", bounds: [24, 100, 160, 34], actions: ["AXPress"]),
                AXRawNode(
                    role: "AXSecureTextField",
                    name: "Secret Input",
                    value: "fixture-secret-12345",
                    bounds: [140, 200, 280, 26],
                    children: [
                        AXRawNode(role: "AXStaticText", name: "LeakedChild", value: "fixture-secret-12345"),
                    ]
                ),
                AXRawNode(role: "AXTextField", name: "Public Input", value: "hello", bounds: [140, 150, 280, 26]),
            ]
        )

        let (entries, truncated) = AXSecurityFilter.flatten(root: root)
        XCTAssertFalse(truncated)
        XCTAssertEqual(entries.map(\.name), ["LingerSkydive Fixture", "Click Target", "Public Input"])
        XCTAssertFalse(entries.contains(where: { $0.role == "AXSecureTextField" || $0.name == "LeakedChild" }))
        XCTAssertFalse(entries.contains(where: { $0.value?.contains("fixture-secret") == true }))
    }

    func testModePoliciesAndDryRunExecutor() {
        let clickCmd = ComputerCommand(
            line: "click 500 500",
            verb: "click",
            args: [.int(500), .int(500)]
        )
        let circleCmd = ComputerCommand(
            line: "circle 500 500 32",
            verb: "circle",
            args: [.int(500), .int(500), .int(32)]
        )
        let axPressCmd = ComputerCommand(
            line: "press #1",
            verb: "press",
            args: [],
            element: ElementRef(tableId: "ax-1", index: 1)
        )

        let globalShortcutCmd = ComputerCommand(
            line: "press cmd+space",
            verb: "press",
            args: [.string("cmd+space")]
        )

        XCTAssertEqual(ModePolicy.validate(mode: .guide, command: clickCmd), "guide_mode_acting_denied")
        XCTAssertNil(ModePolicy.validate(mode: .guide, command: circleCmd))
        XCTAssertNil(ModePolicy.validate(mode: .background, command: clickCmd))
        XCTAssertEqual(ModePolicy.validate(mode: .background, command: globalShortcutCmd), "background_mode_global_shortcut_denied")
        XCTAssertNil(ModePolicy.validate(mode: .background, command: axPressCmd))

        // Dry-run executes click visually with ok=true and zero OS events
        let policy = PrivacyPolicy()
        let fence = DisplayFrameFence()
        _ = fence.recordFrame(displayID: 1, displayRect: CGRect(x: 0, y: 0, width: 1440, height: 900), frameWidth: 1440, frameHeight: 900, scale: 2.0)
        let executor = CommandExecutor(
            privacyPolicy: policy,
            frameFence: fence,
            axBuilder: AXSnapshotBuilder(privacyPolicy: policy),
            modifierTracker: ModifierTracker(),
            inputTap: UserInputTap(),
            frontmostBundleIDProvider: { "com.example.FixtureApp" },
            secureInputChecker: { false }
        )
        let dryResult = executor.execute(payload: ComputerCommandsPayload(
            cmdId: "cmd-dry-1",
            mode: .dryRun,
            frameSeq: 1,
            frameGen: 1,
            cmds: [clickCmd]
        ))
        XCTAssertTrue(dryResult.ok)

        let guideResult = executor.execute(payload: ComputerCommandsPayload(
            cmdId: "cmd-guide-1",
            mode: .guide,
            frameSeq: 1,
            frameGen: 1,
            cmds: [clickCmd]
        ))
        XCTAssertFalse(guideResult.ok)
        XCTAssertEqual(guideResult.error, "guide_mode_acting_denied")

        let bgShortcutResult = executor.execute(payload: ComputerCommandsPayload(
            cmdId: "cmd-bg-1",
            mode: .background,
            frameSeq: 1,
            frameGen: 1,
            cmds: [globalShortcutCmd]
        ))
        XCTAssertFalse(bgShortcutResult.ok)
        XCTAssertEqual(bgShortcutResult.error, "background_mode_global_shortcut_denied")

        _ = fence.bumpGeneration()
        let staleResult = executor.execute(payload: ComputerCommandsPayload(
            cmdId: "cmd-stale-1",
            mode: .drive,
            frameSeq: 1,
            frameGen: 1,
            cmds: [clickCmd]
        ))
        XCTAssertFalse(staleResult.ok)
        XCTAssertEqual(staleResult.error, "stale_display_frame")
        XCTAssertEqual(staleResult.nackReason, "stale_display_frame")
    }

    func testResolvePointDefaultsToGlobalPointsWhenSpaceOmitted() {
        let policy = PrivacyPolicy()
        let fence = DisplayFrameFence()
        let (snapshot, _) = fence.recordFrame(
            displayID: 2,
            displayRect: CGRect(x: 1440, y: 0, width: 1920, height: 1080),
            frameWidth: 1536,
            frameHeight: 864,
            scale: 2.0
        )
        let executor = CommandExecutor(
            privacyPolicy: policy,
            frameFence: fence,
            axBuilder: AXSnapshotBuilder(privacyPolicy: policy),
            modifierTracker: ModifierTracker(),
            inputTap: UserInputTap(),
            frontmostBundleIDProvider: { "com.example.FixtureApp" },
            secureInputChecker: { false }
        )

        // Omitted target.space -> already global display points (must NOT clamp or rescale as norm1000)
        let omittedSpaceCmd = ComputerCommand(
            line: "click 1620 1180",
            verb: "click",
            args: [.int(1620), .int(1180)],
            target: CommandTargetPoint(x: 1620, y: 1180, display: 2, space: nil)
        )
        let resolvedGlobal = executor.resolvePoint(cmd: omittedSpaceCmd, snapshot: snapshot)
        XCTAssertEqual(resolvedGlobal, CGPoint(x: 1620, y: 1180))

        // Explicit space: "norm1000" -> scales within active display rect
        let normCmd = ComputerCommand(
            line: "click 500 500",
            verb: "click",
            args: [.int(500), .int(500)],
            target: CommandTargetPoint(x: 500, y: 500, display: 2, space: "norm1000")
        )
        let resolvedNorm = executor.resolvePoint(cmd: normCmd, snapshot: snapshot)
        XCTAssertNotNil(resolvedNorm)
        XCTAssertEqual(resolvedNorm!.x, 1440 + 960, accuracy: 0.5)
        XCTAssertEqual(resolvedNorm!.y, 540, accuracy: 0.5)

        // Explicit space: "pixels" -> maps frame pixel dimensions into display rect
        let pxCmd = ComputerCommand(
            line: "click 768 432",
            verb: "click",
            args: [.int(768), .int(432)],
            target: CommandTargetPoint(x: 768, y: 432, display: 2, space: "pixels")
        )
        let resolvedPx = executor.resolvePoint(cmd: pxCmd, snapshot: snapshot)
        XCTAssertNotNil(resolvedPx)
        XCTAssertEqual(resolvedPx!.x, 1440 + 960, accuracy: 0.5)
        XCTAssertEqual(resolvedPx!.y, 540, accuracy: 0.5)

        // Drag end_target resolves independently from raw norm1000 args
        let dragCmd = ComputerCommand(
            line: "drag 100 100 800 600",
            verb: "drag",
            args: [.int(100), .int(100), .int(800), .int(600)],
            target: CommandTargetPoint(x: 1632, y: 108, display: 2, space: "points"),
            endTarget: CommandTargetPoint(x: 2976, y: 648, display: 2, space: "points")
        )
        let resolvedEnd = executor.resolveEndPoint(cmd: dragCmd, snapshot: snapshot)
        XCTAssertEqual(resolvedEnd, CGPoint(x: 2976, y: 648))

        // Open resolves Finder in CoreServices and /tmp folder cleanly
        let finderTarget = executor.resolveOpenTarget("Finder")
        XCTAssertFalse(finderTarget.isProtected)
        XCTAssertNotNil(finderTarget.kind)
        let tmpFolderTarget = executor.resolveOpenTarget("/tmp")
        XCTAssertFalse(tmpFolderTarget.isProtected)
        if case .folder = tmpFolderTarget.kind {
            // Expected folder target
        } else {
            XCTFail("Expected /tmp to resolve as .folder, got \(String(describing: tmpFolderTarget.kind))")
        }
    }

    func testCommandExecutorCancelsInFlightBatchOnKillswitch() {
        let policy = PrivacyPolicy()
        let fence = DisplayFrameFence()
        _ = fence.recordFrame(
            displayID: 1,
            displayRect: CGRect(x: 0, y: 0, width: 1440, height: 900),
            frameWidth: 1440,
            frameHeight: 900,
            scale: 2.0
        )
        let executor = CommandExecutor(
            privacyPolicy: policy,
            frameFence: fence,
            axBuilder: AXSnapshotBuilder(privacyPolicy: policy),
            modifierTracker: ModifierTracker(),
            inputTap: UserInputTap(),
            frontmostBundleIDProvider: { "com.example.FixtureApp" },
            secureInputChecker: { false }
        )

        final class VisualRecorder: OverlayCommandVisuals, @unchecked Sendable {
            let lock = NSLock()
            var spoken: [String] = []
            func animateCursorMove(to point: CGPoint, duration: TimeInterval) {}
            func animateCursorClick(at point: CGPoint) {}
            func drawInk(payload: InkDrawPayload) {}
            func clearInk() {}
            func speakText(_ text: String) {
                lock.lock()
                spoken.append(text)
                lock.unlock()
            }
        }
        let recorder = VisualRecorder()
        executor.setVisuals(recorder)

        let payload = ComputerCommandsPayload(
            cmdId: "cmd-cancel-1",
            mode: .background,
            frameSeq: 1,
            frameGen: 1,
            cmds: [
                ComputerCommand(line: "wait 3000", verb: "wait", args: [.int(3000)]),
                ComputerCommand(line: "say \"should not run\"", verb: "say", args: [.string("should not run")]),
            ]
        )

        let gen = executor.currentCancellationGeneration()
        let exp = expectation(description: "Batch aborts quickly")
        final class OutcomeBox: @unchecked Sendable {
            var outcome: CommandExecutionOutcome?
        }
        let outcomeBox = OutcomeBox()

        let startedAt = Date()
        DispatchQueue.global(qos: .userInitiated).async {
            outcomeBox.outcome = executor.execute(payload: payload, turnGeneration: gen)
            exp.fulfill()
        }

        DispatchQueue.global(qos: .userInitiated).asyncAfter(deadline: .now() + 0.08) {
            executor.cancelCurrentExecution()
        }

        wait(for: [exp], timeout: 1.5)
        let elapsed = Date().timeIntervalSince(startedAt)
        XCTAssertLessThan(elapsed, 0.8)
        XCTAssertEqual(outcomeBox.outcome?.ok, false)
        XCTAssertEqual(outcomeBox.outcome?.error, "cancelled")
        recorder.lock.lock()
        let spokenCount = recorder.spoken.count
        recorder.lock.unlock()
        XCTAssertEqual(spokenCount, 0)
    }

    func testOpenTargetRejectsProtectedAppsByPathBundleOrNameAndValidNackReasons() {
        let policy = PrivacyPolicy()
        let fence = DisplayFrameFence()
        _ = fence.recordFrame(
            displayID: 1,
            displayRect: CGRect(x: 0, y: 0, width: 1440, height: 900),
            frameWidth: 1440,
            frameHeight: 900,
            scale: 2.0
        )
        let executor = CommandExecutor(
            privacyPolicy: policy,
            frameFence: fence,
            axBuilder: AXSnapshotBuilder(privacyPolicy: policy),
            modifierTracker: ModifierTracker(),
            inputTap: UserInputTap(),
            frontmostBundleIDProvider: { "com.example.FixtureApp" },
            secureInputChecker: { false }
        )

        for target in [
            "/System/Applications/System Settings.app",
            "/System/Applications/Utilities/Keychain Access.app",
            "System Settings",
            "Keychain Access",
            "com.apple.keychainaccess",
        ] {
            XCTAssertTrue(executor.resolveOpenTarget(target).isProtected, "Expected protected for \(target)")
            let res = executor.execute(payload: ComputerCommandsPayload(
                cmdId: "cmd-open-\(target)",
                mode: .dryRun,
                frameSeq: 1,
                frameGen: 1,
                cmds: [ComputerCommand(line: "open \"\(target)\"", verb: "open", args: [.string(target)])]
            ))
            XCTAssertFalse(res.ok)
            XCTAssertEqual(res.error, "protected_app")
            XCTAssertEqual(res.nackReason, "protected_app")
        }

        XCTAssertTrue(SkydiveProtocolConstants.validNackReasons.contains("user_stop"))
        XCTAssertTrue(SkydiveProtocolConstants.validNackReasons.contains("escape_killswitch"))
        XCTAssertTrue(SkydiveProtocolConstants.validNackReasons.contains("user_takeover"))
    }

    func testCommandExecutorBlocksProtectedFrontmostBundleAndSecureInput() {
        let policy = PrivacyPolicy()
        let fence = DisplayFrameFence()
        _ = fence.recordFrame(
            displayID: 1,
            displayRect: CGRect(x: 0, y: 0, width: 1440, height: 900),
            frameWidth: 1440,
            frameHeight: 900,
            scale: 2.0
        )
        let clickCmd = ComputerCommand(
            line: "click 100 100",
            verb: "click",
            args: [.int(100), .int(100)],
            target: CommandTargetPoint(x: 100, y: 100, display: 1, space: nil)
        )

        let protectedExecutor = CommandExecutor(
            privacyPolicy: policy,
            frameFence: fence,
            axBuilder: AXSnapshotBuilder(privacyPolicy: policy),
            modifierTracker: ModifierTracker(),
            inputTap: UserInputTap(),
            frontmostBundleIDProvider: { "com.apple.UserNotificationCenter" },
            secureInputChecker: { false }
        )
        let protectedOutcome = protectedExecutor.execute(payload: ComputerCommandsPayload(
            cmdId: "cmd-protected-front",
            mode: .dryRun,
            frameSeq: 1,
            frameGen: 1,
            cmds: [clickCmd]
        ))
        XCTAssertFalse(protectedOutcome.ok)
        XCTAssertEqual(protectedOutcome.error, "protected_app")
        XCTAssertEqual(protectedOutcome.nackReason, "protected_app")

        let secureExecutor = CommandExecutor(
            privacyPolicy: policy,
            frameFence: fence,
            axBuilder: AXSnapshotBuilder(privacyPolicy: policy),
            modifierTracker: ModifierTracker(),
            inputTap: UserInputTap(),
            frontmostBundleIDProvider: { "com.example.FixtureApp" },
            secureInputChecker: { true }
        )
        let secureOutcome = secureExecutor.execute(payload: ComputerCommandsPayload(
            cmdId: "cmd-secure-front",
            mode: .dryRun,
            frameSeq: 1,
            frameGen: 1,
            cmds: [clickCmd]
        ))
        XCTAssertFalse(secureOutcome.ok)
        XCTAssertEqual(secureOutcome.error, "secure_input")
        XCTAssertEqual(secureOutcome.nackReason, "secure_input")

        // inspect must ALSO fail closed under protected app or SecureInput without calling cropProvider
        final class CropCounter: @unchecked Sendable {
            let lock = NSLock()
            var calls = 0
        }
        let cropCounter = CropCounter()
        let inspectCmd = ComputerCommand(
            line: "inspect 10 10 100 100",
            verb: "inspect",
            args: [.int(10), .int(10), .int(100), .int(100)]
        )
        protectedExecutor.setCropProvider { _ in
            cropCounter.lock.lock()
            cropCounter.calls += 1
            cropCounter.lock.unlock()
            return Data([0xFF, 0xD8, 0xFF, 0xD9])
        }
        let protectedInspect = protectedExecutor.execute(payload: ComputerCommandsPayload(
            cmdId: "cmd-protected-inspect",
            mode: .drive,
            frameSeq: 1,
            frameGen: 1,
            cmds: [inspectCmd]
        ))
        XCTAssertFalse(protectedInspect.ok)
        XCTAssertEqual(protectedInspect.error, "protected_app")
        XCTAssertNil(protectedInspect.cropJpegBase64)

        secureExecutor.setCropProvider { _ in
            cropCounter.lock.lock()
            cropCounter.calls += 1
            cropCounter.lock.unlock()
            return Data([0xFF, 0xD8, 0xFF, 0xD9])
        }
        let secureInspect = secureExecutor.execute(payload: ComputerCommandsPayload(
            cmdId: "cmd-secure-inspect",
            mode: .guide,
            frameSeq: 1,
            frameGen: 1,
            cmds: [inspectCmd]
        ))
        XCTAssertFalse(secureInspect.ok)
        XCTAssertEqual(secureInspect.error, "secure_input")
        XCTAssertNil(secureInspect.cropJpegBase64)
        XCTAssertEqual(cropCounter.calls, 0)

        // hold / release in background mode without a resolved target PID must fail closed (never global HID)
        let bgNoTargetExecutor = CommandExecutor(
            privacyPolicy: policy,
            frameFence: fence,
            axBuilder: AXSnapshotBuilder(privacyPolicy: policy),
            modifierTracker: ModifierTracker(),
            inputTap: UserInputTap(),
            frontmostBundleIDProvider: { "com.example.FixtureApp" },
            secureInputChecker: { false }
        )
        let holdRes = bgNoTargetExecutor.execute(payload: ComputerCommandsPayload(
            cmdId: "cmd-bg-hold",
            mode: .background,
            frameSeq: 1,
            frameGen: 1,
            targetBundleId: "com.nonexistent.bundle.id",
            cmds: [ComputerCommand(line: "hold shift", verb: "hold", args: [.string("shift")])]
        ))
        XCTAssertFalse(holdRes.ok)
        XCTAssertEqual(holdRes.error, "no_target_app")

        let releaseRes = bgNoTargetExecutor.execute(payload: ComputerCommandsPayload(
            cmdId: "cmd-bg-release",
            mode: .background,
            frameSeq: 1,
            frameGen: 1,
            targetBundleId: "com.nonexistent.bundle.id",
            cmds: [ComputerCommand(line: "release shift", verb: "release", args: [.string("shift")])]
        ))
        XCTAssertFalse(releaseRes.ok)
        XCTAssertEqual(releaseRes.error, "no_target_app")
    }

    func testKillswitchIgnoresStalePausedLabelAndLabelUpdateDoesNotEchoLauncherState() throws {
        let dir = FileManager.default.temporaryDirectory
            .appendingPathComponent("sd-ks-\(UUID().uuidString.prefix(8))")
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: dir) }
        let sockPath = dir.appendingPathComponent("c.sock").path

        let listenFD = Darwin.socket(AF_UNIX, SOCK_STREAM, 0)
        XCTAssertGreaterThanOrEqual(listenFD, 0)
        defer { Darwin.close(listenFD) }

        var addr = sockaddr_un()
        addr.sun_family = sa_family_t(AF_UNIX)
        let pathBytes = Array(sockPath.utf8CString)
        withUnsafeMutablePointer(to: &addr.sun_path) { ptr in
            ptr.withMemoryRebound(to: CChar.self, capacity: pathBytes.count) { dst in
                for i in 0..<pathBytes.count { dst[i] = pathBytes[i] }
            }
        }
        let bindRes = withUnsafePointer(to: &addr) { ptr in
            ptr.withMemoryRebound(to: sockaddr.self, capacity: 1) { sa in
                Darwin.bind(listenFD, sa, socklen_t(MemoryLayout<sockaddr_un>.size))
            }
        }
        XCTAssertEqual(bindRes, 0)
        XCTAssertEqual(Darwin.listen(listenFD, 2), 0)

        final class ServerBox: @unchecked Sendable {
            let lock = NSLock()
            var receivedTypes: [(String, String?)] = []
            var clientFD: Int32 = -1
        }
        let serverBox = ServerBox()
        let killswitchSent = expectation(description: "Server received killswitch nack & idle launcher.state")

        DispatchQueue.global(qos: .userInitiated).async {
            let clientFD = Darwin.accept(listenFD, nil, nil)
            guard clientFD >= 0 else { return }
            serverBox.lock.lock()
            serverBox.clientFD = clientFD
            serverBox.lock.unlock()
            defer { Darwin.close(clientFD) }

            var reqBuf = [UInt8](repeating: 0, count: 4096)
            let n = Darwin.read(clientFD, &reqBuf, reqBuf.count)
            guard n > 0, let req = String(bytes: reqBuf[0..<n], encoding: .utf8),
                  let keyLine = req.split(separator: "\r\n").first(where: { $0.lowercased().hasPrefix("sec-websocket-key:") }) else {
                return
            }
            let key = keyLine.split(separator: ":", maxSplits: 1)[1].trimmingCharacters(in: .whitespaces)
            let accept = Self.wsAcceptKey(for: key)
            let response = "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: \(accept)\r\n\r\n"
            _ = response.utf8CString.withUnsafeBufferPointer { ptr in
                Darwin.write(clientFD, ptr.baseAddress, ptr.count - 1)
            }

            var pending = Data()
            var fulfilled = false
            while true {
                var buf = [UInt8](repeating: 0, count: 4096)
                let rn = Darwin.read(clientFD, &buf, buf.count)
                if rn <= 0 { break }
                pending.append(contentsOf: buf[0..<rn])
                while pending.count >= 6 {
                    let b1 = pending[1]
                    var offset = 2
                    var len = Int(b1 & 0x7F)
                    if len == 126 {
                        guard pending.count >= 8 else { break }
                        len = (Int(pending[2]) << 8) | Int(pending[3])
                        offset = 4
                    }
                    let masked = (b1 & 0x80) != 0
                    let maskLen = masked ? 4 : 0
                    let total = offset + maskLen + len
                    guard pending.count >= total else { break }
                    var payload = pending.subdata(in: (offset + maskLen)..<total)
                    if masked {
                        let mask = Array(pending[offset..<(offset + 4)])
                        for i in 0..<payload.count { payload[i] ^= mask[i % 4] }
                    }
                    pending.removeSubrange(0..<total)
                    if let env = try? WireEnvelope.decode(payload) {
                        let st = env.data["state"]?.stringValue
                        serverBox.lock.lock()
                        serverBox.receivedTypes.append((env.type, st))
                        let hasKillswitch = serverBox.receivedTypes.contains(where: { $0.0 == "computer.input.nack" })
                            && serverBox.receivedTypes.filter({ $0.0 == "launcher.state" && $0.1 == "idle" }).count >= 2
                        serverBox.lock.unlock()
                        if hasKillswitch && !fulfilled {
                            fulfilled = true
                            killswitchSent.fulfill()
                        }
                    }
                }
            }
        }

        let coordinator = SkydiveCoordinator(
            socketPath: sockPath,
            authToken: "tok-ks",
            appVersion: "0.1.0",
            shouldExitOnStop: false
        )
        coordinator.connectSocketOnlyForTesting()

        // Wait briefly for auth/initial frames, then trigger killswitch.
        DispatchQueue.global(qos: .userInitiated).asyncAfter(deadline: .now() + 0.15) {
            coordinator.triggerKillswitch()
        }
        wait(for: [killswitchSent], timeout: 5.0)

        serverBox.lock.lock()
        let countBeforeLabelUpdates = serverBox.receivedTypes.count
        serverBox.lock.unlock()

        // Delayed stale "paused" label update right after killswitch must be ignored and must NOT echo launcher.state.
        coordinator.handleEnvelopeForTesting(WireEnvelope(
            type: "computer.label.updated",
            id: "lbl-paused",
            seq: 1,
            ts: 100.0,
            data: ["state": .string("paused"), "label": .string("Paused")]
        ))
        XCTAssertEqual(coordinator.currentBuddyState(), .idle)

        // New active label update applies locally, and still must NOT echo launcher.state.
        coordinator.handleEnvelopeForTesting(WireEnvelope(
            type: "computer.label.updated",
            id: "lbl-work",
            seq: 2,
            ts: 101.0,
            data: ["state": .string("working"), "label": .string("Working")]
        ))
        XCTAssertEqual(coordinator.currentBuddyState(), .working)

        coordinator.handleEnvelopeForTesting(WireEnvelope(
            type: "computer.label.updated",
            id: "new-pause",
            seq: 3,
            ts: 102.0,
            data: ["state": .string("paused")]
        ))
        XCTAssertEqual(coordinator.currentBuddyState(), .paused)

        Thread.sleep(forTimeInterval: 0.15)
        serverBox.lock.lock()
        let trailing = Array(serverBox.receivedTypes.dropFirst(countBeforeLabelUpdates))
        serverBox.lock.unlock()
        XCTAssertFalse(trailing.contains(where: { $0.0 == "launcher.state" }), "Unexpected launcher.state echo: \(trailing)")

        coordinator.stop(reason: "user_stop")
    }

    func testModifierTrackerAndEscapeKillswitch() {
        let tracker = ModifierTracker()
        tracker.markModifierDown("command")
        tracker.markModifierDown("shift")
        tracker.markMouseDown("left")
        XCTAssertEqual(tracker.snapshotHeld(), ["cmd", "mouse:left", "shift"])

        let released = tracker.releaseAllHeld(postEvents: false)
        XCTAssertEqual(Set(released), Set(["cmd", "shift", "mouse:left"]))
        XCTAssertTrue(tracker.snapshotHeld().isEmpty)

        let detector = EscKillswitchDetector(windowSeconds: 1.0)
        XCTAssertEqual(detector.recordEscape(at: 10.0, ttsSpeaking: true), .singleEscapeInterrupt)
        XCTAssertEqual(detector.recordEscape(at: 10.6, ttsSpeaking: false), .doubleEscapeKillswitch)
        // Window resets after killswitch triggers
        XCTAssertEqual(detector.recordEscape(at: 10.8, ttsSpeaking: false), .none)
        XCTAssertEqual(detector.recordEscape(at: 12.5, ttsSpeaking: false), .none)
    }

    func testHotKeyParsingAndOverlayCoordinateHelper() {
        let defaultSpec = HotKeySpec.parse("opt+space")
        XCTAssertEqual(defaultSpec, .defaultLauncher)
        XCTAssertEqual(HotKeySpec.parse("Option+Space"), .defaultLauncher)
        XCTAssertNotNil(HotKeySpec.parse("ctrl+space"))
        XCTAssertNotNil(HotKeySpec.parse("cmd+shift+j"))
        XCTAssertNotNil(HotKeySpec.parse("opt+f8"))
        XCTAssertNil(HotKeySpec.parse(""))
        // Option+Space passes through Reverse Virtual Focus Routing so launcher hotkey always toggles closed
        XCTAssertTrue(UserInputTap.isSystemLevelShortcut(keyCode: CGKeyCode(kVK_Space), flags: .maskAlternate))

        let pt = OverlayCoordinateHelper.cgPointToAppKitScreen(CGPoint(x: 100, y: 200), primaryScreenHeight: 900)
        XCTAssertEqual(pt, CGPoint(x: 100, y: 700))

        let rect = OverlayCoordinateHelper.cgRectToAppKitScreen(CGRect(x: 50, y: 100, width: 200, height: 40), primaryScreenHeight: 900)
        XCTAssertEqual(rect, CGRect(x: 50, y: 760, width: 200, height: 40))
    }

    func testControlSocketClientUnixWebSocketAuthHandshake() throws {
        // Real AF_UNIX RFC6455 server verifying NWEndpoint.unix + NWProtocolWebSocket auth frame.
        let dir = FileManager.default.temporaryDirectory
            .appendingPathComponent("sd-\(UUID().uuidString.prefix(8))")
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: dir) }
        let sockPath = dir.appendingPathComponent("c.sock").path

        let listenFD = Darwin.socket(AF_UNIX, SOCK_STREAM, 0)
        XCTAssertGreaterThanOrEqual(listenFD, 0)
        defer { Darwin.close(listenFD) }

        var addr = sockaddr_un()
        addr.sun_family = sa_family_t(AF_UNIX)
        let pathBytes = Array(sockPath.utf8CString)
        XCTAssertLessThan(pathBytes.count, MemoryLayout.size(ofValue: addr.sun_path))
        withUnsafeMutablePointer(to: &addr.sun_path) { ptr in
            ptr.withMemoryRebound(to: CChar.self, capacity: pathBytes.count) { dst in
                for i in 0..<pathBytes.count { dst[i] = pathBytes[i] }
            }
        }
        let bindRes = withUnsafePointer(to: &addr) { ptr in
            ptr.withMemoryRebound(to: sockaddr.self, capacity: 1) { sa in
                Darwin.bind(listenFD, sa, socklen_t(MemoryLayout<sockaddr_un>.size))
            }
        }
        XCTAssertEqual(bindRes, 0)
        XCTAssertEqual(Darwin.listen(listenFD, 4), 0)

        let authExpectation = expectation(description: "Received auth frame over UDS WebSocket")
        let rxTextExpectation = expectation(description: "Client received server text frame")
        let rxBinaryExpectation = expectation(description: "Client received >125 byte binary TTS frame")

        final class Box: @unchecked Sendable {
            let lock = NSLock()
            var authToken: String?
            var labelState: String?
            var ttsBytes: Int = 0
        }
        let box = Box()

        let ttsPayload = Data(repeating: 0x42, count: 240)
        let ttsFrameBytes = try MediaFrameCodec.encode(
            MediaFrame(kind: .ttsPCM16, timestamp: 123.0, seq: 7, payload: ttsPayload)
        )

        DispatchQueue.global(qos: .userInitiated).async {
            let clientFD = Darwin.accept(listenFD, nil, nil)
            guard clientFD >= 0 else { return }
            defer { Darwin.close(clientFD) }

            var buf = [UInt8](repeating: 0, count: 4096)
            let n = Darwin.read(clientFD, &buf, buf.count)
            guard n > 0, let req = String(bytes: buf[0..<n], encoding: .utf8) else { return }
            guard let keyLine = req.split(separator: "\r\n").first(where: { $0.lowercased().hasPrefix("sec-websocket-key:") }) else {
                return
            }
            let key = keyLine.split(separator: ":", maxSplits: 1)[1].trimmingCharacters(in: .whitespaces)
            let accept = Self.wsAcceptKey(for: key)
            let response = "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: \(accept)\r\n\r\n"
            _ = response.utf8CString.withUnsafeBufferPointer { ptr in
                Darwin.write(clientFD, ptr.baseAddress, ptr.count - 1)
            }

            // Read first masked WebSocket frame
            var frameBuf = [UInt8](repeating: 0, count: 4096)
            let fn = Darwin.read(clientFD, &frameBuf, frameBuf.count)
            if fn >= 6 {
                var offset = 2
                var len = Int(frameBuf[1] & 0x7F)
                if len == 126 && fn >= 8 {
                    len = (Int(frameBuf[2]) << 8) | Int(frameBuf[3])
                    offset = 4
                }
                if fn >= offset + 4 + len {
                    let mask = Array(frameBuf[offset..<(offset + 4)])
                    var payload = Data(count: len)
                    for i in 0..<len {
                        payload[i] = frameBuf[offset + 4 + i] ^ mask[i % 4]
                    }
                    if let env = try? WireEnvelope.decode(payload), env.type == "auth" {
                        box.lock.lock()
                        box.authToken = env.data["token"]?.stringValue
                        box.lock.unlock()
                        authExpectation.fulfill()
                    }
                }
            }

            // Send server -> client text frame and 16-bit extended binary frame
            let serverEnv = WireEnvelope(
                type: "computer.label.updated",
                id: "srv-1",
                seq: 1,
                ts: 100.0,
                data: ["state": .string("working"), "label": .string("Testing")]
            )
            if let textData = try? WireEnvelope.encode(serverEnv) {
                let wsText = Self.encodeServerWSFrame(opcode: 0x1, payload: textData)
                wsText.withUnsafeBytes { ptr in
                    _ = Darwin.write(clientFD, ptr.baseAddress, ptr.count)
                }
            }
            let wsBin = Self.encodeServerWSFrame(opcode: 0x2, payload: ttsFrameBytes)
            wsBin.withUnsafeBytes { ptr in
                _ = Darwin.write(clientFD, ptr.baseAddress, ptr.count)
            }
            Thread.sleep(forTimeInterval: 0.25)
        }

        let client = ControlSocketClient(socketPath: sockPath, authToken: "test-token-123", appVersion: "0.1.0")
        client.onTextFrame = { env in
            if env.type == "computer.label.updated" {
                box.lock.lock()
                box.labelState = env.data["state"]?.stringValue
                box.lock.unlock()
                rxTextExpectation.fulfill()
            }
        }
        client.onBinaryFrame = { frame in
            if frame.kind == .ttsPCM16 {
                box.lock.lock()
                box.ttsBytes = frame.payload.count
                box.lock.unlock()
                rxBinaryExpectation.fulfill()
            }
        }
        client.connect()
        wait(for: [authExpectation, rxTextExpectation, rxBinaryExpectation], timeout: 5.0)
        client.disconnect()
        box.lock.lock()
        let capturedAuthToken = box.authToken
        let receivedLabelState = box.labelState
        let receivedTTSBytes = box.ttsBytes
        box.lock.unlock()
        XCTAssertEqual(capturedAuthToken, "test-token-123")
        XCTAssertEqual(receivedLabelState, "working")
        XCTAssertEqual(receivedTTSBytes, 240)
    }

    func testWave2FrameDiffCursorNoiseRejectionAndWindowCropFence() {
        // 256x160 grid ignores 1-3 cell blinking cursor noise while catching 6-cell small edits.
        let detector = FrameChangeDetector(gridWidth: 256, gridHeight: 160, deltaThreshold: 2.5, maxKeepaliveInterval: 5.0)
        let base = [UInt8](repeating: 240, count: 256 * 160)
        XCTAssertTrue(detector.evaluate(lumaGrid: base, now: 100.0).changed)

        var cursorBlink = base
        cursorBlink[1000] = 20
        cursorBlink[1256] = 20
        XCTAssertFalse(detector.evaluate(lumaGrid: cursorBlink, now: 101.0).changed)

        var smallTextEdit = base
        for i in 0..<6 {
            smallTextEdit[2000 + i] = 30
        }
        let editRes = detector.evaluate(lumaGrid: smallTextEdit, now: 101.25)
        XCTAssertTrue(editRes.changed)
        XCTAssertNotNil(editRes.diffBox)

        // Keepalive fires at 5.0s
        XCTAssertFalse(detector.evaluate(lumaGrid: smallTextEdit, now: 105.5).changed)
        XCTAssertTrue(detector.evaluate(lumaGrid: smallTextEdit, now: 106.5).changed)

        // Padded background window crop clamps inside display bounds and bumps DisplayFrameFence frameGen.
        let displayRect = CGRect(x: 0, y: 0, width: 1440, height: 900)
        let crop = ScreenCaptureManager.computePaddedWindowCrop(
            windowRects: [CGRect(x: 4, y: 50, width: 400, height: 500)],
            displayRect: displayRect,
            padding: 8.0
        )
        XCTAssertEqual(crop, CGRect(x: 0, y: 42, width: 412, height: 516))
        XCTAssertNil(ScreenCaptureManager.computePaddedWindowCrop(
            windowRects: [CGRect(x: 0, y: 0, width: 10, height: 10)],
            displayRect: displayRect
        ))

        let fence = DisplayFrameFence()
        let (fullSnap, _) = fence.recordFrame(
            displayID: 1,
            displayRect: displayRect,
            frameWidth: 1280,
            frameHeight: 800,
            scale: 2.0
        )
        let (cropSnap, switched) = fence.recordFrame(
            displayID: 1,
            displayRect: crop!,
            frameWidth: 824,
            frameHeight: 1032,
            scale: 2.0
        )
        XCTAssertTrue(switched)
        XCTAssertEqual(cropSnap.frameGen, fullSnap.frameGen + 1)
        XCTAssertFalse(fence.validate(commandFrameGen: fullSnap.frameGen))
        XCTAssertTrue(fence.validate(commandFrameGen: cropSnap.frameGen))

        // UserInputTap seeded cursor ignores WindowServer 0-12pt jitter on keyboard-only turns
        // while still triggering immediately on large user takeover (>28pt) or drag.
        let tap = UserInputTap()
        tap.setMode(.drive)
        tap.setDrivingTurn(true, initialCursor: CGPoint(x: 400, y: 400))
        XCTAssertFalse(tap.evaluatePointerMove(at: CGPoint(x: 400.5, y: 400.5), isDrag: false, now: 100.0))
        XCTAssertFalse(tap.evaluatePointerMove(at: CGPoint(x: 410, y: 400), isDrag: false, now: 100.05))
        // Medium nudge (18pt) requires 2 consecutive moves within 0.25s
        XCTAssertFalse(tap.evaluatePointerMove(at: CGPoint(x: 418, y: 400), isDrag: false, now: 100.10))
        XCTAssertTrue(tap.evaluatePointerMove(at: CGPoint(x: 420, y: 400), isDrag: false, now: 100.15))
        // Single large jump (>28pt) triggers immediately (S04 parity)
        XCTAssertTrue(tap.evaluatePointerMove(at: CGPoint(x: 460, y: 400), isDrag: false, now: 101.0))
        // Drag outside 12pt triggers immediately
        XCTAssertTrue(tap.evaluatePointerMove(at: CGPoint(x: 415, y: 400), isDrag: true, now: 101.5))
    }

    func testWave4TileBudgetScalerDualTierAndValidation() {
        // Basic validity checks
        XCTAssertTrue(TileBudgetScaler.isValidFrameSize(width: 1024, height: 672))
        XCTAssertFalse(TileBudgetScaler.isValidFrameSize(width: 1023, height: 672))
        XCTAssertFalse(TileBudgetScaler.isValidFrameSize(width: 0, height: 64))
        XCTAssertFalse(TileBudgetScaler.isValidFrameSize(width: 32 * 256, height: 64))
        XCTAssertFalse(TileBudgetScaler.isValidFrameSize(width: 32 * 65, height: 32 * 64))

        // M5 Retina 3024x1964 cruising tier <= TileBudgetScaler.cruiseCap
        let stdM5 = TileBudgetScaler.scaleToBudget(
            maxTiles: TileBudgetScaler.cruiseCap,
            srcW: 3024,
            srcH: 1964
        )
        XCTAssertEqual(Int(stdM5.width) % 2, 0)
        XCTAssertEqual(Int(stdM5.height) % 2, 0)
        XCTAssertTrue(TileBudgetScaler.isValidFrameSize(width: Int(stdM5.width), height: Int(stdM5.height)))
        let stdM5Tiles = TileBudgetScaler.tileCount(width: Int(stdM5.width), height: Int(stdM5.height))
        XCTAssertLessThanOrEqual(stdM5Tiles, TileBudgetScaler.cruiseCap)
        XCTAssertGreaterThan(stdM5Tiles, 650)

        // 4K 3840x2160 cruising tier <= TileBudgetScaler.cruiseCap
        let std4K = TileBudgetScaler.scaleToBudget(
            maxTiles: TileBudgetScaler.cruiseCap,
            srcW: 3840,
            srcH: 2160
        )
        XCTAssertEqual(Int(std4K.width) % 2, 0)
        XCTAssertEqual(Int(std4K.height) % 2, 0)
        XCTAssertLessThanOrEqual(TileBudgetScaler.tileCount(width: Int(std4K.width), height: Int(std4K.height)), TileBudgetScaler.cruiseCap)

        // Inspect tier <= 2,048 tiles is strictly larger than standard on 3024x1964
        let refM5 = CGSize(width: 3024, height: 1964)
        let inspectM5 = TileBudgetScaler.inspectSize(std: stdM5, ref: refM5, src: refM5)
        XCTAssertNotNil(inspectM5)
        if let ins = inspectM5 {
            XCTAssertTrue(TileBudgetScaler.isValidFrameSize(width: Int(ins.width), height: Int(ins.height)))
            XCTAssertGreaterThan(ins.width, stdM5.width)
            XCTAssertGreaterThan(ins.height, stdM5.height)
            let insTiles = TileBudgetScaler.tileCount(width: Int(ins.width), height: Int(ins.height))
            XCTAssertLessThanOrEqual(insTiles, 2048)
            XCTAssertGreaterThan(insTiles, stdM5Tiles)
        }

        // Source that already fits standard budget returns nil for inspectSize
        let smallSrc = CGSize(width: 800, height: 600)
        let smallStd = TileBudgetScaler.scaleToBudget(maxTiles: 768, srcW: 800, srcH: 600)
        XCTAssertEqual(smallStd, smallSrc)
        XCTAssertNil(TileBudgetScaler.inspectSize(std: smallStd, ref: smallSrc, src: smallSrc))

        // standardSize shrinks oversized cur and preserves valid cur >= 0.41*ref
        let shrunk = TileBudgetScaler.standardSize(
            cur: CGSize(width: 3024, height: 1964),
            ref: refM5,
            src: refM5
        )
        XCTAssertLessThanOrEqual(TileBudgetScaler.tileCount(width: Int(shrunk.width), height: Int(shrunk.height)), TileBudgetScaler.cruiseCap)
    }

    func testWave4StreamingLiveTypingOverlapCancelAndStreamingInk() {
        let policy = PrivacyPolicy()
        let fence = DisplayFrameFence()
        _ = fence.recordFrame(
            displayID: 1,
            displayRect: CGRect(x: 0, y: 0, width: 1440, height: 900),
            frameWidth: 1084,
            frameHeight: 704,
            scale: 2.0
        )

        final class StreamRecorder: OverlayCommandVisuals, @unchecked Sendable {
            let lock = NSLock()
            var typedChunks: [String] = []
            var inkDeltas: [(id: String, type: String, append: String?, pointCount: Int)] = []
            var cancelledIDs: [String] = []
            var finalizedIDs: [String] = []
            func animateCursorMove(to point: CGPoint, duration: TimeInterval) {}
            func animateCursorClick(at point: CGPoint) {}
            func drawInk(payload: InkDrawPayload) {}
            func clearInk() {}
            func speakText(_ text: String) {}
            func applyStreamingDelta(commandId: String, commandType: String, append: String?, points: [[Double]]?) {
                lock.lock()
                inkDeltas.append((commandId, commandType, append, points?.count ?? 0))
                lock.unlock()
            }
            func cancelStreamingAnnotation(commandId: String) {
                lock.lock()
                cancelledIDs.append(commandId)
                lock.unlock()
            }
            func finalizeStreamingAnnotation(commandId: String) {
                lock.lock()
                finalizedIDs.append(commandId)
                lock.unlock()
            }
        }

        let recorder = StreamRecorder()
        let executor = CommandExecutor(
            privacyPolicy: policy,
            frameFence: fence,
            axBuilder: AXSnapshotBuilder(privacyPolicy: policy),
            modifierTracker: ModifierTracker(),
            inputTap: UserInputTap(),
            visuals: recorder,
            frontmostBundleIDProvider: { "com.example.FixtureApp" },
            secureInputChecker: { false },
            liveTypingSink: { chunk, _ in
                recorder.lock.lock()
                recorder.typedChunks.append(chunk)
                recorder.lock.unlock()
            },
            backgroundSecureFieldChecker: { _ in false }
        )

        // 1. A typing preview may begin. No prefix ever reaches a keyboard.
        let beginRes = executor.execute(payload: ComputerCommandsPayload(
            cmdId: "cmd-s1",
            mode: .drive,
            frameSeq: 1,
            frameGen: 1,
            streamUpdates: [
                StreamingCommandUpdate(op: .begin, commandId: "lt-1", commandType: "type"),
            ]
        ))
        XCTAssertTrue(beginRes.ok)
        XCTAssertEqual(beginRes.status, .succeeded)
        XCTAssertEqual(beginRes.code, .ok)
        XCTAssertEqual(executor.currentActiveTypingID(), "lt-1")

        // Overlapping LiveTyping with a different command_id must fail with overlapping_live_typing
        let overlapRes = executor.execute(payload: ComputerCommandsPayload(
            cmdId: "cmd-s2",
            mode: .drive,
            frameSeq: 1,
            frameGen: 1,
            streamUpdates: [
                StreamingCommandUpdate(op: .begin, commandId: "lt-2", commandType: "type"),
            ]
        ))
        XCTAssertFalse(overlapRes.ok)
        XCTAssertEqual(overlapRes.error, "overlapping_live_typing")
        XCTAssertEqual(overlapRes.code, .overlappingLiveTyping)

        // A ready marker cannot authorize an unreviewed prefix.
        let readyRes = executor.execute(payload: ComputerCommandsPayload(
            cmdId: "cmd-s3",
            mode: .drive,
            frameSeq: 1,
            frameGen: 1,
            streamUpdates: [
                StreamingCommandUpdate(op: .delta, commandId: "lt-1", commandType: "type", append: "lo"),
                StreamingCommandUpdate(op: .ready, commandId: "lt-1", commandType: "type"),
            ]
        ))
        XCTAssertFalse(readyRes.ok)
        XCTAssertEqual(readyRes.error, "stream_input_denied")
        XCTAssertNil(executor.currentActiveTypingID())
        recorder.lock.lock()
        let chunks = recorder.typedChunks
        recorder.lock.unlock()
        XCTAssertTrue(chunks.isEmpty)

        // 2. Streaming ink begin -> delta -> cancelled & finalize
        let inkRes = executor.execute(payload: ComputerCommandsPayload(
            cmdId: "cmd-ink-1",
            mode: .guide,
            frameSeq: 1,
            frameGen: 1,
            streamUpdates: [
                StreamingCommandUpdate(op: .begin, commandId: "ink-1", commandType: "ink", points: [[100, 100]]),
                StreamingCommandUpdate(op: .delta, commandId: "ink-1", commandType: "ink", append: "Click here", points: [[150, 120]]),
                StreamingCommandUpdate(op: .ready, commandId: "ink-1", commandType: "ink"),
                StreamingCommandUpdate(op: .begin, commandId: "ink-2", commandType: "label", append: "Draft"),
                StreamingCommandUpdate(op: .cancelled, commandId: "ink-2", commandType: "label"),
            ]
        ))
        XCTAssertTrue(inkRes.ok)
        recorder.lock.lock()
        let deltasCount = recorder.inkDeltas.count
        let finalized = recorder.finalizedIDs
        let cancelled = recorder.cancelledIDs
        recorder.lock.unlock()
        XCTAssertEqual(deltasCount, 3)
        XCTAssertEqual(finalized, ["ink-1"])
        XCTAssertEqual(cancelled, ["ink-2"])

        // 3. Background LiveTyping must fail closed on AXSecureTextField in both begin and delta
        //    even when global IsSecureEventInputEnabled() is false.
        final class BoolBox: @unchecked Sendable {
            let lock = NSLock()
            var flag = false
            var typed: [String] = []
        }
        let secBox = BoolBox()
        let bgExecutor = CommandExecutor(
            privacyPolicy: policy,
            frameFence: fence,
            axBuilder: AXSnapshotBuilder(privacyPolicy: policy),
            modifierTracker: ModifierTracker(),
            inputTap: UserInputTap(),
            frontmostBundleIDProvider: { "com.example.OtherApp" },
            secureInputChecker: { false },
            liveTypingSink: { chunk, _ in
                secBox.lock.lock()
                secBox.typed.append(chunk)
                secBox.lock.unlock()
            },
            backgroundSecureFieldChecker: { _ in
                secBox.lock.lock()
                defer { secBox.lock.unlock() }
                return secBox.flag
            }
        )
        // Bind a running non-protected PID (Finder or current process's parent PID=1 launchd is non-protected)
        let runningTargetPID = NSWorkspace.shared.runningApplications.first(where: {
            $0.processIdentifier != ProcessInfo.processInfo.processIdentifier &&
            !policy.isProtectedBundleID($0.bundleIdentifier) &&
            !policy.isProtectedAppName($0.localizedName) &&
            !$0.isTerminated
        })?.processIdentifier ?? getppid()
        bgExecutor.pidBundleIDOverride = { pid in
            pid == runningTargetPID ? "com.example.TargetApp" : nil
        }
        bgExecutor.setBoundTarget(bundleID: nil, pid: runningTargetPID)

        // (a) Secure field active at .begin -> fail closed before acquiring activeTypingID
        secBox.lock.lock()
        secBox.flag = true
        secBox.lock.unlock()
        let bgBeginBlocked = bgExecutor.execute(payload: ComputerCommandsPayload(
            cmdId: "cmd-bg-sec-begin",
            mode: .background,
            frameSeq: 1,
            frameGen: 1,
            streamUpdates: [
                StreamingCommandUpdate(op: .begin, commandId: "lt-bg-1", commandType: "type"),
            ]
        ))
        XCTAssertFalse(bgBeginBlocked.ok)
        XCTAssertEqual(bgBeginBlocked.error, "secure_input")
        XCTAssertEqual(bgBeginBlocked.nackReason, "secure_input")
        XCTAssertEqual(bgBeginBlocked.code, .secureInput)
        XCTAssertNil(bgExecutor.currentActiveTypingID())

        // (b) Secure field becomes focused mid-stream before .delta -> fail closed, clear activeTypingID, 0 typed
        secBox.lock.lock()
        secBox.flag = false
        secBox.lock.unlock()
        let bgBeginOK = bgExecutor.execute(payload: ComputerCommandsPayload(
            cmdId: "cmd-bg-sec-begin-ok",
            mode: .background,
            frameSeq: 1,
            frameGen: 1,
            streamUpdates: [
                StreamingCommandUpdate(op: .begin, commandId: "lt-bg-2", commandType: "type"),
            ]
        ))
        XCTAssertTrue(bgBeginOK.ok)
        XCTAssertEqual(bgExecutor.currentActiveTypingID(), "lt-bg-2")

        secBox.lock.lock()
        secBox.flag = true
        secBox.lock.unlock()
        let bgDeltaBlocked = bgExecutor.execute(payload: ComputerCommandsPayload(
            cmdId: "cmd-bg-sec-delta",
            mode: .background,
            frameSeq: 1,
            frameGen: 1,
            streamUpdates: [
                StreamingCommandUpdate(op: .delta, commandId: "lt-bg-2", commandType: "type", append: "secret"),
            ]
        ))
        XCTAssertFalse(bgDeltaBlocked.ok)
        XCTAssertEqual(bgDeltaBlocked.error, "secure_input")
        XCTAssertEqual(bgDeltaBlocked.nackReason, "secure_input")
        XCTAssertEqual(bgDeltaBlocked.code, .secureInput)
        XCTAssertNil(bgExecutor.currentActiveTypingID())
        secBox.lock.lock()
        let bgTyped = secBox.typed
        secBox.lock.unlock()
        XCTAssertTrue(bgTyped.isEmpty)
    }

    func testWave4ElapsedCreditSleepAndStaleContextGuard() {
        // Pure elapsed_credit math
        XCTAssertEqual(
            CommandExecutor.computeRemainingSleepMs(
                requestedMs: 500,
                sleepMode: "elapsed_credit",
                captureMonotonicMs: 1000.0,
                nowMonotonicMs: 1350.0
            ),
            150.0,
            accuracy: 0.001
        )
        XCTAssertEqual(
            CommandExecutor.computeRemainingSleepMs(
                requestedMs: 500,
                sleepMode: "elapsed_credit",
                captureMonotonicMs: 1000.0,
                nowMonotonicMs: 1800.0
            ),
            0.0,
            accuracy: 0.001
        )
        XCTAssertEqual(
            CommandExecutor.computeRemainingSleepMs(
                requestedMs: 500,
                sleepMode: "fixed",
                captureMonotonicMs: 1000.0,
                nowMonotonicMs: 1800.0
            ),
            500.0,
            accuracy: 0.001
        )
        // Network time alone cannot shorten the requested wait.
        XCTAssertEqual(
            CommandExecutor.computeRemainingSleepMs(
                requestedMs: 600,
                sleepMode: "elapsed_credit",
                captureMonotonicMs: nil,
                captureNtpMs: 5000.0,
                nowNtpMs: 5400.0
            ),
            600.0,
            accuracy: 0.001
        )

        let policy = PrivacyPolicy()
        let fence = DisplayFrameFence()
        _ = fence.recordFrame(
            displayID: 1,
            displayRect: CGRect(x: 0, y: 0, width: 1440, height: 900),
            frameWidth: 1084,
            frameHeight: 704,
            scale: 2.0
        )
        final class TypedCounter: @unchecked Sendable {
            let lock = NSLock()
            var count = 0
        }
        let counter = TypedCounter()
        let executor = CommandExecutor(
            privacyPolicy: policy,
            frameFence: fence,
            axBuilder: AXSnapshotBuilder(privacyPolicy: policy),
            modifierTracker: ModifierTracker(),
            inputTap: UserInputTap(),
            frontmostBundleIDProvider: { "com.example.FixtureApp" },
            secureInputChecker: { false },
            liveTypingSink: { _, _ in
                counter.lock.lock()
                counter.count += 1
                counter.lock.unlock()
            }
        )

        // Elapsed credit sleep executes promptly when capture timestamp is already 350ms old
        let monoNow = SkydiveProtocolConstants.monotonicNowMs()
        let start = Date()
        let sleepRes = executor.execute(payload: ComputerCommandsPayload(
            cmdId: "cmd-sleep-credit",
            mode: .background,
            frameSeq: 1,
            frameGen: 1,
            cmds: [ComputerCommand(line: "sleep 400", verb: "sleep", args: [.int(400)])],
            inputCaptureMonotonicMs: monoNow - 360.0,
            sleepMode: "elapsed_credit"
        ))
        XCTAssertTrue(sleepRes.ok)
        XCTAssertLessThan(Date().timeIntervalSince(start), 0.40)

        // Record user interruption boundary at mono=2000 -> stale command (1500) skipped with 0 OS events
        executor.recordInterruption(monotonicMs: 2000.0, ntpMs: 1_700_000_002_000.0)
        let staleCmd = executor.execute(payload: ComputerCommandsPayload(
            cmdId: "cmd-stale-ctx",
            mode: .dryRun,
            frameSeq: 1,
            frameGen: 1,
            cmds: [ComputerCommand(line: "click 100 100", verb: "click", args: [.int(100), .int(100)])],
            inputCaptureMonotonicMs: 1500.0
        ))
        XCTAssertFalse(staleCmd.ok)
        XCTAssertEqual(staleCmd.status, .skipped)
        XCTAssertEqual(staleCmd.code, .staleContext)
        XCTAssertEqual(staleCmd.error, "stale_context")

        // Stale streaming LiveTyping update also skipped with 0 typed chunks
        let staleStream = executor.execute(payload: ComputerCommandsPayload(
            cmdId: "cmd-stale-stream",
            mode: .drive,
            frameSeq: 1,
            frameGen: 1,
            inputCaptureMonotonicMs: 1999.0,
            streamUpdates: [
                StreamingCommandUpdate(op: .begin, commandId: "lt-stale", commandType: "type"),
                StreamingCommandUpdate(op: .delta, commandId: "lt-stale", commandType: "type", append: "nope"),
            ]
        ))
        XCTAssertFalse(staleStream.ok)
        XCTAssertEqual(staleStream.code, .staleContext)
        XCTAssertEqual(counter.count, 0)

        // Fresh command captured AFTER interruption (2100 > 2000) succeeds
        let freshCmd = executor.execute(payload: ComputerCommandsPayload(
            cmdId: "cmd-fresh-ctx",
            mode: .dryRun,
            frameSeq: 1,
            frameGen: 1,
            cmds: [ComputerCommand(line: "click 100 100", verb: "click", args: [.int(100), .int(100)])],
            inputCaptureMonotonicMs: 2100.0
        ))
        XCTAssertTrue(freshCmd.ok)
        XCTAssertEqual(freshCmd.code, .ok)
    }

    func testWave4ChannelQuietTrackerAndSelectiveAIModifierRelease() {
        // Human motion only delays clicks and drag starts.
        let tracker = ChannelQuietTracker(pointerMs: 150, keyboardMs: 80, clickMs: 120)
        tracker.recordHumanEvent(channel: .pointer, nowMs: 1000.0)
        XCTAssertTrue(tracker.isQuiet(for: .pointer, nowMs: 1050.0))
        XCTAssertTrue(tracker.isQuiet(for: .keyboard, nowMs: 1050.0))
        XCTAssertEqual(tracker.remainingQuietMs(for: .click, nowMs: 1050.0), 100.0, accuracy: 0.001)
        XCTAssertTrue(tracker.isQuiet(for: .click, nowMs: 1150.0))

        tracker.recordHumanEvent(channel: .keyboard, nowMs: 2000.0)
        XCTAssertEqual(tracker.remainingQuietMs(for: .keyboard, nowMs: 2030.0), 50.0, accuracy: 0.001)
        XCTAssertTrue(tracker.isQuiet(for: .pointer, nowMs: 2030.0))
        XCTAssertEqual(tracker.remainingQuietMs(for: .click, nowMs: 2030.0), 50.0, accuracy: 0.001)

        tracker.recordHumanEvent(channel: .click, nowMs: 2100)
        for action in InputChannel.allCases {
            XCTAssertEqual(tracker.remainingQuietMs(for: action, nowMs: 2150), 70)
            XCTAssertTrue(tracker.isQuiet(for: action, nowMs: 2220))
        }

        tracker.updateQuietPeriods(pointerMs: 220, keyboardMs: 60, clickMs: 180)
        let updated = tracker.currentPeriods()
        XCTAssertEqual(updated.pointerMs, 220.0, accuracy: 0.001)
        XCTAssertEqual(updated.keyboardMs, 60.0, accuracy: 0.001)
        XCTAssertEqual(updated.clickMs, 180.0, accuracy: 0.001)

        // Selective AI-only modifier release + drag rollback to pressedAt point
        let modTracker = ModifierTracker()
        modTracker.markModifierDown("shift")
        modTracker.markMouseDown("left", at: CGPoint(x: 120, y: 240))
        XCTAssertEqual(modTracker.snapshotAIHeldModifiers(), ["shift"])

        var observedEvents: [(String, CGPoint?)] = []
        let released = modTracker.releaseAIHeldOnly(
            postEvents: false,
            cursorPoint: CGPoint(x: 500, y: 500),
            eventObserver: { kind, pt in
                observedEvents.append((kind, pt))
            }
        )
        XCTAssertEqual(Set(released), Set(["shift", "mouse:left"]))
        XCTAssertTrue(modTracker.snapshotHeld().isEmpty)
        // Must ONLY release AI-held shift (never human-held cmd/option) and roll back drag to (120, 240)
        XCTAssertEqual(observedEvents.map(\.0), ["keyUp:shift", "dragRollback:left", "mouseUp:left"])
        XCTAssertEqual(observedEvents[1].1, CGPoint(x: 120, y: 240))
        XCTAssertEqual(observedEvents[2].1, CGPoint(x: 120, y: 240))
    }

    func testWave4ReverseVirtualFocusRoutingAndComposerBuffer() {
        // Synthetic AI events must NEVER be swallowed even when composer is capturing
        XCTAssertEqual(
            UserInputTap.evaluateVirtualComposerKeyEvent(
                type: .keyDown,
                keyCode: CGKeyCode(kVK_ANSI_A),
                flags: [],
                isSynthetic: true,
                composerCapturing: true,
                secureInput: false,
                activeTap: true
            ),
            .passThrough
        )

        // System-level shortcuts pass through untouched
        for (code, flags) in [
            (CGKeyCode(kVK_Tab), CGEventFlags.maskCommand),
            (CGKeyCode(kVK_Space), CGEventFlags.maskCommand),
            (CGKeyCode(kVK_ANSI_Q), CGEventFlags.maskCommand),
            (CGKeyCode(kVK_Escape), CGEventFlags([.maskCommand, .maskAlternate])),
            (CGKeyCode(kVK_LeftArrow), CGEventFlags.maskControl),
        ] {
            XCTAssertEqual(
                UserInputTap.evaluateVirtualComposerKeyEvent(
                    type: .keyDown,
                    keyCode: code,
                    flags: flags,
                    isSynthetic: false,
                    composerCapturing: true,
                    secureInput: false,
                    activeTap: true
                ),
                .passThrough
            )
        }

        // Physical typing while composer is open routes virtually and swallows keyUp
        XCTAssertEqual(
            UserInputTap.evaluateVirtualComposerKeyEvent(
                type: .keyDown,
                keyCode: CGKeyCode(kVK_ANSI_H),
                flags: [],
                isSynthetic: false,
                composerCapturing: true,
                secureInput: false,
                activeTap: true
            ),
            .routeToComposer
        )
        XCTAssertEqual(
            UserInputTap.evaluateVirtualComposerKeyEvent(
                type: .keyUp,
                keyCode: CGKeyCode(kVK_ANSI_H),
                flags: [],
                isSynthetic: false,
                composerCapturing: true,
                secureInput: false,
                activeTap: true
            ),
            .swallowOnly
        )
        XCTAssertEqual(
            UserInputTap.evaluateVirtualComposerKeyEvent(
                type: .keyDown,
                keyCode: CGKeyCode(kVK_Escape),
                flags: [],
                isSynthetic: false,
                composerCapturing: true,
                secureInput: false,
                activeTap: true
            ),
            .closeComposer
        )
        // SecureInput disables virtual routing so focus-borrow fallback takes over
        XCTAssertEqual(
            UserInputTap.evaluateVirtualComposerKeyEvent(
                type: .keyDown,
                keyCode: CGKeyCode(kVK_ANSI_H),
                flags: [],
                isSynthetic: false,
                composerCapturing: true,
                secureInput: true,
                activeTap: true
            ),
            .passThrough
        )

        // VirtualComposerBuffer editing, clipboard, submit, and escape
        var buf = VirtualComposerBuffer()
        XCTAssertEqual(buf.handleKey(keyCode: CGKeyCode(kVK_ANSI_H), characters: "h", flags: []), .updated("h"))
        XCTAssertEqual(buf.handleKey(keyCode: CGKeyCode(kVK_ANSI_I), characters: "i", flags: []), .updated("hi"))
        XCTAssertEqual(buf.handleKey(keyCode: CGKeyCode(kVK_Delete), characters: nil, flags: []), .updated("h"))
        XCTAssertEqual(buf.handleKey(keyCode: CGKeyCode(kVK_ANSI_A), characters: "a", flags: .maskCommand), .updated("h"))
        XCTAssertTrue(buf.allSelected)
        XCTAssertEqual(buf.handleKey(keyCode: CGKeyCode(kVK_ANSI_V), characters: "v", flags: .maskCommand, clipboardText: "open\nFinder"), .updated("open Finder"))
        XCTAssertEqual(buf.handleKey(keyCode: CGKeyCode(kVK_ANSI_C), characters: "c", flags: .maskCommand), .copy("open Finder"))
        XCTAssertEqual(buf.handleKey(keyCode: CGKeyCode(kVK_Return), characters: "\r", flags: []), .submit("open Finder"))
        XCTAssertEqual(buf.text, "")
        XCTAssertEqual(buf.handleKey(keyCode: CGKeyCode(kVK_Escape), characters: nil, flags: []), .close)
    }

    func testWave4KeyboardLayoutAndPointerKinematics() {
        // Dynamic KeyboardLayout table + ASCII fallback + reverse UCKeyTranslate
        KeyboardLayout.shared.warmUp()
        XCTAssertEqual(KeyboardLayout.shared.resolveStroke("return")?.code, CGKeyCode(kVK_Return))
        XCTAssertEqual(KeyboardLayout.shared.resolveStroke("f20")?.code, CGKeyCode(kVK_F20))
        XCTAssertNotNil(KeyboardLayout.shared.resolveStroke("c"))
        XCTAssertNotNil(KeyboardLayout.shared.resolveStroke("v"))
        XCTAssertNotNil(KeyboardLayout.shared.resolveStroke("="))
        XCTAssertNotNil(KeyboardLayout.shared.resolveStroke("+"))
        XCTAssertNotNil(KeyboardLayout.shared.resolveStroke("_"))

        if let asciiData = KeyboardLayout.copyCurrentLayoutData(asciiCapableOnly: true) {
            let table = KeyboardLayout.buildTable(from: asciiData, fallbackASCIIData: asciiData)
            XCTAssertNotNil(table["a"])
            XCTAssertNotNil(table["c"])
            XCTAssertNotNil(table["+"])
            XCTAssertEqual(table["+"]?.flags.contains(.maskShift), true)
            XCTAssertEqual(
                KeyboardLayout.translateKeyCode(CGKeyCode(kVK_ANSI_A), flags: [], layoutData: asciiData),
                "a"
            )
            XCTAssertEqual(
                KeyboardLayout.translateKeyCode(CGKeyCode(kVK_ANSI_A), flags: .maskShift, layoutData: asciiData),
                "A"
            )
        }
    }

    func testPointerSpeedPresetsExplicitThresholdAndHeldButtons() {
        for (distance, seconds) in [(1.5, 0.00088283), (150, 0.05433234), (600, 0.11538462),
                                    (1200, 0.15209114), (1800, 0.17459334)] {
            XCTAssertEqual(PointerKinematics.durationSeconds(distancePt: distance, mode: .balanced),
                           seconds, accuracy: 0.000001)
            XCTAssertEqual(PointerKinematics.durationSeconds(distancePt: distance, mode: .deliberate),
                           seconds * 2, accuracy: 0.000001)
        }
        XCTAssertEqual(PointerKinematics.durationSeconds(distancePt: 600, mode: .fast), 0.0)
        XCTAssertEqual(PointerKinematics.durationSeconds(distancePt: 600, mode: .balanced, reduceMotion: true), 0.0)
        XCTAssertEqual(PointerKinematics.durationSeconds(distancePt: 1200, mode: .deliberate, dragging: true),
                       1200.0 / 2600, accuracy: 0.000001)
        for mode in PointerSpeedMode.allCases {
            for speed in [1.0, 99.5, 5199, 5200] {
                XCTAssertEqual(PointerKinematics.durationSeconds(distancePt: 1200, mode: mode,
                                                               explicitSpeedPtPerSec: speed),
                               1200 / speed, accuracy: 0.000001)
            }
            XCTAssertEqual(PointerKinematics.durationSeconds(distancePt: 1200, mode: mode,
                                                           explicitSpeedPtPerSec: 5201), 0)
            XCTAssertEqual(PointerKinematics.durationSeconds(distancePt: 1200, mode: mode,
                                                           explicitSpeedPtPerSec: 6000, dragging: true),
                           0.2, accuracy: 0.000001)
        }
    }

    func testWave4AudioChunkerVoiceProcessingSafetyAndCoordinatorWire() throws {
        // PCMChunker produces exact 40ms (960 samples = 1920 bytes) frames
        let chunker = PCMChunker()
        XCTAssertEqual(chunker.chunkBytes, 1920)
        let part1 = Data(repeating: 0x01, count: 1000)
        let part2 = Data(repeating: 0x02, count: 3000)
        XCTAssertTrue(chunker.append(part1).isEmpty)
        let emitted = chunker.append(part2)
        XCTAssertEqual(emitted.count, 2)
        XCTAssertEqual(emitted[0].count, 1920)
        XCTAssertEqual(emitted[1].count, 1920)
        XCTAssertEqual(chunker.flush()?.count, 160)
        XCTAssertNil(chunker.flush())

        // RMS dBFS level normalization
        let silence = Data(repeating: 0, count: 1920)
        XCTAssertEqual(PCMChunker.normalizedRmsLevel(pcm16: silence), 0.0, accuracy: 0.001)
        var loudSamples = [Int16](repeating: 30_000, count: 960)
        let loudData = Data(bytes: &loudSamples, count: loudSamples.count * MemoryLayout<Int16>.size)
        XCTAssertGreaterThan(PCMChunker.normalizedRmsLevel(pcm16: loudData), 0.9)

        // MicAudioCapture keeps VoiceProcessingIO disabled (Bluetooth HFP safety)
        let mic = MicAudioCapture()
        XCTAssertEqual(mic.state, .off)
        XCTAssertTrue(mic.isVoiceProcessingDisabled)

        // Wire decoding for stream_updates without cmds, inspect request, audio.clear
        let streamJSON = """
        {"cmd_id":"c-1","mode":"drive","frame_seq":4,"frame_gen":2,"batch_seq":9,"input_capture_monotonic_ms":1234.5,"sleep_mode":"elapsed_credit","stream_updates":[{"op":"delta","command_id":"lt-9","command_type":"type","append":"abc"}]}
        """
        let decodedCmds = try JSONDecoder().decode(ComputerCommandsPayload.self, from: Data(streamJSON.utf8))
        XCTAssertEqual(decodedCmds.cmds.count, 0)
        XCTAssertEqual(decodedCmds.batchSeq, 9)
        XCTAssertEqual(decodedCmds.sleepMode, "elapsed_credit")
        XCTAssertEqual(decodedCmds.streamUpdates?.first?.op, .delta)
        XCTAssertEqual(decodedCmds.streamUpdates?.first?.append, "abc")

        let inspectJSON = """
        {"request_id":"req-1","tier":"inspect","rect":[10,20,300,200]}
        """
        let decodedInspect = try JSONDecoder().decode(ComputerInspectRequestPayload.self, from: Data(inspectJSON.utf8))
        XCTAssertEqual(decodedInspect.requestId, "req-1")
        XCTAssertEqual(decodedInspect.tier, .inspect)
        XCTAssertEqual(decodedInspect.rect, [10, 20, 300, 200])

        let audioClearJSON = """
        {"reason":"user_barge_in","cleared_before_seq":12}
        """
        let decodedClear = try JSONDecoder().decode(AudioClearPayload.self, from: Data(audioClearJSON.utf8))
        XCTAssertEqual(decodedClear.reason, .userBargeIn)
        XCTAssertEqual(decodedClear.clearedBeforeSeq, 12)

        // Coordinator applies session.created / settings.response quiet periods + pointer speed + audio.clear
        let coord = SkydiveCoordinator(
            socketPath: "/tmp/unused-skydive-test.sock",
            authToken: "tok",
            appVersion: "0.1.0",
            shouldExitOnStop: false
        )
        coord.handleEnvelopeForTesting(WireEnvelope(
            type: "session.created",
            id: "s-1",
            seq: 1,
            ts: 100.0,
            data: [
                "session_id": .string("sess-1"),
                "mode": .string("dry-run"),
                "capabilities": .array([]),
                "protected_bundle_ids": .array([]),
                "quiet_periods": .object([
                    "pointer_ms": .double(240),
                    "keyboard_ms": .double(95),
                    "click_ms": .double(160),
                ]),
                "pointer_speed_mode": .string("deliberate"),
            ]
        ))
        let qp1 = coord.currentQuietPeriodsForTesting()
        XCTAssertEqual(qp1.pointerMs, 240, accuracy: 0.001)
        XCTAssertEqual(qp1.keyboardMs, 95, accuracy: 0.001)
        XCTAssertEqual(qp1.clickMs, 160, accuracy: 0.001)
        XCTAssertEqual(coord.currentPointerSpeedModeForTesting(), .deliberate)

        coord.handleEnvelopeForTesting(WireEnvelope(
            type: "settings.response",
            id: "set-1",
            seq: 2,
            ts: 101.0,
            data: [
                "request_id": .string("r-1"),
                "sections": .array([
                    .object([
                        "title": .string("Capture & Pacing"),
                        "controls": .array([
                            .object(["id": .string("pointerQuietPeriodMs"), "value": .string("180")]),
                            .object(["id": .string("pointerSpeedMode"), "value": .string("fast")]),
                        ]),
                    ]),
                ]),
            ]
        ))
        XCTAssertEqual(coord.currentQuietPeriodsForTesting().pointerMs, 180, accuracy: 0.001)
        XCTAssertEqual(coord.currentPointerSpeedModeForTesting(), .fast)

        let genBefore = coord.currentSpeechClearGenerationForTesting()
        coord.handleEnvelopeForTesting(WireEnvelope(
            type: "audio.clear",
            id: "ac-1",
            seq: 3,
            ts: 102.0,
            data: ["reason": .string("user_barge_in")]
        ))
        XCTAssertEqual(coord.currentSpeechClearGenerationForTesting(), genBefore + 1)
    }

    func testDemoCaptureFlagDefaultsToVisibleAndSupportsOptInHiding() {
        // Default visible (.readOnly) so UU Remote / Screen Sharing see the capsule
        // while ScreenCaptureManager excludes LingerSkydive.app from VLM frames via SCContentFilter.
        XCTAssertTrue(SkydiveAppMain.parseAllowDemoCapture(args: [], environment: [:]))
        XCTAssertTrue(SkydiveAppMain.parseAllowDemoCapture(args: ["--allow-demo-capture"], environment: [:]))
        XCTAssertTrue(SkydiveAppMain.parseAllowDemoCapture(args: [], environment: ["SKYDIVE_ALLOW_DEMO_CAPTURE": "1"]))
        XCTAssertTrue(SkydiveAppMain.parseAllowDemoCapture(args: [], environment: ["SKYDIVE_ALLOW_DEMO_CAPTURE": "true"]))
        XCTAssertFalse(SkydiveAppMain.parseAllowDemoCapture(args: [], environment: ["SKYDIVE_ALLOW_DEMO_CAPTURE": "0"]))
        XCTAssertFalse(SkydiveAppMain.parseAllowDemoCapture(args: [], environment: ["SKYDIVE_ALLOW_DEMO_CAPTURE": "false"]))
        XCTAssertFalse(SkydiveAppMain.parseAllowDemoCapture(args: ["--hide-from-screen-sharing"], environment: [:]))
        XCTAssertFalse(SkydiveAppMain.parseAllowDemoCapture(args: ["--hide-from-capture"], environment: [:]))
        XCTAssertFalse(SkydiveAppMain.parseAllowDemoCapture(args: [], environment: ["SKYDIVE_HIDE_FROM_SCREEN_SHARING": "1"]))

        XCTAssertEqual(OverlayWindowController.resolveSharingType(allowDemoCapture: false), .none)
        XCTAssertEqual(OverlayWindowController.resolveSharingType(allowDemoCapture: true), .readOnly)
    }

    func testMinimalSingleCapsuleHUDAndMicPermissionFallback() {
        // Stop icon hidden when idle/done/error; visible when active/paused
        XCTAssertFalse(OverlayWindowController.shouldShowStopButton(for: .idle))
        XCTAssertFalse(OverlayWindowController.shouldShowStopButton(for: .done))
        XCTAssertFalse(OverlayWindowController.shouldShowStopButton(for: .error))
        XCTAssertTrue(OverlayWindowController.shouldShowStopButton(for: .listening))
        XCTAssertTrue(OverlayWindowController.shouldShowStopButton(for: .thinking))
        XCTAssertTrue(OverlayWindowController.shouldShowStopButton(for: .working))
        XCTAssertTrue(OverlayWindowController.shouldShowStopButton(for: .waiting))
        XCTAssertTrue(OverlayWindowController.shouldShowStopButton(for: .paused))

        // Recording and working keep the idle width so Stop stays where Mic was clicked.
        let idleW = OverlayWindowController.capsuleWidth(isComposerOpen: false, state: .idle)
        let activeW = OverlayWindowController.capsuleWidth(isComposerOpen: false, state: .working)
        let listeningW = OverlayWindowController.capsuleWidth(isComposerOpen: false, state: .listening)
        let expandedW = OverlayWindowController.capsuleWidth(isComposerOpen: true, state: .idle)
        XCTAssertEqual(listeningW, idleW)
        XCTAssertEqual(activeW, idleW)
        XCTAssertLessThan(idleW, expandedW)

        // Send arrow icon hidden when composer closed or empty; visible only when non-empty
        XCTAssertFalse(OverlayWindowController.shouldShowSendButton(composerOpen: false, text: "hello"))
        XCTAssertFalse(OverlayWindowController.shouldShowSendButton(composerOpen: true, text: ""))
        XCTAssertFalse(OverlayWindowController.shouldShowSendButton(composerOpen: true, text: "   "))
        XCTAssertTrue(OverlayWindowController.shouldShowSendButton(composerOpen: true, text: "open Safari"))

        // Idle state shows clean Codex-aligned placeholder rather than "Skydive Ready"
        let idleDisplay = OverlayWindowController.compactStatusDisplay(for: .idle, label: "Skydive Ready", detail: nil)
        XCTAssertTrue(idleDisplay.isPlaceholder)
        XCTAssertEqual(idleDisplay.text, "Talk or type")

        // Listening state never echoes user speech into the capsule or external reply bubble
        let listeningTranscript = "Hey Skydive please open Chrome and search for weather"
        XCTAssertNil(OverlayWindowController.externalReplyText(for: .listening, label: listeningTranscript, detail: nil))
        let listeningDisplay = OverlayWindowController.compactStatusDisplay(for: .listening, label: listeningTranscript, detail: nil)
        XCTAssertTrue(listeningDisplay.isPlaceholder)
        XCTAssertEqual(listeningDisplay.text, "Talk or type")

        // Clicking outside the capsule or pressing Cmd+Tab immediately releases virtual keyboard capture
        let capsuleRect = CGRect(x: 600, y: 800, width: 320, height: 42)
        XCTAssertTrue(
            UserInputTap.shouldBlurVirtualComposer(
                type: .leftMouseDown,
                point: CGPoint(x: 100, y: 100),
                keyCode: 0,
                flags: [],
                isSynthetic: false,
                composerCapturing: true,
                isPointInsideComposer: { capsuleRect.contains($0) }
            )
        )
        XCTAssertFalse(
            UserInputTap.shouldBlurVirtualComposer(
                type: .leftMouseDown,
                point: CGPoint(x: 700, y: 820),
                keyCode: 0,
                flags: [],
                isSynthetic: false,
                composerCapturing: true,
                isPointInsideComposer: { capsuleRect.contains($0) }
            )
        )
        XCTAssertTrue(
            UserInputTap.shouldBlurVirtualComposer(
                type: .keyDown,
                point: .zero,
                keyCode: CGKeyCode(kVK_Tab),
                flags: .maskCommand,
                isSynthetic: false,
                composerCapturing: true,
                isPointInsideComposer: { capsuleRect.contains($0) }
            )
        )
        XCTAssertFalse(
            UserInputTap.shouldBlurVirtualComposer(
                type: .keyDown,
                point: .zero,
                keyCode: CGKeyCode(kVK_ANSI_A),
                flags: [],
                isSynthetic: false,
                composerCapturing: true,
                isPointInsideComposer: { capsuleRect.contains($0) }
            )
        )

        let workingDisplay = OverlayWindowController.compactStatusDisplay(for: .working, label: "Clicking", detail: nil)
        XCTAssertFalse(workingDisplay.isPlaceholder)
        XCTAssertEqual(workingDisplay.text, "Clicking")

        // Compact mode chip titles
        XCTAssertEqual(OverlayWindowController.modeChipTitle(for: .drive), "Drive")
        XCTAssertEqual(OverlayWindowController.modeChipTitle(for: .guide), "Guide")
        XCTAssertEqual(OverlayWindowController.modeChipTitle(for: .background), "BG")
        XCTAssertEqual(OverlayWindowController.modeChipTitle(for: .dryRun), "Dry-run")

        // Microphone permission fallback opens System Settings only when already denied/restricted
        XCTAssertTrue(PermissionsManager.shouldOpenSettingsFallback(for: .denied))
        XCTAssertTrue(PermissionsManager.shouldOpenSettingsFallback(for: .restricted))
        XCTAssertFalse(PermissionsManager.shouldOpenSettingsFallback(for: .notDetermined))
        XCTAssertFalse(PermissionsManager.shouldOpenSettingsFallback(for: .authorized))

        // Confirm Pill clamps horizontally at left/right screen edges and flips below capsule near top edge
        let visible = CGRect(x: 0, y: 0, width: 1512, height: 950)
        let confirmSize = CGSize(width: 372, height: 72)

        // Lower-left sidebar anchor (capsule x=16, w=248 -> centeredX would be -46 without clamping)
        let leftOrigin = OverlayWindowController.clampedConfirmOrigin(
            capsuleFrame: CGRect(x: 16, y: 24, width: 248, height: 42),
            confirmSize: confirmSize,
            visibleBounds: visible
        )
        XCTAssertEqual(leftOrigin.x, 16, accuracy: 0.01)
        XCTAssertEqual(leftOrigin.y, 76, accuracy: 0.01)

        // Right-edge anchor clamps to visible.maxX - confirmWidth - 16
        let rightOrigin = OverlayWindowController.clampedConfirmOrigin(
            capsuleFrame: CGRect(x: 1248, y: 24, width: 248, height: 42),
            confirmSize: confirmSize,
            visibleBounds: visible
        )
        XCTAssertEqual(rightOrigin.x, 1512 - 372 - 16, accuracy: 0.01)

        // Top-edge anchor flips Confirm Pill below the capsule instead of clipping off the top
        let topOrigin = OverlayWindowController.clampedConfirmOrigin(
            capsuleFrame: CGRect(x: 600, y: 890, width: 308, height: 42),
            confirmSize: confirmSize,
            visibleBounds: visible
        )
        XCTAssertEqual(topOrigin.y, 890 - 72 - 10, accuracy: 0.01)
        XCTAssertLessThanOrEqual(topOrigin.y + confirmSize.height, visible.maxY - 16)

        // Codex-style floating capsule omits the mode chip completely
        XCTAssertFalse(OverlayWindowController.showsModeChip)
    }

    func testCapsuleDragThresholdClampingAndLauncherToggleOpenClose() {
        // Drag vs click threshold distinguishes <= 3.5pt taps from > 3.5pt drags
        XCTAssertFalse(OverlayWindowController.isDragDistance(
            start: CGPoint(x: 500, y: 100),
            current: CGPoint(x: 502, y: 102)
        ))
        XCTAssertTrue(OverlayWindowController.isDragDistance(
            start: CGPoint(x: 500, y: 100),
            current: CGPoint(x: 505, y: 100)
        ))

        let visible = CGRect(x: 0, y: 0, width: 1512, height: 950)
        let size = CGSize(width: OverlayWindowController.compactIdleWidth, height: OverlayWindowController.capsuleHeight)

        // Dragging past left/bottom edge clamps cleanly inside visible bounds with 16pt margin
        let clampedBottomLeft = OverlayWindowController.draggedCapsuleOrigin(
            startOrigin: CGPoint(x: 100, y: 80),
            dragStart: CGPoint(x: 150, y: 100),
            currentPoint: CGPoint(x: -400, y: -200),
            capsuleSize: size,
            visibleBounds: visible
        )
        XCTAssertEqual(clampedBottomLeft.x, 16, accuracy: 0.01)
        XCTAssertEqual(clampedBottomLeft.y, 16, accuracy: 0.01)

        // Dragging past right/top edge clamps cleanly inside visible bounds
        let clampedTopRight = OverlayWindowController.draggedCapsuleOrigin(
            startOrigin: CGPoint(x: 900, y: 700),
            dragStart: CGPoint(x: 950, y: 720),
            currentPoint: CGPoint(x: 2400, y: 1800),
            capsuleSize: size,
            visibleBounds: visible
        )
        XCTAssertEqual(clampedTopRight.x, visible.maxX - size.width - 16, accuracy: 0.01)
        XCTAssertEqual(clampedTopRight.y, visible.maxY - size.height - 16, accuracy: 0.01)

        // Normal mid-screen drag preserves exact offset
        let midDrag = OverlayWindowController.draggedCapsuleOrigin(
            startOrigin: CGPoint(x: 400, y: 200),
            dragStart: CGPoint(x: 450, y: 220),
            currentPoint: CGPoint(x: 610, y: 470),
            capsuleSize: size,
            visibleBounds: visible
        )
        XCTAssertEqual(midDrag.x, 560, accuracy: 0.01)
        XCTAssertEqual(midDrag.y, 450, accuracy: 0.01)

        // Deterministic Ctrl+Space toggle open/close transition
        let openStep = SkydiveCoordinator.nextLauncherVisibility(currentlyVisible: false)
        XCTAssertTrue(openStep.visible)
        XCTAssertTrue(openStep.openComposer)
        let closeStep = SkydiveCoordinator.nextLauncherVisibility(currentlyVisible: true)
        XCTAssertFalse(closeStep.visible)
        XCTAssertFalse(closeStep.openComposer)

        // Single Esc dismisses visible capsule when idle/done/error, NOT when actively working
        XCTAssertTrue(SkydiveCoordinator.shouldDismissCapsuleOnEscape(isVisible: true, state: .idle))
        XCTAssertTrue(SkydiveCoordinator.shouldDismissCapsuleOnEscape(isVisible: true, state: .done))
        XCTAssertTrue(SkydiveCoordinator.shouldDismissCapsuleOnEscape(isVisible: true, state: .error))
        XCTAssertFalse(SkydiveCoordinator.shouldDismissCapsuleOnEscape(isVisible: false, state: .idle))
        XCTAssertFalse(SkydiveCoordinator.shouldDismissCapsuleOnEscape(isVisible: true, state: .working))
        XCTAssertFalse(SkydiveCoordinator.shouldDismissCapsuleOnEscape(isVisible: true, state: .thinking))
        XCTAssertFalse(SkydiveCoordinator.shouldDismissCapsuleOnEscape(isVisible: true, state: .listening))

        // Live SkydiveCoordinator state transitions for Ctrl+Space toggle & idle Esc dismiss
        let coord = SkydiveCoordinator(
            socketPath: "/tmp/unused-skydive-toggle.sock",
            authToken: "tok",
            appVersion: "0.1.0",
            shouldExitOnStop: false
        )
        XCTAssertFalse(coord.isOverlayVisibleForTesting())
        coord.toggleLauncherVisibility()
        XCTAssertTrue(coord.isOverlayVisibleForTesting())
        coord.toggleLauncherVisibility()
        XCTAssertFalse(coord.isOverlayVisibleForTesting())
        coord.toggleLauncherVisibility()
        XCTAssertTrue(coord.isOverlayVisibleForTesting())
        // Idle Esc closes the visible capsule
        coord.handleEscapeDismiss(fromComposer: true)
        XCTAssertFalse(coord.isOverlayVisibleForTesting())

        // While actively working, single Esc keeps the capsule visible (so Esc x2 remains killswitch)
        coord.toggleLauncherVisibility()
        XCTAssertTrue(coord.isOverlayVisibleForTesting())
        coord.handleEnvelopeForTesting(WireEnvelope(
            type: "computer.label.updated",
            id: "lbl-active",
            seq: 1,
            ts: 100.0,
            data: ["state": .string("working"), "label": .string("Working")]
        ))
        coord.handleEscapeDismiss(fromComposer: true)
        XCTAssertTrue(coord.isOverlayVisibleForTesting())
        // Ctrl+Space can still explicitly hide the capsule on demand
        coord.toggleLauncherVisibility()
        XCTAssertFalse(coord.isOverlayVisibleForTesting())

        // Defensive turn-boundary held-key release on terminal label transitions (.idle / .done / .error)
        XCTAssertTrue(SkydiveCoordinator.isTerminalTurnState(.idle))
        XCTAssertTrue(SkydiveCoordinator.isTerminalTurnState(.done))
        XCTAssertTrue(SkydiveCoordinator.isTerminalTurnState(.error))
        XCTAssertFalse(SkydiveCoordinator.isTerminalTurnState(.working))
        XCTAssertFalse(SkydiveCoordinator.isTerminalTurnState(.thinking))

        let dCode = KeyboardLayout.shared.resolveStroke("d")!.code
        coord.markKeyDownForTesting("d", code: dCode)
        // Non-terminal working state preserves held key during an active turn
        coord.handleEnvelopeForTesting(WireEnvelope(
            type: "computer.label.updated",
            id: "lbl-keep-hold",
            seq: 2,
            ts: 101.0,
            data: ["state": .string("working"), "label": .string("Moving")]
        ))
        XCTAssertEqual(coord.snapshotHeldInputsForTesting(), ["key:d"])

        // Terminal states (.done, .idle, .error) defensively release any AI-held key
        for (idx, terminal) in ["done", "idle", "error"].enumerated() {
            // Re-enter active turn before arming key so a prior terminal barrier cannot race.
            coord.handleEnvelopeForTesting(WireEnvelope(
                type: "computer.label.updated",
                id: "lbl-act-\(idx)",
                seq: UInt64(100 + idx),
                ts: 101.5 + Double(idx),
                data: ["state": .string("working"), "label": .string("Moving")]
            ))
            coord.markKeyDownForTesting("d", code: dCode)
            XCTAssertEqual(coord.snapshotHeldInputsForTesting(), ["key:d"])
            coord.handleEnvelopeForTesting(WireEnvelope(
                type: "computer.label.updated",
                id: "lbl-term-\(idx)",
                seq: UInt64(10 + idx),
                ts: 102.0 + Double(idx),
                data: ["state": .string(terminal), "label": .string(terminal.capitalized)]
            ))
            XCTAssertTrue(coord.snapshotHeldInputsForTesting().isEmpty, "Held key leaked across terminal state \(terminal)")
        }
    }

    func testDragTrajectoryPostActionRelativeWaitRegularKeyHoldAndAXGeometryGuard() {
        // 1. Ease-in-out drag trajectory ends at exact destination with lossless integer deltas
        let start = CGPoint(x: 320.2, y: 640.4)
        let end = CGPoint(x: 482.7, y: 410.1)
        let trajectory = CommandExecutor.buildDragTrajectory(from: start, to: end, steps: 18)
        XCTAssertEqual(trajectory.count, 18)
        XCTAssertEqual(trajectory.last!.point.x, end.x, accuracy: 0.001)
        XCTAssertEqual(trajectory.last!.point.y, end.y, accuracy: 0.001)
        let sumDX = trajectory.reduce(Int64(0)) { $0 + $1.deltaX }
        let sumDY = trajectory.reduce(Int64(0)) { $0 + $1.deltaY }
        XCTAssertEqual(sumDX, Int64(end.x.rounded()) - Int64(start.x.rounded()))
        XCTAssertEqual(sumDY, Int64(end.y.rounded()) - Int64(start.y.rounded()))
        // Ease-in-out: middle step displacement exceeds first step displacement
        let firstStepDist = hypot(trajectory[0].point.x - start.x, trajectory[0].point.y - start.y)
        let midStepDist = hypot(
            trajectory[9].point.x - trajectory[8].point.x,
            trajectory[9].point.y - trajectory[8].point.y
        )
        XCTAssertGreaterThan(midStepDist, firstStepDist)

        // 2. ModifierTracker regular-key hold/release, alias eviction by hardware keyCode, and AI-only release order
        let tracker = ModifierTracker()
        let wStroke = KeyboardLayout.shared.resolveStroke("w")!
        let upStroke = KeyboardLayout.shared.resolveStroke("arrowup")!
        tracker.markModifierDown("shift")
        tracker.markKeyDown("w", code: wStroke.code)
        tracker.markKeyDown("arrowup", code: upStroke.code)
        XCTAssertEqual(tracker.snapshotAIHeldKeys(), ["arrowup", "w"])
        XCTAssertTrue(tracker.activeModifierFlags().contains(.maskShift))
        // Releasing alias "up" with the same hardware CGKeyCode evicts "arrowup"
        let removedUp = tracker.markKeyUp("up", code: KeyboardLayout.shared.resolveStroke("up")?.code)
        XCTAssertEqual(removedUp, upStroke.code)
        XCTAssertEqual(tracker.snapshotAIHeldKeys(), ["w"])

        var releaseEvents: [String] = []
        let released = tracker.releaseAIHeldOnly(postEvents: false) { name, _ in
            releaseEvents.append(name)
        }
        XCTAssertEqual(Set(released), Set(["key:w", "shift"]))
        XCTAssertEqual(releaseEvents.first, "keyUp:key:w")
        XCTAssertTrue(tracker.snapshotHeld().isEmpty)

        // 3. Relative wait protection after acting commands (same batch OR split payloads on same frame) and while keys held
        XCTAssertEqual(
            CommandExecutor.computeRemainingSleepMs(
                requestedMs: 500,
                sleepMode: "elapsed_credit",
                captureMonotonicMs: 1_000,
                nowMonotonicMs: 1_900,
                relativeOnly: true
            ),
            500,
            accuracy: 0.001
        )

        let policy = PrivacyPolicy()
        let fence = DisplayFrameFence()
        _ = fence.recordFrame(
            displayID: 1,
            displayRect: CGRect(x: 0, y: 0, width: 1440, height: 900),
            frameWidth: 1440,
            frameHeight: 900,
            scale: 2.0
        )
        let execTracker = ModifierTracker()
        let executor = CommandExecutor(
            privacyPolicy: policy,
            frameFence: fence,
            axBuilder: AXSnapshotBuilder(privacyPolicy: policy),
            modifierTracker: execTracker,
            inputTap: UserInputTap(),
            frontmostBundleIDProvider: { "com.example.TestApp" },
            secureInputChecker: { false }
        )
        let oldMono = SkydiveProtocolConstants.monotonicNowMs() - 900.0

        // Split payload: acting drag on frameSeq 10, then follow-up wait on the SAME frameSeq 10 with elapsed_credit
        let dragRes = executor.execute(payload: ComputerCommandsPayload(
            cmdId: "cmd-split-drag",
            mode: .dryRun,
            frameSeq: 10,
            frameGen: 1,
            cmds: [ComputerCommand(line: "drag 300 400 500 400", verb: "drag", args: [.int(300), .int(400), .int(500), .int(400)])],
            inputCaptureMonotonicMs: oldMono
        ))
        XCTAssertTrue(dragRes.ok)

        let splitWaitRes = executor.execute(payload: ComputerCommandsPayload(
            cmdId: "cmd-split-wait",
            mode: .dryRun,
            frameSeq: 10,
            frameGen: 1,
            cmds: [ComputerCommand(line: "wait 450", verb: "wait", args: [.int(450)])],
            inputCaptureMonotonicMs: oldMono,
            sleepMode: "elapsed_credit"
        ))
        XCTAssertTrue(splitWaitRes.ok)
        XCTAssertEqual(splitWaitRes.observed["remaining_ms"], "450")

        // Held regular key forces full relative wait even on a brand-new frameSeq 11
        execTracker.markKeyDown("d", code: KeyboardLayout.shared.resolveStroke("d")!.code)
        let heldWaitRes = executor.execute(payload: ComputerCommandsPayload(
            cmdId: "cmd-held-wait",
            mode: .dryRun,
            frameSeq: 11,
            frameGen: 1,
            cmds: [ComputerCommand(line: "wait 300", verb: "wait", args: [.int(300)])],
            inputCaptureMonotonicMs: oldMono,
            sleepMode: "elapsed_credit"
        ))
        XCTAssertTrue(heldWaitRes.ok)
        XCTAssertEqual(heldWaitRes.observed["remaining_ms"], "300")
        _ = execTracker.markKeyUp("d")

        // Standalone wait on a fresh frameSeq 12 with no prior acting command and no held keys still uses elapsed_credit
        let standaloneWaitRes = executor.execute(payload: ComputerCommandsPayload(
            cmdId: "cmd-standalone-wait",
            mode: .dryRun,
            frameSeq: 12,
            frameGen: 1,
            cmds: [ComputerCommand(line: "wait 300", verb: "wait", args: [.int(300)])],
            inputCaptureMonotonicMs: oldMono - 500.0,
            sleepMode: "elapsed_credit"
        ))
        XCTAssertTrue(standaloneWaitRes.ok)
        XCTAssertEqual(standaloneWaitRes.observed["remaining_ms"], "0")

        // 4. General AX geometry validation (window bounds & hit-test inversion guard, zero app hardcoding)
        let win = CGRect(x: 200, y: 120, width: 600, height: 600)
        XCTAssertTrue(AXSecurityFilter.isElementBoundsConsistentWithWindow(
            elementBounds: [250, 200, 60, 60],
            windowBounds: win,
            role: "AXButton"
        ))
        // Non-menu child completely outside owning window is rejected
        XCTAssertFalse(AXSecurityFilter.isElementBoundsConsistentWithWindow(
            elementBounds: [1200, 900, 60, 60],
            windowBounds: win,
            role: "AXCell"
        ))
        // Menu/popover roles outside window remain exempt
        XCTAssertTrue(AXSecurityFilter.isElementBoundsConsistentWithWindow(
            elementBounds: [1200, 900, 180, 24],
            windowBounds: win,
            role: "AXMenuItem"
        ))
        // Vertically inverted same-role hit-test is flagged; aligned or different-role hit-test passes
        XCTAssertTrue(AXSecurityFilter.isHitTestMisaligned(
            reportedBounds: [300, 220, 64, 64],
            hitBounds: [300, 580, 64, 64],
            reportedRole: "AXCell",
            hitRole: "AXCell"
        ))
        XCTAssertFalse(AXSecurityFilter.isHitTestMisaligned(
            reportedBounds: [300, 220, 64, 64],
            hitBounds: [302, 218, 64, 64],
            reportedRole: "AXCell",
            hitRole: "AXCell"
        ))
        XCTAssertFalse(AXSecurityFilter.isHitTestMisaligned(
            reportedBounds: [300, 220, 64, 64],
            hitBounds: [300, 580, 64, 64],
            reportedRole: "AXCell",
            hitRole: "AXWindow"
        ))
    }

    func testTurnCancelAndVoiceBargeInInvalidateExecutorReleaseHeldKeysAndRestoreSessionMode() {
        let coord = SkydiveCoordinator(
            socketPath: "/tmp/nonexistent-skydive-voice-cancel.sock",
            authToken: "token",
            shouldExitOnStop: false
        )

        // Establish sessionMode = .drive
        coord.handleEnvelopeForTesting(WireEnvelope(
            type: "session.created",
            id: "s-1",
            seq: 1,
            ts: 1.0,
            data: [
                "session_id": .string("sess-voice"),
                "mode": .string("drive"),
                "capabilities": .array([.string("mic_control"), .string("turn_cancel")]),
                "protected_bundle_ids": .array([]),
            ]
        ))
        XCTAssertEqual(coord.currentModesForTesting().session, .drive)
        XCTAssertEqual(coord.currentModesForTesting().current, .drive)

        // Simulate a per-turn `guide` override batch + held AI key
        let initialCancelGen = coord.currentCancelGenerationForTesting()
        coord.markKeyDownForTesting("shift", code: 56)
        XCTAssertEqual(coord.snapshotHeldInputsForTesting(), ["key:shift"])
        coord.handleEnvelopeForTesting(WireEnvelope(
            type: "computer.commands",
            id: "c-guide",
            seq: 2,
            ts: 2.0,
            data: [
                "cmd_id": .string("cmd-guide-1"),
                "mode": .string("guide"),
                "frame_seq": .int(1),
                "frame_gen": .int(1),
                "cmds": .array([]),
            ]
        ))
        XCTAssertEqual(coord.currentModesForTesting().session, .drive)
        XCTAssertEqual(coord.currentModesForTesting().current, .guide)

        // Host turn.cancel (A09/A10/P0-06) bumps cancelGeneration, releases AI-held keys, and restores sessionMode
        coord.handleEnvelopeForTesting(WireEnvelope(
            type: "turn.cancel",
            id: "tc-1",
            seq: 3,
            ts: 3.0,
            data: ["reason": .string("user_barge_in")]
        ))
        XCTAssertGreaterThan(coord.currentCancelGenerationForTesting(), initialCancelGen)
        XCTAssertTrue(coord.snapshotHeldInputsForTesting().isEmpty)
        XCTAssertEqual(coord.currentModesForTesting().session, .drive)
        XCTAssertEqual(coord.currentModesForTesting().current, .drive)

        // Live settings.response mode change updates both sessionMode and currentMode
        // so terminal turn states never revert back to the startup sessionMode.
        coord.handleEnvelopeForTesting(WireEnvelope(
            type: "settings.response",
            id: "sr-guide",
            seq: 5,
            ts: 5.0,
            data: ["mode": .string("guide")]
        ))
        XCTAssertEqual(coord.currentModesForTesting().session, .guide)
        XCTAssertEqual(coord.currentModesForTesting().current, .guide)
        coord.handleEnvelopeForTesting(WireEnvelope(
            type: "computer.label.updated",
            id: "lbl-idle",
            seq: 6,
            ts: 6.0,
            data: ["state": .string("idle"), "label": .string("Done")]
        ))
        XCTAssertEqual(coord.currentModesForTesting().session, .guide)
        XCTAssertEqual(coord.currentModesForTesting().current, .guide)

        // Voice barge-in audio.clear also invalidates active executor generation and bumps speech clearGeneration
        let cancelBeforeClear = coord.currentCancelGenerationForTesting()
        let speechGenBefore = coord.currentSpeechClearGenerationForTesting()
        coord.handleEnvelopeForTesting(WireEnvelope(
            type: "audio.clear",
            id: "ac-1",
            seq: 4,
            ts: 4.0,
            data: ["reason": .string("user_barge_in")]
        ))
        XCTAssertGreaterThan(coord.currentCancelGenerationForTesting(), cancelBeforeClear)
        XCTAssertGreaterThan(coord.currentSpeechClearGenerationForTesting(), speechGenBefore)
    }

    func testSpeechManagerAsyncSpeakRespectsClearGeneration() {
        let manager = SpeechManager()
        let genBefore = manager.currentClearGeneration
        manager.speak("First utterance superseded before main queue drains")
        manager.clearAudio()
        XCTAssertEqual(manager.currentClearGeneration, genBefore + 1)

        let drainExp = expectation(description: "Main queue async speak drained")
        DispatchQueue.main.async {
            drainExp.fulfill()
        }
        wait(for: [drainExp], timeout: 2.0)
        // Stale speak() captured pre-clear generation and must not start speaking after clearAudio()
        XCTAssertFalse(manager.isSpeaking)
    }

    func testVADEndpointingNativeSTTGuardVisibilitySyncAndUnionFrame() {
        // 1. VoiceActivityEndpointDetector detects speech onset, speculative pause (~360-400ms),
        // speech resumption cancellation, trailing silence commit (~1.2s), max utterance, and idle reset
        var vad = VoiceActivityEndpointDetector(
            speechStartThreshold: 0.16,
            speechContinueThreshold: 0.10,
            minSpeechChunks: 3,
            speculativePauseChunks: 2,
            silenceCommitChunks: 4,
            maxUtteranceChunks: 20,
            idleWatchdogChunks: 10
        )
        XCTAssertEqual(vad.processLevel(0.25), .none)
        XCTAssertEqual(vad.processLevel(0.25), .none)
        XCTAssertEqual(vad.processLevel(0.25), .speechStarted)
        XCTAssertTrue(vad.inSpeech)
        // Early short pause triggers speculativePause once, then speech continuation emits speechResumed once
        XCTAssertEqual(vad.processLevel(0.05), .none)
        XCTAssertEqual(vad.processLevel(0.05), .speculativePause(pauseMs: 80.0))
        XCTAssertEqual(vad.processLevel(0.05), .none) // No duplicate speculativePause
        XCTAssertEqual(vad.processLevel(0.30), .speechResumed)
        XCTAssertEqual(vad.processLevel(0.30), .none) // No duplicate speechResumed
        // Second pause triggers fresh speculativePause once, then final silence commit at chunk 4
        XCTAssertEqual(vad.processLevel(0.05), .none)
        XCTAssertEqual(vad.processLevel(0.05), .speculativePause(pauseMs: 80.0))
        XCTAssertEqual(vad.processLevel(0.05), .none)
        XCTAssertEqual(vad.processLevel(0.05), .utteranceEnded(reason: "silence"))
        XCTAssertFalse(vad.inSpeech)

        // Default timing check: ~400ms speculative pause (chunk 10) strictly before 1200ms silence commit (chunk 30)
        var defaultVad = VoiceActivityEndpointDetector()
        XCTAssertEqual(defaultVad.processLevel(0.35), .none)
        XCTAssertEqual(defaultVad.processLevel(0.35), .none)
        XCTAssertEqual(defaultVad.processLevel(0.35), .speechStarted)
        var defaultEvents: [VADEvent] = []
        for _ in 0..<30 {
            let ev = defaultVad.processLevel(0.02)
            if ev != .none { defaultEvents.append(ev) }
        }
        XCTAssertEqual(defaultEvents, [.speculativePause(pauseMs: 400.0), .utteranceEnded(reason: "silence")])

        // Max utterance cap prevents runaway audio streams
        for _ in 0..<2 { _ = vad.processLevel(0.30) }
        XCTAssertEqual(vad.processLevel(0.30), .speechStarted)
        var endedReason: String?
        for _ in 0..<25 {
            if case .utteranceEnded(let reason) = vad.processLevel(0.30) {
                endedReason = reason
                break
            }
        }
        XCTAssertEqual(endedReason, "max_utterance")

        // Prolonged pure silence triggers idleReset instead of stalling forever
        var sawIdleReset = false
        for _ in 0..<10 {
            if vad.processLevel(0.02) == .idleReset {
                sawIdleReset = true
            }
        }
        XCTAssertTrue(sawIdleReset)

        // Adaptive ambient noise-floor VAD commits cleanly even with elevated room noise (0.24 ambient)
        var noisyVad = VoiceActivityEndpointDetector(
            speechStartThreshold: 0.16,
            speechContinueThreshold: 0.10,
            minSpeechChunks: 3,
            speculativePauseChunks: 2,
            silenceCommitChunks: 4,
            maxUtteranceChunks: 40,
            idleWatchdogChunks: 200,
            initialNoiseFloor: 0.24
        )
        // Ambient room noise (0.24) remains idle and does not falsely trigger speech
        for _ in 0..<10 {
            XCTAssertEqual(noisyVad.processLevel(0.24), .none)
        }
        XCTAssertGreaterThan(noisyVad.noiseFloor, 0.20)
        // Speech well above noise floor (0.55) starts utterance
        XCTAssertEqual(noisyVad.processLevel(0.55), .none)
        XCTAssertEqual(noisyVad.processLevel(0.55), .none)
        XCTAssertEqual(noisyVad.processLevel(0.55), .speechStarted)
        // Dropping back to 0.24 ambient noise emits speculativePause at chunk 2 and commits cleanly at chunk 4!
        XCTAssertEqual(noisyVad.processLevel(0.24), .none)
        XCTAssertEqual(noisyVad.processLevel(0.24), .speculativePause(pauseMs: 80.0))
        XCTAssertEqual(noisyVad.processLevel(0.24), .none)
        XCTAssertEqual(noisyVad.processLevel(0.24), .utteranceEnded(reason: "silence"))

        // 1b. Codex-style Reply Bubble stays OUTSIDE the capsule (zero overlap) and keeps capsule label uncluttered
        let replyText = "I opened Calculator and computed the total for you."
        XCTAssertEqual(
            OverlayWindowController.externalReplyText(for: .done, label: replyText, detail: nil),
            replyText
        )
        let compactDone = OverlayWindowController.compactStatusDisplay(for: .done, label: replyText, detail: nil)
        XCTAssertEqual(compactDone.text, "Talk or type")
        XCTAssertTrue(compactDone.isPlaceholder)
        // Short 1-2 word active labels remain inside the capsule
        XCTAssertNil(OverlayWindowController.externalReplyText(for: .working, label: "Clicking", detail: nil))
        XCTAssertEqual(
            OverlayWindowController.compactStatusDisplay(for: .working, label: "Clicking", detail: nil).text,
            "Clicking"
        )
        let visibleBounds = CGRect(x: 0, y: 0, width: 1512, height: 950)
        let replySize = OverlayWindowController.replyBubbleSize(for: replyText)
        let bottomCapsule = CGRect(x: 640, y: 24, width: 220, height: 42)
        let aboveReplyOrigin = OverlayWindowController.clampedReplyOrigin(
            capsuleFrame: bottomCapsule,
            replySize: replySize,
            visibleBounds: visibleBounds
        )
        let aboveReplyFrame = CGRect(origin: aboveReplyOrigin, size: replySize)
        XCTAssertFalse(aboveReplyFrame.intersects(bottomCapsule))
        XCTAssertGreaterThanOrEqual(aboveReplyFrame.minY, bottomCapsule.maxY + 9.9)
        XCTAssertTrue(visibleBounds.insetBy(dx: 15.9, dy: 15.9).contains(aboveReplyFrame))

        // Near top screen edge, Reply Bubble flips cleanly BELOW the capsule with zero overlap
        let topCapsule = CGRect(x: 640, y: 890, width: 220, height: 42)
        let belowReplyOrigin = OverlayWindowController.clampedReplyOrigin(
            capsuleFrame: topCapsule,
            replySize: replySize,
            visibleBounds: visibleBounds
        )
        let belowReplyFrame = CGRect(origin: belowReplyOrigin, size: replySize)
        XCTAssertFalse(belowReplyFrame.intersects(topCapsule))
        XCTAssertLessThanOrEqual(belowReplyFrame.maxY, topCapsule.minY - 9.9)
        XCTAssertTrue(visibleBounds.insetBy(dx: 15.9, dy: 15.9).contains(belowReplyFrame))

        // 2. NativeSpeechTranscriber TCC guard + on-device fallback & bounded retry cap
        var recovery = SpeechErrorRecoveryPolicy(maxConsecutiveImmediateErrors: 4)
        XCTAssertTrue(recovery.preferOnDevice)
        // First immediate error while using on-device flips preferOnDevice = false and retries without forcing on-device
        XCTAssertEqual(
            recovery.evaluateError(hadTranscriptInTask: false, usedOnDevice: true),
            .retry(useOnDevice: false, delaySeconds: 0.15)
        )
        XCTAssertFalse(recovery.preferOnDevice)
        // Subsequent consecutive empty errors back off and stop cleanly at maxConsecutiveImmediateErrors (4)
        XCTAssertEqual(
            recovery.evaluateError(hadTranscriptInTask: false, usedOnDevice: false),
            .retry(useOnDevice: false, delaySeconds: 0.50)
        )
        XCTAssertEqual(
            recovery.evaluateError(hadTranscriptInTask: false, usedOnDevice: false),
            .retry(useOnDevice: false, delaySeconds: 0.75)
        )
        XCTAssertEqual(
            recovery.evaluateError(hadTranscriptInTask: false, usedOnDevice: false),
            .stopUnavailable("speech_recognition_error")
        )
        // Any non-empty transcript resets the consecutive error counter; reset() restores preferOnDevice
        recovery.noteTranscriptReceived()
        XCTAssertEqual(recovery.consecutiveImmediateErrors, 0)
        XCTAssertEqual(
            recovery.evaluateError(hadTranscriptInTask: true, usedOnDevice: false),
            .retry(useOnDevice: false, delaySeconds: 0.25)
        )
        recovery.reset()
        XCTAssertTrue(recovery.preferOnDevice)
        XCTAssertEqual(recovery.consecutiveImmediateErrors, 0)

        XCTAssertFalse(NativeSpeechTranscriber.hasSpeechUsageDescription())
        XCTAssertFalse(NativeSpeechTranscriber.hasSpeechUsageDescription(bundleExtension: "app", usageDescription: nil))
        XCTAssertFalse(NativeSpeechTranscriber.hasSpeechUsageDescription(bundleExtension: "app", usageDescription: "   "))
        XCTAssertFalse(NativeSpeechTranscriber.hasSpeechUsageDescription(bundleExtension: "", usageDescription: "Dictate commands"))
        XCTAssertTrue(NativeSpeechTranscriber.hasSpeechUsageDescription(bundleExtension: "app", usageDescription: "Skydive uses speech recognition to understand spoken commands."))
        let transcriber = NativeSpeechTranscriber()
        let unavailExp = expectation(description: "Graceful unavailable callback without TCC crash")
        transcriber.onUnavailable = { reason in
            XCTAssertEqual(reason, "missing_speech_usage_description")
            unavailExp.fulfill()
        }
        transcriber.startListening()
        wait(for: [unavailExp], timeout: 1.0)
        transcriber.stopListening(commitPending: false)

        // 3. Overlay union frame handles multi-monitor & empty-screen fallback
        XCTAssertEqual(
            OverlayWindowController.resolvedUnionFrame(screens: []),
            CGRect(x: 0, y: 0, width: 1440, height: 900)
        )
        XCTAssertEqual(
            OverlayWindowController.resolvedUnionFrame(screens: [
                CGRect(x: 0, y: 0, width: 1512, height: 982),
                CGRect(x: 1512, y: 0, width: 1920, height: 1080),
            ]),
            CGRect(x: 0, y: 0, width: 3432, height: 1080)
        )

        // 4. Coordinator respects session.created visible + voice_stt_mode (and live settings.response switch)
        let coord = SkydiveCoordinator(
            socketPath: "/tmp/unused-skydive-stt-vis.sock",
            authToken: "tok",
            appVersion: "0.1.0",
            shouldExitOnStop: false
        )
        XCTAssertEqual(coord.currentVoiceSttModeForTesting(), .native)
        XCTAssertFalse(coord.isOverlayVisibleForTesting())

        coord.handleEnvelopeForTesting(WireEnvelope(
            type: "session.created",
            id: "sess-vis-false",
            seq: 1,
            ts: 1.0,
            data: [
                "session_id": .string("s-1"),
                "mode": .string("drive"),
                "visible": .bool(false),
                "voice_stt_mode": .string("server"),
            ]
        ))
        XCTAssertFalse(coord.isOverlayVisibleForTesting())
        XCTAssertEqual(coord.currentVoiceSttModeForTesting(), .server)

        coord.handleEnvelopeForTesting(WireEnvelope(
            type: "settings.response",
            id: "set-stt-native",
            seq: 2,
            ts: 2.0,
            data: [
                "request_id": .string("r-1"),
                "voice_stt_mode": .string("native"),
                "sections": .array([]),
            ]
        ))
        XCTAssertEqual(coord.currentVoiceSttModeForTesting(), .native)

        coord.handleEnvelopeForTesting(WireEnvelope(
            type: "session.created",
            id: "sess-vis-true",
            seq: 3,
            ts: 3.0,
            data: [
                "session_id": .string("s-2"),
                "mode": .string("drive"),
                "visible": .bool(true),
            ]
        ))
        XCTAssertTrue(coord.isOverlayVisibleForTesting())
    }

    func testCoordinatorEmitsVoiceVADWireEventsOverUDS() throws {
        let dir = FileManager.default.temporaryDirectory
            .appendingPathComponent("sd-vad-\(UUID().uuidString.prefix(8))")
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: dir) }
        let sockPath = dir.appendingPathComponent("c.sock").path

        let listenFD = Darwin.socket(AF_UNIX, SOCK_STREAM, 0)
        XCTAssertGreaterThanOrEqual(listenFD, 0)
        defer { Darwin.close(listenFD) }

        var addr = sockaddr_un()
        addr.sun_family = sa_family_t(AF_UNIX)
        let pathBytes = Array(sockPath.utf8CString)
        withUnsafeMutablePointer(to: &addr.sun_path) { ptr in
            ptr.withMemoryRebound(to: CChar.self, capacity: pathBytes.count) { dst in
                for i in 0..<pathBytes.count { dst[i] = pathBytes[i] }
            }
        }
        let bindRes = withUnsafePointer(to: &addr) { ptr in
            ptr.withMemoryRebound(to: sockaddr.self, capacity: 1) { sa in
                Darwin.bind(listenFD, sa, socklen_t(MemoryLayout<sockaddr_un>.size))
            }
        }
        XCTAssertEqual(bindRes, 0)
        XCTAssertEqual(Darwin.listen(listenFD, 2), 0)

        final class VADBox: @unchecked Sendable {
            let lock = NSLock()
            var voiceEvents: [(type: String, seq: Int, pauseMs: Double?)] = []
        }
        let box = VADBox()
        let allReceived = expectation(description: "Received onset, speculative_pause, and speech_resumed over UDS")

        DispatchQueue.global(qos: .userInitiated).async {
            let clientFD = Darwin.accept(listenFD, nil, nil)
            guard clientFD >= 0 else { return }
            defer { Darwin.close(clientFD) }

            var reqBuf = [UInt8](repeating: 0, count: 4096)
            let n = Darwin.read(clientFD, &reqBuf, reqBuf.count)
            guard n > 0, let req = String(bytes: reqBuf[0..<n], encoding: .utf8),
                  let keyLine = req.split(separator: "\r\n").first(where: { $0.lowercased().hasPrefix("sec-websocket-key:") }) else {
                return
            }
            let key = keyLine.split(separator: ":", maxSplits: 1)[1].trimmingCharacters(in: .whitespaces)
            let accept = Self.wsAcceptKey(for: key)
            let response = "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: \(accept)\r\n\r\n"
            _ = response.utf8CString.withUnsafeBufferPointer { ptr in
                Darwin.write(clientFD, ptr.baseAddress, ptr.count - 1)
            }

            var pending = Data()
            var fulfilled = false
            while true {
                var buf = [UInt8](repeating: 0, count: 4096)
                let rn = Darwin.read(clientFD, &buf, buf.count)
                if rn <= 0 { break }
                pending.append(contentsOf: buf[0..<rn])
                while pending.count >= 6 {
                    let b1 = pending[1]
                    var offset = 2
                    var len = Int(b1 & 0x7F)
                    if len == 126 {
                        guard pending.count >= 8 else { break }
                        len = (Int(pending[2]) << 8) | Int(pending[3])
                        offset = 4
                    }
                    let masked = (b1 & 0x80) != 0
                    let maskLen = masked ? 4 : 0
                    let total = offset + maskLen + len
                    guard pending.count >= total else { break }
                    var payload = pending.subdata(in: (offset + maskLen)..<total)
                    if masked {
                        let mask = Array(pending[offset..<(offset + 4)])
                        for i in 0..<payload.count { payload[i] ^= mask[i % 4] }
                    }
                    pending.removeSubrange(0..<total)
                    if let env = try? WireEnvelope.decode(payload), env.type.hasPrefix("voice.") {
                        let seq = env.data["seq"]?.intValue ?? 0
                        let pauseMs = env.data["pause_ms"]?.doubleValue
                        box.lock.lock()
                        box.voiceEvents.append((env.type, seq, pauseMs))
                        let done = box.voiceEvents.count >= 3
                        box.lock.unlock()
                        if done && !fulfilled {
                            fulfilled = true
                            allReceived.fulfill()
                        }
                    }
                }
            }
        }

        let coordinator = SkydiveCoordinator(
            socketPath: sockPath,
            authToken: "tok-vad",
            appVersion: "0.1.0",
            shouldExitOnStop: false
        )
        coordinator.connectSocketOnlyForTesting()

        DispatchQueue.global(qos: .userInitiated).asyncAfter(deadline: .now() + 0.15) {
            // 3 loud chunks -> voice.speech_onset
            for _ in 0..<3 { coordinator.feedMicLevelForTesting(0.45) }
            // 12 quiet chunks -> single voice.speculative_pause at 400ms (chunk 10), no duplicate on 11-12
            for _ in 0..<12 { coordinator.feedMicLevelForTesting(0.02) }
            // 2 loud chunks -> single voice.speech_resumed
            for _ in 0..<2 { coordinator.feedMicLevelForTesting(0.45) }
        }

        wait(for: [allReceived], timeout: 5.0)
        Thread.sleep(forTimeInterval: 0.05)

        box.lock.lock()
        let events = box.voiceEvents
        box.lock.unlock()

        XCTAssertEqual(events.map(\.type), ["voice.speech_onset", "voice.speculative_pause", "voice.speech_resumed"])
        XCTAssertEqual(events.map(\.seq), [1, 2, 3])
        XCTAssertEqual(events[1].pauseMs ?? 0, 400.0, accuracy: 0.01)

        coordinator.stop(reason: "user_stop")
    }

    func testAcousticEchoGateRouteClassificationPendingBuffersTailAndClearRelease() {
        // 1. CoreAudio output route classifier: built-in speaker -> .speaker; Bluetooth & wired headphones -> .headphones
        XCTAssertEqual(
            AudioRouteDetector.classify(
                transportType: kAudioDeviceTransportTypeBuiltIn,
                dataSource: AudioRouteDetector.internalSpeakerDataSourceFourCC
            ),
            .speaker
        )
        XCTAssertEqual(
            AudioRouteDetector.classify(
                transportType: kAudioDeviceTransportTypeBuiltIn,
                dataSource: AudioRouteDetector.headphoneDataSourceFourCC
            ),
            .headphones
        )
        XCTAssertEqual(
            AudioRouteDetector.classify(transportType: kAudioDeviceTransportTypeBluetooth),
            .headphones
        )
        XCTAssertEqual(
            AudioRouteDetector.classify(transportType: kAudioDeviceTransportTypeBluetoothLE),
            .headphones
        )
        XCTAssertEqual(
            AudioRouteDetector.classify(transportType: kAudioDeviceTransportTypeHDMI),
            .speaker
        )

        // 2. AcousticEchoGate: .dataPlayedBack pending-buffer count + 450ms acoustic tail holdoff
        var gate = AcousticEchoGate(tailMs: 450.0)
        XCTAssertFalse(gate.isPlaying)
        XCTAssertFalse(gate.shouldGateMicInput(route: .speaker, nowMs: 1_000.0))

        gate.bufferScheduled()
        gate.bufferScheduled()
        XCTAssertEqual(gate.pendingBuffers, 2)
        XCTAssertTrue(gate.shouldGateMicInput(route: .speaker, nowMs: 1_100.0))
        // Headphones / Bluetooth A2DP never gate mic input (full-duplex barge-in preserved)
        XCTAssertFalse(gate.shouldGateMicInput(route: .headphones, nowMs: 1_100.0))

        // First buffer finishes -> still 1 buffer pending, still playing
        XCTAssertFalse(gate.bufferPlayedBack(nowMs: 1_200.0))
        XCTAssertEqual(gate.pendingBuffers, 1)
        XCTAssertTrue(gate.isPlaying)
        XCTAssertTrue(gate.shouldGateMicInput(route: .speaker, nowMs: 1_250.0))

        // Final buffer finishes at t=1500 -> enters 450ms acoustic tail [1500, 1950)
        XCTAssertTrue(gate.bufferPlayedBack(nowMs: 1_500.0))
        XCTAssertFalse(gate.isPlaying)
        XCTAssertEqual(gate.lastPlayoutEndedMonotonicMs, 1_500.0)
        XCTAssertTrue(gate.shouldGateMicInput(route: .speaker, nowMs: 1_700.0))
        XCTAssertTrue(gate.shouldGateMicInput(route: .speaker, nowMs: 1_949.0))
        XCTAssertFalse(gate.shouldGateMicInput(route: .headphones, nowMs: 1_700.0))
        // At t=1950 (450ms elapsed) -> gate cleanly opens!
        XCTAssertFalse(gate.shouldGateMicInput(route: .speaker, nowMs: 1_950.0))

        // 3. Immediate gate release on audio.clear / Esc / Stop (zero 450ms delay)
        gate.setSynthSpeaking(true, nowMs: 2_000.0)
        XCTAssertTrue(gate.shouldGateMicInput(route: .speaker, nowMs: 2_010.0))
        gate.resetImmediate()
        XCTAssertFalse(gate.isPlaying)
        XCTAssertNil(gate.lastPlayoutEndedMonotonicMs)
        XCTAssertFalse(gate.shouldGateMicInput(route: .speaker, nowMs: 2_011.0))

        // 4. SpeechManager integrates route provider + emits audio.playback_state on clearAudio()
        final class RouteStateBox: @unchecked Sendable {
            let lock = NSLock()
            var events: [(Bool, AudioOutputRoute, Int)] = []
        }
        let routeBox = RouteStateBox()
        let speakerManager = SpeechManager(tailMs: 450.0, outputRouteProvider: { .speaker })
        speakerManager.onPlaybackRouteStateChanged = { playing, route, tailMs in
            routeBox.lock.lock()
            routeBox.events.append((playing, route, tailMs))
            routeBox.lock.unlock()
        }
        speakerManager.clearAudio()
        XCTAssertFalse(speakerManager.isEchoGated(route: .speaker))
        routeBox.lock.lock()
        let emitted = routeBox.events
        routeBox.lock.unlock()
        XCTAssertEqual(emitted.last?.0, false)
        XCTAssertEqual(emitted.last?.1, .speaker)
        XCTAssertEqual(emitted.last?.2, 0)
    }

    func testProtocolV11GoldenFixturesPathLockAndTCCMatrix() throws {
        // [D4-05] Canonical single companion path lock (never Contents/Helpers)
        XCTAssertEqual(
            SkydiveProtocolConstants.packagedExecutableRelativePath,
            "Contents/Resources/skydive/LingerSkydive.app/Contents/MacOS/linger-skydive"
        )
        XCTAssertFalse(SkydiveProtocolConstants.packagedExecutableRelativePath.contains("Contents/Helpers"))
        XCTAssertEqual(SkydiveProtocolConstants.protocolVersion, 1)
        XCTAssertEqual(SkydiveProtocolConstants.protocolMinorVersion, 1)
        XCTAssertEqual(SkydiveProtocolConstants.protocolVersionString, "1.1")
        XCTAssertTrue(SkydiveProtocolConstants.companionCapabilities.contains("protocol.v1.1"))
        XCTAssertTrue(SkydiveProtocolConstants.companionCapabilities.contains("binary.roi_jpeg"))
        XCTAssertTrue(SkydiveProtocolConstants.companionCapabilities.contains("auth.fd_token"))
        XCTAssertTrue(SkydiveProtocolConstants.companionCapabilities.contains("lease.actuator_epoch"))
        XCTAssertTrue(SkydiveProtocolConstants.companionCapabilities.contains("audio.playback_gen"))

        // [D1-06] TCC usage key matrix parity
        XCTAssertEqual(
            SkydiveTCCMatrix.requiredCompanionUsageKeys,
            [
                "NSScreenCaptureUsageDescription",
                "NSMicrophoneUsageDescription",
                "NSSpeechRecognitionUsageDescription",
                "NSAppleEventsUsageDescription",
            ]
        )

        // [D3-01] Golden ROI_JPEG binary frame round-trip (kind=4, seq=0x00010203)
        let roiFrame = MediaFrame(
            kind: .roiJPEG,
            timestamp: 1766200000.5,
            seq: 0x00010203,
            payload: Data([0xFF, 0xD8, 0xFF, 0xD9])
        )
        let encodedRoi = try MediaFrameCodec.encode(roiFrame)
        XCTAssertEqual(encodedRoi[0], 4)
        XCTAssertEqual(Array(encodedRoi[9..<13]), [0x00, 0x01, 0x02, 0x03])
        XCTAssertEqual(try MediaFrameCodec.decode(encodedRoi), roiFrame)

        // [D3-01] WireEnvelope v1.1 decodes optional v/correlation_id and ignores unknown future keys
        let v11Json = """
        {
          "type": "computer.commands",
          "id": "srv-cmd-7",
          "seq": 7,
          "ts": 1766200000250,
          "v": "1.1",
          "correlation_id": "turn-42",
          "future_envelope_hint": "ignored",
          "data": {
            "cmd_id": "cmd-42",
            "mode": "drive",
            "frame_seq": 10,
            "frame_gen": 1,
            "lease_epoch": 3,
            "future_cmd_field": true,
            "cmds": [
              { "line": "wait 50", "verb": "wait", "args": [50], "future_item_field": "ignored" }
            ]
          }
        }
        """
        let decodedEnv = try WireEnvelope.decode(Data(v11Json.utf8))
        XCTAssertEqual(decodedEnv.type, "computer.commands")
        XCTAssertEqual(decodedEnv.v, "1.1")
        XCTAssertEqual(decodedEnv.correlationId, "turn-42")
        let payloadData = try JSONEncoder().encode(decodedEnv.data)
        let cmdPayload = try JSONDecoder().decode(ComputerCommandsPayload.self, from: payloadData)
        XCTAssertEqual(cmdPayload.cmdId, "cmd-42")
        XCTAssertEqual(cmdPayload.leaseEpoch, 3)
        XCTAssertEqual(cmdPayload.cmds.count, 1)

        // [D1-05] v1.1 correlation fields never replace the native action binding
        let confirmJson = """
        {
          "confirm_id": "cfm-1",
          "cmd_id": "cmd-42",
          "summary": "Submit form",
          "countdown_s": 30,
          "session_id": "sess-1",
          "turn_id": "turn-42",
          "action_id": "act-99",
          "expires_at_ms": 1766200030000
        }
        """
        XCTAssertThrowsError(try JSONDecoder().decode(ConfirmRequestPayload.self, from: Data(confirmJson.utf8)))
        var bound = try XCTUnwrap(JSONSerialization.jsonObject(with: Data(confirmJson.utf8)) as? [String: Any])
        bound["check_id"] = "check-42"
        bound["frame_gen"] = 1
        bound["mode"] = "drive"
        bound["command"] = ["line": "press enter", "verb": "press", "args": ["enter"]] as [String: Any]
        let confirm = try JSONDecoder().decode(ConfirmRequestPayload.self, from: JSONSerialization.data(withJSONObject: bound))
        XCTAssertEqual(confirm.actionId, "act-99")
        XCTAssertEqual(confirm.turnId, "turn-42")
        XCTAssertTrue(confirm.isBound(to: "sess-1", nowMs: 1_766_200_029_999))
        XCTAssertFalse(confirm.isBound(to: "sess-1", nowMs: 1_766_200_030_000))
        XCTAssertFalse(confirm.isBound(to: "sess-2", nowMs: 1_766_200_029_999))
        for approved in [true, false] {
            let reply = confirm.responseData(approved: approved)
            XCTAssertEqual(reply["source"], .string(approved ? "tab" : "cancel"))
            XCTAssertEqual(reply["session_id"], .string("sess-1"))
            XCTAssertEqual(reply["check_id"], .string("check-42"))
            XCTAssertEqual(reply["turn_id"], .string("turn-42"))
            XCTAssertEqual(reply["action_id"], .string("act-99"))
        }
    }

    private static func encodeServerWSFrame(opcode: UInt8, payload: Data) -> Data {
        var out = Data([0x80 | opcode])
        if payload.count < 126 {
            out.append(UInt8(payload.count))
        } else {
            out.append(126)
            var len16 = UInt16(payload.count).bigEndian
            withUnsafeBytes(of: &len16) { out.append(contentsOf: $0) }
        }
        out.append(payload)
        return out
    }

    private static func wsAcceptKey(for clientKey: String) -> String {
        let combined = clientKey + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"
        let data = Data(combined.utf8)
        var digest = [UInt8](repeating: 0, count: Int(CC_SHA1_DIGEST_LENGTH))
        data.withUnsafeBytes { ptr in
            _ = CC_SHA1(ptr.baseAddress, CC_LONG(data.count), &digest)
        }
        return Data(digest).base64EncodedString()
    }
}
