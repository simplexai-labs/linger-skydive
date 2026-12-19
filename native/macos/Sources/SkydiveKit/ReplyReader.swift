import AppKit

/// An overflow affordance for replies that do not fit the transient platter.
/// Short replies still pass all mouse events through to the desktop.
final class ReplyReader: NSView {
    private let button = NSButton(title: "Show Full Reply", target: nil, action: nil)
    private let scroll = NSScrollView()
    private let text = NSTextView()
    private(set) var expanded = false
    var changed: (() -> Void)?

    override init(frame: NSRect) {
        super.init(frame: frame)
        isHidden = true
        button.setAccessibilityIdentifier("skydive.reply.more")
        button.target = self
        button.action = #selector(toggle)
        button.isBordered = false
        button.font = .systemFont(ofSize: 12, weight: .medium)
        button.contentTintColor = .white
        button.appearance = NSAppearance(named: .darkAqua)
        addSubview(button)
        scroll.borderType = .noBorder
        scroll.drawsBackground = false
        scroll.hasVerticalScroller = true
        scroll.scrollerStyle = .overlay
        scroll.isHidden = true
        text.setAccessibilityIdentifier("skydive.reply.text")
        text.isRichText = false
        text.isEditable = false
        text.isSelectable = false
        text.drawsBackground = false
        text.textContainerInset = .zero
        text.textContainer?.lineFragmentPadding = 0
        text.isHorizontallyResizable = false
        text.isVerticallyResizable = true
        text.textContainer?.widthTracksTextView = true
        text.textContainer?.heightTracksTextView = false
        scroll.documentView = text
        addSubview(scroll)
    }

    required init?(coder: NSCoder) { nil }

    @objc private func toggle() {
        guard !isHiddenOrHasHiddenAncestor else { return }
        expanded.toggle()
        changed?()
    }

    func reset() {
        isHidden = true
        expanded = false
        scroll.isHidden = true
        text.string = ""
    }

    func update(_ content: NSAttributedString, size: CGSize) {
        isHidden = false
        frame = CGRect(origin: .zero, size: size)
        button.title = expanded ? "Close Reply" : "Show Full Reply"
        button.frame = NSRect(x: (size.width - 142) / 2, y: 7, width: 142, height: 24)
        let first = scroll.isHidden
        scroll.isHidden = !expanded
        guard expanded else { return }
        let offset = first ? 0 : scroll.contentView.bounds.minY
        scroll.frame = CGRect(x: 18, y: 39, width: size.width - 36, height: size.height - 52)
        let width = scroll.contentSize.width
        text.setFrameSize(NSSize(width: width, height: scroll.contentSize.height))
        text.textStorage?.setAttributedString(content)
        if let manager = text.layoutManager, let container = text.textContainer {
            manager.ensureLayout(for: container)
            text.setFrameSize(NSSize(width: width, height: max(scroll.contentSize.height,
                ceil(manager.usedRect(for: container).height))))
        }
        scroll.contentView.scroll(to: CGPoint(x: 0, y: min(offset, text.frame.height - scroll.contentSize.height)))
        scroll.reflectScrolledClipView(scroll.contentView)
    }

    func containsControl(_ point: NSPoint, in root: NSView) -> Bool {
        guard !isHiddenOrHasHiddenAncestor else { return false }
        let local = convert(point, from: root)
        return button.frame.contains(local) || (expanded && scroll.frame.contains(local))
    }

    override func hitTest(_ point: NSPoint) -> NSView? {
        guard let superview, containsControl(point, in: superview) else { return nil }
        return super.hitTest(point)
    }
}

