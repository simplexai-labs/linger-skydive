import AppKit
import Foundation

@available(macOS 14.0, *)
public final class SkydiveCoordinator: @unchecked Sendable {
    private let socketClient: ControlSocketClient
    private let privacyPolicy: PrivacyPolicy
    private let frameFence: DisplayFrameFence
    private let captureManager: ScreenCaptureManager
    private let axBuilder: AXSnapshotBuilder
    private let modifierTracker: ModifierTracker
    private let inputTap: UserInputTap
    private let commandExecutor: CommandExecutor
    private let micCapture: MicAudioCapture
    private let speechManager: SpeechManager
    private let hotKeyManager: HotKeyManager
    private let permissionsManager: PermissionsManager
    private let overlayController: OverlayWindowController

    private let commandQueue = DispatchQueue(label: "com.heylinger.skydive.commands", qos: .userInitiated)
    private let stateLock = NSLock()

    private var sessionId: String?
    private var currentMode: SkydiveMode = .dryRun
    private var currentState: BuddyState = .idle
    private var lastKillswitchAt: TimeInterval?
    private var isVisible = false
    private var isMicStreaming = false
    private var pendingConfirmId: String?
    private var pendingConfirmFrontmost: String?
    private var pendingConfirmFrameGen: UInt64 = 0
    private var audioSeq: UInt32 = 0
    private var lastAXFingerprint: String?
    private var workspaceObserver: NSObjectProtocol?
    private var shouldExitOnStop = true

    public init(
        socketPath: String,
        authToken: String,
        appVersion: String = "0.1.0",
        shouldExitOnStop: Bool = true
    ) {
        self.shouldExitOnStop = shouldExitOnStop
        self.socketClient = ControlSocketClient(
            socketPath: socketPath,
            authToken: authToken,
            appVersion: appVersion
        )
        self.privacyPolicy = PrivacyPolicy()
        self.frameFence = DisplayFrameFence()
        self.captureManager = ScreenCaptureManager(privacyPolicy: privacyPolicy, frameFence: frameFence)
        self.axBuilder = AXSnapshotBuilder(privacyPolicy: privacyPolicy)
        self.modifierTracker = ModifierTracker()
        self.inputTap = UserInputTap()
        self.overlayController = OverlayWindowController()
        self.commandExecutor = CommandExecutor(
            privacyPolicy: privacyPolicy,
            frameFence: frameFence,
            axBuilder: axBuilder,
            modifierTracker: modifierTracker,
            inputTap: inputTap,
            visuals: overlayController,
            cropProvider: { [captureManager] rect in
                captureManager.cropLatestFrameJPEG(globalRect: rect)
            }
        )
        self.micCapture = MicAudioCapture()
        self.speechManager = SpeechManager()
        self.hotKeyManager = HotKeyManager()
        self.permissionsManager = PermissionsManager()

        wireCallbacks()
    }

    deinit {
        if let obs = workspaceObserver {
            NSWorkspace.shared.notificationCenter.removeObserver(obs)
        }
    }

    public func start() {
        overlayController.ensureCreated()
        _ = inputTap.start()
        _ = hotKeyManager.register(spec: .defaultLauncher)
        observeWorkspaceActivation()
        socketClient.connect()
    }

    public func stop(reason: String = "shutdown") {
        commandExecutor.cancelCurrentExecution()
        inputTap.setDrivingTurn(false)
        let released = modifierTracker.releaseAllHeld(postEvents: AXIsProcessTrusted())
        if !released.isEmpty && SkydiveProtocolConstants.validNackReasons.contains(reason) {
            socketClient.sendText(
                type: "computer.input.nack",
                data: [
                    "reason": .string(reason),
                    "held_released": .array(released.map { .string($0) }),
                ]
            )
        }
        cancelPendingConfirmIfAny()
        speechManager.stopSpeaking()
        stopMicIfNeeded(commit: false)
        captureManager.stop()
        inputTap.stop()
        hotKeyManager.unregister()
        overlayController.setVisibility(visible: false)
        socketClient.disconnect()
        if shouldExitOnStop {
            DispatchQueue.main.async {
                NSApplication.shared.terminate(nil)
            }
        }
    }

    private func wireCallbacks() {
        socketClient.onConnectionStateChanged = { [weak self] connected, _ in
            guard let self else { return }
            if connected {
                self.emitLauncherState()
                let perms = self.permissionsManager.currentStatus()
                self.socketClient.sendText(type: "permissions.status", data: perms.toJSONObject())
            } else {
                // Unconditional modifier release on disconnect.
                _ = self.modifierTracker.releaseAllHeld(postEvents: AXIsProcessTrusted())
                self.speechManager.stopSpeaking()
                self.stopMicIfNeeded(commit: false)
                self.captureManager.stop()
                self.cancelPendingConfirmIfAny()
                if self.shouldExitOnStop {
                    DispatchQueue.main.async {
                        NSApplication.shared.terminate(nil)
                    }
                }
            }
        }

        socketClient.onTextFrame = { [weak self] envelope in
            self?.handleEnvelope(envelope)
        }

        socketClient.onBinaryFrame = { [weak self] frame in
            guard let self else { return }
            if frame.kind == .ttsPCM16 {
                self.speechManager.enqueuePCM16Audio(frame.payload)
            }
        }

        captureManager.onFrameReady = { [weak self] jpeg, meta, seq in
            guard let self else { return }
            let frameGenNow = UInt64(meta["frame_gen"]?.intValue ?? 0)
            let staleConfirm = self.stateLock.withLock { () -> Bool in
                guard self.pendingConfirmId != nil, self.pendingConfirmFrameGen > 0 else { return false }
                return frameGenNow > self.pendingConfirmFrameGen
            }
            if staleConfirm {
                self.cancelPendingConfirmIfAny()
            }
            self.socketClient.sendText(type: "media.frame.meta", data: meta)
            self.socketClient.sendBinary(
                MediaFrame(
                    kind: .screenJPEG,
                    timestamp: Date().timeIntervalSince1970,
                    seq: seq,
                    payload: jpeg
                )
            )
            // Send fresh AX element snapshot on frame update when Accessibility is granted.
            let frameSeq = UInt64(seq)
            let frontBundle = meta["frontmost_bundle_id"]?.stringValue
            DispatchQueue.global(qos: .utility).async { [weak self] in
                guard let self else { return }
                self.captureAndEmitAX(frameSeq: frameSeq, fallbackBundleID: frontBundle, force: false)
            }
        }

        captureManager.onPrivacySuppressed = { [weak self] reason, _ in
            guard let self else { return }
            self.socketClient.sendText(
                type: "computer.input.nack",
                data: [
                    "reason": .string(reason.rawValue),
                    "held_released": .array([]),
                ]
            )
        }

        micCapture.onAudioChunk = { [weak self] pcmData in
            guard let self else { return }
            let seq = self.stateLock.withLock { () -> UInt32 in
                self.audioSeq &+= 1
                if self.audioSeq == 0 { self.audioSeq = 1 }
                return self.audioSeq
            }
            self.socketClient.sendBinary(
                MediaFrame(
                    kind: .micPCM16,
                    timestamp: Date().timeIntervalSince1970,
                    seq: seq,
                    payload: pcmData
                )
            )
        }

        micCapture.onLevelChanged = { [weak self] level in
            guard let self else { return }
            let active = self.stateLock.withLock { self.isMicStreaming }
            self.overlayController.updateAudioLevel(level, micActive: active)
        }

        speechManager.onSpeakingStateChanged = { [weak self] speaking in
            self?.inputTap.setTTSSpeaking(speaking)
        }

        inputTap.onSingleEscape = { [weak self] in
            guard let self else { return }
            self.speechManager.stopSpeaking()
            self.overlayController.clearInk()
        }

        inputTap.onEscapeKillswitch = { [weak self] in
            self?.triggerKillswitch()
        }

        inputTap.onUserTakeover = { [weak self] in
            self?.triggerUserTakeover()
        }

        hotKeyManager.onPressed = { [weak self] in
            guard let self else { return }
            self.overlayController.toggleComposer()
        }

        overlayController.onSubmitText = { [weak self] text in
            guard let self else { return }
            let mode = self.stateLock.withLock { self.currentMode }
            let frontBundle = NSWorkspace.shared.frontmostApplication?.bundleIdentifier
            var data: [String: JSONValue] = [
                "text": .string(text),
                "mode": .string(mode.rawValue),
            ]
            if let frontBundle {
                data["target_bundle_id"] = .string(frontBundle)
            }
            self.socketClient.sendText(type: "input.text", data: data)
        }

        overlayController.onToggleMic = { [weak self] in
            self?.toggleMic()
        }

        overlayController.onToggleMode = { [weak self] in
            self?.socketClient.sendText(type: "ui.action", data: ["action": .string("toggle_mode")])
        }

        overlayController.onOpenSettings = { [weak self] in
            self?.socketClient.sendText(type: "ui.action", data: ["action": .string("open_settings")])
        }

        overlayController.onStop = { [weak self] in
            self?.socketClient.sendText(type: "ui.action", data: ["action": .string("stop")])
        }

        overlayController.onConfirmResponse = { [weak self] confirmId, approved in
            guard let self else { return }
            self.stateLock.withLock {
                if self.pendingConfirmId == confirmId {
                    self.pendingConfirmId = nil
                    self.pendingConfirmFrontmost = nil
                    self.pendingConfirmFrameGen = 0
                }
            }
            self.socketClient.sendText(
                type: "confirm.response",
                data: [
                    "confirm_id": .string(confirmId),
                    "approved": .bool(approved),
                ]
            )
        }

        overlayController.onSpeakText = { [weak self] text in
            self?.speechManager.speak(text)
        }
    }

    private func observeWorkspaceActivation() {
        workspaceObserver = NSWorkspace.shared.notificationCenter.addObserver(
            forName: NSWorkspace.didActivateApplicationNotification,
            object: nil,
            queue: .main
        ) { [weak self] notification in
            guard let self else { return }
            let app = notification.userInfo?[NSWorkspace.applicationUserInfoKey] as? NSRunningApplication
            let bundleID = app?.bundleIdentifier

            let shouldCancelConfirm = self.stateLock.withLock { () -> Bool in
                guard self.pendingConfirmId != nil else { return false }
                return self.pendingConfirmFrontmost != bundleID
            }
            if shouldCancelConfirm {
                self.cancelPendingConfirmIfAny()
            }
            self.captureManager.forceNextKeyframe()
        }
    }

    private func handleEnvelope(_ envelope: WireEnvelope) {
        switch envelope.type {
        case "session.created":
            handleSessionCreated(envelope.data)

        case "computer.label.updated":
            let rawState = envelope.data["state"]?.stringValue ?? "idle"
            let state = BuddyState(rawValue: rawState) ?? .idle
            let label = envelope.data["label"]?.stringValue ?? rawState.capitalized
            let detail = envelope.data["detail"]?.stringValue
            let now = Date().timeIntervalSinceReferenceDate
            let shouldApply = stateLock.withLock { () -> Bool in
                if state == .paused, let killedAt = lastKillswitchAt, (now - killedAt) < 0.5 {
                    return false
                }
                if state != .paused && state != .idle {
                    lastKillswitchAt = nil
                }
                currentState = state
                return true
            }
            if shouldApply {
                let modeNow = stateLock.withLock { currentMode }
                inputTap.setDrivingTurn(modeNow == .drive && (state == .thinking || state == .working))
                overlayController.updateState(state, label: label, detail: detail)
            }

        case "computer.commands":
            handleComputerCommands(envelope.data)

        case "computer.safety.started":
            overlayController.updateState(.thinking, label: "Checking safety...", detail: nil)

        case "computer.safety.finished":
            if let outcome = envelope.data["outcome"]?.stringValue, outcome == "block" {
                let reason = envelope.data["reason"]?.stringValue ?? "Blocked by safety gate"
                overlayController.showBanner(reason)
            }

        case "confirm.request":
            handleConfirmRequest(envelope.data)

        case "say":
            let text = envelope.data["text"]?.stringValue ?? ""
            let speak = envelope.data["speak"]?.boolValue ?? true
            if !text.isEmpty {
                overlayController.updateState(.working, label: text, detail: nil)
                if speak {
                    speechManager.speak(text)
                }
            }

        case "ink.draw":
            if let payload = decodeDictionary(envelope.data, as: InkDrawPayload.self) {
                overlayController.drawInk(payload: payload)
            }

        case "ink.clear":
            overlayController.clearInk()

        case "ui.visibility":
            let visible = envelope.data["visible"]?.boolValue ?? true
            let openComposer = envelope.data["open_composer"]?.boolValue ?? false
            let anchor = envelope.data["anchor"].flatMap { decodeJSONValue($0, as: SkydiveAnchor.self) }
            stateLock.withLock { isVisible = visible }
            overlayController.setVisibility(visible: visible, openComposer: openComposer, anchor: anchor)
            emitLauncherState()

        case "settings.response":
            if let sections = envelope.data["sections"]?.arrayValue {
                for section in sections {
                    guard let controls = section["controls"]?.arrayValue else { continue }
                    for ctrl in controls {
                        if ctrl["id"]?.stringValue == "skydive.launcherShortcut",
                           let shortcut = ctrl["value"]?.stringValue,
                           let spec = HotKeySpec.parse(shortcut) {
                            _ = hotKeyManager.register(spec: spec)
                        }
                    }
                }
            }

        case "permissions.get":
            let status = permissionsManager.currentStatus()
            socketClient.sendText(type: "permissions.status", id: envelope.id, data: status.toJSONObject())

        case "permissions.prompt":
            let rawPerm = envelope.data["permission"]?.stringValue ?? "screen_recording"
            let rawAction = envelope.data["action"]?.stringValue ?? "prompt"
            let perm = SkydivePermissionKind(rawValue: rawPerm) ?? .screenRecording
            let action = SkydivePermissionAction(rawValue: rawAction) ?? .prompt
            permissionsManager.handlePrompt(permission: perm, action: action) { [weak self] status in
                self?.socketClient.sendText(type: "permissions.status", id: envelope.id, data: status.toJSONObject())
            }

        case "permissions.relaunch":
            let status = permissionsManager.currentStatus()
            socketClient.sendText(type: "permissions.status", id: envelope.id, data: status.toJSONObject())
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.15) { [weak self] in
                self?.permissionsManager.relaunchSelf()
            }

        case "session.stop":
            let reason = envelope.data["reason"]?.stringValue ?? "user_stop"
            stop(reason: reason)

        default:
            break
        }
    }

    private func handleSessionCreated(_ data: [String: JSONValue]) {
        let sid = data["session_id"]?.stringValue ?? UUID().uuidString
        let rawMode = data["mode"]?.stringValue ?? "dry-run"
        let mode = SkydiveMode(rawValue: rawMode) ?? .dryRun
        let protectedIDs = data["protected_bundle_ids"]?.arrayValue?.compactMap { $0.stringValue } ?? []
        let anchor = data["anchor"].flatMap { decodeJSONValue($0, as: SkydiveAnchor.self) }
        let captureEnabled: Bool = {
            if let capsArray = data["capabilities"]?.arrayValue {
                let names = Set(capsArray.compactMap { $0.stringValue?.lowercased() })
                return names.contains("vision") || names.contains("capture") || names.isEmpty
            }
            if let capsObj = data["capabilities"]?.objectValue {
                return capsObj["capture"]?.boolValue ?? capsObj["vision"]?.boolValue ?? true
            }
            return true
        }()

        privacyPolicy.updateProtectedBundleIDs(protectedIDs)
        if let fps = data["frame_rate"]?.intValue {
            captureManager.setFrameRate(fps)
        }
        if let showsCursor = data["shows_cursor"]?.boolValue {
            captureManager.setShowsCursor(showsCursor)
        }
        let targetBundle = data["target_bundle_id"]?.stringValue
        if let targetBundle, !targetBundle.isEmpty {
            commandExecutor.setBoundTarget(bundleID: targetBundle)
        }
        captureManager.setCaptureTarget(mode: mode, bundleID: targetBundle, pid: nil)
        captureManager.forceNextKeyframe()
        stateLock.withLock {
            sessionId = sid
            currentMode = mode
            lastAXFingerprint = nil
        }
        inputTap.setMode(mode)
        overlayController.updateMode(mode)
        if anchor != nil {
            stateLock.withLock { isVisible = true }
            overlayController.setVisibility(visible: true, openComposer: false, anchor: anchor)
        }
        if captureEnabled && CGPreflightScreenCaptureAccess() {
            captureManager.start()
        }
        emitLauncherState()
    }

    private func handleComputerCommands(_ data: [String: JSONValue]) {
        guard let payload = decodeDictionary(data, as: ComputerCommandsPayload.self) else {
            return
        }

        stateLock.withLock { currentMode = payload.mode }
        inputTap.setMode(payload.mode)
        overlayController.updateMode(payload.mode)
        let preTarget = commandExecutor.currentBackgroundTarget()
        captureManager.setCaptureTarget(
            mode: payload.mode,
            bundleID: payload.targetBundleId ?? preTarget.bundleID,
            pid: preTarget.pid
        )
        let enqueueGen = commandExecutor.currentCancellationGeneration()

        commandQueue.async { [weak self] in
            guard let self else { return }
            self.inputTap.setDrivingTurn(payload.mode == .drive)
            let outcome = self.commandExecutor.execute(payload: payload, turnGeneration: enqueueGen)
            let keepDriving = self.stateLock.withLock {
                self.currentMode == .drive && (self.currentState == .thinking || self.currentState == .working)
            }
            self.inputTap.setDrivingTurn(keepDriving)

            if let nack = outcome.nackReason {
                let released = self.modifierTracker.releaseAllHeld(postEvents: AXIsProcessTrusted())
                self.socketClient.sendText(
                    type: "computer.input.nack",
                    data: [
                        "reason": .string(nack),
                        "held_released": .array(released.map { .string($0) }),
                    ]
                )
            }

            var resultObj: [String: JSONValue] = [
                "cmd_id": .string(payload.cmdId),
                "ok": .bool(outcome.ok),
                "applied_at": .double(Date().timeIntervalSince1970 * 1000.0),
            ]
            if let err = outcome.error {
                resultObj["error"] = .string(err)
            }
            if !outcome.observed.isEmpty {
                var obsMap: [String: JSONValue] = [:]
                for (k, v) in outcome.observed {
                    obsMap[k] = .string(v)
                }
                resultObj["observed"] = .object(obsMap)
            }
            if let crop = outcome.cropJpegBase64 {
                resultObj["crop_jpeg_base64"] = .string(crop)
            }
            self.socketClient.sendText(type: "computer.command.results", data: resultObj)

            if outcome.ok && payload.mode != .dryRun {
                if payload.mode == .background {
                    let postTarget = self.commandExecutor.currentBackgroundTarget()
                    self.captureManager.setCaptureTarget(
                        mode: .background,
                        bundleID: postTarget.bundleID ?? payload.targetBundleId,
                        pid: postTarget.pid
                    )
                }
                self.captureManager.forceNextKeyframe()
                let seqNow = payload.frameSeq
                DispatchQueue.global(qos: .utility).asyncAfter(deadline: .now() + 0.06) { [weak self] in
                    self?.captureAndEmitAX(frameSeq: seqNow, fallbackBundleID: payload.targetBundleId, force: true)
                }
            }
        }
    }

    private func captureAndEmitAX(frameSeq: UInt64, fallbackBundleID: String?, force: Bool) {
        let mode = stateLock.withLock { currentMode }
        let bgTarget = commandExecutor.currentBackgroundTarget()
        let preferredPID: pid_t? = (mode == .background) ? bgTarget.pid : nil
        let preferredBundle: String? = (mode == .background)
            ? (bgTarget.bundleID ?? fallbackBundleID)
            : fallbackBundleID
        guard let axSnap = axBuilder.captureFrontmostSnapshot(
            frameSeq: frameSeq,
            preferredBundleID: preferredBundle,
            preferredPID: preferredPID
        ) else {
            return
        }
        let fp = axSnap.contentFingerprint()
        let shouldSend = stateLock.withLock { () -> Bool in
            if !force && lastAXFingerprint == fp {
                return false
            }
            lastAXFingerprint = fp
            return true
        }
        if shouldSend {
            socketClient.sendText(type: "ax.elements", data: axSnap.toJSONObject())
        }
    }

    private func handleConfirmRequest(_ data: [String: JSONValue]) {
        guard let payload = decodeDictionary(data, as: ConfirmRequestPayload.self) else {
            return
        }
        let front = NSWorkspace.shared.frontmostApplication?.bundleIdentifier
        let gen = frameFence.currentSnapshot().frameGen
        stateLock.withLock {
            pendingConfirmId = payload.confirmId
            pendingConfirmFrontmost = front
            pendingConfirmFrameGen = gen
        }
        overlayController.showConfirmRequest(payload)
    }

    private func cancelPendingConfirmIfAny() {
        let hasPending = stateLock.withLock { pendingConfirmId != nil }
        if hasPending {
            overlayController.cancelPendingConfirm(approved: false)
        }
    }

    func currentBuddyState() -> BuddyState {
        stateLock.withLock { currentState }
    }

    func connectSocketOnlyForTesting() {
        socketClient.connect()
    }

    func handleEnvelopeForTesting(_ envelope: WireEnvelope) {
        handleEnvelope(envelope)
    }

    func triggerKillswitch() {
        commandExecutor.cancelCurrentExecution()
        inputTap.setDrivingTurn(false)
        let released = modifierTracker.releaseAllHeld(postEvents: AXIsProcessTrusted())
        speechManager.stopSpeaking()
        overlayController.clearInk()
        cancelPendingConfirmIfAny()
        stateLock.withLock {
            currentState = .idle
            lastKillswitchAt = Date().timeIntervalSinceReferenceDate
        }
        overlayController.updateState(.idle, label: "Stopped (Esc × 2)", detail: nil)
        overlayController.showBanner("Emergency stop (Esc × 2)")
        socketClient.sendText(
            type: "computer.input.nack",
            data: [
                "reason": .string("escape_killswitch"),
                "held_released": .array(released.map { .string($0) }),
            ]
        )
        emitLauncherState()
    }

    private func triggerUserTakeover() {
        commandExecutor.cancelCurrentExecution()
        inputTap.setDrivingTurn(false)
        let released = modifierTracker.releaseAllHeld(postEvents: AXIsProcessTrusted())
        cancelPendingConfirmIfAny()
        stateLock.withLock { currentState = .paused }
        overlayController.updateState(.paused, label: "Paused", detail: "You took control")
        overlayController.showBanner("Paused — you took control")
        socketClient.sendText(
            type: "computer.input.nack",
            data: [
                "reason": .string("user_takeover"),
                "held_released": .array(released.map { .string($0) }),
            ]
        )
        emitLauncherState()
    }

    private func toggleMic() {
        let currentlyStreaming = stateLock.withLock { isMicStreaming }
        if currentlyStreaming {
            stopMicIfNeeded(commit: true)
        } else {
            if micCapture.start() {
                stateLock.withLock { isMicStreaming = true }
                overlayController.updateAudioLevel(0.1, micActive: true)
                socketClient.sendText(
                    type: "input.audio.start",
                    data: [
                        "sample_rate": .int(24_000),
                        "commit": .bool(true),
                    ]
                )
            } else {
                overlayController.showBanner("Microphone permission required")
            }
        }
    }

    private func stopMicIfNeeded(commit: Bool) {
        let wasStreaming = stateLock.withLock { () -> Bool in
            let prev = isMicStreaming
            isMicStreaming = false
            return prev
        }
        guard wasStreaming else { return }
        micCapture.stop()
        overlayController.updateAudioLevel(0.0, micActive: false)
        socketClient.sendText(
            type: "input.audio.end",
            data: [
                "sample_rate": .int(24_000),
                "commit": .bool(commit),
            ]
        )
    }

    private func emitLauncherState() {
        let (vis, state) = stateLock.withLock { (isVisible, currentState) }
        let working = (state == .thinking || state == .working || state == .listening)
        socketClient.sendText(
            type: "launcher.state",
            data: [
                "visible": .bool(vis),
                "working": .bool(working),
                "state": .string(state.rawValue),
                "settings_ready": .bool(true),
            ]
        )
    }

    private func decodeDictionary<T: Decodable>(_ dict: [String: JSONValue], as type: T.Type) -> T? {
        guard let encoded = try? JSONEncoder().encode(dict) else { return nil }
        return try? JSONDecoder().decode(T.self, from: encoded)
    }

    private func decodeJSONValue<T: Decodable>(_ value: JSONValue, as type: T.Type) -> T? {
        guard let encoded = try? JSONEncoder().encode(value) else { return nil }
        return try? JSONDecoder().decode(T.self, from: encoded)
    }
}

@available(macOS 14.0, *)
public enum SkydiveAppMain {
    public static func run() {
        signal(SIGPIPE, SIG_IGN)
        _ = CGMainDisplayID()

        let args = CommandLine.arguments
        if args.contains("--version") {
            let ver = Bundle.main.infoDictionary?["CFBundleShortVersionString"] as? String ?? "0.1.0"
            print("OpenSkydiveOverlay \(ver)")
            return
        }

        let env = ProcessInfo.processInfo.environment
        let socketPath = argValue("--control-socket", in: args)
            ?? env["SKYDIVE_CONTROL_SOCKET"]?.trimmingCharacters(in: .whitespacesAndNewlines)
            ?? ""

        guard !socketPath.isEmpty else {
            fputs("error: SKYDIVE_CONTROL_SOCKET or --control-socket is required\n", stderr)
            exit(2)
        }

        let token: String
        do {
            token = try ControlTokenLoader.load(environment: env)
        } catch {
            fputs("error: failed to load control auth token: \(error)\n", stderr)
            exit(2)
        }

        let appVersion = Bundle.main.infoDictionary?["CFBundleShortVersionString"] as? String ?? "0.1.0"
        let app = NSApplication.shared
        app.setActivationPolicy(.accessory)

        let coordinator = SkydiveCoordinator(
            socketPath: socketPath,
            authToken: token,
            appVersion: appVersion
        )
        coordinator.start()
        app.run()
    }

    private static func argValue(_ flag: String, in args: [String]) -> String? {
        guard let idx = args.firstIndex(of: flag), idx + 1 < args.count else {
            return nil
        }
        return args[idx + 1]
    }
}

private extension NSLock {
    func withLock<T>(_ body: () -> T) -> T {
        lock()
        defer { unlock() }
        return body()
    }
}
