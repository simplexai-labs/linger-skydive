import AppKit
import QuartzCore

/// Floating user-input subtitle / caption bar rendered above the Skydive capsule.
/// Displays live streaming voice partial transcripts and finalized voice/typed prompts
/// without stealing focus or mouse events.
final class UserCaptionBarView: NSView {
    private let glass = OverlayGlassHelper.makeLiquidGlassBackdrop(frame: .zero, cornerRadius: 16)
    private let badge = NSImageView(frame: .zero)
    private let liveDot = CALayer()
    private let textField = NSTextField(wrappingLabelWithString: "")

    private var hideWorkItem: DispatchWorkItem?
    private(set) var currentText: String = ""
    private(set) var isFinalCaption: Bool = true
    private(set) var sourceKind: String = "voice"

    static let minWidth: CGFloat = 120
    static let maxWidth: CGFloat = 520
    static let horizontalPadding: CGFloat = 14
    static let verticalPadding: CGFloat = 8
    static let iconWidth: CGFloat = 16
    static let iconSpacing: CGFloat = 8

    override init(frame: CGRect) {
        super.init(frame: frame)
        wantsLayer = true
        layer?.shadowColor = NSColor.black.cgColor
        layer?.shadowOpacity = 0.22
        layer?.shadowRadius = 14
        layer?.shadowOffset = CGSize(width: 0, height: -3)

        glass.appearance = NSAppearance(named: .darkAqua)
        glass.wantsLayer = true
        glass.layer?.cornerRadius = 16
        glass.layer?.masksToBounds = true
        glass.layer?.backgroundColor = NSColor(srgbRed: 0.07, green: 0.09, blue: 0.13, alpha: 0.84).cgColor
        glass.layer?.borderWidth = 1
        glass.layer?.borderColor = NSColor.white.withAlphaComponent(0.22).cgColor
        glass.autoresizingMask = [.width, .height]
        addSubview(glass)

        badge.imageScaling = .scaleProportionallyDown
        badge.contentTintColor = .white
        addSubview(badge)

        liveDot.bounds = CGRect(x: 0, y: 0, width: 7, height: 7)
        liveDot.cornerRadius = 3.5
        liveDot.backgroundColor = NSColor(srgbRed: 0.25, green: 0.85, blue: 0.95, alpha: 1.0).cgColor
        liveDot.isHidden = true
        layer?.addSublayer(liveDot)

        textField.font = .systemFont(ofSize: 13.5, weight: .medium)
        textField.textColor = .white
        textField.alignment = .left
        textField.lineBreakMode = .byTruncatingHead
        textField.maximumNumberOfLines = 2
        textField.usesSingleLineMode = false
        textField.backgroundColor = .clear
        textField.drawsBackground = false
        textField.isBezeled = false
        textField.isEditable = false
        textField.isSelectable = false
        addSubview(textField)

        isHidden = true
        alphaValue = 0
    }

    required init?(coder: NSCoder) { nil }

    override func hitTest(_ point: NSPoint) -> NSView? {
        // Click-through: never intercept clicks or steal keyboard focus.
        nil
    }

    func preferredSize(for text: String, maxAvailableWidth: CGFloat) -> CGSize {
        let capWidth = max(Self.minWidth, min(Self.maxWidth, maxAvailableWidth))
        let chromeWidth = Self.horizontalPadding * 2 + Self.iconWidth + Self.iconSpacing
        let textMaxWidth = max(48, capWidth - chromeWidth)

        let font = textField.font ?? .systemFont(ofSize: 13.5, weight: .medium)
        let attr = NSAttributedString(string: text, attributes: [.font: font])
        let bounding = attr.boundingRect(
            with: NSSize(width: textMaxWidth, height: 48),
            options: [.usesLineFragmentOrigin, .usesFontLeading]
        )
        let lineHeight = ceil(font.ascender - font.descender + font.leading)
        let clampedHeight = min(ceil(lineHeight * 2.2), max(ceil(lineHeight), ceil(bounding.height) + 2))
        let measuredWidth = min(textMaxWidth, ceil(bounding.width) + 6)
        let totalWidth = max(Self.minWidth, min(capWidth, measuredWidth + chromeWidth))
        let totalHeight = max(34, clampedHeight + Self.verticalPadding * 2)
        return CGSize(width: totalWidth, height: totalHeight)
    }

    func update(text: String, isFinal: Bool, source: String, autoHideAfter: TimeInterval = 4.0, onAutoHide: (() -> Void)? = nil) {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else {
            hideImmediate()
            return
        }

        hideWorkItem?.cancel()
        hideWorkItem = nil

        currentText = trimmed
        isFinalCaption = isFinal
        sourceKind = source

        textField.stringValue = trimmed
        textField.textColor = isFinal ? .white : NSColor.white.withAlphaComponent(0.84)

        let symbolName = source == "text" ? "text.bubble.fill" : (isFinal ? "checkmark.circle.fill" : "waveform")
        badge.image = NSImage(systemSymbolName: symbolName, accessibilityDescription: nil)?
            .withSymbolConfiguration(.init(pointSize: 12.5, weight: .semibold))
        badge.contentTintColor = isFinal
            ? NSColor(srgbRed: 0.30, green: 0.88, blue: 0.65, alpha: 1.0)
            : NSColor(srgbRed: 0.35, green: 0.82, blue: 1.0, alpha: 1.0)

        if !isFinal {
            liveDot.isHidden = false
            if liveDot.animation(forKey: "captionPulse") == nil {
                let pulse = CABasicAnimation(keyPath: "opacity")
                pulse.fromValue = 0.35
                pulse.toValue = 1.0
                pulse.duration = 0.75
                pulse.autoreverses = true
                pulse.repeatCount = .infinity
                liveDot.add(pulse, forKey: "captionPulse")
            }
        } else {
            liveDot.removeAnimation(forKey: "captionPulse")
            liveDot.isHidden = true
        }

        let wasHidden = isHidden
        isHidden = false
        if wasHidden {
            alphaValue = 0
            NSAnimationContext.runAnimationGroup { ctx in
                ctx.duration = 0.14
                animator().alphaValue = 1
            }
        } else {
            alphaValue = 1
        }

        needsLayout = true
        layoutSubtreeIfNeeded()

        if isFinal && autoHideAfter > 0 {
            let work = DispatchWorkItem { [weak self] in
                guard let self else { return }
                self.fadeOutAndHide(completion: onAutoHide)
            }
            hideWorkItem = work
            DispatchQueue.main.asyncAfter(deadline: .now() + autoHideAfter, execute: work)
        }
    }

    override func layout() {
        super.layout()
        glass.frame = bounds
        let iconSize: CGFloat = Self.iconWidth
        let iconY = round((bounds.height - iconSize) / 2)
        badge.frame = NSRect(x: Self.horizontalPadding, y: iconY, width: iconSize, height: iconSize)
        liveDot.position = CGPoint(x: badge.frame.maxX - 1, y: badge.frame.maxY - 1)

        let textX = Self.horizontalPadding + iconSize + Self.iconSpacing
        let textW = max(24, bounds.width - textX - Self.horizontalPadding)
        let textH = max(18, bounds.height - Self.verticalPadding * 2)
        textField.frame = NSRect(x: textX, y: round((bounds.height - textH) / 2), width: textW, height: textH)
    }

    func fadeOutAndHide(completion: (() -> Void)? = nil) {
        hideWorkItem?.cancel()
        hideWorkItem = nil
        guard !isHidden else { return }
        NSAnimationContext.runAnimationGroup({ ctx in
            ctx.duration = 0.22
            animator().alphaValue = 0
        }, completionHandler: { [weak self] in
            DispatchQueue.main.async {
                guard let self, self.alphaValue <= 0.02 else { return }
                self.isHidden = true
                self.currentText = ""
                self.liveDot.removeAnimation(forKey: "captionPulse")
                self.liveDot.isHidden = true
                completion?()
            }
        })
    }

    func hideImmediate() {
        hideWorkItem?.cancel()
        hideWorkItem = nil
        liveDot.removeAnimation(forKey: "captionPulse")
        liveDot.isHidden = true
        currentText = ""
        alphaValue = 0
        isHidden = true
    }
}
