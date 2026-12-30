import AppKit
import ApplicationServices
import CoreGraphics
import Foundation
import XCTest
@testable import SkydiveKit

@available(macOS 14.0, *)
final class HyperHarnessTests: XCTestCase {

    // MARK: - P0.8 DynamicSPI Hardening & Zero-dlsym Disabled Mode

    func testDynamicSPIDisabledExecutesZeroDlsymCalls() {
        let spi = DynamicSPI(config: SkydiveSPIConfig(enablePrivateSPI: false))
        XCTAssertFalse(spi.isEnabled())
        let appEl = AXUIElementCreateApplication(ProcessInfo.processInfo.processIdentifier)
        XCTAssertNil(spi.windowID(for: appEl))
        XCTAssertNil(spi.copySafeHierarchy(root: appEl))
        if let ev = CGEvent(mouseEventSource: nil, mouseType: .mouseMoved, mouseCursorPosition: .zero, mouseButton: .left) {
            XCTAssertNil(spi.ioHIDEventType(for: ev))
        }
        XCTAssertEqual(spi.dlsymCallCountForTesting(), 0, "enablePrivateSPI=false must execute zero dlsym calls")
    }

    func testDynamicSPISanitizerStripsAXValueAndAXSelectedText() {
        let requested = [
            kAXRoleAttribute as String,
            kAXValueAttribute as String,
            kAXSelectedTextAttribute as String,
            "AXValue",
            "AXSelectedText",
            "AXSelectedTextRange",
            kAXTitleAttribute as String,
        ]
        let sanitized = DynamicSPI.sanitizedHierarchyAttributes(requested)
        XCTAssertEqual(sanitized, [kAXRoleAttribute as String, kAXTitleAttribute as String])
        XCTAssertFalse(DynamicSPI.safeHierarchyAttributes.contains(kAXValueAttribute as String))
        XCTAssertFalse(DynamicSPI.safeHierarchyAttributes.contains(kAXSelectedTextAttribute as String))
    }

    func testDynamicSPIHierarchyOptionsMustUseCFArrayForAXCHAAAndIncludeMaxDepth() {
        let kArr = "AXCHAA" as CFString
        let kTrunc = "AXTRUNC" as CFString
        let kMax = "AXCHMAC" as CFString
        let kDepth = "AXCHMD" as CFString

        let opts = DynamicSPI.buildHierarchyOptions(
            keyArrayAttributes: kArr,
            keyTruncateStrings: kTrunc,
            keyMaxArrayCount: kMax,
            keyMaxDepth: kDepth,
            arrayAttributes: [kAXChildrenAttribute as String],
            truncateStrings: 160,
            maxArrayCount: 96,
            maxDepth: 12
        )

        // Critical P0 regression guard: AXCHAA MUST be a CFArray of Strings, NEVER a CFBoolean!
        guard let rawArr = opts[kArr] else {
            return XCTFail("Expected AXCHAA option to be populated")
        }
        let cfArrVal = rawArr as CFTypeRef
        XCTAssertNotEqual(CFGetTypeID(cfArrVal), CFBooleanGetTypeID(), "AXCHAA must NEVER be a CFBoolean (crashes remote HIServices target apps)")
        XCTAssertEqual(CFGetTypeID(cfArrVal), CFArrayGetTypeID())
        XCTAssertEqual(rawArr as? [String], [kAXChildrenAttribute as String])
        XCTAssertEqual((opts[kTrunc] as? NSNumber)?.intValue, 160)
        XCTAssertEqual((opts[kMax] as? NSNumber)?.intValue, 96)
        XCTAssertEqual((opts[kDepth] as? NSNumber)?.intValue, 12)

        // Empty arrayAttributes must omit AXCHAA cleanly rather than passing an invalid type.
        let emptyOpts = DynamicSPI.buildHierarchyOptions(
            keyArrayAttributes: kArr,
            keyTruncateStrings: kTrunc,
            keyMaxArrayCount: kMax,
            keyMaxDepth: kDepth,
            arrayAttributes: []
        )
        XCTAssertNil(emptyOpts[kArr])
    }

    func testDynamicSPIUnwrapsHIServicesValueWrappersAndSkipsErrors() {
        let rawMap: [AnyHashable: Any] = [
            kAXRoleAttribute as String: ["value": "AXButton"],
            kAXTitleAttribute as String: ["value": "Save"],
            kAXChildrenAttribute as String: ["count": 0, "value": [AXUIElement]()],
            kAXDescriptionAttribute as String: ["error": -25212],
            kAXEnabledAttribute as String: true,
        ]
        let unwrapped = DynamicSPI.unwrapHierarchyAttributeMap(rawMap)
        XCTAssertEqual(unwrapped[kAXRoleAttribute as String] as? String, "AXButton")
        XCTAssertEqual(unwrapped[kAXTitleAttribute as String] as? String, "Save")
        XCTAssertNotNil(unwrapped[kAXChildrenAttribute as String] as? [AXUIElement])
        XCTAssertNil(unwrapped[kAXDescriptionAttribute as String])
        XCTAssertEqual(unwrapped[kAXEnabledAttribute as String] as? Bool, true)

        // Wrapped HIServices shape must also pass validateHierarchyShape.
        let appEl = AXUIElementCreateApplication(ProcessInfo.processInfo.processIdentifier)
        XCTAssertTrue(DynamicSPI.validateHierarchyShape([appEl: rawMap], rootElement: appEl))
        XCTAssertFalse(DynamicSPI.validateHierarchyShape([appEl: [kAXDescriptionAttribute as String: ["error": -25212]]], rootElement: appEl))
    }

    func testDynamicSPILiveCopySafeHierarchyDoesNotCrashTargetAppAndUnwrapsRoles() throws {
        guard AXIsProcessTrusted(),
              let finder = NSWorkspace.shared.runningApplications.first(where: { $0.bundleIdentifier == "com.apple.finder" && !$0.isTerminated }) else {
            throw XCTSkip("Requires Accessibility access and a running Finder")
        }
        let spi = DynamicSPI(config: SkydiveSPIConfig(enablePrivateSPI: true))
        let appEl = AXUIElementCreateApplication(finder.processIdentifier)
        let hierarchy = spi.copySafeHierarchy(root: appEl, maxArrayCount: 64, truncateStrings: 160, maxDepth: 4)
        XCTAssertNotNil(hierarchy, "copySafeHierarchy should succeed against live Finder when AX is trusted")
        XCTAssertFalse(finder.isTerminated, "copySafeHierarchy must NEVER crash the target application")
        XCTAssertFalse(spi.isHierarchyPermanentlyDisabledForTesting())
        if let hierarchy {
            XCTAssertNotNil(hierarchy[appEl], "Typed [AXUIElement: [String: Any]] lookup must find root element via CFEqual")
            let unwrappedRoles = hierarchy.values.compactMap { $0[kAXRoleAttribute as String] as? String }
            XCTAssertFalse(unwrappedRoles.isEmpty, "Unwrapped hierarchy entries must expose AXRole strings")
        }
    }

    func testDynamicSPIHierarchyShapeValidationRejectsInvalidShapes() {
        XCTAssertFalse(DynamicSPI.validateHierarchyShape([:]))
        XCTAssertFalse(DynamicSPI.validateHierarchyShape(["not_an_ax_element": ["AXRole": "AXButton"]]))

        let appEl = AXUIElementCreateApplication(ProcessInfo.processInfo.processIdentifier)
        XCTAssertFalse(DynamicSPI.validateHierarchyShape([appEl: "not_a_dict"]))
        XCTAssertTrue(DynamicSPI.validateHierarchyShape([appEl: ["AXRole": "AXApplication"]], rootElement: appEl))

        let spi = DynamicSPI(config: SkydiveSPIConfig(enablePrivateSPI: true))
        XCTAssertFalse(spi.isHierarchyPermanentlyDisabledForTesting())
        spi.markHierarchyPermanentlyDisabled()
        XCTAssertTrue(spi.isHierarchyPermanentlyDisabledForTesting())
        XCTAssertNil(spi.copySafeHierarchy(root: appEl))
    }

    func testDynamicSPICFMemoryOwnershipStress1000Iterations() {
        let spi = DynamicSPI(config: SkydiveSPIConfig(enablePrivateSPI: true))
        let appEl = AXUIElementCreateApplication(ProcessInfo.processInfo.processIdentifier)
        let ev = CGEvent(mouseEventSource: nil, mouseType: .mouseMoved, mouseCursorPosition: CGPoint(x: 42, y: 42), mouseButton: .left)
        for _ in 0..<1_000 {
            _ = spi.windowID(for: appEl)
            if let ev {
                let hidType = spi.ioHIDEventType(for: ev)
                // Synthetic CGEvent created with source=nil has no hardware IOHIDEvent (0 or nil).
                XCTAssertTrue(hidType == 0 || hidType == nil)
            }
        }
    }

    // MARK: - P0.5 Security Redaction & Pillar 2 AXTreeCompactor

    func testAXSecurityFilterRedactsHighEntropyTokensAndSensitiveRows() {
        let syntheticStripeLike = ["sk", "live", "9f8a7b6c5d4e3f2a1b0c9d8e7f6a5b4c"].joined(separator: "_")
        let syntheticGitHubLike = ["ghp", "A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8"].joined(separator: "_")
        XCTAssertTrue(AXSecurityFilter.isHighEntropyToken(syntheticStripeLike))
        XCTAssertTrue(AXSecurityFilter.isHighEntropyToken(syntheticGitHubLike))
        XCTAssertFalse(AXSecurityFilter.isHighEntropyToken("https://example.com/docs/getting-started"))
        XCTAssertFalse(AXSecurityFilter.isHighEntropyToken("Hello world, this is normal text"))
        XCTAssertFalse(AXSecurityFilter.isHighEntropyToken("Save"))

        XCTAssertNil(AXSecurityFilter.sanitizeValue("regular-value", inSensitiveRow: true))
        XCTAssertNil(AXSecurityFilter.sanitizeValue(syntheticStripeLike, inSensitiveRow: false))
        XCTAssertEqual(AXSecurityFilter.sanitizeValue("hello@example.com", inSensitiveRow: false), "hello@example.com")
    }

    func testAXTreeCompactorStripsSecureNodesCollapsesWrappersAndAssociatesLabels() {
        let secureField = AXRawNode(
            role: "AXTextField",
            subrole: "AXSecureTextField",
            name: "Password",
            value: "s3cr3t",
            bounds: [10, 10, 120, 24]
        )
        let siblingCopy = AXRawNode(
            role: "AXStaticText",
            name: "SecretValue",
            value: "top-secret-key",
            bounds: [140, 10, 120, 24]
        )
        let secretRow = AXRawNode(
            role: "AXGroup",
            name: "",
            bounds: [0, 0, 300, 40],
            children: [secureField, siblingCopy]
        )
        let label = AXRawNode(role: "AXStaticText", name: "Username", bounds: [10, 60, 80, 24])
        let input = AXRawNode(role: "AXTextField", name: "", bounds: [100, 60, 180, 24], actions: ["AXPress"])
        let formRow = AXRawNode(role: "AXGroup", name: "", bounds: [0, 50, 300, 40], children: [label, input])

        let buttonText = AXRawNode(role: "AXStaticText", name: "Submit", bounds: [12, 112, 60, 20])
        let buttonInnerGroup = AXRawNode(role: "AXGroup", name: "", bounds: [10, 110, 80, 28], children: [buttonText])
        let button = AXRawNode(role: "AXButton", name: "", bounds: [10, 110, 80, 28], actions: ["AXPress"], children: [buttonInnerGroup])

        let zeroSize = AXRawNode(role: "AXButton", name: "Ghost", bounds: [0, 0, 0, 0], actions: ["AXPress"])
        let root = AXRawNode(role: "AXWindow", name: "Demo", bounds: [0, 0, 800, 600], children: [secretRow, formRow, button, zeroSize])

        let compacted = AXTreeCompactor.compact(root: root)
        XCTAssertNotNil(compacted)

        func collect(_ node: AXRawNode) -> [AXRawNode] {
            [node] + node.children.flatMap(collect)
        }
        let all = collect(compacted!)
        // Secure field must be completely stripped.
        XCTAssertFalse(all.contains { $0.subrole == "AXSecureTextField" || $0.value == "s3cr3t" })
        // Sibling in sensitive row must have its value stripped structurally.
        if let sib = all.first(where: { $0.name == "SecretValue" }) {
            XCTAssertNil(sib.value)
        }
        // Zero-size ghost must be dropped.
        XCTAssertFalse(all.contains { $0.name == "Ghost" })
        // Unnamed text field inherits preceding StaticText label.
        let tf = all.first { $0.role == "AXTextField" }
        XCTAssertEqual(tf?.name, "Username")
        // Button > Group > StaticText collapses cleanly to Button("Submit") with no redundant children.
        let btn = all.first { $0.role == "AXButton" }
        XCTAssertEqual(btn?.name, "Submit")
        XCTAssertTrue(btn?.children.isEmpty == true)
    }

    // MARK: - P0.3 AXStableIDMapper Monotonic Non-Reuse

    func testAXStableIDMapperPreservesIDsNeverReusesRemovedAndForcesKeyframe() {
        var mapper = AXStableIDMapper()

        let f1 = mapper.assignIDs(pid: 100, identityKeys: ["a", "b", "c"])
        XCTAssertTrue(f1.isKeyframe)
        XCTAssertEqual(f1.ids, [1, 2, 3])
        let chain1 = f1.chainId

        // Remove "b", add "d": "a" stays 1, "c" stays 3, "d" gets 4 (NEVER reuses 2!).
        let f2 = mapper.assignIDs(pid: 100, identityKeys: ["a", "c", "d"])
        XCTAssertFalse(f2.isKeyframe)
        XCTAssertEqual(f2.chainId, chain1)
        XCTAssertEqual(f2.ids, [1, 3, 4])

        // Run up to maxConsecutiveDeltas (8) deltas; the 9th call must force a new keyframe chain.
        var last = f2
        for _ in 1..<AXStableIDMapper.maxConsecutiveDeltas {
            last = mapper.assignIDs(pid: 100, identityKeys: ["a", "d"])
            XCTAssertFalse(last.isKeyframe)
            XCTAssertEqual(last.ids, [1, 4])
        }
        let forcedKeyframe = mapper.assignIDs(pid: 100, identityKeys: ["a", "d"])
        XCTAssertTrue(forcedKeyframe.isKeyframe)
        XCTAssertNotEqual(forcedKeyframe.chainId, chain1)
        XCTAssertEqual(forcedKeyframe.ids, [1, 2])

        // PID switch immediately forces a new keyframe chain.
        let pidSwitch = mapper.assignIDs(pid: 200, identityKeys: ["x"])
        XCTAssertTrue(pidSwitch.isKeyframe)
        XCTAssertNotEqual(pidSwitch.chainId, forcedKeyframe.chainId)
        XCTAssertEqual(pidSwitch.ids, [1])
    }

    // MARK: - P0.1 VisualLabels Overlay Masking

    func testVisualLabelsMasksOverlappingOverlayWindowRects() {
        let overlay = CGRect(x: 500, y: 800, width: 280, height: 44)
        let inside = CGRect(x: 520, y: 810, width: 100, height: 20)
        let outside = CGRect(x: 100, y: 100, width: 80, height: 20)
        XCTAssertTrue(VisualLabels.overlapsExcludedWindows(inside, excludedWindowRects: [overlay]))
        XCTAssertFalse(VisualLabels.overlapsExcludedWindows(outside, excludedWindowRects: [overlay]))
    }

    // MARK: - P1.6 ActionSettlerStateMachine & Dynamic Ceilings

    func testActionSettlerDoesNotSettleOnIdenticalPreActionFramesAndHonorsWebAreaTimeout() {
        let baseline = [UInt8](repeating: 40, count: 64)
        let changed = [UInt8](repeating: 120, count: 64)

        XCTAssertGreaterThanOrEqual(ActionSettlerStateMachine.recommendedTimeoutMs(verb: "click", isWebArea: true), 350.0)
        XCTAssertEqual(ActionSettlerStateMachine.recommendedTimeoutMs(verb: "open"), 650.0)
        XCTAssertEqual(ActionSettlerStateMachine.recommendedTimeoutMs(verb: "click", isWebArea: false), 180.0)

        var settler = ActionSettlerStateMachine(
            baselineGrid: baseline,
            targetPID: 42,
            startedAtMs: 1000.0,
            timeoutMs: 380.0,
            requiredStableFrames: 2
        )

        // Two identical pre-action frames MUST NOT settle prematurely (P1.6).
        XCTAssertEqual(settler.ingestFrame(grid: baseline, frameSeq: 1, nowMs: 1030.0), .pending)
        XCTAssertEqual(settler.ingestFrame(grid: baseline, frameSeq: 2, nowMs: 1060.0), .pending)
        XCTAssertFalse(settler.sawBaselineChange)

        // First changed frame establishes new baseline (stableCount = 1).
        XCTAssertEqual(settler.ingestFrame(grid: changed, frameSeq: 3, nowMs: 1090.0), .pending)
        XCTAssertTrue(settler.sawBaselineChange)

        // Second consecutive stable changed frame settles cleanly with exact seq & settle_ms.
        let decision = settler.ingestFrame(grid: changed, frameSeq: 4, nowMs: 1120.0)
        XCTAssertEqual(decision, .settled(reason: .framesStable, settledFrameSeq: 4, settleMs: 120.0))
    }

    func testActionSettlerSettlesWithRelevantAXEventAndFiltersWrongPID() {
        let baseline = [UInt8](repeating: 50, count: 32)
        var settler = ActionSettlerStateMachine(
            baselineGrid: baseline,
            targetPID: 77,
            startedAtMs: 2000.0,
            timeoutMs: 200.0,
            requiredStableFrames: 2
        )

        // Unrelated PID event must be ignored.
        settler.recordAXEvent(ObservedAXEvent(pid: 99, kind: .windowCreated, timestampMs: 2010.0))
        XCTAssertFalse(settler.sawRelevantAXEvent)

        // Target PID AX event activates stability counting.
        settler.recordAXEvent(ObservedAXEvent(pid: 77, kind: .windowCreated, timestampMs: 2020.0))
        XCTAssertTrue(settler.sawRelevantAXEvent)
        XCTAssertTrue(settler.observedWindowOpened)

        XCTAssertEqual(settler.ingestFrame(grid: baseline, frameSeq: 10, nowMs: 2040.0), .pending)
        let decision = settler.ingestFrame(grid: baseline, frameSeq: 11, nowMs: 2070.0)
        XCTAssertEqual(decision, .settled(reason: .axAndFrames, settledFrameSeq: 11, settleMs: 70.0))
    }

    // MARK: - P1.1 Hold Epoch, P1.9 Micro-Batch Surface Guard, Pillar 4 Verbs & P0.4 Post-State

    func testCommandExecutorNativeVerbsPostStateAndMicroBatchSurfaceAbort() {
        let fence = DisplayFrameFence()
        _ = fence.recordFrame(displayID: 1, displayRect: CGRect(x: 0, y: 0, width: 1440, height: 900), frameWidth: 1440, frameHeight: 900, scale: 2.0)
        let executor = CommandExecutor(
            privacyPolicy: PrivacyPolicy(),
            frameFence: fence,
            axBuilder: AXSnapshotBuilder(privacyPolicy: PrivacyPolicy()),
            modifierTracker: ModifierTracker(),
            inputTap: UserInputTap(),
            frontmostBundleIDProvider: { "com.apple.Safari" },
            secureInputChecker: { false }
        )

        // Native verbs allowed in actingVerbs and return structured post_state in dry-run.
        XCTAssertTrue(ModePolicy.actingVerbs.contains("menu"))
        XCTAssertTrue(ModePolicy.actingVerbs.contains("set_value"))
        XCTAssertTrue(ModePolicy.actingVerbs.contains("select"))
        XCTAssertTrue(ModePolicy.actingVerbs.contains("scroll_to"))
        XCTAssertEqual(ModePolicy.validate(mode: .guide, command: ComputerCommand(line: "menu \"File > New\"", verb: "menu", args: [.string("File > New")])), "guide_mode_acting_denied")

        let menuPayload = ComputerCommandsPayload(
            cmdId: "cmd-menu",
            mode: .dryRun,
            frameSeq: 1,
            frameGen: 1,
            cmds: [ComputerCommand(line: "menu \"File > New Tab\"", verb: "menu", args: [.string("File > New Tab")])]
        )
        let menuOutcome = executor.execute(payload: menuPayload)
        XCTAssertTrue(menuOutcome.ok)
        XCTAssertEqual(menuOutcome.postState?.menuInvoked, true)

        let setValPayload = ComputerCommandsPayload(
            cmdId: "cmd-setval",
            mode: .dryRun,
            frameSeq: 1,
            frameGen: 1,
            cmds: [ComputerCommand(
                line: "set_value #3 \"hello world\"",
                verb: "set_value",
                args: [.string("#3"), .string("hello world")],
                element: ElementRef(tableId: "ax-1", index: 3)
            )]
        )
        let setValOutcome = executor.execute(payload: setValPayload)
        XCTAssertTrue(setValOutcome.ok)
        XCTAssertEqual(setValOutcome.postState?.valueChanged, true)
        XCTAssertEqual(setValOutcome.postState?.valueReadback, "hello world")

        // P1.9 micro-batch guard: item 0 (`menu`) changes surface, so item 1 (`click`) aborts with `abortedAt == 1`.
        let batchPayload = ComputerCommandsPayload(
            cmdId: "cmd-batch-surface",
            mode: .dryRun,
            frameSeq: 1,
            frameGen: 1,
            cmds: [
                ComputerCommand(line: "menu \"File > Save\"", verb: "menu", args: [.string("File > Save")]),
                ComputerCommand(line: "click 200 200", verb: "click", args: [.double(200), .double(200)]),
            ]
        )
        let batchOutcome = executor.execute(payload: batchPayload)
        XCTAssertFalse(batchOutcome.ok)
        XCTAssertEqual(batchOutcome.error, "surface_changed")
        XCTAssertEqual(batchOutcome.abortedAt, 1)
        XCTAssertEqual(batchOutcome.postState?.menuInvoked, true)
    }

    func testCommandExecutorHoldEpochAbortsMidBatchAtExactIndex() {
        let fence = DisplayFrameFence()
        _ = fence.recordFrame(displayID: 1, displayRect: CGRect(x: 0, y: 0, width: 1440, height: 900), frameWidth: 1440, frameHeight: 900, scale: 2.0)
        let executor = CommandExecutor(
            privacyPolicy: PrivacyPolicy(),
            frameFence: fence,
            axBuilder: AXSnapshotBuilder(privacyPolicy: PrivacyPolicy()),
            modifierTracker: ModifierTracker(),
            inputTap: UserInputTap(),
            frontmostBundleIDProvider: { "com.apple.Safari" },
            secureInputChecker: { false }
        )

        let payload = ComputerCommandsPayload(
            cmdId: "cmd-hold-abort",
            mode: .drive,
            frameSeq: 1,
            frameGen: 1,
            cmds: [
                ComputerCommand(line: "wait 180", verb: "wait", args: [.int(180)]),
                ComputerCommand(line: "wait 180", verb: "wait", args: [.int(180)]),
            ]
        )

        let done = expectation(description: "batch aborted on hold epoch")
        var outcome: CommandExecutionOutcome?
        DispatchQueue.global(qos: .userInitiated).async {
            outcome = executor.execute(payload: payload)
            done.fulfill()
        }
        DispatchQueue.global(qos: .userInitiated).asyncAfter(deadline: .now() + .milliseconds(45)) {
            _ = executor.setHoldEpoch(7, held: true)
        }
        wait(for: [done], timeout: 2.0)
        XCTAssertEqual(outcome?.ok, false)
        XCTAssertEqual(outcome?.code, .cancelled)
        XCTAssertEqual(outcome?.abortedAt, 0)
        XCTAssertEqual(executor.currentHoldEpoch(), 7)
    }

    // MARK: - P1.8 IOHIDEvent Mouse-Jitter Filter Preserves UU Remote Takeover

    func testIOHIDMouseJitterFilterNeverDropsKeysClicksOrScroll() {
        // Small untagged mouseMoved with ioHIDType == 0 is ignored as jitter.
        XCTAssertTrue(UserInputTap.shouldIgnoreNonHIDMouseJitter(
            type: .mouseMoved, ioHIDType: 0, distanceFromLastSyntheticPx: 12.0, thresholdPx: 28.0
        ))
        // Large untagged mouseMoved (UU Remote pointer jump) is NOT ignored.
        XCTAssertFalse(UserInputTap.shouldIgnoreNonHIDMouseJitter(
            type: .mouseMoved, ioHIDType: 0, distanceFromLastSyntheticPx: 90.0, thresholdPx: 28.0
        ))
        // Real hardware mouseMoved (ioHIDType != 0) is NEVER ignored.
        XCTAssertFalse(UserInputTap.shouldIgnoreNonHIDMouseJitter(
            type: .mouseMoved, ioHIDType: 11, distanceFromLastSyntheticPx: 5.0, thresholdPx: 28.0
        ))
        // Untagged keyDown, clicks, drags, and scroll (UU Remote!) are NEVER ignored even when ioHIDType == 0.
        XCTAssertFalse(UserInputTap.shouldIgnoreNonHIDMouseJitter(type: .keyDown, ioHIDType: 0, distanceFromLastSyntheticPx: 0))
        XCTAssertFalse(UserInputTap.shouldIgnoreNonHIDMouseJitter(type: .leftMouseDown, ioHIDType: 0, distanceFromLastSyntheticPx: 0))
        XCTAssertFalse(UserInputTap.shouldIgnoreNonHIDMouseJitter(type: .rightMouseDown, ioHIDType: 0, distanceFromLastSyntheticPx: 0))
        XCTAssertFalse(UserInputTap.shouldIgnoreNonHIDMouseJitter(type: .scrollWheel, ioHIDType: 0, distanceFromLastSyntheticPx: 0))
        XCTAssertFalse(UserInputTap.shouldIgnoreNonHIDMouseJitter(type: .leftMouseDragged, ioHIDType: 0, distanceFromLastSyntheticPx: 2.0))
    }

    // MARK: - P1.10 MediaFrameKind.roiJPEG & Wire Contract Capabilities

    func testMediaFrameKindROIAndPostStateJSONRoundTrip() throws {
        let payload = Data([0xFF, 0xD8, 0x01, 0x02, 0xFF, 0xD9])
        let frame = MediaFrame(kind: .roiJPEG, timestamp: 1734567890.25, seq: 42, payload: payload)
        let encoded = try MediaFrameCodec.encode(frame)
        XCTAssertEqual(encoded[0], 4)
        let decoded = try MediaFrameCodec.decode(encoded)
        XCTAssertEqual(decoded, frame)

        let post = CommandPostState(
            appActivated: "com.apple.Safari",
            focusChanged: true,
            valueChanged: true,
            valueReadback: "OpenAI",
            windowOpened: false,
            menuInvoked: true,
            settledFrameSeq: 42,
            settleMs: 88.5,
            settleReason: "ax_and_frames"
        )
        let json = post.toJSONObject()
        XCTAssertEqual(json["app_activated"]?.stringValue, "com.apple.Safari")
        XCTAssertEqual(json["focus_changed"]?.boolValue, true)
        XCTAssertEqual(json["value_readback"]?.stringValue, "OpenAI")
        XCTAssertEqual(json["menu_invoked"]?.boolValue, true)
        XCTAssertEqual(json["settled_frame_seq"]?.intValue, 42)
        XCTAssertEqual(json["settle_reason"]?.stringValue, "ax_and_frames")
    }

    // MARK: - P0.2 Stream Queue Depth & vDSP RMS Sanity

    func testStreamQueueDepthAndVDSPAudioRMS() {
        XCTAssertEqual(ScreenCaptureManager.streamQueueDepth, 8)
        // Silence -> 0.0
        let silence = Data(count: 960)
        XCTAssertEqual(PCMChunker.normalizedRmsLevel(pcm16: silence), 0.0, accuracy: 0.0001)
        // Full-scale sine/square -> ~1.0
        var loudSamples = [Int16](repeating: 32767, count: 480)
        let loud = loudSamples.withUnsafeMutableBytes { Data($0) }
        XCTAssertGreaterThan(PCMChunker.normalizedRmsLevel(pcm16: loud), 0.95)
    }

    // MARK: - Coordinator Integration: computer.hold & enable_private_spi

    func testCoordinatorHandlesComputerHoldAndPrivateSPIToggle() {
        let coord = SkydiveCoordinator(
            socketPath: "/tmp/skydive-hyperharness-test-\(UUID().uuidString).sock",
            authToken: "test-token",
            shouldExitOnStop: false
        )
        defer { DynamicSPI.shared.setEnabled(true) }

        coord.handleEnvelopeForTesting(WireEnvelope(
            type: "session.created",
            id: "env-1",
            seq: 1,
            ts: 1.0,
            data: [
                "session_id": .string("s-hh-1"),
                "mode": .string("dry-run"),
                "enable_private_spi": .bool(false),
            ]
        ))
        XCTAssertFalse(DynamicSPI.shared.isEnabled())

        coord.handleEnvelopeForTesting(WireEnvelope(
            type: "settings.response",
            id: "env-2",
            seq: 2,
            ts: 2.0,
            data: ["enable_private_spi": .bool(true)]
        ))
        XCTAssertTrue(DynamicSPI.shared.isEnabled())

        let genBefore = coord.currentCancelGenerationForTesting()
        coord.handleEnvelopeForTesting(WireEnvelope(
            type: "computer.hold",
            id: "env-3",
            seq: 3,
            ts: 3.0,
            data: [
                "hold_epoch": .int(5),
                "held": .bool(true),
            ]
        ))
        XCTAssertGreaterThan(coord.currentCancelGenerationForTesting(), genBefore)
    }

    // MARK: - In-Memory Post-Action Crosshair

    func testPointerCrosshairRendererDrawsRedCrosshairAtExactTopDownPixel() {
        let w = 128
        let h = 128
        let colorSpace = CGColorSpaceCreateDeviceRGB()
        let bitmapInfo = CGImageAlphaInfo.premultipliedLast.rawValue | CGBitmapInfo.byteOrder32Big.rawValue
        guard let ctx = CGContext(
            data: nil, width: w, height: h, bitsPerComponent: 8,
            bytesPerRow: w * 4, space: colorSpace, bitmapInfo: bitmapInfo
        ) else {
            return XCTFail("Failed to allocate test CGContext")
        }
        ctx.setFillColor(CGColor(red: 0.1, green: 0.1, blue: 0.15, alpha: 1.0))
        ctx.fill(CGRect(x: 0, y: 0, width: w, height: h))
        guard let base = ctx.makeImage() else {
            return XCTFail("Failed to make base CGImage")
        }

        let target = CGPoint(x: 40, y: 30)
        guard let marked = PointerCrosshairRenderer.composite(onto: base, point: target),
              let data = marked.dataProvider?.data as Data? else {
            return XCTFail("PointerCrosshairRenderer.composite returned nil")
        }
        let bpr = marked.bytesPerRow
        let centerOffset = 30 * bpr + 40 * 4
        let r = data[centerOffset]
        let g = data[centerOffset + 1]
        let b = data[centerOffset + 2]
        XCTAssertGreaterThanOrEqual(r, 230, "Center dot at (40,30) must be bright red (top-down coordinates)")
        XCTAssertLessThanOrEqual(g, 60)
        XCTAssertLessThanOrEqual(b, 60)

        // Far corner must remain untouched dark background.
        let cornerOffset = 120 * bpr + 120 * 4
        XCTAssertLessThan(data[cornerOffset], 50)
        XCTAssertNil(PointerCrosshairRenderer.composite(onto: base, point: CGPoint(x: -5, y: 10)))
    }

    func testScreenCapturePointerMarkerOneShotAndPrivacyModeSuppressed() {
        let manager = ScreenCaptureManager(privacyPolicy: PrivacyPolicy(), frameFence: DisplayFrameFence())
        let display = CGRect(x: 0, y: 0, width: 1000, height: 500)

        // Default mode is .dryRun: pointer marker must be strictly suppressed.
        manager.recordPendingPointerMarker(globalPoint: CGPoint(x: 500, y: 250), recordedAtMs: 1000.0)
        XCTAssertNil(manager.consumePendingPointerMarkerForFrame(
            captureMonoMs: 1050.0, displayRect: display, imageWidth: 1000, imageHeight: 500
        ))

        // In .drive mode: marker projects accurately and consumes once (one-shot).
        manager.setCaptureTarget(mode: .drive, bundleID: nil, pid: nil)
        manager.recordPendingPointerMarker(globalPoint: CGPoint(x: 500, y: 250), recordedAtMs: 1000.0)
        let first = manager.consumePendingPointerMarkerForFrame(
            captureMonoMs: 1050.0, displayRect: display, imageWidth: 800, imageHeight: 400
        )
        XCTAssertEqual(first, CGPoint(x: 400, y: 200))
        let second = manager.consumePendingPointerMarkerForFrame(
            captureMonoMs: 1080.0, displayRect: display, imageWidth: 800, imageHeight: 400
        )
        XCTAssertNil(second, "Pointer marker must be consumed once")

        // Privacy suppression must immediately clear and block pointer markers.
        manager.recordPendingPointerMarker(globalPoint: CGPoint(x: 200, y: 100), recordedAtMs: 2000.0)
        XCTAssertFalse(manager.applyPrivacyDecision(.suppressed(.protectedApp), bundleID: "com.1password.1password"))
        XCTAssertNil(manager.consumePendingPointerMarkerForFrame(
            captureMonoMs: 2050.0, displayRect: display, imageWidth: 800, imageHeight: 400
        ))
    }

    // MARK: - Menu-Bar & HUD Exclusion in FrameChangeDetector

    func testFrameChangeDetectorSkipsMenuBarClockAndExcludedHUDRects() {
        let detector = FrameChangeDetector(gridWidth: 80, gridHeight: 80, deltaThreshold: 2.5, maxKeepaliveInterval: 10.0)
        XCTAssertGreaterThanOrEqual(detector.menuBarExcludedRows, 2)

        let base = [UInt8](repeating: 120, count: 80 * 80)
        XCTAssertTrue(detector.evaluate(lumaGrid: base, now: 100.0).changed)

        // Flip pixels strictly inside top menu-bar strip (y = 0..<startY): must NOT trigger change.
        var menuTick = base
        for y in 0..<detector.menuBarExcludedRows {
            for x in 50..<78 {
                menuTick[y * 80 + x] = 240
            }
        }
        XCTAssertFalse(detector.evaluate(lumaGrid: menuTick, now: 101.0).changed)

        // Flip pixels strictly inside an excluded HUD normalized rect: must NOT trigger change.
        var hudSpinner = base
        for y in 65..<75 {
            for x in 30..<50 {
                hudSpinner[y * 80 + x] = 10
            }
        }
        let hudRect = CGRect(x: 28.0 / 80.0, y: 64.0 / 80.0, width: 24.0 / 80.0, height: 12.0 / 80.0)
        XCTAssertFalse(detector.evaluate(lumaGrid: hudSpinner, now: 102.0, ignoreNormalizedRects: [hudRect]).changed)

        // Flip pixels in desktop body outside HUD: MUST trigger change.
        var bodyEdit = base
        for x in 10..<20 {
            bodyEdit[40 * 80 + x] = 20
        }
        XCTAssertTrue(detector.evaluate(lumaGrid: bodyEdit, now: 103.0, ignoreNormalizedRects: [hudRect]).changed)
    }

    // MARK: - Unconstrained Overlay Panel & Glass Backdrop

    func testOverlayPanelConstrainFrameRectPreservesFullScreenAndGlassBackdropBuilds() {
        let fullRect = NSRect(x: 0, y: 0, width: 1728, height: 1117)
        let panel = OverlayPanel(
            contentRect: fullRect,
            styleMask: [.borderless, .nonactivatingPanel],
            backing: .buffered,
            defer: false
        )
        XCTAssertEqual(panel.constrainFrameRect(fullRect, to: nil), fullRect)

        let backdrop = OverlayGlassHelper.makeLiquidGlassBackdrop(frame: NSRect(x: 0, y: 0, width: 200, height: 42), cornerRadius: 21)
        XCTAssertEqual(backdrop.frame.size, NSSize(width: 200, height: 42))
        XCTAssertEqual(OverlayWindowController.resolveSharingType(allowDemoCapture: true), .readOnly)

        // Verify off-main visibleOverlayWindowRects() never blocks on DispatchQueue.main.sync.
        // We hold the main thread blocked on `done` while a background queue reads rects:
        // if visibleOverlayWindowRects() dispatched synchronously to main, this would deadlock.
        let controller = OverlayWindowController(allowDemoCapture: true)
        let done = DispatchSemaphore(value: 0)
        DispatchQueue.global(qos: .userInitiated).async {
            _ = controller.visibleOverlayWindowRects()
            done.signal()
        }
        XCTAssertEqual(done.wait(timeout: .now() + .milliseconds(500)), .success, "visibleOverlayWindowRects must be lock-cached and never call DispatchQueue.main.sync off-main")
    }

    // MARK: - Strict http/https URL support in `open`

    func testAddressFieldRequiresNativeToolbarAndExactWindow() {
        typealias AX = AXSnapshotBuilder
        XCTAssertTrue(AX.addressLabel("com.google.Chrome", name: "Address and search bar", identifier: nil))
        XCTAssertTrue(AX.addressLabel("com.apple.Safari", name: "", identifier: "WEB_BROWSER_ADDRESS_AND_SEARCH_FIELD"))
        XCTAssertFalse(AX.addressLabel("com.apple.mail", name: "Address and search bar", identifier: nil))
        XCTAssertFalse(AX.addressLabel("com.google.Chrome", name: "Search this site", identifier: nil))
        func matches(_ roles: [String], window: Int? = nil) -> Bool {
            AX.nativeInputPath(from: 0, to: window ?? roles.count, bundle: "com.google.Chrome") { index in
                index < roles.count ? (index + 1, roles[index]) : nil
            }
        }
        let path = ["AXGroup", "AXToolbar", "AXGroup", "AXWindow"]
        XCTAssertTrue(matches(path))
        XCTAssertFalse(matches(path, window: 9))
        XCTAssertFalse(matches(["AXGroup", "AXWindow"]))
        XCTAssertFalse(matches(["AXToolbar"]))
        for role in ["AXWebArea", "AXSheet", "AXDialog", "AXApplication", "AXSecureTextField", ""] {
            XCTAssertFalse(matches(["AXToolbar", role, "AXWindow"]))
        }
        XCTAssertFalse(AX.nativeInputPath(from: 0, to: 1, bundle: "com.apple.Safari") { _ in (0, "AXToolbar") })
    }

    func testAddressInputRequiresFullReplacementAndExactSubmitReadback() {
        typealias AX = AXSnapshotBuilder
        let old = "https://example.com/\u{1f30e}"
        let all = CFRange(location: 0, length: old.utf16.count)
        let partial = CFRange(location: 0, length: old.utf16.count - 1)
        XCTAssertTrue(AX.addressValueMatches(observed: old, live: old, selected: all, submit: false))
        XCTAssertTrue(AX.addressValueMatches(observed: nil, live: "", selected: nil, submit: false))
        XCTAssertFalse(AX.addressValueMatches(observed: old, live: old, selected: partial, submit: false))
        XCTAssertFalse(AX.addressValueMatches(observed: old, live: old, selected: nil, submit: false))
        XCTAssertFalse(AX.addressValueMatches(observed: nil, live: old, selected: all, submit: false))
        XCTAssertTrue(AX.addressValueMatches(observed: "query", live: "query", selected: nil, submit: true))
        for live in ["query extra", "different", "", nil] {
            XCTAssertFalse(AX.addressValueMatches(observed: "query", live: live, selected: nil, submit: true))
        }
        XCTAssertFalse(AX.addressValueMatches(observed: nil, live: "", selected: nil, submit: true))
    }

    func testBoundBrowserInputsRequireSinglePlainCommandAndExactFrame() throws {
        XCTAssertTrue(SkydiveProtocolConstants.companionCapabilities.contains("browser_address_focus_v1"))
        let ref = ElementRef(tableId: "ax-123", index: 1)
        let raw = #"{"verb":"type","line":"type test","args":["test"],"input_focus":{"table_id":"ax-123","index":1}}"#
        let typed = try JSONDecoder().decode(ComputerCommand.self, from: Data(raw.utf8))
        XCTAssertEqual(typed.inputFocus, ref)
        XCTAssertNil(typed.element)
        func valid(_ commands: [ComputerCommand], mode: SkydiveMode = .drive, pid: pid_t? = 7,
                   app: String = "com.google.Chrome", frame: UInt64 = 9) -> Bool {
            CommandExecutor.isBoundInput(.init(cmdId: "input", mode: mode, frameSeq: frame,
                                               frameGen: 1, inputCapturePID: pid, targetBundleId: app,
                                               cmds: commands))
        }
        let submit = ComputerCommand(line: "press return", verb: "press", args: [.string("return")], inputFocus: ref)
        XCTAssertTrue(valid([typed]))
        XCTAssertTrue(valid([submit], app: "com.apple.Safari"))
        XCTAssertFalse(valid([typed, submit]))
        XCTAssertFalse(valid([typed], mode: .background))
        XCTAssertFalse(valid([typed], pid: nil))
        XCTAssertFalse(valid([typed], app: "com.apple.mail"))
        XCTAssertFalse(valid([submit], frame: 0))
        XCTAssertFalse(valid([ComputerCommand(line: "", verb: "press", args: [.string("cmd+return")], inputFocus: ref)]))
        XCTAssertFalse(valid([ComputerCommand(line: "", verb: "type", args: [.string("a\nb")], inputFocus: ref)]))
        XCTAssertFalse(valid([ComputerCommand(line: "", verb: "type", args: [.string("a")], element: ref, inputFocus: ref)]))
        let builder = AXSnapshotBuilder(privacyPolicy: PrivacyPolicy())
        XCTAssertFalse(builder.isCurrentInput(ref, pid: 7, bundle: "com.google.Chrome", frameSeq: 9, submit: true))
    }

    func testItemEditorRequiresRecognizableNativeFieldOutsideSearch() {
        typealias AX = AXSnapshotBuilder
        XCTAssertTrue(SkydiveProtocolConstants.companionCapabilities.contains("item_editor_focus_v1"))
        let notes = "com.apple.Notes", reminders = "com.apple.reminders", calendar = "com.apple.iCal"
        func editor(_ bundle: String, _ role: String, _ labels: [String], subrole: String? = nil) -> Bool {
            AX.itemEditorLabel(bundle, role: role, subrole: subrole, labels: labels)
        }
        XCTAssertTrue(editor(notes, "AXTextArea", []))
        XCTAssertTrue(editor(reminders, "AXTextField", ["New Reminder"]))
        XCTAssertTrue(editor(calendar, "AXTextField", ["Event Title"]))
        XCTAssertFalse(editor(notes, "AXTextField", ["Title"]))
        XCTAssertFalse(editor(calendar, "AXTextField", []))
        XCTAssertFalse(editor(reminders, "AXTextField", ["Location"]))
        XCTAssertFalse(editor("com.example.app", "AXTextArea", ["Title"]))
        for app in [notes, reminders, calendar] {
            XCTAssertFalse(editor(app, "AXSearchField", ["Title"]))
            XCTAssertFalse(editor(app, "AXTextArea", ["Title"], subrole: "AXSearchField"))
            XCTAssertFalse(editor(app, "AXTextArea", ["Title"], subrole: "AXSecureTextField"))
            XCTAssertFalse(editor(app, "AXTextArea", ["Title", "Search all"]))
            XCTAssertFalse(editor(app, "AXTextArea", ["Title", "\u{641c}\u{7d22}"]))
        }
        func matches(_ bundle: String, _ roles: [String], _ window: Int? = nil) -> Bool {
            AX.nativeInputPath(from: 0, to: window ?? roles.count, bundle: bundle) { index in
                index < roles.count ? (index + 1, roles[index]) : nil
            }
        }
        XCTAssertTrue(matches(notes, ["AXScrollArea", "AXGroup", "AXWindow"]))
        XCTAssertTrue(matches(calendar, ["AXPopover", "AXWindow"]))
        XCTAssertTrue(matches(reminders, ["AXCell", "AXRow", "AXOutline", "AXWindow"]))
        XCTAssertFalse(matches(notes, ["AXGroup", "AXWindow"]))
        XCTAssertFalse(matches(notes, ["AXScrollArea", "AXWindow"], 5))
        for role in ["AXToolbar", "AXWebArea", "AXDialog", "AXSheet", "AXSearchField", ""] {
            for app in [notes, reminders, calendar] {
                XCTAssertFalse(matches(app, ["AXScrollArea", role, "AXWindow"]))
            }
        }
    }

    func testItemEditorRefusesUnknownRedactedAndIncompleteValues() {
        typealias AX = AXSnapshotBuilder
        XCTAssertEqual(AX.itemEditorValue(observed: nil, live: ""), "")
        XCTAssertEqual(AX.itemEditorValue(observed: "New", live: "New"), "New")
        XCTAssertNil(AX.itemEditorValue(observed: nil, live: nil))
        XCTAssertNil(AX.itemEditorValue(observed: nil, live: "Existing draft"))
        XCTAssertNil(AX.itemEditorValue(observed: "Old", live: ""))
        XCTAssertNil(AX.itemEditorValue(observed: "Old", live: "Changed"))
        let long = String(repeating: "a", count: 161)
        XCTAssertNil(AX.itemEditorValue(observed: long, live: long))
        let filtered = String(repeating: "x1", count: 14)
        XCTAssertNil(AX.itemEditorValue(observed: filtered, live: filtered))
    }

    func testBoundItemCommandsPermitOnlySingleInsertionOrPlainReturn() {
        let ref = ElementRef(tableId: "ax-fixed", index: 4)
        func valid(_ app: String, _ verb: String, _ text: String) -> Bool {
            let command = ComputerCommand(line: "", verb: verb, args: [.string(text)], inputFocus: ref)
            return CommandExecutor.isBoundInput(.init(cmdId: "item", mode: .drive, frameSeq: 3, frameGen: 1,
                                                       inputCapturePID: 7, targetBundleId: app, cmds: [command]))
        }
        for app in ["com.apple.Notes", "com.apple.reminders", "com.apple.iCal"] {
            XCTAssertTrue(valid(app, "type", "Call Pat"))
            XCTAssertTrue(valid(app, "press", "return"))
            XCTAssertTrue(valid(app, "press", "enter"))
            XCTAssertFalse(valid(app, "press", "cmd+return"))
            XCTAssertFalse(valid(app, "set_value", "Title"))
            XCTAssertFalse(valid(app, "type", "a\tb"))
            XCTAssertFalse(valid(app, "type", "a\rb"))
            XCTAssertFalse(valid(app, "type", String(repeating: "x", count: 161)))
            XCTAssertEqual(valid(app, "type", "a\nb"), app == "com.apple.Notes")
        }
    }

    func testNewItemInsertsOnceAndChecksReadbackWithoutReplacingAField() throws {
        var field: String? = "Previous draft"
        var writes = 0
        func insert(_ result: AXError, writeThrough: Bool = true) -> Result<Void, AXExecutionError> {
            AXSnapshotBuilder.insertText("one\ntwo", emptyEditorOnly: true, canAct: { true }, isSettable: { _ in true },
                value: { field }, selection: { nil }, write: { attribute, text in
                    XCTAssertEqual(attribute, kAXSelectedTextAttribute)
                    writes += 1
                    if writeThrough { field = text }
                    return result
                })
        }
        XCTAssertThrowsError(try insert(.success).get())
        field = nil
        XCTAssertThrowsError(try insert(.success).get())
        XCTAssertEqual(writes, 0)
        field = ""
        try insert(.success).get()
        XCTAssertEqual(field, "one\ntwo")
        XCTAssertEqual(writes, 1)
        field = ""
        XCTAssertThrowsError(try insert(.cannotComplete).get()) { error in
            XCTAssertEqual(error as? AXExecutionError, .effectUnknown)
        }
        XCTAssertEqual(writes, 2)
        field = ""
        XCTAssertThrowsError(try insert(.success, writeThrough: false).get()) { error in
            XCTAssertEqual(error as? AXExecutionError, .effectUnknown)
        }
        XCTAssertEqual(writes, 3)
    }

    func testWorkspaceOpenUsesTheReturnedProcessWithoutInventingAWindow() {
        let browser = WorkspaceOpenReceipt(application: "browser", pid: 527, bundleID: "com.google.Chrome")
        let appURL = URL(fileURLWithPath: "/fixture/Browser.app")
        let proof = WorkspaceOpenVerification(target: .app(appURL), expectedBundle: browser.bundleID,
            pid: browser.pid, bundleID: browser.bundleID, windowID: 71, applicationURL: appURL, document: nil)
        let opened = browser.outcome(currentPID: 527, activate: true, previous: "other", foreground: "browser",
                                     verification: proof)
        XCTAssertEqual(opened.observed, ["via": "workspace", "open_pid": "527", "open": "com.google.Chrome",
                                         "open_window_id": "71", "open_verified": "app"])
        XCTAssertEqual(opened.postState?.appActivated, "com.google.Chrome")
        XCTAssertEqual(opened.postState?.focusChanged, true)
        XCTAssertNil(opened.postState?.windowOpened)
        for prior in ["browser", nil] {
            let same = browser.outcome(currentPID: 527, activate: true, previous: prior, foreground: "browser",
                                       verification: proof)
            XCTAssertEqual(same.postState?.appActivated, "com.google.Chrome")
            XCTAssertNil(same.postState?.focusChanged)
            XCTAssertNil(same.postState?.windowOpened)
        }
        // Another instance with the same bundle name is not this callback's process.
        for foreground in ["second browser", "other", nil] {
            let other = browser.outcome(currentPID: 527, activate: true, previous: "other", foreground: foreground,
                                        verification: proof)
            XCTAssertFalse(other.ok)
            XCTAssertEqual(other.status, .error)
            XCTAssertEqual(other.code, .effectUnknown)
            XCTAssertNil(other.postState)
            XCTAssertTrue(other.observed.isEmpty)
        }
        for foreground in ["browser", "other", nil] {
            let background = browser.outcome(currentPID: 527, activate: false, previous: "other", foreground: foreground,
                                             verification: proof)
            XCTAssertEqual(background.code, .effectUnknown)
            XCTAssertTrue(background.observed.isEmpty)
            XCTAssertNil(background.postState)
            XCTAssertFalse(background.changesBatchSurface(verb: "open"))
        }
        XCTAssertFalse(CommandExecutionOutcome(ok: true).changesBatchSurface(verb: "press"))
    }

    func testWorkspaceOpenDoesNotSubstituteTheRequestedNameOrReuseADeadPID() {
        let unnamed = WorkspaceOpenReceipt(application: 3, pid: 71, bundleID: nil)
        let result = unnamed.outcome(currentPID: 71, activate: true, previous: 3, foreground: 3)
        XCTAssertEqual(result.code, .effectUnknown)
        XCTAssertTrue(result.observed.isEmpty)
        XCTAssertNil(result.postState)
        for pid: pid_t? in [nil, 0, 72] {
            let stale = unnamed.outcome(currentPID: pid, activate: true, previous: nil, foreground: 3)
            XCTAssertFalse(stale.ok)
            XCTAssertEqual(stale.code, .effectUnknown)
            XCTAssertTrue(stale.observed.isEmpty)
        }
        let missing = WorkspaceOpenReceipt(application: 4, pid: -1, bundleID: "com.apple.finder")
        XCTAssertEqual(missing.outcome(currentPID: -1, activate: true, previous: 3, foreground: 4).code, .effectUnknown)
    }

    func testWorkspaceOpenBindsSettlementToTheVerifiedHandler() throws {
        let snapshot = DisplayFrameFence().recordFrame(displayID: 1, displayRect: CGRect(x: 0, y: 0, width: 8, height: 8),
                                                       frameWidth: 8, frameHeight: 8, scale: 1).snapshot
        let baseline = ActionFrameBaseline(cmdID: "open", seq: 9, snapshot: snapshot, pid: 41,
                                           grid: [UInt8](repeating: 30, count: 64), epoch: 2)
        func payload(_ mode: SkydiveMode = .drive, _ name: String = "\u{8ba1}\u{7b97}\u{5668}") -> ComputerCommandsPayload {
            ComputerCommandsPayload(cmdId: "open", mode: mode, frameSeq: 9, frameGen: snapshot.frameGen,
                                    inputCapturePID: 41, cmds: [ComputerCommand(line: "open", verb: "open", args: [.string(name)])])
        }
        let app = WorkspaceOpenReceipt(application: 2, pid: 74, bundleID: "com.apple.calculator")
        let appURL = URL(fileURLWithPath: "/fixture/Calculator.app")
        let proof = WorkspaceOpenVerification(target: .app(appURL), expectedBundle: app.bundleID, pid: app.pid,
            bundleID: app.bundleID, windowID: 91, applicationURL: appURL, document: nil)
        let launch = app.outcome(currentPID: 74, activate: true, previous: 1, foreground: 2, verification: proof)
        let target = try XCTUnwrap(WorkspaceOpenTarget(payload: payload(), outcome: launch))
        XCTAssertEqual(target.pid, 74)
        XCTAssertTrue(target.accepts(74, windowID: 91))
        XCTAssertFalse(target.accepts(74, windowID: 92))
        XCTAssertFalse(target.accepts(74, windowID: nil))
        XCTAssertFalse(target.accepts(41, windowID: 91))
        XCTAssertFalse(target.accepts(nil, windowID: nil))
        let waiter = try XCTUnwrap(target.waiter(baseline: baseline, generation: 1))
        let time = launch.completedMonotonicMs
        waiter.observe(.init(pid: 41, kind: .windowCreated, timestampMs: time + 1))
        waiter.observe(.init(pid: 74, kind: .windowCreated, timestampMs: time - 1))
        XCTAssertNil(waiter.enrich(launch.postState, decision: .pending).windowOpened)
        waiter.observe(.init(pid: 74, kind: .windowCreated, timestampMs: time + 2))
        XCTAssertEqual(waiter.enrich(launch.postState, decision: .pending).windowOpened, true)
        let inactive = app.outcome(currentPID: 74, activate: true, previous: 1, foreground: 1, verification: proof)
        XCTAssertNil(WorkspaceOpenTarget(payload: payload(), outcome: inactive))
        XCTAssertNil(WorkspaceOpenTarget(payload: payload(.dryRun), outcome: launch))
        let url = WorkspaceOpenReceipt(application: 3, pid: 88, bundleID: "com.apple.Safari")
        let browser = url.outcome(currentPID: 88, activate: false, previous: nil, foreground: nil)
        let urlRequest = payload(.background, "https://example.com")
        XCTAssertNil(WorkspaceOpenTarget(payload: urlRequest, outcome: browser))
        XCTAssertNil(browser.postState)
    }

    func testOpenTargetResolvesStrictHttpAndHttpsURLsAndRejectsDangerousSchemes() {
        let fence = DisplayFrameFence()
        _ = fence.recordFrame(displayID: 1, displayRect: CGRect(x: 0, y: 0, width: 1440, height: 900), frameWidth: 1440, frameHeight: 900, scale: 2.0)
        let executor = CommandExecutor(
            privacyPolicy: PrivacyPolicy(),
            frameFence: fence,
            axBuilder: AXSnapshotBuilder(privacyPolicy: PrivacyPolicy()),
            modifierTracker: ModifierTracker(),
            inputTap: UserInputTap(),
            frontmostBundleIDProvider: { "com.apple.Safari" },
            secureInputChecker: { false }
        )

        // Valid http and https URLs resolve to .webURL(url).
        let httpsRes = executor.resolveOpenTarget("https://example.com/docs?q=1")
        XCTAssertFalse(httpsRes.isProtected)
        XCTAssertEqual(httpsRes.kind, .webURL(URL(string: "https://example.com/docs?q=1")!))
        XCTAssertEqual(httpsRes.url?.absoluteString, "https://example.com/docs?q=1")

        let httpRes = executor.resolveOpenTarget("http://127.0.0.1:8080/test")
        XCTAssertFalse(httpRes.isProtected)
        XCTAssertEqual(httpRes.kind, .webURL(URL(string: "http://127.0.0.1:8080/test")!))

        // Dry-run execution succeeds and populates postState for valid https URL.
        let validPayload = ComputerCommandsPayload(
            cmdId: "cmd-open-url",
            mode: .dryRun,
            frameSeq: 1,
            frameGen: 1,
            cmds: [ComputerCommand(line: "open \"https://example.com\"", verb: "open", args: [.string("https://example.com")])]
        )
        let validOutcome = executor.execute(payload: validPayload)
        XCTAssertTrue(validOutcome.ok)
        XCTAssertEqual(validOutcome.postState?.windowOpened, true)
        XCTAssertNotNil(validOutcome.postState?.appActivated)

        // Cleanup and waits may follow an open. Neither may clear its input barrier.
        let batch = ComputerCommandsPayload(
            cmdId: "cmd-open-url-batch", mode: .dryRun, frameSeq: 1, frameGen: 1,
            cmds: validPayload.cmds + [
                ComputerCommand(line: "wait 0", verb: "wait", args: [.int(0)]),
                ComputerCommand(line: "release all", verb: "release", args: [.string("all")]),
                ComputerCommand(line: "press return", verb: "press", args: [.string("return")]),
            ]
        )
        let blocked = executor.execute(payload: batch)
        XCTAssertFalse(blocked.ok)
        XCTAssertEqual(blocked.error, "surface_changed")
        XCTAssertEqual(blocked.abortedAt, 3)

        // Dangerous / non-http(s) schemes MUST fail closed both in resolveOpenTarget and execute (even dry-run).
        for bad in ["javascript:alert(1)", "file:///etc/passwd", "ssh://user@host", "data:text/html,hi", "ftp://example.com/a", "https://", "http:///missing-host"] {
            let resolved = executor.resolveOpenTarget(bad)
            XCTAssertNil(resolved.kind, "Expected \(bad) to be rejected fail-closed")
            let badPayload = ComputerCommandsPayload(
                cmdId: "cmd-open-bad",
                mode: .dryRun,
                frameSeq: 1,
                frameGen: 1,
                cmds: [ComputerCommand(line: "open \"\(bad)\"", verb: "open", args: [.string(bad)])]
            )
            let badOutcome = executor.execute(payload: badPayload)
            XCTAssertFalse(badOutcome.ok, "Expected execute to reject \(bad)")
            XCTAssertTrue(badOutcome.error == "unsupported_url_scheme" || badOutcome.error == "invalid_url")
        }

        // Normal macOS app names / paths still bypass URL parser cleanly.
        XCTAssertNil(CommandExecutor.parseAllowedWebURL("Safari"))
        XCTAssertNil(CommandExecutor.parseAllowedWebURL("/Applications/Safari.app"))
        XCTAssertNil(CommandExecutor.parseAllowedWebURL("~/Downloads"))
        XCTAssertNil(CommandExecutor.parseAllowedWebURL("com.apple.TextEdit"))
    }

    // MARK: - Codex-Grade Capsule & Reply Platter UI/UX Polish (#357)

    func testStreamingReplyRevealReducerHandlesProgressiveWordRevealAndPrefixStreaming() {
        var reveal = StreamingReplyRevealState()

        // Single-chunk reply starts immediately with first word/chunk and progresses cleanly to full text.
        let full = "Opened Safari and navigated to example.com for you."
        let start = reveal.updateTarget(full, isError: false)
        guard case .start(let firstDisplayed, let hasMore) = start else {
            return XCTFail("Expected .start for fresh reply")
        }
        XCTAssertFalse(firstDisplayed.isEmpty)
        XCTAssertTrue(full.hasPrefix(firstDisplayed))
        XCTAssertTrue(hasMore)

        var steps = 0
        var lastDisplayed = firstDisplayed
        while reveal.hasMoreToReveal && steps < 64 {
            let step = reveal.advanceStep()
            XCTAssertGreaterThan(step.displayed.count, lastDisplayed.count)
            XCTAssertTrue(full.hasPrefix(step.displayed))
            XCTAssertNotNil(step.newlyRevealedUTF16Range)
            lastDisplayed = step.displayed
            steps += 1
        }
        XCTAssertEqual(reveal.displayedText, full)
        XCTAssertFalse(reveal.hasMoreToReveal)
        XCTAssertLessThan(steps, 25, "Progressive reveal must finish within bounded cadence")

        // Identical text update is a clean no-op.
        XCTAssertEqual(reveal.updateTarget(full, isError: false), .unchanged)

        // True prefix-streaming extension MUST NOT reset revealedUTF16Count!
        let extended = full + " All tabs are ready."
        let prevCount = reveal.revealedUTF16Count
        let extAction = reveal.updateTarget(extended, isError: false)
        guard case .extend(let displayedAfterExt, let extHasMore) = extAction else {
            return XCTFail("Expected .extend on true prefix stream update")
        }
        XCTAssertEqual(reveal.revealedUTF16Count, prevCount)
        XCTAssertEqual(displayedAfterExt, full)
        XCTAssertTrue(extHasMore)

        // Reveal all immediately (Reduce Motion path).
        XCTAssertEqual(reveal.revealAllImmediately(), extended)
        XCTAssertFalse(reveal.hasMoreToReveal)

        // Empty update clears cleanly.
        XCTAssertEqual(reveal.updateTarget("   ", isError: false), .clear)
        XCTAssertEqual(reveal.displayedText, "")
    }

    func testCapsuleStateTransitionDebouncerCoalescesTransientFlipsAndKeepsTerminalStatesInstant() {
        var debouncer = CapsuleStateTransitionDebouncer(minTransientDwellMs: 130.0)

        // Idle -> Thinking is 0ms instant.
        let d1 = debouncer.submit(state: .thinking, label: "Thinking", detail: nil, nowMs: 1000.0)
        XCTAssertEqual(d1, .applyNow(.init(state: .thinking, label: "Thinking", detail: nil)))

        // Rapid Thinking -> Working flip 30ms later is deferred by remaining dwell (100ms).
        let d2 = debouncer.submit(state: .working, label: "Clicking Save", detail: nil, nowMs: 1030.0)
        XCTAssertEqual(d2, .deferApply(afterMs: 100.0))
        XCTAssertEqual(debouncer.displayed.state, .thinking)

        // Another rapid flip at 1060ms coalesces into the pending slot without strobing.
        let d3 = debouncer.submit(state: .working, label: "Typing query", detail: nil, nowMs: 1060.0)
        XCTAssertEqual(d3, .deferApply(afterMs: 70.0))
        XCTAssertEqual(debouncer.pending?.label, "Typing query")

        // Flushing at 1135ms commits ONLY the latest coalesced state.
        let flushed = debouncer.flushPending(nowMs: 1135.0)
        XCTAssertEqual(flushed, .init(state: .working, label: "Typing query", detail: nil))
        XCTAssertEqual(debouncer.displayed.label, "Typing query")
        XCTAssertNil(debouncer.pending)

        // Queue another transient flip, then immediately cancel/finish to Idle -> MUST bypass dwell at 0ms!
        _ = debouncer.submit(state: .thinking, label: "Planning", detail: nil, nowMs: 1160.0)
        XCTAssertNotNil(debouncer.pending)
        let stopDecision = debouncer.submit(state: .idle, label: "", detail: nil, nowMs: 1170.0)
        XCTAssertEqual(stopDecision, .applyNow(.init(state: .idle, label: "", detail: nil)))
        XCTAssertNil(debouncer.pending)

        // Listening and Done also always apply at 0ms instant.
        let listenDecision = debouncer.submit(state: .listening, label: "Listening…", detail: nil, nowMs: 1180.0)
        XCTAssertEqual(listenDecision, .applyNow(.init(state: .listening, label: "Listening…", detail: nil)))
        let doneDecision = debouncer.submit(state: .done, label: "Finished", detail: nil, nowMs: 1185.0)
        XCTAssertEqual(doneDecision, .applyNow(.init(state: .done, label: "Finished", detail: nil)))
    }

    func testOverlaySpringCoefficientsAndConciseActingStatusDisplay() {
        let (stiffness, damping) = OverlaySpringAnimation.coefficients(response: 0.28, dampingFraction: 0.82)
        XCTAssertGreaterThan(stiffness, 400.0)
        XCTAssertGreaterThan(damping, 30.0)
        let anim = OverlaySpringAnimation.make(keyPath: "opacity", from: 0.0, to: 1.0, response: 0.28, dampingFraction: 0.82)
        XCTAssertEqual(anim.keyPath, "opacity")
        XCTAssertGreaterThan(anim.duration, 0.0)

        // Generic "Working…" / "Working..." labels promote concise detail step into the capsule slot.
        let acting = OverlayWindowController.compactStatusDisplay(for: .working, label: "Working…", detail: "Opening Safari")
        XCTAssertEqual(acting.text, "Opening Safari")
        XCTAssertFalse(acting.isPlaceholder)
        let actingAscii = OverlayWindowController.compactStatusDisplay(for: .working, label: "Working...", detail: "Verifying page")
        XCTAssertEqual(actingAscii.text, "Verifying page")
        XCTAssertFalse(actingAscii.isPlaceholder)

        // Idle & Done keep clean "Talk or type" placeholder.
        let idle = OverlayWindowController.compactStatusDisplay(for: .idle, label: "", detail: nil)
        XCTAssertEqual(idle.text, "Talk or type")
        XCTAssertTrue(idle.isPlaceholder)

        // Internal "Planning (1/8)" step labels must never leak into capsule text or external reply bubble.
        let planning = OverlayWindowController.compactStatusDisplay(for: .thinking, label: "Planning (2/8)", detail: nil)
        XCTAssertEqual(planning.text, "Talk or type")
        XCTAssertTrue(planning.isPlaceholder)
        XCTAssertNil(OverlayWindowController.externalReplyText(for: .thinking, label: "Planning (2/8)", detail: nil))
    }

    func testPhysicalHIDClassificationExcludesAnnotationsAndOpen() {
        let openOnly = ComputerCommandsPayload(
            cmdId: "cmd-open",
            mode: .drive,
            frameSeq: 1,
            frameGen: 1,
            cmds: [ComputerCommand(line: "open \"Safari\"", verb: "open", args: [.string("Safari")])]
        )
        XCTAssertFalse(openOnly.usesPhysicalHID)

        let waitOnly = ComputerCommandsPayload(
            cmdId: "cmd-wait",
            mode: .drive,
            frameSeq: 1,
            frameGen: 1,
            cmds: [ComputerCommand(line: "wait 200", verb: "wait", args: [.int(200)])]
        )
        XCTAssertFalse(waitOnly.usesPhysicalHID)

        let clickPayload = ComputerCommandsPayload(
            cmdId: "cmd-click",
            mode: .drive,
            frameSeq: 1,
            frameGen: 1,
            cmds: [ComputerCommand(line: "click 100 100", verb: "click", args: [.double(100), .double(100)])]
        )
        XCTAssertTrue(clickPayload.usesPhysicalHID)

        let guideClick = ComputerCommandsPayload(
            cmdId: "cmd-guide",
            mode: .guide,
            frameSeq: 1,
            frameGen: 1,
            cmds: [ComputerCommand(line: "click 100 100", verb: "click", args: [.double(100), .double(100)])]
        )
        XCTAssertFalse(guideClick.usesPhysicalHID)
    }
}
