import AppKit
import MetalKit

/// A self-contained translucent six-lobed surface. No bundled model or remote assets.
final class BlossomView: NSView, MTKViewDelegate {
    private var surface: MTKView?
    private var commands: MTLCommandQueue?
    private var mesh: BlossomMesh?
    private var speech = BlossomSpeech()
    private var pipeline: MTLRenderPipelineState?
    private let available = DispatchSemaphore(value: 2)
    private var fallback: NSImageView?
    private var listening = false

    override init(frame: CGRect) {
        super.init(frame: frame)
        if let gpu = MTLCreateSystemDefaultDevice(), let queue = gpu.makeCommandQueue(), let grid = BlossomMesh(gpu),
           let rendering = try? Self.makePipeline(gpu) {
            let view = MTKView(frame: bounds, device: gpu)
            view.autoresizingMask = [.width, .height]
            view.layer?.isOpaque = false
            view.clearColor = MTLClearColorMake(0, 0, 0, 0)
            view.isPaused = true
            view.preferredFramesPerSecond = 60
            view.delegate = self
            addSubview(view)
            mesh = grid
            commands = queue
            pipeline = rendering
            surface = view
        } else {
            let symbol = NSImageView(frame: bounds)
            symbol.image = NSImage(systemSymbolName: "camera.macro", accessibilityDescription: nil)
            symbol.imageScaling = .scaleProportionallyUpOrDown
            symbol.contentTintColor = .controlAccentColor
            symbol.autoresizingMask = [.width, .height]
            addSubview(symbol)
            fallback = symbol
        }
    }

    required init?(coder: NSCoder) { nil }

    func update(visible: Bool, listening: Bool, level: Double) {
        isHidden = !visible
        self.listening = listening
        if visible && listening { speech.update(level: level, at: CACurrentMediaTime()) }
        else { speech = BlossomSpeech() }
        let frozen = NSWorkspace.shared.accessibilityDisplayShouldReduceMotion
        surface?.isPaused = !visible || frozen
        if visible && frozen { surface?.draw() }
    }

    static func makePipeline(_ gpu: MTLDevice) throws -> MTLRenderPipelineState {
        let library = try gpu.makeLibrary(source: BlossomMesh.shader, options: nil)
        let desc = MTLRenderPipelineDescriptor()
        desc.vertexFunction = library.makeFunction(name: "surfaceVertex")
        desc.fragmentFunction = library.makeFunction(name: "blossom")
        desc.colorAttachments[0].pixelFormat = .bgra8Unorm
        return try gpu.makeRenderPipelineState(descriptor: desc)
    }

    func mtkView(_ view: MTKView, drawableSizeWillChange size: CGSize) {}
    func draw(in view: MTKView) {
        guard let pipeline, let commands, available.wait(timeout: .now()) == .success else { return }
        guard let pass = view.currentRenderPassDescriptor, let drawable = view.currentDrawable,
              let command = commands.makeCommandBuffer(), let encoder = command.makeRenderCommandEncoder(descriptor: pass)
        else { available.signal(); return }
        encodeCurrentFrame(encoder, pipeline: pipeline, width: view.drawableSize.width)
        command.addCompletedHandler { [available] _ in available.signal() }
        command.present(drawable)
        command.commit()
    }

    func encodeCurrentFrame(_ encoder: MTLRenderCommandEncoder, pipeline: MTLRenderPipelineState, width: CGFloat) {
        let reduced = NSWorkspace.shared.accessibilityDisplayShouldReduceMotion
        let now = CACurrentMediaTime()
        Self.encode(encoder, pipeline: pipeline, time: reduced ? 0 : now,
                    listening: listening, level: speech.value(at: now, instant: reduced),
                    width: width, mesh: mesh)
    }

    static func encode(_ encoder: MTLRenderCommandEncoder, pipeline: MTLRenderPipelineState,
                       time: Double, listening: Bool, level: Double, width: CGFloat, mesh: BlossomMesh? = nil) {
        defer { encoder.endEncoding() }
        guard let grid = mesh ?? BlossomMesh(pipeline.device) else { return }
        var uniforms = SIMD4<Float>(Float(time.truncatingRemainder(dividingBy: 1024)),
            listening ? 1 : 0, Float(level), Float(width))
        encoder.setRenderPipelineState(pipeline)
        encoder.setVertexBuffer(grid.vertices, offset: 0, index: 0)
        encoder.setVertexBytes(&uniforms, length: MemoryLayout.size(ofValue: uniforms), index: 1)
        encoder.setFragmentBytes(&uniforms, length: MemoryLayout.size(ofValue: uniforms), index: 0)
        encoder.drawIndexedPrimitives(type: .triangle, indexCount: grid.count, indexType: .uint16,
                                      indexBuffer: grid.indices, indexBufferOffset: 0)
    }
}

struct BlossomSpeech {
    private(set) var speaking = false
    private var initial = 0.0
    private var started = 0.0
    private var amplitude = 0.0

    mutating func update(level: Double, at now: Double) {
        let next = min(1, max(0, level))
        let active = next >= (speaking ? 0.04 : 0.08)
        if active != speaking {
            initial = value(at: now)
            started = now
            speaking = active
        }
        amplitude = next
    }

    func value(at now: Double, instant: Bool = false) -> Double {
        let u = instant ? 1 : min(1, max(0, (now - started) / 0.42))
        let target = speaking ? 0.46 + amplitude * 0.42 : 0
        return initial + (target - initial) * u * u * (3 - 2 * u)
    }
}

final class WorkingPill: NSView {
    static let captionHeight: CGFloat = 28
    private let label = NSTextField(labelWithString: "")
    private let glass = OverlayGlassHelper.makeLiquidGlassBackdrop(frame: .zero, cornerRadius: 14)
    private let blossom = BlossomView(frame: .zero)
    private let stop = NSButton(frame: .zero)
    private let editor = NSButton(frame: .zero)
    var onStop: (() -> Void)?
    var onEdit: (() -> Void)?
    private(set) var standalone = false
    private var state = WorkingPillState()
    private var scheduled: DispatchWorkItem?
    private var current = BuddyState.idle
    private var rawText = ""
    private var active = false
    private var level = 0.0
    var captionText: String { label.stringValue }

    override init(frame: CGRect) {
        super.init(frame: frame)
        wantsLayer = true
        layer?.shadowColor = NSColor.black.cgColor
        layer?.shadowOpacity = 0.14
        layer?.shadowRadius = 10
        layer?.shadowOffset = CGSize(width: 0, height: -2)
        label.font = .systemFont(ofSize: 11, weight: .medium)
        label.alignment = .center
        label.lineBreakMode = .byTruncatingTail
        label.maximumNumberOfLines = 1
        label.textColor = .labelColor
        // Only the container grows for the orb. Stretching this backdrop would
        // cover the orb when switching directly from a caption to voice.
        glass.autoresizingMask = []
        addSubview(glass)
        addSubview(label)
        addSubview(blossom)
        for button in [stop, editor] {
            button.isBordered = false
            button.imagePosition = .imageOnly
            button.title = ""
            button.target = self
            addSubview(button)
        }
        stop.image = NSImage(systemSymbolName: "stop.circle.fill", accessibilityDescription: nil)?
            .withSymbolConfiguration(.init(pointSize: 16, weight: .semibold))
        stop.action = #selector(stopVoice)
        stop.setAccessibilityLabel("Stop")
        stop.toolTip = "Stop"
        let path = AgentCursorView.pointerPath()
        editor.image = NSImage(size: NSSize(width: 20, height: 20), flipped: false) { _ in
            guard let context = NSGraphicsContext.current?.cgContext else { return false }
            context.translateBy(x: 1, y: 19)
            context.scaleBy(x: 0.91, y: 0.91)
            context.addPath(path)
            context.setFillColor(NSColor(srgbRed: 0.04, green: 0.09, blue: 0.16, alpha: 0.94).cgColor)
            context.fillPath()
            return true
        }
        editor.action = #selector(typeInstead)
        editor.setAccessibilityLabel("Type to Skydive")
        editor.toolTip = "Type to Skydive"
        isHidden = true
    }

    required init?(coder: NSCoder) { nil }

    @objc private func stopVoice() { onStop?() }
    @objc private func typeInstead() { onEdit?() }

    func containsControl(_ point: NSPoint) -> Bool {
        guard standalone, !isHidden else { return false }
        let local = convert(point, from: superview)
        return (!editor.isHidden && editor.frame.contains(local)) || (!stop.isHidden && stop.frame.contains(local))
    }

    override func hitTest(_ point: NSPoint) -> NSView? {
        guard containsControl(point) else { return nil }
        return super.hitTest(point)
    }

    func display(_ status: BuddyState, caption: String, visible: Bool, level: Double, standalone: Bool) {
        self.standalone = standalone
        current = status
        self.level = level
        rawText = caption
        active = visible
        tick()
    }

    func soundLevel(_ level: Double) {
        self.level = level
        guard !isHidden, current == .listening || standalone else { return }
        blossom.update(visible: true, listening: true, level: level)
    }

    private func tick() {
        scheduled?.cancel()
        let previous = state.phase
        let now = CACurrentMediaTime()
        state.advance(standalone ? .listening : current, visible: active, now: now)
        if previous != state.phase { layer?.removeAnimation(forKey: "bloom") }
        isHidden = state.phase == .hidden
        let showOrb = standalone || state.phase == .blossom || state.phase == .delaying
            || state.phase == .returningToStandby || state.phase == .visible && current == .listening
        let showCaption = state.phase == .visible
        let reduced = NSWorkspace.shared.accessibilityDisplayShouldReduceMotion
        glass.isHidden = !showCaption
        label.isHidden = !showCaption
        label.stringValue = rawText
        // NSTextField includes its own side bearings. Reserve the trailing
        // stop symbol only in voice mode and leave its hit area at 24 points.
        let extra: CGFloat = standalone ? 18 : 0
        let inset: CGFloat = standalone ? 8 : 9.5
        let pillWidth = min(max(68, bounds.width), max(68, ceil(label.intrinsicContentSize.width) + 2 * inset + extra))
        glass.frame = CGRect(x: bounds.midX - pillWidth / 2, y: 0, width: pillWidth, height: Self.captionHeight)
        // TextKit reserves an additional two points at each edge when tail
        // truncation is enabled, even at the intrinsic width.
        let textInset = inset - 2
        label.frame = CGRect(x: glass.frame.minX + textInset + (standalone ? 0.5 : 0), y: 5,
                             width: pillWidth - 2 * textInset - extra, height: 16)
        let size: CGFloat = standalone || current == .listening ? 56 : Self.captionHeight
        blossom.frame = CGRect(x: bounds.midX - size / 2, y: showCaption ? 21 : 0, width: size, height: size)
        blossom.update(visible: showOrb, listening: current == .listening || standalone, level: level)
        stop.isHidden = !standalone
        editor.isHidden = !standalone
        // During an action the pointer leaves the orb for the target. The hit
        // region still leads back to the editor while the task is running.
        editor.imagePosition = current == .working || current == .thinking ? .noImage : .imageOnly
        stop.frame = NSRect(x: glass.frame.maxX - 26, y: 2, width: 24, height: 24)
        editor.frame = blossom.frame
        guard let until = state.deadline else { return }
        if !reduced && showOrb && previous != state.phase {
            let fade = CABasicAnimation(keyPath: "opacity")
            let returning = state.phase == .returningToStandby
            fade.fromValue = returning ? 1 : 0.25
            fade.toValue = returning ? 0 : 1
            fade.duration = returning ? max(0, until - now) : 0.12
            layer?.add(fade, forKey: "bloom")
        }
        let work = DispatchWorkItem { [weak self] in self?.tick() }
        scheduled = work
        DispatchQueue.main.asyncAfter(deadline: .now() + max(0, until - now), execute: work)
    }
}
