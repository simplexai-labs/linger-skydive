import AppKit
import Carbon

/// Only an explicit launcher press may restore a previous microphone choice.
/// Host startup, permission recovery and a settings refresh never opt into voice.
enum LauncherInput: String {
    case text, voice, voiceWithEditor
    static let key = "skydive.launcherInput"

    static func resolve(saved: String?, hasDraft: Bool, canRecord: Bool) -> Self {
        guard canRecord, let saved, let input = Self(rawValue: saved) else { return .text }
        return input == .voice && hasDraft ? .voiceWithEditor : input
    }

    var opensEditor: Bool { self != .voice }
    var requestsVoice: Bool { self != .text }
}

/// The active profile's typed prompts. Do not mix in dictation or model replies.
struct ComposerHistory {
    private(set) var entries: [String] = []
    private var index: Int?
    private var draft = ""

    mutating func restore(_ prompts: [String]) -> String? {
        let unsent = index == nil ? nil : draft
        self = ComposerHistory()
        for value in prompts.suffix(100) { remember(value) }
        return unsent
    }

    mutating func remember(_ text: String) {
        resetNavigation()
        if text.isEmpty || entries.last == text { return }
        entries.append(text)
        if entries.count > 100 { entries.removeFirst(entries.count - 100) }
    }

    mutating func resetNavigation() {
        index = nil
        draft = ""
    }

    mutating func step(back: Bool, current: String) -> String? {
        if back {
            let position = index ?? entries.count
            guard position > 0 else { return nil }
            if index == nil { draft = current }
            index = position - 1
            return entries[position - 1]
        }
        guard let position = index else { return nil }
        if position + 1 < entries.count {
            index = position + 1
            return entries[position + 1]
        }
        let saved = draft
        resetNavigation()
        return saved
    }
}

/// Use the system text input client for marked text, selection, paste, undo and accessibility.
final class ComposerEditor: NSTextView {
    enum Key: Equatable {
        case system, send(reopen: Bool), lineBreak, consume, history(back: Bool), dismiss
    }

    private let edits = UndoManager()
    override var undoManager: UndoManager? { edits }
    private var history = ComposerHistory()
    var submit: ((Bool) -> Void)?
    var dismiss: (() -> Void)?
    var onEscape: ((TimeInterval) -> Void)?
    var resized: (() -> Void)?
    var focusGained: (() -> Void)?
    var clicked: (() -> Void)?

    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }

    override func mouseDown(with event: NSEvent) {
        clicked?()
        super.mouseDown(with: event)
    }

    override func becomeFirstResponder() -> Bool {
        let accepted = super.becomeFirstResponder()
        if accepted { focusGained?() }
        return accepted
    }

    nonisolated static func key(_ keyCode: UInt16, flags: NSEvent.ModifierFlags, marked: Bool, repeated: Bool,
                                onEscape: (() -> Void)? = nil) -> Key {
        let modifiers = flags.intersection([.command, .control, .option, .shift])
        // Stop work even when the input method needs this same Escape to
        // dismiss its candidate list. Leave the marked text to TextKit.
        if keyCode == kVK_Escape, !repeated, modifiers.isEmpty { onEscape?() }
        guard !marked else { return .system }
        switch Int(keyCode) {
        case kVK_Return, kVK_ANSI_KeypadEnter:
            if modifiers.contains(.shift) { return .lineBreak }
            if repeated { return .consume }
            return .send(reopen: modifiers == .command)
        case kVK_UpArrow, kVK_DownArrow:
            return modifiers.isEmpty ? .history(back: Int(keyCode) == kVK_UpArrow) : .system
        case kVK_Escape:
            return .dismiss
        default:
            return .system
        }
    }

    override func performKeyEquivalent(with event: NSEvent) -> Bool {
        if window?.firstResponder === self,
           event.type == .keyDown, event.modifierFlags.contains(.command),
           [kVK_Return, kVK_ANSI_KeypadEnter].contains(Int(event.keyCode)) {
            keyDown(with: event)
            return true
        }
        return super.performKeyEquivalent(with: event)
    }

    override func keyDown(with event: NSEvent) {
        let action = Self.key(event.keyCode, flags: event.modifierFlags, marked: hasMarkedText(), repeated: event.isARepeat) {
            let cg = event.cgEvent
            guard cg?.getIntegerValueField(.eventSourceUserData) != SkydiveProtocolConstants.syntheticEventMagic else { return }
            self.onEscape?(cg.map { TimeInterval($0.timestamp) / 1_000_000_000 } ?? event.timestamp)
        }
        switch action {
        case .system: super.keyDown(with: event)
        case .send(let reopen): submit?(reopen)
        case .lineBreak: insertNewline(nil)
        case .consume: break
        case .dismiss: dismiss?()
        case .history(let back):
            if !navigateHistory(back: back) { super.keyDown(with: event) }
        }
    }

    // Let TextKit move the caret until it reaches the outside visual row.
    // A trailing newline has a real insertion row with no glyph of its own.
    func navigateHistory(back: Bool) -> Bool {
        let selection = selectedRange()
        let length = (string as NSString).length
        guard !hasMarkedText(), selectedRanges.count == 1, selection.length == 0,
              selection.location <= length else { return false }
        if length > 0 {
            guard let container = textContainer, let manager = layoutManager else { return false }
            manager.ensureLayout(for: container)
            let extraRow = manager.extraLineFragmentTextContainer === container
            if selection.location == length && extraRow {
                if back { return false }
            } else {
                var offset = selection.location
                if offset == length || (offset > 0 && selectionAffinity == .upstream) {
                    offset -= 1
                }
                let glyph = manager.glyphIndexForCharacter(at: offset)
                guard glyph < manager.numberOfGlyphs else { return false }
                var row = NSRange()
                _ = manager.lineFragmentRect(forGlyphAt: glyph, effectiveRange: &row)
                guard back ? row.location == 0 : NSMaxRange(row) == manager.numberOfGlyphs && !extraRow
                else { return false }
            }
        }
        var pending = history
        guard let text = pending.step(back: back, current: string) else { return false }
        if shouldChangeText(in: NSRange(location: 0, length: length), replacementString: text) {
            replacePrompt(text)
            didChangeText()
            history = pending
        }
        return true
    }

    override func didChangeText() {
        super.didChangeText()
        history.resetNavigation()
        resized?()
    }

    func restoreHistory(_ prompts: [String]) {
        if let draft = history.restore(prompts) { replacePrompt(draft) }
    }

    func sent(_ prompt: String) {
        history.remember(prompt)
        replacePrompt("")
    }

    func replacePrompt(_ value: String) {
        breakUndoCoalescing()
        edits.removeAllActions()
        string = value
        let end = NSRange(location: (value as NSString).length, length: 0)
        setSelectedRange(end)
        resized?()
        scrollRangeToVisible(end)
        needsDisplay = true
    }

    private static let inkColor = NSColor(srgbRed: 0.08, green: 0.09, blue: 0.11, alpha: 1.0)
    private static let placeholderColor = NSColor(srgbRed: 0.44, green: 0.46, blue: 0.50, alpha: 1.0)
    private static let caretColor = NSColor(srgbRed: 0.12, green: 0.44, blue: 0.98, alpha: 1.0)

    override func draw(_ dirtyRect: NSRect) {
        super.draw(dirtyRect)
        if string.isEmpty && !hasMarkedText() {
            ("Control computer" as NSString).draw(at: textContainerOrigin,
                withAttributes: [.font: font ?? NSFont.systemFont(ofSize: 13), .foregroundColor: Self.placeholderColor])
        }
    }

    func makeViewport() -> NSScrollView {
        let view = NSScrollView(frame: NSRect(x: 0, y: 0, width: 300, height: 20))
        view.appearance = NSAppearance(named: .aqua)
        view.borderType = .noBorder
        view.drawsBackground = false
        view.hasHorizontalScroller = false
        view.hasVerticalScroller = false
        view.contentView.drawsBackground = false
        appearance = NSAppearance(named: .aqua)
        setAccessibilityLabel("Ask Skydive")
        setAccessibilityIdentifier("skydive.composer")
        isRichText = false
        importsGraphics = false
        usesFindBar = false
        allowsUndo = true
        isAutomaticQuoteSubstitutionEnabled = false
        isAutomaticDashSubstitutionEnabled = false
        isAutomaticTextReplacementEnabled = false
        isAutomaticSpellingCorrectionEnabled = false
        let editorFont = NSFont.systemFont(ofSize: 13, weight: .medium)
        font = editorFont
        textColor = Self.inkColor
        insertionPointColor = Self.caretColor
        typingAttributes = [
            .font: editorFont,
            .foregroundColor: Self.inkColor,
        ]
        drawsBackground = false
        focusRingType = .none
        isHorizontallyResizable = false
        isVerticallyResizable = true
        autoresizingMask = [.width]
        minSize = NSSize(width: 0, height: 20)
        maxSize = NSSize(width: CGFloat.greatestFiniteMagnitude, height: CGFloat.greatestFiniteMagnitude)
        textContainerInset = NSSize(width: 0, height: 1)
        textContainer?.lineFragmentPadding = 0
        textContainer?.widthTracksTextView = true
        textContainer?.heightTracksTextView = false
        setFrameSize(NSSize(width: view.contentSize.width, height: 20))
        view.documentView = self
        view.isHidden = true
        return view
    }

    // Measure the compact line independently of the current viewport. Measuring
    // at the expanded width would alternate between forms on every layout.
    func needsExpansion(available: CGFloat) -> Bool {
        guard !string.isEmpty else { return false }
        if string.utf16.count > 256 || string.rangeOfCharacter(from: .newlines) != nil { return true }
        let limit = 4 + 0.8 * (available - 4)
        return (string as NSString).size(withAttributes: [.font: font ?? NSFont.systemFont(ofSize: 13)]).width > limit
    }

    func visibleHeight(width: CGFloat) -> CGFloat {
        guard let container = textContainer, let layoutManager else { return 20 }
        if let scroll = enclosingScrollView {
            if abs(scroll.frame.width - width) > 0.25 {
                // Resize the parent first. Changing the document width alone
                // gives AppKit a temporary trailing margin wider than a collapsed bar.
                scroll.setFrameSize(NSSize(width: width, height: scroll.frame.height))
                scroll.layoutSubtreeIfNeeded()
            }
        } else if abs(frame.width - width) > 0.25 {
            setFrameSize(NSSize(width: width, height: frame.height))
        }
        layoutManager.ensureLayout(for: container)
        let bottom = max(layoutManager.usedRect(for: container).maxY, layoutManager.extraLineFragmentRect.maxY)
        let insets = textContainerInset.height * 2
        if bottom + insets <= 120 { return max(20, ceil(bottom + insets)) }
        // Align the viewport to complete visual rows at the insertion end,
        // including a final empty row and taller mixed-script line fragments.
        var top = bottom - layoutManager.extraLineFragmentRect.height
        var end = layoutManager.numberOfGlyphs
        while end > 0 {
            var range = NSRange()
            let rect = layoutManager.lineFragmentRect(forGlyphAt: end - 1, effectiveRange: &range)
            guard bottom - rect.minY + insets <= 120, range.location < end else { break }
            top = rect.minY
            end = range.location
        }
        return min(120, max(20, ceil(bottom - top + textContainerInset.height)))
    }
}
