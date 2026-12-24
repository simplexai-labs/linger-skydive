import AppKit
import Foundation

final class FixtureLogger {
    private let logPath: String?
    private let lock = NSLock()

    init(logPath: String?) {
        self.logPath = logPath
        if let logPath {
            FileManager.default.createFile(atPath: logPath, contents: nil)
        }
    }

    func emit(_ payload: [String: Any]) {
        guard let data = try? JSONSerialization.data(withJSONObject: payload, options: [.sortedKeys]),
              var line = String(data: data, encoding: .utf8) else {
            return
        }
        line.append("\n")
        let bytes = Data(line.utf8)
        lock.lock()
        defer { lock.unlock() }
        try? FileHandle.standardOutput.write(contentsOf: bytes)
        fflush(stdout)
        if let logPath, let fh = FileHandle(forWritingAtPath: logPath) {
            _ = try? fh.seekToEnd()
            try? fh.write(contentsOf: bytes)
            try? fh.close()
        }
    }
}

final class FixtureAppDelegate: NSObject, NSApplicationDelegate, NSWindowDelegate, NSTextFieldDelegate {
    private let logger: FixtureLogger
    private let autoCloseSeconds: Double?

    private var window: NSWindow?
    private var clickButton: NSButton?
    private var statusLabel: NSTextField?
    private var textField: NSTextField?
    private var secureField: NSSecureTextField?
    private var clickCount = 0
    private var practice: PairedPractice?

    init(logger: FixtureLogger, autoCloseSeconds: Double?) {
        self.logger = logger
        self.autoCloseSeconds = autoCloseSeconds
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        let pointer = args.contains("--pointer-practice")
        if pointer || args.contains("--practice") {
            // A live input test must never be launched by an offscreen session.
            guard !pointer || !args.contains("--practice-session") else {
                logger.emit(["event": "unsupported_pointer_session"])
                exit(2)
            }
            let compact = args.contains("--compact") && argValue("--practice-session", in: args) != nil
            let windowFrame = compact ? NSRect(x: 0, y: 0, width: 1024, height: 768)
                : NSScreen.screens.first?.frame ?? NSRect(x: 0, y: 0, width: 1512, height: 982)
            // Borderless windows have a nonstandard AX subrole. Keep those
            // for the general board, and exercise local labels in a genuine
            // standard, nonmodal window with the same full-screen backdrop.
            let standard = !pointer && args.contains("--standard-window")
            let style: NSWindow.StyleMask = standard ? [.titled, .closable, .fullSizeContentView] : .borderless
            let win = PracticeWindow(contentRect: windowFrame, styleMask: style, backing: .buffered, defer: false)
            if standard {
                win.titlebarAppearsTransparent = true
                win.titleVisibility = .hidden
                win.setFrame(windowFrame, display: false)
            }
            win.title = "Skydive Practice"
            let record: (String) -> Void
            let snapshot: (String) throws -> Void
            if pointer {
                let board = PointerPractice(size: windowFrame.size, logger: logger, alternate: args.contains("--alternate"))
                win.contentView = board
                win.acceptsMouseMovedEvents = true
                record = { board.record($0) }
                snapshot = board.snapshot
            } else {
                let board = PairedPractice(size: windowFrame.size, logger: logger, alternate: args.contains("--alternate"))
                practice = board
                win.contentView = board
                record = { board.record($0) }
                snapshot = board.snapshot
            }
            win.appearance = NSAppearance(named: .aqua)
            window = win
            if let practice, let path = argValue("--practice-session", in: args) {
                // Offscreen. Only invokes controls of this one practice view.
                practice.serve(path: path)
                return
            }
            if let path = argValue("--snapshot", in: args) {
                do {
                    try snapshot(path)
                    record("snapshot")
                    NSApplication.shared.terminate(nil)
                } catch {
                    logger.emit(["event": "snapshot_failed"])
                    exit(1)
                }
                return
            }
            win.makeKeyAndOrderFront(nil)
            NSApplication.shared.activate(ignoringOtherApps: true)
            win.makeFirstResponder(nil)
            #if SKYDIVE_VOICE_LAB
            if args.contains("--voice-key") {
                guard let board = win.contentView as? PointerPractice, board.focusForVoiceTrial() else { exit(2) }
            }
            #endif
            record("ready")
            let duration = autoCloseSeconds ?? 600
            if duration > 0 {
                DispatchQueue.main.asyncAfter(deadline: .now() + duration) { NSApplication.shared.terminate(nil) }
            }
            return
        }
        _ = CGMainDisplayID()
        let winRect = NSRect(x: 240, y: 240, width: 460, height: 300)
        let win = NSWindow(
            contentRect: winRect,
            styleMask: [.titled, .closable, .miniaturizable],
            backing: .buffered,
            defer: false
        )
        win.title = "LingerSkydive Fixture"
        win.center()

        let content = NSView(frame: NSRect(origin: .zero, size: winRect.size))

        let heading = NSTextField(labelWithString: "LingerSkydive Deterministic Fixture")
        heading.font = NSFont.systemFont(ofSize: 15, weight: .semibold)
        heading.frame = NSRect(x: 24, y: 248, width: 412, height: 24)

        let status = NSTextField(labelWithString: "Clicks: 0")
        status.font = NSFont.monospacedDigitSystemFont(ofSize: 13, weight: .medium)
        status.setAccessibilityIdentifier("fixture-click-count")
        status.frame = NSRect(x: 24, y: 214, width: 200, height: 20)

        let btn = NSButton(title: "Click Target", target: self, action: #selector(onButtonClicked))
        btn.bezelStyle = .rounded
        btn.setAccessibilityIdentifier("fixture-click-target")
        btn.setAccessibilityLabel("Click Target")
        btn.frame = NSRect(x: 24, y: 162, width: 160, height: 34)

        let textLabel = NSTextField(labelWithString: "Public Input:")
        textLabel.frame = NSRect(x: 24, y: 120, width: 110, height: 20)

        let text = NSTextField(frame: NSRect(x: 140, y: 116, width: 280, height: 26))
        text.placeholderString = "Public text field"
        text.setAccessibilityIdentifier("fixture-text-input")
        text.setAccessibilityLabel("Public Input")
        text.delegate = self

        let secureLabel = NSTextField(labelWithString: "Secret Input:")
        secureLabel.frame = NSRect(x: 24, y: 74, width: 110, height: 20)

        let secure = NSSecureTextField(frame: NSRect(x: 140, y: 70, width: 280, height: 26))
        secure.placeholderString = "Secret password"
        secure.stringValue = "fixture-secret-12345"
        secure.setAccessibilityIdentifier("fixture-secure-input")
        secure.setAccessibilityLabel("Secret Input")
        secure.delegate = self

        content.addSubview(heading)
        content.addSubview(status)
        content.addSubview(btn)
        content.addSubview(textLabel)
        content.addSubview(text)
        content.addSubview(secureLabel)
        content.addSubview(secure)

        self.window = win
        self.statusLabel = status
        self.clickButton = btn
        self.textField = text
        self.secureField = secure

        win.contentView = content
        win.delegate = self
        win.makeKeyAndOrderFront(nil)
        NSApplication.shared.activate(ignoringOtherApps: true)

        emitFrameEvent(eventName: "ready")

        if let autoCloseSeconds, autoCloseSeconds > 0 {
            DispatchQueue.main.asyncAfter(deadline: .now() + autoCloseSeconds) {
                NSApplication.shared.terminate(nil)
            }
        }
    }

    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool {
        true
    }

    func windowDidMove(_ notification: Notification) {
        emitFrameEvent(eventName: "window_frame")
    }

    func windowDidResize(_ notification: Notification) {
        emitFrameEvent(eventName: "window_frame")
    }

    func controlTextDidChange(_ obj: Notification) {
        guard let field = obj.object as? NSTextField else { return }
        let kind = (field === secureField) ? "secure" : "text"
        logger.emit([
            "event": "keystrokes",
            "field": kind,
            "length": field.stringValue.count,
            "ts": Date().timeIntervalSince1970,
        ])
    }

    @objc private func onButtonClicked() {
        clickCount += 1
        statusLabel?.stringValue = "Clicks: \(clickCount)"
        logger.emit([
            "event": "clicked",
            "count": clickCount,
            "ts": Date().timeIntervalSince1970,
        ])
    }

    private func emitFrameEvent(eventName: String) {
        guard let window, let clickButton else { return }
        let primaryH = NSScreen.screens.first?.frame.height ?? 900
        let winApp = window.frame
        let winCG = [
            Double(winApp.origin.x),
            Double(primaryH - (winApp.origin.y + winApp.height)),
            Double(winApp.width),
            Double(winApp.height),
        ]
        let btnInWin = clickButton.convert(clickButton.bounds, to: nil)
        let btnApp = window.convertToScreen(btnInWin)
        let btnCG = [
            Double(btnApp.origin.x),
            Double(primaryH - (btnApp.origin.y + btnApp.height)),
            Double(btnApp.width),
            Double(btnApp.height),
        ]
        logger.emit([
            "event": eventName,
            "pid": Int(ProcessInfo.processInfo.processIdentifier),
            "click_count": clickCount,
            "window_frame": winCG,
            "button_frame": btnCG,
            "ts": Date().timeIntervalSince1970,
        ])
    }
}

private func argValue(_ flag: String, in args: [String]) -> String? {
    guard let idx = args.firstIndex(of: flag), idx + 1 < args.count else { return nil }
    return args[idx + 1]
}

let args = CommandLine.arguments
let logPath = argValue("--log", in: args) ?? ProcessInfo.processInfo.environment["SKYDIVE_FIXTURE_LOG"]
let autoClose = argValue("--auto-close-seconds", in: args).flatMap(Double.init)

let app = NSApplication.shared
app.setActivationPolicy(.regular)
let delegate = FixtureAppDelegate(logger: FixtureLogger(logPath: logPath), autoCloseSeconds: autoClose)
app.delegate = delegate
app.run()
