import AppKit
import Foundation
import os

extension ComputerCommandsPayload {
    // Turn-final release and cancelled previews refer to the old observation.
    // They must not select a new target or launch another capture.
    var isCleanupOnly: Bool {
        (cmds.isEmpty || inputCaptureMonotonicMs == nil) &&
        cmds.allSatisfy { $0.verb.lowercased() == "release" && $0.args.first?.stringValue == "all" } &&
        (streamUpdates ?? []).allSatisfy { $0.op == .cancelled }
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
    private let hotKeyManager: HotKeyManager
    private let permissionsManager: PermissionsManager
    private let overlayController: OverlayWindowController
    private let axObserverMonitor: AXObserverMonitor

    private let commandQueue = DispatchQueue(label: "com.heylinger.skydive.commands", qos: .userInitiated)
    private let axQueue = DispatchQueue(label: "com.heylinger.skydive.ax", qos: .utility)
    private let stateLock = NSLock()
    // The executor can return as soon as its generation changes. Publish the
    // interruption before the corresponding receipt, even on a busy UI thread.
    private let interruptionLock = NSLock()

    private var sessionId: String?
    private var sessionMode: SkydiveMode = .dryRun
    private var currentMode: SkydiveMode = .dryRun
    private var currentState: BuddyState = .idle
    private var stoppedByKillswitch = false
    private var isVisible = false
    private var isMicStreaming = false
    private var micPausedForTTS = false
    private var micPausedPlaybackGeneration: UInt64 = 0
    private var lastAppliedPlaybackGeneration: UInt64 = 0
    private var voiceSttMode: VoiceSttMode = .native
    private var vadDetector = VoiceActivityEndpointDetector()
    private var voiceEventSeq: UInt64 = 0
    private var captureEnabledFromSession = false
    private var isStarted = false
    private final class PendingSettlerContext: @unchecked Sendable {
        var settler: PreArmedActionSettler
        var resultObj: [String: JSONValue] = [:]
        var outcomePostState: CommandPostState?
        var correlationId: String?
        var inputCapturePID: pid_t?
        var timeoutTimer: DispatchSourceTimer?
        var probeTimer: DispatchSourceTimer?
        var isFlushed = false

        init(settler: PreArmedActionSettler, correlationId: String?, inputCapturePID: pid_t?) {
            self.settler = settler
            self.correlationId = correlationId
            self.inputCapturePID = inputCapturePID
        }

        func cancelTimers() {
            timeoutTimer?.cancel()
            timeoutTimer = nil
            probeTimer?.cancel()
            probeTimer = nil
        }
    }

    private var pendingConfirmPayload: ConfirmRequestPayload?
    private var pendingConfirmFrontmost: String?
    private var pendingConfirmFrameGen: UInt64 = 0
    private var audioSeq: UInt32 = 0
    private var lastObservedFrameGen: UInt64 = 0
    private var axObservations = AXObservationQueue()
    private var pendingSettlerContext: PendingSettlerContext?
    private var activeCommandId: String?
    private var activeCommandCorrelationId: String?
    private var commandDrainCallbacks: [@Sendable () -> Void] = []
    private var coordinatorCapturePowerGen: UInt64 = 0
    private var latestLeaseOwner: String?
    private var latestLeaseEpoch: Int64 = 0
    private var lastSentPermissions: PermissionsSnapshot?
    private var workspaceObserver: NSObjectProtocol?
    private var shouldExitOnStop = true

    public init(
        socketPath: String,
        authToken: String,
        appVersion: String = "0.1.0",
        shouldExitOnStop: Bool = true,
        allowDemoCapture: Bool = true,
        hostParentPID: pid_t? = nil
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
        self.captureManager.setHostParentPID(hostParentPID)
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
        inputTap.stop()
        hotKeyManager.unregister()
        captureManager.stop()
        axObserverMonitor.stop()
    }

    public func start() {
        stateLock.withLock { isStarted = true }
        KeyboardLayout.shared.warmUp()
        overlayController.ensureCreated()
        _ = inputTap.start()
        _ = hotKeyManager.register(spec: .defaultLauncher)
        observeWorkspaceActivation()
        socketClient.connect()
    }

    public func stop(reason: String = "shutdown") {
        let monoMs = SkydiveProtocolConstants.monotonicNowMs()
        let ntpMs = SkydiveProtocolConstants.ntpNowMs()
        interruptionLock.withLock {
            let (corrCmdId, corrId, pending) = claimPendingSettlerAndCorrelation(nowMs: monoMs)
            commandExecutor.cancelCurrentExecution()
            inputTap.setDrivingTurn(false)
            inputTap.setComposerCapturingText(false)
            let released = modifierTracker.releaseAIHeldOnly(postEvents: AXIsProcessTrusted())
            if !released.isEmpty && SkydiveProtocolConstants.validNackReasons.contains(reason) {
                var nackData: [String: JSONValue] = [
                    "reason": .string(reason),
                    "held_released": .array(released.map { .string($0) }),
                    "scope": .string(InputNackScope.all.rawValue),
                    "interrupt_monotonic_ms": .double(monoMs),
                    "interrupt_ntp_ms": .double(ntpMs),
                ]
                if let corrCmdId { nackData["cmd_id"] = .string(corrCmdId) }
                if let corrId { nackData["correlation_id"] = .string(corrId) }
                socketClient.sendText(
                    type: "computer.input.nack",
                    data: nackData,
                    correlationId: corrId
                )
            }
            if let (ctx, decision) = pending {
                emitSettledCommandResultLocked(context: ctx, decision: decision)
            }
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
        hotKeyManager.unregister()
        overlayController.setVisibility(visible: false)
        socketClient.disconnect()
        if shouldExitOnStop {
            DispatchQueue.main.async {
                NSApplication.shared.terminate(nil)
            }
        }
    }

    /// Synchronous emergency teardown invoked directly by `ParentDeathWatchdog` on parent `SIGKILL` [D4-04].
    /// Releases AI-held modifiers immediately off-main-thread so physical keys never remain stuck;
    /// kernel `_exit(0)` immediately reclaims Mach ports, threads, and sockets in <5 ms without blocking.
    public func emergencyParentExitCleanup() {
        commandExecutor.cancelCurrentExecution()
        inputTap.setDrivingTurn(false)
        inputTap.setComposerCapturingText(false)
        _ = modifierTracker.releaseAIHeldOnly(postEvents: AXIsProcessTrusted())
        let ctx = stateLock.withLock { () -> PendingSettlerContext? in
            let current = pendingSettlerContext
            pendingSettlerContext = nil
            activeCommandId = nil
            activeCommandCorrelationId = nil
            return current
        }
        ctx?.cancelTimers()
        hotKeyManager.unregister()
    }

    /// Must be called ONLY while holding `interruptionLock` (`interruptionLock -> stateLock`).
    private func claimPendingSettlerAndCorrelation(
        cmdId: String? = nil,
        nowMs: Double = SkydiveProtocolConstants.monotonicNowMs()
    ) -> (String?, String?, (PendingSettlerContext, ActionSettleDecision)?) {
        stateLock.withLock {
            let corrCmd = activeCommandId
            let corrId = activeCommandCorrelationId
            guard let ctx = pendingSettlerContext, !ctx.isFlushed else {
                return (corrCmd, corrId, nil)
            }
            if let cmdId, ctx.settler.cmdId != cmdId {
                return (corrCmd, corrId, nil)
            }
            pendingSettlerContext = nil
            if activeCommandId == ctx.settler.cmdId {
                activeCommandId = nil
                activeCommandCorrelationId = nil
            }
            ctx.isFlushed = true
            ctx.cancelTimers()
            let callbacksToFire: [@Sendable () -> Void]
            if activeCommandId == nil && pendingSettlerContext == nil && !commandDrainCallbacks.isEmpty {
                callbacksToFire = commandDrainCallbacks
                commandDrainCallbacks.removeAll()
            } else {
                callbacksToFire = []
            }
            if !callbacksToFire.isEmpty {
                commandQueue.async {
                    for cb in callbacksToFire { cb() }
                }
            }
            guard ctx.settler.isExecutionCompleted else {
                return (corrCmd, corrId, nil)
            }
            return (corrCmd, corrId, (ctx, ctx.settler.forceTimeout(nowMs: nowMs)))
        }
    }

    private func flushPendingSettler(cmdId: String? = nil, nowMs: Double = SkydiveProtocolConstants.monotonicNowMs()) {
        interruptionLock.withLock {
            let (_, _, claimed) = claimPendingSettlerAndCorrelation(cmdId: cmdId, nowMs: nowMs)
            if let (ctx, decision) = claimed {
                emitSettledCommandResultLocked(context: ctx, decision: decision)
            }
        }
    }

    /// Must be called ONLY while holding `interruptionLock` so receipt emission, video-frame
    /// pinning/substitution, and concurrent NACK correlation are strictly serialized [D2-01, D2-06].
    private func emitSettledCommandResultLocked(context: PendingSettlerContext, decision: ActionSettleDecision) {
        var finalObj = context.resultObj
        var enriched = context.settler.enrichPostState(context.outcomePostState, decision: decision)
        if let settledSeq = enriched.settledFrameSeq, let seq32 = UInt32(exactly: settledSeq) {
            switch socketClient.resolveOrPinSettledVideoFrame(seq: seq32) {
            case .alreadyTransmitted(let validSeq), .promoted(let validSeq), .substituted(let validSeq):
                enriched.settledFrameSeq = UInt64(validSeq)
            case .unavailable:
                enriched.settledFrameSeq = nil
            }
        }
        if !enriched.isEmpty {
            finalObj["post_state"] = .object(enriched.toJSONObject())
        }
        socketClient.sendText(
            type: "computer.command.results",
            data: finalObj,
            correlationId: context.correlationId
        )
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
                self.flushPendingSettler()
                self.commandExecutor.cancelCurrentExecution()
                _ = self.modifierTracker.releaseAIHeldOnly(postEvents: AXIsProcessTrusted())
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

        captureManager.onFrameReady = { [weak self] jpeg, meta, seq in
            guard let self else { return }
            let frameGenNow = UInt64(meta["frame_gen"]?.intValue ?? 0)
            let (staleConfirm, genBumped) = self.stateLock.withLock { () -> (Bool, Bool) in
                let bumped = (self.lastObservedFrameGen > 0 && frameGenNow > self.lastObservedFrameGen)
                if frameGenNow > self.lastObservedFrameGen {
                    self.lastObservedFrameGen = frameGenNow
                }
                let stale = (self.pendingConfirmPayload != nil && self.pendingConfirmFrameGen > 0 && frameGenNow > self.pendingConfirmFrameGen)
                return (stale, bumped)
            }
            if genBumped {
                // The first image of the new display is valid. Encoding finished later.
                self.commandExecutor.recordInterruption(
                    monotonicMs: meta["capture_monotonic_ms"]?.doubleValue ?? SkydiveProtocolConstants.monotonicNowMs(),
                    ntpMs: meta["capture_ntp_ms"]?.doubleValue ?? SkydiveProtocolConstants.ntpNowMs()
                )
            }
            if staleConfirm {
                self.cancelPendingConfirmIfAny()
            }
            self.socketClient.sendScreenFrame(
                meta: meta,
                frame: MediaFrame(
                    kind: .screenJPEG,
                    timestamp: Date().timeIntervalSince1970,
                    seq: seq,
                    payload: jpeg
                )
            )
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
            guard let self else { return }
            self.socketClient.sendROIFrame(
                meta: nil,
                frame: MediaFrame(
                    kind: .roiJPEG,
                    timestamp: Date().timeIntervalSince1970,
                    seq: seq,
                    payload: jpeg
                )
            )
        }

        captureManager.onROIInspectFrameReady = { [weak self] jpeg, meta, seq in
            guard let self else { return }
            self.socketClient.sendROIFrame(
                meta: meta,
                frame: MediaFrame(
                    kind: .roiJPEG,
                    timestamp: Date().timeIntervalSince1970,
                    seq: seq,
                    payload: jpeg
                )
            )
        }

        captureManager.onLumaGridSampled = { [weak self] grid, seq, monoMs in
            guard let self else { return }
            self.interruptionLock.withLock {
                let claimed: (PendingSettlerContext, ActionSettleDecision)? = self.stateLock.withLock {
                    guard let ctx = self.pendingSettlerContext, !ctx.isFlushed else { return nil }
                    let decision = ctx.settler.ingestFrame(grid: grid, frameSeq: seq, nowMs: monoMs)
                    if case .settled = decision {
                        self.pendingSettlerContext = nil
                        if self.activeCommandId == ctx.settler.cmdId {
                            self.activeCommandId = nil
                            self.activeCommandCorrelationId = nil
                        }
                        ctx.isFlushed = true
                        ctx.cancelTimers()
                        return (ctx, decision)
                    }
                    return nil
                }
                if let (ctx, decision) = claimed {
                    self.emitSettledCommandResultLocked(context: ctx, decision: decision)
                }
            }
        }

        axObserverMonitor.onEvent = { [weak self] event in
            guard let self else { return }
            self.stateLock.withLock {
                self.pendingSettlerContext?.settler.recordAXEvent(event)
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
            let useNative = self.stateLock.withLock { self.voiceSttMode == .native && self.isMicStreaming && !self.micPausedForTTS }
            if useNative {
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
            guard let self else { return }
            let trimmed = transcript.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !trimmed.isEmpty else { return }
            self.submitUserText(trimmed, source: "voice")
        }

        nativeTranscriber.onUnavailable = { [weak self] reason in
            guard let self else { return }
            self.stopMicIfNeeded(commit: false)
            if reason == "speech_recognition_denied" {
                self.overlayController.showBanner("Enable Speech Recognition in System Settings to use voice")
            } else if reason == "speech_recognition_error" || reason == "speech_recognizer_unavailable" {
                self.overlayController.showBanner("Speech recognition unavailable — type or enable Dictation in Settings")
            }
        }

        micCapture.onLevelChanged = { [weak self] level in
            guard let self else { return }
            let active = self.stateLock.withLock { self.isMicStreaming }
            self.overlayController.updateAudioLevel(level, micActive: active)
        }

        micCapture.onStateChanged = { [weak self] state in
            self?.socketClient.sendText(
                type: "mic.state",
                data: ["state": .string(state.rawValue)]
            )
        }

        speechManager.onSpeakingStateChanged = { [weak self] speaking in
            guard let self else { return }
            self.inputTap.setTTSSpeaking(speaking)
            self.overlayController.updateSpeakingState(speaking)
        }

        speechManager.onEchoGateStateChanged = { [weak self] isGated, playbackGen in
            self?.applyAuthoritativeEchoGateTransition(isGated: isGated, playbackGen: playbackGen)
        }

        speechManager.onPlaybackRouteStateChangedWithGen = { [weak self] playing, route, tailMs, gen, aecFullDuplex in
            self?.socketClient.sendText(
                type: "audio.playback_state",
                data: [
                    "playing": .bool(playing),
                    "route": .string(route.rawValue),
                    "tail_ms": .int(Int64(tailMs)),
                    "playback_gen": .int(Int64(bitPattern: gen & 0x7fff_ffff_ffff_ffff)),
                    "aec_full_duplex": .bool(aecFullDuplex),
                ]
            )
        }

        speechManager.onPlaybackProgressChanged = { [weak self] speaking, playedMs, gen in
            guard let self else { return }
            let route = self.speechManager.currentOutputRoute()
            let fullDuplex = self.speechManager.isAEC3FullDuplexActive
            self.socketClient.sendText(
                type: "audio.playback.state",
                data: [
                    "speaking": .bool(speaking),
                    "played_ms": .double(max(0.0, playedMs)),
                    "playback_gen": .int(Int64(bitPattern: gen & 0x7fff_ffff_ffff_ffff)),
                    "route": .string(route.rawValue),
                    "aec_full_duplex": .bool(fullDuplex),
                ]
            )
        }

        inputTap.onSingleEscape = { [weak self] in
            guard let self else { return }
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

        inputTap.onComposerVirtualKey = { [weak self] keyCode, characters, flags in
            self?.overlayController.receiveVirtualKey(keyCode: keyCode, characters: characters, flags: flags)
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
            self?.inputTap.canUseReverseVirtualFocus() ?? false
        }

        overlayController.onComposerCaptureStateChanged = { [weak self] capturing in
            self?.inputTap.setComposerCapturingText(capturing)
        }

        overlayController.onRequestDismissCapsule = { [weak self] in
            self?.handleEscapeDismiss(fromComposer: true)
        }

        hotKeyManager.onPressed = { [weak self] in
            self?.toggleLauncherVisibility()
        }

        overlayController.onSubmitText = { [weak self] text in
            self?.submitUserText(text, source: nil)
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
            guard let self else { return }
            let baseSessionMode = self.stateLock.withLock { () -> SkydiveMode in
                self.currentState = .idle
                self.stoppedByKillswitch = true
                self.currentMode = self.sessionMode
                return self.sessionMode
            }
            self.inputTap.setDrivingTurn(false)
            self.inputTap.setMode(baseSessionMode)
            self.interruptionLock.withLock {
                let (_, _, pending) = self.claimPendingSettlerAndCorrelation()
                self.commandExecutor.recordInterruption()
                _ = self.modifierTracker.releaseAIHeldOnly(postEvents: AXIsProcessTrusted())
                self.socketClient.sendText(type: "ui.action", data: ["action": .string("stop")])
                if let (ctx, decision) = pending {
                    self.emitSettledCommandResultLocked(context: ctx, decision: decision)
                }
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
        }

        overlayController.onConfirmResponse = { [weak self] confirmId, approved in
            guard let self else { return }
            let matchedPayload = self.stateLock.withLock { () -> ConfirmRequestPayload? in
                guard let payload = self.pendingConfirmPayload, payload.confirmId == confirmId else {
                    return nil
                }
                self.pendingConfirmPayload = nil
                self.pendingConfirmFrontmost = nil
                self.pendingConfirmFrameGen = 0
                return payload
            }
            guard let matchedPayload else { return }
            var responseData: [String: JSONValue] = [
                "confirm_id": .string(confirmId),
                "approved": .bool(approved),
            ]
            if let sid = matchedPayload.sessionId, !sid.isEmpty,
               let tid = matchedPayload.turnId, !tid.isEmpty,
               let aid = matchedPayload.actionId, !aid.isEmpty {
                responseData["session_id"] = .string(sid)
                responseData["turn_id"] = .string(tid)
                responseData["action_id"] = .string(aid)
            }
            self.socketClient.sendText(
                type: "confirm.response",
                data: responseData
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
            let activatedAt = SkydiveProtocolConstants.monotonicNowMs()
            self.captureManager.foregroundChanged(at: activatedAt)
            let app = notification.userInfo?[NSWorkspace.applicationUserInfoKey] as? NSRunningApplication
            let bundleID = app?.bundleIdentifier
            self.axBuilder.forceNextKeyframe()
            if let pid = app?.processIdentifier, pid > 0, pid != getpid() {
                self.axObserverMonitor.observe(pid: pid)
            }

            let shouldCancelConfirm = self.stateLock.withLock { () -> Bool in
                if self.currentMode != .background { self.axObservations.reset(after: activatedAt) }
                guard self.pendingConfirmPayload != nil else { return false }
                return self.pendingConfirmFrontmost != bundleID
            }
            if shouldCancelConfirm {
                self.cancelPendingConfirmIfAny()
            }
            self.pushPermissionsIfChanged()
        }
    }

    private func handleMicAudioChunk(_ pcmData: Data, bypassStreamingCheck: Bool = false) {
        let (sttMode, streaming) = stateLock.withLock { (voiceSttMode, isMicStreaming) }
        guard streaming || bypassStreamingCheck else { return }

        // Process 24 kHz mic capture through 10 ms reference-aligned AEC3 + hardware gate [D2-04]:
        // On built-in/external speakers without hardware-verified full-duplex AEC3 (or after a
        // runtime self-excitation safety trip), suppress VAD & PCM16 uplink during playout + 450 ms tail.
        let aecOutcome = speechManager.processMicCapturePCM16(pcmData)
        if aecOutcome.shouldGateMic {
            stateLock.withLock { vadDetector.reset() }
            return
        }
        let effectivePCM = aecOutcome.cleanedPCM16

        let level = PCMChunker.normalizedRmsLevel(pcm16: effectivePCM)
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
            commandExecutor.bumpHoldEpochForSpeechOnset()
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
        case .utteranceEnded, .idleReset:
            if sttMode == .native {
                let stillActive = stateLock.withLock { isMicStreaming && !micPausedForTTS }
                nativeTranscriber.finishCurrentUtterance(restartAfter: stillActive)
            }
        case .none:
            break
        }

        guard sttMode == .server else { return }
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
                payload: effectivePCM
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
        let mode = stateLock.withLock { currentMode }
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
            wakeCaptureIfNeeded(reason: "input_text")
            let submitted = SkydiveProtocolConstants.monotonicNowMs()
            stateLock.withLock { axObservations.reset(after: submitted) }
            if let front, front.processIdentifier != getpid(), front.bundleIdentifier != nil {
                data["target_pid"] = .int(Int64(front.processIdentifier))
                data["submitted_monotonic_ms"] = .double(submitted)
            }
            captureManager.setReadingLabels(false)
            captureManager.requestPostActionFrame(after: submitted)
        }
        overlayController.clearReplyBubble()
        socketClient.sendText(type: "input.text", data: data)
    }

    private func handleEnvelope(_ envelope: WireEnvelope) {
        switch envelope.type {
        case "session.created":
            handleSessionCreated(envelope.data)

        case "computer.label.updated", "overlay.status":
            let rawState = envelope.data["state"]?.stringValue ?? "idle"
            let state = BuddyState(rawValue: rawState) ?? .idle
            let label = envelope.data["label"]?.stringValue ?? rawState.capitalized
            let detail = envelope.data["detail"]?.stringValue
            let shouldApply = stateLock.withLock { () -> Bool in
                // A queued pause can arrive arbitrarily late after a local stop.
                // Only a new active state makes a remote pause meaningful again.
                if state == .paused && stoppedByKillswitch { return false }
                if !Self.isTerminalTurnState(state) && state != .paused {
                    stoppedByKillswitch = false
                }
                currentState = state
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
                    inputTap.setDrivingTurn(false)
                }
                overlayController.updateState(state, label: label, detail: detail)
                if Self.isTerminalTurnState(state) {
                    inputTap.setMode(baseSessionMode)
                    overlayController.updateMode(baseSessionMode)
                    releaseHeldInputsAtTurnBoundary(mode: activeMode)
                }
            }

        case "computer.commands":
            handleComputerCommands(envelope.data, correlationId: envelope.correlationId ?? envelope.id)

        case "computer.inspect.request":
            handleInspectRequest(envelope.data)

        case "audio.clear":
            speechManager.clearAudio()
            let clearReason = envelope.data["reason"]?.stringValue ?? "stop"
            if clearReason == "user_barge_in" || clearReason == "escape" || clearReason == "stop" || clearReason == "voice_reconfigure" {
                cancelActiveExecutionFromHost()
            }

        case "turn.cancel":
            axBuilder.forceNextKeyframe()
            cancelActiveExecutionFromHost()

        case "computer.hold":
            let held = envelope.data["held"]?.boolValue ?? true
            let rawEpoch = envelope.data["hold_epoch"]?.intValue ?? 0
            let epoch = UInt64(max(0, rawEpoch))
            commandExecutor.setHoldEpoch(epoch, held: held)
            if held {
                cancelActiveExecutionFromHost()
            }

        case "mic.control":
            handleMicControl(envelope.data)

        case "session.lease":
            handleSessionLease(envelope.data)

        case "ui.excluded_windows":
            let ids = Self.parseExcludedWindowIDs(envelope.data["window_ids"])
            captureManager.setExcludedWindowIDs(ids)

        case "capture.power":
            handleCapturePower(envelope.data)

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
                // Keep the 42pt capsule uncluttered; display conversational replies outside in the Reply Bubble.
                overlayController.showReplyBubble(text, isError: false)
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
            if visible {
                wakeCaptureIfNeeded(reason: "ui_visibility")
                if stateLock.withLock({ currentMode != .dryRun }) && CGPreflightScreenCaptureAccess() {
                    captureManager.requestWarmupFrame()
                }
            }
            overlayController.setVisibility(visible: visible, openComposer: openComposer, anchor: anchor)
            emitLauncherState()

        case "settings.response":
            applyRuntimeSettings(from: envelope.data)
            if let raw = envelope.data["mode"]?.stringValue, let mode = SkydiveMode(rawValue: raw) {
                applyLiveMode(mode)
            }
            if let sections = envelope.data["sections"]?.arrayValue {
                for section in sections {
                    guard let controls = section["controls"]?.arrayValue else { continue }
                    for ctrl in controls {
                        guard let ctrlId = ctrl["id"]?.stringValue,
                              let valStr = ctrl["value"]?.stringValue else { continue }
                        switch ctrlId {
                        case "mode", "skydive.mode":
                            if let parsedMode = SkydiveMode(rawValue: valStr) {
                                stateLock.withLock {
                                    sessionMode = parsedMode
                                    currentMode = parsedMode
                                }
                                inputTap.setMode(parsedMode)
                                overlayController.updateMode(parsedMode)
                            }
                        case "launcherShortcut", "skydive.launcherShortcut":
                            if let spec = HotKeySpec.parse(valStr) {
                                _ = hotKeyManager.register(spec: spec)
                            }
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
        let launcher = data["launcher_shortcut"]?.stringValue.flatMap(HotKeySpec.parse)
        _ = hotKeyManager.register(spec: launcher ?? .defaultLauncher)
        applyRuntimeSettings(from: data)
        let targetBundle = data["target_bundle_id"]?.stringValue
        if let targetBundle, !targetBundle.isEmpty {
            commandExecutor.setBoundTarget(bundleID: targetBundle)
        }
        if mode != .background || targetBundle?.isEmpty == false ||
            !bindFrontmost(NSWorkspace.shared.frontmostApplication) {
            captureManager.setCaptureTarget(mode: mode, bundleID: targetBundle, pid: nil)
        }
        let initialExcludedWindows = Self.parseExcludedWindowIDs(data["excluded_window_ids"])
        captureManager.setExcludedWindowIDs(initialExcludedWindows)
        captureManager.forceNextKeyframe()
        let initialVisible = data["visible"]?.boolValue ?? (anchor != nil)
        stateLock.withLock {
            sessionId = sid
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
            overlayController.setVisibility(visible: false, openComposer: false, anchor: nil)
        }
        if let frontPID = NSWorkspace.shared.frontmostApplication?.processIdentifier,
           frontPID > 0, frontPID != getpid() {
            axObserverMonitor.observe(pid: frontPID)
        }
        activateCapabilitiesForGrantedPermissions(permissionsManager.currentStatus())
        emitLauncherState()
    }

    private static func parseExcludedWindowIDs(_ raw: JSONValue?) -> Set<CGWindowID> {
        guard let arr = raw?.arrayValue else { return [] }
        var out: Set<CGWindowID> = []
        for elem in arr {
            if let num = elem.intValue, num > 0, num <= Int64(UInt32.max) {
                out.insert(CGWindowID(num))
            }
        }
        return out
    }

    private func handleSessionLease(_ data: [String: JSONValue]) {
        guard let snapshot = decodeDictionary(data, as: ActuatorLeaseSnapshot.self),
              snapshot.epoch >= 0 else {
            return
        }
        let shouldPreempt = stateLock.withLock { () -> Bool in
            if snapshot.epoch < latestLeaseEpoch {
                return false
            }
            latestLeaseOwner = snapshot.owner
            latestLeaseEpoch = snapshot.epoch
            return snapshot.owner != "skydive"
        }
        if shouldPreempt {
            cancelActiveExecutionFromHost()
        }
    }

    /// Pure actuator lease validator for physical-HID `.drive` batches [D2-02].
    /// Cleanup `release all` batches are always permitted so AI-held modifiers never wedge.
    public static func evaluateDriveActuatorLease(
        mode: SkydiveMode,
        cmds: [ComputerCommand],
        commandLeaseEpoch: Int64?,
        latestLeaseOwner: String?,
        latestLeaseEpoch: Int64
    ) -> (allowed: Bool, updatedEpoch: Int64, updatedOwner: String?, code: CommandResultCode?, nackReason: String?) {
        let isReleaseAllCleanup = !cmds.isEmpty && cmds.allSatisfy {
            $0.verb.lowercased() == "release" && $0.args.first?.stringValue?.lowercased() == "all"
        }
        if mode != .drive || isReleaseAllCleanup {
            return (true, latestLeaseEpoch, latestLeaseOwner, nil, nil)
        }
        if let owner = latestLeaseOwner, owner != "skydive" {
            if let cmdEpoch = commandLeaseEpoch, cmdEpoch > latestLeaseEpoch {
                // Newer epoch carried directly on a Skydive command supersedes older foreign snapshot.
                return (true, cmdEpoch, "skydive", nil, nil)
            }
            return (false, latestLeaseEpoch, latestLeaseOwner, .leasePreempted, "lease_preempted")
        }
        if let cmdEpoch = commandLeaseEpoch {
            if cmdEpoch < latestLeaseEpoch {
                return (false, latestLeaseEpoch, latestLeaseOwner, .staleLeaseEpoch, "stale_lease_epoch")
            }
            return (true, max(latestLeaseEpoch, cmdEpoch), "skydive", nil, nil)
        }
        if latestLeaseEpoch > 0 {
            return (false, latestLeaseEpoch, latestLeaseOwner, .staleLeaseEpoch, "stale_lease_epoch")
        }
        return (true, latestLeaseEpoch, latestLeaseOwner, nil, nil)
    }

    func currentActuatorLeaseStateForTesting() -> (owner: String?, epoch: Int64) {
        stateLock.withLock { (latestLeaseOwner, latestLeaseEpoch) }
    }

    private func handleComputerCommands(_ data: [String: JSONValue], correlationId: String? = nil) {
        let received = SkydiveProtocolConstants.monotonicNowMs()
        guard let payload = decodeDictionary(data, as: ComputerCommandsPayload.self) else {
            return
        }
        if !payload.isCleanupOnly {
            wakeCaptureIfNeeded(reason: "computer_commands")
        }

        // Only session and settings events can escalate execution mode or change
        // the capture target; a per-turn guide downgrade from drive/background is
        // permitted and restored on turn completion or cancellation.
        let modeAllowed: Bool = stateLock.withLock {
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

        let enqueueGen = commandExecutor.currentCancellationGeneration()
        commandQueue.async { [weak self] in
            guard let self else { return }
            // Strictly FIFO receipts: finalize any prior pending settler before running next batch.
            self.flushPendingSettler()

            let started = SkydiveProtocolConstants.monotonicNowMs()
            let preActionBaseline = payload.needsPostActionFrame ? self.captureManager.latestLumaGrid() : nil
            let preActionFrameSeq = self.captureManager.currentPublishedFrameSeq()
            let primaryVerb = payload.cmds.last?.verb ?? "click"
            let settleTimeoutMs = ActionSettlerStateMachine.recommendedTimeoutMs(verb: primaryVerb)
            let preTargetPID = payload.inputCapturePID ?? self.axObserverMonitor.currentObservedPID()

            var effectiveLeaseEpoch: Int64? = payload.leaseEpoch
            var leaseFailure: (code: CommandResultCode, nackReason: String)?
            let modeStillAllowed = self.stateLock.withLock { () -> Bool in
                let ok = self.currentMode == payload.mode ||
                    payload.mode == .dryRun ||
                    (payload.mode == .guide && (self.sessionMode == .drive || self.sessionMode == .background))
                let leaseEval = Self.evaluateDriveActuatorLease(
                    mode: payload.mode,
                    cmds: payload.cmds,
                    commandLeaseEpoch: payload.leaseEpoch,
                    latestLeaseOwner: self.latestLeaseOwner,
                    latestLeaseEpoch: self.latestLeaseEpoch
                )
                self.latestLeaseEpoch = leaseEval.updatedEpoch
                self.latestLeaseOwner = leaseEval.updatedOwner
                if payload.leaseEpoch != nil || self.latestLeaseEpoch > 0 {
                    effectiveLeaseEpoch = self.latestLeaseEpoch
                }
                if !leaseEval.allowed, let code = leaseEval.code, let reason = leaseEval.nackReason {
                    leaseFailure = (code, reason)
                }
                self.activeCommandId = payload.cmdId
                self.activeCommandCorrelationId = correlationId
                if ok, leaseEval.allowed, let baseline = preActionBaseline {
                    let preArmed = PreArmedActionSettler(
                        cmdId: payload.cmdId,
                        cancelGeneration: enqueueGen,
                        preActionFrameSeq: preActionFrameSeq,
                        baselineGrid: baseline,
                        targetPID: preTargetPID,
                        armedAtMs: started,
                        timeoutMs: settleTimeoutMs
                    )
                    self.pendingSettlerContext = PendingSettlerContext(
                        settler: preArmed,
                        correlationId: correlationId,
                        inputCapturePID: payload.inputCapturePID
                    )
                }
                return ok
            }

            let outcome: CommandExecutionOutcome
            if let failure = leaseFailure {
                outcome = CommandExecutionOutcome(
                    ok: false,
                    error: failure.nackReason,
                    nackReason: failure.nackReason,
                    status: .skipped,
                    code: failure.code,
                    heldModifiers: self.modifierTracker.snapshotAIHeldModifiers()
                )
            } else if modeAllowed && modeStillAllowed &&
                self.commandExecutor.currentCancellationGeneration() == enqueueGen {
                if payload.usesPhysicalHID { self.inputTap.setDrivingTurn(true) }
                outcome = self.commandExecutor.execute(payload: payload, turnGeneration: enqueueGen)
            } else {
                outcome = CommandExecutionOutcome(
                    ok: false, error: "cancelled", status: .skipped, code: .cancelled,
                    heldModifiers: self.modifierTracker.snapshotAIHeldModifiers()
                )
            }
            self.inputTap.setDrivingTurn(false)

            if let nack = outcome.nackReason {
                let nackMonoMs = SkydiveProtocolConstants.monotonicNowMs()
                let nackNtpMs = SkydiveProtocolConstants.ntpNowMs()
                let released = self.modifierTracker.releaseAIHeldOnly(postEvents: AXIsProcessTrusted())
                var nackPayload: [String: JSONValue] = [
                    "reason": .string(nack),
                    "held_released": .array(released.map { .string($0) }),
                    "scope": .string(InputNackScope.all.rawValue),
                    "interrupt_monotonic_ms": .double(nackMonoMs),
                    "interrupt_ntp_ms": .double(nackNtpMs),
                    "cmd_id": .string(payload.cmdId),
                ]
                if let epoch = effectiveLeaseEpoch {
                    nackPayload["lease_epoch"] = .int(epoch)
                }
                if let correlationId {
                    nackPayload["correlation_id"] = .string(correlationId)
                }
                self.socketClient.sendText(
                    type: "computer.input.nack",
                    data: nackPayload,
                    correlationId: correlationId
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
            if let epoch = effectiveLeaseEpoch {
                resultObj["lease_epoch"] = .int(epoch)
            }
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

            let canAwaitSettle = payload.needsPostActionFrame &&
                preActionBaseline != nil &&
                (outcome.ok || outcome.code == .staleContext) &&
                self.commandExecutor.currentCancellationGeneration() == enqueueGen

            if canAwaitSettle {
                if outcome.ok && payload.mode == .background {
                    let postTarget = self.commandExecutor.currentBackgroundTarget()
                    self.captureManager.setCaptureTarget(
                        mode: .background,
                        bundleID: postTarget.bundleID ?? payload.targetBundleId,
                        pid: postTarget.pid
                    )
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

                let armed = self.stateLock.withLock { () -> PendingSettlerContext? in
                    self.axObservations.didAct(at: outcome.completedMonotonicMs)
                    guard let ctx = self.pendingSettlerContext,
                          !ctx.isFlushed,
                          ctx.settler.cmdId == payload.cmdId else {
                        return nil
                    }
                    ctx.resultObj = resultObj
                    ctx.outcomePostState = outcome.postState
                    ctx.settler.markExecutionCompleted(at: outcome.completedMonotonicMs)
                    return ctx
                }

                if let ctx = armed {
                    let probe = DispatchSource.makeTimerSource(queue: self.commandQueue)
                    probe.schedule(deadline: .now() + .milliseconds(75))
                    probe.setEventHandler { [weak self] in
                        guard let self else { return }
                        let stillWaiting = self.stateLock.withLock {
                            self.pendingSettlerContext?.settler.cmdId == payload.cmdId &&
                                self.pendingSettlerContext?.isFlushed == false
                        }
                        if stillWaiting {
                            self.captureManager.requestPostActionFrame(
                                after: outcome.completedMonotonicMs,
                                owner: payload.inputCapturePID
                            )
                        }
                    }

                    let timer = DispatchSource.makeTimerSource(queue: self.commandQueue)
                    let deadlineMs = max(50, Int(settleTimeoutMs.rounded(.up)))
                    timer.schedule(deadline: .now() + .milliseconds(deadlineMs))
                    timer.setEventHandler { [weak self] in
                        self?.flushPendingSettler(cmdId: payload.cmdId)
                    }

                    self.stateLock.withLock {
                        if self.pendingSettlerContext === ctx && !ctx.isFlushed {
                            ctx.probeTimer = probe
                            ctx.timeoutTimer = timer
                            probe.resume()
                            timer.resume()
                        } else {
                            probe.cancel()
                            timer.cancel()
                        }
                    }

                    self.captureManager.requestPostActionFrame(
                        after: outcome.completedMonotonicMs,
                        readingFrom: readNext ? payload.frameSeq : nil,
                        owner: payload.inputCapturePID
                    )
                    return
                }
            }

            // Non-settling, dry-run, or interrupted commands emit their receipt immediately
            // while holding `interruptionLock` before clearing `activeCommandId`.
            var drainCallbacksToFire: [@Sendable () -> Void] = []
            self.interruptionLock.withLock {
                self.stateLock.withLock {
                    if self.pendingSettlerContext?.settler.cmdId == payload.cmdId {
                        self.pendingSettlerContext?.cancelTimers()
                        self.pendingSettlerContext = nil
                    }
                    if self.activeCommandId == payload.cmdId {
                        self.activeCommandId = nil
                        self.activeCommandCorrelationId = nil
                    }
                    if self.activeCommandId == nil && self.pendingSettlerContext == nil && !self.commandDrainCallbacks.isEmpty {
                        drainCallbacksToFire = self.commandDrainCallbacks
                        self.commandDrainCallbacks.removeAll()
                    }
                }
                self.socketClient.sendText(
                    type: "computer.command.results",
                    data: resultObj,
                    correlationId: correlationId
                )
            }
            for cb in drainCallbacksToFire { cb() }
        }
    }

    private func interruptAndNotify(
        reason: String, scope: InputNackScope = .all,
        mono: Double = SkydiveProtocolConstants.monotonicNowMs(),
        ntp: Double = SkydiveProtocolConstants.ntpNowMs()
    ) {
        captureManager.clearPendingPointerMarker()
        interruptionLock.withLock {
            let (corrCmdId, corrId, pending) = claimPendingSettlerAndCorrelation(nowMs: mono)
            commandExecutor.recordInterruption(monotonicMs: mono, ntpMs: ntp)
            inputTap.setDrivingTurn(false)
            let released = modifierTracker.releaseAIHeldOnly(postEvents: AXIsProcessTrusted())
            var nackData: [String: JSONValue] = [
                "reason": .string(reason),
                "held_released": .array(released.map { .string($0) }),
                "scope": .string(scope.rawValue),
                "interrupt_monotonic_ms": .double(mono),
                "interrupt_ntp_ms": .double(ntp),
            ]
            if let corrCmdId { nackData["cmd_id"] = .string(corrCmdId) }
            if let corrId { nackData["correlation_id"] = .string(corrId) }
            socketClient.sendText(
                type: "computer.input.nack",
                data: nackData,
                correlationId: corrId
            )
            if let (ctx, decision) = pending {
                emitSettledCommandResultLocked(context: ctx, decision: decision)
            }
        }
    }

    private func invalidateObservation(reason: String) {
        stateLock.withLock { axObservations.reset() }
        interruptAndNotify(reason: reason)
        axBuilder.clearTables()
        cancelPendingConfirmIfAny()
    }

    private func scheduleAX(frameSeq: UInt64, captureMs: Double, target: AXObservationQueue.Target, force: Bool) {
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
            if let snapshot {
                self.socketClient.sendText(type: "ax.elements", data: snapshot.toJSONObject())
            }
        }
    }

    private func handleConfirmRequest(_ data: [String: JSONValue]) {
        guard let payload = decodeDictionary(data, as: ConfirmRequestPayload.self) else {
            return
        }
        let front = NSWorkspace.shared.frontmostApplication?.bundleIdentifier
        let gen = frameFence.currentSnapshot().frameGen
        stateLock.withLock {
            pendingConfirmPayload = payload
            pendingConfirmFrontmost = front
            pendingConfirmFrameGen = gen
        }
        overlayController.showConfirmRequest(payload)
    }

    private func cancelPendingConfirmIfAny() {
        let matchedPayload = stateLock.withLock { () -> ConfirmRequestPayload? in
            guard let payload = pendingConfirmPayload else { return nil }
            pendingConfirmPayload = nil
            pendingConfirmFrontmost = nil
            pendingConfirmFrameGen = 0
            return payload
        }
        guard let matchedPayload else { return }
        overlayController.cancelPendingConfirm(approved: false, sendResponse: false)
        var responseData: [String: JSONValue] = [
            "confirm_id": .string(matchedPayload.confirmId),
            "approved": .bool(false),
        ]
        if let sid = matchedPayload.sessionId, !sid.isEmpty,
           let tid = matchedPayload.turnId, !tid.isEmpty,
           let aid = matchedPayload.actionId, !aid.isEmpty {
            responseData["session_id"] = .string(sid)
            responseData["turn_id"] = .string(tid)
            responseData["action_id"] = .string(aid)
        }
        socketClient.sendText(type: "confirm.response", data: responseData)
    }

    private func handleInspectRequest(_ data: [String: JSONValue]) {
        guard let payload = decodeDictionary(data, as: ComputerInspectRequestPayload.self) else {
            return
        }
        wakeCaptureIfNeeded(reason: "inspect_request")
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
            requestId: payload.requestId,
            rect: rect,
            tier: payload.tier,
            readLabels: payload.readLabels == true,
            roiNative1x: payload.roiNative1x == true
        )
    }

    private func applyLiveMode(_ mode: SkydiveMode) {
        let previous = stateLock.withLock { () -> SkydiveMode? in
            let changed = currentMode != mode || sessionMode != mode
            sessionMode = mode
            guard changed else { return nil }
            let previous = currentMode
            commandExecutor.recordInterruption()
            currentMode = mode
            axObservations.reset()
            return previous
        }
        guard let previous else { return }
        cancelPendingConfirmIfAny()
        releaseHeldInputsAtTurnBoundary(mode: previous)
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

    func applyAuthoritativeEchoGateTransition(isGated: Bool, playbackGen: UInt64) {
        let action = stateLock.withLock { () -> Int in
            guard playbackGen >= lastAppliedPlaybackGeneration else { return 0 }
            lastAppliedPlaybackGeneration = playbackGen
            if isGated {
                guard voiceSttMode == .native, isMicStreaming, !micPausedForTTS else { return 0 }
                micPausedForTTS = true
                micPausedPlaybackGeneration = playbackGen
                vadDetector.reset()
                return 1 // pause
            } else {
                guard micPausedForTTS, playbackGen >= micPausedPlaybackGeneration else { return 0 }
                micPausedForTTS = false
                micPausedPlaybackGeneration = 0
                vadDetector.reset()
                return isMicStreaming ? 2 : 0 // resume
            }
        }
        if action == 1 {
            micCapture.setPaused(true)
            nativeTranscriber.pauseForTTS()
        } else if action == 2 {
            micCapture.setPaused(false)
            nativeTranscriber.resumeAfterTTS()
        }
    }

    private func applyVoiceSttMode(_ newMode: VoiceSttMode) {
        let gatedNow = speechManager.isEchoGated()
        let curPlaybackGen = speechManager.currentPlaybackGeneration
        let (changed, streaming, shouldUnpauseMic, shouldPauseNative) = stateLock.withLock {
            () -> (Bool, Bool, Bool, Bool) in
            let didChange = voiceSttMode != newMode
            let wasPaused = micPausedForTTS
            voiceSttMode = newMode
            if didChange {
                vadDetector.reset()
                if newMode == .native && isMicStreaming && gatedNow {
                    micPausedForTTS = true
                    micPausedPlaybackGeneration = curPlaybackGen
                } else {
                    micPausedForTTS = false
                    micPausedPlaybackGeneration = 0
                }
            }
            let unpause = didChange && isMicStreaming && newMode == .server && wasPaused
            let pauseNative = didChange && isMicStreaming && newMode == .native && gatedNow
            return (didChange, isMicStreaming, unpause, pauseNative)
        }
        guard changed, streaming else { return }
        if shouldUnpauseMic {
            micCapture.setPaused(false)
        }
        if newMode == .native {
            nativeTranscriber.startListening()
            if shouldPauseNative {
                micCapture.setPaused(true)
                nativeTranscriber.pauseForTTS()
            }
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

    func currentSpeechPlaybackGenerationForTesting() -> UInt64 {
        speechManager.currentPlaybackGeneration
    }

    func isMicPausedForTTSForTesting() -> Bool {
        stateLock.withLock { micPausedForTTS }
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
        interruptAndNotify(reason: "escape_killswitch")
        if stateLock.withLock({ isMicStreaming }) {
            emitAudioClear(reason: .escape)
            stopMicIfNeeded(commit: false)
        }
        speechManager.clearAudio()
        overlayController.clearInk()
        cancelPendingConfirmIfAny()
        stateLock.withLock {
            currentState = .idle
            stoppedByKillswitch = true
        }
        overlayController.updateState(.idle, label: "Stopped (Esc × 2)", detail: nil)
        overlayController.showBanner("Emergency stop (Esc × 2)")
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
        interruptAndNotify(reason: "user_takeover", scope: scope, mono: interruptMonoMs, ntp: interruptNtpMs)
        cancelPendingConfirmIfAny()
    }

    private func cancelActiveExecutionFromHost() {
        captureManager.clearPendingPointerMarker()
        let monoMs = SkydiveProtocolConstants.monotonicNowMs()
        let ntpMs = SkydiveProtocolConstants.ntpNowMs()
        flushPendingSettler(nowMs: monoMs)
        commandExecutor.recordInterruption(monotonicMs: monoMs, ntpMs: ntpMs)
        inputTap.setDrivingTurn(false)
        let (activeMode, baseSessionMode) = stateLock.withLock { () -> (SkydiveMode, SkydiveMode) in
            let prev = currentMode
            currentMode = sessionMode
            return (prev, sessionMode)
        }
        inputTap.setMode(baseSessionMode)
        overlayController.updateMode(baseSessionMode)
        releaseHeldInputsAtTurnBoundary(mode: activeMode)
        cancelPendingConfirmIfAny()
        overlayController.clearInk()
    }

    private func handleMicControl(_ data: [String: JSONValue]) {
        let action = data["action"]?.stringValue ?? ""
        switch action {
        case "start":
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
                let gatedAtStart = speechManager.isEchoGated()
                let curGen = speechManager.currentPlaybackGeneration
                let shouldPauseAtStart = (sttMode == .native && gatedAtStart)
                stateLock.withLock {
                    isMicStreaming = true
                    micPausedForTTS = shouldPauseAtStart
                    micPausedPlaybackGeneration = shouldPauseAtStart ? curGen : 0
                    vadDetector.reset()
                    if sttMode == .native {
                        currentState = .listening
                    }
                }
                overlayController.updateAudioLevel(0.1, micActive: true)
                if sttMode == .native {
                    nativeTranscriber.startListening()
                    if shouldPauseAtStart {
                        micCapture.setPaused(true)
                        nativeTranscriber.pauseForTTS()
                    }
                    overlayController.updateState(.listening, label: "Listening…", detail: nil)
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
            micCapture.setMuted(true)
        case "unmute":
            micCapture.setMuted(false)
        default:
            break
        }
    }

    private func toggleMic() {
        let (currentlyStreaming, sttMode) = stateLock.withLock { (isMicStreaming, voiceSttMode) }
        if currentlyStreaming {
            stopMicIfNeeded(commit: true)
        } else {
            if stateLock.withLock({ currentMode == .background }) &&
                !bindFrontmost(NSWorkspace.shared.frontmostApplication) {
                overlayController.showBanner("Activate the target window and try again")
                return
            }
            if micCapture.start() {
                let gatedAtStart = speechManager.isEchoGated()
                let curGen = speechManager.currentPlaybackGeneration
                let shouldPauseAtStart = (sttMode == .native && gatedAtStart)
                stateLock.withLock {
                    isMicStreaming = true
                    micPausedForTTS = shouldPauseAtStart
                    micPausedPlaybackGeneration = shouldPauseAtStart ? curGen : 0
                    vadDetector.reset()
                    if sttMode == .native {
                        currentState = .listening
                    }
                }
                overlayController.updateAudioLevel(0.1, micActive: true)
                if sttMode == .native {
                    nativeTranscriber.startListening()
                    if shouldPauseAtStart {
                        micCapture.setPaused(true)
                        nativeTranscriber.pauseForTTS()
                    }
                    overlayController.updateState(.listening, label: "Listening…", detail: nil)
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
        let (wasStreaming, sttMode) = stateLock.withLock { () -> (Bool, VoiceSttMode) in
            let prev = isMicStreaming
            isMicStreaming = false
            micPausedForTTS = false
            micPausedPlaybackGeneration = 0
            vadDetector.reset()
            return (prev, voiceSttMode)
        }
        guard wasStreaming else { return }
        if sttMode == .native {
            nativeTranscriber.stopListening(commitPending: commit)
            micCapture.stop(flushRemainder: false)
            overlayController.updateAudioLevel(0.0, micActive: false)
            let shouldResetToIdle = stateLock.withLock {
                currentState == .listening || currentState == .idle
            }
            if shouldResetToIdle {
                stateLock.withLock { currentState = .idle }
                overlayController.updateState(.idle, label: "", detail: nil)
            }
            socketClient.sendText(
                type: "input.audio.end",
                data: [
                    "sample_rate": .int(24_000),
                    "commit": .bool(false),
                ]
            )
            return
        }
        micCapture.stop(flushRemainder: commit)
        overlayController.updateAudioLevel(0.0, micActive: false)
        socketClient.sendText(
            type: "input.audio.end",
            data: [
                "sample_rate": .int(24_000),
                "commit": .bool(commit),
            ]
        )
    }

    /// Deterministic toggle transition for the global launcher shortcut (`Ctrl+Space`):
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
        let next = stateLock.withLock { () -> (visible: Bool, openComposer: Bool) in
            let transition = Self.nextLauncherVisibility(currentlyVisible: isVisible)
            isVisible = transition.visible
            return transition
        }
        if !next.visible {
            inputTap.setComposerCapturingText(false)
        } else {
            wakeCaptureIfNeeded(reason: "launcher_hotkey")
            if stateLock.withLock({ currentMode != .dryRun }) && CGPreflightScreenCaptureAccess() {
                captureManager.requestWarmupFrame()
            }
        }
        overlayController.setVisibility(
            visible: next.visible,
            openComposer: next.openComposer,
            userInitiated: true
        )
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
            inputTap.setComposerCapturingText(false)
            overlayController.setVisibility(visible: false, openComposer: false)
            emitLauncherState()
        } else if fromComposer {
            overlayController.closeComposerFromVirtualEscape()
        }
    }

    func isCaptureHibernatedForTesting() -> Bool {
        captureManager.isHibernated
    }

    func simulateInFlightCaptureForTesting() -> @Sendable () -> Void {
        captureManager.simulateInFlightCaptureForTesting()
    }

    private func emitCaptureState(
        state: String,
        generation: UInt64,
        drainedCommands: Int,
        drainedInspects: Int,
        reason: String?,
        requestId: String? = nil
    ) {
        var payload: [String: JSONValue] = [
            "state": .string(state),
            "generation": .int(Int64(bitPattern: generation & 0x7fff_ffff_ffff_ffff)),
            "drained_commands": .int(Int64(max(0, drainedCommands))),
            "drained_inspects": .int(Int64(max(0, drainedInspects))),
        ]
        if let reason, !reason.isEmpty {
            payload["reason"] = .string(reason)
        }
        if let requestId, !requestId.isEmpty {
            payload["request_id"] = .string(requestId)
        }
        socketClient.sendText(type: "capture.state", data: payload)
    }

    private func handleCapturePower(_ data: [String: JSONValue]) {
        let targetState = data["state"]?.stringValue ?? "active"
        let reason = data["reason"]?.stringValue
        let requestId = data["request_id"]?.stringValue
        let drainTimeoutMs = data["drain_timeout_ms"]?.doubleValue ?? 1_500.0
        if targetState == "hibernate" {
            requestIdleCaptureHibernate(
                reason: reason ?? "host_request",
                drainTimeoutMs: drainTimeoutMs,
                requestId: requestId
            )
        } else {
            wakeCaptureIfNeeded(reason: reason ?? "host_request", requestId: requestId)
        }
    }

    func wakeCaptureIfNeeded(reason: String, requestId: String? = nil) {
        let (started, captureEnabled, flushCbs) = stateLock.withLock {
            () -> (Bool, Bool, [@Sendable () -> Void]) in
            coordinatorCapturePowerGen &+= 1
            let cbs = commandDrainCallbacks
            commandDrainCallbacks.removeAll()
            return (isStarted, captureEnabledFromSession, cbs)
        }
        for cb in flushCbs { cb() }
        let screenGranted = permissionsManager.currentStatus().screenRecording == "granted"
        let shouldStartStream = started && captureEnabled && screenGranted
        guard captureManager.isHibernated || (shouldStartStream && !captureManager.isStreamActive) else {
            return
        }
        let res = captureManager.wakeFromHibernate(startStream: shouldStartStream)
        if res.woke {
            emitCaptureState(
                state: "active",
                generation: res.generation,
                drainedCommands: 0,
                drainedInspects: 0,
                reason: reason,
                requestId: requestId
            )
        }
    }

    /// Deterministically drains all in-flight command executions + `ActionSettler` receipts
    /// AND all in-flight `ScreenCaptureManager` ROI/still captures before hibernating `SCStream` [D4-08].
    public func requestIdleCaptureHibernate(
        reason: String,
        drainTimeoutMs: Double = 1_500.0,
        requestId: String? = nil,
        completion: (@Sendable (Bool) -> Void)? = nil
    ) {
        let totalBudgetMs = max(20.0, min(10_000.0, drainTimeoutMs))
        let startedAtMs = SkydiveProtocolConstants.monotonicNowMs()
        let (myCoordGen, hasInFlightCmd, currentlyVisible) = stateLock.withLock {
            () -> (UInt64, Bool, Bool) in
            coordinatorCapturePowerGen &+= 1
            let g = coordinatorCapturePowerGen
            let busy = (activeCommandId != nil || pendingSettlerContext != nil)
            return (g, busy, isVisible)
        }
        if currentlyVisible {
            completion?(false)
            return
        }

        let initialInspects = captureManager.inFlightCapturesCount
        emitCaptureState(
            state: "draining",
            generation: captureManager.currentPowerGeneration &+ 1,
            drainedCommands: hasInFlightCmd ? 1 : 0,
            drainedInspects: initialInspects,
            reason: reason,
            requestId: requestId
        )

        let proceedToCaptureDrain: @Sendable () -> Void = { [weak self] in
            guard let self else {
                completion?(false)
                return
            }
            let stillValid = self.stateLock.withLock {
                self.coordinatorCapturePowerGen == myCoordGen && !self.isVisible
            }
            guard stillValid else {
                completion?(false)
                return
            }
            let elapsed = max(0.0, SkydiveProtocolConstants.monotonicNowMs() - startedAtMs)
            let remainingMs = max(20.0, totalBudgetMs - elapsed)
            self.captureManager.drainAndHibernate(timeoutMs: remainingMs) { [weak self] hibernated, gen, drainedInspects in
                guard let self else {
                    completion?(false)
                    return
                }
                let validAtEnd = self.stateLock.withLock {
                    self.coordinatorCapturePowerGen == myCoordGen && !self.isVisible
                }
                guard validAtEnd && hibernated else {
                    if !validAtEnd {
                        self.wakeCaptureIfNeeded(reason: "woken_during_capture_drain")
                    }
                    completion?(false)
                    return
                }
                self.emitCaptureState(
                    state: "hibernated",
                    generation: gen,
                    drainedCommands: hasInFlightCmd ? 1 : 0,
                    drainedInspects: max(initialInspects, drainedInspects),
                    reason: reason,
                    requestId: requestId
                )
                completion?(true)
            }
        }

        if !hasInFlightCmd {
            proceedToCaptureDrain()
            return
        }

        let cmdSettled = OSAllocatedUnfairLock(initialState: false)
        let cmdBudgetMs = max(20.0, totalBudgetMs * 0.6)
        let cmdTimer = DispatchSource.makeTimerSource(queue: commandQueue)

        let finishCommandDrain: @Sendable (_ timedOut: Bool) -> Void = { [weak self] timedOut in
            let first = cmdSettled.withLock { cmdDone -> Bool in
                guard !cmdDone else { return false }
                cmdDone = true
                return true
            }
            guard first else { return }
            cmdTimer.cancel()
            if timedOut {
                // Flush any overdue PendingSettlerContext so zero command receipt is ever dropped!
                self?.flushPendingSettler()
            }
            proceedToCaptureDrain()
        }

        cmdTimer.schedule(deadline: .now() + .milliseconds(Int(cmdBudgetMs.rounded(.up))))
        cmdTimer.setEventHandler {
            finishCommandDrain(true)
        }
        cmdTimer.resume()

        let alreadyIdle = stateLock.withLock { () -> Bool in
            if coordinatorCapturePowerGen != myCoordGen || (activeCommandId == nil && pendingSettlerContext == nil) {
                return true
            }
            commandDrainCallbacks.append {
                finishCommandDrain(false)
            }
            return false
        }
        if alreadyIdle {
            finishCommandDrain(false)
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

    private func releaseHeldInputsAtTurnBoundary(mode: SkydiveMode) {
        let releasePID = (mode == .background) ? commandExecutor.currentBackgroundTarget().pid : nil
        if !modifierTracker.snapshotHeld().isEmpty {
            _ = modifierTracker.releaseAIHeldOnly(
                postEvents: AXIsProcessTrusted(),
                targetPID: releasePID
            )
        }
        // Barrier check on commandQueue in case an in-flight `hold` finished right as the terminal label arrived.
        commandQueue.async { [weak self] in
            guard let self else { return }
            let (isTerminal, modeAfter) = self.stateLock.withLock {
                (Self.isTerminalTurnState(self.currentState), self.currentMode)
            }
            guard isTerminal, !self.modifierTracker.snapshotHeld().isEmpty else { return }
            let pidAfter = (modeAfter == .background) ? self.commandExecutor.currentBackgroundTarget().pid : nil
            _ = self.modifierTracker.releaseAIHeldOnly(
                postEvents: AXIsProcessTrusted(),
                targetPID: pidAfter
            )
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
    private static var parentWatchdog: ParentDeathWatchdog?

    public static func parseParentPID(args: [String], environment: [String: String]) -> (pid: pid_t, explicit: Bool) {
        if let rawArg = argValue("--parent-pid", in: args)?.trimmingCharacters(in: .whitespacesAndNewlines),
           let parsed = Int32(rawArg), parsed > 1 {
            return (parsed, true)
        }
        if let rawEnv = environment["SKYDIVE_PARENT_PID"]?.trimmingCharacters(in: .whitespacesAndNewlines),
           let parsed = Int32(rawEnv), parsed > 1 {
            return (parsed, true)
        }
        return (Darwin.getppid(), false)
    }

    public static func run() {
        signal(SIGPIPE, SIG_IGN)

        let args = CommandLine.arguments
        if args.contains("--version") {
            let ver = Bundle.main.infoDictionary?["CFBundleShortVersionString"] as? String ?? "0.1.0"
            print("OpenSkydiveOverlay \(ver)")
            return
        }

        let env = ProcessInfo.processInfo.environment
        let parentInfo = parseParentPID(args: args, environment: env)
        let initialParentIdentity = parentInfo.pid > 1
            ? ParentDeathWatchdog.queryProcessIdentity(pid: parentInfo.pid)
            : nil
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
        // Scrub control-channel env vars from process memory immediately after loading
        // so child processes and crash reports cannot inherit the socket or token path.
        unsetenv("SKYDIVE_CONTROL_SOCKET")
        unsetenv("SKYDIVE_CONTROL_TOKEN")
        unsetenv("SKYDIVE_CONTROL_TOKEN_FILE")
        unsetenv("SKYDIVE_CONTROL_TOKEN_FD")
        unsetenv("SKYDIVE_PARENT_PID")

        final class CoordinatorWatchdogBox: @unchecked Sendable {
            let lock = NSLock()
            weak var coordinator: SkydiveCoordinator?
        }
        let coordinatorBox = CoordinatorWatchdogBox()

        // Arm `kqueue` parent-death watchdog BEFORE `CGMainDisplayID()` / `NSApplication.shared`
        // so parent `SIGKILL` terminates in <200 ms even during cold WindowServer registration [D4-04].
        if parentInfo.pid > 1 {
            let watchdog = ParentDeathWatchdog()
            parentWatchdog = watchdog
            watchdog.start(
                parentPID: parentInfo.pid,
                verifyDirectParent: !parentInfo.explicit,
                expectedIdentity: initialParentIdentity
            ) {
                DispatchQueue.global(qos: .userInteractive).asyncAfter(deadline: .now() + .milliseconds(120)) {
                    Darwin._exit(0)
                }
                let live = coordinatorBox.lock.withLock { coordinatorBox.coordinator }
                live?.emergencyParentExitCleanup()
                Darwin._exit(0)
            }
        }

        _ = CGMainDisplayID()
        let appVersion = Bundle.main.infoDictionary?["CFBundleShortVersionString"] as? String ?? "0.1.0"
        let allowDemoCapture = parseAllowDemoCapture(args: args, environment: env)
        let app = NSApplication.shared
        app.setActivationPolicy(.accessory)
        installStandardEditMenu(on: app)

        let coordinator = SkydiveCoordinator(
            socketPath: socketPath,
            authToken: token,
            appVersion: appVersion,
            allowDemoCapture: allowDemoCapture,
            hostParentPID: parentInfo.pid > 1 ? parentInfo.pid : nil
        )
        coordinatorBox.lock.withLock {
            coordinatorBox.coordinator = coordinator
        }

        coordinator.start()
        app.run()
    }

    private static func installStandardEditMenu(on app: NSApplication) {
        let mainMenu = NSMenu()
        let appMenuItem = NSMenuItem()
        mainMenu.addItem(appMenuItem)
        let editMenuItem = NSMenuItem()
        let editMenu = NSMenu(title: "Edit")
        editMenu.addItem(withTitle: "Undo", action: Selector(("undo:")), keyEquivalent: "z")
        let redoItem = NSMenuItem(title: "Redo", action: Selector(("redo:")), keyEquivalent: "Z")
        redoItem.keyEquivalentModifierMask = [.command, .shift]
        editMenu.addItem(redoItem)
        editMenu.addItem(.separator())
        editMenu.addItem(withTitle: "Cut", action: #selector(NSText.cut(_:)), keyEquivalent: "x")
        editMenu.addItem(withTitle: "Copy", action: #selector(NSText.copy(_:)), keyEquivalent: "c")
        editMenu.addItem(withTitle: "Paste", action: #selector(NSText.paste(_:)), keyEquivalent: "v")
        editMenu.addItem(withTitle: "Select All", action: #selector(NSText.selectAll(_:)), keyEquivalent: "a")
        editMenuItem.submenu = editMenu
        mainMenu.addItem(editMenuItem)
        app.mainMenu = mainMenu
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
