import AppKit

/// The decision card never approves an action. Only the input tap can supply
/// an eligible physical gesture for the currently visible request.
final class GuardianCard: NSView {
    private let icon = NSImageView()
    private let heading = NSTextField(labelWithString: "")
    private let summary = NSTextField(wrappingLabelWithString: "")
    private let hint = NSTextField(labelWithString: "")
    private let remaining = NSTextField(labelWithString: "")
    private let dismiss = NSButton()
    var onDismiss: (() -> Void)?

    init() {
        super.init(frame: CGRect(x: 0, y: 0, width: 376, height: 108))
        wantsLayer = true
        layer?.shadowColor = NSColor.black.cgColor
        layer?.shadowOpacity = 0.17
        layer?.shadowRadius = 13
        layer?.shadowOffset = CGSize(width: 0, height: -3)
        let glass = OverlayGlassHelper.makeLiquidGlassBackdrop(frame: bounds, cornerRadius: 21)
        addSubview(glass)
        icon.frame = NSRect(x: 15, y: 76, width: 20, height: 20)
        heading.font = .systemFont(ofSize: 13.5, weight: .semibold)
        heading.frame = NSRect(x: 42, y: 76, width: 268, height: 20)
        summary.font = .systemFont(ofSize: 13)
        summary.maximumNumberOfLines = 2
        summary.lineBreakMode = .byTruncatingTail
        summary.frame = NSRect(x: 17, y: 38, width: 342, height: 34)
        hint.font = .systemFont(ofSize: 12, weight: .medium)
        hint.textColor = .secondaryLabelColor
        hint.frame = NSRect(x: 17, y: 13, width: 265, height: 18)
        remaining.font = .monospacedDigitSystemFont(ofSize: 11.5, weight: .regular)
        remaining.textColor = .secondaryLabelColor
        remaining.alignment = .right
        remaining.frame = NSRect(x: 310, y: 77, width: 49, height: 18)
        dismiss.frame = NSRect(x: 281, y: 10, width: 80, height: 25)
        dismiss.isBordered = false
        dismiss.wantsLayer = true
        dismiss.layer?.cornerRadius = 12.5
        dismiss.layer?.backgroundColor = NSColor.labelColor.withAlphaComponent(0.09).cgColor
        dismiss.font = .systemFont(ofSize: 12, weight: .medium)
        dismiss.target = self
        dismiss.action = #selector(close)
        for element in [icon, heading, summary, hint, remaining, dismiss] as [NSView] {
            addSubview(element)
        }
    }

    required init?(coder: NSCoder) { nil }
    @objc private func close() { onDismiss?() }

    func ask(_ action: String, seconds: Int) {
        heading.stringValue = "Review this action"
        icon.image = NSImage(systemSymbolName: "shield", accessibilityDescription: nil)
        icon.contentTintColor = .labelColor
        summary.stringValue = action
        summary.toolTip = action
        hint.stringValue = "Tab to allow once  ·  Esc to cancel"
        dismiss.title = "Cancel"
        remaining.isHidden = false
        expire(in: seconds)
    }

    func expire(in seconds: Int) {
        remaining.stringValue = "\(seconds)s"
        remaining.setAccessibilityLabel("Expires in \(seconds) seconds")
    }

    func deny(reason: String, unavailable: Bool) {
        heading.stringValue = unavailable ? "Safety check unavailable" : "Action blocked by auto-review"
        icon.image = NSImage(systemSymbolName: "exclamationmark.shield", accessibilityDescription: nil)
        icon.contentTintColor = .systemOrange
        let explanation: String
        switch reason {
        case "protected_app": explanation = "This app is protected."
        case "secure_input": explanation = "Secure input is active."
        case "hard_deny_shell_pattern": explanation = "This command could cause irreversible changes."
        case "guide_mode": explanation = "Guide mode can show you where to act."
        default:
            explanation = unavailable ? "Skydive could not verify this action."
                : (reason.isEmpty || reason.contains("_") ? "This action needs your direct attention." : reason)
        }
        summary.stringValue = explanation
        summary.toolTip = explanation
        hint.stringValue = "This step was skipped."
        dismiss.title = "Dismiss"
        remaining.isHidden = true
    }
}
