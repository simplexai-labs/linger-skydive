import AVFoundation
import AppKit
import Carbon.HIToolbox
import Foundation

extension ComputerCommandsPayload {
    // Turn-final release and cancelled previews refer to the old observation.
    // They must not select a new target or launch another capture.
    var isCleanupOnly: Bool {
        isHeldInputCleanup || (cmds.isEmpty && streamUpdates?.isEmpty == false &&
            streamUpdates?.allSatisfy { $0.op == .cancelled && $0.command == nil } == true)
    }

    private static let physicalHIDVerbs: Set<String> = [
        "move", "click", "double", "drag", "scroll",
        "type", "press", "hold", "release", "steer",
    ]

    var usesPhysicalHID: Bool {
        guard !isCleanupOnly, mode == .drive else { return false }
        func usesHID(_ command: ComputerCommand) -> Bool {
            Self.physicalHIDVerbs.contains(command.verb.lowercased())
        }
        return cmds.contains(where: usesHID) || streamUpdates?.contains {
            $0.op == .ready && ($0.commandType == "type" || $0.command.map(usesHID) == true)
        } == true
    }

    var needsPostActionFrame: Bool {
        guard !isCleanupOnly, mode == .drive || mode == .background else { return false }
        func acts(_ command: ComputerCommand) -> Bool {
            let verb = command.verb.lowercased()
            return verb != "inspect" && ModePolicy.actingVerbs.contains(verb)
        }
        return cmds.contains(where: acts) || streamUpdates?.contains {
            $0.op == .ready && ($0.commandType == "type" || $0.command.map(acts) == true)
        } == true
    }
}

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
    private let nativeTranscriber: NativeSpeechTranscriber
    private let speechManager: SpeechManager
    private var settingsChannel: HostSettingsSocket?
    private let hotKeyManager: HotKeyManager
    private lazy var shortcutLink = ShortcutLink(local: hotKeyManager)
    private let stopHotKey = HotKeyManager(signature: 0x534B5354) // SKST
    private var activeShortcut: String?
    private let voiceCues = VoiceCues()
    private var manualMic = false
    private var voicePrivacy = VoicePrivacy()
    private let textPrivacyQueue = DispatchQueue(label: "com.heylinger.skydive.text-privacy", qos: .utility)
    private var textProbeQueued = false // textPrivacyQueue only
    private let permissionsManager: PermissionsManager
    @MainActor private var guideController: GettingStartedController?
    private let overlayController: OverlayWindowController
    private let axObserverMonitor: AXObserverMonitor

    private let commandQueue = DispatchQueue(label: "com.heylinger.skydive.commands", qos: .userInitiated)
    private let axQueue = DispatchQueue(label: "com.heylinger.skydive.ax", qos: .utility)
    private let stateLock = NSLock()
    // The executor can return as soon as its generation changes. Publish the
    // interruption before the corresponding receipt, even on a busy UI thread.
    private let takeover = Takeover()
    private let interruptionLock = NSLock()

    private var sessionId: String?
    private var hasGuardianBinding = false
    private var hasSpeechHoldV2 = false
    private var sessionMode: SkydiveMode = .dryRun
    private var currentMode: SkydiveMode = .dryRun
    private var taskState: BuddyState = .idle
    private var currentState: BuddyState {
        Self.presentationState(task: taskState, nativeListening: isMicStreaming && voiceSttMode == .native)
    }

    /// Starting or stopping local dictation cannot finish a host task or take
    /// its Stop shortcut away. Only an otherwise quiet launcher becomes Listening.
    static func presentationState(task: BuddyState, nativeListening: Bool) -> BuddyState {
        nativeListening && isTerminalTurnState(task) ? .listening : task
    }
    private var stoppedByKillswitch = false
    private var isReturning = false
    private var isVisible = false {
        didSet {
            if isVisible || oldValue { isReturning = !isVisible }
        }
    }
    private var isMicStreaming = false
    private var micPausedForTTS = false
    private var voiceSttMode: VoiceSttMode = .native
    private var vadDetector = VoiceActivityEndpointDetector()
    private var voiceEventSeq: UInt64 = 0
    private var captureEnabledFromSession = false
    private var isStarted = false
    private var audioSeq: UInt32 = 0
    private var lastObservedFrameGen: UInt64 = 0
    private var axObservations = AXObservationQueue()
    private var activeSettler: ActionReceiptWaiter?
    private var lastSentPermissions: PermissionsSnapshot?
    private var workspaceObserver: NSObjectProtocol?
    private var sessionObserver: NSObjectProtocol?
    private var lockObserver: NSObjectProtocol?
    private var unlockObserver: NSObjectProtocol?
    private var sessionActiveObserver: NSObjectProtocol?
    private var shouldExitOnStop = true

    public init(
        socketPath: String,
        authToken: String,
        appVersion: String = "0.1.0",
        shouldExitOnStop: Bool = true,
        allowDemoCapture: Bool = true
    ) {
        self.shouldExitOnStop = shouldExitOnStop
        self.socketClient = ControlSocketClient(
            socketPath: socketPath,
            authToken: authToken,
            appVersion: appVersion
        )
        self.privacyPolicy = PrivacyPolicy(sessionBlocked: { PrivacyPolicy.desktopUnavailable() })
        self.frameFence = DisplayFrameFence()
        self.captureManager = ScreenCaptureManager(privacyPolicy: privacyPolicy, frameFence: frameFence)
        self.axBuilder = AXSnapshotBuilder(privacyPolicy: privacyPolicy)
        self.modifierTracker = ModifierTracker()
        self.inputTap = UserInputTap()
        self.overlayController = OverlayWindowController(allowDemoCapture: allowDemoCapture)
        self.commandExecutor = CommandExecutor(
            privacyPolicy: privacyPolicy,
            frameFence: frameFence,
            axBuilder: axBuilder,
            modifierTracker: modifierTracker,
            inputTap: inputTap,
            visuals: overlayController,
            clickMatches: { [captureManager] point, seq in
                captureManager.matchesClick(point, seq: seq)
            },
            checkBeforeDown: { [captureManager] point, seq in
                captureManager.checkBeforeDown(point, seq: seq)
            },
            cropProvider: { [captureManager] rect in
                captureManager.cropLatestFrameJPEG(globalRect: rect)
            }
        )
        self.micCapture = MicAudioCapture()
        self.nativeTranscriber = NativeSpeechTranscriber()
        self.speechManager = SpeechManager()
        self.hotKeyManager = HotKeyManager()
        self.permissionsManager = PermissionsManager()
        self.axObserverMonitor = AXObserverMonitor()

        wireCallbacks()
    }

    deinit {
        if let obs = workspaceObserver {
            NSWorkspace.shared.notificationCenter.removeObserver(obs)
        }
        if let obs = sessionObserver { NSWorkspace.shared.notificationCenter.removeObserver(obs) }
        if let obs = lockObserver { DistributedNotificationCenter.default().removeObserver(obs) }
        if let obs = unlockObserver { DistributedNotificationCenter.default().removeObserver(obs) }
        if let obs = sessionActiveObserver { NSWorkspace.shared.notificationCenter.removeObserver(obs) }
        inputTap.stop()
        hotKeyManager.unregister()
        stopHotKey.unregister()
        captureManager.stop()
        axObserverMonitor.stop()
    }

    func attachSettings(_ channel: HostSettingsSocket?) {
        settingsChannel = channel
        overlayController.composerMenu.refreshHostUI = { [weak channel] in
            channel?.request(#"{"sequence":1,"refresh":true,"hostUIOnly":true}"#) {}
        }
        channel?.onMessage = { [weak self, weak channel] data in
            DispatchQueue.main.async { [weak self, weak channel] in
                guard let self, let channel, self.settingsChannel === channel,
                      let sequence = data["sequence"]?.intValue else { return }
                if sequence > 0, let open = data["hostUI"]?.boolValue {
                    guard self.overlayController.composerMenu.acceptHostUI(open, sequence: sequence) else { return }
                    self.micCapture.setHostUI(open)
                    self.overlayController.pauseEditorForMenu(.host, active: open)
                    self.updateVideoPause(.hostUI, active: open)
                    if data["refresh"]?.boolValue != true {
                        channel.request("{\"sequence\":\(sequence),\"hostUI\":\(open)}") {}
                    }
                }
                if sequence < -1 {
                    self.overlayController.setFlightAnchor(data["anchor"].flatMap { self.decodeJSONValue($0, as: SkydiveAnchor.self) })
                } else if sequence > 0, let sections = data["sections"]?.arrayValue {
                    // Settings UI can arrive later than the authoritative control channel.
                    // Never change desktop mode, capture targets or input safety from this snapshot.
                    self.updateGuideSummary(sections)
                } else if sequence == 0, data["open"]?.boolValue == true {
                    // A settings connection belongs to one running profile. Never reveal a
                    // different account, or start a new session via the presentation channel.
                    guard data["reveal"]?.boolValue != true,
                          self.stateLock.withLock({ self.isStarted && self.sessionId != nil }) else { return }
                    if let anchor = data["anchor"].flatMap({ self.decodeJSONValue($0, as: SkydiveAnchor.self) }) {
                        self.overlayController.setFlightAnchor(anchor)
                    }
                    self.launcherPressed(intent: .show)
                } else if sequence == 0, let automatic = data["showGuide"]?.boolValue {
                    self.showGuide(automatic: automatic)
                } else if sequence == 0, data["stop"]?.boolValue == true {
                    self.overlayController.onStop?()
                } else if sequence == 0, let shortcut = data["handoff"]?["launcherShortcut"]?.stringValue {
                    self.installShortcut(shortcut)
                }
            }
        }
    }

    public func start() {
        settingsChannel?.start()
        stateLock.withLock { isStarted = true }
        KeyboardLayout.shared.warmUp()
        overlayController.ensureCreated()
        _ = inputTap.start()
        observeWorkspaceActivation()
        socketClient.connect()
    }

    public func stop(reason: String = "shutdown") {
        takeover.cancel()
        stateLock.withLock { isStarted = false }
        settingsChannel?.stop()
        let monoMs = SkydiveProtocolConstants.monotonicNowMs()
        let ntpMs = SkydiveProtocolConstants.ntpNowMs()
        commandExecutor.cancelCurrentExecution()
        inputTap.setDrivingTurn(false)
        inputTap.setComposerCapturingText(false)
        let released = modifierTracker.releaseIfPermitted()
        if !released.isEmpty && SkydiveProtocolConstants.validNackReasons.contains(reason) {
            socketClient.sendText(
                type: "computer.input.nack",
                data: [
                    "reason": .string(reason),
                    "held_released": .array(released.map { .string($0) }),
                    "scope": .string(InputNackScope.all.rawValue),
                    "interrupt_monotonic_ms": .double(monoMs),
                    "interrupt_ntp_ms": .double(ntpMs),
                ]
            )
        }
        cancelPendingConfirmIfAny()
        speechManager.clearAudio()
        if stateLock.withLock({ isMicStreaming }) {
            emitAudioClear(reason: .stop)
        }
        stopMicIfNeeded(commit: false)
        captureManager.stop()
        axObserverMonitor.stop()
        stateLock.withLock { axObservations.reset() }
        inputTap.stop()
        runOnMain { [weak self] in self?.shortcutLink.disconnect() }
        hotKeyManager.unregister()
        stopHotKey.unregister()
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
                self.stateLock.withLock { self.lastSentPermissions = perms }
                self.socketClient.sendText(type: "permissions.status", data: perms.toJSONObject())
            } else {
                self.stateLock.withLock {
                    self.sessionId = nil
                    self.hasSpeechHoldV2 = false
                    self.voicePrivacy.revokeTextOnly()
                }
                self.settingsChannel?.state(visible: false, working: false, returning: false, sessionReady: false)
                self.inputTap.setComposerCapturingText(false)
                self.overlayController.blurComposer()
                self.overlayController.hideReplyBubble()
                self.overlayController.clearInk()
                self.commandExecutor.cancelCurrentExecution()
                self.commandExecutor.resetHostSpeechHold()
                _ = self.modifierTracker.releaseIfPermitted()
                self.speechManager.clearAudio()
                self.stopMicIfNeeded(commit: false)
                self.captureManager.stop()
                self.axObserverMonitor.detachObserver()
                self.stateLock.withLock { self.axObservations.reset() }
                self.axBuilder.clearTables()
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

        captureManager.secureRectsProvider = { [weak self] in self?.axBuilder.visibleSecureRects() ?? [] }
        captureManager.onDisplayInvalidated = { [weak self] in
            // Do not wait for a new JPEG. A detached display may never
            // produce one. The capture manager calls this outside its lock.
            guard let self else { return }
            self.commandExecutor.recordInterruption()
            self.cancelPendingConfirmIfAny()
            self.commandExecutor.clickPacing.finish(tab: false)
            _ = self.modifierTracker.releaseIfPermitted()
        }
        captureManager.onFrameReady = { [weak self] jpeg, meta, seq in
            guard let self else { return }
            let frontBundle = NSWorkspace.shared.frontmostApplication?.bundleIdentifier
            if case .suppressed(let reason) = self.privacyPolicy.evaluate(frontmostBundleID: frontBundle) {
                self.suppressDesktop(reason, bundle: frontBundle)
                return
            }
            guard !jpeg.isEmpty, let sampleTime = meta["capture_monotonic_ms"]?.doubleValue,
                  self.captureManager.acceptsCapture(sampleTime), CGPreflightScreenCaptureAccess() else { return }
            let frameGenNow = UInt64(meta["frame_gen"]?.intValue ?? 0)
            guard self.frameFence.validate(commandFrameGen: frameGenNow) else { return }
            let genBumped = self.stateLock.withLock { () -> Bool in
                let bumped = (self.lastObservedFrameGen > 0 && frameGenNow > self.lastObservedFrameGen)
                if frameGenNow > self.lastObservedFrameGen {
                    self.lastObservedFrameGen = frameGenNow
                }
                return bumped
            }
            if genBumped {
                // The first image of the new display is valid. Encoding finished later.
                self.commandExecutor.recordInterruption(
                    monotonicMs: meta["capture_monotonic_ms"]?.doubleValue ?? SkydiveProtocolConstants.monotonicNowMs(),
                    ntpMs: meta["capture_ntp_ms"]?.doubleValue ?? SkydiveProtocolConstants.ntpNowMs()
                )
                self.cancelPendingConfirmIfAny()
                _ = self.modifierTracker.releaseIfPermitted()
            }
            let (allowed, recovered) = self.stateLock.withLock {
                let blocked = self.voicePrivacy.blocked
                self.voicePrivacy.observe(meta)
                return (!self.voicePrivacy.blocked, blocked)
            }
            guard allowed else { return }
            if recovered { self.inputTap.quietTracker.reconcileAfterGap() }
            var outgoing = meta
            self.takeover.stamp(&outgoing, tracker: self.inputTap.quietTracker)
            self.socketClient.sendText(type: "media.frame.meta", data: outgoing)
            self.socketClient.sendBinary(
                MediaFrame(
                    kind: .screenJPEG,
                    timestamp: Date().timeIntervalSince1970,
                    seq: seq,
                    payload: jpeg
                )
            )
            if meta["tile_budget_tier"]?.stringValue == "standard",
               let captureMs = meta["capture_monotonic_ms"]?.doubleValue,
               let waiter = self.stateLock.withLock({ self.activeSettler }),
               let grid = self.captureManager.latestLumaGrid(),
               waiter.publish(grid: grid, seq: UInt64(seq), generation: frameGenNow, capturedAt: captureMs) {
                self.captureManager.requestPostActionFrame(after: captureMs + 1)
            }
            if let target = self.captureManager.observationTarget(for: seq),
               let captureMs = meta["capture_monotonic_ms"]?.doubleValue {
                let rescan = meta["visual_labels"] != nil ||
                    (meta["request_id"] != nil && meta["tile_budget_tier"]?.stringValue == "standard")
                self.scheduleAX(frameSeq: UInt64(seq), captureMs: captureMs, target: target, force: rescan)
            } else {
                self.stateLock.withLock { self.axObservations.reset() }
            }
        }

        captureManager.excludedOverlayRectsProvider = { [weak self] in
            self?.overlayController.visibleOverlayWindowRects() ?? []
        }

        captureManager.axActionableChecker = { [weak self] pid, point, box in
            self?.axBuilder.isPointActionableInPID(pid: pid, point: point, box: box) ?? false
        }

        captureManager.onROIFeatureReady = { [weak self] jpeg, seq, _ in
            guard let self, !self.captureManager.composerPaused,
                  self.captureManager.observationTarget(for: seq) != nil,
                  self.stateLock.withLock({ !self.voicePrivacy.blocked }) else { return }
            self.socketClient.sendBinary(
                MediaFrame(
                    kind: .roiJPEG,
                    timestamp: Date().timeIntervalSince1970,
                    seq: seq,
                    payload: jpeg
                )
            )
        }

        axObserverMonitor.onEvent = { [weak self] event in
            guard let self else { return }
            self.stateLock.withLock { self.activeSettler }?.observe(event)
            if (event.kind == .focusChanged || event.kind == .sheetCreated),
               self.stateLock.withLock({ self.voicePrivacy.textOnlySurface?.pid == event.pid }) {
                self.textPrivacyQueue.async { [weak self] in self?.checkTextOnlyPrivacy() }
            }
        }

        captureManager.onPrivacySuppressed = { [weak self] reason, _ in
            self?.invalidateObservation(reason: reason.rawValue)
        }
        captureManager.onBackgroundTargetUnavailable = { [weak self] in
            self?.invalidateObservation(reason: "background_target_unavailable")
        }

        micCapture.onRawAudioBuffer = { [weak self] buffer in
            guard let self else { return }
            guard !self.speechManager.isEchoGated() else { return }
            let useNative = self.stateLock.withLock { self.voiceSttMode == .native && self.isMicStreaming && !self.micPausedForTTS && !self.voicePrivacy.blocked }
            if useNative && self.micCapture.state == .listening && !IsSecureEventInputEnabled() {
                self.nativeTranscriber.appendAudioBuffer(buffer)
            }
        }

        micCapture.onAudioChunk = { [weak self] pcmData in
            self?.handleMicAudioChunk(pcmData)
        }

        nativeTranscriber.onPartialTranscript = { [weak self] _ in
            guard let self else { return }
            let showListening = self.stateLock.withLock {
                self.isMicStreaming && (self.currentState == .idle || self.currentState == .listening || self.currentState == .done)
            }
            // Never echo the user's own spoken text into the HUD or reply bubble.
            if showListening {
                self.overlayController.updateState(.listening, label: "Listening…", detail: nil)
            }
        }

        nativeTranscriber.onFinalTranscript = { [weak self] transcript in
            guard let self, self.micAllowed() else { return }
            let trimmed = transcript.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !trimmed.isEmpty else { return }
            self.submitUserText(trimmed, source: "voice")
        }

        nativeTranscriber.onUnavailable = { [weak self] reason in
            guard let self else { return }
            self.stopMicIfNeeded(commit: false)
            if reason == "speech_unconfirmed" {
                self.socketClient.sendText(type: "ui.action", data: ["action": .string("stop")])
                self.overlayController.showBanner("Couldn't confirm what you said. Please try again.")
            } else if reason == "speech_recognition_denied" {
                self.overlayController.showBanner("Enable Speech Recognition in System Settings to use voice")
            } else if reason == "speech_recognition_error" || reason == "speech_recognizer_unavailable" {
                self.overlayController.showBanner("Speech recognition unavailable — type or enable Dictation in Settings")
            }
        }

        micCapture.onLevelChanged = { [weak self] level in
            guard let self else { return }
            let active = self.stateLock.withLock { self.isMicStreaming } && self.micCapture.state == .listening
            self.overlayController.updateAudioLevel(level, micActive: active)
        }

        micCapture.onStateChanged = { [weak self] state in
            guard let self else { return }
            self.overlayController.updateMicrophone(state)
            self.socketClient.sendText(
                type: "mic.state",
                data: ["state": .string(state.rawValue)]
            )
            let (streaming, native) = self.stateLock.withLock {
                if state != .listening { self.vadDetector.reset() }
                return (self.isMicStreaming, self.voiceSttMode == .native)
            }
            if streaming && native {
                if state == .muted || state == .paused { self.nativeTranscriber.pauseForTTS() }
                if state == .listening { self.nativeTranscriber.resumeAfterTTS() }
            }
        }

        speechManager.onSpeakingStateChanged = { [weak self] speaking in
            guard let self else { return }
            self.inputTap.setTTSSpeaking(speaking)
            self.overlayController.updateSpeakingState(speaking)
            let route = self.speechManager.currentOutputRoute()
            let (action, clearGen) = self.stateLock.withLock { () -> (Int, UInt64) in
                guard self.voiceSttMode == .native else { return (0, 0) }
                if speaking && route == .speaker && self.isMicStreaming && !self.micPausedForTTS {
                    self.micPausedForTTS = true
                    self.vadDetector.reset()
                    return (1, self.speechManager.currentClearGeneration) // pause
                }
                if !speaking && self.micPausedForTTS {
                    self.micPausedForTTS = false
                    self.vadDetector.reset()
                    return (self.isMicStreaming ? 2 : 0, self.speechManager.currentClearGeneration) // resume
                }
                return (0, 0)
            }
            if action == 1 {
                self.micCapture.setPaused(true)
            } else if action == 2 {
                let delay = route == .speaker ? (AcousticEchoGate.defaultTailMs / 1000.0) : 0.0
                let resumeWork: @Sendable () -> Void = { [weak self] in
                    guard let self else { return }
                    guard !self.speechManager.isEchoGated(route: route) else { return }
                    let stillActive = self.stateLock.withLock { self.isMicStreaming && !self.micPausedForTTS }
                    if stillActive {
                        self.micCapture.setPaused(false)
                    }
                }
                if delay > 0 && self.speechManager.currentClearGeneration == clearGen {
                    DispatchQueue.global(qos: .userInitiated).asyncAfter(deadline: .now() + delay, execute: resumeWork)
                } else {
                    resumeWork()
                }
            }
        }

        speechManager.onPlaybackRouteStateChanged = { [weak self] playing, route, tailMs in
            self?.socketClient.sendText(
                type: "audio.playback_state",
                data: [
                    "playing": .bool(playing),
                    "route": .string(route.rawValue),
                    "tail_ms": .int(Int64(tailMs)),
                ]
            )
        }

        speechManager.onPlaybackProgressChanged = { [weak self] speaking, playedMs, gen in
            self?.socketClient.sendText(
                type: "audio.playback.state",
                data: [
                    "speaking": .bool(speaking),
                    "played_ms": .double(max(0.0, playedMs)),
                    "playback_gen": .int(Int64(bitPattern: gen & 0x7fff_ffff_ffff_ffff)),
                ]
            )
        }

        inputTap.onSingleEscape = { [weak self] in
            guard let self else { return }
            self.nativeTranscriber.cancelPendingRelease()
            if self.stateLock.withLock({ self.isMicStreaming }) {
                self.emitAudioClear(reason: .escape)
                self.stopMicIfNeeded(commit: false)
            }
            self.speechManager.clearAudio()
            self.overlayController.clearInk()
        }

        inputTap.onEscapeKillswitch = { [weak self] in
            self?.triggerKillswitch()
        }

        inputTap.onScopedUserTakeover = { [weak self] scope, monoMs, ntpMs in
            self?.triggerUserTakeover(scope: scope, interruptMonoMs: monoMs, interruptNtpMs: ntpMs)
        }

        inputTap.routeEditorKey = { [weak self] key in
            self?.overlayController.receiveEditorKey(key) == true
        }
        inputTap.isRegisteredShortcut = { [weak self] spec in
            guard let self else { return false }
            return self.stopHotKey.current == spec || self.shortcutLink.activeSpec == spec
        }

        inputTap.onComposerEscape = { [weak self] in
            self?.handleEscapeDismiss(fromComposer: true)
        }

        inputTap.isPointInsideComposer = { [weak self] cgPoint in
            self?.overlayController.containsCapsulePoint(cgPoint: cgPoint) ?? false
        }

        inputTap.onComposerBlur = { [weak self] in
            self?.overlayController.blurComposer()
        }

        inputTap.onIdleEscape = { [weak self] in
            self?.handleEscapeDismiss(fromComposer: false)
        }

        overlayController.canUseVirtualComposerInput = { [weak self] in
            guard let self, self.inputTap.canUseReverseVirtualFocus() else { return false }
            // A launcher can start during a lock, before either a workspace
            // notification or the first capture has updated voicePrivacy.
            guard let app = NSWorkspace.shared.frontmostApplication,
                  self.privacyPolicy.evaluate(frontmostBundleID: app.bundleIdentifier) == .allowed,
                  !self.privacyPolicy.isProtectedAppName(app.localizedName) else { return false }
            return self.stateLock.withLock {
                self.isStarted && self.sessionId != nil && self.isVisible && !self.voicePrivacy.blocked
            }
        }

        overlayController.onEditing = { [weak self] active in
            self?.inputTap.setNativeEditorFocused(active)
            self?.micCapture.setEditing(active)
        }
        overlayController.onComposing = { [weak self] active in
            self?.updateVideoPause(.composing, active: active)
        }
        overlayController.onMenuOccupied = { [weak self] active in
            guard let self else { return }
            self.inputTap.setMenuActive(active)
            if active {
                // Tab belongs to the menu or dialog. Revoke staged and granted
                // approvals before acknowledging the host's pause.
                self.cancelPendingConfirmIfAny()
                self.commandExecutor.clickPacing.finish(tab: false)
            }
        }
        overlayController.composerMenu.changed = { [weak self] open in
            self?.overlayController.pauseEditorForMenu(.native, active: open)
            self?.micCapture.setMenuOpen(open)
            self?.updateVideoPause(.menu, active: open)
        }
        overlayController.onComposerCaptureStateChanged = { [weak self] capturing in
            self?.inputTap.setComposerCapturingText(capturing)
        }

        overlayController.onFinishedHiding = { [weak self] in
            guard let self else { return }
            let finished = self.stateLock.withLock {
                guard !self.isVisible && self.isReturning else { return false }
                self.isReturning = false
                return self.isStarted && self.sessionId != nil
            }
            if finished { self.emitLauncherState() }
        }
        overlayController.onRequestDismissCapsule = { [weak self] in
            self?.handleEscapeDismiss(fromComposer: true)
        }

        overlayController.composerMenu.shortcutLink = shortcutLink
        overlayController.composerMenu.guide = { [weak self] in
            DispatchQueue.main.async { [weak self] in self?.showGuide(automatic: false) }
        }
        shortcutLink.showLauncher = { [weak self] in
            DispatchQueue.main.async { [weak self] in
                guard let self, self.guideController?.finishFromShortcut() != true else { return }
                self.launcherPressed(intent: .show)
            }
        }
        shortcutLink.changed = { [weak self] in self?.shortcutChanged($0, success: $1) }
        shortcutLink.status = { [weak self] in self?.overlayController.showBanner($0) }
        hotKeyManager.onPressed = { [weak self] in
            DispatchQueue.main.async { [weak self] in
                guard self?.guideController?.finishFromShortcut() != true else { return }
                self?.launcherPressed()
            }
        }
        stopHotKey.onPressed = { [weak self] in
            guard let self, self.shouldRegisterStopShortcut else { return }
            self.triggerKillswitch()
        }

        overlayController.canSubmitText = { [weak self] text in
            guard let self else { return false }
            let mode = self.stateLock.withLock { self.currentMode }
            guard GuidePermissionPrompt.needed(text, mode: mode, permissions: self.permissionsManager.currentStatus()) else {
                return true
            }
            self.showGuide(automatic: false, permissionsOnly: true)
            return false
        }
        overlayController.onSubmitText = { [weak self] text in
            self?.nativeTranscriber.cancelPendingRelease()
            self?.submitUserText(text, source: nil)
        }

        overlayController.onMicrophoneAction = { [weak self] action in
            self?.performMicAction(action)
        }

        overlayController.onToggleMode = { [weak self] in
            self?.socketClient.sendText(type: "ui.action", data: ["action": .string("toggle_mode")])
        }

        overlayController.composerMenu.updateSetting = { [weak self] id, value in
            guard let self, let session = self.stateLock.withLock({ self.sessionId }) else { return }
            let request: String
            if id == "runDryRunCheck" {
                request = self.overlayController.composerMenu.requestCheck(session: session)
                DispatchQueue.main.asyncAfter(deadline: .now() + 3) { [weak self] in
                    self?.finishSettingsCheck(request, response: nil)
                }
            } else {
                request = UUID().uuidString
            }
            self.socketClient.sendText(type: "settings.set", data: [
                "request_id": .string(request), "id": .string(id), "value": .string(value)
            ])
        }
        overlayController.onOpenSettings = { [weak self] in
            guard let self else { return }
            let fallback: @Sendable () -> Void = { [weak self] in
                DispatchQueue.main.async { [weak self] in
                    guard let self, let session = self.stateLock.withLock({ self.sessionId }) else { return }
                    let id = self.overlayController.composerMenu.requestSettings(session: session)
                    self.socketClient.sendText(type: "ui.action", id: id, data: ["action": .string("open_settings")])
                }
            }
            if let channel = self.settingsChannel { channel.request("open-settings", fallback: fallback) }
            else { fallback() }
        }

        overlayController.onStop = { [weak self] in
            guard let self else { return }
            self.nativeTranscriber.cancelPendingRelease()
            self.takeover.cancel()
            let baseSessionMode = self.stateLock.withLock { () -> SkydiveMode in
                self.taskState = .idle
                self.stoppedByKillswitch = true
                self.currentMode = self.sessionMode
                return self.sessionMode
            }
            self.inputTap.setDrivingTurn(false)
            self.inputTap.setMode(baseSessionMode)
            self.interruptionLock.withLock {
                self.commandExecutor.recordInterruption()
                _ = self.modifierTracker.releaseIfPermitted()
                self.socketClient.sendText(type: "ui.action", data: ["action": .string("stop")])
            }
            self.cancelPendingConfirmIfAny()
            if self.stateLock.withLock({ self.isMicStreaming }) {
                self.emitAudioClear(reason: .stop)
                self.stopMicIfNeeded(commit: false)
            }
            self.speechManager.clearAudio()
            self.overlayController.clearInk()
            self.overlayController.hideReplyBubble()
            self.overlayController.updateMode(baseSessionMode)
            self.overlayController.updateState(.idle, label: "Ready", detail: nil)
            self.emitLauncherState()
        }

        commandExecutor.requestReviewPicture = { [weak self] in
            self?.captureManager.requestPostActionFrame(after: SkydiveProtocolConstants.monotonicNowMs())
        }
        inputTap.onGuardianInput = { [weak self] hardwareTab in
            guard let self else { return false }
            let visible = !self.inputTap.menuActive && self.stateLock.withLock { self.isVisible && self.isStarted }
            if self.commandExecutor.clickPacing.active && !self.commandExecutor.guardian.isPending {
                return self.commandExecutor.clickPacing.finish(tab: hardwareTab && visible) && hardwareTab && visible
            }
            guard let result = self.commandExecutor.guardian.resolve(tab: hardwareTab && visible) else { return false }
            self.respond(to: result)
            return result.approved
        }
        overlayController.onCancelConfirmation = { [weak self] confirmID in
            guard let self, let result = self.commandExecutor.guardian.resolve(tab: false, id: confirmID) else { return }
            self.respond(to: result)
        }

        overlayController.onSpeakText = { [weak self] text in
            self?.speechManager.speak(text)
        }
    }

    private func observeWorkspaceActivation() {
        // A locked desktop can still produce ScreenCaptureKit frames and AX elements.
        // Reject pending work promptly, then require a new safe frame after unlock.
        let onLock: @Sendable (Notification) -> Void = { [weak self] note in
            guard let self else { return }
            self.stateLock.withLock {
                self.voicePrivacy.enter(note.name == NSWorkspace.sessionDidResignActiveNotification ? .inactive : .locked)
            }
            self.inputTap.setComposerCapturingText(false)
            self.overlayController.blurComposer()
            self.overlayController.hideReplyBubble()
            self.overlayController.clearInk()
            self.suppressDesktop(.secureInput, bundle: nil)
            self.speechManager.clearAudio()
        }
        let onUnlock: @Sendable (Notification) -> Void = { [weak self] note in
            guard let self else { return }
            self.stateLock.withLock {
                self.voicePrivacy.leave(note.name == NSWorkspace.sessionDidBecomeActiveNotification ? .inactive : .locked,
                                        at: SkydiveProtocolConstants.monotonicNowMs())
            }
            self.scheduleTextPrivacyProbe()
        }
        lockObserver = DistributedNotificationCenter.default().addObserver(
            forName: Notification.Name("com.apple.screenIsLocked"), object: nil, queue: .main, using: onLock)
        unlockObserver = DistributedNotificationCenter.default().addObserver(
            forName: Notification.Name("com.apple.screenIsUnlocked"), object: nil, queue: .main, using: onUnlock)
        sessionObserver = NSWorkspace.shared.notificationCenter.addObserver(
            forName: NSWorkspace.sessionDidResignActiveNotification, object: nil, queue: .main, using: onLock)
        sessionActiveObserver = NSWorkspace.shared.notificationCenter.addObserver(
            forName: NSWorkspace.sessionDidBecomeActiveNotification, object: nil, queue: .main, using: onUnlock)
        workspaceObserver = NSWorkspace.shared.notificationCenter.addObserver(
            forName: NSWorkspace.didActivateApplicationNotification,
            object: nil,
            queue: .main
        ) { [weak self] notification in
            guard let self else { return }
            let activatedAt = SkydiveProtocolConstants.monotonicNowMs()
            self.shortcutLink.refreshService()
            self.nativeTranscriber.cancelPendingRelease()
            self.captureManager.foregroundChanged(at: activatedAt)
            let app = notification.userInfo?[NSWorkspace.applicationUserInfoKey] as? NSRunningApplication
            if case .suppressed(let reason) = self.privacyPolicy.evaluate(frontmostBundleID: app?.bundleIdentifier) {
                self.suppressDesktop(reason, bundle: app?.bundleIdentifier)
            } else if self.stateLock.withLock({
                guard let trusted = self.voicePrivacy.textOnlySurface else { return false }
                return trusted.pid != app?.processIdentifier || trusted.bundleID != app?.bundleIdentifier
            }) {
                self.invalidateObservation(reason: "secure_input")
            }
            self.axBuilder.forceNextKeyframe()
            if let pid = app?.processIdentifier, pid > 0, pid != getpid() {
                self.axObserverMonitor.observe(pid: pid)
            }

            self.stateLock.withLock {
                if self.currentMode != .background { self.axObservations.reset(after: activatedAt) }
            }
            // A different process can own the same bundle identifier.
            self.cancelPendingConfirmIfAny()
            self.pushPermissionsIfChanged()
        }
    }

    private func handleMicAudioChunk(_ pcmData: Data, bypassStreamingCheck: Bool = false) {
        let (sttMode, streaming) = stateLock.withLock { (voiceSttMode, isMicStreaming) }
        guard (streaming && micCapture.state == .listening) || bypassStreamingCheck else { return }
        if !bypassStreamingCheck {
            guard stateLock.withLock({ !voicePrivacy.blocked }) else { return }
            if IsSecureEventInputEnabled() || PrivacyPolicy.desktopUnavailable() {
                secureInputDetectedByMicrophone()
                return
            }
        }

        // Route-aware acoustic echo gate: on built-in/external speakers, suppress both
        // VAD events and raw PCM16 uplink during agent playout + 450 ms acoustic decay
        // tail so xAI Grok Live / local VAD never self-interrupts mid-sentence.
        if speechManager.isEchoGated() {
            stateLock.withLock { vadDetector.reset() }
            return
        }

        let level = PCMChunker.normalizedRmsLevel(pcm16: pcmData)
        let (vadEvent, eventSeq) = stateLock.withLock { () -> (VADEvent, UInt64) in
            let ev = vadDetector.processLevel(level)
            switch ev {
            case .speechStarted, .speculativePause, .speechResumed:
                voiceEventSeq &+= 1
                return (ev, voiceEventSeq)
            case .utteranceEnded, .idleReset, .none:
                return (ev, voiceEventSeq)
            }
        }

        let monoMs = SkydiveProtocolConstants.monotonicNowMs()
        switch vadEvent {
        case .speechStarted:
            commandExecutor.bumpHoldEpochForSpeechOnset(
                sequence: eventSeq, awaitAcknowledgement: stateLock.withLock { hasSpeechHoldV2 },
                monotonicMs: monoMs
            )
            cancelPendingConfirmIfAny()
            if stateLock.withLock({ currentMode != .dryRun }) && CGPreflightScreenCaptureAccess() {
                captureManager.requestWarmupFrame()
            }
            socketClient.sendText(
                type: "voice.speech_onset",
                data: [
                    "seq": .int(Int64(eventSeq)),
                    "monotonic_ms": .double(monoMs),
                ]
            )
        case .speculativePause(let pauseMs):
            var data: [String: JSONValue] = [
                "seq": .int(Int64(eventSeq)),
                "pause_ms": .double(pauseMs),
                "monotonic_ms": .double(monoMs),
            ]
            if sttMode == .native, let partial = nativeTranscriber.currentPartialTranscript() {
                data["partial_text"] = .string(partial)
            }
            socketClient.sendText(type: "voice.speculative_pause", data: data)
        case .speechResumed:
            socketClient.sendText(
                type: "voice.speech_resumed",
                data: [
                    "seq": .int(Int64(eventSeq)),
                    "monotonic_ms": .double(monoMs),
                ]
            )
        case .utteranceEnded(reason: "max_utterance") where sttMode == .native:
            nativeTranscriber.discardOverlongUtterance()
        case .utteranceEnded, .idleReset:
            if sttMode == .native {
                let stillActive = stateLock.withLock { isMicStreaming && !micPausedForTTS }
                nativeTranscriber.finishCurrentUtterance(restartAfter: stillActive)
            }
        case .none:
            break
        }

        guard sttMode == .server else { return }
        sendMicPCM(pcmData)
    }

    private func sendMicPCM(_ pcmData: Data) {
        let seq = stateLock.withLock { () -> UInt32 in
            audioSeq &+= 1
            if audioSeq == 0 { audioSeq = 1 }
            return audioSeq
        }
        socketClient.sendBinary(
            MediaFrame(
                kind: .micPCM16,
                timestamp: Date().timeIntervalSince1970,
                seq: seq,
                payload: pcmData
            )
        )
    }

    func feedMicLevelForTesting(_ level: Double) {
        let clamped = max(0.0, min(1.0, level))
        let db = clamped * 50.0 - 50.0
        let amp = pow(10.0, db / 20.0)
        let sample = Int16(max(-32767.0, min(32767.0, (amp * 32768.0).rounded())))
        var samples = [Int16](repeating: sample, count: PCMChunker.defaultChunkSamples)
        let data = samples.withUnsafeMutableBytes { Data($0) }
        handleMicAudioChunk(data, bypassStreamingCheck: true)
    }

    private func pushPermissionsIfChanged() {
        let current = permissionsManager.currentStatus()
        activateCapabilitiesForGrantedPermissions(current)
        let changed = stateLock.withLock { () -> Bool in
            guard lastSentPermissions != current else { return false }
            lastSentPermissions = current
            return true
        }
        if changed {
            socketClient.sendText(type: "permissions.status", data: current.toJSONObject())
        }
    }

    private func activateCapabilitiesForGrantedPermissions(_ status: PermissionsSnapshot) {
        let (started, captureEnabled) = stateLock.withLock { (isStarted, captureEnabledFromSession) }
        if started && status.screenRecording == "granted" && captureEnabled {
            captureManager.start()
        }
        if started && status.accessibility == "granted" && !inputTap.isActiveTap {
            _ = inputTap.start()
        }
    }

    private func submitUserText(_ text: String, source: String?) {
        let (mode, blocked, revision) = stateLock.withLock { (currentMode, voicePrivacy.blocked, voicePrivacy.revision) }
        if blocked {
            guard source == nil else { return }
            textPrivacyQueue.async { [weak self] in
                self?.checkTextOnlyPrivacy(submission: (text, mode, revision))
            }
            return
        }
        let front = NSWorkspace.shared.frontmostApplication
        if mode == .background && !bindFrontmost(front) {
            overlayController.showBanner("Activate the target window and try again")
            return
        }
        var data: [String: JSONValue] = [
            "text": .string(text),
            "mode": .string(mode.rawValue),
        ]
        if let source {
            data["source"] = .string(source)
        }
        if let bundle = front?.bundleIdentifier {
            data["target_bundle_id"] = .string(bundle)
        }
        // Always request a fresh still frame when Screen Recording is granted so a
        // stationary screen (or recovery after SecureInput / protected app) never starves.
        if mode != .dryRun, CGPreflightScreenCaptureAccess() {
            let submitted = SkydiveProtocolConstants.monotonicNowMs()
            stateLock.withLock { axObservations.reset(after: submitted) }
            if let front, front.processIdentifier != getpid(), front.bundleIdentifier != nil {
                data["target_pid"] = .int(Int64(front.processIdentifier))
                data["submitted_monotonic_ms"] = .double(submitted)
            }
            captureManager.setReadingLabels(false)
            captureManager.requestPostActionFrame(after: submitted)
        }
        overlayController.beginFollowUp()
        socketClient.sendText(type: "input.text", data: data)
        if source == nil { rememberTextInputIfIdle() }
    }

    private var mayPresentReply: Bool {
        stateLock.withLock {
            !voicePrivacy.blocked || (!voicePrivacy.awaitingUnlock && voicePrivacy.textOnlySurface != nil)
        }
    }

    private func handleEnvelope(_ envelope: WireEnvelope) {
        switch envelope.type {
        case "session.created":
            handleSessionCreated(envelope.data)

        case "launcher.history":
            guard let values = envelope.data["prompts"]?.arrayValue, values.count <= 100 else { return }
            let prompts = values.compactMap(\.stringValue)
            if prompts.count == values.count { overlayController.restoreHistory(prompts) }

        case "computer.label.updated", "overlay.status":
            let rawState = envelope.data["state"]?.stringValue ?? "idle"
            let state = BuddyState(rawValue: rawState) ?? .idle
            let label = envelope.data["label"]?.stringValue ?? rawState.capitalized
            let detail = envelope.data["detail"]?.stringValue
            var stateChanged = false
            let shouldApply = stateLock.withLock { () -> Bool in
                // A queued pause can arrive arbitrarily late after a local stop.
                // Only a new active state makes a remote pause meaningful again.
                if state == .paused && stoppedByKillswitch { return false }
                if !Self.isTerminalTurnState(state) && state != .paused {
                    stoppedByKillswitch = false
                }
                stateChanged = taskState != state
                taskState = state
                return true
            }
            if shouldApply {
                if state == .thinking {
                    axBuilder.retainPlanningTable(envelope.data["ax_table_id"]?.stringValue)
                    let seq = envelope.data["frame_seq"]?.intValue.flatMap(UInt64.init(exactly:))
                    let coords = envelope.data["prepare_labels"]?.arrayValue
                    var area: CGRect?
                    if let coords, coords.count == 4 {
                        let box = coords.compactMap(\.doubleValue)
                        if box.count == 4, box.allSatisfy(\.isFinite), box[2] > 0, box[3] > 0 {
                            area = CGRect(x: box[0], y: box[1], width: box[2], height: box[3])
                        }
                    }
                    captureManager.retainPlanningFrame(seq, prepareLabelsIn: area)
                } else if Self.isTerminalTurnState(state) || state == .paused {
                    axBuilder.retainPlanningTable(nil)
                    captureManager.retainPlanningFrame(nil)
                    captureManager.setReadingLabels(false)
                }
                let (activeMode, baseSessionMode) = stateLock.withLock { () -> (SkydiveMode, SkydiveMode) in
                    if Self.isTerminalTurnState(state) {
                        let prev = currentMode
                        currentMode = sessionMode
                        return (prev, sessionMode)
                    }
                    return (currentMode, sessionMode)
                }
                if Self.isTerminalTurnState(state) || state == .paused {
                    takeover.cancel()
                    if Self.isTerminalTurnState(state) && activeMode == .drive && modifierTracker.snapshotHeld().isEmpty {
                        inputTap.finishDrivingPointer()
                    }
                    inputTap.setDrivingTurn(false)
                } else if activeMode == .drive && (state == .thinking || state == .working) {
                    inputTap.setDrivingTurn(true)
                }
                let showText = mayPresentReply
                overlayController.updateState(state, label: showText ? label : state.rawValue.capitalized,
                                              detail: showText ? detail : nil)
                // The control peer already knows its own label. Publish changes
                // to the independent host observer without echoing the label.
                if stateChanged { emitLauncherState(reportToControl: false) }
                if Self.isTerminalTurnState(state) {
                    inputTap.setMode(baseSessionMode)
                    overlayController.updateMode(baseSessionMode)
                    releaseHeldInputsAtTurnBoundary()
                }
            }

        case "computer.commands":
            handleComputerCommands(envelope.data)

        case "computer.inspect.request":
            handleInspectRequest(envelope.data)

        case "audio.clear":
            speechManager.clearAudio()
            let clearReason = envelope.data["reason"]?.stringValue ?? "stop"
            if clearReason == "user_barge_in" || clearReason == "escape" || clearReason == "stop" || clearReason == "voice_reconfigure" {
                // An audio flush for this exact onset must not invalidate its
                // warm-up image. A confirmation's turn.cancel is still strict.
                let seq = envelope.data["cleared_before_seq"]?.intValue.flatMap { UInt64(exactly: $0) }
                let speechFlush = clearReason == "user_barge_in" && seq.map(commandExecutor.awaitsSpeechReply) == true
                if clearReason == "escape" || clearReason == "stop" { overlayController.hideReplyBubble() }
                cancelActiveExecutionFromHost(recordInputBoundary: !speechFlush)
            }

        case "turn.cancel":
            axBuilder.forceNextKeyframe()
            // ControlSocketClient consumes frames serially. Queued work has
            // the old generation. A replacement turn may reuse a newer frame
            // taken before the host sent its cancellation.
            let reason = envelope.data["reason"]?.stringValue
            let replacing = reason == "superseded_by_new_turn" || reason == "voice_correction"
            overlayController.hideReplyBubble()
            cancelActiveExecutionFromHost(recordInputBoundary: !replacing)

        case "computer.hold":
            guard let held = envelope.data["held"]?.boolValue,
                  let rawEpoch = envelope.data["hold_epoch"]?.intValue, rawEpoch >= 0 else { return }
            let seq = envelope.data["speech_seq"]?.intValue.flatMap { UInt64(exactly: $0) }
            guard envelope.data["speech_seq"] == nil || seq != nil else { return }
            if commandExecutor.receiveSpeechHold(epoch: UInt64(rawEpoch), held: held, sequence: seq), held {
                cancelActiveExecutionFromHost(recordInputBoundary: false)
            }

        case "mic.control":
            handleMicControl(envelope.data)

        case "computer.safety.started":
            if let check = envelope.data["check_id"]?.stringValue ?? envelope.data["cmd_id"]?.stringValue {
                overlayController.startSafetyCheck(check)
            }

        case "computer.safety.finished":
            let outcome = envelope.data["outcome"]?.stringValue
            if outcome != "allowed", let check = envelope.data["check_id"]?.stringValue,
               let result = commandExecutor.guardian.resolve(tab: false, checkID: check) {
                overlayController.cancelPendingConfirm(id: result.request.confirmId)
            }
            if let check = envelope.data["check_id"]?.stringValue ?? envelope.data["cmd_id"]?.stringValue {
                overlayController.finishSafetyCheck(check, outcome: outcome ?? "unavailable",
                    reason: envelope.data["explanation"]?.stringValue ?? "")
            }

        case "confirm.request":
            handleConfirmRequest(envelope.data)

        case "say":
            guard mayPresentReply else { return }
            let text = envelope.data["text"]?.stringValue ?? ""
            let speak = envelope.data["speak"]?.boolValue ?? true
            if !text.isEmpty {
                // Keep the 42pt capsule uncluttered; display conversational replies outside in the Reply Bubble.
                overlayController.showReplyBubble(text, isError: false)
                if speak {
                    speechManager.speak(text)
                }
            }

        case "ink.draw":
            guard mayPresentReply else { return }
            if let payload = decodeDictionary(envelope.data, as: InkDrawPayload.self) {
                overlayController.drawInk(payload: payload)
            }

        case "ink.clear":
            overlayController.clearInk()

        case "ui.visibility":
            let visible = envelope.data["visible"]?.boolValue ?? true
            stateLock.withLock { isVisible = visible }
            if !visible {
                nativeTranscriber.cancelPendingRelease()
                cancelPendingConfirmIfAny()
                stopMicIfNeeded(commit: false)
            }
            let openComposer = envelope.data["open_composer"]?.boolValue ?? false
            let anchor = envelope.data["anchor"].flatMap { decodeJSONValue($0, as: SkydiveAnchor.self) }
            let focus = envelope.data["focus_composer"]?.boolValue ?? true
            overlayController.setVisibility(visible: visible, openComposer: openComposer, anchor: anchor, focusComposer: focus)
            emitLauncherState()

        case "settings.response":
            if let id = envelope.data["request_id"]?.stringValue, id.hasPrefix(ComposerMenu.checkPrefix) {
                DispatchQueue.main.async { [weak self] in
                    self?.finishSettingsCheck(id, response: envelope.data)
                }
                break
            }
            applyRuntimeSettings(from: envelope.data)
            if let raw = envelope.data["mode"]?.stringValue, let mode = SkydiveMode(rawValue: raw) {
                applyLiveMode(mode)
            }
            if let sections = envelope.data["sections"]?.arrayValue {
                if let id = envelope.data["request_id"]?.stringValue {
                    DispatchQueue.main.async { [weak self] in
                        guard let self else { return }
                        let (session, visible) = self.stateLock.withLock { (self.sessionId, self.isVisible) }
                        guard let menu = self.overlayController.composerMenu.settingsMenu(
                            for: id, session: session, sections: sections
                        ), visible || self.guideController?.model != nil else { return }
                        menu.popUp(positioning: nil, at: NSEvent.mouseLocation, in: nil)
                    }
                }
                for section in sections {
                    guard let controls = section["controls"]?.arrayValue else { continue }
                    for ctrl in controls {
                        guard let ctrlId = ctrl["id"]?.stringValue,
                              let valStr = ctrl["value"]?.stringValue else { continue }
                        switch ctrlId {
                        case "mode", "skydive.mode":
                            if let parsedMode = SkydiveMode(rawValue: valStr) {
                                applyLiveMode(parsedMode)
                            }
                        case "launcherShortcut", "skydive.launcherShortcut":
                            installShortcut(valStr)
                        case "pointerQuietPeriodMs", "skydive.pointerQuietPeriodMs":
                            if let ms = Double(valStr) {
                                inputTap.quietTracker.updateQuietPeriods(pointerMs: ms)
                            }
                        case "keyboardQuietPeriodMs", "skydive.keyboardQuietPeriodMs":
                            if let ms = Double(valStr) {
                                inputTap.quietTracker.updateQuietPeriods(keyboardMs: ms)
                            }
                        case "clickQuietPeriodMs", "skydive.clickQuietPeriodMs":
                            if let ms = Double(valStr) {
                                inputTap.quietTracker.updateQuietPeriods(clickMs: ms)
                            }
                        case "pointerSpeedMode", "skydive.pointerSpeedMode":
                            if let mode = PointerSpeedMode(rawValue: valStr.lowercased()) {
                                commandExecutor.setPointerSpeedMode(mode)
                            }
                        case "voiceSttMode", "skydive.voiceSttMode":
                            if let mode = VoiceSttMode(rawValue: valStr.lowercased()) {
                                applyVoiceSttMode(mode)
                            }
                        case "enablePrivateSPI", "skydive.enablePrivateSPI":
                            let enabled = (valStr.lowercased() == "true" || valStr == "1")
                            DynamicSPI.shared.setEnabled(enabled)
                        default:
                            break
                        }
                    }
                }
            }

        case "permissions.get":
            let status = permissionsManager.currentStatus()
            activateCapabilitiesForGrantedPermissions(status)
            stateLock.withLock { lastSentPermissions = status }
            socketClient.sendText(type: "permissions.status", id: envelope.id, data: status.toJSONObject())

        case "permissions.prompt":
            let rawPerm = envelope.data["permission"]?.stringValue ?? "screen_recording"
            let rawAction = envelope.data["action"]?.stringValue ?? "prompt"
            let perm = SkydivePermissionKind(rawValue: rawPerm) ?? .screenRecording
            let action = SkydivePermissionAction(rawValue: rawAction) ?? .prompt
            permissionsManager.handlePrompt(permission: perm, action: action) { [weak self] status in
                guard let self else { return }
                self.activateCapabilitiesForGrantedPermissions(status)
                self.stateLock.withLock { self.lastSentPermissions = status }
                self.socketClient.sendText(type: "permissions.status", id: envelope.id, data: status.toJSONObject())
            }

        case "permissions.relaunch":
            let status = permissionsManager.currentStatus()
            stateLock.withLock { lastSentPermissions = status }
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

    @discardableResult
    private func bindFrontmost(_ app: NSRunningApplication?) -> Bool {
        guard let app, !app.isTerminated, app.processIdentifier > 0, app.processIdentifier != getpid(),
              let bundle = app.bundleIdentifier, !bundle.isEmpty,
              !privacyPolicy.isProtectedBundleID(bundle),
              !privacyPolicy.isProtectedAppName(app.localizedName ?? "") else { return false }
        if let previous = commandExecutor.currentBackgroundTarget().pid, previous != app.processIdentifier {
            commandExecutor.recordInterruption()
            axBuilder.clearTables()
        }
        commandExecutor.setBoundTarget(bundleID: bundle, pid: app.processIdentifier)
        captureManager.setCaptureTarget(mode: .background, bundleID: bundle, pid: app.processIdentifier)
        return true
    }

    private func handleSessionCreated(_ data: [String: JSONValue]) {
        cancelPendingConfirmIfAny()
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

        axBuilder.clearTables()
        axBuilder.forceNextKeyframe()
        captureManager.retainPlanningFrame(nil)
        captureManager.setReadingLabels(false)
        privacyPolicy.updateProtectedBundleIDs(protectedIDs)
        installShortcut(data["launcher_shortcut"]?.stringValue ?? "Option+Space")
        applyRuntimeSettings(from: data)
        let targetBundle = data["target_bundle_id"]?.stringValue
        if let targetBundle, !targetBundle.isEmpty {
            commandExecutor.setBoundTarget(bundleID: targetBundle)
        }
        if mode != .background || targetBundle?.isEmpty == false ||
            !bindFrontmost(NSWorkspace.shared.frontmostApplication) {
            captureManager.setCaptureTarget(mode: mode, bundleID: targetBundle, pid: nil)
        }
        captureManager.forceNextKeyframe()
        let initialVisible = data["visible"]?.boolValue ?? (anchor != nil)
        stateLock.withLock {
            sessionId = sid
            hasSpeechHoldV2 = data["capabilities"]?.arrayValue?.contains(.string("speech_hold_v2")) == true
            hasGuardianBinding = data["capabilities"]?.arrayValue?.contains(.string("safety_guardian_v1")) == true
            sessionMode = mode
            currentMode = mode
            captureEnabledFromSession = captureEnabled
            isVisible = initialVisible
            axObservations.reset()
        }
        inputTap.setMode(mode)
        overlayController.updateMode(mode)
        if initialVisible {
            overlayController.setVisibility(visible: true, openComposer: false, anchor: anchor)
        } else {
            stopMicIfNeeded(commit: false)
            overlayController.setVisibility(visible: false, openComposer: false, anchor: nil)
        }
        if let frontPID = NSWorkspace.shared.frontmostApplication?.processIdentifier,
           frontPID > 0, frontPID != getpid() {
            axObserverMonitor.observe(pid: frontPID)
        }
        if stateLock.withLock({ isStarted }) {
            let bundle = NSWorkspace.shared.frontmostApplication?.bundleIdentifier
            if case .suppressed(let reason) = privacyPolicy.evaluate(frontmostBundleID: bundle) {
                invalidateObservation(reason: reason.rawValue)
            } else if stateLock.withLock({ voicePrivacy.blocked }) {
                // Reconnect: a new host must learn the restriction before the exception.
                invalidateObservation(reason: "secure_input")
            }
        }
        activateCapabilitiesForGrantedPermissions(permissionsManager.currentStatus())
        emitLauncherState()
    }

    private func handleComputerCommands(_ data: [String: JSONValue]) {
        let received = SkydiveProtocolConstants.monotonicNowMs()
        guard let payload = decodeDictionary(data, as: ComputerCommandsPayload.self) else {
            return
        }

        // Only session and settings events can escalate execution mode or change
        // the capture target; a per-turn guide downgrade from drive/background is
        // permitted and restored on turn completion or cancellation.
        let modeAllowed: Bool = stateLock.withLock {
            if payload.isHeldInputCleanup { return true }
            guard !voicePrivacy.blocked || payload.isCleanupOnly || payload.mode == .dryRun else { return false }
            if currentMode == payload.mode || payload.mode == .dryRun {
                return true
            }
            if payload.mode == .guide && (sessionMode == .drive || sessionMode == .background) {
                currentMode = .guide
                return true
            }
            return false
        }
        if modeAllowed && payload.mode == .guide {
            inputTap.setMode(.guide)
            overlayController.updateMode(.guide)
        }

        // Cancellation must wake an in-flight review before joining its serial queue.
        let cancelsReview = payload.cmds.count == 1 && payload.cmds.first?.verb == "confirm" &&
            payload.cmds.first?.args == [.string("cancel")] && payload.streamUpdates?.isEmpty != false &&
            payload.checkId == nil
        if cancelsReview && modeAllowed && payload.mode == .drive { commandExecutor.clickPacing.finish(tab: false) }
        let overlapsReview = commandExecutor.clickPacing.active && !payload.isCleanupOnly && !cancelsReview &&
            (payload.usesPhysicalHID || payload.cmds.contains { !["wait", "sleep", "release"].contains($0.verb) })
        let enqueueGen = commandExecutor.currentCancellationGeneration()
        commandQueue.async { [weak self] in
            guard let self else { return }
            let started = SkydiveProtocolConstants.monotonicNowMs()
            let modeStillAllowed = self.stateLock.withLock {
                if payload.isHeldInputCleanup { return true }
                guard !self.voicePrivacy.blocked || payload.isCleanupOnly || payload.mode == .dryRun else { return false }
                return self.currentMode == payload.mode ||
                    payload.mode == .dryRun ||
                    (payload.mode == .guide && (self.sessionMode == .drive || self.sessionMode == .background))
            }
            let primary = payload.cmds.last
            // Streaming input, held keys and accelerated label matching have their own
            // pacing and must not be serialized behind screenshot stabilization.
            let waitForImage = payload.needsPostActionFrame && primary?.readLabelsAfter != true &&
                primary?.element?.cueIndex == nil &&
                ["open", "menu", "click", "double", "select", "set_value", "drag", "scroll_to"].contains(primary?.verb ?? "")
            let baseline = waitForImage ? self.captureManager.latestLumaGrid() : nil
            let outcome: CommandExecutionOutcome
            if overlapsReview {
                outcome = CommandExecutionOutcome(ok: false, error: "review_in_progress", status: .skipped)
            } else if modeAllowed && modeStillAllowed &&
                self.commandExecutor.currentCancellationGeneration() == enqueueGen {
                if payload.mode == .drive && (payload.usesPhysicalHID || payload.needsPostActionFrame) && !payload.isHeldInputCleanup {
                    self.inputTap.beginDrivingAction()
                    self.overlayController.releaseSubmittedEditorForAction()
                }
                if payload.usesPhysicalHID && !payload.isHeldInputCleanup { self.inputTap.setDrivingTurn(true) }
                outcome = self.commandExecutor.execute(payload: payload, turnGeneration: enqueueGen)
                if payload.mode == .drive, outcome.ok, !payload.isHeldInputCleanup,
                   let verb = primary?.verb,
                   ["drag", "scroll", "click", "double", "release", "press", "hold"].contains(verb),
                   self.modifierTracker.snapshotHeld().isEmpty {
                    self.inputTap.returnPointerAfterAction()
                }
            } else {
                outcome = CommandExecutionOutcome(
                    ok: false, error: "cancelled", status: .skipped, code: .cancelled,
                    heldModifiers: self.modifierTracker.snapshotAIHeldModifiers()
                )
            }
            // Keep monitoring while the planner waits for a receipt, a new
            // frame or the next model chunk. Do not re-arm after an interruption.
            if !self.stateLock.withLock({ self.currentMode == .drive &&
                (self.currentState == .thinking || self.currentState == .working) }) {
                self.inputTap.setDrivingTurn(false)
            }

            // A stale frame belongs to this command. Its keyed result below must
            // not interrupt a newer turn through an unscoped input event.
            if let nack = outcome.nackReason, nack != "stale_display_frame" {
                if nack == "protected_app" || nack == "secure_input" { self.suppressMicForPrivacy() }
                let nackMonoMs = SkydiveProtocolConstants.monotonicNowMs()
                let nackNtpMs = SkydiveProtocolConstants.ntpNowMs()
                let released = self.modifierTracker.releaseIfPermitted()
                self.socketClient.sendText(
                    type: "computer.input.nack",
                    data: [
                        "reason": .string(nack),
                        "held_released": .array(released.map { .string($0) }),
                        "scope": .string(InputNackScope.all.rawValue),
                        "interrupt_monotonic_ms": .double(nackMonoMs),
                        "interrupt_ntp_ms": .double(nackNtpMs),
                    ]
                )
            }

            var resultObj: [String: JSONValue] = [
                "cmd_id": .string(payload.cmdId),
                "ok": .bool(outcome.ok),
                "applied_at": .double(Date().timeIntervalSince1970 * 1000.0),
                "status": .string(outcome.status.rawValue),
                "code": .string(outcome.code.rawValue),
                "held_modifiers": .array(outcome.heldModifiers.map { .string($0) }),
                "received_monotonic_ms": .double(received),
                "started_monotonic_ms": .double(started),
                "completed_monotonic_ms": .double(outcome.completedMonotonicMs),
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
            if let abortedAt = outcome.abortedAt {
                resultObj["aborted_at"] = .int(Int64(abortedAt))
            }
            if let postState = outcome.postState, !postState.isEmpty {
                resultObj["post_state"] = .object(postState.toJSONObject())
            }
            if payload.needsPostActionFrame && (outcome.ok || outcome.code == .staleContext) &&
                self.commandExecutor.currentCancellationGeneration() == enqueueGen {
                if outcome.ok && payload.mode == .background {
                    let postTarget = self.commandExecutor.currentBackgroundTarget()
                    self.captureManager.setCaptureTarget(
                        mode: .background,
                        bundleID: postTarget.bundleID ?? payload.targetBundleId,
                        pid: postTarget.pid
                    )
                }
                var waiter: ActionReceiptWaiter?
                if outcome.ok, let baseline, let verb = primary?.verb {
                    let machine = ActionSettlerStateMachine(
                        baselineGrid: baseline,
                        targetPID: payload.inputCapturePID ?? self.axObserverMonitor.currentObservedPID(),
                        startedAtMs: outcome.completedMonotonicMs,
                        timeoutMs: ActionSettlerStateMachine.recommendedTimeoutMs(verb: verb)
                    )
                    waiter = ActionReceiptWaiter(commandID: payload.cmdId, frameGen: payload.frameGen, machine: machine)
                }
                self.stateLock.withLock {
                    self.axObservations.didAct(at: outcome.completedMonotonicMs)
                    self.activeSettler = waiter
                }
                let readNext = outcome.ok && payload.mode == .drive && payload.cmds.count == 1 &&
                    payload.cmds.first?.verb == "click" && payload.cmds.first?.readLabelsAfter == true
                if !readNext { self.captureManager.setReadingLabels(false) }
                if outcome.ok && payload.mode == .drive, let markerPt = outcome.lastPointerPoint {
                    self.captureManager.recordPendingPointerMarker(
                        globalPoint: markerPt,
                        recordedAtMs: outcome.completedMonotonicMs
                    )
                }
                self.captureManager.requestPostActionFrame(
                    after: outcome.completedMonotonicMs,
                    readingFrom: readNext ? payload.frameSeq : nil, owner: payload.inputCapturePID
                )
                if let waiter {
                    let decision = waiter.wait()
                    self.stateLock.withLock { self.activeSettler = nil }
                    var post = outcome.postState?.toJSONObject() ?? [:]
                    switch decision {
                    case let .settled(reason, seq, elapsed):
                        post["settled_frame_seq"] = .int(Int64(seq))
                        post["settle_reason"] = .string(reason.rawValue)
                        post["settle_ms"] = .double(elapsed)
                    case let .timedOut(elapsed):
                        post["settle_reason"] = .string(SettleReason.timeout.rawValue)
                        post["settle_ms"] = .double(elapsed)
                    case .pending:
                        break
                    }
                    if !post.isEmpty { resultObj["post_state"] = .object(post) }
                }
            }
            if outcome.code == .cancelled || outcome.code == .staleContext {
                self.interruptionLock.withLock {
                    self.socketClient.sendText(type: "computer.command.results", data: resultObj)
                }
            } else {
                self.socketClient.sendText(type: "computer.command.results", data: resultObj)
            }
        }
    }

    private func interruptAndNotify(
        reason: String, scope: InputNackScope = .all,
        mono: Double = SkydiveProtocolConstants.monotonicNowMs(),
        ntp: Double = SkydiveProtocolConstants.ntpNowMs(),
        revision: Int64? = nil
    ) {
        stateLock.withLock { activeSettler }?.cancel()
        captureManager.clearPendingPointerMarker()
        interruptionLock.withLock {
            commandExecutor.recordInterruption(monotonicMs: mono, ntpMs: ntp)
            inputTap.setDrivingTurn(false)
            let released = modifierTracker.releaseIfPermitted()
            var nack: [String: JSONValue] = [
                "reason": .string(reason),
                "held_released": .array(released.map { .string($0) }),
                "scope": .string(scope.rawValue),
                "interrupt_monotonic_ms": .double(mono),
                "interrupt_ntp_ms": .double(ntp),
            ]
            if let revision { nack["interruption_revision"] = .int(revision) }
            socketClient.sendText(type: "computer.input.nack", data: nack)
        }
    }

    private func invalidateObservation(reason: String) {
        if reason == "secure_input" || reason == "protected_app" { suppressMicForPrivacy() }
        stateLock.withLock { axObservations.reset() }
        interruptAndNotify(reason: reason)
        axBuilder.clearTables()
        cancelPendingConfirmIfAny()
    }

    private func updateVideoPause(_ reason: ComposerCaptureGate.Reason, active: Bool) {
        guard captureManager.setComposerPause(reason, active: active) else { return }
        stateLock.withLock { axObservations.reset() }
        axBuilder.clearTables()
        if !captureManager.composerPaused {
            axBuilder.forceNextKeyframe()
            captureManager.requestWarmupFrame()
        }
    }

    private func scheduleAX(frameSeq: UInt64, captureMs: Double, target: AXObservationQueue.Target, force: Bool) {
        guard captureManager.acceptsCapture(captureMs) else { return }
        let request = stateLock.withLock {
            axObservations.enqueue(frameSeq: frameSeq, captureMs: captureMs, target: target)
        }
        guard let request else { return }
        scanAX(request, force: force)
    }

    private func scanAX(_ request: AXObservationQueue.Request, force: Bool) {
        let target = request.target
        axQueue.async { [weak self] in
            guard let self, self.stateLock.withLock({ self.axObservations.shouldScan(request) }) else { return }
            // Foreground scans follow the actual active process, never an app
            // remembered from the input that triggered this observation.
            let snapshot = self.axBuilder.captureFrontmostSnapshot(
                frameSeq: request.frameSeq,
                preferredPID: target.background ? target.pid : nil,
                shouldPublish: { observation in
                    self.stateLock.withLock { self.axObservations.accept(observation, for: request, force: force) }
                }
            )
            if let snapshot, !PrivacyPolicy.desktopUnavailable(), !self.captureManager.composerPaused,
               self.stateLock.withLock({ self.axObservations.canPublish(snapshot, for: request) }) {
                self.socketClient.sendText(type: "ax.elements", data: snapshot.toJSONObject())
            }
        }
    }

    private func handleConfirmRequest(_ data: [String: JSONValue]) {
        cancelPendingConfirmIfAny()
        guard let request = decodeDictionary(data, as: ConfirmRequestPayload.self) else {
            if let id = data["confirm_id"]?.stringValue {
                socketClient.sendText(type: "confirm.response", data: [
                    "confirm_id": .string(id), "approved": .bool(false), "source": .string("cancel"),
                ])
            }
            return
        }
        guard stateLock.withLock({ isStarted && isVisible && hasGuardianBinding && currentMode == request.mode }),
              inputTap.isActiveTap, DynamicSPI.shared.isEnabled(),
              commandExecutor.stageConfirmation(request) else {
            respond(to: .init(request: request, approved: false))
            return
        }
        overlayController.showConfirmRequest(request) { [weak self] shown in
            guard let self else { return }
            guard shown, !self.inputTap.menuActive, self.stateLock.withLock({ self.isVisible && self.isStarted }) else {
                if let result = self.commandExecutor.guardian.resolve(tab: false, id: request.confirmId) { self.respond(to: result) }
                return
            }
            if !self.commandExecutor.guardian.didShow(request.confirmId) {
                self.overlayController.cancelPendingConfirm(id: request.confirmId)
            }
        }
    }

    private func respond(to result: NativeGuardian.Resolution) {
        let request = result.request
        overlayController.cancelPendingConfirm(id: request.confirmId)
        socketClient.sendText(type: "confirm.response", data: [
            "confirm_id": .string(request.confirmId),
            "check_id": .string(request.checkId),
            "cmd_id": .string(request.cmdId),
            "source": .string(result.approved ? "tab" : "cancel"),
            "approved": .bool(result.approved),
        ])
    }

    private func cancelPendingConfirmIfAny() {
        if let result = commandExecutor.guardian.resolve(tab: false) { respond(to: result) }
    }

    private func handleInspectRequest(_ data: [String: JSONValue]) {
        guard stateLock.withLock({ !voicePrivacy.blocked }) else { return }
        guard let payload = decodeDictionary(data, as: ComputerInspectRequestPayload.self) else {
            return
        }
        if let displayID = payload.peekDisplayID {
            guard let gen = payload.sourceFrameGen, payload.tier == .standard, payload.axFrameSeq == nil,
                  payload.readLabels != true, !payload.requestId.isEmpty else { return }
            if captureManager.peek(displayID: displayID, generation: gen, requestID: payload.requestId) {
                commandExecutor.cancelCurrentExecution()
                stateLock.withLock { axObservations.reset() }
                axBuilder.forceNextKeyframe()
                cancelPendingConfirmIfAny()
            }
            return
        }
        if let seq = payload.axFrameSeq, payload.tier == .standard, payload.readLabels != true,
           let request = stateLock.withLock({ currentMode == .drive ? axObservations.rescan(frameSeq: seq) : nil }),
           let id = UInt32(exactly: seq), captureManager.observationTarget(for: id) == request.target {
            scanAX(request, force: true)
            return
        }
        let rect: CGRect?
        if let arr = payload.rect, arr.count >= 4 {
            rect = CGRect(x: arr[0], y: arr[1], width: arr[2], height: arr[3])
        } else {
            rect = nil
        }
        captureManager.requestInspectFrame(
            requestId: payload.requestId, rect: rect, tier: payload.tier, readLabels: payload.readLabels == true
        )
    }

    private func applyLiveMode(_ mode: SkydiveMode) {
        let changed = stateLock.withLock {
            guard currentMode != mode || sessionMode != mode else { return false }
            sessionMode = mode
            commandExecutor.recordInterruption()
            currentMode = mode
            axObservations.reset()
            return true
        }
        guard changed else { return }
        nativeTranscriber.cancelPendingRelease()
        cancelPendingConfirmIfAny()
        releaseHeldInputsAtTurnBoundary()
        overlayController.clearInk()
        axBuilder.clearTables()
        if mode != .background || !bindFrontmost(NSWorkspace.shared.frontmostApplication) {
            captureManager.setCaptureTarget(mode: mode, bundleID: nil, pid: nil)
        }
        inputTap.setMode(mode)
        let active = stateLock.withLock { currentState == .thinking || currentState == .working }
        inputTap.setDrivingTurn(mode == .drive && active)
        overlayController.updateMode(mode)
    }

    private func applyRuntimeSettings(from data: [String: JSONValue]) {
        if let fps = data["frame_rate"]?.intValue {
            captureManager.setFrameRate(fps)
        }
        if let singleDisplay = data["single_display"]?.boolValue {
            captureManager.setSingleDisplay(singleDisplay)
        }
        if let showsCursor = data["shows_cursor"]?.boolValue {
            captureManager.setShowsCursor(showsCursor)
        }
        if let quiet = data["quiet_periods"]?.objectValue {
            inputTap.quietTracker.updateQuietPeriods(
                pointerMs: quiet["pointer_ms"]?.doubleValue,
                keyboardMs: quiet["keyboard_ms"]?.doubleValue,
                clickMs: quiet["click_ms"]?.doubleValue
            )
        }
        if let rawSpeed = data["pointer_speed_mode"]?.stringValue,
           let mode = PointerSpeedMode(rawValue: rawSpeed.lowercased()) {
            commandExecutor.setPointerSpeedMode(mode)
        }
        if let rawStt = data["voice_stt_mode"]?.stringValue,
           let mode = VoiceSttMode(rawValue: rawStt.lowercased()) {
            applyVoiceSttMode(mode)
        }
        if let enableSPI = data["enable_private_spi"]?.boolValue {
            DynamicSPI.shared.setEnabled(enableSPI)
        }
    }

    private func applyVoiceSttMode(_ newMode: VoiceSttMode) {
        let (changed, streaming) = stateLock.withLock { () -> (Bool, Bool) in
            let didChange = voiceSttMode != newMode
            voiceSttMode = newMode
            if didChange {
                vadDetector.reset()
                micPausedForTTS = false
            }
            return (didChange, isMicStreaming)
        }
        if changed { nativeTranscriber.cancelPendingRelease() }
        guard changed, streaming else { return }
        if newMode == .native {
            nativeTranscriber.startListening()
            socketClient.sendText(
                type: "input.audio.end",
                data: [
                    "sample_rate": .int(24_000),
                    "commit": .bool(false),
                ]
            )
        } else {
            nativeTranscriber.stopListening(commitPending: false)
            socketClient.sendText(
                type: "input.audio.start",
                data: [
                    "sample_rate": .int(24_000),
                    "commit": .bool(true),
                ]
            )
        }
    }

    private func emitAudioClear(reason: AudioClearReason) {
        let seqNow = stateLock.withLock { audioSeq }
        var data: [String: JSONValue] = [
            "reason": .string(reason.rawValue),
        ]
        if seqNow > 0 {
            data["cleared_before_seq"] = .int(Int64(seqNow))
        }
        socketClient.sendText(type: "audio.clear", data: data)
    }

    func currentBuddyState() -> BuddyState {
        stateLock.withLock { currentState }
    }

    func currentCaptureSettingsForTesting() -> (mode: SkydiveMode, fps: Int, cursor: Bool, bundleID: String?) {
        let settings = captureManager.currentSettingsForTesting()
        return (stateLock.withLock { currentMode }, settings.fps, settings.cursor, settings.bundleID)
    }

    func currentQuietPeriodsForTesting() -> (pointerMs: Double, keyboardMs: Double, clickMs: Double) {
        inputTap.quietTracker.currentPeriods()
    }

    func currentPointerSpeedModeForTesting() -> PointerSpeedMode {
        commandExecutor.currentPointerSpeedMode()
    }

    func currentSpeechClearGenerationForTesting() -> UInt64 {
        speechManager.currentClearGeneration
    }

    func currentInterruptionRevisionForTesting() -> UInt64 {
        commandExecutor.currentInterruptionRevision()
    }

    func currentCancelGenerationForTesting() -> UInt64 {
        commandExecutor.currentCancellationGeneration()
    }

    func currentModesForTesting() -> (session: SkydiveMode, current: SkydiveMode) {
        stateLock.withLock { (sessionMode, currentMode) }
    }

    func currentVoiceSttModeForTesting() -> VoiceSttMode {
        stateLock.withLock { voiceSttMode }
    }

    func connectSocketOnlyForTesting() {
        socketClient.connect()
    }

    func handleEnvelopeForTesting(_ envelope: WireEnvelope) {
        handleEnvelope(envelope)
    }

    func triggerKillswitch() {
        nativeTranscriber.cancelPendingRelease()
        takeover.cancel()
        interruptAndNotify(reason: "escape_killswitch")
        if stateLock.withLock({ isMicStreaming }) {
            emitAudioClear(reason: .escape)
            stopMicIfNeeded(commit: false)
        }
        speechManager.clearAudio()
        overlayController.clearInk()
        overlayController.hideReplyBubble()
        cancelPendingConfirmIfAny()
        stateLock.withLock {
            taskState = .idle
            stoppedByKillswitch = true
        }
        overlayController.updateState(.idle, label: "Stopped", detail: nil)
        overlayController.showBanner("Stopped")
        emitLauncherState()
    }

    private func triggerUserTakeover(
        scope: InputNackScope = .all,
        interruptMonoMs: Double = SkydiveProtocolConstants.monotonicNowMs(),
        interruptNtpMs: Double = SkydiveProtocolConstants.ntpNowMs()
    ) {
        // Cooperative shared control (matching Codex Skydive): yield the physical
        // mouse/keyboard batch immediately and notify the planner to wait for user
        // quiet, re-inspect the fresh screen, and continue without hard-pausing.
        inputTap.setDrivingTurn(false)
        let id = takeover.begin(at: interruptMonoMs)
        interruptAndNotify(reason: "user_takeover", scope: scope, mono: interruptMonoMs, ntp: interruptNtpMs, revision: id)
        cancelPendingConfirmIfAny()
        requestResumeFrame(id)
    }

    private func requestResumeFrame(_ id: Int64) {
        let now = SkydiveProtocolConstants.monotonicNowMs()
        guard let remaining = takeover.remaining(for: id, tracker: inputTap.quietTracker, now: now) else { return }
        if remaining > 0 {
            DispatchQueue.global(qos: .userInitiated).asyncAfter(deadline: .now() + remaining / 1000.0) { [weak self] in
                self?.requestResumeFrame(id)
            }
        } else {
            // Even a static desktop must produce a fresh image after the user lets go.
            guard stateLock.withLock({ currentMode == .drive &&
                (currentState == .thinking || currentState == .working || currentState == .waiting) }) else { return }
            inputTap.setDrivingTurn(true)
            captureManager.requestPostActionFrame(after: now)
        }
    }

    private func cancelActiveExecutionFromHost(recordInputBoundary: Bool = true) {
        overlayController.clearSafetyCheck()
        takeover.cancel()
        stateLock.withLock { activeSettler }?.cancel()
        captureManager.clearPendingPointerMarker()
        if recordInputBoundary {
            commandExecutor.recordInterruption()
        } else {
            commandExecutor.cancelCurrentExecution()
        }
        inputTap.setDrivingTurn(false)
        let baseSessionMode = stateLock.withLock {
            currentMode = sessionMode
            return sessionMode
        }
        inputTap.setMode(baseSessionMode)
        overlayController.updateMode(baseSessionMode)
        releaseHeldInputsAtTurnBoundary()
        cancelPendingConfirmIfAny()
        overlayController.clearInk()
    }

    private func suppressDesktop(_ reason: PrivacySuppressionReason, bundle: String?) {
        nativeTranscriber.cancelPendingRelease()
        _ = captureManager.applyPrivacyDecision(.suppressed(reason), bundleID: bundle)
        // Capture deduplicates repeated suppressions. Without a stream there
        // was no intervening frame to clear the previous suppression.
        if stateLock.withLock({ !voicePrivacy.blocked || voicePrivacy.textOnlySurface != nil }) {
            invalidateObservation(reason: reason.rawValue)
        }
    }

    private func scheduleTextPrivacyProbe() {
        textPrivacyQueue.async { [weak self] in
            guard let self, !self.textProbeQueued else { return }
            self.textProbeQueued = true
            self.textPrivacyQueue.asyncAfter(deadline: .now() + .milliseconds(450)) { [weak self] in
                self?.textProbeQueued = false
                self?.checkTextOnlyPrivacy()
            }
        }
    }

    /// No screen stream will notify us of unlock when recording was denied.
    /// Recheck focus even without AX notifications, and again before each
    /// typed submission. Nothing from the inspected application is sent.
    private func checkTextOnlyPrivacy(submission: (text: String, mode: SkydiveMode, revision: UInt64)? = nil) {
        guard let revision = stateLock.withLock({ () -> UInt64? in
            guard isStarted, sessionId != nil, voicePrivacy.blocked, !voicePrivacy.awaitingUnlock else { return nil }
            return voicePrivacy.revision
        }) else {
            if submission != nil { overlayController.showBanner("Return to a safe window and try again") }
            return
        }
        let status = permissionsManager.currentStatus()
        let surface = TextOnlySurface.current(status, policy: privacyPolicy)
        var sent = false
        let revoke = stateLock.withLock { () -> Bool in
            guard isStarted, sessionId != nil, voicePrivacy.blocked, revision == voicePrivacy.revision else { return false }
            switch voicePrivacy.reconcileTextOnly(surface, revision: revision) {
            case .revoke: return true
            case .grant:
                var data = status.toJSONObject()
                data["text_only_safe"] = .bool(true)
                socketClient.sendText(type: "permissions.status", data: data)
            case .unchanged: break
            }
            if let submission, submission.revision == revision, submission.mode == currentMode,
               surface != nil, voicePrivacy.textOnlySurface == surface {
                overlayController.beginFollowUp()
                socketClient.sendText(type: "input.text", data: [
                    "text": .string(submission.text), "mode": .string(submission.mode.rawValue),
                ])
                sent = true
            }
            return false
        }
        if revoke { invalidateObservation(reason: "secure_input") }
        if submission != nil {
            if sent {
                rememberTextInputIfIdle()
            }
            else { overlayController.showBanner("Return to a safe window and try again") }
        }
        if status.screenRecording == "denied" {
            scheduleTextPrivacyProbe()
        } else if status.screenRecording == "granted" {
            pushPermissionsIfChanged()
            captureManager.requestWarmupFrame()
        }
    }

    /// The microphone may be the first (or only) source to notice secure
    /// input. Block synchronously, then notify the host off the render thread.
    func secureInputDetectedByMicrophone() {
        let entered = stateLock.withLock { () -> Bool in
            guard !voicePrivacy.blocked else { return false }
            voicePrivacy.enter(.pendingAudioInterruption)
            return true
        }
        guard entered else { return }
        commandExecutor.cancelCurrentExecution()
        DispatchQueue.main.async { [weak self] in
            guard let self else { return }
            self.invalidateObservation(reason: "secure_input")
            self.stateLock.withLock {
                self.voicePrivacy.leave(.pendingAudioInterruption, at: SkydiveProtocolConstants.monotonicNowMs())
            }
        }
    }

    private func suppressMicForPrivacy() {
        let wasActive = stateLock.withLock {
            voicePrivacy.suppress(at: SkydiveProtocolConstants.monotonicNowMs())
            return isMicStreaming
        }
        overlayController.hideReplyBubble()
        overlayController.clearInk()
        scheduleTextPrivacyProbe()
        guard wasActive else { return }
        // Never stop an audio engine synchronously on its own render thread.
        DispatchQueue.main.async { [weak self] in
            guard let self else { return }
            self.stopMicIfNeeded(commit: false)
            self.speechManager.clearAudio()
        }
    }

    private func micAllowed() -> Bool {
        guard stateLock.withLock({ !voicePrivacy.blocked }) else { return false }
        let bundle = NSWorkspace.shared.frontmostApplication?.bundleIdentifier
        if case .suppressed(let reason) = privacyPolicy.evaluate(frontmostBundleID: bundle) {
            suppressDesktop(reason, bundle: bundle)
            return false
        }
        return stateLock.withLock { !voicePrivacy.blocked }
    }

    private func handleMicControl(_ data: [String: JSONValue]) {
        let action = data["action"]?.stringValue ?? ""
        switch action {
        case "start":
            guard stateLock.withLock({ isStarted && isVisible }), micAllowed() else {
                socketClient.sendText(type: "mic.state", data: ["state": .string("unavailable"), "reason": .string("privacy_paused")])
                return
            }
            let (alreadyStreaming, sttMode) = stateLock.withLock { (isMicStreaming, voiceSttMode) }
            guard !alreadyStreaming else {
                if sttMode == .server {
                    socketClient.sendText(
                        type: "input.audio.start",
                        data: [
                            "sample_rate": .int(24_000),
                            "commit": .bool(true),
                        ]
                    )
                }
                socketClient.sendText(type: "mic.state", data: ["state": .string(micCapture.state.rawValue)])
                return
            }
            if micCapture.start() {
                stateLock.withLock {
                    isMicStreaming = true
                    micPausedForTTS = false
                    vadDetector.reset()
                }
                emitLauncherState()
                overlayController.updateAudioLevel(0.1, micActive: micCapture.state == .listening)
                if sttMode == .native {
                    nativeTranscriber.startListening()
                    if micCapture.state != .listening { nativeTranscriber.pauseForTTS() }
                    if stateLock.withLock({ currentState == .listening }) {
                        overlayController.updateState(.listening, label: "Listening…", detail: nil)
                    }
                } else {
                    socketClient.sendText(
                        type: "input.audio.start",
                        data: [
                            "sample_rate": .int(24_000),
                            "commit": .bool(true),
                        ]
                    )
                }
            } else {
                socketClient.sendText(
                    type: "mic.state",
                    data: [
                        "state": .string(MicAudioState.unavailable.rawValue),
                        "reason": .string("microphone_permission_denied"),
                    ]
                )
            }
        case "stop":
            let commit = data["commit"]?.boolValue ?? false
            stopMicIfNeeded(commit: commit)
        case "mute":
            setUserMuted(true)
        case "unmute":
            setUserMuted(false)
        default:
            break
        }
    }

    @MainActor private func showGuide(automatic: Bool, permissionsOnly: Bool = false) {
        if automatic && UserDefaults.standard.string(forKey: GuideModel.key) == GuideStep.complete.rawValue { return }
        let active = stateLock.withLock { OverlayWindowController.shouldShowStopButton(for: currentState) }
        if active { overlayController.showBanner("Stop the task to open the guide"); return }
        let controller = guideController ?? GettingStartedController(permissions: permissionsManager)
        guideController = controller
        controller.onSettings = { [weak self] in self?.overlayController.onOpenSettings?() }
        controller.onStatus = { [weak self] in self?.pushPermissionsIfChanged() }
        controller.onRelaunch = { [weak self] in
            guard let self else { return }
            let manualRestart: @Sendable () -> Void = { [weak self] in
                DispatchQueue.main.async { [weak self] in
                    self?.guideController?.model?.needsManualRestart = true
                }
            }
            if let channel = self.settingsChannel {
                channel.request("relaunch-after-permissions", fallback: manualRestart)
            } else { manualRestart() }
        }
        controller.onOpen = { [weak self] in
            guard let self else { return }
            if !self.stateLock.withLock({ self.isVisible }) { self.toggleLauncherVisibility() }
            else { self.overlayController.setVisibility(visible: true, openComposer: true) }
        }
        handleEscapeDismiss(fromComposer: false)
        controller.show(shortcut: activeShortcut ?? "Not assigned", modelName: guideModel, automatic: automatic)
        if permissionsOnly { controller.model?.move(to: .permissions) }
    }

    @MainActor private func finishSettingsCheck(_ id: String, response: [String: JSONValue]?) {
        let (session, visible) = stateLock.withLock { (sessionId, isVisible) }
        guard let text = overlayController.composerMenu.finishCheck(for: id, session: session, response: response) else { return }
        if visible {
            overlayController.showBanner(text)
        } else if let guideController, let window = NSApp.mainWindow, window.delegate === guideController,
                  window.isVisible, window.attachedSheet == nil {
            // The guide opens settings while the launcher and its banner are hidden.
            let alert = NSAlert()
            alert.alertStyle = .informational
            alert.messageText = text
            alert.beginSheetModal(for: window)
        }
    }

    private var guideModel = ""
    private func updateGuideSummary(_ sections: [JSONValue]) {
        for control in sections.flatMap({ $0["controls"]?.arrayValue ?? [] }) {
            if control["id"]?.stringValue == "modelName", let model = control["value"]?.stringValue {
                guideModel = model
                DispatchQueue.main.async { [weak self] in self?.guideController?.model?.modelName = model }
            }
        }
    }

    private func installShortcut(_ shortcut: String) {
        runOnMain { [weak self] in
            guard let self, self.stateLock.withLock({ self.isStarted }) else { return }
            self.shortcutLink.install(shortcut)
        }
    }

    private func shortcutChanged(_ shortcut: String, success: Bool) {
        if !success {
            let text = hotKeyManager.lastError == -9878 ? "That shortcut is already in use" : "Shortcut unavailable"
            overlayController.showBanner(text)
            if activeShortcut == nil {
                let message = "Skydive: \(text). Choose another launcher in host settings or restart serve with --launcher-shortcut Command+Shift+Space.\n"
                FileHandle.standardError.write(Data(message.utf8))
            }
            if let activeShortcut, activeShortcut != shortcut {
                let rollback: @Sendable () -> Void = { [weak self] in
                    self?.socketClient.sendText(type: "settings.set", data: [
                        "request_id": .string(UUID().uuidString), "id": .string("launcherShortcut"),
                        "value": .string(activeShortcut)
                    ])
                }
                if let channel = settingsChannel { channel.setShortcut(activeShortcut, fallback: rollback) }
                else { rollback() }
            }
            return
        }
        activeShortcut = shortcut
        DispatchQueue.main.async { [weak self] in self?.guideController?.model?.shortcut = shortcut }
    }

    private func runOnMain(_ body: @escaping @Sendable () -> Void) {
        if Thread.isMainThread { body() } else { DispatchQueue.main.async(execute: body) }
    }

    private var shouldRegisterStopShortcut: Bool {
        stateLock.withLock { isStarted && (isVisible || isMicStreaming ||
            OverlayWindowController.shouldShowStopButton(for: currentState)) }
    }

    private func refreshStopShortcut() {
        runOnMain { [weak self] in
            guard let self else { return }
            if self.shouldRegisterStopShortcut {
                let available = self.stopHotKey.current != nil || self.stopHotKey.register(spec: .defaultStop)
                self.overlayController.setStopShortcutAvailable(available)
                if let notice = self.overlayController.composerMenu.updateStopShortcut(
                    available: available, conflict: self.stopHotKey.lastError == OSStatus(eventHotKeyExistsErr),
                    visible: self.stateLock.withLock({ self.isVisible })
                ) {
                    self.overlayController.showBanner(notice)
                }
            } else if self.stopHotKey.current != nil {
                self.stopHotKey.unregister()
            }
        }
    }

    private func launcherPressed(intent: LauncherShortcutIntent = .toggle) {
        guard stateLock.withLock({ isStarted }) else { return }
        let input = LauncherInput.resolve(
            saved: UserDefaults.standard.string(forKey: LauncherInput.key),
            hasDraft: overlayController.hasLauncherDraft,
            canRecord: AVCaptureDevice.authorizationStatus(for: .audio) == .authorized
                && stateLock.withLock { !voicePrivacy.blocked && !isMicStreaming && !isVisible }
        )
        toggleLauncherVisibility(input: input, intent: intent)
    }

    private func rememberTextInputIfIdle() {
        guard !stateLock.withLock({ isMicStreaming }), micCapture.state != .starting else { return }
        UserDefaults.standard.set(LauncherInput.text.rawValue, forKey: LauncherInput.key)
    }

    private func rememberMicChoice(_ active: Bool) {
        let input = active ? overlayController.inputForVoice : .text
        UserDefaults.standard.set(input.rawValue, forKey: LauncherInput.key)
        if active { overlayController.leaveEditorForVoice() }
    }

    private func setUserMuted(_ muted: Bool) {
        guard stateLock.withLock({ isMicStreaming }), muted || micAllowed() else { return }
        micCapture.setMuted(muted)
    }

    private func performMicAction(_ action: MicButtonAction) {
        let (currentlyStreaming, sttMode) = stateLock.withLock { (isMicStreaming, voiceSttMode) }
        let state = micCapture.state
        guard action.accepts(state, streaming: currentlyStreaming) else { return }
        switch action {
        case .mute, .unmute:
            setUserMuted(action == .mute)
            rememberMicChoice(micCapture.state != .muted)
        case .stop, .cancel:
            rememberMicChoice(false)
            stopMicIfNeeded(commit: action == .stop && state == .listening)
        case .start:
            guard micAllowed() else {
                overlayController.showBanner("Voice is paused on this screen")
                return
            }
            if stateLock.withLock({ currentMode == .background }) &&
                !bindFrontmost(NSWorkspace.shared.frontmostApplication) {
                overlayController.showBanner("Activate the target window and try again")
                return
            }
            if micCapture.start() {
                stateLock.withLock {
                    isMicStreaming = true
                    manualMic = true
                    micPausedForTTS = false
                    vadDetector.reset()
                }
                rememberMicChoice(true)
                voiceCues.play(start: true)
                emitLauncherState()
                overlayController.updateAudioLevel(0.1, micActive: micCapture.state == .listening)
                if sttMode == .native {
                    nativeTranscriber.startListening()
                    if micCapture.state != .listening { nativeTranscriber.pauseForTTS() }
                    if stateLock.withLock({ currentState == .listening }) {
                        overlayController.updateState(.listening, label: "Listening…", detail: nil)
                    }
                } else {
                    socketClient.sendText(
                        type: "input.audio.start",
                        data: [
                            "sample_rate": .int(24_000),
                            "commit": .bool(true),
                        ]
                    )
                }
            } else {
                overlayController.showBanner("Microphone permission required")
                permissionsManager.handlePrompt(permission: .microphone, action: .prompt) { [weak self] status in
                    guard let self else { return }
                    self.stateLock.withLock { self.lastSentPermissions = status }
                    self.socketClient.sendText(type: "permissions.status", data: status.toJSONObject())
                }
            }
        }
    }

    private func stopMicIfNeeded(commit: Bool) {
        if !commit { nativeTranscriber.cancelPendingRelease() }
        let (wasStreaming, sttMode, userStarted) = stateLock.withLock { () -> (Bool, VoiceSttMode, Bool) in
            let prev = isMicStreaming
            defer { manualMic = false }
            isMicStreaming = false
            micPausedForTTS = false
            vadDetector.reset()
            return (prev, voiceSttMode, manualMic)
        }
        guard wasStreaming else { return }
        defer { emitLauncherState() }
        defer { if userStarted { voiceCues.play(start: false) } }
        if sttMode == .native {
            let pid = NSWorkspace.shared.frontmostApplication?.processIdentifier
            let mode = stateLock.withLock { currentMode }
            nativeTranscriber.stopListening(commitPending: commit, canSubmit: { [weak self] in
                guard let self, let pid,
                      NSWorkspace.shared.frontmostApplication?.processIdentifier == pid else { return false }
                return self.stateLock.withLock { self.currentMode == mode && !self.voicePrivacy.blocked }
            })
            micCapture.stop(flushRemainder: false)
            overlayController.updateAudioLevel(0.0, micActive: false)
            if stateLock.withLock({ Self.isTerminalTurnState(taskState) }) {
                overlayController.updateState(.idle, label: "", detail: nil)
            }
            socketClient.sendText(
                type: "input.audio.end",
                data: [
                    "sample_rate": .int(24_000),
                    "commit": .bool(commit),
                ]
            )
            return
        }
        // Ordinary chunk delivery stops when isMicStreaming flips. Flush only the
        // previously accepted tail, before the end marker, without starting VAD.
        let finish = commit && micCapture.state == .listening && micAllowed()
            && !IsSecureEventInputEnabled() && !PrivacyPolicy.desktopUnavailable()
        micCapture.stop(flushRemainder: finish) { [weak self] remainder in
            guard let self, !self.speechManager.isEchoGated(),
                  self.stateLock.withLock({ !self.voicePrivacy.blocked && !self.isMicStreaming }) else { return }
            self.sendMicPCM(remainder)
        }
        overlayController.updateAudioLevel(0.0, micActive: false)
        socketClient.sendText(
            type: "input.audio.end",
            data: [
                "sample_rate": .int(24_000),
                "commit": .bool(finish),
            ]
        )
    }

    /// Deterministic toggle transition for the global launcher shortcut:
    /// hides the capsule when already visible, or shows it with the inline composer open when hidden.
    public static func nextLauncherVisibility(currentlyVisible: Bool) -> (visible: Bool, openComposer: Bool) {
        if currentlyVisible {
            return (visible: false, openComposer: false)
        }
        return (visible: true, openComposer: true)
    }

    /// Single `Esc` dismisses a visible capsule only when no active turn is running;
    /// active turns keep the capsule visible so `Esc × 2` remains the emergency killswitch.
    public static func shouldDismissCapsuleOnEscape(isVisible: Bool, state: BuddyState) -> Bool {
        isVisible && !OverlayWindowController.shouldShowStopButton(for: state)
    }

    public func toggleLauncherVisibility() {
        toggleLauncherVisibility(input: .text)
    }

    private func toggleLauncherVisibility(input: LauncherInput, intent: LauncherShortcutIntent = .toggle) {
        guard let next = stateLock.withLock({ () -> (visible: Bool, openComposer: Bool)? in
            guard let visible = intent.nextVisibility(currentlyVisible: isVisible) else { return nil }
            isVisible = visible
            return (visible, visible)
        }) else { return }
        if !next.visible {
            nativeTranscriber.cancelPendingRelease()
            cancelPendingConfirmIfAny()
            stopMicIfNeeded(commit: false)
            inputTap.setComposerCapturingText(false)
        } else if stateLock.withLock({ currentMode != .dryRun }) && CGPreflightScreenCaptureAccess() {
            captureManager.requestWarmupFrame()
        }
        overlayController.setVisibility(visible: next.visible, openComposer: next.openComposer && input.opensEditor,
                                        focusComposer: !input.requestsVoice)
        if next.visible && input.requestsVoice {
            DispatchQueue.main.async { [weak self] in
                guard let self, self.stateLock.withLock({ self.isStarted && self.isVisible && !self.isMicStreaming }) else { return }
                self.performMicAction(.start)
                if !self.stateLock.withLock({ self.isMicStreaming }) {
                    self.overlayController.setVisibility(visible: true, openComposer: true)
                }
            }
        }
        emitLauncherState()
    }

    public func handleEscapeDismiss(fromComposer: Bool) {
        let shouldDismiss = stateLock.withLock { () -> Bool in
            let dismiss = Self.shouldDismissCapsuleOnEscape(isVisible: isVisible, state: currentState)
            if dismiss {
                isVisible = false
            }
            return dismiss
        }
        if shouldDismiss {
            stopMicIfNeeded(commit: false)
            inputTap.setComposerCapturingText(false)
            overlayController.setVisibility(visible: false, openComposer: false)
            emitLauncherState()
        } else if fromComposer {
            overlayController.closeComposerFromVirtualEscape()
        }
    }

    /// Terminal turn states where no AI-held key, modifier, or mouse button may remain pressed.
    public static func isTerminalTurnState(_ state: BuddyState) -> Bool {
        switch state {
        case .idle, .done, .error:
            return true
        case .listening, .thinking, .working, .waiting, .paused:
            return false
        }
    }

    private func releaseHeldInputsAtTurnBoundary() {
        if !modifierTracker.snapshotHeld().isEmpty {
            _ = modifierTracker.releaseIfPermitted()
        }
        // A hold may finish concurrently with the terminal label. Use the
        // original recipients, never the currently focused app or display.
        commandQueue.async { [weak self] in
            guard let self, self.stateLock.withLock({ Self.isTerminalTurnState(self.taskState) }),
                  !self.modifierTracker.snapshotHeld().isEmpty else { return }
            _ = self.modifierTracker.releaseIfPermitted()
        }
    }

    public func isOverlayVisibleForTesting() -> Bool {
        stateLock.withLock { isVisible }
    }

    public func markKeyDownForTesting(_ key: String, code: CGKeyCode) {
        modifierTracker.markKeyDown(key, code: code)
    }

    public func snapshotHeldInputsForTesting() -> [String] {
        modifierTracker.snapshotHeld()
    }

    private func emitLauncherState(reportToControl: Bool = true) {
        refreshStopShortcut()
        let (vis, state, returning, ready) = stateLock.withLock {
            (isVisible, currentState, isReturning, isStarted && sessionId != nil)
        }
        let working = (state == .thinking || state == .working || state == .listening)
        settingsChannel?.state(visible: vis, working: working, returning: returning, sessionReady: ready)
        guard reportToControl else { return }
        socketClient.sendText(
            type: "launcher.state",
            data: [
                "visible": .bool(vis),
                "working": .bool(working),
                "returning": .bool(returning),
                "state": .string(state.rawValue),
                "settings_ready": .bool(ready),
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
        unsetenv("SKYDIVE_CONTROL_TOKEN")
        unsetenv("SKYDIVE_SETTINGS_SOCKET")
        unsetenv("SKYDIVE_SETTINGS_TOKEN")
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
        let allowDemoCapture = parseAllowDemoCapture(args: args, environment: env)
        let app = NSApplication.shared
        app.setActivationPolicy(.accessory)

        let coordinator = SkydiveCoordinator(
            socketPath: socketPath,
            authToken: token,
            appVersion: appVersion,
            allowDemoCapture: allowDemoCapture
        )
        coordinator.attachSettings(HostSettingsSocket(environment: env))
        coordinator.start()
        withExtendedLifetime(coordinator) { app.run() }
    }

    public static func parseAllowDemoCapture(
        args: [String],
        environment: [String: String]
    ) -> Bool {
        if args.contains("--hide-from-screen-sharing") || args.contains("--hide-from-capture") {
            return false
        }
        if let hideRaw = environment["SKYDIVE_HIDE_FROM_SCREEN_SHARING"]?
            .trimmingCharacters(in: .whitespacesAndNewlines)
            .lowercased(),
           hideRaw == "1" || hideRaw == "true" || hideRaw == "yes" {
            return false
        }
        if args.contains("--allow-demo-capture") {
            return true
        }
        if let raw = environment["SKYDIVE_ALLOW_DEMO_CAPTURE"]?
            .trimmingCharacters(in: .whitespacesAndNewlines)
            .lowercased(),
           !raw.isEmpty {
            return raw == "1" || raw == "true" || raw == "yes"
        }
        // Visible to screen sharing / remote desktop by default; ScreenCaptureManager
        // excludes this companion app from VLM capture via SCContentFilter.
        return true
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
