import AVFoundation
import AppKit
import Carbon.HIToolbox
import Foundation
import Speech
import os

// Mutated only under the coordinator's stateLock. Never hold that lock
// while draining the audio queue, which can synchronously deliver state.
struct HostMicrophoneGate {
    private(set) var owner: String?
    private(set) var starting = false
    private var cancelled = false
    // A permission sheet can outlive a stop, a handoff or a new session.
    // Consume each start request once, even before capture is running.
    private(set) var startRevision: UInt64 = 0

    mutating func configure(owner id: String?) {
        owner = id
        if id != nil { cancelStart() }
    }

    mutating func reserve(_ id: String, streaming: Bool, state: MicAudioState) -> Bool {
        guard !id.isEmpty, id.utf8.count <= 128, owner == nil || owner == id,
              !starting, !streaming, state == .off || state == .unavailable else { return false }
        cancelStart()
        owner = id
        return true
    }

    mutating func release(_ id: String) {
        if owner == id { owner = nil }
    }

    mutating func beginStart(ifCurrent revision: UInt64? = nil) -> Bool {
        guard owner == nil, !starting, revision == nil || revision == startRevision else { return false }
        startRevision &+= 1
        starting = true
        cancelled = false
        return true
    }

    mutating func cancelStart() {
        startRevision &+= 1
        if starting { cancelled = true }
    }

    var mayPublish: Bool { starting && owner == nil && !cancelled }

    func mayPublish(startedWith: VoiceSttMode, current: VoiceSttMode) -> Bool {
        mayPublish && startedWith == current
    }

    func canSendAudioStart(_ mode: VoiceSttMode, streaming: Bool, forStart: Bool = false) -> Bool {
        streaming && mode == .server && owner == nil && (!forStart || mayPublish)
    }

    static func canRememberVoice(_ mode: VoiceSttMode, state: MicAudioState, authorized: @autoclosure () -> Bool) -> Bool {
        (state == .listening || state == .paused) && (mode == .server || authorized())
    }

    mutating func endStart() { starting = false }
}

extension ComputerCommandsPayload {
    var requiresActuator: Bool {
        guard !isCleanupOnly, mode == .drive || mode == .background else { return false }
        return cmds.contains {
            !ModePolicy.guideVerbs.contains($0.verb.lowercased()) && !["wait", "sleep"].contains($0.verb.lowercased())
        }
    }

    var mixesReleaseWithStream: Bool {
        guard let streamUpdates, !streamUpdates.isEmpty else { return false }
        return (cmds + streamUpdates.compactMap(\.command)).contains {
            $0.verb.lowercased() == "release" && $0.args.first?.stringValue?.lowercased() == "all"
        }
    }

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

    // A rejected command has not consumed its launch. The refreshed
    // frame must still verify the original document before a retry.
    func consumesPage(_ outcome: CommandExecutionOutcome) -> Bool {
        if outcome.code == .effectUnknown || outcome.code == .cancelled { return true }
        guard mode == .drive, outcome.ok, outcome.status == .succeeded else { return false }
        func consumes(_ command: ComputerCommand) -> Bool {
            !["move", "wait", "sleep", "scroll", "inspect"].contains(command.verb)
        }
        return cmds.contains(where: consumes) || streamUpdates?.contains {
            $0.op == .ready && ($0.commandType == "type" || $0.command.map(consumes) == true)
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

    var settlingCommand: ComputerCommand? {
        guard needsPostActionFrame, let command = cmds.last,
              command.readLabelsAfter != true, command.element?.cueIndex == nil else { return nil }
        switch command.verb {
        case "open", "menu", "click", "double", "select", "set_value", "drag", "scroll_to": return command
        case "press" where command.element != nil: return command
        default: return nil
        }
    }
}

/// LaunchServices can route an app, URL or folder to a process other than the
/// one that owned the planning frame. Never inherit that process's AX events.
struct WorkspaceOpenTarget: Sendable {
    let pid: pid_t
    let windowID: CGWindowID
    let bundleID: String
    private let document: OpenTargetKind?
    private let completed: Double
    private let frameGen: UInt64
    private let cmdID: String

    var pageCommand: String? {
        guard case .webURL = document else { return nil }
        return cmdID
    }

    func confirmsPage(_ meta: [String: JSONValue], verify: (WorkspaceOpenTarget) -> Bool) -> Bool {
        guard pageCommand != nil, let ms = meta["capture_monotonic_ms"]?.doubleValue,
              ms >= completed, ms - completed < 120_000,
              meta["capture_bundle_id"]?.stringValue == bundleID,
              meta["frontmost_bundle_id"]?.stringValue == bundleID,
              accepts(meta["capture_pid"]?.intValue, windowID: meta["capture_window_id"]?.intValue)
        else { return false }
        return verify(self)
    }

    init?(payload: ComputerCommandsPayload, outcome: CommandExecutionOutcome) {
        guard payload.mode == .drive, payload.cmds.count == 1, !payload.cmdId.isEmpty,
              let command = payload.settlingCommand, command.verb == "open", outcome.ok,
              let requested = command.args.first?.stringValue,
              let bundle = outcome.observed["open"], !bundle.isEmpty, outcome.postState?.appActivated == bundle,
              let window = outcome.observed["open_window_id"], let windowID = CGWindowID(window),
              windowID > 0, String(windowID) == window,
              outcome.observed["via"] == "workspace", let raw = outcome.observed["open_pid"],
              let pid = pid_t(raw), pid > 1, String(pid) == raw else { return nil }
        if let decision = CommandExecutor.parseAllowedWebURL(requested) {
            guard case .success(let page) = decision, outcome.observed["open_verified"] == "url" else { return nil }
            document = .webURL(page)
        } else {
            guard outcome.observed["open_verified"] == "app" else { return nil }
            if let expected = WorkspaceApplication.systemBundle(for: requested), expected != bundle { return nil }
            document = bundle == "com.apple.finder" ? WorkspaceApplication.folderCandidate(for: requested).map(OpenTargetKind.folder) : nil
        }
        self.pid = pid
        self.windowID = windowID
        bundleID = bundle
        completed = outcome.completedMonotonicMs
        frameGen = payload.frameGen
        cmdID = payload.cmdId
    }

    func accepts(_ capturePID: Int?, windowID: Int?) -> Bool {
        capturePID == Int(pid) && windowID == Int(self.windowID)
    }

    func verifyDocument(_ read: (OpenTargetKind) -> URL?) -> Bool {
        guard let document else { return true }
        guard let live = read(document) else { return false }
        switch document {
        case .webURL(let url): return WorkspaceOpenVerification.samePage(url, live)
        case .folder(let folder): return WorkspaceOpenVerification.sameFile(folder, live)
        case .app: return false
        }
    }

    func waiter(baseline: ActionFrameBaseline, generation: UInt64) -> ActionReceiptWaiter? {
        guard baseline.cmdID == cmdID, baseline.snapshot.frameGen == frameGen else { return nil }
        var arm = PreArmedActionSettler(
            cmdId: cmdID, cancelGeneration: generation, preActionFrameSeq: baseline.seq,
            baselineGrid: baseline.grid, targetPID: pid, armedAtMs: completed,
            timeoutMs: ActionSettlerStateMachine.recommendedTimeoutMs(verb: "open"))
        arm.markVerifiedOpenWindow()
        let waiter = ActionReceiptWaiter(frameGen: frameGen, settler: arm)
        waiter.completed(at: completed)
        return waiter
    }
}

// Mutated only under the coordinator's stateLock. Command traffic is never a
// lease grant. A stale command cannot switch owners or advance the watermark.
struct SessionActuatorLease {
    private(set) var sessionId: String?
    private(set) var snapshot: ActuatorLeaseSnapshot?
    private var revokedEpoch: Int64 = 0

    mutating func configure(sessionId: String?, capabilities: [JSONValue]?) {
        let negotiated = capabilities?.contains(.string("lease.actuator_epoch")) == true
        let next = negotiated && sessionId?.isEmpty == false ? sessionId : nil
        if self.sessionId != next {
            snapshot = nil
            revokedEpoch = 0
        }
        self.sessionId = next
    }

    mutating func revokeCurrentTurn() {
        guard let snapshot, snapshot.owner == "skydive" else { return }
        revokedEpoch = snapshot.epoch
        self.snapshot = nil
    }

    @discardableResult
    mutating func accept(_ grant: ActuatorLeaseSnapshot, nowMs: Double, enabled: Bool = true) -> Bool {
        guard grant.sessionId == sessionId, grant.epoch > revokedEpoch,
              !grant.owner.isEmpty, !grant.leaseId.isEmpty,
              grant.expiresAtMs.isFinite, grant.expiresAtMs > nowMs else { return false }
        guard enabled else {
            // A late grant or renewal cannot revive work admitted before disable.
            if grant.owner == "skydive" { revokedEpoch = grant.epoch }
            return false
        }
        if let previous = snapshot {
            guard grant.epoch > previous.epoch ||
                    (grant.epoch == previous.epoch && grant.owner == previous.owner &&
                     grant.leaseId == previous.leaseId && previous.expiresAtMs > nowMs &&
                     (grant.expiresAtMs > previous.expiresAtMs ||
                      (grant.lockDisplay == false && grant.expiresAtMs >= previous.expiresAtMs))) else { return false }
        }
        snapshot = grant
        return true
    }

    func failure(epoch: Int64?, nowMs: Double) -> CommandResultCode? {
        guard let snapshot, snapshot.sessionId == sessionId, snapshot.expiresAtMs > nowMs else {
            return .staleLeaseEpoch
        }
        guard snapshot.owner == "skydive" else { return .leasePreempted }
        return snapshot.epoch == epoch ? nil : .staleLeaseEpoch
    }

    func failure(_ payload: ComputerCommandsPayload, nowMs: Double) -> CommandResultCode? {
        if payload.mixesReleaseWithStream { return .staleLeaseEpoch }
        guard payload.requiresActuator else { return nil }
        return failure(epoch: payload.leaseEpoch, nowMs: nowMs)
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
    private var requestedLauncherShortcut: String?
    private let voiceCues = VoiceCues()
    private var manualMic = false
    private var voicePrivacy = VoicePrivacy()
    private let textPrivacyQueue = DispatchQueue(label: "com.heylinger.skydive.text-privacy", qos: .utility)
    private var textProbeQueued = false // textPrivacyQueue only
    private let permissionsManager: PermissionsManager
    @MainActor private var guideController: GettingStartedController?
    private var settingsWindowController: SkydiveSettingsWindowController?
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
    private var hasTsSpeechGate = false
    private var hasPartialStop = false
    private var speechStop = SpeechStopWindow()
    #if SKYDIVE_VOICE_LAB
    private var labSpeechStartMs: Double?
    #endif
    private var sessionMode: SkydiveMode = .dryRun
    private var currentMode: SkydiveMode = .dryRun
    private var taskState: BuddyState = .idle
    /// True only once the active `.drive` turn has actually dispatched physical mouse/keyboard HID
    /// (`payload.usesPhysicalHID && !payload.isHeldInputCleanup`). Prevents user mouse nudges or
    /// key releases during model TTFT `.thinking`, Q&A turns, or non-HID `open_app`/`open_url`/`wait`
    /// from spuriously firing `user_takeover` and silently killing the turn [WHI-2025].
    private var turnHasPhysicalHID = false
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
            if oldValue && !isVisible { hostMicrophone.cancelStart() }
        }
    }
    private var isMicStreaming = false
    private var micSuspendedByPrivacy = false
    private var micSuspendedManual = false
    var micStarterOverrideForTesting: (@Sendable () -> Bool)?
    var neutralProbeOverrideForTesting: (@Sendable () -> Bool?)?
    var onSecondaryPeekEmittedForTesting: (@Sendable (_ meta: [String: JSONValue], _ seq: UInt32, _ jpeg: Data) -> Void)?
    private var hostMicrophone = HostMicrophoneGate()
    private var micPausedForTTS = false
    private var micPausedPlaybackGeneration: UInt64 = 0
    private var lastAppliedPlaybackGeneration: UInt64 = 0
    private var voiceSttMode: VoiceSttMode = .native
    private var vadDetector = VoiceActivityEndpointDetector()
    private var voiceEventSeq: UInt64 = 0
    // Keep a single local AX identity. No window title, selected text or
    // content crosses the wire. All access is serialized by stateLock.
    private var speechFocusEpoch: UInt64 = 0
    private var speechFocus: SpeechFocus<AXUIElement>?
    private var captureEnabledFromSession = false
    private var hostEnabled = true
    private var isStarted = false
    private var audioSeq: UInt32 = 0
    private var lastObservedFrameGen: UInt64 = 0
    private static let minEventAXRescanIntervalMs: Double = 450.0
    private static let pendingTextSubmissionAXWindowMs: Double = 5_000.0
    private var axObservations = AXObservationQueue()
    private var supportsAXDemand = false
    private var axDemandLocked: AXDemand {
        AXDemand(negotiated: supportsAXDemand && supportsAXRevision, drive: currentMode == .drive)
    }
    let axActivity = AXActivity()
    private let axPrivacy = AXPrivacyCoverage()
    private var supportsAXUnchanged = false
    private var supportsAXRevision = false
    private var axScanScheduled = false
    private var axScheduledWorkItem: DispatchWorkItem?
    private var axScheduledIsDelayed = false
    private var axScheduledGeneration: UInt64 = 0
    private var axPendingSubmissionUntilMs: Double = 0
    private var axForceSequence: UInt64?
    private var axScanID: Int64 = 0
    private var axCheckTimer: DispatchSourceTimer?
    private var activeSettler: ActionReceiptWaiter?
    private var activeOpen: WorkspaceOpenTarget?
    private var activePage: WorkspaceOpenTarget?
    private var activeCommandId: String?
    private var activeCommandCorrelationId: String?
    private var commandDrainCallbacks: [@Sendable () -> Void] = []
    private var coordinatorCapturePowerGen: UInt64 = 0
    private var coordinatorCaptureWantsHibernate = false
    private var activeCommandLeaseEpoch: Int64?
    private var pendingCommands = 0
    private var actuatorLease = SessionActuatorLease()
    private let leaseTransitionLock = NSLock()
    private var pointerLeaseEpoch: Int64?
    private var lastSentPermissions: PermissionsSnapshot?
    private var workspaceObserver: NSObjectProtocol?
    private var sessionObserver: NSObjectProtocol?
    /// Port C rollback flag (defaults to `true`): resets cached AX observations and requests
    /// a fresh post-interrupt frame immediately upon cancel/stop so resuming tasks never plan on stale state.
    public var enforcePostInterruptReobservation: Bool = true

    private var lockObserver: NSObjectProtocol?
    private var unlockObserver: NSObjectProtocol?
    private var wakeObservers: [NSObjectProtocol] = []
    private var sessionActiveObserver: NSObjectProtocol?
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
        self.privacyPolicy = PrivacyPolicy(sessionBlocked: { PrivacyPolicy.desktopUnavailable() })
        self.frameFence = DisplayFrameFence()
        self.captureManager = ScreenCaptureManager(privacyPolicy: privacyPolicy, frameFence: frameFence)
        self.captureManager.setHostParentPID(hostParentPID)
        self.axBuilder = AXSnapshotBuilder(privacyPolicy: privacyPolicy, windowAccess: { [captureManager] in
            captureManager.currentWindowAccess
        })
        self.modifierTracker = ModifierTracker()
        self.modifierTracker.useActuator(DesktopActuatorFileLock())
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
        for obs in wakeObservers { NSWorkspace.shared.notificationCenter.removeObserver(obs) }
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
        let timer = DispatchSource.makeTimerSource(queue: axQueue)
        timer.schedule(deadline: .now() + .milliseconds(500), repeating: .milliseconds(500), leeway: .milliseconds(50))
        timer.setEventHandler { [weak self] in self?.checkAXCoverage() }
        timer.resume()
        stateLock.withLock {
            axCheckTimer?.cancel()
            axCheckTimer = timer
        }
        socketClient.connect()
    }

    public func stop(reason: String = "shutdown") {
        takeover.cancel()
        stateLock.withLock {
            isStarted = false
            axCheckTimer?.cancel()
            axCheckTimer = nil
            resetSessionLocked()
        }
        settingsChannel?.stop()
        let monoMs = SkydiveProtocolConstants.monotonicNowMs()
        let ntpMs = SkydiveProtocolConstants.ntpNowMs()
        interruptionLock.withLock {
            let (corrCmdId, corrId, epoch) = cancelSettlerAndCorrelation()
            commandExecutor.cancelCurrentExecution()
            setDrivingTurnActive(false)
            inputTap.setComposerCapturingText(false)
            let released = modifierTracker.releaseIfPermitted()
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
                if let epoch { nackData["lease_epoch"] = .int(epoch) }
                socketClient.sendText(
                    type: "computer.input.nack",
                    data: nackData,
                    correlationId: corrId
                )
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
        axPrivacy.reset()
        axActivity.report()
        stateLock.withLock {
            axObservations.reset()
            axScheduledGeneration &+= 1
            axScheduledWorkItem?.cancel()
            axScheduledWorkItem = nil
            axScheduledIsDelayed = false
            axScanScheduled = false
            axPendingSubmissionUntilMs = 0
        }
        // Serialize AX attribute restore through axQueue after any in-flight scan finishes
        // without blocking Main (an in-flight scan can call DispatchQueue.main.sync in
        // resolveTargetApplication, so axQueue.sync on Main would ABBA-deadlock).
        let builderToRestore = axBuilder
        let exitAfterRestore = shouldExitOnStop
        inputTap.stop()
        runOnMain { [weak self] in self?.shortcutLink.disconnect() }
        hotKeyManager.unregister()
        stopHotKey.unregister()
        overlayController.setVisibility(visible: false)
        socketClient.disconnect()
        axQueue.async {
            builderToRestore.restoreActivatedAXAttributes()
            if exitAfterRestore {
                DispatchQueue.main.async {
                    NSApplication.shared.terminate(nil)
                }
            }
        }
    }

    /// Synchronous emergency teardown invoked directly by `ParentDeathWatchdog` on parent `SIGKILL` [D4-04].
    /// Releases AI-held modifiers immediately off-main-thread so physical keys never remain stuck;
    /// kernel `_exit(0)` immediately reclaims Mach ports, threads, and sockets in <5 ms without blocking.
    public func emergencyParentExitCleanup() {
        commandExecutor.cancelCurrentExecution()
        setDrivingTurnActive(false)
        inputTap.setComposerCapturingText(false)
        _ = modifierTracker.releaseIfPermitted()
        _ = cancelSettlerAndCorrelation()
        hotKeyManager.unregister()
    }

    private func setDrivingTurnActive(_ active: Bool) {
        inputTap.setDrivingTurn(active)
        overlayController.setDrivingActuationActive(active)
    }

    private func resetSessionLocked() {
        sessionId = nil
        activePage = nil
        captureEnabledFromSession = false
        turnHasPhysicalHID = false
        axPendingSubmissionUntilMs = 0
        axScheduledGeneration &+= 1
        axScheduledWorkItem?.cancel()
        axScheduledWorkItem = nil
        axScheduledIsDelayed = false
        axScanScheduled = false
        invalidateSpeechFocusLocked()
        hostMicrophone.cancelStart()
        micSuspendedByPrivacy = false
        micSuspendedManual = false
        hasGuardianBinding = false
        hasSpeechHoldV2 = false
        hasTsSpeechGate = false
        hasPartialStop = false
        speechStop = SpeechStopWindow()
        actuatorLease = SessionActuatorLease()
        pointerLeaseEpoch = nil
    }

    // The serial command queue alone owns the final receipt. Interrupts wake
    // its waiter without also emitting a second, potentially conflicting result.
    private func cancelSettlerAndCorrelation() -> (String?, String?, Int64?) {
        axObserverMonitor.setActionTargetElement(nil)
        return stateLock.withLock {
            activeSettler?.cancel()
            activePage = nil
            pointerLeaseEpoch = nil
            return (activeCommandId, activeCommandCorrelationId, activeCommandLeaseEpoch)
        }
    }

    private func pointerLeaseIsCurrent() -> Bool {
        stateLock.withLock {
            hostEnabled && currentMode == .drive && !voicePrivacy.blocked &&
                actuatorLease.failure(epoch: pointerLeaseEpoch, nowMs: Date().timeIntervalSince1970 * 1000) == nil
        }
    }

    private func wireCallbacks() {
        inputTap.withPointerActuator = { [weak self] warp in
            guard let self, self.pointerLeaseIsCurrent(),
                  self.modifierTracker.beginActuation(returningPointer: true) else { return }
            defer { self.modifierTracker.endActuation() }
            if self.pointerLeaseIsCurrent() { warp() }
        }
        socketClient.onConnectionStateChanged = { [weak self] connected, _ in
            guard let self else { return }
            if connected {
                self.emitLauncherState()
                let perms = self.permissionsManager.currentStatus()
                self.stateLock.withLock { self.lastSentPermissions = perms }
                self.socketClient.sendText(type: "permissions.status", data: perms.toJSONObject())
            } else {
                self.stateLock.withLock {
                    self.resetSessionLocked()
                    self.hasSpeechHoldV2 = false
                    self.hasTsSpeechGate = false
                    self.voicePrivacy.revokeTextOnly()
                }
                self.settingsChannel?.state(visible: false, working: false, returning: false, sessionReady: false)
                self.inputTap.setComposerCapturingText(false)
                self.overlayController.blurComposer()
                self.overlayController.hideReplyBubble()
                self.overlayController.clearInk()
                _ = self.cancelSettlerAndCorrelation()
                self.commandExecutor.cancelCurrentExecution()
                self.commandExecutor.resetHostSpeechHold()
                _ = self.modifierTracker.releaseIfPermitted()
                self.speechManager.clearAudio()
                self.stopMicIfNeeded(commit: false)
                self.captureManager.stop()
                self.axObserverMonitor.detachObserver()
                self.stateLock.withLock { self.axObservations.reset() }
                self.axPrivacy.reset()
                self.axBuilder.clearTables()
                let builderToRestore = self.axBuilder
                let exitAfterRestore = self.shouldExitOnStop
                self.cancelPendingConfirmIfAny()
                self.axQueue.async {
                    builderToRestore.restoreActivatedAXAttributes()
                    if exitAfterRestore {
                        DispatchQueue.main.async {
                            NSApplication.shared.terminate(nil)
                        }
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
                self.speechManager.enqueuePCM16Audio(frame.payload, listening: self.micCapture.state == .listening)
            }
        }

        captureManager.prepareSecureRects = { [weak self] pid, access, use in
            self?.captureRedaction(pid: pid, access: access, use: use)
        }
        captureManager.onDisplayInvalidated = { [weak self] in
            // Do not wait for a new JPEG. A detached display may never
            // produce one. The capture manager calls this outside its lock.
            guard let self else { return }
            self.socketClient.invalidateQueuedCapture()
            self.commandExecutor.recordInterruption()
            _ = self.cancelSettlerAndCorrelation()
            self.stateLock.withLock { self.axObservations.reset() }
            self.axPrivacy.reset()
            self.axBuilder.clearTables()
            self.cancelPendingConfirmIfAny()
            self.commandExecutor.clickPacing.finish(tab: false)
            _ = self.modifierTracker.releaseIfPermitted()
        }
        captureManager.captureSessionGuard = { [weak self] in self?.captureSessionGuard() }
        captureManager.onWakeRefresh = { [weak self] probe in
            self?.emitCaptureState(state: "active", generation: probe.power, drainedCommands: 0,
                                   drainedInspects: 0, reason: "wake_refresh", frameGen: probe.generation)
        }
        captureManager.verifiedPageCommand = { [weak self] meta in
            guard let self, let page = self.stateLock.withLock({ self.activePage }) else { return nil }
            let valid = page.confirmsPage(meta, verify: self.commandExecutor.openStillVerified)
            return self.stateLock.withLock {
                guard self.activePage?.pageCommand == page.pageCommand else { return nil }
                if !valid { self.activePage = nil }
                return self.activePage?.pageCommand
            }
        }
        captureManager.onFrameReady = { [weak self] jpeg, meta, seq in
            guard let self, self.stateLock.withLock({ self.hostEnabled }) else { return }
            let frontBundle = NSWorkspace.shared.frontmostApplication?.bundleIdentifier
            if case .suppressed(let reason) = self.privacyPolicy.evaluate(frontmostBundleID: frontBundle) {
                self.suppressDesktop(reason, bundle: frontBundle)
                return
            }
            guard !jpeg.isEmpty, let sampleTime = meta["capture_monotonic_ms"]?.doubleValue,
                  self.captureManager.acceptsCapture(sampleTime), PermissionsManager.cachedScreenCaptureAccess() else { return }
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
                self.commandExecutor.recordDisplayBoundary(firstCaptureMs: sampleTime)
                self.cancelPendingConfirmIfAny()
                _ = self.modifierTracker.releaseIfPermitted()
            }
            let (allowed, recovered, shouldResumeMic) = self.stateLock.withLock { () -> (Bool, Bool, Bool) in
                let wasBlocked = self.voicePrivacy.blocked
                self.voicePrivacy.observe(meta)
                let didRecover = wasBlocked && !self.voicePrivacy.blocked
                let resume = didRecover && self.micSuspendedByPrivacy && self.isStarted &&
                    self.sessionId != nil && self.isVisible
                if didRecover && !resume && !self.voicePrivacy.blocked && !self.isMicStreaming {
                    self.micSuspendedByPrivacy = false
                    self.micSuspendedManual = false
                }
                return (!self.voicePrivacy.blocked, didRecover, resume)
            }
            guard allowed else { return }
            if recovered {
                self.inputTap.quietTracker.reconcileAfterGap()
                if shouldResumeMic {
                    self.resumeMicAfterPrivacyClearanceIfEligible()
                }
            }
            var outgoing = meta
            self.takeover.stamp(&outgoing, tracker: self.inputTap.quietTracker)
            self.socketClient.sendScreenFrame(
                meta: outgoing,
                frame: MediaFrame(
                    kind: .screenJPEG,
                    timestamp: Date().timeIntervalSince1970,
                    seq: seq,
                    payload: jpeg
                )
            )
            if meta["tile_budget_tier"]?.stringValue == "standard",
               let captureMs = meta["capture_monotonic_ms"]?.doubleValue,
               let waiter = self.stateLock.withLock({ self.activeSettler }),
               meta["verification_cmd_id"]?.stringValue.map({ $0 == waiter.commandID }) ?? true,
               let grid = self.captureManager.latestLumaGrid() {
                let verifiedCommand = meta["verification_cmd_id"]?.stringValue
                let capturePID = meta["capture_pid"]?.intValue
                let captureWindowID = meta["capture_window_id"]?.intValue
                let publish: @Sendable () -> Void = { [weak self, weak waiter] in
                    guard let self, let waiter else { return }
                    let (current, opened) = self.stateLock.withLock {
                        (self.activeSettler === waiter && !self.voicePrivacy.blocked, self.activeOpen)
                    }
                    guard current else { return }
                    if let opened {
                        guard verifiedCommand == waiter.commandID,
                              opened.accepts(capturePID, windowID: captureWindowID) else { return }
                    }
                    if let pid = waiter.webPID {
                        guard self.captureManager.observationTarget(for: seq)?.pid == pid,
                              self.captureManager.acceptsCapture(captureMs), PermissionsManager.cachedScreenCaptureAccess() else { return }
                    }
                    if waiter.publish(grid: grid, seq: UInt64(seq), generation: frameGenNow, capturedAt: captureMs) {
                        self.captureManager.requestPostActionFrame(after: captureMs + 1, owner: opened?.pid,
                                                                   continuationOf: UInt64(seq))
                    }
                }
                if waiter.webPID != nil { self.axQueue.async(execute: publish) } else { publish() }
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

        captureManager.onSecondaryPeekFrameReady = { [weak self] jpeg, meta, seq in
            guard let self else { return }
            if self.captureManager.secondaryStaticPeekMockForTesting == nil {
                let frontBundle = NSWorkspace.shared.frontmostApplication?.bundleIdentifier
                if case .suppressed(let reason) = self.privacyPolicy.evaluate(frontmostBundleID: frontBundle) {
                    self.suppressDesktop(reason, bundle: frontBundle)
                    return
                }
            }
            guard !jpeg.isEmpty, let sampleTime = meta["capture_monotonic_ms"]?.doubleValue,
                  self.captureManager.acceptsCapture(sampleTime),
                  (self.captureManager.secondaryStaticPeekMockForTesting != nil || PermissionsManager.cachedScreenCaptureAccess()) else {
                return
            }
            let frameGenNow = UInt64(meta["frame_gen"]?.intValue ?? 0)
            guard self.frameFence.validate(commandFrameGen: frameGenNow) else { return }
            guard self.stateLock.withLock({ !self.voicePrivacy.blocked }) else { return }
            var outgoing = meta
            self.takeover.stamp(&outgoing, tracker: self.inputTap.quietTracker)
            self.socketClient.sendScreenFrame(
                meta: outgoing,
                frame: MediaFrame(
                    kind: .screenJPEG,
                    timestamp: Date().timeIntervalSince1970,
                    seq: seq,
                    payload: jpeg
                )
            )
            self.onSecondaryPeekEmittedForTesting?(outgoing, seq, jpeg)
        }

        captureManager.excludedOverlayRectsProvider = { [weak self] in
            self?.overlayController.visibleOverlayWindowRects() ?? []
        }

        captureManager.axActionableChecker = { [weak self] pid, point, box in
            self?.axBuilder.visualLabelHit(pid: pid, point: point, box: box) ?? .text
        }

        captureManager.onROIFeatureReady = { [weak self] jpeg, seq, _ in
            guard let self, !self.captureManager.composerPaused,
                  self.captureManager.observationTarget(for: seq) != nil,
                  self.stateLock.withLock({ !self.voicePrivacy.blocked }) else { return }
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
            guard let self, !self.captureManager.composerPaused,
                  let captureMs = meta["capture_monotonic_ms"]?.doubleValue,
                  self.captureManager.acceptsCapture(captureMs),
                  let generation = meta["frame_gen"]?.intValue, generation > 0,
                  self.frameFence.validate(commandFrameGen: UInt64(generation)),
                  self.stateLock.withLock({ !self.voicePrivacy.blocked }) else { return }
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

        axObserverMonitor.onGeometryChange = { [weak self] pid in
            self?.axPrivacy.invalidate(pid: pid)
        }
        axObserverMonitor.onInvalidation = { [weak self] pid, kind in
            self?.axPrivacy.invalidate(pid: pid, valueOnly: kind == .valueChanged)
            self?.invalidateAX(pid: pid, kind: kind)
        }
        axObserverMonitor.onEvent = { [weak self] event in
            guard let self else { return }
            self.stateLock.withLock {
                if event.kind == .focusChanged || event.kind == .sheetCreated || event.kind == .windowCreated {
                    self.invalidateSpeechFocusLocked()
                }
                return self.activeSettler
            }?.observe(event)
            if (event.kind == .focusChanged || event.kind == .sheetCreated),
               self.stateLock.withLock({ self.voicePrivacy.textOnlySurface?.pid == event.pid }) {
                self.textPrivacyQueue.async { [weak self] in self?.checkTextOnlyPrivacy() }
            }
            if event.kind == .focusChanged,
               self.stateLock.withLock({
                   self.isStarted && self.voicePrivacy.blocked && !self.voicePrivacy.awaitingUnlock &&
                       self.currentMode != .dryRun
               }),
               PermissionsManager.cachedScreenCaptureAccess() {
                self.captureManager.requestWarmupFrame()
            }
        }

        captureManager.onPrivacySuppressed = { [weak self] reason, _ in
            self?.invalidateObservation(reason: reason.rawValue)
        }
        captureManager.onBackgroundTargetUnavailable = { [weak self] in
            self?.invalidateObservation(reason: "background_target_unavailable")
        }

        micCapture.onCapturedChunk = { [weak self] pcmData, captureEndMs, epoch in
            self?.handleMicAudioChunk(pcmData, captureEndMs: captureEndMs, epoch: epoch)
        }
        micCapture.onInputDeviceReset = { [weak self] in
            guard let self else { return }
            self.stateLock.withLock {
                self.vadDetector.reset()
                self.speechStop = SpeechStopWindow()
            }
            self.nativeTranscriber.stopListening(commitPending: false)
        }

        micCapture.onAudioGap = { [weak self] in
            guard let self else { return }
            let (streaming, isNative) = self.stateLock.withLock {
                (self.isMicStreaming, self.voiceSttMode == .native)
            }
            guard streaming else { return }
            if isNative {
                self.stopMicIfNeeded(commit: false)
                self.overlayController.showBanner("Audio interrupted. Please try again.")
            } else {
                // In continuous `.server` STT mode (SenseVoice / Silero VAD / Realtime),
                // keep the mic stream alive across transient jitter or route switches.
                self.stateLock.withLock {
                    self.vadDetector.reset()
                    self.speechStop = SpeechStopWindow()
                }
                self.micCapture.recoverFromTransientGap()
            }
        }

        nativeTranscriber.onAlternateStop = { [weak self] text, sequence in
            self?.sendStopPartialIfCurrent(text, alternateFor: sequence)
        }

        nativeTranscriber.onPartialTranscript = { [weak self] text in
            guard let self else { return }
            self.sendStopPartialIfCurrent(text)
            let showListening = self.stateLock.withLock {
                self.isMicStreaming && (self.currentState == .idle || self.currentState == .listening || self.currentState == .done)
            }
            // Never echo the user's own spoken text into the HUD or reply bubble.
            if showListening {
                self.overlayController.updateState(.listening, label: "Listening…", detail: nil)
            }
        }

        nativeTranscriber.onFinalTranscript = { [weak self] transcript in
            guard let self, !self.micCapture.interrupted, self.micAllowed() else { return }
            let handled = self.stateLock.withLock {
                self.speechStop.end()
                return self.speechStop.consumed
            }
            guard !handled else { return }
            let trimmed = transcript.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !trimmed.isEmpty else { return }
            self.submitUserText(trimmed, source: "voice")
        }

        nativeTranscriber.onUnavailable = { [weak self] reason in
            guard let self else { return }
            self.stopMicIfNeeded(commit: false)
            if reason == "speech_unconfirmed" {
                fputs("skydive.voice: native speech unconfirmed; preserving active GUI task\n", stderr)
                self.overlayController.showBanner("Didn't catch that")
            } else if reason == "speech_recognition_denied" {
                self.overlayController.showBanner("Enable Speech Recognition in System Settings to use voice")
            } else if reason == "missing_speech_usage_description" {
                self.overlayController.showBanner("Open the desktop app to set up Speech Recognition")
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
                if state != .listening {
                    self.invalidateSpeechFocusLocked()
                    self.vadDetector.reset()
                    self.speechStop = SpeechStopWindow()
                }
                return (self.isMicStreaming, self.voiceSttMode == .native)
            }
            if streaming && state == .unavailable {
                self.stopMicIfNeeded(commit: false)
                return
            }
            if streaming && native {
                if state == .muted || state == .paused { self.nativeTranscriber.pauseForTTS() }
                if state == .listening && self.stateLock.withLock({ !self.micPausedForTTS }) {
                    self.nativeTranscriber.resumeAfterTTS()
                }
            }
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
            guard let self else { return }
            var fields: [String: JSONValue] = [
                    "playing": .bool(playing),
                    "route": .string(route.rawValue),
                    "tail_ms": .int(Int64(tailMs)),
                    "playback_gen": .int(Int64(bitPattern: gen & 0x7fff_ffff_ffff_ffff)),
                    "aec_full_duplex": .bool(aecFullDuplex),
                ]
            #if SKYDIVE_VOICE_LAB
            let stats = self.speechManager.echoStats()
            fields["lab_frames"] = .int(Int64(stats.frames))
            fields["lab_verified"] = .int(Int64(stats.verifiedFrames))
            fields["lab_rejections"] = .int(Int64(stats.rejected))
            fields["lab_window"] = .int(Int64(stats.windowFrames))
            fields["lab_gap"] = .string(stats.lastRejection ?? "none")
            fields["lab_clock"] = .array(stats.snapshots.map { .string($0) })
            if !playing { fields["lab_levels"] = .array(stats.levels.map { .string($0) }) }
            if stats.erleDb.isFinite { fields["lab_erle"] = .double(stats.erleDb) }
            if let delay = stats.delayMs { fields["lab_delay"] = .int(Int64(delay)) }
            #endif
            self.socketClient.sendText(type: "audio.playback_state", data: fields)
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

        inputTap.escapeContextProvider = { [weak self] in
            guard let self else { return (engaged: false, taskActive: false) }
            let pendingConfirmOrReview = self.commandExecutor.guardian.isPending || self.commandExecutor.clickPacing.active
            let (started, task, streaming, vis) = self.stateLock.withLock {
                (self.isStarted, self.taskState, self.isMicStreaming, self.isVisible)
            }
            let speaking = self.inputTap.ttsSpeaking || self.speechManager.isSpeakingThreadSafe
            let taskActive = (!Self.isTerminalTurnState(task) && task != .listening) || pendingConfirmOrReview
            let engaged = started && (taskActive || streaming || speaking || vis)
            return (engaged: engaged, taskActive: taskActive)
        }

        inputTap.onSingleEscape = { [weak self] in
            self?.triggerSingleEscapeInterrupt()
        }

        overlayController.onNativeEditorEscape = { [weak self] timestamp in
            guard let self else { return }
            self.inputTap.handleNativeEditorEscape(at: timestamp, playing: self.speechManager.isSpeakingThreadSafe)
        }
        overlayController.composerMenu.onEscape = overlayController.onNativeEditorEscape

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
            guard let self else { return }
            self.inputTap.setComposerCapturingText(capturing && self.stateLock.withLock { self.hostEnabled })
        }
        overlayController.onRestorePriorAppFocus = { [weak self] pid in
            guard let self, self.stateLock.withLock({ self.hostEnabled }), pid > 0, pid != getpid(),
                  NSWorkspace.shared.frontmostApplication?.processIdentifier == getpid(),
                  let app = NSRunningApplication(processIdentifier: pid),
                  !app.isTerminated else { return }
            _ = app.activate()
        }
        inputTap.pointerController.onCloseFenceAndBumpUserGeneration = { [weak self] in
            guard let self else { return 1 }
            let mono = SkydiveProtocolConstants.monotonicNowMs()
            let ntp = SkydiveProtocolConstants.ntpNowMs()
            self.commandExecutor.recordInterruption(monotonicMs: mono, ntpMs: ntp)
            let rev = self.takeover.begin(at: mono)
            return UInt64(max(1, rev))
        }
        inputTap.pointerController.onReleaseAIHeldInputs = { [weak self] in
            _ = self?.modifierTracker.releaseIfPermitted()
        }
        inputTap.pointerController.onFailClosedAbortDrive = { [weak self] reason in
            self?.interruptAndNotify(reason: reason, scope: .pointer)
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
            self?.dismissCapsuleExplicitly()
        }
        overlayController.onAutoRevealedForConfirmation = { [weak self] in
            guard let self else { return }
            let changed = self.stateLock.withLock { () -> Bool in
                guard self.hostEnabled, self.isStarted, !self.isVisible else { return false }
                self.isVisible = true
                return true
            }
            if changed { self.emitLauncherState() }
        }

        overlayController.composerMenu.shortcutLink = shortcutLink
        overlayController.composerMenu.guide = { [weak self] in
            DispatchQueue.main.async { [weak self] in self?.showGuide(automatic: false) }
        }
        shortcutLink.showLauncher = { [weak self] in
            DispatchQueue.main.async { [weak self] in
                guard let self, self.stateLock.withLock({ self.hostEnabled }),
                      self.guideController?.finishFromShortcut() != true else { return }
                self.launcherPressed(intent: .show)
            }
        }
        shortcutLink.changed = { [weak self] in self?.shortcutChanged($0, success: $1) }
        shortcutLink.status = { [weak self] in self?.overlayController.showBanner($0) }
        hotKeyManager.onPressed = { [weak self] in
            DispatchQueue.main.async { [weak self] in
                guard let self, self.stateLock.withLock({ self.hostEnabled }),
                      self.guideController?.finishFromShortcut() != true else { return }
                self.launcherPressed()
            }
        }
        stopHotKey.onPressed = { [weak self] in
            guard let self, self.shouldRegisterStopShortcut else { return }
            self.triggerKillswitch()
        }

        overlayController.canSubmitText = { [weak self] text in
            guard let self, self.stateLock.withLock({ self.hostEnabled }) else { return false }
            let mode = self.stateLock.withLock { self.currentMode }
            guard GuidePermissionPrompt.needed(text, mode: mode, permissions: self.permissionsManager.currentStatus()) else {
                return true
            }
            self.showGuide(automatic: false, permissionsOnly: true)
            return false
        }
        overlayController.onSubmitText = { [weak self] text in
            guard let self else { return }
            self.nativeTranscriber.cancelPendingRelease()
            let active = self.stateLock.withLock {
                self.vadDetector.reset()
                self.speechStop = SpeechStopWindow()
                return self.isMicStreaming && self.voiceSttMode == .native && !self.micPausedForTTS
            }
            if active {
                self.nativeTranscriber.pauseForTTS()
                if self.micCapture.state == .listening { self.nativeTranscriber.resumeAfterTTS() }
            }
            self.submitUserText(text, source: nil)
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
            let openStandalone: @Sendable () -> Void = { [weak self] in
                DispatchQueue.main.async { [weak self] in
                    guard let self else { return }
                    let controller = self.settingsWindowController ?? SkydiveSettingsWindowController(
                        permissionsManager: self.permissionsManager,
                        onApply: { [weak self] in
                            self?.settingsChannel?.request("reload-standalone-config", fallback: {})
                        }
                    )
                    self.settingsWindowController = controller
                    controller.show()
                }
            }
            let fallbackMenu: @Sendable () -> Void = { [weak self] in
                DispatchQueue.main.async { [weak self] in
                    guard let self, let session = self.stateLock.withLock({ self.sessionId }) else { return }
                    let id = self.overlayController.composerMenu.requestSettings(session: session)
                    self.socketClient.sendText(type: "ui.action", id: id, data: ["action": .string("open_settings")])
                }
            }
            if let channel = self.settingsChannel {
                channel.openSettings(openStandalone: openStandalone, fallbackMenu: fallbackMenu)
            } else {
                fallbackMenu()
            }
        }

        overlayController.onStop = { [weak self] in
            guard let self else { return }
            self.nativeTranscriber.cancelPendingRelease()
            self.takeover.cancel()
            let baseSessionMode = self.stateLock.withLock { () -> SkydiveMode in
                self.taskState = .idle
                self.turnHasPhysicalHID = false
                self.stoppedByKillswitch = true
                self.currentMode = self.sessionMode
                return self.sessionMode
            }
            self.setDrivingTurnActive(false)
            self.inputTap.setMode(baseSessionMode)
            self.interruptionLock.withLock {
                self.commandExecutor.recordInterruption()
                _ = self.cancelSettlerAndCorrelation()
                _ = self.modifierTracker.releaseIfPermitted()
                self.socketClient.sendText(type: "ui.action", data: ["action": .string("stop")])
            }
            self.commandExecutor.clickPacing.finish(tab: false)
            self.cancelPendingConfirmIfAny()
            if self.enforcePostInterruptReobservation {
                self.stateLock.withLock { self.axObservations.reset() }
                self.captureManager.requestPostActionFrame(after: SkydiveProtocolConstants.monotonicNowMs(), interrupted: true)
            }
            if self.stateLock.withLock({ self.isMicStreaming }) {
                self.emitAudioClear(reason: .stop)
            }
            self.stopMicIfNeeded(commit: false)
            self.speechManager.clearAudio()
            self.syncAXObserverForActivityState()
            self.overlayController.clearInk()
            self.overlayController.hideReplyBubble()
            self.overlayController.updateMode(baseSessionMode)
            self.overlayController.updateState(.idle, label: "Ready", detail: nil)
            self.emitLauncherState()
        }

        commandExecutor.guardianPatches = { [captureManager] points, pid, gen in
            captureManager.guardianPatches(points, pid: pid, frameGen: gen)
        }
        commandExecutor.requestReviewPicture = { [weak self] in
            self?.captureManager.requestPostActionFrame(after: SkydiveProtocolConstants.monotonicNowMs())
        }
        inputTap.onGuardianInput = { [weak self] hardwareTab in
            guard let self else { return false }
            // Lock-free / leaf-lock fast exit on 120Hz mouseMoved and idle input:
            // never contend on SkydiveCoordinator.stateLock unless a ClickPacing
            // countdown or NativeGuardian prompt is actually pending.
            let clickActive = self.commandExecutor.clickPacing.active
            let guardianPending = self.commandExecutor.guardian.isPending
            guard clickActive || guardianPending else { return false }
            let visible = !self.inputTap.menuActive && self.stateLock.withLock { self.isVisible && self.isStarted }
            if clickActive && !guardianPending {
                return self.commandExecutor.clickPacing.finish(tab: hardwareTab && visible) && hardwareTab && visible
            }
            let guardian = self.commandExecutor.guardian
            if hardwareTab && visible, let permit = guardian.beginTab() {
                self.commandQueue.async { [weak self] in
                    guard let self, let result = self.commandExecutor.verifyTab(permit) else { return }
                    self.respond(to: result)
                }
                return true
            }
            guard let cancelled = guardian.cancel() else { return false }
            self.respond(to: cancelled)
            return hardwareTab
        }
        overlayController.onCancelConfirmation = { [weak self] confirmID in
            guard let self, let result = self.commandExecutor.guardian.cancel(id: confirmID) else { return }
            self.respond(to: result)
        }

        overlayController.onSpeakText = { [weak self] text in
            guard let self else { return }
            self.speechManager.speak(text, listening: self.micCapture.state == .listening)
        }
    }

    private func checkCaptureAfterWake() {
        guard let ownsSession = captureSessionGuard() else { return }
        captureManager.checkCaptureAfterWake(ownsSession: ownsSession)
    }

    private func captureSessionGuard() -> (@Sendable () -> Bool)? {
        guard let session = stateLock.withLock({ sessionId }) else { return nil }
        return { [weak self] in
            guard let self else { return false }
            return self.stateLock.withLock {
                self.hostEnabled && self.isStarted && self.sessionId == session && self.captureEnabledFromSession &&
                    !self.voicePrivacy.awaitingUnlock
            }
        }
    }

    private func observeWorkspaceActivation() {
        // A locked desktop can still produce ScreenCaptureKit frames and AX elements.
        // Reject pending work promptly, then require a new safe frame after unlock.
        let onLock: @Sendable (Notification) -> Void = { [weak self] note in
            PrivacyPolicy.invalidateDesktopAvailabilityCache()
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
            PrivacyPolicy.invalidateDesktopAvailabilityCache()
            guard let self else { return }
            self.stateLock.withLock {
                self.voicePrivacy.leave(note.name == NSWorkspace.sessionDidBecomeActiveNotification ? .inactive : .locked,
                                        at: SkydiveProtocolConstants.monotonicNowMs())
            }
            self.scheduleTextPrivacyProbe()
            self.checkCaptureAfterWake()
        }
        for name in [NSWorkspace.didWakeNotification, NSWorkspace.screensDidWakeNotification] {
            wakeObservers.append(NSWorkspace.shared.notificationCenter.addObserver(
                forName: name, object: nil, queue: .main
            ) { [weak self] _ in
                PrivacyPolicy.invalidateDesktopAvailabilityCache()
                self?.checkCaptureAfterWake()
            })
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
            let app = notification.userInfo?[NSWorkspace.applicationUserInfoKey] as? NSRunningApplication
            self.handleFrontmostApplicationActivated(
                bundleID: app?.bundleIdentifier,
                localizedName: app?.localizedName,
                pid: app?.processIdentifier
            )
        }
    }

    private func evaluateFrontmostPrivacy(bundleID: String?, localizedName: String?) -> PrivacyGateDecision {
        if micStarterOverrideForTesting != nil {
            if privacyPolicy.isProtectedBundleID(bundleID) || privacyPolicy.isProtectedAppName(localizedName) {
                return .suppressed(.protectedApp)
            }
            if IsSecureEventInputEnabled() {
                return .suppressed(.secureInput)
            }
            return .allowed
        }
        if case .suppressed(let reason) = privacyPolicy.evaluate(frontmostBundleID: bundleID) {
            return .suppressed(reason)
        }
        if privacyPolicy.isProtectedAppName(localizedName) {
            return .suppressed(.protectedApp)
        }
        return .allowed
    }

    private func handleFrontmostApplicationActivated(
        bundleID: String?,
        localizedName: String?,
        pid: pid_t?,
        activatedAt: Double = SkydiveProtocolConstants.monotonicNowMs()
    ) {
        shortcutLink.refreshService()
        // Normal foreground app activation (such as speculative `open_app("Google Chrome")`
        // while the user is still dictating "打开浏览器搜索小红书") must NEVER tear down
        // active `.native` or `.server` speech with "Audio interrupted. Please try again." [WHI-2011].
        captureManager.foregroundChanged(at: activatedAt, to: pid)
        if case .suppressed(let reason) = evaluateFrontmostPrivacy(bundleID: bundleID, localizedName: localizedName) {
            suppressDesktop(reason, bundle: bundleID)
        } else {
            let (clearedPrivacy, shouldResumeMic) = stateLock.withLock { () -> (Bool, Bool) in
                guard voicePrivacy.blocked, !voicePrivacy.awaitingUnlock else { return (false, false) }
                voicePrivacy.clearIfUnlockedAndAllowed()
                let didClear = !voicePrivacy.blocked
                let resume = didClear && micSuspendedByPrivacy && isStarted &&
                    sessionId != nil && isVisible
                if didClear && !resume && !voicePrivacy.blocked && !isMicStreaming {
                    micSuspendedByPrivacy = false
                    micSuspendedManual = false
                }
                return (didClear, resume)
            }
            if clearedPrivacy {
                inputTap.quietTracker.reconcileAfterGap()
                if shouldResumeMic {
                    resumeMicAfterPrivacyClearanceIfEligible()
                }
            } else if stateLock.withLock({
                guard let trusted = voicePrivacy.textOnlySurface else { return false }
                return trusted.pid != pid || trusted.bundleID != bundleID
            }) {
                invalidateObservation(reason: "secure_input")
            }
        }
        axBuilder.forceNextKeyframe()
        if let pid, pid > 0, pid != getpid() {
            syncAXObserverForActivityState(frontmostPID: pid)
            if !captureManager.isHibernated, captureManager.isStreamActive,
               case .allowed = evaluateFrontmostPrivacy(bundleID: bundleID, localizedName: localizedName) {
                if captureManager.alignWithFrontmostWindowDisplayIfNeeded(frontmostPIDOverride: pid) == nil {
                    for delayMs in [180, 450] {
                        DispatchQueue.main.asyncAfter(deadline: .now() + .milliseconds(delayMs)) { [weak self] in
                            guard let self,
                                  !self.captureManager.isHibernated, self.captureManager.isStreamActive,
                                  NSWorkspace.shared.frontmostApplication?.processIdentifier == pid else { return }
                            _ = self.captureManager.alignWithFrontmostWindowDisplayIfNeeded(frontmostPIDOverride: pid)
                        }
                    }
                }
            }
        }

        axPrivacy.invalidate()
        stateLock.withLock {
            if currentMode != .background { axObservations.reset(after: activatedAt) }
        }
        // A different process can own the same bundle identifier.
        cancelPendingConfirmIfAny()
        pushPermissionsIfChanged()
    }

    private func sendStopPartialIfCurrent(_ text: String, alternateFor alternate: UInt64? = nil) {
        guard SpeechStopWindow.isStop(text),
              let sequence = stateLock.withLock({ speechStop.onset }),
              micCapture.state == .listening, !speechManager.isEchoGated(),
              !IsSecureEventInputEnabled(), !PrivacyPolicy.desktopUnavailable(), micAllowed() else { return }
        guard alternate == nil || alternate == sequence else { return }
        let current = nativeTranscriber.currentPartialTranscript(alternateFor: alternate)
        let pending = commandExecutor.awaitsSpeechReply(sequence)
        let accepted = stateLock.withLock {
            hasPartialStop && sessionId != nil && isVisible && isMicStreaming &&
                voiceSttMode == .native && !micPausedForTTS && !voicePrivacy.blocked &&
                (pending || !Self.isTerminalTurnState(taskState)) &&
                speechStop.claim(text, current: current, sequence: sequence, alternate: alternate != nil)
        }
        guard accepted else { return }
        let time = SkydiveProtocolConstants.monotonicNowMs()
        var data: [String: JSONValue] = [
            "seq": .int(Int64(sequence)), "partial_text": .string(text), "monotonic_ms": .double(time),
        ]
        #if SKYDIVE_VOICE_LAB
        if let start = stateLock.withLock({ labSpeechStartMs }) { data["lab_partial_ms"] = .double(time - start) }
        #endif
        socketClient.sendText(type: "voice.partial_transcript", data: data)
        overlayController.showUserCaption(text, isFinal: false, source: "voice")
    }

    private func handleMicAudioChunk(_ pcmData: Data, captureEndMs: Double? = nil,
                                     epoch: UInt64? = nil, bypassStreamingCheck: Bool = false) {
        func current() -> Bool {
            if let epoch { return micCapture.acceptsChunk(epoch: epoch) }
            return bypassStreamingCheck
        }
        guard current() else { return }
        let (sttMode, streaming) = stateLock.withLock { (voiceSttMode, isMicStreaming) }
        guard (streaming && micCapture.state == .listening) || bypassStreamingCheck else { return }
        if !bypassStreamingCheck {
            guard stateLock.withLock({ !voicePrivacy.blocked }) else { return }
            if IsSecureEventInputEnabled() || PrivacyPolicy.desktopUnavailable() {
                secureInputDetectedByMicrophone()
                return
            }
        }

        // Process 24 kHz mic capture through 10 ms reference-aligned AEC3 + hardware gate [D2-04]:
        // On built-in/external speakers without hardware-verified full-duplex AEC3 (or after a
        // runtime self-excitation safety trip), suppress VAD & PCM16 uplink during playout + 450 ms tail.
        let aecOutcome = speechManager.processMicCapturePCM16(pcmData, captureTimestampMs: captureEndMs)
        guard current() else { return }
        if aecOutcome.shouldGateMic {
            // A withheld, already-captured tail cannot create a second onset.
            // Preserve recognition of the genuine speech that caused the clear.
            guard speechManager.isEchoGated() else { return }
            stateLock.withLock {
                vadDetector.reset()
                speechStop.end()
            }
            return
        }
        let effectivePCM = aecOutcome.cleanedPCM16
        if sttMode == .server {
            // Host SileroVAD is the sole VAD authority in `.server` mode:
            // stream cleaned 24 kHz PCM16 directly without running client-side RMS VAD
            // or emitting `voice.speech_onset` / `voice.speculative_pause` / `voice.speech_resumed`.
            if !bypassStreamingCheck {
                guard stateLock.withLock({
                    isMicStreaming && !voicePrivacy.blocked && !micPausedForTTS && voiceSttMode == .server
                }), micCapture.state == .listening else { return }
            }
            guard current() else { return }
            sendMicPCM(effectivePCM)
            return
        }

        let level = PCMChunker.normalizedRmsLevel(pcm16: effectivePCM)
        if !bypassStreamingCheck {
            guard stateLock.withLock({ isMicStreaming && !voicePrivacy.blocked && !micPausedForTTS &&
                                       voiceSttMode == .native }),
                  micCapture.state == .listening else { return }
            let active = stateLock.withLock { hasPartialStop && !Self.isTerminalTurnState(taskState) }
            guard current() else { return }
            let voiced = stateLock.withLock { vadDetector.containsSpeech(level) }
            if !nativeTranscriber.appendPCM16(effectivePCM, listenForStop: active, containsSpeech: voiced) {
                // Discard startup silence. A missing voiced block might
                // contain the negation governing the following command.
                if let epoch, stateLock.withLock({ vadDetector.requiresDelivery(level) }) {
                    micCapture.reportGap(epoch: epoch)
                }
                return
            }
        }
        guard current() else { return }
        let (vadEvent, eventSeq) = stateLock.withLock { () -> (VADEvent, UInt64) in
            let ev = vadDetector.processLevel(level)
            // A completed decoder result can be in flight while speech resumes.
            if case .speechResumed = ev { speechStop.resume() }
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
            var releaseStatus: CommandResultCode?
            let tsSpeechGate = stateLock.withLock { hasTsSpeechGate }
            if !tsSpeechGate {
                commandExecutor.bumpHoldEpochForSpeechOnset(
                    sequence: eventSeq, awaitAcknowledgement: stateLock.withLock { hasSpeechHoldV2 },
                    monotonicMs: monoMs, onUncertainRelease: { releaseStatus = $0 }
                )
            }
            var onset: [String: JSONValue] = [
                "seq": .int(Int64(eventSeq)), "monotonic_ms": .double(monoMs),
            ]
            if let releaseStatus {
                onset["release_status"] = .string(releaseStatus == .effectUnknown ? "effect_unknown" : "release_failed")
            }
            #if SKYDIVE_VOICE_LAB
            let first = captureEndMs.map { $0 - 120 }
            stateLock.withLock { labSpeechStartMs = first }
            if let first {
                onset["lab_first_ms"] = .double(first)
                onset["lab_release_ms"] = .double(SkydiveProtocolConstants.monotonicNowMs() - first)
            }
            onset["lab_held_after"] = .int(Int64(modifierTracker.snapshotHeld().count))
            #endif
            socketClient.sendText(type: "voice.speech_onset", data: onset)
            // Keep the verified speaker state visible to the host until it sees this onset.
            stateLock.withLock { speechStop.begin(eventSeq) }
            if speechManager.isSpeaking { speechManager.clearAudio() }
            if let early = nativeTranscriber.currentPartialTranscript() { sendStopPartialIfCurrent(early) }
            if stateLock.withLock({ hasPartialStop && !speechStop.consumed && !Self.isTerminalTurnState(taskState) }) {
                nativeTranscriber.recognizeAlternateStop(sequence: eventSeq)
            }
            if !tsSpeechGate {
                cancelPendingConfirmIfAny()
            }
            DispatchQueue.main.async { [weak self] in
                self?.overlayController.leaveEditorForVoice()
            }
            if stateLock.withLock({ currentMode != .dryRun }) && PermissionsManager.cachedScreenCaptureAccess() {
                captureManager.requestWarmupFrame()
            }
        case .speculativePause(let pauseMs):
            nativeTranscriber.finishAlternateStopInput()
            var data: [String: JSONValue] = [
                "seq": .int(Int64(eventSeq)),
                "pause_ms": .double(pauseMs),
                "monotonic_ms": .double(monoMs),
            ]
            if let onset = stateLock.withLock({ speechStop.onset }) { data["onset_seq"] = .int(Int64(onset)) }
            if let partial = nativeTranscriber.currentPartialTranscript() {
                data["partial_text"] = .string(partial)
            }
            socketClient.sendText(type: "voice.speculative_pause", data: data)
        case .speechResumed:
            nativeTranscriber.cancelAlternateStop()
            socketClient.sendText(
                type: "voice.speech_resumed",
                data: [
                    "seq": .int(Int64(eventSeq)),
                    "monotonic_ms": .double(monoMs),
                ]
            )
        case .utteranceEnded(reason: "max_utterance"):
            stateLock.withLock { speechStop.end() }
            nativeTranscriber.discardOverlongUtterance()
        case .utteranceEnded, .idleReset:
            let (stillActive, mode, backgroundPID) = stateLock.withLock { () -> (Bool, SkydiveMode, pid_t?) in
                speechStop.end()
                let bgPID = currentMode == .background ? commandExecutor.currentBackgroundTarget().pid : nil
                return (isMicStreaming && !micPausedForTTS, currentMode, bgPID)
            }
            nativeTranscriber.finishCurrentUtterance(
                restartAfter: stillActive,
                idleReset: vadEvent == .idleReset,
                canSubmit: { [weak self] in
                    guard let self else { return false }
                    return self.canSubmitFinalizedNativeSpeech(
                        capturedMode: mode,
                        capturedBackgroundPID: backgroundPID
                    )
                }
            )
        case .none:
            break
        }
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
        if current.screenRecording != "granted" { _ = frameFence.recordBackground(nil, seq: 0) }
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
        let (started, captureEnabled) = stateLock.withLock { (isStarted, hostEnabled && captureEnabledFromSession) }
        if started && status.screenRecording == "granted" && captureEnabled && !captureManager.isHibernated {
            captureManager.start()
        }
        if started && status.accessibility == "granted" && !inputTap.isActiveTap {
            _ = inputTap.start()
        }
    }

    public static func resolveSubmissionTarget(
        frontmostPID: pid_t?,
        frontmostBundleID: String?,
        ownPID: pid_t = getpid(),
        ownBundleID: String? = Bundle.main.bundleIdentifier,
        fallbackPID: pid_t?,
        fallbackBundleID: String?
    ) -> (pid: pid_t?, bundleID: String?, usedFallback: Bool) {
        let isOwnApp: (pid_t?, String?) -> Bool = { pid, bundle in
            if let pid, pid == ownPID { return true }
            if let bundle, !bundle.isEmpty {
                if bundle == "com.heylinger.skydive" { return true }
                if let ownBundleID, !ownBundleID.isEmpty, bundle == ownBundleID { return true }
            }
            return false
        }
        if let frontmostPID, frontmostPID > 0, !isOwnApp(frontmostPID, frontmostBundleID) {
            return (frontmostPID, frontmostBundleID, false)
        }
        if let fallbackPID, fallbackPID > 0, !isOwnApp(fallbackPID, fallbackBundleID) {
            return (fallbackPID, fallbackBundleID, true)
        }
        if let fallbackBundleID, !fallbackBundleID.isEmpty, !isOwnApp(nil, fallbackBundleID) {
            return (nil, fallbackBundleID, true)
        }
        return (nil, nil, false)
    }

    private func submitUserText(_ text: String, source: String?) {
        guard stateLock.withLock({ hostEnabled }) else { return }
        let (mode, blocked, revision) = stateLock.withLock { (currentMode, voicePrivacy.blocked, voicePrivacy.revision) }
        if blocked {
            guard source == nil else { return }
            textPrivacyQueue.async { [weak self] in
                self?.checkTextOnlyPrivacy(submission: (text, mode, revision))
            }
            return
        }
        let rawFront = NSWorkspace.shared.frontmostApplication
        let summon = overlayController.lastSummonTarget
        let resolvedTarget = Self.resolveSubmissionTarget(
            frontmostPID: rawFront?.processIdentifier,
            frontmostBundleID: rawFront?.bundleIdentifier,
            fallbackPID: summon?.previousAppPID,
            fallbackBundleID: summon?.previousBundleID
        )
        let front: NSRunningApplication?
        if resolvedTarget.usedFallback,
           let fallbackPID = resolvedTarget.pid,
           let restored = NSRunningApplication(processIdentifier: fallbackPID),
           !restored.isTerminated {
            if case .suppressed(let reason) = evaluateFrontmostPrivacy(
                bundleID: restored.bundleIdentifier,
                localizedName: restored.localizedName
            ) {
                suppressDesktop(reason, bundle: restored.bundleIdentifier)
                return
            }
            if mode != .background && rawFront?.processIdentifier == getpid() {
                _ = restored.activate()
            }
            front = restored
        } else {
            front = rawFront
        }
        let targetBundleID: String?
        let targetPID: pid_t?
        if mode == .background && source == "voice" {
            // Voice utterances in `.background` mode stay pinned to the already-bound
            // live background target and must never silently rebind onto a newly focused
            // foreground window [WHI-2011].
            let bound = commandExecutor.currentBackgroundTarget()
            guard let boundPID = bound.pid, boundPID > 0 else {
                overlayController.showBanner("Activate the target window and try again")
                return
            }
            if micStarterOverrideForTesting == nil {
                guard let boundApp = NSRunningApplication(processIdentifier: boundPID),
                      !boundApp.isTerminated,
                      let bundle = boundApp.bundleIdentifier ?? bound.bundleID, !bundle.isEmpty,
                      case .allowed = evaluateFrontmostPrivacy(
                          bundleID: bundle,
                          localizedName: boundApp.localizedName
                      ) else {
                    overlayController.showBanner("Activate the target window and try again")
                    return
                }
                targetBundleID = bundle
            } else {
                guard let bundle = bound.bundleID, !bundle.isEmpty,
                      case .allowed = evaluateFrontmostPrivacy(bundleID: bundle, localizedName: nil) else {
                    overlayController.showBanner("Activate the target window and try again")
                    return
                }
                targetBundleID = bundle
            }
            targetPID = boundPID
        } else {
            if mode == .background && !bindFrontmost(front) {
                overlayController.showBanner("Activate the target window and try again")
                return
            }
            targetBundleID = front?.bundleIdentifier
            targetPID = (front != nil && front?.processIdentifier != getpid() && front?.bundleIdentifier != nil)
                ? front?.processIdentifier
                : nil
        }
        var data: [String: JSONValue] = [
            "text": .string(text),
            "mode": .string(mode.rawValue),
        ]
        if let source {
            data["source"] = .string(source)
        }
        if let bundle = targetBundleID {
            data["target_bundle_id"] = .string(bundle)
        }
        // Always request a fresh still frame when Screen Recording is granted so a
        // stationary screen (or recovery after SecureInput / protected app) never starves.
        if mode != .dryRun, PermissionsManager.cachedScreenCaptureAccess() || (mode == .background && source == "voice" && micStarterOverrideForTesting != nil) {
            let submitted = SkydiveProtocolConstants.monotonicNowMs()
            stateLock.withLock {
                axObservations.reset(after: submitted)
                axPendingSubmissionUntilMs = submitted + Self.pendingTextSubmissionAXWindowMs
            }
            if PermissionsManager.cachedScreenCaptureAccess() {
                wakeCaptureIfNeeded(reason: "input_text")
            }
            syncAXObserverForActivityState(frontmostPID: targetPID)
            if let pid = targetPID, pid != getpid(), targetBundleID != nil {
                data["target_pid"] = .int(Int64(pid))
                data["submitted_monotonic_ms"] = .double(submitted)
            }
            if PermissionsManager.cachedScreenCaptureAccess() {
                captureManager.setReadingLabels(false)
                captureManager.requestPostActionFrame(after: submitted)
            }
        }
        guard stateLock.withLock({ hostEnabled }) else { return }
        overlayController.beginFollowUp()
        socketClient.sendText(type: "input.text", data: data)
        if source == nil { rememberTextInputIfIdle() }
    }

    private var mayPresentReply: Bool {
        stateLock.withLock {
            hostEnabled && (!voicePrivacy.blocked || (!voicePrivacy.awaitingUnlock && voicePrivacy.textOnlySurface != nil))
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
            let update = CapsuleStateTransitionDebouncer.Snapshot(
                state: BuddyState(rawValue: rawState) ?? .idle,
                label: envelope.data["label"]?.stringValue ?? rawState.capitalized,
                detail: envelope.data["detail"]?.stringValue
            )
            let state = update.taskState
            var stateChanged = false
            let shouldApply = stateLock.withLock { () -> Bool in
                // A queued pause can arrive arbitrarily late after a local stop.
                // Only a new active state makes a remote pause meaningful again.
                if update.state == .paused && stoppedByKillswitch { return false }
                if !Self.isTerminalTurnState(state) && state != .paused {
                    stoppedByKillswitch = false
                }
                axPendingSubmissionUntilMs = 0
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
                let baseSessionMode = interruptionLock.withLock { () -> SkydiveMode in
                    let (modeNow, sessionBase, hasHID, shouldDrive) = stateLock.withLock {
                        () -> (SkydiveMode, SkydiveMode, Bool, Bool) in
                        if Self.isTerminalTurnState(state) || state == .paused {
                            turnHasPhysicalHID = false
                        }
                        if Self.isTerminalTurnState(state) {
                            let prev = currentMode
                            currentMode = sessionMode
                            return (prev, sessionMode, false, false)
                        }
                        let drive = currentMode == .drive && turnHasPhysicalHID &&
                            !voicePrivacy.blocked && (state == .thinking || state == .working)
                        return (currentMode, sessionMode, turnHasPhysicalHID, drive)
                    }
                    if Self.isTerminalTurnState(state) || state == .paused {
                        takeover.cancel()
                        if Self.isTerminalTurnState(state) && modeNow == .drive && modifierTracker.snapshotHeld().isEmpty {
                            inputTap.finishDrivingPointer()
                        }
                        setDrivingTurnActive(false)
                    } else if shouldDrive && hasHID {
                        setDrivingTurnActive(true)
                    }
                    return sessionBase
                }
                if stateChanged && (state == .thinking || state == .working) {
                    captureManager.alignWithFrontmostWindowIfUnpeeked()
                }
                let visible = update.forDisplay(allowText: mayPresentReply)
                // Preserve `.listening` HUD when Host resets an orphan working label to `.idle`
                // while `.native` dictation is still actively streaming (never suppressing
                // terminal `.paused` snapshots such as `stagnant_ui_loop`) [WHI-2025].
                if visible.state == .idle,
                   stateLock.withLock({ isMicStreaming && voiceSttMode == .native }) {
                    overlayController.updateState(.listening, label: "Listening…", detail: nil)
                } else {
                    overlayController.updateState(visible.state, label: visible.label, detail: visible.detail)
                }
                // The control peer already knows its own label. Publish changes
                // to the independent host observer without echoing the label.
                if stateChanged {
                    emitLauncherState(reportToControl: false)
                    syncAXObserverForActivityState()
                }
                if Self.isTerminalTurnState(state) {
                    inputTap.setMode(baseSessionMode)
                    overlayController.updateMode(baseSessionMode)
                    releaseHeldInputsAtTurnBoundary()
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
                // An audio flush for this exact onset must not invalidate its
                // warm-up image. A confirmation's turn.cancel is still strict.
                let seq = envelope.data["cleared_before_seq"]?.intValue.flatMap { UInt64(exactly: $0) }
                let speechFlush = clearReason == "user_barge_in" && seq.map(commandExecutor.awaitsSpeechReply) == true
                if clearReason == "escape" || clearReason == "stop" {
                    overlayController.hideReplyBubble()
                    overlayController.hideUserCaption()
                }
                cancelActiveExecutionFromHost(recordInputBoundary: !speechFlush,
                                              pauseForSpeech: clearReason == "user_barge_in")
            }

        case "turn.cancel":
            axBuilder.forceNextKeyframe()
            // ControlSocketClient consumes frames serially. Queued work has
            // the old generation. A replacement turn may reuse a newer frame
            // taken before the host sent its cancellation.
            let reason = envelope.data["reason"]?.stringValue
            let replacing = reason == "superseded_by_new_turn" || reason == "voice_correction"
            let cancelID = envelope.data["cancel_id"]?.stringValue
            if cancelID != nil {
                stateLock.withLock {
                    actuatorLease.revokeCurrentTurn()
                    pointerLeaseEpoch = nil
                }
                captureManager.setDisplayLock(locked: false, displayID: nil)
            }
            overlayController.hideReplyBubble()
            cancelActiveExecutionFromHost(recordInputBoundary: !replacing || cancelID != nil, cancelID: cancelID,
                                          verifyNeutral: envelope.data["verify_neutral"] == .bool(true))

        case "computer.hold":
            guard let held = envelope.data["held"]?.boolValue,
                  let rawEpoch = envelope.data["hold_epoch"]?.intValue, rawEpoch >= 0 else { return }
            let seq = envelope.data["speech_seq"]?.intValue.flatMap { UInt64(exactly: $0) }
            guard envelope.data["speech_seq"] == nil || seq != nil else { return }
            guard commandExecutor.receiveSpeechHold(epoch: UInt64(rawEpoch), held: held, sequence: seq) else { return }
            if held {
                cancelActiveExecutionFromHost(recordInputBoundary: false, pauseForSpeech: true)
            } else {
                if let id = takeover.resumeAfterSpeech(at: SkydiveProtocolConstants.monotonicNowMs()) {
                    requestResumeFrame(id)
                }
                if stateLock.withLock({ currentMode != .dryRun }) && PermissionsManager.cachedScreenCaptureAccess() {
                    captureManager.requestWarmupFrame()
                }
            }

        case "mic.control":
            handleMicControl(envelope.data)

        case "session.lease":
            handleSessionLease(envelope.data)

        case "ui.excluded_windows":
            guard stateLock.withLock({ sessionId != nil }),
                  let config = Self.parseExclusions(envelope.data["window_ids"], epoch: envelope.data["exclusion_epoch"])
            else { return }
            captureManager.setExcludedWindowIDs(config.ids, exclusionEpoch: config.epoch)

        case "capture.power":
            handleCapturePower(envelope.data)

        case "computer.safety.started":
            guard stateLock.withLock({ hostEnabled }) else { return }
            if let check = envelope.data["check_id"]?.stringValue ?? envelope.data["cmd_id"]?.stringValue {
                overlayController.startSafetyCheck(check)
            }

        case "computer.safety.finished":
            let outcome = envelope.data["outcome"]?.stringValue
            if outcome != "allowed", let check = envelope.data["check_id"]?.stringValue,
               let result = commandExecutor.guardian.cancel(checkID: check) {
                overlayController.cancelPendingConfirm(id: result.request.confirmId)
            }
            if let check = envelope.data["check_id"]?.stringValue ?? envelope.data["cmd_id"]?.stringValue {
                overlayController.finishSafetyCheck(check, outcome: outcome ?? "unavailable",
                    reason: envelope.data["explanation"]?.stringValue ?? "")
            }

        case "confirm.request":
            handleConfirmRequest(envelope.data)

        case "user.caption":
            guard stateLock.withLock({ hostEnabled }) else { return }
            let text = envelope.data["text"]?.stringValue ?? ""
            let isFinal = envelope.data["is_final"]?.boolValue ?? true
            let source = envelope.data["source"]?.stringValue ?? "voice"
            if text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                overlayController.hideUserCaption()
            } else {
                overlayController.showUserCaption(text, isFinal: isFinal, source: source)
            }

        case "say":
            guard mayPresentReply else { return }
            let text = envelope.data["text"]?.stringValue ?? ""
            let speak = envelope.data["speak"]?.boolValue ?? true
            if !text.isEmpty {
                // Keep the 42pt capsule uncluttered; display conversational replies outside in the Reply Bubble.
                overlayController.showReplyBubble(text, isError: false)
                if speak {
                    speechManager.speak(text, listening: micCapture.state == .listening)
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
            guard stateLock.withLock({
                guard hostEnabled || !visible else { return false }
                isVisible = visible
                return true
            }) else { return }
            if !visible {
                nativeTranscriber.cancelPendingRelease()
                cancelPendingConfirmIfAny()
                stopMicIfNeeded(commit: false)
            }
            let openComposer = envelope.data["open_composer"]?.boolValue ?? false
            let anchor = envelope.data["anchor"].flatMap { decodeJSONValue($0, as: SkydiveAnchor.self) }
            if visible {
                wakeCaptureIfNeeded(reason: "ui_visibility")
                if stateLock.withLock({ currentMode != .dryRun }) && PermissionsManager.cachedScreenCaptureAccess() {
                    captureManager.requestWarmupFrame()
                }
            }
            let focus = envelope.data["focus_composer"]?.boolValue ?? true
            overlayController.setVisibility(visible: visible, openComposer: openComposer, anchor: anchor, focusComposer: focus)
            syncAXObserverForActivityState()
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
                        case "sendSystemAudio", "skydive.sendSystemAudio":
                            let enabled = (valStr.lowercased() == "true" || valStr == "1")
                            captureManager.setCapturesSystemAudio(enabled)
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
            if perm != .microphone && (action == .prompt || action == .openSettings) {
                DispatchQueue.main.async { [weak self] in
                    self?.showGuide(automatic: false, permissionsOnly: true)
                    self?.guideController?.watchPermission(perm)
                }
            }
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
        let previous = commandExecutor.currentBackgroundTarget().pid
        if previous != app.processIdentifier {
            if previous != nil {
                commandExecutor.recordInterruption()
                axPrivacy.reset()
                axBuilder.clearTables()
            }
            retireSpeechForTargetChange()
        }
        commandExecutor.setBoundTarget(bundleID: bundle, pid: app.processIdentifier)
        captureManager.setCaptureTarget(mode: .background, bundleID: bundle, pid: app.processIdentifier)
        return true
    }

    private func handleSessionCreated(_ data: [String: JSONValue]) {
        cancelPendingConfirmIfAny()
        guard let config = Self.parseExclusions(data["excluded_window_ids"] ?? .array([]), epoch: data["exclusion_epoch"]) else {
            stateLock.withLock { resetSessionLocked() }
            cancelActiveExecutionFromHost()
            captureManager.stop()
            return
        }
        let enabled = data["enabled"] == nil || data["enabled"]?.boolValue == true
        let resumed = setHostEnabled(enabled)
        let sid = data["session_id"]?.stringValue ?? UUID().uuidString
        let capabilities = data["negotiated_capabilities"]?.arrayValue ?? data["capabilities"]?.arrayValue
        let hostReservation = data["host_mic_reservation_id"]?.stringValue
        let (changed, newSession) = stateLock.withLock { () -> (Bool, Bool) in
            let isNewSession = sessionId != sid
            if isNewSession {
                micSuspendedByPrivacy = false
                micSuspendedManual = false
            }
            hostMicrophone.configure(owner: hostReservation)
            let wasLeased = actuatorLease.snapshot != nil
            actuatorLease.configure(sessionId: data["session_id"]?.stringValue, capabilities: capabilities)
            let replacing = (sessionId != nil && sessionId != sid) || (wasLeased && actuatorLease.snapshot == nil)
            if replacing { pointerLeaseEpoch = nil }
            return (replacing, isNewSession)
        }
        if changed {
            captureManager.setDisplayLock(locked: false, displayID: nil)
            cancelActiveExecutionFromHost()
        }
        if newSession {
            commandExecutor.resetHostSpeechHold()
            stopMicIfNeeded(commit: false)
        }
        captureManager.setExcludedWindowIDs(config.ids, exclusionEpoch: config.epoch, newSession: newSession)
        if hostReservation != nil { stopMicIfNeeded(commit: false) }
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

        axPrivacy.reset()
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
        if !enabled || mode != .background || targetBundle?.isEmpty == false ||
            !bindFrontmost(NSWorkspace.shared.frontmostApplication) {
            captureManager.setCaptureTarget(mode: mode, bundleID: targetBundle, pid: nil)
        }
        captureManager.forceNextKeyframe()
        let initialVisible = enabled && (data["visible"]?.boolValue ?? (anchor != nil))
        stateLock.withLock {
            sessionId = sid
            // Explicit opt-in by both peers. Old session.start payloads may
            // include a list of all host features without a negotiation.
            supportsAXDemand = data["negotiated_capabilities"]?.arrayValue?.contains(.string("ax_on_demand_v1")) == true
            supportsAXRevision = capabilities?.contains(.string("ax_revision_v1")) == true
            supportsAXUnchanged = capabilities?.contains(.string("ax.unchanged_v1")) == true
            hasSpeechHoldV2 = capabilities?.contains(.string("speech_hold_v2")) == true
            hasTsSpeechGate = capabilities?.contains(.string("speech_gate_ts_v1")) == true
            hasPartialStop = capabilities?.contains(.string("voice.partial_stop_v1")) == true
            speechStop = SpeechStopWindow()
            hasGuardianBinding = capabilities?.contains(.string("safety_guardian_v1")) == true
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
        syncAXObserverForActivityState()
        if stateLock.withLock({ isStarted }) {
            let bundle = NSWorkspace.shared.frontmostApplication?.bundleIdentifier
            if case .suppressed(let reason) = privacyPolicy.evaluate(frontmostBundleID: bundle) {
                invalidateObservation(reason: reason.rawValue)
            } else if stateLock.withLock({ voicePrivacy.blocked }) {
                // Reconnect: a new host must learn the restriction before the exception.
                invalidateObservation(reason: "secure_input")
            }
        }
        if resumed { wakeCaptureIfNeeded(reason: "host_enabled") }
        activateCapabilitiesForGrantedPermissions(permissionsManager.currentStatus())
        emitLauncherState()
    }

    static func parseExcludedWindowIDs(_ raw: JSONValue?) -> Set<CGWindowID>? {
        guard let arr = raw?.arrayValue else { return nil }
        var out: Set<CGWindowID> = []
        for elem in arr {
            guard let num = elem.intValue, num > 0, let id = CGWindowID(exactly: num) else { return nil }
            out.insert(id)
        }
        return out
    }

    static func parseExclusions(_ raw: JSONValue?, epoch: JSONValue?) -> CaptureWindowExclusions? {
        guard let ids = parseExcludedWindowIDs(raw) else { return nil }
        guard let epoch else { return .init(ids: ids, epoch: nil) }
        guard let value = epoch.intValue, (0...9_007_199_254_740_991).contains(value) else { return nil }
        return .init(ids: ids, epoch: Int64(value))
    }

    private func handleSessionLease(_ data: [String: JSONValue]) {
        guard let grant = decodeDictionary(data, as: ActuatorLeaseSnapshot.self) else { return }
        leaseTransitionLock.lock()
        defer { leaseTransitionLock.unlock() }
        let now = Date().timeIntervalSince1970 * 1000
        let update = stateLock.withLock { () -> (accepted: Bool, retired: Int64?) in
            let old = actuatorLease.snapshot
            guard actuatorLease.accept(grant, nowMs: now, enabled: hostEnabled) else { return (false, nil) }
            return (true, old?.owner == "skydive" && old?.epoch != grant.epoch ? old?.epoch : nil)
        }
        guard update.accepted else { return }
        if let retired = update.retired { retireLease(epoch: retired) }
        guard grant.owner == "skydive" else {
            captureManager.setDisplayLock(locked: false, displayID: nil)
            return
        }
        if let lockDisplay = grant.lockDisplay {
            captureManager.setDisplayLock(
                locked: lockDisplay,
                displayID: lockDisplay ? grant.lockedDisplayId : nil
            )
        }
        scheduleLeaseExpiry(grant)
    }

    private func retireLease(epoch: Int64) {
        let acting = stateLock.withLock {
            if pointerLeaseEpoch == epoch { pointerLeaseEpoch = nil }
            return activeCommandLeaseEpoch == epoch
        }
        captureManager.setDisplayLock(locked: false, displayID: nil)
        cancelPendingConfirmIfAny()
        // An idle lease expiring between ordinary turns must not advance
        // the interruption boundary past the next turn's fresh observation.
        if acting || !modifierTracker.snapshotHeld().isEmpty { cancelActiveExecutionFromHost() }
    }

    private func scheduleLeaseExpiry(_ grant: ActuatorLeaseSnapshot) {
        let remaining = grant.expiresAtMs / 1000 - Date().timeIntervalSince1970
        let delay = max(0, min(remaining, 86_400))
        DispatchQueue.global(qos: .userInitiated).asyncAfter(deadline: .now() + delay) { [weak self] in
            guard let self else { return }
            self.leaseTransitionLock.lock()
            defer { self.leaseTransitionLock.unlock() }
            guard self.stateLock.withLock({ self.actuatorLease.snapshot == grant }) else { return }
            guard Date().timeIntervalSince1970 * 1000 >= grant.expiresAtMs else {
                self.scheduleLeaseExpiry(grant)
                return
            }
            self.retireLease(epoch: grant.epoch)
        }
    }

    func currentActuatorLeaseStateForTesting() -> (owner: String?, epoch: Int64) {
        stateLock.withLock { (actuatorLease.snapshot?.owner, actuatorLease.snapshot?.epoch ?? 0) }
    }

    private func invalidateSpeechFocusLocked() {
        speechFocusEpoch &+= 1
        speechFocus = nil
    }

    private func speechTargetMatches(_ payload: ComputerCommandsPayload) -> Bool {
        guard let seq = payload.inputSpeechSeq else { return true }
        guard payload.mode == .drive, let pid = payload.inputCapturePID, pid > 1,
              NSWorkspace.shared.frontmostApplication?.processIdentifier == pid,
              let original = stateLock.withLock({ speechFocus }),
              original.matches(sequence: seq, live: axBuilder.focusedControl(pid: pid)?.target,
                               equal: { CFEqual($0, $1) }) else { return false }
        return stateLock.withLock {
            guard speechFocus?.sequence == seq, !voicePrivacy.blocked else { return false }
            invalidateSpeechFocusLocked()
            return true
        }
    }

    private func handleComputerCommands(_ data: [String: JSONValue], correlationId: String? = nil) {
        let received = SkydiveProtocolConstants.monotonicNowMs()
        guard let payload = decodeDictionary(data, as: ComputerCommandsPayload.self) else {
            return
        }
        let disabled = stateLock.withLock { !hostEnabled && !payload.isCleanupOnly }
        if !disabled && !payload.isCleanupOnly {
            wakeCaptureIfNeeded(reason: "computer_commands")
        }

        // Only session and settings events can escalate execution mode or change
        // the capture target; a per-turn guide downgrade from drive/background is
        // permitted and restored on turn completion or cancellation.
        let modeAllowed: Bool = stateLock.withLock {
            if payload.isHeldInputCleanup { return true }
            guard !disabled, hostEnabled || payload.isCleanupOnly else { return false }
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
        let (originalSession, initialFailure) = stateLock.withLock {
            pendingCommands += 1
            return (sessionId, actuatorLease.failure(payload, nowMs: Date().timeIntervalSince1970 * 1000))
        }
        commandQueue.async { [weak self] in
            guard let self else { return }
            let started = SkydiveProtocolConstants.monotonicNowMs()
            let effectiveLeaseEpoch = payload.leaseEpoch
            let (modeStillAllowed, leaseFailure, nowDisabled) = self.stateLock.withLock {
                self.activeCommandId = payload.cmdId
                self.activeCommandCorrelationId = correlationId
                self.activeCommandLeaseEpoch = effectiveLeaseEpoch
                let allowed = payload.isHeldInputCleanup || (
                    (!self.voicePrivacy.blocked || payload.isCleanupOnly || payload.mode == .dryRun) &&
                    (self.currentMode == payload.mode || payload.mode == .dryRun ||
                     (payload.mode == .guide && (self.sessionMode == .drive || self.sessionMode == .background)))
                )
                return (allowed && self.sessionId == originalSession,
                        initialFailure ?? self.actuatorLease.failure(payload, nowMs: Date().timeIntervalSince1970 * 1000),
                        !self.hostEnabled && !payload.isCleanupOnly)
            }
            var verification = payload.needsPostActionFrame ? self.captureManager.actionBaseline(cmdID: payload.cmdId) : nil
            defer { self.axObserverMonitor.setActionTargetElement(nil) }
            var waiter: ActionReceiptWaiter?
            var probe: AXControlProbe?
            var newlyArmedPhysicalHID = false
            let outcome: CommandExecutionOutcome
            let requiresActuator = payload.requiresActuator
            if disabled || nowDisabled {
                outcome = CommandExecutionOutcome(ok: false, error: "disabled", status: .skipped, code: .cancelled)
            } else if overlapsReview {
                outcome = CommandExecutionOutcome(ok: false, error: "review_in_progress", status: .skipped)
            } else if let failure = leaseFailure {
                outcome = CommandExecutionOutcome(ok: false, error: failure.rawValue, nackReason: failure.rawValue,
                    status: .skipped, code: failure, heldModifiers: self.modifierTracker.snapshotAIHeldModifiers())
            } else if !modeAllowed || !modeStillAllowed ||
                        self.commandExecutor.currentCancellationGeneration() != enqueueGen {
                outcome = CommandExecutionOutcome(ok: false, error: "cancelled", status: .skipped,
                    code: .cancelled, heldModifiers: self.modifierTracker.snapshotAIHeldModifiers())
            } else if (!payload.isCleanupOnly && payload.mode != .dryRun && self.captureManager.requiresFreshFrame) ||
                        !self.speechTargetMatches(payload) {
                outcome = CommandExecutionOutcome(ok: false, error: "stale_context", status: .skipped, code: .staleContext)
            } else if requiresActuator && !self.modifierTracker.beginActuation() {
                outcome = CommandExecutionOutcome(ok: false, error: "lease_preempted", nackReason: "lease_preempted",
                    status: .skipped, code: .leasePreempted, heldModifiers: self.modifierTracker.snapshotAIHeldModifiers())
            } else {
                defer { if requiresActuator { self.modifierTracker.endActuation() } }
                if payload.mode == .drive, payload.cmds.count == 1, let command = payload.cmds.first,
                   command.element == nil, command.verb == "click" || command.verb == "scroll",
                   let pid = verification?.pid, payload.inputCapturePID.map({ $0 == pid }) ?? true,
                   self.stateLock.withLock({ self.axDemandLocked.active && !self.voicePrivacy.blocked }),
                   !IsSecureEventInputEnabled(), !PrivacyPolicy.desktopUnavailable(),
                   NSWorkspace.shared.frontmostApplication?.processIdentifier == pid {
                    self.axActivity.record { $0.localChecks += 1 }
                    probe = AXControlProbe.arm(command, pid: pid, builder: self.axBuilder)
                }
                // Arm before dispatch to retain synchronous AX changes. Key
                // holds, live previews and label clicks have separate pacing.
                if let command = payload.settlingCommand, command.verb != "open", let baseline = verification {
                    let target = command.element.flatMap {
                        self.axBuilder.actionObservation(for: $0, expectedPID: payload.inputCapturePID ?? baseline.pid,
                            checkWeb: ["click", "double", "select", "press"].contains(command.verb))
                    }
                    let web = target?.web
                    // Only an explicit, verified web press changes the previous
                    // press pacing. Game keys and native shortcuts never wait.
                    if command.verb != "press" || web != nil {
                        let arm = PreArmedActionSettler(
                            cmdId: payload.cmdId, cancelGeneration: enqueueGen,
                            preActionFrameSeq: baseline.seq, baselineGrid: baseline.grid,
                            targetPID: target?.pid ?? payload.inputCapturePID ?? self.axObserverMonitor.currentObservedPID(),
                            armedAtMs: SkydiveProtocolConstants.monotonicNowMs(),
                            timeoutMs: ActionSettlerStateMachine.recommendedTimeoutMs(verb: command.verb, isWebArea: web != nil))
                        waiter = ActionReceiptWaiter(frameGen: payload.frameGen, settler: arm, web: web)
                        self.axObserverMonitor.setActionTargetElement(target?.element ?? probe?.target)
                        self.stateLock.withLock { self.activeSettler = waiter }
                    }
                }
                if payload.mode == .drive && requiresActuator {
                    self.stateLock.withLock { self.pointerLeaseEpoch = effectiveLeaseEpoch }
                    self.inputTap.beginDrivingAction()
                    self.overlayController.releaseSubmittedEditorForAction()
                }
                if payload.usesPhysicalHID && !payload.isHeldInputCleanup {
                    newlyArmedPhysicalHID = self.markPhysicalHIDStartedForActiveTurn(expectedGeneration: enqueueGen)
                }
                outcome = self.commandExecutor.execute(payload: payload, turnGeneration: enqueueGen) { [weak self] in
                    guard let self else { return false }
                    guard requiresActuator else { return true }
                    guard self.modifierTracker.ownsActuator() else { return false }
                    return self.stateLock.withLock {
                        self.hostEnabled && self.sessionId == originalSession && self.currentMode == payload.mode &&
                        !self.voicePrivacy.blocked &&
                        self.actuatorLease.failure(epoch: effectiveLeaseEpoch, nowMs: Date().timeIntervalSince1970 * 1000) == nil
                    }
                }
                if outcome.ok { waiter?.completed(at: outcome.completedMonotonicMs) }
                if payload.mode == .drive, outcome.ok, !payload.isHeldInputCleanup,
                   let verb = payload.cmds.last?.verb,
                   ["drag", "scroll", "click", "double", "release", "press", "hold"].contains(verb),
                   self.modifierTracker.snapshotHeld().isEmpty {
                    self.inputTap.returnPointerAfterAction()
                }
            }
            if payload.consumesPage(outcome) {
                self.stateLock.withLock { self.activePage = nil }
            }
            // Keep monitoring while the planner waits for a receipt, a new
            // frame or the next model chunk after physical HID actuation has begun.
            // Serialized with interruptionLock so takeover/terminal races cannot leak
            // turnHasPhysicalHID into a subsequent turn, and skipped stale commands
            // that never actuated do not leave pre-HID turns armed [WHI-2025].
            self.interruptionLock.withLock {
                let keepDriving = self.stateLock.withLock { () -> Bool in
                    if newlyArmedPhysicalHID && !outcome.ok && outcome.code == .staleContext {
                        self.turnHasPhysicalHID = false
                    }
                    let active = self.currentMode == .drive && self.turnHasPhysicalHID &&
                        !self.voicePrivacy.blocked &&
                        (self.currentState == .thinking || self.currentState == .working)
                    if !active {
                        self.turnHasPhysicalHID = false
                    }
                    return active
                }
                if !keepDriving {
                    self.setDrivingTurnActive(false)
                }
            }

            // A stale frame belongs to this command. Its keyed result below must
            // not interrupt a newer turn through an unscoped input event.
            if let nack = outcome.nackReason, nack != "stale_display_frame" {
                if nack == "protected_app" || nack == "secure_input" { self.suppressMicForPrivacy() }
                let nackMonoMs = SkydiveProtocolConstants.monotonicNowMs()
                let nackNtpMs = SkydiveProtocolConstants.ntpNowMs()
                // A delayed stale command cannot release a newer owner's holds.
                let released = leaseFailure == nil ? self.modifierTracker.releaseIfPermitted() : []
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
            var verifiedOpen = false
            if payload.needsPostActionFrame && (outcome.ok || outcome.code == .staleContext) &&
                self.commandExecutor.currentCancellationGeneration() == enqueueGen {
                let readNext = outcome.ok && payload.mode == .drive && payload.cmds.count == 1 &&
                    payload.cmds.first?.verb == "click" && payload.cmds.first?.readLabelsAfter == true
                if !readNext { self.captureManager.setReadingLabels(false) }
                if outcome.ok && payload.mode == .drive, let markerPt = outcome.lastPointerPoint {
                    self.captureManager.recordPendingPointerMarker(
                        globalPoint: markerPt,
                        recordedAtMs: outcome.completedMonotonicMs
                    )
                }

                self.stateLock.withLock { self.axObservations.didAct(at: outcome.completedMonotonicMs) }
                let opened = WorkspaceOpenTarget(payload: payload, outcome: outcome)
                if let opened, let baseline = verification {
                    waiter = opened.waiter(baseline: baseline, generation: enqueueGen)
                    if waiter != nil { verification?.requiredOpenWindow = opened.windowID }
                    self.stateLock.withLock {
                        self.activeOpen = opened
                        self.activeSettler = waiter
                    }
                }
                self.captureManager.requestPostActionFrame(
                    after: outcome.completedMonotonicMs,
                    readingFrom: readNext ? payload.frameSeq : nil, owner: opened?.pid ?? payload.inputCapturePID,
                    verification: verification
                )
                if outcome.ok && (waiter != nil || probe != nil) {
                    var post = outcome.postState ?? CommandPostState()
                    if let waiter { post = waiter.enrich(outcome.postState, decision: waiter.wait()) }
                    if let probe, self.commandExecutor.currentCancellationGeneration() == enqueueGen,
                       self.stateLock.withLock({ self.sessionId == originalSession && !self.voicePrivacy.blocked }),
                       NSWorkspace.shared.frontmostApplication?.processIdentifier == verification?.pid,
                       !PrivacyPolicy.desktopUnavailable(), probe.changed() == true {
                        self.axActivity.record { $0.localChanges += 1 }
                        post.valueChanged = true
                    }
                    if let seq = post.settledFrameSeq.flatMap(UInt32.init(exactly:)) {
                        switch self.socketClient.resolveOrPinSettledVideoFrame(seq: seq) {
                        case .alreadyTransmitted, .promoted: break
                        case .unavailable, .substituted:
                            // A fresher image has never met this action's stability test.
                            post.settledFrameSeq = nil
                            post.settleReason = nil
                            post.settleMs = nil
                        }
                    }
                    if !post.isEmpty { resultObj["post_state"] = .object(post.toJSONObject()) }
                    if let opened, let seq = post.settledFrameSeq, seq > payload.frameSeq {
                        verifiedOpen = self.commandExecutor.openStillVerified(opened) &&
                            self.commandExecutor.currentCancellationGeneration() == enqueueGen
                    }
                    if let opened {
                        // Arm document rechecks before the stream resumes. An
                        // ordinary frame may be sent ahead of the receipt.
                        if verifiedOpen, opened.pageCommand != nil {
                            self.stateLock.withLock { self.activePage = opened }
                        }
                        let bound = self.captureManager.finishOpenVerification(payload.cmdId)
                        if !bound { self.stateLock.withLock { self.activePage = nil } }
                        verifiedOpen = verifiedOpen && bound
                    }
                }
            }
            if outcome.ok, payload.mode == .drive, outcome.observed["via"] == "workspace", !verifiedOpen {
                resultObj["ok"] = .bool(false)
                resultObj["status"] = .string(CommandResultStatus.error.rawValue)
                resultObj["code"] = .string(CommandResultCode.effectUnknown.rawValue)
                resultObj["error"] = .string(CommandResultCode.effectUnknown.rawValue)
                resultObj.removeValue(forKey: "observed")
                resultObj.removeValue(forKey: "post_state")
            }
            let callbacks = self.interruptionLock.withLock { () -> [@Sendable () -> Void] in
                self.socketClient.sendText(type: "computer.command.results", data: resultObj, correlationId: correlationId)
                return self.stateLock.withLock {
                    self.activeSettler = nil
                    self.activeOpen = nil
                    self.activeCommandId = nil
                    self.activeCommandCorrelationId = nil
                    self.activeCommandLeaseEpoch = nil
                    self.pendingCommands -= 1
                    guard self.pendingCommands == 0 else { return [] }
                    let pending = self.commandDrainCallbacks
                    self.commandDrainCallbacks.removeAll()
                    return pending
                }
            }
            for callback in callbacks { callback() }
        }
    }

    private func interruptAndNotify(
        reason: String, scope: InputNackScope = .all,
        mono: Double = SkydiveProtocolConstants.monotonicNowMs(),
        ntp: Double = SkydiveProtocolConstants.ntpNowMs(),
        revision: Int64? = nil
    ) {
        captureManager.clearPendingPointerMarker()
        interruptionLock.withLock {
            commandExecutor.recordInterruption(monotonicMs: mono, ntpMs: ntp)
            let (corrCmdId, corrId, epoch) = cancelSettlerAndCorrelation()
            stateLock.withLock { turnHasPhysicalHID = false }
            setDrivingTurnActive(false)
            let released = modifierTracker.releaseIfPermitted()
            var nack: [String: JSONValue] = [
                "reason": .string(reason),
                "held_released": .array(released.map { .string($0) }),
                "scope": .string(scope.rawValue),
                "interrupt_monotonic_ms": .double(mono),
                "interrupt_ntp_ms": .double(ntp),
            ]
            if let revision { nack["interruption_revision"] = .int(revision) }
            if let corrCmdId { nack["cmd_id"] = .string(corrCmdId) }
            if let corrId { nack["correlation_id"] = .string(corrId) }
            if let epoch { nack["lease_epoch"] = .int(epoch) }
            socketClient.sendText(type: "computer.input.nack", data: nack, correlationId: corrId)
        }
    }

    private func invalidateObservation(reason: String) {
        socketClient.invalidateQueuedCapture()
        if reason == "secure_input" || reason == "protected_app" { suppressMicForPrivacy() }
        stateLock.withLock { axObservations.reset() }
        interruptAndNotify(reason: reason)
        axPrivacy.reset()
        axBuilder.clearTables()
        cancelPendingConfirmIfAny()
    }

    private func updateVideoPause(_ reason: ComposerCaptureGate.Reason, active: Bool) {
        guard captureManager.setComposerPause(reason, active: active) else { return }
        stateLock.withLock { axObservations.reset() }
        axPrivacy.reset()
        axBuilder.clearTables()
        if !captureManager.composerPaused {
            axBuilder.forceNextKeyframe()
            captureManager.requestWarmupFrame()
        }
    }

    /// Coverage is a prerequisite of every drive image, including warmup,
    /// independent of turn state or whether a microphone is streaming.
    func captureRedaction(pid: pid_t?, access: AXWindowAccess,
                          use: ScreenCaptureManager.RedactionUse) -> ScreenCaptureManager.Redaction? {
        let policy = stateLock.withLock { (axDemandLocked.active, voicePrivacy.revision) }
        guard policy.0 else {
            // Legacy modes can use secondary images while unblocked, but only
            // a fresh ordinary sample may cross a privacy barrier.
            let valid: @Sendable () -> Bool = { [weak self] in
                guard let self else { return false }
                return self.stateLock.withLock {
                    !self.axDemandLocked.active && self.voicePrivacy.revision == policy.1 &&
                        (!self.voicePrivacy.blocked || self.voicePrivacy.allowsRedaction(use))
                }
            }
            guard valid() else { return nil }
            return .init(fields: axBuilder.visibleSecureRects(), valid: valid)
        }
        let trusted = AXIsProcessTrusted()
        if axPrivacy.permissionChanged(trusted: trusted) {
            DispatchQueue.main.async { [weak self] in
                guard let self else { return }
                self.socketClient.sendText(type: "permissions.status",
                    data: self.permissionsManager.currentStatus().toJSONObject())
            }
        }
        guard trusted, let pid, pid != getpid(), access.allowsProcess(pid),
              !IsSecureEventInputEnabled() else { return nil }
        let context = stateLock.withLock { (sessionId, voicePrivacy.revision, voicePrivacy.blocked) }
        guard let session = context.0 else { return nil }
        // A muted session has no microphone callback to lift suppression.
        // Let a new ordinary frame obtain its mask, without lifting the barrier.
        let allowed: @Sendable () -> Bool = { [weak self] in
            guard let self, self.stateLock.withLock({
                self.hostEnabled && self.isStarted && self.sessionId == session &&
                self.axDemandLocked.active && self.voicePrivacy.revision == context.1 &&
                self.voicePrivacy.allowsRedaction(use)
            }) else { return false }
            if !context.2 { return true }
            guard let front = NSWorkspace.shared.frontmostApplication,
                  front.processIdentifier == pid, front.isActive, !front.isTerminated,
                  PermissionsManager.cachedScreenCaptureAccess() else { return false }
            return self.evaluateFrontmostPrivacy(bundleID: front.bundleIdentifier,
                                                localizedName: front.localizedName) == .allowed
        }
        guard allowed() else { return nil }
        let complete = axObserverMonitor.privacyCoverageComplete(for: pid)
        switch axPrivacy.lookup(pid: pid, access: access, complete: complete) {
        case .pending: return nil
        case .ready(let snapshot):
            return .init(fields: snapshot.rectangles, valid: { [weak self] in
                guard let self, AXIsProcessTrusted(), !IsSecureEventInputEnabled(),
                      allowed(), NSWorkspace.shared.frontmostApplication?.processIdentifier == pid else { return false }
                return self.axPrivacy.valid(snapshot, access: self.captureManager.currentWindowAccess)
            })
        case .start(let ticket):
            // Coalesce notifications before the first IPC. Never hold a capture
            // buffer while waiting, and always re-sample pixels after discovery.
            axQueue.asyncAfter(deadline: .now() + .milliseconds(16)) { [weak self] in
                guard let self else { return }
                let current = {
                    self.axPrivacy.isCurrent(ticket) &&
                    self.captureManager.currentWindowAccess == access && allowed()
                }
                var fields: [CGRect]?
                if current(), AXIsProcessTrusted(), !IsSecureEventInputEnabled(),
                   NSWorkspace.shared.frontmostApplication?.processIdentifier == pid {
                    self.axActivity.record { $0.privacyPasses += 1 }
                    fields = self.axBuilder.discoverSecureRects(pid: pid, access: access, current: current)
                }
                let retry = self.axPrivacy.finish(ticket, rectangles: fields,
                    complete: complete && self.axObserverMonitor.privacyCoverageComplete(for: pid))
                if retry && self.stateLock.withLock({ self.isStarted && self.axDemandLocked.active }) {
                    self.captureManager.requestWarmupFrame()
                }
            }
            return nil
        }
    }

    private func shouldObserveAXLocked(nowMs: Double = SkydiveProtocolConstants.monotonicNowMs()) -> Bool {
        guard hostEnabled, isStarted, !voicePrivacy.blocked else { return false }
        let activeTurn = !Self.isTerminalTurnState(taskState) && taskState != .listening && taskState != .paused
        return activeTurn || isMicStreaming || axPendingSubmissionUntilMs > nowMs
    }

    private func syncAXObserverForActivityState(frontmostPID: pid_t? = nil) {
        let (shouldObserve, wasObserving) = stateLock.withLock {
            let active = shouldObserveAXLocked()
            let hadAnchor = axObservations.latest != nil
            if !active {
                axObservations.reset()
                axScheduledGeneration &+= 1
                axScheduledWorkItem?.cancel()
                axScheduledWorkItem = nil
                axScheduledIsDelayed = false
                axScanScheduled = false
            }
            return (active, hadAnchor)
        }
        if wasObserving && !shouldObserve { axActivity.report() }
        if shouldObserve {
            let pid = frontmostPID ?? NSWorkspace.shared.frontmostApplication?.processIdentifier
            if let pid, pid > 0, pid != getpid() {
                axObserverMonitor.observe(pid: pid)
            }
        } else {
            axPrivacy.invalidate()
            axObserverMonitor.detachObserver()
            axQueue.async { [weak self] in
                self?.axBuilder.restoreActivatedAXAttributes()
            }
        }
    }

    private func scheduleAX(frameSeq: UInt64, captureMs: Double, target: AXObservationQueue.Target, force: Bool) {
        guard captureManager.acceptsCapture(captureMs) else { return }
        let request = stateLock.withLock { () -> AXObservationQueue.Request? in
            guard shouldObserveAXLocked() else { return nil }
            return axObservations.enqueue(frameSeq: frameSeq, captureMs: captureMs, target: target)
        }
        guard let request else { return }
        if !force && takeover.isInQuietWait(tracker: inputTap.quietTracker, now: SkydiveProtocolConstants.monotonicNowMs()) {
            return
        }
        scanAX(request, reason: force ? .inspect : .frame)
    }

    // The observer thread never walks AX. Collapse bursts into one outstanding
    // wakeup. A later event during capture invalidates the in-flight result.
    private func invalidateAX(pid: pid_t, kind: ObservedAXEventKind) {
        let now = SkydiveProtocolConstants.monotonicNowMs()
        let result = stateLock.withLock { () -> (AXObservationQueue.Request, Bool, Double)? in
            guard supportsAXRevision, shouldObserveAXLocked(nowMs: now),
                  let latest = axObservations.latest, latest.target.pid == pid,
                  !latest.target.background else { return nil }
            let lastScan = axObservations.lastScanMs
            let first = axObservations.invalidate(pid: pid)
            return (first ?? latest, first != nil, lastScan)
        }
        guard let (request, notify, lastScanMs) = result else { return }
        if notify {
            socketClient.sendAXElements([
                "frame_seq": .int(Int64(request.frameSeq)), "target_pid": .int(Int64(pid)),
                "target_bundle_id": .string(request.target.bundleID),
                "ax_generation": .int(Int64(request.generation)),
            ], kind: .invalidated)
        }
        // Yield the target app's UI thread while the user is actively interacting
        // during takeover; `requestResumeFrame` triggers a fresh frame & AX scan on quiet.
        if takeover.isInQuietWait(tracker: inputTap.quietTracker, now: now) {
            return
        }
        let baseDelay = kind == .valueChanged ? 40 : 0
        let elapsedMs = lastScanMs > 0 ? max(0.0, now - lastScanMs) : Self.minEventAXRescanIntervalMs
        let cooldownRemaining = max(0, Int(ceil(Self.minEventAXRescanIntervalMs - elapsedMs)))
        let delayMs = max(baseDelay, cooldownRemaining)
        scanAX(request, reason: .event, delayMs: delayMs)
    }

    private func checkAXCoverage() {
        let now = SkydiveProtocolConstants.monotonicNowMs()
        let pendingExpired = stateLock.withLock { () -> Bool in
            guard axPendingSubmissionUntilMs > 0, now >= axPendingSubmissionUntilMs else { return false }
            axPendingSubmissionUntilMs = 0
            return !shouldObserveAXLocked(nowMs: now)
        }
        if pendingExpired {
            syncAXObserverForActivityState()
            return
        }
        if takeover.isInQuietWait(tracker: inputTap.quietTracker, now: now) {
            return
        }
        let request = stateLock.withLock { () -> AXObservationQueue.Request? in
            guard isStarted, supportsAXRevision, !voicePrivacy.blocked,
                  (!Self.isTerminalTurnState(taskState) && taskState != .listening && taskState != .paused)
                    || axPendingSubmissionUntilMs > now,
                  let request = axObservations.latest, !request.target.background,
                  !axDemandLocked.active else { return nil }
            let interval = axObserverMonitor.coverageComplete(for: request.target.pid) ? 2000.0 : 500.0
            guard now - axObservations.lastScanMs >= interval else { return nil }
            return request
        }
        if let request { scanAX(request, reason: .coverage) }
    }

    private func scanAX(_ request: AXObservationQueue.Request, reason: AXDemand.Reason,
                        delayMs: Int = 0, requestID: String? = nil) {
        let force = reason == .inspect || reason == .explicit
        let itemToSchedule: DispatchWorkItem? = stateLock.withLock { () -> DispatchWorkItem? in
            guard shouldObserveAXLocked(),
                  axDemandLocked.allows(reason, background: request.target.background) else { return nil }
            axActivity.record { $0.requests[reason, default: 0] += 1 }
            if force && axObservations.shouldScan(request) { axForceSequence = request.frameSeq }
            if axScanScheduled {
                // Allow an urgent forced scan (delay 0) to preempt a pending cooldown-delayed scan.
                guard force && delayMs == 0 && (axScheduledIsDelayed || axDemandLocked.active) else {
                    axActivity.record { $0.coalesced += 1 }
                    return nil
                }
                axActivity.record { $0.coalesced += 1 }
                axScheduledWorkItem?.cancel()
                axScheduledWorkItem = nil
                axScheduledIsDelayed = false
            }
            axScheduledGeneration &+= 1
            let expectedGeneration = axScheduledGeneration
            let item = DispatchWorkItem { [weak self] in
                self?.runNextAXScan(expectedGeneration: expectedGeneration, requested: request,
                                    reason: reason, requestID: requestID)
            }
            axScanScheduled = true
            axScheduledWorkItem = item
            axScheduledIsDelayed = delayMs > 0
            return item
        }
        guard let itemToSchedule else { return }
        if delayMs > 0 {
            axQueue.asyncAfter(deadline: .now() + .milliseconds(delayMs), execute: itemToSchedule)
        } else {
            axQueue.async(execute: itemToSchedule)
        }
    }

    private func runNextAXScan(expectedGeneration: UInt64, requested: AXObservationQueue.Request? = nil,
                               reason: AXDemand.Reason = .frame, requestID: String? = nil) {
        let started = SkydiveProtocolConstants.monotonicNowMs()
        let next = stateLock.withLock { () -> (AXObservationQueue.Request, Bool, Int64)? in
            guard axScheduledGeneration == expectedGeneration else { return nil }
            axScanScheduled = false
            axScheduledWorkItem = nil
            axScheduledIsDelayed = false
            defer { axForceSequence = nil }
            guard shouldObserveAXLocked(nowMs: started), let current = axObservations.latest,
                  axDemandLocked.allows(reason, background: current.target.background),
                  axDemandLocked.accepts(current, requested: requested),
                  let request = axObservations.beginScan(at: started) else { return nil }
            axScanID &+= 1
            return (request, axForceSequence == request.frameSeq, axScanID)
        }
        guard let (request, force, scanID) = next,
              captureManager.acceptsCapture(request.captureMs) else { return }
        let target = request.target
        axActivity.record { $0.starts[reason, default: 0] += 1 }
        var published = false
        var duplicate: AXSnapshotResult?
        let snapshot = axBuilder.captureFrontmostSnapshot(
            frameSeq: request.frameSeq,
            preferredPID: target.background ? target.pid : nil,
            windowGeneration: target.windowAccess.generation,
            shouldPublish: { observation in
                self.stateLock.withLock {
                    self.axObservations.accept(observation, for: request, force: force,
                                               recheck: self.supportsAXRevision) { duplicate = $0 }
                }
            }
        )
        let finished = SkydiveProtocolConstants.monotonicNowMs()
        defer {
            axActivity.record {
                $0.wallMs += finished - started
                $0.elements += (snapshot ?? duplicate)?.elements.count ?? 0
                if duplicate != nil { $0.duplicates += 1 }
                else if published { $0.published += 1 }
                else { $0.discarded += 1 }
            }
        }
        guard snapshot != nil || duplicate != nil, !PrivacyPolicy.desktopUnavailable() else { return }
        captureManager.publishAX(ifCurrent: target) {
            guard let table = snapshot ?? duplicate else { return }
            let proof = self.stateLock.withLock { () -> (Bool, JSONValue?, [String: JSONValue]?) in
                guard self.axObservations.canPublish(table, for: request) else { return (false, nil, nil) }
                let scan: JSONValue? = self.supportsAXRevision ? .object([
                    "id": .int(scanID), "generation": .int(Int64(request.generation)),
                    "revision": .int(Int64(self.axObservations.revision)),
                    "started_ms": .double(started), "finished_ms": .double(finished),
                ]) : nil
                let scroll = self.supportsAXUnchanged && duplicate != nil
                    ? self.axObservations.unchangedMessage(for: request, table: table) : nil
                return (true, scan, scroll)
            }
            guard proof.0 else { return }
            if duplicate != nil {
                // Verification extends hint freshness only. Scroll evidence has
                // its own narrower contract, never upgrade a click or text ref.
                if let scan = proof.1 {
                    self.socketClient.sendAXElements([
                        "frame_seq": .int(Int64(request.frameSeq)), "table_id": .string(table.tableId),
                        "target_pid": .int(Int64(target.pid)), "target_bundle_id": .string(target.bundleID),
                        "scan": scan,
                    ], kind: .verified)
                }
                if let scroll = proof.2 { self.socketClient.sendAXElements(scroll, kind: .unchanged) }
                return
            }
            var data = table.toJSONObject()
            data["scan"] = proof.1
            if let requestID { data["request_id"] = .string(requestID) }
            published = self.socketClient.sendAXElements(data)
            if !published {
                self.axBuilder.forceNextKeyframe()
            }
        }
    }

    private func handleConfirmRequest(_ data: [String: JSONValue]) {
        cancelPendingConfirmIfAny()
        guard stateLock.withLock({ hostEnabled }), let request = decodeDictionary(data, as: ConfirmRequestPayload.self) else {
            if let id = data["confirm_id"]?.stringValue {
                socketClient.sendText(type: "confirm.response", data: [
                    "confirm_id": .string(id), "approved": .bool(false), "source": .string("cancel"),
                ])
            }
            return
        }
        let epoch = commandExecutor.guardian.reserveStage(checkID: request.checkId)
        commandQueue.async { [weak self] in self?.presentConfirmation(request, epoch: epoch) }
    }

    private func presentConfirmation(_ request: ConfirmRequestPayload, epoch: UInt64) {
        let nowMs = Date().timeIntervalSince1970 * 1000
        let revealed = stateLock.withLock { () -> Bool in
            guard hostEnabled, isStarted, !isVisible, hasGuardianBinding, !voicePrivacy.blocked,
                  currentMode == request.mode, request.isBound(to: sessionId, nowMs: nowMs) else {
                return false
            }
            isVisible = true
            return true
        }
        if revealed {
            emitLauncherState()
            syncAXObserverForActivityState()
        }
        func current() -> Bool {
            stateLock.withLock {
                hostEnabled && isStarted && isVisible && hasGuardianBinding && !voicePrivacy.blocked &&
                (request.mode != .background ||
                    actuatorLease.failure(epoch: request.leaseEpoch, nowMs: Date().timeIntervalSince1970 * 1000) == nil) &&
                currentMode == request.mode && request.isBound(to: sessionId, nowMs: Date().timeIntervalSince1970 * 1000)
            } && inputTap.isActiveTap && DynamicSPI.shared.isEnabled()
        }
        // The evidence read may cross a privacy, session or expiry boundary.
        guard current(), commandExecutor.stageConfirmation(request, ifUnchanged: epoch), current() else {
            _ = commandExecutor.guardian.cancel(checkID: request.checkId)
            respond(to: .init(request: request, approved: false, stale: true))
            return
        }
        overlayController.showConfirmRequest(request) { [weak self] shown in
            guard let self else { return }
            guard shown, !self.inputTap.menuActive, self.stateLock.withLock({ self.isVisible && self.isStarted }) else {
                if let result = self.commandExecutor.guardian.cancel(id: request.confirmId) { self.respond(to: result) }
                return
            }
            if !self.commandExecutor.guardian.didShow(request.confirmId) {
                self.overlayController.cancelPendingConfirm(id: request.confirmId)
            }
        }
    }

    @discardableResult
    private func respond(to result: NativeGuardian.Resolution) -> Bool {
        let request = result.request
        let approved = result.approved && stateLock.withLock {
            hostEnabled && isStarted && isVisible && !voicePrivacy.blocked && hasGuardianBinding && currentMode == request.mode &&
                request.isBound(to: sessionId, nowMs: Date().timeIntervalSince1970 * 1000)
        }
        if result.approved && !approved {
            _ = commandExecutor.guardian.cancel(checkID: request.checkId)
        }
        overlayController.cancelPendingConfirm(id: request.confirmId)
        socketClient.sendText(type: "confirm.response", data: request.responseData(approved: approved, stale: result.stale || result.approved && !approved))
        return approved
    }

    private func cancelPendingConfirmIfAny() {
        if let result = commandExecutor.guardian.cancel() { respond(to: result) }
    }

    private func handleInspectRequest(_ data: [String: JSONValue]) {
        guard stateLock.withLock({ hostEnabled && !voicePrivacy.blocked }) else { return }
        guard let payload = decodeDictionary(data, as: ComputerInspectRequestPayload.self) else {
            return
        }
        wakeCaptureIfNeeded(reason: "inspect_request")
        if let displayID = payload.peekDisplayID {
            if payload.peekStatic == true {
                guard payload.axFrameSeq == nil, payload.readLabels != true, !payload.requestId.isEmpty else { return }
                captureManager.peekSecondaryDisplayStatic(
                    displayID: displayID,
                    requestId: payload.requestId,
                    tier: payload.tier
                )
                return
            }
            guard let gen = payload.sourceFrameGen, payload.tier == .standard, payload.axFrameSeq == nil,
                  payload.readLabels != true, !payload.requestId.isEmpty else { return }
            if captureManager.peek(displayID: displayID, generation: gen, requestID: payload.requestId, allowSingleDisplay: true) {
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
            let demand = stateLock.withLock { axDemandLocked.active }
            if demand && (payload.requestId.isEmpty || payload.requestId.utf8.count > 128) { return }
            scanAX(request, reason: .explicit, requestID: demand ? payload.requestId : nil)
            return
        }
        // A rejected structural request is not a request for another image.
        if payload.axFrameSeq != nil && stateLock.withLock({ supportsAXDemand && supportsAXRevision }) { return }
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

    // Do not attach a partial, an as-yet undecoded request, or its suffix
    // to the new foreground application or a more powerful mode.
    private func retireSpeechForTargetChange() {
        let (isNative, spoken) = stateLock.withLock {
            (voiceSttMode == .native, isMicStreaming && vadDetector.requiresDelivery(0))
        }
        guard isNative else {
            // In continuous `.server` STT mode (SenseVoice / Silero VAD / Realtime),
            // foreground app activation (such as the agent opening an app) is normal
            // and must NEVER tear down the active microphone with "Audio interrupted".
            return
        }
        if spoken || nativeTranscriber.hasUnsubmittedSpeech {
            micCapture.invalidateInput()
        } else {
            micCapture.retireQueuedInput()
        }
        nativeTranscriber.cancelPendingRelease(discardCurrentRequest: true)
    }

    private func applyLiveMode(_ mode: SkydiveMode) {
        let changed = stateLock.withLock {
            guard currentMode != mode || sessionMode != mode else { return false }
            sessionMode = mode
            commandExecutor.recordInterruption()
            currentMode = mode
            if mode != .drive { turnHasPhysicalHID = false }
            axObservations.reset()
            return true
        }
        guard changed else { return }
        retireSpeechForTargetChange()
        cancelPendingConfirmIfAny()
        releaseHeldInputsAtTurnBoundary()
        overlayController.clearInk()
        axPrivacy.reset()
        axBuilder.clearTables()
        if mode != .background || !bindFrontmost(NSWorkspace.shared.frontmostApplication) {
            captureManager.setCaptureTarget(mode: mode, bundleID: nil, pid: nil)
        }
        inputTap.setMode(mode)
        interruptionLock.withLock {
            let shouldDrive = stateLock.withLock {
                currentMode == .drive && turnHasPhysicalHID && !voicePrivacy.blocked &&
                    (currentState == .thinking || currentState == .working)
            }
            setDrivingTurnActive(shouldDrive)
        }
        overlayController.updateMode(mode)
    }

    private func applyRuntimeSettings(from data: [String: JSONValue]) {
        if let fps = data["frame_rate"]?.intValue {
            captureManager.setFrameRate(fps)
        }
        if data["single_display"]?.boolValue == false {
            FileHandle.standardError.write(
                Data("[Skydive] Deprecated setting single_display=false ignored; active-display 1:1 capture is always enabled.\n".utf8)
            )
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
        if let sendSystemAudio = data["send_system_audio"]?.boolValue {
            captureManager.setCapturesSystemAudio(sendSystemAudio)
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
                speechStop = SpeechStopWindow()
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
            // AEC3 needs local capture while recognition and uplink are gated.
            if !WebRTCEchoCanceller.isAvailable { micCapture.setPaused(true) }
            nativeTranscriber.pauseForTTS()
        } else if action == 2 {
            if !WebRTCEchoCanceller.isAvailable { micCapture.setPaused(false) }
            if micCapture.state == .listening { nativeTranscriber.resumeAfterTTS() }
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
                hostMicrophone.cancelStart()
                speechStop = SpeechStopWindow()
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
        if changed {
            nativeTranscriber.cancelPendingRelease()
            if newMode == .server {
                commandExecutor.clearPendingClientSpeechHold()
            }
        }
        guard changed, streaming else { return }
        if shouldUnpauseMic {
            if !WebRTCEchoCanceller.isAvailable { micCapture.setPaused(false) }
        }
        if newMode == .native {
            guard startNativeTranscription() else { return }
            if shouldPauseNative {
                if !WebRTCEchoCanceller.isAvailable { micCapture.setPaused(true) }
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
            sendServerAudioStart()
        }
        runOnMain { [weak self] in
            guard let self else { return }
            let stateToSync = self.stateLock.withLock { () -> (BuddyState, String)? in
                guard self.isMicStreaming, Self.isTerminalTurnState(self.taskState) else { return nil }
                let st = self.currentState
                let lbl = (st == .listening) ? "Listening…" : ""
                return (st, lbl)
            }
            if let (st, lbl) = stateToSync {
                self.overlayController.updateState(st, label: lbl, detail: nil)
            }
            self.emitLauncherState()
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

    func currentSpeechPlaybackGenerationForTesting() -> UInt64 {
        speechManager.currentPlaybackGeneration
    }

    func isMicPausedForTTSForTesting() -> Bool {
        stateLock.withLock { micPausedForTTS }
    }

    func currentCancelGenerationForTesting() -> UInt64 {
        commandExecutor.currentCancellationGeneration()
    }

    func isHeldForVoiceForTesting() -> Bool {
        commandExecutor.isHeldForVoice()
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

    func triggerSingleEscapeInterrupt() {
        let wasSpeaking = inputTap.ttsSpeaking || speechManager.isSpeaking
        nativeTranscriber.cancelPendingRelease()
        takeover.cancel()
        overlayController.clearSafetyCheck()
        commandExecutor.clickPacing.finish(tab: false)
        cancelPendingConfirmIfAny()
        interruptAndNotify(reason: InputNackReason.userStop.rawValue)
        if wasSpeaking {
            emitAudioClear(reason: .escape)
        }
        speechManager.clearAudio()
        let (baseSessionMode, streaming, isNative) = stateLock.withLock {
            () -> (SkydiveMode, Bool, Bool) in
            taskState = .idle
            turnHasPhysicalHID = false
            stoppedByKillswitch = true
            currentMode = sessionMode
            if voiceSttMode == .native {
                vadDetector.reset()
                speechStop = SpeechStopWindow()
            }
            return (sessionMode, isMicStreaming, voiceSttMode == .native)
        }
        setDrivingTurnActive(false)
        inputTap.setMode(baseSessionMode)
        overlayController.updateMode(baseSessionMode)
        overlayController.clearInk()
        overlayController.hideReplyBubble()
        if enforcePostInterruptReobservation {
            stateLock.withLock { axObservations.reset() }
            captureManager.requestPostActionFrame(after: SkydiveProtocolConstants.monotonicNowMs(), interrupted: true)
        }
        if streaming && isNative {
            overlayController.updateState(.listening, label: "Listening…", detail: nil)
        } else {
            overlayController.updateState(.idle, label: "Stopped", detail: nil)
        }
        syncAXObserverForActivityState()
        emitLauncherState()
    }

    func triggerKillswitch() {
        nativeTranscriber.cancelPendingRelease()
        takeover.cancel()
        interruptAndNotify(reason: "escape_killswitch")
        if stateLock.withLock({ isMicStreaming }) {
            emitAudioClear(reason: .escape)
        }
        stopMicIfNeeded(commit: false)
        speechManager.clearAudio()
        overlayController.clearInk()
        overlayController.hideReplyBubble()
        cancelPendingConfirmIfAny()
        stateLock.withLock {
            taskState = .idle
            turnHasPhysicalHID = false
            stoppedByKillswitch = true
        }
        overlayController.updateState(.idle, label: "Stopped", detail: nil)
        overlayController.showBanner("Stopped")
        syncAXObserverForActivityState()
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
        // Moving the mouse while talking ("point and talk" or reaching for the capsule
        // mic button) must never tear down active `.native` dictation [WHI-2011].
        stateLock.withLock { turnHasPhysicalHID = false }
        setDrivingTurnActive(false)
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
            // Never self-re-arm `setDrivingTurnActive(true)` here (which caused synchronous
            // re-arm & infinite `user_takeover` NACK storms when `pointerQuietPeriodMs == 0`
            // or companion `taskState` lagged behind an idle host [WHI-2025]); physical HID
            // actuation in `handleComputerCommands` re-arms it once the planner resumes.
            guard !commandExecutor.isHeldForVoice(), stateLock.withLock({
                currentMode == .drive && !voicePrivacy.blocked &&
                (currentState == .thinking || currentState == .working || currentState == .waiting ||
                 (currentState == .listening && taskState != .paused && !Self.isTerminalTurnState(taskState)))
            }) else { return }
            captureManager.requestPostActionFrame(after: now)
        }
    }

    private func cancelActiveExecutionFromHost(recordInputBoundary: Bool = true, pauseForSpeech: Bool = false,
                                               cancelID: String? = nil, verifyNeutral: Bool = false) {
        overlayController.clearSafetyCheck()
        if !pauseForSpeech {
            takeover.cancel()
            stateLock.withLock { turnHasPhysicalHID = false }
        } else if commandExecutor.isHeldForVoice() {
            // A playback-only clear may have no corresponding release.
            takeover.pauseForSpeech()
        }
        stateLock.withLock { activeSettler }?.cancel()
        captureManager.clearPendingPointerMarker()
        if recordInputBoundary {
            commandExecutor.recordInterruption()
        } else {
            commandExecutor.cancelCurrentExecution()
        }
        setDrivingTurnActive(false)
        let baseSessionMode = stateLock.withLock {
            currentMode = sessionMode
            return sessionMode
        }
        inputTap.setMode(baseSessionMode)
        overlayController.updateMode(baseSessionMode)
        commandExecutor.clickPacing.finish(tab: false)
        cancelPendingConfirmIfAny()
        releaseHeldInputsAtTurnBoundary(cancelID: cancelID, verifyNeutral: verifyNeutral)
        overlayController.clearInk()
        if enforcePostInterruptReobservation && !pauseForSpeech && stateLock.withLock({ hostEnabled }) {
            stateLock.withLock { axObservations.reset() }
            captureManager.requestPostActionFrame(after: SkydiveProtocolConstants.monotonicNowMs(), interrupted: true)
        }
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
            guard hostEnabled, isStarted, sessionId != nil, voicePrivacy.blocked, !voicePrivacy.awaitingUnlock else { return nil }
            return voicePrivacy.revision
        }) else {
            if submission != nil { overlayController.showBanner("Return to a safe window and try again") }
            return
        }
        let status = permissionsManager.currentStatus()
        let surface = TextOnlySurface.current(status, policy: privacyPolicy)
        var sent = false
        let revoke = stateLock.withLock { () -> Bool in
            guard hostEnabled, isStarted, sessionId != nil, voicePrivacy.blocked, revision == voicePrivacy.revision else { return false }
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
        let currentMicState = micCapture.state
        let wasActive = stateLock.withLock { () -> Bool in
            let wasAlreadyBlocked = voicePrivacy.blocked
            voicePrivacy.suppress(at: SkydiveProtocolConstants.monotonicNowMs())
            hostMicrophone.cancelStart()
            if isMicStreaming {
                if currentMicState == .listening {
                    micSuspendedByPrivacy = true
                    micSuspendedManual = manualMic
                } else {
                    micSuspendedByPrivacy = false
                    micSuspendedManual = false
                }
            } else if !wasAlreadyBlocked {
                micSuspendedByPrivacy = false
                micSuspendedManual = false
            }
            return isMicStreaming
        }
        overlayController.hideReplyBubble()
        overlayController.clearInk()
        scheduleTextPrivacyProbe()
        guard wasActive else { return }
        // Never stop an audio engine synchronously on its own render thread.
        DispatchQueue.main.async { [weak self] in
            guard let self else { return }
            self.stopMicIfNeeded(commit: false, preservePrivacySuspension: true)
            self.speechManager.clearAudio()
        }
    }

    private func resumeMicAfterPrivacyClearanceIfEligible() {
        DispatchQueue.main.async { [weak self] in
            guard let self else { return }
            defer {
                self.stateLock.withLock {
                    if !self.voicePrivacy.blocked && !self.isMicStreaming {
                        self.micSuspendedByPrivacy = false
                        self.micSuspendedManual = false
                    }
                }
            }
            let desktopOk = self.micStarterOverrideForTesting != nil || !PrivacyPolicy.desktopUnavailable()
            guard !IsSecureEventInputEnabled(), desktopOk, self.micAllowed() else {
                return
            }
            let claim = self.stateLock.withLock { () -> (sttMode: VoiceSttMode, restoreManual: Bool)? in
                guard self.micSuspendedByPrivacy, self.isStarted, self.sessionId != nil,
                      self.isVisible, !self.voicePrivacy.blocked, !self.isMicStreaming else {
                    return nil
                }
                guard self.hostMicrophone.beginStart() else { return nil }
                let restoreManual = self.micSuspendedManual
                self.micSuspendedByPrivacy = false
                self.micSuspendedManual = false
                return (self.voiceSttMode, restoreManual)
            }
            guard let claim else { return }
            defer { self.stateLock.withLock { self.hostMicrophone.endStart() } }

            let startedCapture: Bool
            if let override = self.micStarterOverrideForTesting {
                startedCapture = override()
                if startedCapture {
                    self.micCapture.setStateForTesting(.listening)
                }
            } else {
                guard self.canStartTranscription(claim.sttMode) else { return }
                startedCapture = self.micCapture.start()
            }
            guard startedCapture else { return }
            let gatedAtStart = self.speechManager.isEchoGated()
            let curGen = self.speechManager.currentPlaybackGeneration
            let shouldPauseAtStart = (claim.sttMode == .native && gatedAtStart)
            let published = self.stateLock.withLock { () -> Bool in
                guard self.hostMicrophone.mayPublish(startedWith: claim.sttMode, current: self.voiceSttMode),
                      self.sessionId != nil,
                      self.isVisible, !self.voicePrivacy.blocked else { return false }
                self.isMicStreaming = true
                self.manualMic = claim.restoreManual
                self.micPausedForTTS = shouldPauseAtStart
                self.micPausedPlaybackGeneration = shouldPauseAtStart ? curGen : 0
                self.vadDetector.reset()
                return true
            }
            guard published else {
                if self.micStarterOverrideForTesting == nil {
                    self.micCapture.stop(flushRemainder: false)
                }
                return
            }
            self.emitLauncherState()
            self.wakeCaptureIfNeeded(reason: "mic_resumed")
            self.syncAXObserverForActivityState()
            self.overlayController.updateAudioLevel(0.1, micActive: self.micCapture.state == .listening)
            if claim.sttMode == .native {
                if self.micStarterOverrideForTesting == nil {
                    guard self.startNativeTranscription() else { return }
                    if shouldPauseAtStart && !WebRTCEchoCanceller.isAvailable { self.micCapture.setPaused(true) }
                    if shouldPauseAtStart || self.micCapture.state != .listening { self.nativeTranscriber.pauseForTTS() }
                }
                if self.stateLock.withLock({ self.currentState == .listening }) {
                    self.overlayController.updateState(.listening, label: "Listening…", detail: nil)
                }
            } else {
                self.sendServerAudioStart(forStart: true)
            }
        }
    }

    private func micAllowed() -> Bool {
        guard stateLock.withLock({ hostEnabled && !voicePrivacy.awaitingUnlock }) else { return false }
        let frontmost = NSWorkspace.shared.frontmostApplication
        let bundle = frontmost?.bundleIdentifier
        if case .suppressed(let reason) = evaluateFrontmostPrivacy(
            bundleID: bundle,
            localizedName: frontmost?.localizedName
        ) {
            suppressDesktop(reason, bundle: bundle)
            return false
        }
        let (recovered, shouldResumeMic) = stateLock.withLock { () -> (Bool, Bool) in
            guard voicePrivacy.blocked, !voicePrivacy.awaitingUnlock else { return (false, false) }
            voicePrivacy.clearIfUnlockedAndAllowed()
            let didClear = !voicePrivacy.blocked
            let resume = didClear && micSuspendedByPrivacy && isStarted &&
                sessionId != nil && isVisible
            if didClear && !resume && !voicePrivacy.blocked && !isMicStreaming {
                micSuspendedByPrivacy = false
                micSuspendedManual = false
            }
            return (didClear, resume)
        }
        if recovered {
            inputTap.quietTracker.reconcileAfterGap()
            if shouldResumeMic {
                resumeMicAfterPrivacyClearanceIfEligible()
            }
        }
        return stateLock.withLock { !voicePrivacy.blocked }
    }

    // Enqueue under the publication lock so a concurrent stop or mode switch
    // cannot leave a late server start after the corresponding audio end.
    private func sendServerAudioStart(forStart: Bool = false) {
        stateLock.withLock {
            guard hostEnabled, sessionId != nil, !voicePrivacy.blocked,
                  hostMicrophone.canSendAudioStart(voiceSttMode, streaming: isMicStreaming, forStart: forStart)
            else { return }
            socketClient.sendText(type: "input.audio.start", data: [
                "sample_rate": .int(24_000),
                "commit": .bool(true),
            ])
        }
    }

    private func canStartTranscription(_ mode: VoiceSttMode) -> Bool {
        guard mode == .native, let failure = NativeSpeechTranscriber.startupFailure else { return true }
        socketClient.sendText(type: "mic.state", data: ["state": .string("off"), "reason": .string(failure)])
        if failure == "missing_speech_usage_description" {
            overlayController.showBanner("Open the desktop app to set up Speech Recognition")
        } else {
            overlayController.showBanner("Enable Speech Recognition in System Settings to use voice")
        }
        return false
    }

    private func startNativeTranscription(rememberChoice: Bool = false) -> Bool {
        guard stateLock.withLock({ isMicStreaming && voiceSttMode == .native }) else { return false }
        nativeTranscriber.startListening { [weak self] in
            guard rememberChoice, let self, self.stateLock.withLock({
                self.isMicStreaming && self.manualMic && self.voiceSttMode == .native && !self.voicePrivacy.blocked
            }) else { return }
            self.rememberMicChoice(true)
        }
        // The recognizer can call onUnavailable and stop the mic synchronously.
        return stateLock.withLock { isMicStreaming && voiceSttMode == .native }
    }

    private func beginMicStart(ifCurrent revision: UInt64) -> Bool {
        stateLock.withLock {
            guard hostEnabled, isStarted, sessionId != nil, isVisible, !voicePrivacy.blocked, !isMicStreaming else { return false }
            return hostMicrophone.beginStart(ifCurrent: revision)
        }
    }

    private func handleMicControl(_ data: [String: JSONValue]) {
        let action = data["action"]?.stringValue ?? ""
        switch action {
        case "reserve_for_host", "release_from_host":
            guard let id = data["reservation_id"]?.stringValue, !id.isEmpty, id.utf8.count <= 128 else { return }
            if action == "release_from_host" {
                stateLock.withLock { hostMicrophone.release(id) }
                return
            }
            let reserved = stateLock.withLock { () -> Bool in
                let ok = isStarted && sessionId != nil &&
                    hostMicrophone.reserve(id, streaming: isMicStreaming, state: micCapture.state)
                if ok {
                    micSuspendedByPrivacy = false
                    micSuspendedManual = false
                }
                return ok
            }
            // Even .off is published before AVAudioEngine has finished its
            // teardown. The synchronous stop drains that queue before ACK.
            if reserved { micCapture.stop(flushRemainder: false) }
            let state = micCapture.state
            let granted = reserved && state == .off && stateLock.withLock {
                hostMicrophone.owner == id && sessionId != nil
            }
            socketClient.sendText(type: "mic.state", data: [
                "reservation_id": .string(id), "reserved_for_host": .bool(granted),
                "state": .string(state.rawValue),
            ])
        case "start":
            guard stateLock.withLock({ isStarted && isVisible }), micAllowed() else {
                socketClient.sendText(type: "mic.state", data: ["state": .string("unavailable"), "reason": .string("privacy_paused")])
                return
            }
            let (alreadyStreaming, sttMode, revision) = stateLock.withLock {
                (isMicStreaming, voiceSttMode, hostMicrophone.startRevision)
            }
            guard !alreadyStreaming else {
                if sttMode == .server {
                    sendServerAudioStart()
                }
                socketClient.sendText(type: "mic.state", data: ["state": .string(micCapture.state.rawValue)])
                return
            }
            guard canStartTranscription(sttMode) else { return }
            guard beginMicStart(ifCurrent: revision) else {
                socketClient.sendText(type: "mic.state", data: ["state": .string(micCapture.state.rawValue)])
                return
            }
            defer { stateLock.withLock { hostMicrophone.endStart() } }
            if micCapture.start() {
                let gatedAtStart = speechManager.isEchoGated()
                let curGen = speechManager.currentPlaybackGeneration
                let shouldPauseAtStart = (sttMode == .native && gatedAtStart)
                let started = stateLock.withLock { () -> Bool in
                    guard hostMicrophone.mayPublish(startedWith: sttMode, current: voiceSttMode),
                          sessionId != nil, isVisible, !voicePrivacy.blocked else { return false }
                    isMicStreaming = true
                    micSuspendedByPrivacy = false
                    micSuspendedManual = false
                    micPausedForTTS = shouldPauseAtStart
                    micPausedPlaybackGeneration = shouldPauseAtStart ? curGen : 0
                    vadDetector.reset()
                    return true
                }
                guard started else {
                    micCapture.stop(flushRemainder: false)
                    return
                }
                emitLauncherState()
                wakeCaptureIfNeeded(reason: "mic_started")
                syncAXObserverForActivityState()
                overlayController.updateAudioLevel(0.1, micActive: micCapture.state == .listening)
                if sttMode == .native {
                    guard startNativeTranscription() else { return }
                    if shouldPauseAtStart && !WebRTCEchoCanceller.isAvailable { micCapture.setPaused(true) }
                    if shouldPauseAtStart || micCapture.state != .listening { nativeTranscriber.pauseForTTS() }
                    if stateLock.withLock({ currentState == .listening }) {
                        overlayController.updateState(.listening, label: "Listening…", detail: nil)
                    }
                } else {
                    sendServerAudioStart(forStart: true)
                }
            } else {
                let micAuthorized = AVCaptureDevice.authorizationStatus(for: .audio) == .authorized
                socketClient.sendText(
                    type: "mic.state",
                    data: [
                        "state": .string(MicAudioState.unavailable.rawValue),
                        "reason": .string(micAuthorized ? "audio_device_unavailable" : "microphone_permission_denied"),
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
        guard stateLock.withLock({ hostEnabled }) else { return }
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
            guard let self, self.stateLock.withLock({ self.hostEnabled }) else { return }
            if !self.stateLock.withLock({ self.isVisible }) { self.toggleLauncherVisibility() }
            else { self.overlayController.setVisibility(visible: true, openComposer: true) }
        }
        handleEscapeDismiss(fromComposer: false)
        controller.show(
            shortcut: activeShortcut ?? "Not assigned",
            modelName: guideModel,
            automatic: automatic,
            permissionsOnly: permissionsOnly
        )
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
        stateLock.withLock { requestedLauncherShortcut = shortcut }
        runOnMain { [weak self] in
            guard let self, self.stateLock.withLock({
                self.isStarted && self.hostEnabled && self.requestedLauncherShortcut == shortcut
            }) else { return }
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
        guard stateLock.withLock({ hostEnabled && isStarted }) else { return }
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
        if active {
            let mode = stateLock.withLock { isMicStreaming && !voicePrivacy.blocked ? voiceSttMode : nil }
            guard let mode, HostMicrophoneGate.canRememberVoice(mode, state: micCapture.state,
                authorized: SFSpeechRecognizer.authorizationStatus() == .authorized) else { return }
        }
        let input = active ? overlayController.inputForVoice : .text
        UserDefaults.standard.set(input.rawValue, forKey: LauncherInput.key)
        if active { overlayController.leaveEditorForVoice() }
    }

    private func setUserMuted(_ muted: Bool) {
        if muted {
            stateLock.withLock {
                micSuspendedByPrivacy = false
                micSuspendedManual = false
            }
        }
        guard stateLock.withLock({ isMicStreaming }), muted || micAllowed() else { return }
        micCapture.setMuted(muted)
    }

    private func performMicAction(_ action: MicButtonAction, ifCurrent requested: UInt64? = nil) {
        let (currentlyStreaming, sttMode, revision) = stateLock.withLock {
            (isMicStreaming, voiceSttMode, hostMicrophone.startRevision)
        }
        guard requested == nil || requested == revision else { return }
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
            guard canStartTranscription(sttMode) else { return }
            let micAuth = AVCaptureDevice.authorizationStatus(for: .audio)
            if micAuth == .notDetermined {
                guard AudioPrivacyPrompt.microphone.canPrompt else {
                    overlayController.showBanner("Open the desktop app to set up Microphone access")
                    return
                }
                AVCaptureDevice.requestAccess(for: .audio) { [weak self] granted in
                    guard let self else { return }
                    let updated = self.permissionsManager.currentStatus()
                    self.stateLock.withLock { self.lastSentPermissions = updated }
                    self.socketClient.sendText(type: "permissions.status", data: updated.toJSONObject())
                    DispatchQueue.main.async {
                        guard self.stateLock.withLock({ self.hostMicrophone.startRevision == revision }) else { return }
                        if granted {
                            self.performMicAction(.start, ifCurrent: revision)
                        } else {
                            self.overlayController.showBanner("Allow Microphone access in System Settings")
                        }
                    }
                }
                return
            } else if micAuth != .authorized {
                overlayController.showBanner("Allow Microphone access in System Settings")
                permissionsManager.openSystemSettings(for: .microphone)
                return
            }
            if stateLock.withLock({ currentMode == .background }) &&
                !bindFrontmost(NSWorkspace.shared.frontmostApplication) {
                overlayController.showBanner("Activate the target window and try again")
                return
            }
            guard beginMicStart(ifCurrent: revision) else {
                guard stateLock.withLock({ hostMicrophone.startRevision == revision }) else { return }
                overlayController.showBanner("Microphone is busy")
                return
            }
            defer { stateLock.withLock { hostMicrophone.endStart() } }
            if micCapture.start() {
                let gatedAtStart = speechManager.isEchoGated()
                let curGen = speechManager.currentPlaybackGeneration
                let shouldPauseAtStart = (sttMode == .native && gatedAtStart)
                let started = stateLock.withLock { () -> Bool in
                    guard hostMicrophone.mayPublish(startedWith: sttMode, current: voiceSttMode),
                          sessionId != nil, isVisible, !voicePrivacy.blocked else { return false }
                    isMicStreaming = true
                    manualMic = true
                    micSuspendedByPrivacy = false
                    micSuspendedManual = false
                    micPausedForTTS = shouldPauseAtStart
                    micPausedPlaybackGeneration = shouldPauseAtStart ? curGen : 0
                    vadDetector.reset()
                    return true
                }
                guard started else {
                    micCapture.stop(flushRemainder: false)
                    return
                }
                if sttMode == .native {
                    guard startNativeTranscription(rememberChoice: true) else { return }
                } else {
                    rememberMicChoice(true)
                }
                voiceCues.play(start: true)
                emitLauncherState()
                wakeCaptureIfNeeded(reason: "mic_started")
                syncAXObserverForActivityState()
                overlayController.updateAudioLevel(0.1, micActive: micCapture.state == .listening)
                if sttMode == .native {
                    if shouldPauseAtStart && !WebRTCEchoCanceller.isAvailable { micCapture.setPaused(true) }
                    if shouldPauseAtStart || micCapture.state != .listening { nativeTranscriber.pauseForTTS() }
                    if stateLock.withLock({ currentState == .listening }) {
                        overlayController.updateState(.listening, label: "Listening…", detail: nil)
                    }
                } else {
                    sendServerAudioStart(forStart: true)
                }
            } else {
                if AVCaptureDevice.authorizationStatus(for: .audio) != .authorized {
                    overlayController.showBanner("Microphone permission required")
                    permissionsManager.handlePrompt(permission: .microphone, action: .prompt) { [weak self] status in
                        guard let self else { return }
                        self.stateLock.withLock { self.lastSentPermissions = status }
                        self.socketClient.sendText(type: "permissions.status", data: status.toJSONObject())
                    }
                } else {
                    overlayController.showBanner("Audio device is switching — try again in a moment")
                }
            }
        }
    }

    private func canSubmitFinalizedNativeSpeech(
        capturedMode: SkydiveMode,
        capturedBackgroundPID: pid_t?,
        frontmostOverrideForTesting: (bundleID: String?, localizedName: String?)? = nil
    ) -> Bool {
        if IsSecureEventInputEnabled() {
            let bundle = frontmostOverrideForTesting?.bundleID ?? NSWorkspace.shared.frontmostApplication?.bundleIdentifier
            suppressDesktop(.secureInput, bundle: bundle)
            return false
        }
        if micStarterOverrideForTesting == nil && PrivacyPolicy.desktopUnavailable() {
            let bundle = frontmostOverrideForTesting?.bundleID ?? NSWorkspace.shared.frontmostApplication?.bundleIdentifier
            suppressDesktop(.secureInput, bundle: bundle)
            return false
        }
        let frontBundle: String?
        let frontName: String?
        if let override = frontmostOverrideForTesting {
            frontBundle = override.bundleID
            frontName = override.localizedName
        } else {
            let frontmost = NSWorkspace.shared.frontmostApplication
            frontBundle = frontmost?.bundleIdentifier
            frontName = frontmost?.localizedName
        }
        if case .suppressed(let reason) = evaluateFrontmostPrivacy(bundleID: frontBundle, localizedName: frontName) {
            suppressDesktop(reason, bundle: frontBundle)
            return false
        }
        return stateLock.withLock {
            guard hostEnabled, currentMode == capturedMode,
                  !voicePrivacy.blocked,
                  !voicePrivacy.awaitingUnlock else { return false }
            if capturedMode == .background {
                guard let capturedBackgroundPID, capturedBackgroundPID > 0 else { return false }
                return commandExecutor.currentBackgroundTarget().pid == capturedBackgroundPID
            }
            return true
        }
    }

    private func stopMicIfNeeded(commit: Bool, preservePrivacySuspension: Bool = false) {
        if !commit { nativeTranscriber.cancelPendingRelease() }
        let (wasStreaming, sttMode, userStarted, complete, consumed, shouldResumeAfterStop) = stateLock.withLock {
            () -> (Bool, VoiceSttMode, Bool, Bool, Bool, Bool) in
            hostMicrophone.cancelStart()
            let prev = isMicStreaming
            var scheduleResume = false
            if !preservePrivacySuspension {
                micSuspendedByPrivacy = false
                micSuspendedManual = false
            } else if !voicePrivacy.blocked {
                if prev && micSuspendedByPrivacy && isStarted && sessionId != nil && isVisible {
                    scheduleResume = true
                } else {
                    micSuspendedByPrivacy = false
                    micSuspendedManual = false
                }
            }
            let consumed = speechStop.consumed
            let complete = commit && prev && !consumed && !micPausedForTTS && micCapture.sealInput()
            defer { manualMic = false }
            isMicStreaming = false
            speechStop = SpeechStopWindow()
            micPausedForTTS = false
            micPausedPlaybackGeneration = 0
            vadDetector.reset()
            return (prev, voiceSttMode, manualMic, complete, consumed, scheduleResume)
        }
        guard wasStreaming else { return }
        defer {
            if shouldResumeAfterStop {
                resumeMicAfterPrivacyClearanceIfEligible()
            }
        }
        defer { emitLauncherState() }
        defer { syncAXObserverForActivityState() }
        defer { if userStarted { voiceCues.play(start: false) } }
        // Ordinary delivery is sealed. Accept a short tail only if the same owner
        // can consume it without bypassing echo suppression or privacy checks.
        let (mode, backgroundPID) = stateLock.withLock {
            (currentMode, currentMode == .background ? commandExecutor.currentBackgroundTarget().pid : nil)
        }
        let allowed = complete && micCapture.state == .listening && micAllowed()
            && !IsSecureEventInputEnabled() && !PrivacyPolicy.desktopUnavailable()
        let finish = micCapture.stopCapture(flushRemainder: allowed) { [weak self] remainder, startMs in
            guard let self, !IsSecureEventInputEnabled(), !PrivacyPolicy.desktopUnavailable(),
                  self.speechManager.permitsRawRemainder(startMs: startMs), !self.speechManager.isEchoGated(),
                  self.stateLock.withLock({
                      !self.voicePrivacy.blocked && !self.isMicStreaming &&
                      self.currentMode == mode && self.voiceSttMode == sttMode
                  }) else { return false }
            if sttMode == .native {
                return self.nativeTranscriber.appendPCM16(remainder, listenForStop: false)
            }
            self.sendMicPCM(remainder)
            return true
        }
        if sttMode == .native {
            nativeTranscriber.stopListening(commitPending: finish, canSubmit: { [weak self] in
                guard let self else { return false }
                return self.canSubmitFinalizedNativeSpeech(
                    capturedMode: mode,
                    capturedBackgroundPID: backgroundPID
                )
            })
            if stateLock.withLock({ Self.isTerminalTurnState(taskState) }) {
                overlayController.updateState(.idle, label: "", detail: nil)
            }
        }
        if commit && !finish && !consumed {
            overlayController.showBanner("Audio interrupted. Please try again.")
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

    /// Single `Esc` dismisses a visible capsule only when no active turn is running,
    /// hands-free mic is NOT streaming, and no HUD ink annotations are currently shown;
    /// active turns and hands-free mic keep the capsule visible so `Esc × 2` remains the emergency killswitch.
    public static func shouldDismissCapsuleOnEscape(
        isVisible: Bool,
        state: BuddyState,
        isMicStreaming: Bool = false,
        hasActiveInk: Bool = false
    ) -> Bool {
        isVisible && !isMicStreaming && !hasActiveInk && !OverlayWindowController.shouldShowStopButton(for: state)
    }

    public func toggleLauncherVisibility() {
        toggleLauncherVisibility(input: .text)
    }

    private func toggleLauncherVisibility(input: LauncherInput, intent: LauncherShortcutIntent = .toggle) {
        guard let next = stateLock.withLock({ () -> (visible: Bool, openComposer: Bool, revision: UInt64)? in
            guard hostEnabled, let visible = intent.nextVisibility(currentlyVisible: isVisible) else { return nil }
            isVisible = visible
            return (visible, visible, hostMicrophone.startRevision)
        }) else { return }
        if !next.visible {
            nativeTranscriber.cancelPendingRelease()
            cancelPendingConfirmIfAny()
            stopMicIfNeeded(commit: false)
            inputTap.setComposerCapturingText(false)
        } else {
            wakeCaptureIfNeeded(reason: "launcher_hotkey")
            if stateLock.withLock({ currentMode != .dryRun }) && PermissionsManager.cachedScreenCaptureAccess() {
                captureManager.requestWarmupFrame()
            }
        }
        syncAXObserverForActivityState()
        overlayController.setVisibility(visible: next.visible, openComposer: next.openComposer && input.opensEditor,
                                        focusComposer: !input.requestsVoice, userInitiated: true)
        if next.visible && input.requestsVoice {
            DispatchQueue.main.async { [weak self] in
                guard let self, self.stateLock.withLock({
                    self.hostEnabled && self.isStarted && self.isVisible && !self.isMicStreaming
                }) else { return }
                self.performMicAction(.start, ifCurrent: next.revision)
                if self.stateLock.withLock({ self.hostEnabled && self.isVisible && !self.isMicStreaming }) {
                    self.overlayController.setVisibility(visible: true, openComposer: true, userInitiated: true)
                }
            }
        }
        emitLauncherState()
    }

    private func dismissCapsuleExplicitly() {
        let shouldDismiss = stateLock.withLock { () -> Bool in
            guard isVisible else { return false }
            isVisible = false
            return true
        }
        guard shouldDismiss else { return }
        stopMicIfNeeded(commit: false)
        inputTap.setComposerCapturingText(false)
        overlayController.setVisibility(visible: false, openComposer: false)
        syncAXObserverForActivityState()
        emitLauncherState()
    }

    public func handleEscapeDismiss(fromComposer: Bool) {
        let hasActiveInk = overlayController.hasActiveAnnotationsThreadSafe
        if !fromComposer && hasActiveInk {
            overlayController.clearInk()
            return
        }
        let (shouldDismiss, streaming) = stateLock.withLock { () -> (Bool, Bool) in
            let dismiss = Self.shouldDismissCapsuleOnEscape(
                isVisible: isVisible,
                state: currentState,
                isMicStreaming: isMicStreaming,
                hasActiveInk: hasActiveInk
            )
            if dismiss {
                isVisible = false
            }
            return (dismiss, isMicStreaming)
        }
        if shouldDismiss {
            stopMicIfNeeded(commit: false)
            inputTap.setComposerCapturingText(false)
            overlayController.setVisibility(visible: false, openComposer: false)
            syncAXObserverForActivityState()
            emitLauncherState()
        } else if fromComposer {
            inputTap.setComposerCapturingText(false)
            overlayController.closeComposerFromVirtualEscape()
        } else if hasActiveInk {
            overlayController.clearInk()
        } else if streaming {
            // Preserve hands-free listening on single Escape when idle.
            return
        }
    }

    func isMicStreamingForTesting() -> Bool {
        stateLock.withLock { isMicStreaming }
    }

    func isMicSuspendedByPrivacyForTesting() -> Bool {
        stateLock.withLock { micSuspendedByPrivacy }
    }

    func setSessionAndMicActiveForTesting(
        sessionId: String = "test-session",
        visible: Bool = true,
        streaming: Bool = true,
        sttMode: VoiceSttMode = .server,
        micState: MicAudioState? = nil
    ) {
        let targetMicState = micState ?? (streaming ? .listening : .off)
        micCapture.setStateForTesting(targetMicState)
        stateLock.withLock {
            self.isStarted = true
            self.sessionId = sessionId
            self.isVisible = visible
            self.isMicStreaming = streaming
            self.voiceSttMode = sttMode
        }
    }

    func micCaptureStateForTesting() -> MicAudioState {
        micCapture.state
    }

    func suppressMicForPrivacyForTesting() {
        suppressMicForPrivacy()
    }

    func observePrivacyFrameMetadataForTesting(_ meta: [String: JSONValue]) {
        let (recovered, shouldResume) = stateLock.withLock { () -> (Bool, Bool) in
            let wasBlocked = voicePrivacy.blocked
            voicePrivacy.observe(meta)
            let didRecover = wasBlocked && !voicePrivacy.blocked
            let resume = didRecover && micSuspendedByPrivacy && isStarted &&
                sessionId != nil && isVisible
            if didRecover && !resume && !voicePrivacy.blocked && !isMicStreaming {
                micSuspendedByPrivacy = false
                micSuspendedManual = false
            }
            return (didRecover, resume)
        }
        if recovered {
            inputTap.quietTracker.reconcileAfterGap()
            if shouldResume {
                resumeMicAfterPrivacyClearanceIfEligible()
            }
        }
    }

    func triggerNativeTranscriberUnavailableForTesting(reason: String) {
        nativeTranscriber.onUnavailable?(reason)
    }

    func escapeContextForTesting() -> (engaged: Bool, taskActive: Bool) {
        inputTap.escapeContextProvider?() ?? (false, false)
    }

    func nativeEditorEscapeForTesting(at timestamp: TimeInterval, marked: Bool, speaking: Bool = false) -> ComposerEditor.Key {
        inputTap.setTTSSpeaking(speaking)
        return ComposerEditor.key(53, flags: [], marked: marked, repeated: false) {
            self.overlayController.onNativeEditorEscape?(timestamp)
        }
    }

    func isCaptureHibernatedForTesting() -> Bool {
        captureManager.isHibernated
    }

    func shouldObserveAXForTesting() -> Bool {
        stateLock.withLock { shouldObserveAXLocked() }
    }

    func triggerAXInvalidationForTesting(pid: pid_t, kind: ObservedAXEventKind) {
        invalidateAX(pid: pid, kind: kind)
    }

    func setSupportsAXRevisionForTesting(_ enabled: Bool, lastScanMs: Double? = nil) {
        stateLock.withLock {
            supportsAXRevision = enabled
            if let lastScanMs {
                _ = axObservations.beginScan(at: lastScanMs)
            }
        }
    }

    func isAXScanScheduledForTesting() -> (scheduled: Bool, delayed: Bool) {
        stateLock.withLock { (axScanScheduled, axScheduledIsDelayed) }
    }

    func simulateStaleAXScanInvocationForTesting(forceFrameSeq: UInt64) -> (scheduled: Bool, forceSeq: UInt64?) {
        let staleGen = stateLock.withLock { () -> UInt64 in
            let old = axScheduledGeneration
            axScheduledGeneration &+= 1
            axScanScheduled = true
            axScheduledIsDelayed = false
            axForceSequence = forceFrameSeq
            return old
        }
        runNextAXScan(expectedGeneration: staleGen)
        return stateLock.withLock { (axScanScheduled, axForceSequence) }
    }

    func enqueueAXQueueBlockForTesting(_ block: @escaping @Sendable () -> Void) {
        axQueue.async(execute: block)
    }

    func setSimulatedStreamActiveForTesting(_ active: Bool) {
        captureManager.setSimulatedStreamActiveForTesting(active)
    }

    /// Arms physical-HID takeover tracking under `interruptionLock -> stateLock` so
    /// a cancelled or post-terminal command can never re-arm `isDrivingTurn` or leak
    /// `turnHasPhysicalHID` into a subsequent turn [WHI-2025].
    /// Returns `true` when this call newly flipped `turnHasPhysicalHID` from `false` to `true`.
    @discardableResult
    func markPhysicalHIDStartedForActiveTurn(expectedGeneration: UInt64? = nil) -> Bool {
        interruptionLock.withLock {
            if let expectedGeneration,
               commandExecutor.currentCancellationGeneration() != expectedGeneration {
                return false
            }
            let (shouldDrive, newlyArmed) = stateLock.withLock { () -> (Bool, Bool) in
                guard currentMode == .drive, !voicePrivacy.blocked else { return (false, false) }
                // Never persist `turnHasPhysicalHID = true` across a terminal/paused boundary.
                if Self.isTerminalTurnState(taskState) || taskState == .paused {
                    return (expectedGeneration == nil, false)
                }
                let wasArmed = turnHasPhysicalHID
                turnHasPhysicalHID = true
                return (true, !wasArmed)
            }
            if shouldDrive {
                setDrivingTurnActive(true)
            }
            return newlyArmed
        }
    }

    func turnHasPhysicalHIDForTesting() -> Bool {
        stateLock.withLock { turnHasPhysicalHID }
    }

    func invokeGuardianInputForTesting(hardwareTab: Bool) -> Bool {
        inputTap.onGuardianInput?(hardwareTab) ?? false
    }

    func isDrivingTurnForTesting() -> Bool {
        inputTap.isDrivingTurnForTesting()
    }

    func observedAXPIDForTesting() -> pid_t {
        axObserverMonitor.currentObservedPID()
    }

    func enqueueAXObservationForTesting(frameSeq: UInt64, pid: pid_t, bundleID: String) -> Bool {
        let target = AXObservationQueue.Target(
            bundleID: bundleID,
            pid: pid,
            background: false
        )
        let req = stateLock.withLock { () -> AXObservationQueue.Request? in
            guard shouldObserveAXLocked() else { return nil }
            return axObservations.enqueue(frameSeq: frameSeq, captureMs: SkydiveProtocolConstants.monotonicNowMs(), target: target)
        }
        return req != nil
    }

    func pushPermissionsIfChangedForTesting() {
        pushPermissionsIfChanged()
    }

    func isDisplayLockedForTesting() -> (locked: Bool, displayID: CGDirectDisplayID?) {
        (captureManager.isDisplayLocked, captureManager.currentLockedDisplayID)
    }

    func configureCaptureForStaticPeekTesting(
        activeDisplayID: CGDirectDisplayID,
        knownDisplayIDs: [CGDirectDisplayID],
        frameGen: UInt64,
        mockStaticPeek: (@Sendable (_ displayID: CGDirectDisplayID, _ requestId: String, _ tier: TileBudgetTier) -> (jpeg: Data, width: Int, height: Int, rect: CGRect, scale: Double)?)?
    ) {
        captureManager.configureForPeekCoalescingTesting(
            isRunning: true,
            mode: .drive,
            activeDisplayID: activeDisplayID,
            knownDisplayIDs: knownDisplayIDs,
            isSwitching: false,
            frameGen: frameGen
        )
        captureManager.secondaryStaticPeekMockForTesting = mockStaticPeek
        captureManager.setDisplayLock(locked: true, displayID: activeDisplayID)
    }

    func currentCapturePeekStateForTesting() -> (pendingPeek: (id: CGDirectDisplayID, request: String)?, pendingStreamSwitch: Bool, frameGen: UInt64) {
        captureManager.currentPeekStateForTesting()
    }

    func simulateInFlightCaptureForTesting() -> @Sendable () -> Void {
        captureManager.simulateInFlightCaptureForTesting()
    }

    func simulateFrontmostApplicationActivationForTesting(
        bundleID: String?,
        localizedName: String?,
        pid: pid_t? = 4242
    ) {
        handleFrontmostApplicationActivated(
            bundleID: bundleID,
            localizedName: localizedName,
            pid: pid
        )
    }

    func triggerUserTakeoverForTesting(scope: InputNackScope = .pointer) {
        triggerUserTakeover(scope: scope)
    }

    func recordPointerActivityForTesting(
        nowMs: Double = SkydiveProtocolConstants.monotonicNowMs(),
        pointerQuietMs: Double? = nil
    ) {
        if let pointerQuietMs {
            inputTap.quietTracker.updateQuietPeriods(pointerMs: pointerQuietMs)
        }
        inputTap.quietTracker.recordHumanEvent(channel: .pointer, nowMs: nowMs)
    }

    func canSubmitFinalizedNativeSpeechForTesting(
        capturedMode: SkydiveMode,
        capturedBackgroundPID: pid_t? = nil,
        frontmostBundleID: String?,
        frontmostLocalizedName: String?
    ) -> Bool {
        canSubmitFinalizedNativeSpeech(
            capturedMode: capturedMode,
            capturedBackgroundPID: capturedBackgroundPID,
            frontmostOverrideForTesting: (bundleID: frontmostBundleID, localizedName: frontmostLocalizedName)
        )
    }

    func isMicInterruptedForTesting() -> Bool {
        micCapture.interrupted
    }

    func lastRequestedBannerForTesting() -> String? {
        overlayController.lastRequestedBannerForTesting
    }

    func clearLastRequestedBannerForTesting() {
        overlayController.clearLastRequestedBannerForTesting()
    }

    func setBoundBackgroundTargetForTesting(bundleID: String?, pid: pid_t?) {
        commandExecutor.setBoundTarget(bundleID: bundleID, pid: pid)
    }

    func submitVoiceTextForTesting(_ text: String) {
        submitUserText(text, source: "voice")
    }

    private func emitCaptureState(
        state: String,
        generation: UInt64,
        drainedCommands: Int,
        drainedInspects: Int,
        reason: String?,
        requestId: String? = nil,
        frameGen: UInt64? = nil
    ) {
        var payload: [String: JSONValue] = [
            "state": .string(state),
            "generation": .int(Int64(bitPattern: generation & 0x7fff_ffff_ffff_ffff)),
            "drained_commands": .int(Int64(max(0, drainedCommands))),
            "drained_inspects": .int(Int64(max(0, drainedInspects))),
        ]
        if let frameGen {
            payload["frame_gen"] = .int(Int64(bitPattern: frameGen & 0x7fff_ffff_ffff_ffff))
        }
        if let reason, !reason.isEmpty {
            payload["reason"] = .string(reason)
        }
        if let requestId, !requestId.isEmpty {
            payload["request_id"] = .string(requestId)
        }
        socketClient.sendText(type: "capture.state", data: payload)
    }

    /// Host disable survives idle wakes and revokes the previous input lease.
    /// Return true when an explicit enable should restart a suspended session.
    @discardableResult
    private func setHostEnabled(_ enabled: Bool, requestID: String? = nil) -> Bool {
        let previous = stateLock.withLock {
            let previous = hostEnabled
            hostEnabled = enabled
            if !enabled {
                isVisible = false
                actuatorLease.revokeCurrentTurn()
                pointerLeaseEpoch = nil
                hostMicrophone.cancelStart()
                invalidateSpeechFocusLocked()
                axPendingSubmissionUntilMs = 0
                coordinatorCapturePowerGen &+= 1
                coordinatorCaptureWantsHibernate = true
            }
            return previous
        }
        captureManager.setHostEnabled(enabled)
        guard !enabled else { return !previous }
        inputTap.setComposerCapturingText(false)
        overlayController.setVisibility(visible: false, openComposer: false)
        overlayController.hideReplyBubble()
        overlayController.hideUserCaption()
        runOnMain { [weak self] in
            guard let self, self.stateLock.withLock({ self.isStarted && !self.hostEnabled }) else { return }
            self.shortcutLink.install("none")
        }
        socketClient.invalidateQueuedCapture()
        cancelActiveExecutionFromHost()
        commandExecutor.resetHostSpeechHold()
        stopMicIfNeeded(commit: false)
        syncAXObserverForActivityState()
        axBuilder.clearTables()
        // An explicit disable must also work while the capsule is visible.
        captureManager.drainAndHibernate { [weak self] stopped, generation, drained in
            guard let self, stopped else { return }
            self.commandQueue.async { [weak self] in
                guard let self, self.stateLock.withLock({ !self.hostEnabled }),
                      self.captureManager.currentPowerGeneration == generation else { return }
                self.emitCaptureState(state: "hibernated", generation: generation, drainedCommands: 0,
                                      drainedInspects: drained, reason: "host_disabled", requestId: requestID)
            }
        }
        return false
    }

    private func handleCapturePower(_ data: [String: JSONValue]) {
        let targetState = data["state"]?.stringValue ?? "active"
        let reason = data["reason"]?.stringValue
        let requestId = data["request_id"]?.stringValue
        if let enabled = data["enabled"]?.boolValue {
            guard !enabled || targetState == "active" else { return }
            if setHostEnabled(enabled, requestID: requestId),
               let shortcut = stateLock.withLock({ requestedLauncherShortcut }) {
                installShortcut(shortcut)
            }
        }
        guard stateLock.withLock({ hostEnabled }) else { return }
        let drainTimeoutMs = data["drain_timeout_ms"]?.doubleValue ?? 1_500.0
        let allowWhenVisible = data["allow_when_visible"]?.boolValue ?? (reason == "idle_visible")
        if targetState == "hibernate" {
            requestIdleCaptureHibernate(
                reason: reason ?? "host_request",
                drainTimeoutMs: drainTimeoutMs,
                requestId: requestId,
                allowWhenVisible: allowWhenVisible
            )
        } else {
            wakeCaptureIfNeeded(reason: reason ?? "host_request", requestId: requestId)
        }
    }

    func wakeCaptureIfNeeded(reason: String, requestId: String? = nil) {
        let wake = stateLock.withLock {
            () -> (Bool, Bool, [@Sendable () -> Void])? in
            guard hostEnabled else { return nil }
            coordinatorCapturePowerGen &+= 1
            coordinatorCaptureWantsHibernate = false
            let cbs = commandDrainCallbacks
            commandDrainCallbacks.removeAll()
            return (isStarted && sessionId != nil && !voicePrivacy.awaitingUnlock, captureEnabledFromSession, cbs)
        }
        guard let (started, captureEnabled, flushCbs) = wake else { return }
        for cb in flushCbs { cb() }
        // Cancel any in-flight ScreenCaptureManager drain before the `isStreamActive` fast-path
        // return so an active stream waiting on an in-flight inspect cannot silently hibernate.
        captureManager.cancelPendingHibernateDrain()
        guard !captureManager.isStreamActive else { return }
        let screenGranted = permissionsManager.currentStatus().screenRecording == "granted"
        let shouldStartStream = started && captureEnabled && screenGranted &&
            privacyPolicy.evaluate(frontmostBundleID: NSWorkspace.shared.frontmostApplication?.bundleIdentifier) == .allowed
        guard captureManager.isHibernated || shouldStartStream else {
            return
        }
        let res = captureManager.wakeFromHibernate(startStream: shouldStartStream)
        syncAXObserverForActivityState()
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
    /// When `allowWhenVisible == true`, hibernation is permitted even while the capsule is visible
    /// on screen provided no task turn, microphone stream, pending text submission, or command is active.
    public func requestIdleCaptureHibernate(
        reason: String,
        drainTimeoutMs: Double = 1_500.0,
        requestId: String? = nil,
        allowWhenVisible: Bool = false,
        completion: (@Sendable (Bool) -> Void)? = nil
    ) {
        let totalBudgetMs = max(20.0, min(10_000.0, drainTimeoutMs))
        let startedAtMs = SkydiveProtocolConstants.monotonicNowMs()
        let (myCoordGen, hasInFlightCmd, permitted) = stateLock.withLock {
            () -> (UInt64, Bool, Bool) in
            let busy = pendingCommands > 0
            let allowed: Bool
            if allowWhenVisible {
                allowed = !shouldObserveAXLocked(nowMs: startedAtMs) && !busy
            } else {
                allowed = !isVisible
            }
            // Only bump coordinatorCapturePowerGen when this request is actually permitted
            // so a refused request cannot cancel an already-draining valid hibernate.
            guard allowed else {
                return (coordinatorCapturePowerGen, busy, false)
            }
            coordinatorCapturePowerGen &+= 1
            coordinatorCaptureWantsHibernate = true
            return (coordinatorCapturePowerGen, busy, true)
        }
        if !permitted {
            emitCaptureState(
                state: captureManager.isHibernated ? "hibernated" : "active",
                generation: captureManager.currentPowerGeneration,
                drainedCommands: 0,
                drainedInspects: captureManager.inFlightCapturesCount,
                reason: "hibernate_refused",
                requestId: requestId
            )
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
            let (genMatched, activityForbids, wantsHibernate) = self.stateLock.withLock { () -> (Bool, Bool, Bool) in
                let forbidden = allowWhenVisible
                    ? (self.shouldObserveAXLocked() || self.pendingCommands > 0)
                    : self.isVisible
                return (self.coordinatorCapturePowerGen == myCoordGen, forbidden, self.coordinatorCaptureWantsHibernate)
            }
            guard genMatched && !activityForbids else {
                if activityForbids || !wantsHibernate {
                    self.emitCaptureState(
                        state: self.captureManager.isHibernated ? "hibernated" : "active",
                        generation: self.captureManager.currentPowerGeneration,
                        drainedCommands: 0,
                        drainedInspects: self.captureManager.inFlightCapturesCount,
                        reason: "hibernate_refused",
                        requestId: requestId
                    )
                }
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
                let (genMatchedAtEnd, activityForbidsAtEnd, wantsHibernateAtEnd) = self.stateLock.withLock { () -> (Bool, Bool, Bool) in
                    let forbidden = allowWhenVisible
                        ? (self.shouldObserveAXLocked() || self.pendingCommands > 0)
                        : self.isVisible
                    return (self.coordinatorCapturePowerGen == myCoordGen, forbidden, self.coordinatorCaptureWantsHibernate)
                }
                guard genMatchedAtEnd && !activityForbidsAtEnd && hibernated else {
                    if activityForbidsAtEnd || (hibernated && !wantsHibernateAtEnd) {
                        self.wakeCaptureIfNeeded(reason: "woken_during_capture_drain")
                    }
                    // Yield silently only when superseded by a newer hibernate request
                    // (`!genMatchedAtEnd && wantsHibernateAtEnd`); wake-cancelled or
                    // activity-forbid drains still settle immediately with `hibernate_refused`.
                    if activityForbidsAtEnd || (genMatchedAtEnd && !hibernated) || (!genMatchedAtEnd && !wantsHibernateAtEnd) {
                        self.emitCaptureState(
                            state: self.captureManager.isHibernated ? "hibernated" : "active",
                            generation: self.captureManager.currentPowerGeneration,
                            drainedCommands: 0,
                            drainedInspects: self.captureManager.inFlightCapturesCount,
                            reason: "hibernate_refused",
                            requestId: requestId
                        )
                    }
                    completion?(false)
                    return
                }
                self.syncAXObserverForActivityState()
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
        let cmdTimer = DispatchSource.makeTimerSource(queue: .global(qos: .utility))

        let finishCommandDrain: @Sendable (_ timedOut: Bool) -> Void = { [weak self] timedOut in
            let first = cmdSettled.withLock { cmdDone -> Bool in
                guard !cmdDone else { return false }
                cmdDone = true
                return true
            }
            guard first else { return }
            cmdTimer.cancel()
            if timedOut {
                // A serial worker may still be dispatching. Never report a
                // hibernated capture before its sole receipt has been queued.
                self?.stateLock.withLock { self?.activeSettler }?.cancel()
                completion?(false)
                return
            }
            proceedToCaptureDrain()
        }

        cmdTimer.schedule(deadline: .now() + .milliseconds(Int(cmdBudgetMs.rounded(.up))))
        cmdTimer.setEventHandler {
            finishCommandDrain(true)
        }
        cmdTimer.resume()

        let alreadyIdle = stateLock.withLock { () -> Bool in
            if coordinatorCapturePowerGen != myCoordGen || pendingCommands == 0 {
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

    private func releaseHeldInputsAtTurnBoundary(cancelID: String? = nil, verifyNeutral: Bool = false) {
        if !modifierTracker.snapshotHeld().isEmpty {
            _ = modifierTracker.releaseIfPermitted()
        }
        // A hold may finish concurrently with the terminal label. Use the
        // original recipients, never the currently focused app or display.
        commandQueue.async { [weak self] in
            guard let self else { return }
            let ok = Self.releasePendingInputs(self.modifierTracker, state: self.stateLock.withLock { self.taskState },
                                               strict: cancelID != nil)
            if let cancelID {
                var data: [String: JSONValue] = ["cancel_id": .string(cancelID), "ok": .bool(ok)]
                if verifyNeutral {
                    let probe = self.neutralProbeOverrideForTesting ?? { DesktopActuatorFileLock().verifyNeutral() }
                    let neutral = ok && probe() == true
                    data["ok"] = .bool(neutral)
                    data["neutral"] = .bool(neutral)
                }
                self.socketClient.sendText(type: "turn.cancelled", data: data)
            }
        }
    }

    @discardableResult
    static func releasePendingInputs(_ tracker: ModifierTracker, state: BuddyState, strict: Bool = false) -> Bool {
        // A strict stop can reach the command queue before the terminal label.
        if (strict || isTerminalTurnState(state)) && !tracker.snapshotHeld().isEmpty {
            _ = tracker.releaseIfPermitted()
        }
        return tracker.snapshotHeld().isEmpty
    }

    public func isOverlayVisibleForTesting() -> Bool {
        stateLock.withLock { isVisible }
    }

    public func markKeyDownForTesting(_ key: String, code: CGKeyCode) {
        modifierTracker.enableHeadlessTestingRelease()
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
        if args.dropFirst().elementsEqual(["--verify-input-idle"]) {
            let probe = DesktopActuatorFileLock()
            for _ in 0..<20 {
                if probe.verifyIdle() {
                    print("skydive-input-idle-v1")
                    return
                }
                Thread.sleep(forTimeInterval: 0.2)
            }
            exit(3)
        }
        if args.contains("--version") {
            let ver = Bundle.main.infoDictionary?["CFBundleShortVersionString"] as? String ?? "0.1.0"
            print("LingerSkydiveOverlay \(ver)")
            return
        }

        let env = ProcessInfo.processInfo.environment
        unsetenv("SKYDIVE_CONTROL_TOKEN")
        unsetenv("SKYDIVE_SETTINGS_SOCKET")
        unsetenv("SKYDIVE_SETTINGS_TOKEN")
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
            fputs("error: control authentication unavailable\n", stderr)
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

        coordinator.attachSettings(HostSettingsSocket(environment: env))
        coordinator.start()
        withExtendedLifetime(coordinator) { app.run() }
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

/// A partial can stop the current utterance, never submit a new instruction.
struct SpeechFocus<Handle> {
    let sequence: UInt64
    let target: AXSnapshotBuilder.FocusIdentity<Handle>

    func matches(sequence: UInt64, live: AXSnapshotBuilder.FocusIdentity<Handle>?,
                 equal: (Handle, Handle) -> Bool) -> Bool {
        sequence > 0 && self.sequence == sequence && target.window != nil &&
            target.matches(live, equal: equal)
    }
}

struct SpeechStopWindow {
    private(set) var onset: UInt64?
    private(set) var consumed = false
    private var resumed = false

    static func isStop(_ text: String) -> Bool {
        guard text.utf16.count <= 128 else { return false }
        let segments = text.lowercased().components(separatedBy: CharacterSet(charactersIn: ".,!\u{3002}\u{ff0c}\u{ff01}"))
            .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }.filter { !$0.isEmpty }
        let stops = ["stop", "cancel", "\u{505c}", "\u{505c}\u{6b62}", "\u{505c}\u{4e0b}", "\u{53d6}\u{6d88}"]
        return !segments.isEmpty && segments.allSatisfy { stops.contains($0) }
    }

    mutating func begin(_ sequence: UInt64) {
        onset = sequence
        consumed = false
        resumed = false
    }

    mutating func resume() { resumed = true }

    mutating func claim(_ text: String, current: String?, sequence: UInt64, alternate: Bool = false) -> Bool {
        guard onset == sequence, !consumed, !(alternate && resumed),
              current == text, Self.isStop(text) else { return false }
        consumed = true
        return true
    }

    mutating func end() { onset = nil }
}
