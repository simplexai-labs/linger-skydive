import AppKit
import Carbon

/// Only codes pressed in the editor are retained, never characters or events
/// from another app. A changed focus invalidates repeats but still owns key-up.
struct ComposerKeyHolds {
    enum Repetition { case foreground, editor, discard }
    private var generation: UInt64 = 0
    private var pressed: [CGKeyCode: UInt64] = [:]

    mutating func invalidate() { generation &+= 1 }
    mutating func release(_ code: CGKeyCode) -> Bool { pressed.removeValue(forKey: code) != nil }
    mutating func capture(_ code: CGKeyCode) { pressed[code] = generation }
    func repetition(_ code: CGKeyCode) -> Repetition {
        guard let owner = pressed[code] else { return .foreground }
        return owner == generation ? .editor : .discard
    }
}

// An input method needs an actual NSTextInputClient and its key window.
// Unknown sources take the same path. Only plain keyboard layouts are eligible.
enum ComposerFocus: Equatable {
    case none, native, virtual

    static func resolve(requested: Bool, canRoute: Bool, usingInputMethod: Bool) -> Self {
        guard requested else { return .none }
        return canRoute && !usingInputMethod ? .virtual : .native
    }

    static func needsInputMethod() -> Bool {
        guard Thread.isMainThread,
              let source = TISCopyCurrentKeyboardInputSource()?.takeRetainedValue(),
              let raw = TISGetInputSourceProperty(source, kTISPropertyInputSourceType)
        else { return true }
        let type = Unmanaged<CFString>.fromOpaque(raw).takeUnretainedValue() as String
        return type != kTISTypeKeyboardLayout as String
    }
}

/// Value copied only for keys directed at the already focused, visible editor.
/// Reconstruct a local AppKit event. Nothing is posted to other applications.
struct ComposerKey: Sendable {
    let code: UInt16
    let flags: UInt
    let text: String
    let plain: String
    let repeated: Bool

    func event(in window: NSWindow) -> NSEvent? {
        NSEvent.keyEvent(with: .keyDown, location: .zero, modifierFlags: .init(rawValue: flags),
                        timestamp: ProcessInfo.processInfo.systemUptime, windowNumber: window.windowNumber,
                        context: nil, characters: text, charactersIgnoringModifiers: plain,
                        isARepeat: repeated, keyCode: code)
    }
}

extension ComposerEditor {
    func accept(_ key: ComposerKey) {
        guard let window, window.firstResponder === self, !isHiddenOrHasHiddenAncestor,
              let event = key.event(in: window) else { return }
        if event.modifierFlags.contains(.command) {
            // The frontmost application still owns its menu bar. Invoke these
            // standard responder actions on this editor, never on NSApp.
            switch event.charactersIgnoringModifiers?.lowercased() {
            case "a": selectAll(nil)
            case "c": copy(nil)
            case "v": pasteAsPlainText(nil)
            case "x": cut(nil)
            case "z":
                if event.modifierFlags.contains(.shift) { undoManager?.redo() }
                else { undoManager?.undo() }
            default:
                if !performKeyEquivalent(with: event) { keyDown(with: event) }
            }
        } else {
            keyDown(with: event)
        }
    }
}

