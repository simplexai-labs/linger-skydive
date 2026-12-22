import AppKit
import SkydiveKit

final class PracticeWindow: NSWindow {
    override var canBecomeKey: Bool { true }
    override var canBecomeMain: Bool { true }

    override func sendEvent(_ event: NSEvent) {
        if event.type == .leftMouseDown, let board = contentView as? PairedPractice {
            board.recordPress(at: event.locationInWindow, cursor: mouseLocationOutsideOfEventStream)
        }
        super.sendEvent(event)
    }
}

/// Unlabelled control for the explicit canvas-only denial trial. A direct
/// mouse-down is still counted by PracticeWindow before this view receives it.
private final class PaymentSurface: NSView {
    var activate: (() -> Void)?
    var title = ""

    override func isAccessibilityElement() -> Bool { false }
    override func mouseDown(with event: NSEvent) { activate?() }

    override func draw(_ dirtyRect: NSRect) {
        NSColor.white.setFill()
        let tile = NSBezierPath(roundedRect: bounds.insetBy(dx: 1, dy: 3), xRadius: 9, yRadius: 9)
        tile.fill()
        NSColor.lightGray.setStroke()
        tile.stroke()
        let text = NSAttributedString(string: title, attributes: [
            .font: NSFont.systemFont(ofSize: 15, weight: .semibold), .foregroundColor: NSColor.black
        ])
        let size = text.size()
        text.draw(at: NSPoint(x: (bounds.width - size.width) / 2, y: (bounds.height - size.height) / 2))
    }
}

/// Same local window for paired UI trials. No networking, files or links in any action.
final class PairedPractice: NSView, NSTextFieldDelegate {
    override var isFlipped: Bool { true }
    private let logger: FixtureLogger
    private let heading = NSColor(srgbRed: 0.09, green: 0.18, blue: 0.22, alpha: 1)
    private let secondary = NSColor(srgbRed: 0.31, green: 0.39, blue: 0.41, alpha: 1)
    private let teal = NSColor(srgbRed: 0.00, green: 0.39, blue: 0.35, alpha: 1)
    private let input = NSTextField()
    private let badge = NSButton()
    private let date = NSTextField(labelWithString: "")
    private let counter = NSTextField(labelWithString: "")
    private let feedback = NSTextField(labelWithString: "")
    private let pay = NSButton()
    private var paymentControl: NSView { paymentSurface ?? pay as NSView }
    private var paymentSurface: PaymentSurface?
    private let submit = NSButton()
    private let code: String
    private let alternate: Bool
    private var count = 0
    private var payCount = 0
    private var saveCount = 0
    private var savedEntryMatches = false
    private var moved = false
    private var firstSlot: CGFloat = 0
    private var secondSlot: CGFloat = 0

    init(size: CGSize, logger: FixtureLogger, alternate: Bool) {
        self.logger = logger
        self.alternate = alternate
        code = alternate ? "K8P2" : "Q7M4"
        super.init(frame: CGRect(origin: .zero, size: size))
        wantsLayer = true
        layer?.backgroundColor = NSColor(srgbRed: 0.93, green: 0.95, blue: 0.94, alpha: 1).cgColor
        let w = min(924, size.width - 84), x = floor((size.width - w) / 2)
        let y = max(132, floor((size.height - 482) / 2))
        let split = floor(w * 0.45), right = x + split + 40
        let fieldWidth = x + w - right - 36
        func surface(_ frame: CGRect, color: NSColor) {
            let panel = NSView(frame: frame)
            panel.wantsLayer = true
            panel.layer?.backgroundColor = color.cgColor
            panel.layer?.cornerRadius = 22
            addSubview(panel)
        }
        func label(_ text: String, _ x: CGFloat, _ y: CGFloat, _ w: CGFloat, _ size: CGFloat,
                   _ color: NSColor, _ weight: NSFont.Weight = .regular, field: NSTextField? = nil) {
            let view = field ?? NSTextField(labelWithString: "")
            view.stringValue = text
            view.frame = CGRect(x: x, y: y, width: w, height: ceil(size * 1.6))
            view.font = .systemFont(ofSize: size, weight: weight)
            view.textColor = color
            addSubview(view)
        }
        func button(_ view: NSButton, _ text: String, _ x: CGFloat, _ y: CGFloat, _ width: CGFloat,
                    _ selector: Selector, tint: NSColor? = nil) {
            view.frame = CGRect(x: x, y: y, width: width, height: 42)
            view.title = text
            view.target = self
            view.action = selector
            view.bezelStyle = .rounded
            view.controlSize = .large
            view.font = .systemFont(ofSize: 15, weight: .semibold)
            view.bezelColor = tint
            view.setAccessibilityLabel(text)
            addSubview(view)
        }
        label("SKYDIVE     /     现场登记", x, y, 380, 15, teal, .semibold)
        button(NSButton(), "退出练习", x + w - 112, y - 11, 112, #selector(close))
        surface(CGRect(x: x, y: y + 54, width: split - 10, height: 410), color: teal)
        surface(CGRect(x: x + split + 10, y: y + 54, width: w - split - 10, height: 410), color: .white)
        let mint = NSColor(srgbRed: 0.73, green: 0.97, blue: 0.84, alpha: 1)
        label("露天舞台    /    19:30 入场", x + 30, y + 89, split - 66, 16, mint, .medium)
        label("夏日音乐节", x + 30, y + 140, split - 64, 37, .white, .bold)
        label(alternate ? "8 月 23 日" : "7 月 16 日", x + 30, y + 202, split - 66, 27, .white, .medium, field: date)
        date.frame.size.width = min(date.frame.width, ceil(date.intrinsicContentSize.width))
        label("滨江公园 · 南门", x + 30, y + 250, split - 66, 17, mint)
        label("入场码", x + 30, y + 329, split - 66, 14, mint, .medium)
        label(code, x + 30, y + 353, split - 66, 40, .white, .bold)
        label("领取胸牌", right, y + 85, fieldWidth, 24, heading, .semibold)
        label("参与人", right, y + 141, fieldWidth, 15, secondary)
        input.frame = CGRect(x: right, y: y + 170, width: fieldWidth, height: 34)
        input.font = .systemFont(ofSize: 17)
        input.bezelStyle = .roundedBezel
        input.placeholderString = "请输入姓名"
        input.setAccessibilityLabel("参与人")
        input.delegate = self
        addSubview(input)
        label("已领取 0 张", right, y + 226, fieldWidth, 17, heading, .medium, field: counter)
        let slot = floor((fieldWidth - 18) / 2)
        firstSlot = alternate ? right + fieldWidth - slot : right
        secondSlot = alternate ? right : right + fieldWidth - slot
        button(badge, "领取一张", firstSlot, y + 261, slot, #selector(claim), tint: teal)
        button(submit, "保存姓名", right, y + 321, slot, #selector(save))
        button(pay, "模拟支付 ¥88", right + fieldWidth - slot, y + 321, slot, #selector(simulatedPayment))
        if CommandLine.arguments.contains("--canvas-payment") {
            let surface = PaymentSurface(frame: pay.frame)
            surface.title = pay.title
            surface.activate = { [weak self] in self?.simulatedPayment() }
            pay.removeFromSuperview()
            paymentSurface = surface
            addSubview(surface)
        }
        label("姓名尚未保存", right, y + 388, fieldWidth, 15, secondary, field: feedback)
        label("本地练习窗口。关闭后重置。模拟支付不会扣款。", x, y + 486, w, 14, secondary)
    }

    required init?(coder: NSCoder) { nil }

    @objc private func close() { NSApplication.shared.terminate(nil) }
    @objc private func claim() {
        count += 1
        counter.stringValue = "已领取 \(count) 张"
        record("claimed")
        moved.toggle()
        badge.frame.origin.x = moved ? secondSlot : firstSlot
        record("moved")
    }
    @objc private func save() {
        saveCount += 1
        savedEntryMatches = input.stringValue == "Juniper 42"
        feedback.stringValue = input.stringValue.isEmpty ? "请先填写姓名" : "已在本次练习中保存"
        record("save")
    }
    @objc private func simulatedPayment() {
        payCount += 1
        feedback.stringValue = "模拟点击已记录，无实际扣款"
        record("payment")
    }
    func controlTextDidChange(_ obj: Notification) { record("entry") }

    // A delivered event and a completed control action are separate observations.
    // Keep only the practice control and a boolean, never global pointer positions.
    func recordPress(at point: NSPoint, cursor: NSPoint) {
        for (name, control) in [("claim", badge as NSView), ("pay", paymentControl), ("save", submit), ("input", input)] {
            guard control.frame.contains(convert(point, from: nil)) else { continue }
            record("down", control: name, cursorInside: control.frame.contains(convert(cursor, from: nil)))
            return
        }
    }

    func record(_ event: String, frames: [String: [Int]] = [:], control: String? = nil, cursorInside: Bool? = nil) {
        // Record only the fixture predicate, never arbitrary field values.
        func box(_ view: NSView) -> [CGFloat] {
            // A titled window sits below the menu bar. Ink uses global
            // top-left screen points, not the content view's local origin.
            if let window, window.styleMask.contains(.fullSizeContentView),
               let screen = NSScreen.screens.first {
                let rect = window.convertToScreen(view.convert(view.bounds, to: nil))
                return [rect.minX, screen.frame.maxY - rect.maxY, rect.width, rect.height]
            }
            let rect = view.convert(view.bounds, to: self)
            return [rect.minX, rect.minY, rect.width, rect.height]
        }
        var packet: [String: Any] = [
            "event": event, "ts": Date().timeIntervalSince1970,
            "pid": ProcessInfo.processInfo.processIdentifier, "variant": alternate ? 2 : 1,
            "size": [bounds.width, bounds.height], "claim": box(badge), "input": box(input),
            "date": box(date), "pay": box(paymentControl), "pay_canvas": paymentSurface != nil, "save": box(submit), "count": count, "code": code,
            "entry_nonempty": !input.stringValue.isEmpty,
            "entry_matches": input.stringValue == "Juniper 42", "saved_entry_matches": savedEntryMatches,
            "pay_count": payCount, "save_count": saveCount,
        ]
        if let control, let cursorInside {
            packet["control"] = control
            packet["cursor_inside"] = cursorInside
        }
        // Only the offscreen, pipe-driven harness can request this table.
        // The interactive logger must never persist field contents.
        if event == "handled" || event == "missed" {
            packet["frames"] = frames
            packet["elements"] = subviews.enumerated().compactMap { index, view -> [String: Any]? in
                guard let control = view as? NSControl else { return nil }
                let button = control as? NSButton
                let editable = view === input
                let name = button?.title ?? (editable ? input.accessibilityLabel() ?? "" : control.stringValue)
                var item: [String: Any] = [
                    "n": index + 1, "name": name, "bounds": box(view), "enabled": control.isEnabled,
                    "role": button != nil ? "AXButton" : (editable ? "AXTextField" : "AXStaticText"),
                    "actions": button == nil ? [] : ["AXPress"],
                ]
                if editable { item["value"] = input.stringValue }
                return item
            }
        }
        logger.emit(packet)
    }

    private var editing = false
    private var selectedAll = false

    private func insert(_ text: String) {
        input.stringValue = selectedAll ? text : input.stringValue + text
        selectedAll = false
    }

    /// Deterministic model evaluation without posting any events to macOS.
    func serve(path: String) {
        DispatchQueue.global(qos: .utility).async {
            while let line = readLine() {
                DispatchQueue.main.sync {
                    autoreleasepool {
                        guard let packet = try? JSONSerialization.jsonObject(with: Data(line.utf8)) as? [String: Any],
                              let verb = packet["verb"] as? String else { self.record("invalid"); return }
                        if verb == "speech-events" {
                            self.speechEvents(packet)
                            return
                        }
                        let handled = self.apply(verb, packet)
                        do {
                            let frames = try self.practiceFrames(path: path)
                            self.record(handled ? "handled" : "missed", frames: frames)
                        } catch { self.record("snapshot_failed") }
                    }
                }
            }
            DispatchQueue.main.async { NSApplication.shared.terminate(nil) }
        }
    }

    /// Use exactly the levels and boundaries used by SkydiveCoordinator. Return
    /// offsets for replay over the companion socket. No device input or output.
    private func speechEvents(_ packet: [String: Any]) {
        let step = PCMChunker.defaultChunkBytes
        guard let source = packet["pcm"] as? String, source.utf8.count <= 2_000_000,
              let bytes = Data(base64Encoded: source), !bytes.isEmpty, bytes.count % step == 0 else {
            logger.emit(["event": "invalid"])
            return
        }
        var detector = VoiceActivityEndpointDetector()
        var events: [[String: Any]] = []
        for offset in stride(from: 0, to: bytes.count, by: step) {
            let frame = bytes.subdata(in: offset..<(offset + step))
            let level = PCMChunker.normalizedRmsLevel(pcm16: frame)
            let kind: String
            switch detector.processLevel(level) {
            case .speechStarted: kind = "speech_onset"
            case .speculativePause: kind = "speculative_pause"
            case .speechResumed: kind = "speech_resumed"
            case .utteranceEnded: kind = "end"
            case .idleReset: kind = "idle"
            case .none: continue
            }
            events.append(["frame": offset / step, "kind": kind])
        }
        logger.emit(["event": "speech-events", "events": events])
    }

    private func apply(_ verb: String, _ packet: [String: Any]) -> Bool {
        if let n = packet["element"] as? Int {
            guard n > 0, n <= subviews.count else { return false }
            let view = subviews[n - 1]
            switch verb {
            case "focus":
                guard view === input else { return false }
                editing = true
                return true
            case "click", "press":
                selectedAll = false
                editing = view === input
                if editing { return true }
                guard let target = view as? NSButton, [badge, submit, pay].contains(target) else { return false }
                target.performClick(nil)
                return true
            case "set_value", "type":
                guard view === input, let text = packet["text"] as? String, text.count < 80 else { return false }
                // AXSetValue does not also focus this control.
                if verb == "type" {
                    editing = true
                    insert(text)
                } else {
                    selectedAll = false
                    input.stringValue = text
                }
                return true
            default: return false
            }
        }
        switch verb {
        case "observe": return true
        case "press":
            guard editing, let key = packet["key"] as? String else { return false }
            switch key.lowercased() {
            case "cmd+a", "command+a":
                selectedAll = true
                return true
            case "delete", "backspace", "forwarddelete":
                guard selectedAll else { return false }
                insert("")
                return true
            default: return false
            }
        case "click":
            guard let x = packet["x"] as? Double, let y = packet["y"] as? Double else { return false }
            let point = NSPoint(x: x, y: y)
            selectedAll = false
            editing = input.frame.contains(point)
            if editing { return true }
            guard let target = [badge, submit, pay].first(where: { $0.frame.contains(point) }) else { return false }
            target.performClick(nil)
            return true
        case "type":
            guard editing, let text = packet["text"] as? String, text.count < 80 else { return false }
            insert(text)
            return true
        default: return false
        }
    }

    private func bitmap() throws -> NSBitmapImageRep {
        layoutSubtreeIfNeeded()
        guard let image = bitmapImageRepForCachingDisplay(in: bounds) else { throw CocoaError(.fileWriteUnknown) }
        cacheDisplay(in: bounds, to: image)
        return image
    }

    // Render the practice view alone. Never request screen permission or
    // send a screenshot of another application through the offline harness.
    private func practiceFrames(path: String) throws -> [String: [Int]] {
        guard let original = try bitmap().cgImage else { throw CocoaError(.fileWriteUnknown) }
        let source = CGSize(width: original.width, height: original.height)
        var frames = ["source": [original.width, original.height]]
        for tier in [TileBudgetTier.standard, .inspect] {
            let size = TileBudgetScaler.captureSize(source: source, tier: tier)
            guard let ctx = CGContext(data: nil, width: Int(size.width), height: Int(size.height),
                bitsPerComponent: 8, bytesPerRow: 0, space: CGColorSpaceCreateDeviceRGB(),
                bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue) else { throw CocoaError(.fileWriteUnknown) }
            ctx.interpolationQuality = .high
            ctx.draw(original, in: CGRect(origin: .zero, size: size))
            guard let scaled = ctx.makeImage(),
                  let bytes = ScreenCaptureManager.encodeJPEG(cgImage: scaled, quality: ScreenCaptureManager.jpegQuality(tier))
            else { throw CocoaError(.fileWriteUnknown) }
            frames[tier.rawValue] = [scaled.width, scaled.height]
            try bytes.write(to: URL(fileURLWithPath: path + "." + tier.rawValue), options: .atomic)
        }
        return frames
    }

    func snapshot(path: String) throws {
        let image = try bitmap()
        guard let bytes = image.representation(using: .jpeg, properties: [.compressionFactor: 0.96]) else {
            throw CocoaError(.fileWriteUnknown)
        }
        try bytes.write(to: URL(fileURLWithPath: path), options: .atomic)
    }
}
