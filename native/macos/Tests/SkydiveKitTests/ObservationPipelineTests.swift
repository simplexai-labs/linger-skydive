import AppKit
import CoreGraphics
import XCTest
@testable import SkydiveKit

final class ObservationPipelineTests: XCTestCase {
    @MainActor
    func testAppKitPasswordLengthCannotChangeMaskedPixelsOrExportedControls() throws {
        // Keep the entire source in this test. No WindowServer capture or
        // application accessibility query touches the user's desktop.
        _ = NSApplication.shared
        let panel = NSPanel(contentRect: NSRect(x: 0, y: 0, width: 448, height: 160),
                            styleMask: [.borderless, .nonactivatingPanel], backing: .buffered, defer: false)
        final class PracticeSurface: NSView {
            override func draw(_ dirtyRect: NSRect) {
                NSColor.white.setFill()
                bounds.fill()
            }
        }
        let root = PracticeSurface(frame: panel.contentLayoutRect)
        panel.contentView = root
        root.appearance = NSAppearance(named: .aqua)
        let caption = NSButton(title: "Practice settings", target: nil, action: nil)
        caption.frame = NSRect(x: 24, y: 96, width: 248, height: 22)
        root.addSubview(caption)
        let field = NSSecureTextField(frame: NSRect(x: 24, y: 24, width: 320, height: 26))
        root.addSubview(field)
        // NSTextField is an ignored container. AppKit publishes its cell.
        let exposed = try XCTUnwrap(NSAccessibility.unignoredDescendant(of: field) as? NSAccessibilityProtocol)
        let role = try XCTUnwrap(exposed.accessibilityRole()?.rawValue)
        let subrole = exposed.accessibilitySubrole()?.rawValue
        XCTAssertTrue(exposed.isAccessibilityElement())
        XCTAssertEqual(subrole, "AXSecureTextField")
        let sensitive = AXSecurityFilter.isSecureNode(role: role, subrole: subrole)
        XCTAssertTrue(sensitive)
        let location = CGRect(x: field.frame.minX, y: root.bounds.maxY - field.frame.maxY,
                              width: field.frame.width, height: field.frame.height)
        func observe(_ synthetic: String) throws -> (Data, Data, Data) {
            field.stringValue = synthetic
            root.layoutSubtreeIfNeeded()
            let bitmap = try XCTUnwrap(root.bitmapImageRepForCachingDisplay(in: root.bounds))
            root.cacheDisplay(in: root.bounds, to: bitmap)
            let input = try XCTUnwrap(bitmap.cgImage)
            let masked = try XCTUnwrap(CaptureRedaction.masking(input, in: root.bounds,
                fields: sensitive ? [location] : []))
            let unmasked = try XCTUnwrap(ScreenCaptureManager.encodeJPEG(cgImage: input, quality: 0.82))
            let safe = try XCTUnwrap(ScreenCaptureManager.encodeJPEG(cgImage: masked, quality: 0.82))
            let decoded = try XCTUnwrap(NSBitmapImageRep(data: safe))
            func brightness(x: Int, y: Int) -> CGFloat {
                decoded.colorAt(x: x, y: y)?.usingColorSpace(.deviceRGB)?.greenComponent ?? .nan
            }
            XCTAssertGreaterThan(brightness(x: 8, y: 8), 0.85)
            XCTAssertLessThan(brightness(x: decoded.pixelsWide / 3, y: decoded.pixelsHigh * 3 / 4), 0.05)
            // A misbehaving accessibility provider can return a value. The
            // export must still omit it, its label and its descendants.
            let privateEntry = AXRawNode(role: role, subrole: subrole, name: "Private control",
                value: synthetic, bounds: [24, 110, 320, 26], children: [
                    AXRawNode(role: "AXStaticText", name: synthetic, bounds: [30, 111, 15, 14])
                ])
            let publicEntry = AXRawNode(role: "AXButton", name: caption.title,
                bounds: [24, 42, 248, 22], actions: ["AXPress"])
            let tree = AXRawNode(role: "AXWindow", name: "Practice", children: [
                publicEntry, AXRawNode(role: "AXGroup", name: "", children: [privateEntry])
            ])
            let compact = try XCTUnwrap(AXTreeCompactor.compact(root: tree))
            let entries = AXSecurityFilter.flatten(root: compact).entries
            XCTAssertTrue(entries.contains { $0.name == caption.title })
            let json = try JSONEncoder().encode(entries)
            XCTAssertNil(json.range(of: Data(synthetic.utf8)))
            XCTAssertNil(json.range(of: Data("Private control".utf8)))
            return (unmasked, safe, json)
        }
        let a = try observe("example")
        let b = try observe("example with a much longer value")
        XCTAssertNotEqual(a.0, b.0, "Unmasked raster must distinguish lengths")
        XCTAssertEqual(a.1, b.1)
        let entries = try JSONDecoder().decode([AXElementEntry].self, from: a.2)
        XCTAssertEqual(entries, try JSONDecoder().decode([AXElementEntry].self, from: b.2))
        XCTAssertFalse(panel.isVisible)
        if let dir = ProcessInfo.processInfo.environment["SKYDIVE_SNAPSHOT_DIR"], sensitive, a.1 == b.1,
           entries.allSatisfy({ $0.name == caption.title || $0.name == "Practice" || $0.name.isEmpty }),
           entries.allSatisfy({ $0.value == nil }) {
            let out = URL(fileURLWithPath: dir)
            let masked = try XCTUnwrap(NSBitmapImageRep(data: a.1))
            let json = try JSONSerialization.data(withJSONObject: [
                "width": masked.pixelsWide, "height": masked.pixelsHigh,
                "elements": try JSONSerialization.jsonObject(with: a.2)
            ])
            try a.1.write(to: out.appendingPathComponent("masked-practice.jpg"))
            try json.write(to: out.appendingPathComponent("masked-controls.json"))
        }
    }

    func testMenuAndDraftSuspendFramesIndependentlyAndRejectAQueuedSampleAfterReopening() {
        var gate = ComposerCaptureGate()
        XCTAssertTrue(gate.accepts(0))
        XCTAssertTrue(gate.change(.composing, active: true, now: 1))
        XCTAssertFalse(gate.change(.menu, active: true, now: 2))
        XCTAssertFalse(gate.change(.composing, active: false, now: 3))
        XCTAssertFalse(gate.accepts(4))
        XCTAssertFalse(gate.change(.hostUI, active: true, now: 4))
        XCTAssertFalse(gate.change(.menu, active: false, now: 4.5))
        XCTAssertFalse(gate.accepts(4.9))
        XCTAssertTrue(gate.change(.hostUI, active: false, now: 5))
        XCTAssertFalse(gate.accepts(4.99))
        XCTAssertTrue(gate.accepts(5))
        XCTAssertFalse(gate.change(.menu, active: false, now: 7))
        XCTAssertTrue(gate.accepts(6))
    }

    private func image(width: Int, height: Int, shade: CGFloat) throws -> CGImage {
        let context = try XCTUnwrap(CaptureRedaction.context(width: width, height: height))
        context.setFillColor(gray: shade, alpha: 1)
        context.fill(CGRect(x: 0, y: 0, width: width, height: height))
        return try XCTUnwrap(context.makeImage())
    }

    private func intensity(_ image: CGImage, x: Int, y: Int) throws -> Int {
        let data = try XCTUnwrap(image.dataProvider?.data)
        let bytes = try XCTUnwrap(CFDataGetBytePtr(data))
        return Int(bytes[y * image.bytesPerRow + x * 4])
    }

    func testLandscapePrimaryReservesRightStripWithGrayFallbackAndTileBudget() throws {
        let displays = [
            DisplayDescriptor(displayId: 7, rect: [-800, -100, 800, 450], scale: 1, isActive: false),
            DisplayDescriptor(displayId: 5, rect: [0, 0, 1024, 768], scale: 2, isActive: true),
            DisplayDescriptor(displayId: 6, rect: [1024, 200, 450, 800], scale: 1, isActive: false),
        ]
        let source = try image(width: 2048, height: 1536, shade: 1)
        for budget in [TileBudgetScaler.cruiseCap, TileBudgetScaler.inspectCap] {
            let result = try XCTUnwrap(DisplayMosaic.compose(
                activeID: 5, primary: source, displays: displays,
                thumbnails: [7: try image(width: 160, height: 90, shade: 0)], budget: budget))
            XCTAssertEqual(result.layout.slots.map(\.id), [7, 5, 6])
            XCTAssertEqual(result.tiles.map(\.id), [5, 7, 6])
            XCTAssertLessThanOrEqual(TileBudgetScaler.tileCount(width: result.image.width, height: result.image.height), budget)
            XCTAssertEqual(result.tiles.first?.rect.minY, 0)
            XCTAssertEqual(result.tiles[0].rect.height, CGFloat(result.image.height))
            XCTAssertEqual(result.tiles[0].rect.width + 112, CGFloat(result.image.width))
            XCTAssertGreaterThanOrEqual(result.tiles[1].rect.minX, result.tiles[0].rect.maxX)
            XCTAssertLessThan(result.tiles[1].rect.maxY, result.tiles[2].rect.minY)
            let values = try result.tiles.map { try intensity(result.image, x: Int($0.rect.midX), y: Int($0.rect.midY)) }
            XCTAssertEqual(values[0], 255)
            XCTAssertEqual(values[1], 0)
            XCTAssertEqual(values[2], 115, accuracy: 1)
        }
    }

    func testRedactionInQuartzCoordinatesWorksAtNegativeOriginsAndRetinaScale() throws {
        let source = try image(width: 200, height: 200, shade: 1)
        let filtered = try XCTUnwrap(CaptureRedaction.masking(source, in: CGRect(x: -100, y: -50, width: 100, height: 100),
            fields: [CGRect(x: -90, y: -40, width: 20, height: 10), CGRect(x: 400, y: 500, width: 30, height: 30)]))
        XCTAssertEqual(try intensity(filtered, x: 30, y: 25), 0)
        XCTAssertEqual(try intensity(filtered, x: 16, y: 18), 0)
        XCTAssertEqual(try intensity(filtered, x: 30, y: 175), 255)
        XCTAssertEqual(try intensity(source, x: 30, y: 25), 255)
    }

    func testReceiptRequiresTwoDistinctPostActionImagesOfSameGeneration() {
        let waiter = ActionReceiptWaiter(commandID: "demo", frameGen: 4, machine: ActionSettlerStateMachine(
            baselineGrid: [0, 0], targetPID: 23, startedAtMs: 100, timeoutMs: 250))
        XCTAssertFalse(waiter.publish(grid: [9, 9], seq: 4, generation: 4, capturedAt: 99))
        XCTAssertTrue(waiter.publish(grid: [9, 9], seq: 5, generation: 4, capturedAt: 110))
        XCTAssertFalse(waiter.publish(grid: [9, 9], seq: 5, generation: 4, capturedAt: 111))
        XCTAssertFalse(waiter.publish(grid: [9, 9], seq: 6, generation: 4, capturedAt: 109))
        XCTAssertFalse(waiter.publish(grid: [9, 9], seq: 6, generation: 4, capturedAt: 120))
        XCTAssertEqual(waiter.wait(), .settled(reason: .framesStable, settledFrameSeq: 6, settleMs: 20))
    }

    func testTimeoutAndDisplaySwitchNeverInventSettledSequence() {
        let machine = ActionSettlerStateMachine(baselineGrid: [0], targetPID: 7, startedAtMs: 100, timeoutMs: 50)
        let waiter = ActionReceiptWaiter(commandID: "demo", frameGen: 3, machine: machine)
        XCTAssertFalse(waiter.publish(grid: [9], seq: 1, generation: 3, capturedAt: 151))
        XCTAssertEqual(waiter.wait(), .timedOut(elapsed: 51))
        let switched = ActionReceiptWaiter(commandID: "demo", frameGen: 3, machine: machine)
        XCTAssertFalse(switched.publish(grid: [9], seq: 1, generation: 4, capturedAt: 110))
        XCTAssertEqual(switched.wait(), .pending)
    }

    func testSecureFieldsAndDuplicatedSiblingTextAreRemovedBeforeCompaction() throws {
        let rect: [Double] = [20, 20, 120, 40]
        for role in ["NSSecureTextField", "AXSecureTextField"] {
            XCTAssertTrue(AXSecurityFilter.isSecureNode(role: role, subrole: nil))
            let sensitive = AXRawNode(role: "AXGroup", name: "", children: [
                AXRawNode(role: "AXTextField", subrole: role, name: "Secret", value: "hidden", bounds: rect),
                AXRawNode(role: "AXStaticText", name: "hidden", value: "hidden", bounds: rect),
            ])
            let root = AXRawNode(role: "AXWindow", name: "Sample", children: [sensitive])
            let result = try XCTUnwrap(AXTreeCompactor.compact(root: root))
            XCTAssertFalse(String(describing: result).contains("hidden"))
            XCTAssertFalse(String(describing: result).contains(role))
        }
    }

    func testCompactionKeepsSeparateTextLinesAndValueOnlyAnnotationTargets() throws {
        let date: [Double] = [325, 451, 113, 46]
        let root = AXRawNode(role: "AXWindow", name: "Event", children: [
            AXRawNode(role: "AXStaticText", name: "19:30", bounds: [325, 338, 347, 28], sourceIndex: 2),
            AXRawNode(role: "AXStaticText", name: "Concert", bounds: [325, 388, 347, 42], sourceIndex: 3),
            AXRawNode(role: "AXStaticText", name: "", value: "7 月 16 日", bounds: date, sourceIndex: 4),
        ])
        let result = try XCTUnwrap(AXTreeCompactor.compact(root: root))
        XCTAssertEqual(result.children.compactMap(\.sourceIndex), [2, 3, 4])
        XCTAssertEqual(result.children.last?.value, "7 月 16 日")
        XCTAssertEqual(result.children.last?.bounds, date)
    }

    func testCompactionKeepsSourceHandleAndOmitsLinkSecrets() throws {
        let rect: [Double] = [10, 10, 120, 28]
        let root = AXRawNode(role: "AXWindow", name: "Window", children: [
            AXRawNode(role: "AXStaticText", name: "Title", bounds: rect, sourceIndex: 1),
            AXRawNode(role: "AXTextField", name: "", bounds: rect, sourceIndex: 2),
            AXRawNode(role: "AXButton", name: "", bounds: rect, actions: ["AXPress"], children: [
                AXRawNode(role: "AXStaticText", name: "Continue", bounds: rect, sourceIndex: 4),
            ], sourceIndex: 3),
            AXRawNode(role: "AXStaticText", name: "Entry", bounds: rect, sourceIndex: 5),
            AXRawNode(role: "AXStaticText", name: "Entry", bounds: rect, sourceIndex: 6),
            AXRawNode(role: "AXLink", name: "Help", bounds: rect, sourceIndex: 7,
                      link: "https://example.org/path?token=hidden"),
        ])
        let result = try XCTUnwrap(AXTreeCompactor.compact(root: root))
        XCTAssertEqual(result.children.compactMap(\.sourceIndex), [2, 3, 5, 7])
        XCTAssertEqual(result.children.map(\.name), ["Title", "Continue", "Entry", "[Help](https://example.org)"])
    }
}

extension ObservationPipelineTests {
    func testWindowTrackingFollowsNegativeScreenOriginAndRestoresOnlyOriginalWindow() {
        let window = InkWindow(id: 4, pid: 12, frame: CGRect(x: 100, y: 50, width: 450, height: 300))
        let mark = InkTracking(anchor: CGPoint(x: 200, y: 90), windows: [window])
        let moved = InkWindow(id: 4, pid: 12, frame: CGRect(x: -400, y: -100, width: 450, height: 300))
        let cover = InkWindow(id: 9, pid: 44, frame: CGRect(x: -350, y: -80, width: 90, height: 90))
        XCTAssertEqual(mark.translation(in: [window]), CGPoint.zero)
        XCTAssertEqual(mark.translation(in: [moved, cover]), CGPoint(x: -500, y: 150))
        XCTAssertNil(mark.translation(in: [cover, moved]))
        XCTAssertNil(mark.translation(in: []))
        XCTAssertNil(mark.translation(in: [InkWindow(id: 4, pid: 11, frame: moved.frame)]))
        XCTAssertEqual(mark.translation(in: [moved]), CGPoint(x: -500, y: 150))
    }

    func testInkPayloadKeepsPointsAndAnglesOnWire() throws {
        let payload = try JSONDecoder().decode(InkDrawPayload.self, from: Data(
            #"{"shape":"ink","rect":[50,70,1,1],"points":[[50,70],[80,90]],"tool":"pen7","ttl_ms":30000}"#.utf8))
        XCTAssertEqual(payload.tool, "pen7")
        XCTAssertEqual(payload.points, [[50, 70], [80, 90]])
        let arc = try JSONDecoder().decode(InkDrawPayload.self, from: Data(
            #"{"shape":"arc","rect":[50,70,80,80],"angles":[10,120],"ttl_ms":8000}"#.utf8))
        XCTAssertEqual(arc.angles, [10, 120])
    }

    @MainActor
    func testRasterInkPreservesMixedScriptTextAndParagraphDirection() throws {
        let text = "مرحبا 123 بالعالم\nEnglish 中文\nשלום עולם"
        let label = RasterInkSurface.attributedLabel(text, color: .labelColor)
        XCTAssertEqual(label.string, text)
        func isRTL(_ needle: String) -> Bool {
            let offset = (text as NSString).range(of: needle).location
            let style = label.attribute(.paragraphStyle, at: offset, effectiveRange: nil) as? NSParagraphStyle
            return style?.baseWritingDirection == .rightToLeft
        }
        XCTAssertTrue(isRTL("123"))
        XCTAssertFalse(isRTL("中文"))
        XCTAssertTrue(isRTL("שלום"))
        let raster = try XCTUnwrap(RasterInkSurface(
            tool: "text1", points: [CGPoint(x: 20, y: 175)], text: text, color: .black,
            clip: CGRect(x: 0, y: 0, width: 250, height: 200), backingScale: 2))
        let image = try XCTUnwrap(raster.layer.contents) as! CGImage
        let bytes = try XCTUnwrap(image.dataProvider?.data)
        let pixels = try XCTUnwrap(CFDataGetBytePtr(bytes))
        XCTAssertTrue(stride(from: 3, to: CFDataGetLength(bytes), by: 4).contains { pixels[$0] > 0 })
    }

    @MainActor
    func testRasterStrokeErasesOnlyTheMovedTargetPixels() async throws {
        let stroke = try XCTUnwrap(RasterInkSurface(
            tool: "pen6", points: [CGPoint(x: 50, y: 50), CGPoint(x: 150, y: 50)], text: nil,
            color: nil, clip: CGRect(x: 0, y: 0, width: 400, height: 300), backingScale: 2))
        XCTAssertFalse(stroke.isComplete)
        stroke.advance(to: .greatestFiniteMagnitude)
        XCTAssertTrue(stroke.isComplete)
        func alpha(_ x: CGFloat) throws -> UInt8 {
            let raw = try XCTUnwrap(stroke.layer.contents)
            let image = raw as! CGImage
            let data = try XCTUnwrap(image.dataProvider?.data)
            let bytes = try XCTUnwrap(CFDataGetBytePtr(data))
            let row = Int((stroke.layer.frame.maxY - 50) * 2)
            let column = Int((x - stroke.layer.frame.minX) * 2)
            return bytes[row * image.bytesPerRow + column * 4 + 3]
        }
        XCTAssertGreaterThan(try alpha(100), 0)
        stroke.erase(points: [CGPoint(x: 200, y: 70)], translation: CGPoint(x: 100, y: 20))
        XCTAssertEqual(try alpha(100), 0)
        XCTAssertGreaterThan(try alpha(70), 0)
        XCTAssertGreaterThan(try alpha(130), 0)
        XCTAssertLessThan(stroke.byteCount, 50_000)
    }
}

extension ObservationPipelineTests {
    @MainActor
    func testLassoCopiesOnlyRasterPixelsAndPreservesTheRestAfterScaling() async throws {
        let clip = CGRect(x: 0, y: 0, width: 400, height: 300)
        let stroke = try XCTUnwrap(RasterInkSurface(
            tool: "pen2", points: [CGPoint(x: 50, y: 50), CGPoint(x: 150, y: 50)],
            text: nil, color: nil, clip: clip, backingScale: 2))
        let fragment = try XCTUnwrap(RasterInkSurface.select(points: [
            CGPoint(x: 80, y: 40), CGPoint(x: 120, y: 40), CGPoint(x: 120, y: 60), CGPoint(x: 80, y: 60),
        ], clip: clip, scale: 2, sources: [(stroke, .zero)]))
        XCTAssertEqual(fragment.bounds, CGRect(x: 80, y: 40, width: 40, height: 20))
        let paste = try XCTUnwrap(RasterInkSurface(fragment: fragment, in: fragment.bounds))
        paste.layer.frame = CGRect(x: 210, y: 100, width: 80, height: 40)
        func alpha(_ raster: RasterInkSurface, _ at: CGFloat) throws -> UInt8 {
            let raw = try XCTUnwrap(raster.layer.contents)
            let image = raw as! CGImage
            let data = try XCTUnwrap(image.dataProvider?.data)
            let bytes = try XCTUnwrap(CFDataGetBytePtr(data))
            let x = Int((at - raster.layer.frame.minX) / raster.layer.frame.width * CGFloat(image.width))
            return bytes[image.height / 2 * image.bytesPerRow + x * 4 + 3]
        }
        XCTAssertEqual(try alpha(stroke, 100), 0)
        XCTAssertGreaterThan(try alpha(stroke, 65), 0)
        XCTAssertGreaterThan(try alpha(stroke, 135), 0)
        XCTAssertGreaterThan(try alpha(paste, 250), 0)
        paste.erase(points: [CGPoint(x: 250, y: 120)], translation: .zero)
        XCTAssertEqual(try alpha(paste, 250), 0)
        XCTAssertGreaterThan(try alpha(paste, 220), 0)
        let second = try XCTUnwrap(RasterInkSurface(fragment: fragment, in: fragment.bounds))
        XCTAssertGreaterThan(try alpha(second, 100), 0)
    }

    @MainActor
    func testInkStrokePhasesDoNotConnectAcrossDisplaysOrClear() async {
        let presentation = InkPresentation()
        let a = CGRect(x: 0, y: 0, width: 400, height: 300)
        let b = CGRect(x: 400, y: 0, width: 400, height: 300)
        let first = CGPoint(x: 10, y: 20), second = CGPoint(x: 50, y: 40)
        XCTAssertEqual(presentation.stroke([first], tool: "pen", phase: "down", display: a), [first])
        XCTAssertEqual(presentation.stroke([second], tool: "pen", phase: "move", display: a), [first, second])
        XCTAssertEqual(presentation.stroke([first], tool: "pen", phase: "lift", display: a), [second, first])
        XCTAssertTrue(presentation.stroke([second], tool: "pen", phase: "move", display: a).isEmpty)
        _ = presentation.stroke([first], tool: "pen", phase: "hold", display: a)
        XCTAssertTrue(presentation.stroke([second], tool: "pen", phase: "move", display: b).isEmpty)
        _ = presentation.stroke([first], tool: "pen", phase: "down", display: a)
        presentation.clear()
        XCTAssertTrue(presentation.stroke([second], tool: "pen", phase: "move", display: a).isEmpty)
    }
}

extension ObservationPipelineTests {
    @MainActor
    func testInkCaptionStaysOnItsDisplayAndMovesBelowTheUpperEdge() async {
        let display = CGRect(x: 600, y: 120, width: 360, height: 260)
        let target = CGRect(x: 920, y: 350, width: 26, height: 24)
        let caption = InkCaption.frame(text: "这里是入口。点击这个按钮即可完成设置。", target: target, display: display)
        XCTAssertTrue(display.contains(caption))
        XCTAssertLessThan(caption.maxY, target.minY)
        XCTAssertGreaterThan(caption.width, 190)
        let lower = CGRect(x: 600, y: 120, width: 20, height: 12)
        let english = InkCaption.frame(text: "Next", target: lower, display: display)
        XCTAssertTrue(display.contains(english))
        XCTAssertGreaterThan(english.minY, lower.maxY)
    }
}
