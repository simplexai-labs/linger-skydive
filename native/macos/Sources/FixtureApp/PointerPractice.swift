import AppKit
import Carbon.HIToolbox

/// Receipts come only from AppKit dispatch to this practice view. No global
/// monitor, pasteboard access, typed characters, or desktop coordinates.
final class PointerPractice: NSView {
    override var isFlipped: Bool { true }
    override var acceptsFirstResponder: Bool { true }
    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }

    private let logger: FixtureLogger
    private let alternate: Bool
    private let source: CGPoint
    private let target: CGPoint
    private let track: CGRect
    private let scrollPad: CGRect
    private let keyPad: CGRect
    private let exitButton = NSButton()
    private let marker = NSView()
    private let token = NSTextField(labelWithString: "A")
    private let dragState = NSTextField(labelWithString: "")
    private let scrollState = NSTextField(labelWithString: "")
    private let keyState = NSTextField(labelWithString: "")
    private let teal = NSColor(srgbRed: 0, green: 0.39, blue: 0.35, alpha: 1)
    private let ink = NSColor(srgbRed: 0.09, green: 0.18, blue: 0.22, alpha: 1)
    private let secondary = NSColor(srgbRed: 0.31, green: 0.39, blue: 0.41, alpha: 1)
    private let radius: CGFloat = 42
    private var sequence = 0
    private var lastHover = ""
    private var pressedAt: TimeInterval?
    private var pressedSource = false
    private var pressPoint = CGPoint.zero
    private var pressCursor = CGPoint.zero
    private var cursorMoved = false
    private var dragMoved = false
    private var dragReachedTarget = false
    private var dragEvents = 0
    private var drops = 0
    private var scrollEvents = 0
    private var scrollX: CGFloat = 0
    private var scrollY: CGFloat = 0
    private var armed = false
    private var shiftHeld = false
    private var spaceAt: TimeInterval?
    private var keyPairs = 0

    init(size: CGSize, logger: FixtureLogger, alternate: Bool) {
        self.logger = logger
        self.alternate = alternate
        let width = min(920, size.width - 64)
        let x = floor((size.width - width) / 2)
        let y = max(60, floor((size.height - 500) / 2))
        let padWidth = (width - 32) / 2
        let left = CGPoint(x: x + 140, y: y + 160)
        let right = CGPoint(x: x + width - 140, y: y + 160)
        source = alternate ? right : left
        target = alternate ? left : right
        track = CGRect(x: x, y: y + 48, width: width, height: 194)
        let first = CGRect(x: x, y: y + 260, width: padWidth, height: 188)
        let second = first.offsetBy(dx: padWidth + 32, dy: 0)
        scrollPad = alternate ? second : first
        keyPad = alternate ? first : second
        super.init(frame: CGRect(origin: .zero, size: size))
        wantsLayer = true
        layer?.backgroundColor = NSColor(srgbRed: 0.93, green: 0.95, blue: 0.94, alpha: 1).cgColor
        addTrackingArea(NSTrackingArea(rect: .zero, options: [.inVisibleRect, .activeAlways, .mouseMoved],
                                       owner: self, userInfo: nil))

        func surface(_ frame: CGRect, color: NSColor = .white, radius: CGFloat = 22) {
            let view = NSView(frame: frame)
            view.wantsLayer = true
            view.layer?.backgroundColor = color.cgColor
            view.layer?.cornerRadius = radius
            addSubview(view)
        }
        func label(_ text: String, in rect: CGRect, size: CGFloat, color: NSColor,
                   field: NSTextField? = nil, leftAligned: Bool = false) {
            let view = field ?? NSTextField(labelWithString: "")
            view.stringValue = text
            view.frame = rect
            view.font = .systemFont(ofSize: size, weight: .medium)
            view.alignment = leftAligned ? .left : .center
            view.textColor = color
            addSubview(view)
        }
        label("SKYDIVE     /     输入练习", in: CGRect(x: x, y: y, width: 380, height: 23),
              size: 15, color: teal, leftAligned: true)
        exitButton.frame = CGRect(x: x + width - 112, y: y - 11, width: 112, height: 42)
        exitButton.title = "退出练习"
        exitButton.target = self
        exitButton.action = #selector(close)
        exitButton.bezelStyle = .rounded
        exitButton.controlSize = .large
        addSubview(exitButton)

        surface(track)
        label("拖动练习", in: CGRect(x: x + 26, y: y + 68, width: 154, height: 31),
              size: 21, color: ink, leftAligned: true)
        label("等待按下", in: CGRect(x: x + 185, y: y + 143, width: width - 370, height: 36),
              size: 21, color: ink, field: dragState)
        dragState.setAccessibilityIdentifier("pointer-drag")
        dragState.setAccessibilityValue(dragState.stringValue)
        surface(CGRect(x: target.x - radius, y: target.y - radius, width: radius * 2, height: radius * 2),
                color: NSColor(srgbRed: 0.91, green: 0.95, blue: 1, alpha: 1), radius: radius)
        label("B", in: CGRect(x: target.x - radius, y: target.y - 19, width: radius * 2, height: 40),
              size: 31, color: .systemBlue)
        for (pad, title, hint, state, id) in [
            (scrollPad, "滚动区域", "在此区域上下滚动", scrollState, "scroll"),
            (keyPad, "键盘区域", "点此聚焦后，按下并松开空格", keyState, "keyboard")
        ] {
            surface(pad)
            label(title, in: CGRect(x: pad.minX, y: pad.minY + 22, width: pad.width, height: 32),
                  size: 21, color: ink)
            label(id == "scroll" ? "尚未滚动" : "等待聚焦",
                  in: CGRect(x: pad.minX, y: pad.midY - 18, width: pad.width, height: 36),
                  size: 23, color: teal, field: state)
            state.setAccessibilityIdentifier("pointer-" + id)
            label(hint, in: CGRect(x: pad.minX, y: pad.maxY - 47, width: pad.width, height: 24),
                  size: 15, color: secondary)
        }
        label("本地练习窗口。松开后 A 自动归位。键盘区只统计测试按键。", in: CGRect(
            x: x, y: y + 470, width: width, height: 24), size: 14, color: secondary, leftAligned: true)
        marker.wantsLayer = true
        marker.layer?.backgroundColor = teal.cgColor
        marker.layer?.cornerRadius = radius
        marker.frame = CGRect(x: source.x - radius, y: source.y - radius, width: radius * 2, height: radius * 2)
        addSubview(marker)
        label("A", in: CGRect(x: source.x - radius, y: source.y - 19, width: radius * 2, height: 40),
              size: 31, color: .white, field: token)
        token.setAccessibilityIdentifier("pointer-source")
    }

    required init?(coder: NSCoder) { nil }

    private func updateDragState(_ value: String) {
        guard dragState.stringValue != value else { return }
        dragState.stringValue = value
        dragState.setAccessibilityValue(value)
    }

    private func moveToken(to center: CGPoint) {
        marker.setFrameOrigin(CGPoint(x: center.x - radius, y: center.y - radius))
        token.setFrameOrigin(CGPoint(x: center.x - radius, y: center.y - 19))
    }

    @objc private func close() { NSApplication.shared.terminate(nil) }

    override func hitTest(_ point: NSPoint) -> NSView? {
        guard let hit = super.hitTest(point) else { return nil }
        return hit === exitButton || hit.isDescendant(of: exitButton) ? hit : self
    }

    private func zone(_ point: CGPoint) -> String {
        if hypot(point.x - source.x, point.y - source.y) <= radius { return "source" }
        if hypot(point.x - target.x, point.y - target.y) <= radius { return "target" }
        if track.contains(point) { return "track" }
        if scrollPad.contains(point) { return "scroll" }
        if keyPad.contains(point) { return "keyboard" }
        return "outside"
    }

    private func point(_ event: NSEvent) -> NSPoint { convert(event.locationInWindow, from: nil) }

    override func mouseMoved(with event: NSEvent) {
        let current = zone(point(event))
        guard lastHover != current else { return }
        lastHover = current
        if current != "outside" { record("move", event) }
    }

    override func mouseDown(with event: NSEvent) {
        let fresh = pressedAt == nil
        pressPoint = point(event)
        pressCursor = window?.mouseLocationOutsideOfEventStream ?? .zero
        let control = zone(pressPoint)
        armed = control == "keyboard"
        if armed { window?.makeFirstResponder(self) }
        keyState.stringValue = armed ? "已聚焦" : "等待聚焦"
        pressedAt = event.timestamp
        pressedSource = control == "source"
        cursorMoved = false
        dragMoved = false
        dragReachedTarget = false
        dragEvents = 0
        if pressedSource { updateDragState("已按住 A") }
        record("down", event, ["fresh": fresh])
    }

    override func mouseDragged(with event: NSEvent) {
        guard pressedAt != nil else { record("orphan_drag", event); return }
        let p = point(event)
        dragEvents += 1
        if hypot(p.x - pressPoint.x, p.y - pressPoint.y) > 3 { dragMoved = true }
        if zone(p) == "target" { dragReachedTarget = true }
        checkCursorMovement()
        if pressedSource {
            moveToken(to: CGPoint(x: min(track.maxX - radius, max(track.minX + radius, p.x)),
                                  y: min(track.maxY - radius, max(track.minY + radius, p.y))))
            updateDragState("拖动中")
        }
        record("drag", event)
    }

    override func mouseUp(with event: NSEvent) {
        let dropped = pressedSource && dragMoved && zone(point(event)) == "target"
        if dropped { drops += 1 }
        if pressedSource {
            moveToken(to: source)
            updateDragState(dropped ? "已拖入 B 共 \(drops) 次" : "未拖入 B")
        }
        var result: [String: Any] = ["dropped": dropped, "matched": pressedAt != nil]
        if let pressedAt {
            checkCursorMovement()
            result["held_ms"] = (event.timestamp - pressedAt) * 1000
            result["cursor_moved"] = cursorMoved
            result["started_source"] = pressedSource
            result["drag_moved"] = dragMoved
            result["drag_reached_target"] = dragReachedTarget
        }
        pressedAt = nil
        pressedSource = false
        record("up", event, result)
    }

    private func checkCursorMovement() {
        guard let cursor = window?.mouseLocationOutsideOfEventStream else { return }
        if hypot(cursor.x - pressCursor.x, cursor.y - pressCursor.y) > 3 { cursorMoved = true }
    }

    override func scrollWheel(with event: NSEvent) {
        guard scrollPad.contains(point(event)) else { record("scroll_miss", event); return }
        // The planner uses positive Y for scrolling down. One requested
        // distance may arrive in several wheel events.
        let dx = -event.scrollingDeltaX, dy = -event.scrollingDeltaY
        guard dx != 0 || dy != 0 else { return }
        scrollEvents += 1
        scrollX += dx
        scrollY += dy
        let vertical = abs(dy) >= abs(dx)
        let direction = vertical ? (dy > 0 ? "down" : "up") : (dx > 0 ? "right" : "left")
        let arrow = vertical ? (dy > 0 ? "↓" : "↑") : (dx > 0 ? "→" : "←")
        scrollState.stringValue = "\(arrow)  \(scrollEvents) 次"
        record("scroll", event, ["direction": direction, "dx": dx, "dy": dy, "x_total": scrollX,
                                 "y_total": scrollY, "precise": event.hasPreciseScrollingDeltas])
    }

    override func flagsChanged(with event: NSEvent) {
        guard armed || shiftHeld, event.keyCode == kVK_Shift || event.keyCode == kVK_RightShift else { return }
        shiftHeld = event.modifierFlags.contains(.shift)
        record(shiftHeld ? "modifier_down" : "modifier_up", event)
    }

    override func keyDown(with event: NSEvent) {
        guard armed, event.keyCode == kVK_Space,
              event.modifierFlags.intersection([.command, .control, .option]).isEmpty else { return }
        if event.isARepeat { record("key_repeat", event); return }
        let paired = spaceAt == nil
        spaceAt = event.timestamp
        keyState.stringValue = "已按住空格"
        record("key_down", event, ["fresh": paired, "with_shift": event.modifierFlags.contains(.shift)])
    }

    override func keyUp(with event: NSEvent) {
        guard armed || spaceAt != nil, event.keyCode == kVK_Space else { return }
        var result: [String: Any] = ["matched": spaceAt != nil]
        if let spaceAt {
            keyPairs += 1
            result["held_ms"] = (event.timestamp - spaceAt) * 1000
        }
        spaceAt = nil
        keyState.stringValue = "已松开 \(keyPairs) 次"
        record("key_up", event, result)
    }

    #if SKYDIVE_VOICE_LAB
    // Only the explicit acoustic fixture starts in its own keyboard area.
    // The normal pointer trial always requires an actual first click.
    func focusForVoiceTrial() -> Bool {
        guard let window, window.makeFirstResponder(self), window.firstResponder === self else { return false }
        armed = true
        keyState.stringValue = "已聚焦"
        return true
    }
    #endif

    func record(_ name: String, _ event: NSEvent? = nil, _ extra: [String: Any] = [:]) {
        sequence += 1
        var row: [String: Any] = [
            "board": "pointer", "event": name, "seq": sequence, "ts": Date().timeIntervalSince1970,
            "pid": ProcessInfo.processInfo.processIdentifier, "window_id": window?.windowNumber ?? 0,
            "active": NSApp.isActive, "key_window": window?.isKeyWindow ?? false,
            "keyboard_armed": armed && window?.firstResponder === self,
            "pointer_held": pressedAt != nil, "drag_events": dragEvents, "drop_count": drops,
            "scroll_count": scrollEvents, "modifier_held": shiftHeld,
            "key_held": spaceAt != nil, "key_count": keyPairs,
        ]
        if let event {
            row["event_ms"] = event.timestamp * 1000
            if [.leftMouseDown, .leftMouseDragged, .leftMouseUp, .mouseMoved, .scrollWheel].contains(event.type) {
                let p = point(event)
                row["control"] = zone(p)
                if let window {
                    let cursor = convert(window.mouseLocationOutsideOfEventStream, from: nil)
                    row["shift"] = event.modifierFlags.contains(.shift)
                    row["cursor_inside"] = zone(cursor) == zone(p) && zone(p) != "outside"
                    row["cursor_matches"] = hypot(cursor.x - p.x, cursor.y - p.y) <= 3
                }
            }
        } else {
            row["variant"] = alternate ? 2 : 1
            row["size"] = [bounds.width, bounds.height]
            row["source"] = [source.x, source.y]
            row["target"] = [target.x, target.y]
            row["radius"] = radius
            row["scroll"] = [scrollPad.midX, scrollPad.midY]
            row["keyboard"] = [keyPad.midX, keyPad.midY]
        }
        row.merge(extra) { _, new in new }
        logger.emit(row)
    }

    func snapshot(path: String) throws {
        layoutSubtreeIfNeeded()
        guard let bitmap = bitmapImageRepForCachingDisplay(in: bounds) else { throw CocoaError(.fileWriteUnknown) }
        cacheDisplay(in: bounds, to: bitmap)
        guard let bytes = bitmap.representation(using: .jpeg, properties: [.compressionFactor: 0.96]) else {
            throw CocoaError(.fileWriteUnknown)
        }
        try bytes.write(to: URL(fileURLWithPath: path), options: .atomic)
    }
}
