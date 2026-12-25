import AppKit
import MetalKit
import XCTest
@testable import SkydiveKit

final class ComposerPresentationTests: XCTestCase {
    @MainActor
    func testMenuTrackingEndsOnlyItsOwnExpiredPause() async throws {
        _ = NSApplication.shared
        let owner = ComposerMenu()
        let events = NotificationCenter.default
        var occupied: [Bool] = []
        owner.changed = { occupied.append($0) }
        owner.menuWillOpen(owner.menu)
        events.post(name: NSMenu.didEndTrackingNotification, object: NSMenu())
        try await Task.sleep(nanoseconds: 1_650_000_000)
        XCTAssertEqual(occupied, [true], "An open menu may outlive the timeout")
        events.post(name: NSMenu.didEndTrackingNotification, object: owner.menu)
        try await Task.sleep(nanoseconds: 100_000_000)
        XCTAssertEqual(occupied, [true, false], "Tracking ended but menuDidClose was lost")
        owner.menuWillOpen(owner.menu)
        events.post(name: NSMenu.didEndTrackingNotification, object: owner.menu)
        owner.menuDidClose(owner.menu)
        owner.menuWillOpen(owner.menu)
        try await Task.sleep(nanoseconds: 1_650_000_000)
        XCTAssertEqual(occupied, [true, false, true, false, true])
        owner.menuDidClose(owner.menu)
        XCTAssertEqual(occupied.last, false)
    }

    @MainActor
    func testMarkedTextChangesRefreshMouseSubmitOnCommit() {
        _ = NSApplication.shared
        let field = ComposerEditor(frame: CGRect(x: 0, y: 0, width: 300, height: 20))
        let viewport = field.makeViewport()
        defer { _ = viewport }
        var marked: [Bool] = []
        field.resized = { [weak field] in marked.append(field?.hasMarkedText() == true) }
        field.replacePrompt("开始游戏\n移动到安全位置")
        field.setMarkedText("baoke", selectedRange: NSRange(location: 5, length: 0),
                            replacementRange: field.selectedRange())
        XCTAssertTrue(field.hasMarkedText())
        XCTAssertEqual(marked.last, true)
        field.unmarkText()
        XCTAssertFalse(field.hasMarkedText())
        XCTAssertEqual(marked.last, false, "Unmarking can finish without a text edit")
    }

    @MainActor
    func testHostMenuCheckDoesNotReleaseActiveOrReopenedMenu() async throws {
        _ = NSApplication.shared
        let controller = OverlayWindowController()
        let menu = controller.composerMenu
        var checks = 0
        var occupied: [Bool] = []
        controller.onMenuOccupied = { occupied.append($0) }
        menu.refreshHostUI = { checks += 1 }
        func receive(_ open: Bool, _ sequence: Int) {
            guard menu.acceptHostUI(open, sequence: sequence) else { return }
            controller.pauseEditorForMenu(.host, active: open)
        }
        receive(true, 1)
        receive(false, 2)
        receive(true, 3)
        receive(false, 2)
        try await Task.sleep(nanoseconds: 1_700_000_000)
        XCTAssertEqual(checks, 1)
        XCTAssertEqual(occupied, [true, false, true])
        receive(true, 4)
        controller.pauseEditorForMenu(.native, active: true)
        receive(false, 5)
        XCTAssertEqual(occupied, [true, false, true])
        controller.pauseEditorForMenu(.native, active: false)
        XCTAssertEqual(occupied, [true, false, true, false])
    }

    func testMouseSubmitForMultilineDraftRespectsIMEAndStop() {
        let draft = "打开游戏\n" + String(repeating: "用 WASD 移动并避开敌人。\n", count: 40)
        func visible(_ state: BuddyState, marked: Bool = false) -> Bool {
            OverlayWindowController.shouldShowSendButton(composerOpen: true, text: draft,
                                                         state: state, hasMarkedText: marked)
        }
        XCTAssertTrue(visible(.idle))
        XCTAssertTrue(visible(.done))
        XCTAssertFalse(visible(.idle, marked: true))
        XCTAssertFalse(visible(.working))
        XCTAssertFalse(visible(.paused))
    }

    @MainActor
    func testOffscreenMultilineSubmitRetainsPausedDraftAndSendsOnce() async throws {
        let app = NSApplication.shared
        let existing = Set(app.windows.map(ObjectIdentifier.init))
        let controller = OverlayWindowController()
        var sent: [String] = []
        controller.onSubmitText = { sent.append($0) }
        controller.ensureCreated()
        await withCheckedContinuation { done in DispatchQueue.main.async { done.resume() } }
        let panel = try XCTUnwrap(app.windows.compactMap { $0 as? OverlayPanel }.first {
            !existing.contains(ObjectIdentifier($0))
        })
        XCTAssertFalse(panel.isVisible || panel.canvas.isVisible)
        controller.setComposerOpen(true, focus: false)
        func views(_ v: NSView) -> [NSView] { [v] + v.subviews.flatMap(views) }
        let children = views(panel.controls)
        let field = try XCTUnwrap(children.compactMap { $0 as? ComposerEditor }.first)
        let send = try XCTUnwrap(children.compactMap { $0 as? NSButton }.first { $0.accessibilityLabel() == "Send" })
        let draft = "打开游戏\n" + String(repeating: "使用 WASD 移动并躲开敌人。\n", count: 30) + "最后停下。"
        XCTAssertTrue(send.isHidden)
        field.replacePrompt(draft)
        XCTAssertFalse(send.isHidden)
        let capsule = try XCTUnwrap(send.superview)
        // Exercise actual hit testing without ordering either panel on screen.
        let shadow = try XCTUnwrap(capsule.superview)
        shadow.isHidden = false
        let point = CGPoint(x: send.frame.midX, y: send.frame.midY)
        XCTAssertTrue(capsule.hitTest(capsule.convert(point, to: shadow)) === send)
        if let dir = ProcessInfo.processInfo.environment["SKYDIVE_SNAPSHOT_DIR"] {
            // Hidden windows have no glass backdrop. Use the built-in
            // Reduce Transparency rendering for this offscreen snapshot.
            for surface in children.compactMap({ $0 as? GlassBackdrop }) { surface.setReducedTransparency(true) }
            panel.contentView?.layoutSubtreeIfNeeded()
            capsule.displayIfNeeded()
            let bitmap = try XCTUnwrap(capsule.bitmapImageRepForCachingDisplay(in: capsule.bounds))
            capsule.effectiveAppearance.performAsCurrentDrawingAppearance {
                capsule.cacheDisplay(in: capsule.bounds, to: bitmap)
            }
            let png = try XCTUnwrap(bitmap.representation(using: .png, properties: [:]))
            try png.write(to: URL(fileURLWithPath: dir).appendingPathComponent("composer-multiline.png"))
        }
        controller.pauseEditorForMenu(.host, active: true)
        send.performClick(nil)
        XCTAssertEqual(field.string, draft)
        XCTAssertTrue(sent.isEmpty)
        controller.pauseEditorForMenu(.host, active: false)
        field.setMarkedText("bao", selectedRange: NSRange(location: 3, length: 0), replacementRange: field.selectedRange())
        XCTAssertTrue(send.isHidden)
        field.submit?(false)
        XCTAssertTrue(sent.isEmpty)
        field.unmarkText()
        field.replacePrompt(draft)
        XCTAssertFalse(send.isHidden)
        send.performClick(nil)
        XCTAssertTrue(send.isHidden)
        XCTAssertEqual(sent, [draft])
        XCTAssertEqual(field.string, "")
        XCTAssertFalse(panel.isVisible || panel.canvas.isVisible)
    }

    func testReplySegmentsSurviveAnotherPlanningStepAndExpireAfterDone() {
        var reply = StreamingReplyRevealState()
        let first = String(repeating: "一段完整的多句说明。", count: 150)
        reply.beginTurn()
        _ = reply.updateSegment(first)
        _ = reply.revealAllImmediately()
        XCTAssertFalse(reply.canAutoHide)
        XCTAssertFalse(reply.startsNewTurn(on: .thinking))
        _ = reply.updateSegment("第二段")
        _ = reply.updateSegment("第二段完整。")
        _ = reply.updateSegment("第二段完整。")
        let full = first + "\n第二段完整。"
        XCTAssertEqual(reply.revealAllImmediately(), full)
        XCTAssertFalse(reply.canAutoHide)
        reply.endTurn()
        XCTAssertTrue(reply.canAutoHide)
        XCTAssertTrue(reply.startsNewTurn(on: .thinking))
        XCTAssertEqual(reply.targetText, full)
        reply.beginTurn()
        _ = reply.updateSegment("89 + 89 = 178")
        XCTAssertEqual(reply.revealAllImmediately(), "89 + 89 = 178")
        reply.reset()
        XCTAssertEqual(reply.targetText, "")
        XCTAssertFalse(reply.canAutoHide)
        _ = reply.updateSegment("late standalone message")
        XCTAssertTrue(reply.startsNewTurn(on: .thinking))
        reply.beginTurn()
        _ = reply.updateSegment("新的正文")
        XCTAssertEqual(reply.targetText, "新的正文")
    }

    @MainActor
    func testReplyHeightIncludesLastWrappedLineAtActualLabelWidth() {
        let label = NSTextField(wrappingLabelWithString: "")
        label.font = .systemFont(ofSize: 14.5)
        label.usesSingleLineMode = false
        label.lineBreakMode = .byWordWrapping
        label.maximumNumberOfLines = 10
        for text in [
            String(repeating: "测", count: 49) + "。",
            String(repeating: "测", count: 73) + "。",
            String(repeating: "Mixed 中英文🙂 ", count: 8) + "最后一句。",
            "第一行\n第二行\n第三行\n最后一句。",
        ] {
            label.stringValue = text
            let size = OverlayWindowController.replyBubbleSize(for: text)
            let required = label.sizeThatFits(NSSize(width: size.width - 36, height: 10000)).height
            XCTAssertGreaterThanOrEqual(size.height - 26, ceil(required), "length \(text.utf16.count)")
        }
    }

    @MainActor
    func testLongReplyReaderOnDemand() async throws {
        guard let dir = ProcessInfo.processInfo.environment["SKYDIVE_SNAPSHOT_DIR"] else { return }
        let app = NSApplication.shared
        let existing = Set(app.windows.map(ObjectIdentifier.init))
        let controller = OverlayWindowController(allowDemoCapture: true)
        controller.setVisibility(visible: true)
        defer { controller.setVisibility(visible: false) }
        try await Task.sleep(nanoseconds: 500_000_000)
        let panel = try XCTUnwrap(app.windows.compactMap { $0 as? OverlayPanel }.first {
            $0.isVisible && !existing.contains(ObjectIdentifier($0))
        })
        defer { panel.orderOut(nil) }
        let root = try XCTUnwrap(panel.contentView)
        func views(_ v: NSView) -> [NSView] { [v] + v.subviews.flatMap(views) }
        let reader = try XCTUnwrap(views(root).compactMap { $0 as? ReplyReader }.first)
        let more = try XCTUnwrap(reader.subviews.compactMap { $0 as? NSButton }.first)
        let viewport = try XCTUnwrap(reader.subviews.compactMap { $0 as? NSScrollView }.first)
        let body = try XCTUnwrap(viewport.documentView as? NSTextView)
        func photo(_ name: String) throws {
            let box = reader.convert(reader.bounds, to: root).insetBy(dx: -12, dy: -12)
            let image = try XCTUnwrap(root.bitmapImageRepForCachingDisplay(in: box))
            root.cacheDisplay(in: box, to: image)
            let png = try XCTUnwrap(image.representation(using: .png, properties: [:]))
            try png.write(to: URL(fileURLWithPath: dir).appendingPathComponent("overlay-" + name + ".png"))
        }
        controller.showReplyBubble("One short reply")
        try await Task.sleep(nanoseconds: 180_000_000)
        XCTAssertTrue(reader.isHiddenOrHasHiddenAncestor)
        let first = (1...24).map { "第 \($0) 项" }.joined(separator: "\n")
        let message = first + "\n验收码 Q7M4"
        controller.beginFollowUp()
        controller.updateState(.thinking, label: "Planning (1/2)", detail: nil)
        controller.showReplyBubble(first)
        controller.updateState(.thinking, label: "Planning (2/2)", detail: nil)
        controller.drawInk(payload: InkDrawPayload(shape: "answer", rect: [], end: nil, color: nil,
                                                   text: "验收码 Q7M4", ttlMs: 0, clip: nil))
        try await Task.sleep(nanoseconds: 950_000_000)
        XCTAssertFalse(reader.isHiddenOrHasHiddenAncestor)
        XCTAssertFalse(reader.expanded)
        let buttonPoint = reader.convert(CGPoint(x: more.frame.midX, y: more.frame.midY), to: root)
        XCTAssertTrue(reader.containsControl(buttonPoint, in: root))
        XCTAssertTrue(root.hitTest(buttonPoint) === more)
        try photo("reply-overflow")
        more.performClick(nil)
        XCTAssertTrue(reader.expanded)
        XCTAssertFalse(viewport.isHiddenOrHasHiddenAncestor)
        XCTAssertEqual(body.string, message)
        XCTAssertFalse(body.isEditable)
        XCTAssertGreaterThan(body.bounds.height, viewport.contentSize.height)
        body.scrollRangeToVisible(NSRange(location: (body.string as NSString).length, length: 0))
        try await Task.sleep(nanoseconds: 270_000_000)
        XCTAssertGreaterThan(viewport.contentView.bounds.minY, 0)
        try photo("reply-full")
        controller.showReplyBubble(message + " ✓")
        controller.updateState(.done, label: "Done", detail: nil)
        try await Task.sleep(nanoseconds: 60_000_000)
        XCTAssertTrue(reader.expanded)
        XCTAssertTrue(body.string.hasSuffix("Q7M4 ✓"))
        XCTAssertGreaterThan(viewport.contentView.bounds.minY, 0)
        more.performClick(nil)
        XCTAssertTrue(reader.isHiddenOrHasHiddenAncestor)
        XCTAssertEqual(body.string, "")
    }

    func testKeyboardSourceAndReleasePolicy() {
        XCTAssertEqual(ComposerFocus.resolve(requested: true, canRoute: true, usingInputMethod: false), .virtual)
        XCTAssertEqual(ComposerFocus.resolve(requested: false, canRoute: true, usingInputMethod: false), .none)
        XCTAssertEqual(ComposerFocus.resolve(requested: true, canRoute: false, usingInputMethod: false), .native)
        XCTAssertEqual(ComposerFocus.resolve(requested: true, canRoute: true, usingInputMethod: true), .native)
        let keepsEditor = UserInputTap.shouldBlurVirtualComposer(type: .keyDown, point: .zero, keyCode: 49,
            flags: .maskControl, isSynthetic: false, composerCapturing: true, isPointInsideComposer: nil)
        XCTAssertFalse(keepsEditor)
        XCTAssertTrue(UserInputTap.shouldBlurVirtualComposer(type: .keyDown, point: .zero, keyCode: 48,
            flags: .maskCommand, isSynthetic: false, composerCapturing: true, isPointInsideComposer: nil))
    }

    @MainActor
    func testVirtualEditingOnDemand() async throws {
        guard ProcessInfo.processInfo.environment["SKYDIVE_SNAPSHOT_DIR"] != nil else { return }
        let app = NSApplication.shared
        let existing = Set(app.windows.map(ObjectIdentifier.init))
        let controller = OverlayWindowController(allowDemoCapture: true)
        var route = false
        var ime = false
        var sent: [String] = []
        controller.canUseVirtualComposerInput = { true }
        controller.needsInputMethod = { ime }
        controller.onComposerCaptureStateChanged = { route = $0 }
        controller.onSubmitText = { sent.append($0) }
        controller.setVisibility(visible: true, openComposer: true)
        defer { controller.setVisibility(visible: false) }
        try await Task.sleep(nanoseconds: 540_000_000)
        let panel = try XCTUnwrap(app.windows.compactMap { $0 as? OverlayPanel }.first {
            $0.isVisible && !existing.contains(ObjectIdentifier($0))
        })
        defer { panel.orderOut(nil) }
        let editor = try XCTUnwrap(panel.firstResponder as? ComposerEditor)
        XCTAssertTrue(route && panel.virtualFocus && !panel.canBecomeKey)
        func routeKey(_ code: UInt16, _ text: String, _ flags: NSEvent.ModifierFlags = [], repeatKey: Bool = false) -> Bool {
            controller.receiveEditorKey(ComposerKey(code: code, flags: flags.rawValue, text: text,
                                                   plain: text, repeated: repeatKey))
        }
        XCTAssertTrue(routeKey(0, "a"))
        XCTAssertTrue(routeKey(11, "b"))
        try await Task.sleep(nanoseconds: 50_000_000)
        XCTAssertEqual(editor.string, "ab")
        XCTAssertTrue(routeKey(0, "a", .command))
        XCTAssertTrue(routeKey(8, "c"))
        XCTAssertTrue(routeKey(36, "\r", .shift))
        XCTAssertTrue(routeKey(2, "d"))
        XCTAssertTrue(routeKey(36, "\r", repeatKey: true))
        try await Task.sleep(nanoseconds: 100_000_000)
        XCTAssertEqual(editor.string, "c\nd")
        XCTAssertTrue(sent.isEmpty)
        XCTAssertTrue(routeKey(0, "a"))
        var menuEvents: [Bool] = []
        controller.onMenuOccupied = { menuEvents.append($0) }
        controller.pauseEditorForMenu(.host, active: true)
        editor.submit?(false)
        XCTAssertTrue(sent.isEmpty)
        XCTAssertEqual(editor.string, "c\nd")
        controller.pauseEditorForMenu(.native, active: true)
        controller.pauseEditorForMenu(.host, active: false)
        let request = ConfirmRequestPayload(checkId: "menu", frameGen: 1,
            command: ComputerCommand(line: "press return", verb: "press", args: [.string("return")]),
            mode: .background, inputCapturePID: 42, targetBundleId: "test.app",
            confirmId: "menu", cmdId: "one", summary: "Submit", countdownS: 10)
        let shown: Bool = await withCheckedContinuation { continuation in
            controller.showConfirmRequest(request) { continuation.resume(returning: $0) }
        }
        XCTAssertFalse(shown)
        XCTAssertEqual(menuEvents, [true])
        XCTAssertFalse(route)
        XCTAssertFalse(routeKey(11, "b"))
        controller.pauseEditorForMenu(.native, active: false)
        XCTAssertEqual(menuEvents, [true, false])
        XCTAssertTrue(route)
        try await Task.sleep(nanoseconds: 40_000_000)
        XCTAssertEqual(editor.string, "c\nd")
        XCTAssertTrue(routeKey(36, "\r", .command))
        try await Task.sleep(nanoseconds: 50_000_000)
        XCTAssertFalse(route)
        XCTAssertFalse(panel.virtualFocus)
        XCTAssertEqual(sent, ["c\nd"])
        controller.updateState(.done, label: "Done", detail: nil)
        try await Task.sleep(nanoseconds: 330_000_000)
        XCTAssertTrue(route)
        editor.replacePrompt("read the text")
        editor.submit?(false)
        XCTAssertTrue(route)
        editor.replacePrompt("草稿")
        controller.releaseSubmittedEditorForAction()
        XCTAssertTrue(route)
        XCTAssertEqual(editor.string, "草稿")
        ime = true
        controller.pauseEditorForMenu(.native, active: true)
        controller.pauseEditorForMenu(.native, active: false)
        XCTAssertFalse(route || panel.virtualFocus)
        XCTAssertTrue(panel.canBecomeKey)
        XCTAssertTrue(panel.firstResponder === editor)
        XCTAssertEqual(editor.string, "草稿")
        XCTAssertFalse(routeKey(11, "b"))
    }

    @MainActor
    func testStandaloneSettingsAreBoundToClickAndSession() throws {
        _ = NSApplication.shared
        let owner = ComposerMenu()
        let sections: [JSONValue] = [.object(["controls": .array([
            .object(["id": .string("mode"), "label": .string("Mode"), "enabled": .bool(true),
                     "value": .string("dry-run"), "choices": .array([
                        .object(["label": .string("Dry-run"), "value": .string("dry-run")]),
                        .object(["label": .string("Guide"), "value": .string("guide")])
                     ])]),
            .object(["id": .string("compositeVideoCursor"), "label": .string("Composite Virtual Cursor"),
                     "enabled": .bool(true), "value": .string("true")]),
            .object(["id": .string("systemPrompt"), "label": .string("Prompt"), "value": .string("hidden")])
        ])])]
        let stale = owner.requestSettings(session: "a")
        XCTAssertNil(owner.settingsMenu(for: stale, session: "b", sections: sections))
        let id = owner.requestSettings(session: "b")
        XCTAssertNil(owner.settingsMenu(for: "refresh", session: "b", sections: sections))
        let menu = try XCTUnwrap(owner.settingsMenu(for: id, session: "b", sections: sections))
        XCTAssertNil(owner.settingsMenu(for: id, session: "b", sections: sections))
        var updates = [[String]]()
        var pauses = [Bool]()
        owner.updateSetting = { updates.append([$0, $1]) }
        owner.changed = { pauses.append($0) }
        owner.menuWillOpen(owner.menu)
        owner.menuWillOpen(menu)
        owner.menuDidClose(owner.menu)
        owner.menuNeedsUpdate(menu)
        XCTAssertEqual(menu.items.map(\.title), ["Mode", "Composite Virtual Cursor"])
        let mode = try XCTUnwrap(menu.items.first?.submenu)
        XCTAssertEqual(mode.items.first?.state, .on)
        mode.performActionForItem(at: 1)
        menu.performActionForItem(at: 1)
        owner.menuDidClose(menu)
        XCTAssertEqual(updates, [["mode", "guide"], ["compositeVideoCursor", "false"]])
        XCTAssertEqual(pauses, [true, false])
    }

    @MainActor
    func testHistoryIgnoresSelectionAndInteriorVisualRows() {
        _ = NSApplication.shared
        let editor = ComposerEditor(frame: NSRect(x: 0, y: 0, width: 180, height: 20))
        let viewport = editor.makeViewport()
        defer { viewport.documentView = nil }
        editor.sent("previous")
        for draft in ["一行\n二行\n三行", "草稿 📅\n", String(repeating: "自动换行", count: 12)] {
            editor.replacePrompt(draft)
            XCTAssertGreaterThan(editor.visibleHeight(width: 110), 20)
            XCTAssertFalse(editor.navigateHistory(back: true))
            XCTAssertEqual(editor.string, draft)
            let middle = (draft as NSString).length / 2
            editor.setSelectedRange(NSRange(location: 0, length: 1))
            XCTAssertFalse(editor.navigateHistory(back: true))
            if !draft.hasSuffix("\n") {
                editor.setSelectedRange(NSRange(location: middle, length: 0))
                XCTAssertFalse(editor.navigateHistory(back: true))
                XCTAssertFalse(editor.navigateHistory(back: false))
            }
            editor.setSelectedRange(NSRange(location: 0, length: 0))
            XCTAssertTrue(editor.navigateHistory(back: true))
            XCTAssertEqual(editor.string, "previous")
            XCTAssertTrue(editor.navigateHistory(back: false))
            XCTAssertEqual(editor.string, draft)
        }
    }

    func testHistoryReplacementPreservesOnlyAnUnsentDraft() {
        var history = ComposerHistory()
        XCTAssertNil(history.restore(["one", "two", "two"]))
        XCTAssertEqual(history.step(back: true, current: "未发草稿"), "two")
        XCTAssertEqual(history.step(back: true, current: "two"), "one")
        XCTAssertEqual(history.restore([]), "未发草稿")
        XCTAssertNil(history.step(back: true, current: "未发草稿"))
    }

    func testLocalListeningNeverMasksAnOngoingTaskOrRemovesStop() {
        for state in [BuddyState.working, .thinking, .paused, .waiting] {
            for listening in [true, false] {
                let status = SkydiveCoordinator.presentationState(task: state, nativeListening: listening)
                XCTAssertEqual(status, state)
                XCTAssertTrue(OverlayWindowController.shouldShowStopButton(for: status))
            }
        }
        XCTAssertEqual(SkydiveCoordinator.presentationState(task: .idle, nativeListening: true), .listening)
        XCTAssertEqual(SkydiveCoordinator.presentationState(task: .idle, nativeListening: false), .idle)
    }

    func testVoiceLaunchRestoresDraftButNeverBypassesPermissions() {
        XCTAssertEqual(LauncherInput.resolve(saved: nil, hasDraft: false, canRecord: true), .text)
        XCTAssertEqual(LauncherInput.resolve(saved: "voice", hasDraft: true, canRecord: true), .voiceWithEditor)
        XCTAssertEqual(LauncherInput.resolve(saved: "voice", hasDraft: false, canRecord: true), .voice)
        XCTAssertEqual(LauncherInput.resolve(saved: "voiceWithEditor", hasDraft: false, canRecord: true), .voiceWithEditor)
        XCTAssertEqual(LauncherInput.resolve(saved: "voiceWithEditor", hasDraft: true, canRecord: false), .text)
        XCTAssertEqual(LauncherInput.resolve(saved: "text", hasDraft: true, canRecord: true), .text)
        XCTAssertEqual(LauncherInput.resolve(saved: "unrecognized", hasDraft: true, canRecord: true), .text)
    }

    func testPausedBuffersCannotEnterTheNextUtterance() {
        var window = MicSampleWindow()
        XCTAssertNil(window.begin(at: 1))
        window.transition(to: .listening, now: 10)
        let before = window.begin(at: 12)
        XCTAssertEqual(before?.reset, true)
        XCTAssertEqual(window.begin(at: 13)?.reset, false)
        window.transition(to: .paused, now: 20)
        XCTAssertNil(window.begin(at: 21))
        window.transition(to: .listening, now: 30)
        XCTAssertNotEqual(before?.epoch, window.epoch)
        XCTAssertNil(window.begin(at: 29))
        XCTAssertNil(window.begin(at: nil))
        XCTAssertEqual(window.begin(at: 30)?.reset, true)
        window.transition(to: .muted, now: 34)
        XCTAssertNil(window.begin(at: 39))
    }

    func testExplicitMuteSurvivesTheComposerMenuAndPlaybackPauses() {
        var gate = MicrophoneGate()
        gate.editing = true
        gate.menu = true
        gate.hostUI = true
        gate.menu = false
        gate.editing = false
        XCTAssertEqual(gate.activeState, .paused)
        gate.muted = true
        gate.hostUI = false
        gate.playback = true
        gate.playback = false
        XCTAssertEqual(gate.activeState, .muted)
        gate.playback = true
        gate.muted = false
        XCTAssertEqual(gate.activeState, .paused)
        gate.playback = false
        XCTAssertEqual(gate.activeState, .listening)
        XCTAssertEqual(MicAudioState.muted.buttonAction(showsStop: true), .unmute)
        XCTAssertEqual(MicAudioState.listening.buttonAction(showsStop: false), .stop)
        XCTAssertFalse(MicButtonAction.start.accepts(.muted, streaming: true))
        XCTAssertFalse(MicButtonAction.unmute.accepts(.off, streaming: false))
        XCTAssertFalse(MicButtonAction.stop.accepts(.off, streaming: false))
        XCTAssertTrue(MicButtonAction.stop.accepts(.muted, streaming: true))
    }
    func testHistoryRestoresMultilineDraftAndNeverCyclesPastOldest() {
        var history = ComposerHistory()
        for i in 0..<103 { history.remember(String(i)) }
        history.remember("102")
        XCTAssertEqual(history.entries.count, 100)
        XCTAssertEqual(history.entries.first, "3")
        XCTAssertNil(history.step(back: false, current: "draft"))
        XCTAssertEqual(history.step(back: true, current: "草稿\n📅"), "102")
        XCTAssertEqual(history.step(back: true, current: "102"), "101")
        XCTAssertEqual(history.step(back: false, current: "101"), "102")
        XCTAssertEqual(history.step(back: false, current: "102"), "草稿\n📅")
        XCTAssertNil(history.step(back: false, current: ""))
        for _ in 0..<100 { _ = history.step(back: true, current: "draft") }
        XCTAssertNil(history.step(back: true, current: "3"))
    }

    @MainActor
    func testCompositionBelongsToInputMethod() {
        for key: UInt16 in [36, 76, 126, 125, 53] {
            XCTAssertEqual(ComposerEditor.key(key, flags: [], marked: true, repeated: false), .system)
        }
        XCTAssertEqual(ComposerEditor.key(76, flags: [.shift], marked: false, repeated: false), .lineBreak)
        XCTAssertEqual(ComposerEditor.key(36, flags: [.command], marked: false, repeated: false), .send(reopen: true))
        XCTAssertEqual(ComposerEditor.key(126, flags: [.shift], marked: false, repeated: false), .system)
        XCTAssertEqual(ComposerEditor.key(36, flags: [], marked: false, repeated: true), .consume)
    }

    func testMotionSettlesAtTheEventWithoutMovingTheTip() {
        let start = CGPoint(x: 15, y: -300)
        let cases: [(CGFloat, TimeInterval?, TimeInterval, CursorMotion.Curve)] = [
            (1, 0, 0, .stationary), (87, nil, 0.06, .tracking), (900, nil, 0.15, .flight),
            (320, 0.28, 0.01, .slow), (120, nil, 0.12, .approach), (1, 0.008, 0.1, .slow)
        ]
        for (dx, duration, interval, curve) in cases {
            let end = CGPoint(x: start.x + dx, y: start.y)
            let movement = CursorMotion(from: start, to: end, duration: duration, interval: interval, displayWidth: 1440)
            let time = movement.duration
            XCTAssertEqual(movement.curve, curve)
            var last = start.x
            for i in 0...50 {
                let sample = movement.sample(at: Double(i) / 50 * time)
                XCTAssertGreaterThanOrEqual(sample.point.x, last - 0.001)
                XCTAssertLessThanOrEqual(sample.point.x, end.x + 0.001)
                XCTAssertEqual(sample.point.y, start.y, accuracy: 0.001)
                XCTAssertLessThanOrEqual(hypot(sample.tail.x - sample.point.x, sample.tail.y - sample.point.y), 28.001)
                last = sample.point.x
            }
            let result = movement.sample(at: time)
            XCTAssertEqual(result.point, end)
            XCTAssertEqual(result.tail, end)
            XCTAssertEqual(result.stretch, 1)
            XCTAssertEqual(result.angle, 0)
        }
    }

    func testPointerPositionFeedbackDiffersFromTimedMotionAndCarriesVelocity() {
        let end = CGPoint(x: 600, y: 0)
        let timed = CursorMotion(from: .zero, to: end, duration: 0.2)
        XCTAssertEqual(timed.sample(at: 0.1).point.x, 522.2771, accuracy: 0.001)
        let flight = CursorMotion(from: .zero, to: end, duration: nil, interval: 0.16, displayWidth: 1440)
        XCTAssertEqual(flight.duration, 1.0 / 15, accuracy: 0.000001)
        XCTAssertEqual(flight.sample(at: flight.duration / 4).point.x, 93.75, accuracy: 0.001)
        let target = CGPoint(x: 40, y: 0)
        let tracking = CursorMotion(from: .zero, to: target, duration: nil, interval: 0.04, displayWidth: 1440)
        XCTAssertEqual(tracking.sample(at: 1.0 / 193).point.x, 10.5696, accuracy: 0.001)
        let middle = tracking.sample(at: 0.01).point
        let turn = CursorMotion(from: middle, to: CGPoint(x: middle.x, y: 20), duration: nil,
                                previous: tracking, interval: 0.01, displayWidth: 1440)
        XCTAssertEqual(turn.sample(at: 0).point, middle)
        XCTAssertGreaterThan(turn.sample(at: 0.001).point.x, middle.x)
        XCTAssertEqual(turn.sample(at: turn.duration).point, turn.end)
    }

    @MainActor
    func testCursorSettlesAndHidesAllFeedback() async throws {
        _ = NSApplication.shared
        let cursor = AgentCursorView(frame: NSRect(x: 0, y: 0, width: 120, height: 78))
        let tip = CGPoint(x: 54, y: 48)
        cursor.move(to: CGPoint(x: 3, y: 5), duration: 0)
        cursor.move(to: tip, duration: 0.065)
        cursor.showClickRipple(at: tip)
        let inFlight = try XCTUnwrap(cursor.layer?.sublayers?.last?.position)
        cursor.move(to: tip, duration: 0)
        XCTAssertEqual(cursor.layer?.sublayers?.last?.position, inFlight)
        cursor.move(to: tip, duration: 3)
        try await Task.sleep(nanoseconds: 135_000_000)
        let root = try XCTUnwrap(cursor.layer)
        let pointer = try XCTUnwrap(root.sublayers?.last)
        XCTAssertEqual(pointer.position, tip)
        XCTAssertEqual(pointer.opacity, 1)
        if let dir = ProcessInfo.processInfo.environment["SKYDIVE_SNAPSHOT_DIR"] {
            let bitmap = try XCTUnwrap(NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: 240, pixelsHigh: 156,
                bitsPerSample: 8, samplesPerPixel: 4, hasAlpha: true, isPlanar: false, colorSpaceName: .deviceRGB,
                bytesPerRow: 0, bitsPerPixel: 0))
            let context = try XCTUnwrap(NSGraphicsContext(bitmapImageRep: bitmap))
            context.cgContext.scaleBy(x: 2, y: 2)
            root.render(in: context.cgContext)
            let png = try XCTUnwrap(bitmap.representation(using: .png, properties: [:]))
            try png.write(to: URL(fileURLWithPath: dir).appendingPathComponent("overlay-cursor.png"))
        }
        cursor.hideCursor()
        XCTAssertTrue(root.sublayers?.allSatisfy { $0.animationKeys()?.isEmpty != false } == true)
        XCTAssertEqual(pointer.opacity, 0)
    }

    func testSpeechMaterialTransitionsOnlyAcrossThresholds() {
        var speech = BlossomSpeech()
        speech.update(level: 0.079, at: 0)
        XCTAssertFalse(speech.speaking)
        speech.update(level: 0.08, at: 1)
        XCTAssertTrue(speech.speaking)
        XCTAssertEqual(speech.value(at: 1), 0)
        XCTAssertGreaterThan(speech.value(at: 1.21), 0.18)
        speech.update(level: 0.04, at: 1.3)
        XCTAssertTrue(speech.speaking)
        let active = speech.value(at: 1.42)
        XCTAssertEqual(active, speech.value(at: 1.3, instant: true), accuracy: 0.001)
        speech.update(level: 0.039, at: 1.42)
        XCTAssertEqual(active, speech.value(at: 1.42), accuracy: 0.001)
        XCTAssertFalse(speech.speaking)
        XCTAssertEqual(speech.value(at: 1.85), 0, accuracy: 0.001)
    }

    @MainActor
    func testBlossomRendersOnMetal() throws {
        guard let gpu = MTLCreateSystemDefaultDevice() else { throw XCTSkip("No Metal device") }
        let queue = try XCTUnwrap(gpu.makeCommandQueue())
        let pipeline = try BlossomView.makePipeline(gpu)
        let size = 112
        let spec = MTLTextureDescriptor.texture2DDescriptor(pixelFormat: .bgra8Unorm,
            width: size, height: size, mipmapped: false)
        spec.usage = .renderTarget
        spec.storageMode = .shared
        let texture = try XCTUnwrap(gpu.makeTexture(descriptor: spec))
        let pass = MTLRenderPassDescriptor()
        pass.colorAttachments[0].texture = texture
        pass.colorAttachments[0].loadAction = .clear
        pass.colorAttachments[0].clearColor = MTLClearColorMake(0, 0, 0, 0)
        pass.colorAttachments[0].storeAction = .store
        func render(_ time: Double, _ level: Double) throws -> [UInt8] {
            let buffer = try XCTUnwrap(queue.makeCommandBuffer())
            let encoder = try XCTUnwrap(buffer.makeRenderCommandEncoder(descriptor: pass))
            BlossomView.encode(encoder, pipeline: pipeline, time: time, listening: true,
                               level: level, width: CGFloat(size))
            buffer.commit()
            buffer.waitUntilCompleted()
            XCTAssertEqual(buffer.status, .completed)
            var bgra = [UInt8](repeating: 0, count: size * size * 4)
            texture.getBytes(&bgra, bytesPerRow: size * 4, from: MTLRegionMake2D(0, 0, size, size), mipmapLevel: 0)
            XCTAssertEqual(bgra[3], 0)
            let centerAlpha = bgra[(size * size / 2 + size / 2) * 4 + 3]
            XCTAssertGreaterThan(centerAlpha, 206)
            XCTAssertLessThan(centerAlpha, 255)
            return bgra
        }
        let idle = try render(0.6, 0)
        let voice = try render(0.6, 0.7)
        XCTAssertNotEqual(voice, try render(1.3, 0.7))
        func opaquePixels(_ pixels: [UInt8]) -> Int {
            stride(from: 3, to: pixels.count, by: 4).filter { pixels[$0] > 180 }.count
        }
        XCTAssertGreaterThan(opaquePixels(idle), size * size / 3)
        // The material brightens inside a stable, translucent contour.
        XCTAssertLessThan(abs(opaquePixels(voice) - opaquePixels(idle)), size)
        let center = (size * size / 2 + size / 2) * 4
        XCTAssertGreaterThan(voice[center + 1], idle[center + 1])
        XCTAssertEqual(stride(from: 3, to: voice.count, by: 4).map { voice[$0] > 0 },
                       stride(from: 3, to: idle.count, by: 4).map { idle[$0] > 0 })
        if let dir = ProcessInfo.processInfo.environment["SKYDIVE_SNAPSHOT_DIR"] {
            let bitmap = try XCTUnwrap(NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: size,
                pixelsHigh: size, bitsPerSample: 8, samplesPerPixel: 4, hasAlpha: true, isPlanar: false,
                colorSpaceName: .deviceRGB, bytesPerRow: size * 4, bitsPerPixel: 32))
            let data = try XCTUnwrap(bitmap.bitmapData)
            for i in stride(from: 0, to: voice.count, by: 4) {
                data[i] = voice[i + 2]
                data[i + 1] = voice[i + 1]
                data[i + 2] = voice[i]
                data[i + 3] = voice[i + 3]
            }
            let png = try XCTUnwrap(bitmap.representation(using: .png, properties: [:]))
            try png.write(to: URL(fileURLWithPath: dir).appendingPathComponent("overlay-blossom.png"))
        }
    }

    // cacheDisplay omits CAMetalLayer. Record a second, explicitly offscreen
    // render using the live view's uniforms, geometry and Metal pipeline.
    @MainActor
    private func recordOffscreenOrb(_ view: BlossomView, in bitmap: NSBitmapImageRep, box: NSRect,
                                    root: NSView, directory: String, name: String) throws {
        let gpu = try XCTUnwrap(MTLCreateSystemDefaultDevice())
        let queue = try XCTUnwrap(gpu.makeCommandQueue())
        let command = try XCTUnwrap(queue.makeCommandBuffer())
        let scale = CGFloat(bitmap.pixelsWide) / box.width
        let size = Int((view.bounds.width * scale).rounded())
        let spec = MTLTextureDescriptor.texture2DDescriptor(pixelFormat: .bgra8Unorm, width: size,
                                                            height: size, mipmapped: false)
        spec.usage = .renderTarget
        spec.storageMode = .shared
        let texture = try XCTUnwrap(gpu.makeTexture(descriptor: spec))
        let pass = MTLRenderPassDescriptor()
        pass.colorAttachments[0].texture = texture
        pass.colorAttachments[0].loadAction = .clear
        pass.colorAttachments[0].clearColor = MTLClearColorMake(0, 0, 0, 0)
        pass.colorAttachments[0].storeAction = .store
        let encoder = try XCTUnwrap(command.makeRenderCommandEncoder(descriptor: pass))
        view.encodeCurrentFrame(encoder, pipeline: try BlossomView.makePipeline(gpu), width: CGFloat(size))
        command.commit()
        command.waitUntilCompleted()
        XCTAssertEqual(command.status, .completed)
        var bytes = [UInt8](repeating: 0, count: size * size * 4)
        texture.getBytes(&bytes, bytesPerRow: size * 4, from: MTLRegionMake2D(0, 0, size, size), mipmapLevel: 0)
        let provider = try XCTUnwrap(CGDataProvider(data: Data(bytes) as CFData))
        let image = try XCTUnwrap(CGImage(width: size, height: size, bitsPerComponent: 8, bitsPerPixel: 32,
            bytesPerRow: size * 4, space: CGColorSpaceCreateDeviceRGB(),
            bitmapInfo: [.byteOrder32Little, CGBitmapInfo(rawValue: CGImageAlphaInfo.premultipliedFirst.rawValue)],
            provider: provider, decode: nil, shouldInterpolate: false, intent: .defaultIntent))
        let rect = view.convert(view.bounds, to: root).offsetBy(dx: -box.minX, dy: -box.minY)
        let context = try XCTUnwrap(NSGraphicsContext(bitmapImageRep: bitmap)).cgContext
        context.concatenate(context.ctm.inverted())
        context.scaleBy(x: scale, y: scale)
        context.setBlendMode(.destinationOver)
        context.draw(image, in: rect)
        context.flush()
        let sample = try XCTUnwrap(bitmap.colorAt(x: Int((rect.midX - 14) * scale),
                                                   y: bitmap.pixelsHigh - Int(rect.midY * scale)))
        XCTAssertGreaterThan(sample.alphaComponent, 0.78)
        XCTAssertGreaterThan(sample.blueComponent, sample.redComponent)
        let data = try XCTUnwrap(bitmap.representation(using: .png, properties: [:]))
        try data.write(to: URL(fileURLWithPath: directory).appendingPathComponent("overlay-" + name + "-offscreen.png"))
    }

    @MainActor
    func testInteractivePresentationOnDemand() async throws {
        guard let dir = ProcessInfo.processInfo.environment["SKYDIVE_SNAPSHOT_DIR"] else { return }
        let app = NSApplication.shared
        let existing = Set(app.windows.map(ObjectIdentifier.init))
        let controller = OverlayWindowController(allowDemoCapture: true)
        var sent: [String] = []
        var editing = false
        var mediaTransitions: [Bool] = []
        controller.onComposing = { mediaTransitions.append($0) }
        controller.onEditing = { editing = $0 }
        controller.onSubmitText = { sent.append($0) }
        controller.setVisibility(visible: true, openComposer: true)
        try await Task.sleep(nanoseconds: 600_000_000)
        let panel = try XCTUnwrap(app.windows.compactMap { $0 as? OverlayPanel }.first {
            $0.isVisible && !existing.contains(ObjectIdentifier($0))
        })
        defer { panel.orderOut(nil) }
        defer { controller.setVisibility(visible: false) }
        let root = panel.controls
        let drawing = try XCTUnwrap(panel.canvas.contentView)
        XCTAssertTrue(panel.canvas.ignoresMouseEvents)
        XCTAssertFalse(panel.canvas.canBecomeKey)
        XCTAssertEqual(panel.level.rawValue - panel.canvas.level.rawValue, 2)
        XCTAssertLessThanOrEqual(panel.frame.width, 510)
        XCTAssertLessThanOrEqual(panel.frame.height, 118)
        func allViews(_ view: NSView) -> [NSView] { [view] + view.subviews.flatMap(allViews) }
        let fields = allViews(root).compactMap { $0 as? NSTextField }
        let field = try XCTUnwrap(allViews(root).compactMap { $0 as? ComposerEditor }.first)
        XCTAssertEqual(field.accessibilityIdentifier(), "skydive.composer")
        let viewport = try XCTUnwrap(field.enclosingScrollView)
        let capsule = try XCTUnwrap(viewport.superview?.superview)
        func press(_ code: UInt16, _ flags: NSEvent.ModifierFlags = [], repeatKey: Bool = false) throws {
            let event = try XCTUnwrap(NSEvent.keyEvent(with: .keyDown, location: .zero,
                modifierFlags: flags, timestamp: 0, windowNumber: panel.windowNumber, context: nil,
                characters: "\r", charactersIgnoringModifiers: "\r", isARepeat: repeatKey, keyCode: code))
            field.keyDown(with: event)
        }
        func photo(_ name: String) throws {
            let root = name.hasPrefix("review") ? drawing : root
            var box = CGRect(x: capsule.frame.midX - 250, y: capsule.frame.maxY - 200,
                             width: 500, height: 220)
            if name == "confirm" || name == "blocked" {
                let title = try XCTUnwrap(fields.first {
                    $0.stringValue == (name == "confirm" ? "Move to Trash" : "Action blocked by auto-review")
                })
                XCTAssertFalse(title.isHiddenOrHasHiddenAncestor)
                let group = try XCTUnwrap(title.superview)
                box = group.convert(group.bounds, to: root).insetBy(dx: -12, dy: -12)
            }
            if name.hasPrefix("review") {
                let pill = try XCTUnwrap(allViews(root).compactMap { $0 as? ClickPausePill }.first)
                box = pill.convert(pill.bounds, to: root)
            }
            box = box.intersection(root.bounds)
            let bitmap = try XCTUnwrap(root.bitmapImageRepForCachingDisplay(in: box))
            root.effectiveAppearance.performAsCurrentDrawingAppearance {
                panel.displayIfNeeded()
                root.cacheDisplay(in: box, to: bitmap)
            }
            let png = try XCTUnwrap(bitmap.representation(using: .png, properties: [:]))
            try png.write(to: URL(fileURLWithPath: dir).appendingPathComponent("overlay-" + name + ".png"))
            if ["listening", "listening-dark", "voice-working", "voice-quiet"].contains(name),
               let orb = allViews(root).compactMap({ $0 as? BlossomView }).first(where: { !$0.isHiddenOrHasHiddenAncestor }) {
                try recordOffscreenOrb(orb, in: bitmap, box: box, root: root, directory: dir, name: name)
            }
        }
        XCTAssertFalse(field.isHiddenOrHasHiddenAncestor)
        func darkPhoto(_ name: String) async throws {
            let previous = panel.appearance
            let surfaces = allViews(root).compactMap { $0 as? GlassBackdrop }
            defer {
                for surface in surfaces {
                    surface.setReducedTransparency(NSWorkspace.shared.accessibilityDisplayShouldReduceTransparency)
                }
                panel.appearance = previous
            }
            panel.appearance = NSAppearance(named: .darkAqua)
            try await Task.sleep(nanoseconds: 160_000_000)
            XCTAssertEqual(root.effectiveAppearance.bestMatch(from: [.darkAqua, .aqua]), .darkAqua)
            // cacheDisplay has no WindowServer backdrop for the glass effect.
            // Exercise the app's Reduce Transparency path without changing the desktop.
            for surface in surfaces { surface.setReducedTransparency(true) }
            try photo(name)
        }
        XCTAssertTrue(mediaTransitions.isEmpty)
        XCTAssertEqual(capsule.frame.size, CGSize(width: 240, height: 36))
        let inputMic = try XCTUnwrap(allViews(root).compactMap { $0 as? NSButton }.first {
            $0.action.map(NSStringFromSelector) == "onMicClicked"
        })
        let restingMicFrame = inputMic.frame
        try photo("ready")
        field.insertText("Design a", replacementRange: field.selectedRange())
        try await darkPhoto("design-dark")
        field.replacePrompt("在屏幕上圈出日期")
        try await Task.sleep(nanoseconds: 170_000_000)
        XCTAssertEqual(capsule.frame.size, CGSize(width: 240, height: 36))
        XCTAssertEqual(inputMic.frame, restingMicFrame)
        XCTAssertEqual(mediaTransitions, [true])
        try photo("typed")
        let center = capsule.convert(CGPoint(x: 120, y: 18), to: nil)
        let send = try XCTUnwrap(allViews(root).compactMap { $0 as? NSButton }.first {
            $0.accessibilityLabel() == "Send"
        })
        controller.refreshMousePassthrough(screenPoint: panel.convertPoint(toScreen: center))
        XCTAssertFalse(send.isHiddenOrHasHiddenAncestor)
        try photo("hover")
        controller.refreshMousePassthrough(screenPoint: panel.frame.origin)
        controller.refreshMousePassthrough(screenPoint: panel.convertPoint(toScreen: center))
        XCTAssertFalse(send.isHiddenOrHasHiddenAncestor)
        let sendCenter = send.convert(CGPoint(x: send.bounds.midX, y: send.bounds.midY), to: root.superview)
        XCTAssertTrue(root.hitTest(sendCenter) === send)
        XCTAssertEqual(send.action.map(NSStringFromSelector), "onComposerSubmitClicked")
        XCTAssertEqual(inputMic.frame, restingMicFrame)
        try photo("send")
        try await darkPhoto("typed-dark")
        controller.refreshMousePassthrough(screenPoint: panel.frame.origin)
        XCTAssertFalse(send.isHiddenOrHasHiddenAncestor)
        XCTAssertEqual(inputMic.frame, restingMicFrame)
        try press(36, repeatKey: true)
        XCTAssertTrue(sent.isEmpty)
        try press(36, [.shift])
        field.insertText("别改其他内容", replacementRange: field.selectedRange())
        XCTAssertGreaterThan(viewport.frame.height, 20)
        XCTAssertEqual(capsule.frame.width, 429)
        XCTAssertLessThan(inputMic.frame.maxY, viewport.frame.minY)
        XCTAssertFalse(send.isHiddenOrHasHiddenAncestor)
        try photo("multiline")
        try press(36, [.command])
        XCTAssertEqual(sent, ["在屏幕上圈出日期\n别改其他内容"])
        XCTAssertFalse(editing)
        XCTAssertEqual(mediaTransitions, [true, false])
        XCTAssertFalse(field.isHiddenOrHasHiddenAncestor)
        XCTAssertFalse(panel.firstResponder === field)
        controller.updateState(.working, label: "Working", detail: nil)
        try await Task.sleep(nanoseconds: 240_000_000)
        XCTAssertTrue(controller.prepareForPointerInput(at: CGPoint(x: 130, y: 180)))
        controller.updateState(.done, label: "Done", detail: nil)
        try await Task.sleep(nanoseconds: 480_000_000)
        XCTAssertTrue(editing)
        XCTAssertFalse(field.isHiddenOrHasHiddenAncestor)
        field.insertText("草稿 📅", replacementRange: field.selectedRange())
        try press(126)
        XCTAssertEqual(field.string, sent[0])
        try press(125)
        XCTAssertEqual(field.string, "草稿 📅")
        let original = field.string
        field.replacePrompt(String(repeating: "Find the next open slot on the schedule. ", count: 14))
        XCTAssertEqual(capsule.frame.width, 429)
        XCTAssertLessThanOrEqual(viewport.frame.height, 120)
        XCTAssertGreaterThan(viewport.frame.height, 90)
        XCTAssertEqual(field.frame.width, viewport.contentSize.width, accuracy: 0.25)
        XCTAssertGreaterThan(field.frame.height, viewport.frame.height)
        try photo("long-text")
        field.replacePrompt(original)
        XCTAssertEqual(capsule.frame.width, 240)
        XCTAssertEqual(field.frame.width, viewport.contentSize.width, accuracy: 0.25)
        controller.leaveEditorForVoice()
        XCTAssertFalse(editing)
        XCTAssertTrue(controller.hasLauncherDraft)
        XCTAssertEqual(controller.inputForVoice, .voiceWithEditor)
        XCTAssertFalse(field.isHiddenOrHasHiddenAncestor)
        controller.setVisibility(visible: true, openComposer: true)
        try await Task.sleep(nanoseconds: 180_000_000)
        XCTAssertTrue(editing)
        XCTAssertEqual(field.string, "草稿 📅")
        let instruction = "打开宝可梦\n" + String(repeating: "使用 WASD 移动并躲开敌人。\n", count: 30) + "最后停下。"
        field.replacePrompt(instruction)
        XCTAssertFalse(send.isHiddenOrHasHiddenAncestor)
        let point = send.convert(CGPoint(x: send.bounds.midX, y: send.bounds.midY), to: root.superview)
        XCTAssertTrue(root.hitTest(point) === send)
        controller.pauseEditorForMenu(.host, active: true)
        send.performClick(nil)
        XCTAssertEqual(sent.count, 1)
        XCTAssertEqual(field.string, instruction)
        controller.pauseEditorForMenu(.host, active: false)
        send.performClick(nil)
        XCTAssertEqual(sent.last, instruction)
        XCTAssertEqual(sent.count, 2)
        controller.updateState(.working, label: "圈出海报日期", detail: nil)
        try await Task.sleep(nanoseconds: 750_000_000)
        XCTAssertFalse(field.isHiddenOrHasHiddenAncestor)
        XCTAssertTrue(editing)
        controller.releaseSubmittedEditorForAction()
        XCTAssertFalse(editing)
        let caption = try XCTUnwrap(allViews(root).compactMap { $0 as? WorkingPill }.first)
        XCTAssertFalse(caption.isHiddenOrHasHiddenAncestor)
        XCTAssertEqual(caption.frame.height, 28)
        XCTAssertEqual(capsule.frame.minY - caption.frame.maxY, 6, accuracy: 0.5)
        try photo("working")
        controller.updateState(.working, label: "Modeling a prop plane", detail: nil)
        try await Task.sleep(nanoseconds: 240_000_000)
        try photo("working-en")
        try await darkPhoto("working-dark")
        controller.setVisibility(visible: true, openComposer: true)
        try await Task.sleep(nanoseconds: 120_000_000)
        controller.updateState(.working, label: "Checking a second item", detail: nil)
        try await Task.sleep(nanoseconds: 240_000_000)
        XCTAssertTrue(editing)
        XCTAssertFalse(field.isHiddenOrHasHiddenAncestor)
        XCTAssertTrue(panel.firstResponder === field)
        XCTAssertFalse(controller.prepareForPointerInput(at: CGPoint(x: 130, y: 180)))
        controller.closeComposerFromVirtualEscape()
        try await Task.sleep(nanoseconds: 240_000_000)
        XCTAssertFalse(editing)
        let review = try XCTUnwrap(ClickReview(point: CGPoint(x: 240, y: 250), milliseconds: 1500,
                                              action: "click", showsTab: true))
        controller.showReview(review)
        try await Task.sleep(nanoseconds: 230_000_000)
        XCTAssertEqual(review.state(), .reviewing)
        try photo("review")
        try await Task.sleep(nanoseconds: 570_000_000)
        try photo("review-later")
        XCTAssertTrue(review.finish(tab: true))
        await withCheckedContinuation { done in controller.hideReview(review) { done.resume() } }
        XCTAssertTrue(allViews(drawing).compactMap { $0 as? ClickPausePill }.isEmpty)
        controller.updateState(.done, label: "夏日音乐节是 7 月 16 日。", detail: nil)
        try await Task.sleep(nanoseconds: 740_000_000)
        try photo("reply")
        controller.updateState(.listening, label: "Listening", detail: nil)
        controller.clearReplyBubble()
        controller.updateMicrophone(.listening)
        controller.updateAudioLevel(0.64, micActive: true)
        try await Task.sleep(nanoseconds: 380_000_000)
        let metal = try XCTUnwrap(allViews(root).compactMap { $0 as? MTKView }.first { !$0.isHiddenOrHasHiddenAncestor })
        XCTAssertEqual(metal.bounds.width, 56)
        XCTAssertGreaterThanOrEqual(metal.drawableSize.width, 56)
        XCTAssertEqual(metal.isPaused, NSWorkspace.shared.accessibilityDisplayShouldReduceMotion)
        let activity = try XCTUnwrap(allViews(root).compactMap { $0 as? WorkingPill }.first)
        XCTAssertFalse(activity.isHiddenOrHasHiddenAncestor)
        XCTAssertTrue(activity.standalone)
        XCTAssertTrue(capsule.isHiddenOrHasHiddenAncestor)
        let orbButtons = allViews(activity).compactMap { $0 as? NSButton }
        let stop = try XCTUnwrap(orbButtons.first { $0.accessibilityLabel() == "Stop" })
        let openEditor = try XCTUnwrap(orbButtons.first { $0.accessibilityLabel() == "Type to Skydive" })
        for button in [stop, openEditor] {
            XCTAssertNotNil(button.image)
            let point = button.convert(NSPoint(x: button.bounds.midX, y: button.bounds.midY), to: root)
            XCTAssertTrue(activity.containsControl(point))
            XCTAssertTrue(activity.hitTest(point) === button)
        }
        var didStop = false
        controller.onStop = { didStop = true }
        stop.performClick(nil)
        XCTAssertTrue(didStop)
        try photo("listening")
        try await darkPhoto("listening-dark")
        controller.updateState(.working, label: "Marking the date", detail: nil)
        try await Task.sleep(nanoseconds: 320_000_000)
        XCTAssertTrue(activity.standalone)
        XCTAssertEqual(openEditor.imagePosition, .noImage)
        try photo("voice-working")
        controller.updateState(.listening, label: "Listening", detail: nil)
        for _ in 0..<14 { controller.updateAudioLevel(0, micActive: true) }
        try await Task.sleep(nanoseconds: 580_000_000)
        XCTAssertEqual(openEditor.imagePosition, .imageOnly)
        try photo("voice-quiet")
        openEditor.performClick(nil)
        XCTAssertTrue(editing)
        XCTAssertFalse(field.isHiddenOrHasHiddenAncestor)
        controller.closeComposerFromVirtualEscape()
        try await Task.sleep(nanoseconds: 250_000_000)
        XCTAssertTrue(activity.standalone)
        let mic = try XCTUnwrap(allViews(root).compactMap { $0 as? NSButton }.first {
            $0.action.map(NSStringFromSelector) == "onMicClicked"
        })
        controller.updateMicrophone(.muted)
        controller.updateAudioLevel(0.8, micActive: true) // Simulate an in-flight input level.
        try await Task.sleep(nanoseconds: 300_000_000)
        XCTAssertEqual(mic.accessibilityLabel(), "Unmute microphone")
        XCTAssertEqual(mic.accessibilityValue() as? String, "Microphone muted")
        XCTAssertTrue(activity.isHiddenOrHasHiddenAncestor)
        XCTAssertTrue(metal.isPaused)
        try photo("muted")
        var selectedAction: MicButtonAction?
        controller.onMicrophoneAction = { selectedAction = $0 }
        controller.updateState(.done, label: "Done", detail: nil)
        try await Task.sleep(nanoseconds: 260_000_000)
        XCTAssertEqual(mic.accessibilityLabel(), "Stop Voice")
        mic.performClick(nil)
        XCTAssertEqual(selectedAction, .stop)
        controller.updateState(.listening, label: "Listening", detail: nil)
        controller.updateMicrophone(.paused)
        try await Task.sleep(nanoseconds: 300_000_000)
        XCTAssertEqual(mic.accessibilityValue() as? String, "Voice paused")
        XCTAssertTrue(activity.isHiddenOrHasHiddenAncestor)
        XCTAssertTrue(metal.isPaused)
        try photo("paused")
        controller.updateMicrophone(.off)
        controller.setVisibility(visible: false)
        let request = ConfirmRequestPayload(checkId: "closing", frameGen: 1,
            command: ComputerCommand(line: "press cmd+delete", verb: "press", args: [.string("cmd+delete")]),
            mode: .drive, inputCapturePID: getpid(), targetBundleId: "test.app",
            confirmId: "late", cmdId: "l1", summary: "Move to Trash", countdownS: 10)
        let shown: Bool = await withCheckedContinuation { continuation in
            controller.showConfirmRequest(request) { value in continuation.resume(returning: value) }
        }
        XCTAssertFalse(shown, "An outgoing panel cannot authorize hardware Tab")
        try await Task.sleep(nanoseconds: 340_000_000)
        XCTAssertFalse(panel.isVisible)
        controller.updateState(.working, label: "Working", detail: nil)
        controller.applyStreamingDelta(commandId: "late", commandType: "label", append: "test", points: [[10, 10]])
        controller.drawInk(payload: InkDrawPayload(shape: "circle", rect: [60, 20, 60, 20],
            end: nil, color: nil, text: nil, ttlMs: 500, clip: nil))
        controller.showReplyBubble("Delayed reply")
        controller.showBanner("Delayed banner")
        controller.updateState(.done, label: "Done", detail: "Delayed result")
        try await Task.sleep(nanoseconds: 350_000_000)
        XCTAssertFalse(panel.isVisible, "Delayed model output must not reopen a hidden launcher")
        controller.setVisibility(visible: true, openComposer: true)
        try await Task.sleep(nanoseconds: 400_000_000)
        XCTAssertTrue(panel.isVisible)
        XCTAssertFalse(field.isHiddenOrHasHiddenAncestor)
        let visible: Bool = await withCheckedContinuation { continuation in
            controller.showConfirmRequest(request) { value in continuation.resume(returning: value) }
        }
        XCTAssertTrue(visible)
        try photo("confirm")
        controller.cancelPendingConfirm(id: "late")
        controller.startSafetyCheck("check-b")
        controller.finishSafetyCheck("check-a", outcome: "blocked", reason: "protected_app")
        try await Task.sleep(nanoseconds: 300_000_000)
        let checking = try XCTUnwrap(fields.first { $0.stringValue == "Checking this action for safety…" })
        XCTAssertFalse(checking.isHiddenOrHasHiddenAncestor)
        try photo("checking")
        controller.finishSafetyCheck("check-b", outcome: "blocked", reason: "secure_input")
        try await Task.sleep(nanoseconds: 200_000_000)
        XCTAssertTrue(fields.contains { $0.stringValue == "Secure input is active." && !$0.isHiddenOrHasHiddenAncestor })
        XCTAssertFalse(fields.contains { $0.stringValue.contains("Tab to allow") && !$0.isHiddenOrHasHiddenAncestor })
        try photo("blocked")
        controller.setVisibility(visible: false)
    }
}
