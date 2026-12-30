import AppKit
import Carbon
import CryptoKit
import Darwin
import Foundation
import XCTest
@testable import SkydiveKit

@available(macOS 14.0, *)
final class ParityConvergenceFixesTests: XCTestCase {
    private static func wsAcceptKey(for clientKey: String) -> String {
        let magic = clientKey + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"
        let digest = Insecure.SHA1.hash(data: Data(magic.utf8))
        return Data(digest).base64EncodedString()
    }

    private final class MockControlServer: @unchecked Sendable {
        let sockPath: String
        private let dir: URL
        private let listenFD: Int32
        private let lock = NSLock()
        private var envelopes: [WireEnvelope] = []
        private var binaryFrames: [MediaFrame] = []
        private var onEnvelope: (@Sendable (WireEnvelope) -> Void)?

        init(onEnvelope: (@Sendable (WireEnvelope) -> Void)? = nil) throws {
            self.onEnvelope = onEnvelope
            self.dir = FileManager.default.temporaryDirectory
                .appendingPathComponent("sd-parity-\(UUID().uuidString.prefix(8))")
            try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
            self.sockPath = dir.appendingPathComponent("c.sock").path
            let fd = Darwin.socket(AF_UNIX, SOCK_STREAM, 0)
            XCTAssertGreaterThanOrEqual(fd, 0)
            self.listenFD = fd

            var addr = sockaddr_un()
            addr.sun_family = sa_family_t(AF_UNIX)
            let pathBytes = Array(sockPath.utf8CString)
            withUnsafeMutablePointer(to: &addr.sun_path) { ptr in
                ptr.withMemoryRebound(to: CChar.self, capacity: pathBytes.count) { dst in
                    for i in 0..<pathBytes.count { dst[i] = pathBytes[i] }
                }
            }
            let bindRes = withUnsafePointer(to: &addr) { ptr in
                ptr.withMemoryRebound(to: sockaddr.self, capacity: 1) { sa in
                    Darwin.bind(fd, sa, socklen_t(MemoryLayout<sockaddr_un>.size))
                }
            }
            XCTAssertEqual(bindRes, 0)
            XCTAssertEqual(Darwin.listen(fd, 2), 0)

            DispatchQueue.global(qos: .userInitiated).async { [weak self] in
                self?.acceptAndServe()
            }
        }

        deinit {
            Darwin.close(listenFD)
            try? FileManager.default.removeItem(at: dir)
        }

        func snapshotEnvelopes() -> [WireEnvelope] {
            lock.lock()
            defer { lock.unlock() }
            return envelopes
        }

        func snapshotBinaryFrames() -> [MediaFrame] {
            lock.lock()
            defer { lock.unlock() }
            return binaryFrames
        }

        private func acceptAndServe() {
            let clientFD = Darwin.accept(listenFD, nil, nil)
            guard clientFD >= 0 else { return }
            defer { Darwin.close(clientFD) }

            var reqBuf = [UInt8](repeating: 0, count: 4096)
            let n = Darwin.read(clientFD, &reqBuf, reqBuf.count)
            guard n > 0,
                  let req = String(bytes: reqBuf[0..<n], encoding: .utf8),
                  let keyLine = req.split(separator: "\r\n")
                    .first(where: { $0.lowercased().hasPrefix("sec-websocket-key:") }) else {
                return
            }
            let key = keyLine.split(separator: ":", maxSplits: 1)[1].trimmingCharacters(in: .whitespaces)
            let accept = ParityConvergenceFixesTests.wsAcceptKey(for: key)
            let response = "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: \(accept)\r\n\r\n"
            _ = response.utf8CString.withUnsafeBufferPointer { ptr in
                Darwin.write(clientFD, ptr.baseAddress, ptr.count - 1)
            }

            var pending = Data()
            while true {
                var buf = [UInt8](repeating: 0, count: 8192)
                let rn = Darwin.read(clientFD, &buf, buf.count)
                if rn <= 0 { break }
                pending.append(contentsOf: buf[0..<rn])
                while pending.count >= 2 {
                    let opcode = pending[0] & 0x0F
                    let b1 = pending[1]
                    var offset = 2
                    var len = Int(b1 & 0x7F)
                    if len == 126 {
                        guard pending.count >= 4 else { break }
                        len = (Int(pending[2]) << 8) | Int(pending[3])
                        offset = 4
                    } else if len == 127 {
                        guard pending.count >= 10 else { break }
                        var l64: UInt64 = 0
                        for i in 2..<10 { l64 = (l64 << 8) | UInt64(pending[i]) }
                        len = Int(l64)
                        offset = 10
                    }
                    let masked = (b1 & 0x80) != 0
                    let maskLen = masked ? 4 : 0
                    let total = offset + maskLen + len
                    guard pending.count >= total else { break }
                    var payload = pending.subdata(in: (offset + maskLen)..<total)
                    if masked {
                        let mask = Array(pending[offset..<(offset + 4)])
                        for i in 0..<payload.count { payload[i] ^= mask[i % 4] }
                    }
                    pending.removeSubrange(0..<total)
                    if opcode == 0x01, let env = try? WireEnvelope.decode(payload) {
                        let cb: (@Sendable (WireEnvelope) -> Void)? = lock.withLock {
                            envelopes.append(env)
                            return onEnvelope
                        }
                        cb?(env)
                    } else if opcode == 0x02, let media = try? MediaFrameCodec.decode(payload) {
                        lock.withLock {
                            binaryFrames.append(media)
                        }
                    }
                }
            }
        }
    }

    func testDisabledSessionRejectsCommandsAndWakeupsButAllowsCleanupAndExplicitEnable() throws {
        let ready = expectation(description: "connected")
        let completed = expectation(description: "old, cleanup and fresh receipts")
        completed.expectedFulfillmentCount = 3
        let server = try MockControlServer { envelope in
            if envelope.type == "auth" { ready.fulfill() }
            if envelope.type == "computer.command.results" { completed.fulfill() }
        }
        let coordinator = SkydiveCoordinator(socketPath: server.sockPath, authToken: "fixture",
                                             shouldExitOnStop: false, allowDemoCapture: false)
        coordinator.connectSocketOnlyForTesting()
        defer { coordinator.stop() }
        wait(for: [ready], timeout: 3)
        func send(_ type: String, _ data: [String: JSONValue]) {
            coordinator.handleEnvelopeForTesting(WireEnvelope(type: type, id: "fixture", seq: 1, ts: 1, data: data))
        }
        func grant(_ epoch: Int64) {
            send("session.lease", ["session_id": .string("s"), "owner": .string("skydive"),
                                   "lease_id": .string("l"), "epoch": .int(epoch),
                                   "expires_at_ms": .double(Date().timeIntervalSince1970 * 1000 + 20_000)])
        }
        let session: [String: JSONValue] = ["session_id": .string("s"), "mode": .string("dry-run"),
            "capabilities": .array([.string("lease.actuator_epoch")])]
        send("session.created", session.merging(["enabled": .bool(false)]) { _, new in new })
        XCTAssertTrue(coordinator.isCaptureHibernatedForTesting())
        send("capture.power", ["state": .string("active"), "reason": .string("late_inspect")])
        grant(4)
        XCTAssertNil(coordinator.currentActuatorLeaseStateForTesting().owner)
        send("computer.commands", ["mode": .string("dry-run"), "cmd_id": .string("old"), "cmds": .array([])])
        send("computer.commands", ["mode": .string("drive"), "cmd_id": .string("release"), "cmds": .array([
            .object(["line": .string("release all"), "verb": .string("release"), "args": .array([.string("all")])])
        ])])
        XCTAssertTrue(coordinator.isCaptureHibernatedForTesting())
        send("capture.power", ["enabled": .bool(true), "state": .string("active"), "reason": .string("host_enabled")])
        XCTAssertFalse(coordinator.isCaptureHibernatedForTesting())
        grant(4)
        XCTAssertNil(coordinator.currentActuatorLeaseStateForTesting().owner)
        grant(5)
        XCTAssertEqual(coordinator.currentActuatorLeaseStateForTesting().epoch, 5)
        send("computer.commands", ["mode": .string("dry-run"), "cmd_id": .string("new"), "cmds": .array([])])
        wait(for: [completed], timeout: 2)
        let receipts = server.snapshotEnvelopes().filter { $0.type == "computer.command.results" }
        XCTAssertEqual(receipts.map { $0.data["cmd_id"] }, [.string("old"), .string("release"), .string("new")])
        XCTAssertEqual(receipts.first?.data["error"], .string("disabled"))
        XCTAssertEqual(receipts.map { $0.data["ok"] }, [.bool(false), .bool(true), .bool(true)])

        coordinator.markKeyDownForTesting("a", code: 0)
        coordinator.setSimulatedStreamActiveForTesting(true)
        send("capture.power", ["enabled": .bool(false), "state": .string("hibernate"), "reason": .string("host_disabled")])
        XCTAssertTrue(coordinator.snapshotHeldInputsForTesting().isEmpty)
        XCTAssertTrue(coordinator.isCaptureHibernatedForTesting())
        XCTAssertNil(coordinator.currentActuatorLeaseStateForTesting().owner)
        coordinator.wakeCaptureIfNeeded(reason: "input_text")
        XCTAssertTrue(coordinator.isCaptureHibernatedForTesting())
        send("session.created", session)
        grant(5)
        XCTAssertNil(coordinator.currentActuatorLeaseStateForTesting().owner)
        grant(6)
        XCTAssertEqual(coordinator.currentActuatorLeaseStateForTesting().epoch, 6)
        XCTAssertFalse(coordinator.isCaptureHibernatedForTesting())
    }

    func testDisableWhileVisibleCannotBeUndoneByALateWakeDuringDrain() {
        let coordinator = SkydiveCoordinator(socketPath: "/tmp/skydive-no-server.sock", authToken: "fixture",
                                             shouldExitOnStop: false, allowDemoCapture: false)
        defer { coordinator.stop() }
        coordinator.setSessionAndMicActiveForTesting(visible: true, streaming: false)
        coordinator.setSimulatedStreamActiveForTesting(true)
        let release = coordinator.simulateInFlightCaptureForTesting()
        coordinator.handleEnvelopeForTesting(WireEnvelope(type: "capture.power", id: "disable", seq: 1, ts: 1,
            data: ["enabled": .bool(false), "state": .string("hibernate"), "reason": .string("host_disabled")]))
        XCTAssertFalse(coordinator.isCaptureHibernatedForTesting())
        coordinator.wakeCaptureIfNeeded(reason: "voice_speech_onset")
        release()
        XCTAssertTrue(coordinator.isCaptureHibernatedForTesting())
        XCTAssertFalse(coordinator.shouldObserveAXForTesting())
        coordinator.handleEnvelopeForTesting(WireEnvelope(type: "capture.power", id: "resume", seq: 2, ts: 2,
            data: ["enabled": .bool(true), "state": .string("active"), "reason": .string("host_enabled")]))
        XCTAssertFalse(coordinator.isCaptureHibernatedForTesting())
    }

    func testStrictTurnCancelOnReconnectRequiresPositiveGlobalNeutrality() throws {
        let ready = expectation(description: "connected")
        let replies = expectation(description: "reconnect probes and ordinary stop")
        replies.expectedFulfillmentCount = 4
        let server = try MockControlServer { envelope in
            if envelope.type == "auth" { ready.fulfill() }
            if envelope.type == "turn.cancelled" { replies.fulfill() }
        }
        let coordinator = SkydiveCoordinator(socketPath: server.sockPath, authToken: "fixture", shouldExitOnStop: false)
        coordinator.enforcePostInterruptReobservation = false
        final class Probe: @unchecked Sendable {
            let lock = NSLock()
            var remaining: [Bool?] = [false, nil, true]
            func read() -> Bool? { lock.withLock {
                guard !remaining.isEmpty else { XCTFail("ordinary cancel sampled global input"); return nil }
                return remaining.removeFirst()
            } }
        }
        let probe = Probe()
        coordinator.neutralProbeOverrideForTesting = { probe.read() }
        coordinator.connectSocketOnlyForTesting()
        defer { coordinator.stop() }
        wait(for: [ready], timeout: 3)
        XCTAssertTrue(coordinator.snapshotHeldInputsForTesting().isEmpty)
        for id in ["held", "ordinary", "unavailable", "clear"] {
            var data: [String: JSONValue] = ["cancel_id": .string(id), "reason": .string("user_esc")]
            if id != "ordinary" { data["verify_neutral"] = .bool(true) }
            coordinator.handleEnvelopeForTesting(WireEnvelope(type: "turn.cancel", id: id, seq: 1, ts: 1, data: data))
        }
        wait(for: [replies], timeout: 3)
        let result = server.snapshotEnvelopes().filter { $0.type == "turn.cancelled" }.map(\.data)
        XCTAssertEqual(result.map { $0["cancel_id"] }, [.string("held"), .string("ordinary"), .string("unavailable"), .string("clear")])
        XCTAssertEqual(result.map { $0["ok"] }, [.bool(false), .bool(true), .bool(false), .bool(true)])
        XCTAssertEqual(result.map { $0["neutral"] }, [.bool(false), nil, .bool(false), .bool(true)])
        XCTAssertTrue(probe.lock.withLock { probe.remaining.isEmpty })
        XCTAssertTrue(coordinator.snapshotHeldInputsForTesting().isEmpty)
    }

    func testStrictTurnCancelAcknowledgesAfterQueuedCommandsAndHoldsDrain() throws {
        let ready = expectation(description: "connected")
        let drained = expectation(description: "strict cancel acknowledged")
        let server = try MockControlServer { envelope in
            if envelope.type == "auth" { ready.fulfill() }
            if envelope.type == "turn.cancelled" { drained.fulfill() }
        }
        let coordinator = SkydiveCoordinator(socketPath: server.sockPath, authToken: "fixture", shouldExitOnStop: false)
        coordinator.enforcePostInterruptReobservation = false
        coordinator.connectSocketOnlyForTesting()
        defer { coordinator.stop() }
        wait(for: [ready], timeout: 3)
        func send(_ type: String, _ data: [String: JSONValue]) {
            coordinator.handleEnvelopeForTesting(WireEnvelope(type: type, id: "fixture", seq: 1, ts: 1, data: data))
        }
        func grant(_ epoch: Int64) {
            send("session.lease", ["session_id": .string("s"), "owner": .string("skydive"),
                                   "lease_id": .string("l"), "epoch": .int(epoch),
                                   "expires_at_ms": .double(Date().timeIntervalSince1970 * 1000 + 20_000)])
        }
        send("session.created", ["session_id": .string("s"), "mode": .string("dry-run"),
                                 "capabilities": .array([.string("lease.actuator_epoch")])])
        grant(3)
        send("turn.cancel", ["reason": .string("voice_correction")])
        send("turn.cancel", ["cancel_id": .int(1)])
        XCTAssertEqual(coordinator.currentActuatorLeaseStateForTesting().epoch, 3)
        send("computer.label.updated", ["state": .string("working")])
        coordinator.markKeyDownForTesting("a", code: 0)
        send("computer.commands", ["mode": .string("dry-run"), "cmd_id": .string("old"), "cmds": .array([])])
        send("turn.cancel", ["cancel_id": .string("stop-1"), "turn_id": .string("turn-1")])
        grant(3)
        XCTAssertNil(coordinator.currentActuatorLeaseStateForTesting().owner)
        grant(4)
        XCTAssertEqual(coordinator.currentActuatorLeaseStateForTesting().epoch, 4)
        wait(for: [drained], timeout: 2)
        let events = server.snapshotEnvelopes()
        let results = events.filter { ["computer.command.results", "turn.cancelled"].contains($0.type) }
        XCTAssertTrue(SkydiveProtocolConstants.companionCapabilities.contains("turn_cancel_ack"))
        XCTAssertEqual(results.map(\.type), ["computer.command.results", "turn.cancelled"])
        XCTAssertEqual(results.first?.data["cmd_id"], .string("old"))
        XCTAssertEqual(results.last?.data["cancel_id"], .string("stop-1"))
        XCTAssertEqual(results.last?.data["ok"], .bool(true))
        XCTAssertTrue(coordinator.snapshotHeldInputsForTesting().isEmpty)
    }

    // MARK: - 1. Server Mode Emits Zero Companion RMS `voice.*` While Native Still Endpoints + Speech Unconfirmed + Reversible Privacy Mic

    func testServerSttModeEmitsZeroClientRmsVoiceSignalsWhileNativeModeEndpointsCleanly() throws {
        let nativeSignalsArrived = expectation(description: "native mode emits onset, pause, resumed")
        final class FulfillOnce: @unchecked Sendable {
            let lock = NSLock()
            var nativeCount = 0
            var fulfilled = false
        }
        let state = FulfillOnce()
        let server = try MockControlServer { env in
            guard env.type.hasPrefix("voice.") else { return }
            let done = state.lock.withLock { () -> Bool in
                state.nativeCount += 1
                guard state.nativeCount >= 3, !state.fulfilled else { return false }
                state.fulfilled = true
                return true
            }
            if done { nativeSignalsArrived.fulfill() }
        }

        let coordinator = SkydiveCoordinator(
            socketPath: server.sockPath,
            authToken: "tok-server-vad",
            appVersion: "0.1.0",
            shouldExitOnStop: false
        )
        coordinator.connectSocketOnlyForTesting()
        Thread.sleep(forTimeInterval: 0.15)

        // Configure `.server` STT mode (Host SileroVAD is sole authority).
        coordinator.handleEnvelopeForTesting(WireEnvelope(
            type: "session.created",
            id: "sess-1",
            seq: 1,
            ts: 10,
            data: [
                "session_id": .string("s-server-vad"),
                "mode": .string("dry-run"),
                "voice_stt_mode": .string("server"),
                "capabilities": .array([.string("speech_hold_v2")]),
            ]
        ))
        XCTAssertEqual(coordinator.currentVoiceSttModeForTesting(), .server)

        let cancelGenBefore = coordinator.currentCancelGenerationForTesting()
        // Feed speech -> pause -> resumed in `.server` mode:
        for _ in 0..<4 { coordinator.feedMicLevelForTesting(0.55) }
        for _ in 0..<12 { coordinator.feedMicLevelForTesting(0.01) }
        for _ in 0..<3 { coordinator.feedMicLevelForTesting(0.55) }
        Thread.sleep(forTimeInterval: 0.12)

        let serverModeVoiceEvents = server.snapshotEnvelopes().filter { $0.type.hasPrefix("voice.") }
        XCTAssertTrue(serverModeVoiceEvents.isEmpty, "Expected zero client RMS voice.* events in .server mode, got \(serverModeVoiceEvents.map(\.type))")
        XCTAssertEqual(coordinator.currentCancelGenerationForTesting(), cancelGenBefore, "Client RMS must not bump hold epoch in .server mode")
        let pcmFrames = server.snapshotBinaryFrames().filter { $0.kind == .micPCM16 }
        XCTAssertEqual(pcmFrames.count, 19, "All 24 kHz PCM16 chunks must stream to Host in .server mode")

        // Switch to `.native` STT mode: VoiceActivityEndpointDetector must remain active for Apple SFSpeechRecognizer.
        coordinator.handleEnvelopeForTesting(WireEnvelope(
            type: "settings.response",
            id: "set-native",
            seq: 2,
            ts: 11,
            data: ["voice_stt_mode": .string("native")]
        ))
        XCTAssertEqual(coordinator.currentVoiceSttModeForTesting(), .native)
        for _ in 0..<3 { coordinator.feedMicLevelForTesting(0.50) }
        for _ in 0..<12 { coordinator.feedMicLevelForTesting(0.02) }
        for _ in 0..<2 { coordinator.feedMicLevelForTesting(0.50) }

        wait(for: [nativeSignalsArrived], timeout: 3.0)
        let nativeEvents = server.snapshotEnvelopes().filter { $0.type.hasPrefix("voice.") }.map(\.type)
        XCTAssertEqual(nativeEvents, ["voice.speech_onset", "voice.speculative_pause", "voice.speech_resumed"])

        // `speech_unconfirmed` must NOT emit `ui.action: stop` or kill active GUI work.
        coordinator.handleEnvelopeForTesting(WireEnvelope(
            type: "computer.label.updated",
            id: "lbl-working",
            seq: 3,
            ts: 12,
            data: ["state": .string("working"), "label": .string("Working")]
        ))
        XCTAssertEqual(coordinator.currentBuddyState(), .working)
        coordinator.triggerNativeTranscriberUnavailableForTesting(reason: "speech_unconfirmed")
        Thread.sleep(forTimeInterval: 0.08)
        let uiStops = server.snapshotEnvelopes().filter {
            $0.type == "ui.action" && $0.data["action"]?.stringValue == "stop"
        }
        XCTAssertTrue(uiStops.isEmpty, "speech_unconfirmed must never send ui.action stop")
        XCTAssertEqual(coordinator.currentBuddyState(), .working)

        coordinator.stop(reason: "shutdown")
    }

    @MainActor
    func testReversiblePrivacyMicSuppressionAutoResumesAfterFocusLeavesPasswordField() async throws {
        let server = try MockControlServer()
        let coordinator = SkydiveCoordinator(
            socketPath: server.sockPath,
            authToken: "tok-privacy-mic",
            appVersion: "0.1.0",
            shouldExitOnStop: false
        )
        coordinator.micStarterOverrideForTesting = { true }
        coordinator.connectSocketOnlyForTesting()
        try await Task.sleep(nanoseconds: 120_000_000)

        coordinator.micStarterOverrideForTesting = { true }
        coordinator.setSessionAndMicActiveForTesting(
            sessionId: "sess-privacy",
            visible: true,
            streaming: true,
            sttMode: .server
        )
        XCTAssertTrue(coordinator.isMicStreamingForTesting())
        XCTAssertFalse(coordinator.isMicSuspendedByPrivacyForTesting())

        // Focus enters password field -> mic is suspended for privacy without forgetting hands-free intent.
        let blockedAt = SkydiveProtocolConstants.monotonicNowMs()
        coordinator.suppressMicForPrivacyForTesting()
        try await Task.sleep(nanoseconds: 60_000_000)
        XCTAssertFalse(coordinator.isMicStreamingForTesting())
        XCTAssertTrue(coordinator.isMicSuspendedByPrivacyForTesting())

        // Focus leaves password field -> fresh non-secure frame clears privacy and automatically resumes mic streaming!
        coordinator.observePrivacyFrameMetadataForTesting([
            "capture_monotonic_ms": .double(blockedAt + 50.0),
            "secure_input": .bool(false),
            "tile_budget_tier": .string("standard"),
        ])
        try await Task.sleep(nanoseconds: 80_000_000)
        XCTAssertTrue(coordinator.isMicStreamingForTesting())
        XCTAssertFalse(coordinator.isMicSuspendedByPrivacyForTesting())
        let audioStarts = server.snapshotEnvelopes().filter { $0.type == "input.audio.start" }
        XCTAssertEqual(audioStarts.count, 1)

        // If user explicitly stops/hides while suspended, privacy clearance must NOT resurrect mic.
        let blockedAgain = SkydiveProtocolConstants.monotonicNowMs()
        coordinator.suppressMicForPrivacyForTesting()
        try await Task.sleep(nanoseconds: 50_000_000)
        XCTAssertTrue(coordinator.isMicSuspendedByPrivacyForTesting())
        coordinator.handleEnvelopeForTesting(WireEnvelope(
            type: "mic.control",
            id: "mic-stop",
            seq: 2,
            ts: 20,
            data: ["action": .string("stop"), "commit": .bool(false)]
        ))
        XCTAssertFalse(coordinator.isMicSuspendedByPrivacyForTesting())
        coordinator.observePrivacyFrameMetadataForTesting([
            "capture_monotonic_ms": .double(blockedAgain + 50.0),
            "secure_input": .bool(false),
            "tile_budget_tier": .string("standard"),
        ])
        try await Task.sleep(nanoseconds: 60_000_000)
        XCTAssertFalse(coordinator.isMicStreamingForTesting())

        coordinator.stop(reason: "shutdown")
    }

    // MARK: - 2. Unified 2-Tier Escape State Table (`0.45s` window, single-Esc silent task stop, idle+hidden no-op)

    func testLauncherSingleEscapeInterruptsWithoutATapAndPreservesMarkedTextHandling() throws {
        let ready = expectation(description: "connected")
        let interrupts = expectation(description: "one interrupt per active Escape")
        interrupts.expectedFulfillmentCount = 3
        let server = try MockControlServer { envelope in
            if envelope.type == "auth" { ready.fulfill() }
            if envelope.type == "computer.input.nack", envelope.data["reason"] == .string("user_stop") {
                interrupts.fulfill()
            }
        }
        let coordinator = SkydiveCoordinator(socketPath: server.sockPath, authToken: "fixture", shouldExitOnStop: false)
        coordinator.enforcePostInterruptReobservation = false
        coordinator.connectSocketOnlyForTesting()
        defer { coordinator.stop() }
        wait(for: [ready], timeout: 3)
        func label(_ state: String) {
            coordinator.handleEnvelopeForTesting(WireEnvelope(type: "computer.label.updated", id: "label",
                seq: 1, ts: 1, data: ["state": .string(state)]))
        }
        for marked in [true, false] {
            label("thinking")
            XCTAssertTrue(coordinator.escapeContextForTesting().taskActive)
            let now = marked ? 10.0 : 11.0
            let result = coordinator.nativeEditorEscapeForTesting(at: now, marked: marked)
            XCTAssertEqual(result, marked ? .system : .dismiss)
            XCTAssertEqual(coordinator.currentBuddyState(), .idle)
            let revision = coordinator.currentInterruptionRevisionForTesting()
            _ = coordinator.nativeEditorEscapeForTesting(at: now, marked: false)
            XCTAssertEqual(coordinator.currentInterruptionRevisionForTesting(), revision)
        }
        label("done")
        let before = coordinator.currentSpeechClearGenerationForTesting()
        _ = coordinator.nativeEditorEscapeForTesting(at: 12, marked: false)
        XCTAssertEqual(coordinator.currentSpeechClearGenerationForTesting(), before)
        _ = coordinator.nativeEditorEscapeForTesting(at: 13, marked: false, speaking: true)
        XCTAssertGreaterThan(coordinator.currentSpeechClearGenerationForTesting(), before)
        wait(for: [interrupts], timeout: 1)
        XCTAssertEqual(server.snapshotEnvelopes().filter { $0.type == "computer.input.nack" }.count, 3)
    }

    func testTwoTierEscKillswitchDetectorAndCoordinatorSingleVsDoubleEscape() throws {
        let detector = EscKillswitchDetector()
        XCTAssertEqual(EscKillswitchDetector.defaultWindowSeconds, 0.45, accuracy: 0.0001)

        // Tier 0: Completely idle + hidden + silent + mic off (`engaged == false`) -> single AND double Esc are 100% no-op!
        XCTAssertEqual(
            detector.recordEscape(at: 10.0, ttsSpeaking: false, taskActive: false, engaged: false),
            .none
        )
        XCTAssertEqual(
            detector.recordEscape(at: 10.15, ttsSpeaking: false, taskActive: false, engaged: false),
            .none,
            "Double Esc while completely idle and hidden must be 100% no-op for Vim users"
        )

        // Tier 1: Active silent GUI task (`taskActive == true, ttsSpeaking == false`) -> single Esc interrupts immediately!
        XCTAssertEqual(
            detector.recordEscape(at: 20.0, ttsSpeaking: false, taskActive: true, engaged: true),
            .singleEscapeInterrupt
        )
        // Normal Vim Esc > 0.45s later (`20.60 - 20.0 = 0.60s > 0.45s`) when idle does NOT false-fire killswitch!
        XCTAssertEqual(
            detector.recordEscape(at: 20.60, ttsSpeaking: false, taskActive: false, engaged: true),
            .none
        )
        // Double Esc within 0.45s (`20.90 - 20.60 = 0.30s <= 0.45s`) while engaged fires killswitch!
        XCTAssertEqual(
            detector.recordEscape(at: 20.90, ttsSpeaking: false, taskActive: false, engaged: true),
            .doubleEscapeKillswitch
        )

        // Verify live SkydiveCoordinator single-Esc (`user_stop` NACK preserving hands-free mic) vs double-Esc (`escape_killswitch` stopping mic).
        let gotUserStopNack = expectation(description: "single Esc sends user_stop nack")
        let gotKillswitchNack = expectation(description: "double Esc sends escape_killswitch nack")
        let server = try MockControlServer { env in
            guard env.type == "computer.input.nack" else { return }
            if env.data["reason"]?.stringValue == "user_stop" {
                gotUserStopNack.fulfill()
            } else if env.data["reason"]?.stringValue == "escape_killswitch" {
                gotKillswitchNack.fulfill()
            }
        }
        let coordinator = SkydiveCoordinator(
            socketPath: server.sockPath,
            authToken: "tok-esc",
            appVersion: "0.1.0",
            shouldExitOnStop: false
        )
        coordinator.connectSocketOnlyForTesting()
        Thread.sleep(forTimeInterval: 0.12)

        // Initially started=false / hidden / idle / silent / mic off -> not engaged!
        XCTAssertEqual(coordinator.escapeContextForTesting().engaged, false)
        XCTAssertEqual(coordinator.escapeContextForTesting().taskActive, false)

        // Activate hands-free Live mic + active `.working` silent task:
        coordinator.setSessionAndMicActiveForTesting(
            sessionId: "sess-esc",
            visible: true,
            streaming: true,
            sttMode: .server
        )
        coordinator.handleEnvelopeForTesting(WireEnvelope(
            type: "computer.label.updated",
            id: "lbl-work",
            seq: 1,
            ts: 10,
            data: ["state": .string("working"), "label": .string("Clicking button")]
        ))
        XCTAssertEqual(coordinator.escapeContextForTesting().engaged, true)
        XCTAssertEqual(coordinator.escapeContextForTesting().taskActive, true)

        // Single Esc while silent task is active -> sends `user_stop` NACK, resets task to `.idle`, KEEPS `isMicStreaming == true`!
        coordinator.triggerSingleEscapeInterrupt()
        wait(for: [gotUserStopNack], timeout: 2.0)
        XCTAssertEqual(coordinator.currentBuddyState(), .idle)
        XCTAssertTrue(coordinator.isMicStreamingForTesting(), "Single Esc must NOT stop hands-free isMicStreaming")
        XCTAssertTrue(coordinator.isOverlayVisibleForTesting())

        // Single Esc when idle while `isMicStreaming == true` (composer or global) must ALSO preserve `isMicStreaming`!
        coordinator.handleEscapeDismiss(fromComposer: true)
        XCTAssertTrue(coordinator.isMicStreamingForTesting())
        XCTAssertTrue(coordinator.isOverlayVisibleForTesting())
        coordinator.handleEscapeDismiss(fromComposer: false)
        XCTAssertTrue(coordinator.isMicStreamingForTesting())
        XCTAssertTrue(coordinator.isOverlayVisibleForTesting())

        // Double Esc killswitch -> sends `escape_killswitch` NACK AND pauses/stops Live mic!
        coordinator.triggerKillswitch()
        wait(for: [gotKillswitchNack], timeout: 2.0)
        XCTAssertFalse(coordinator.isMicStreamingForTesting(), "Double-Esc killswitch must stop hands-free mic")

        coordinator.stop(reason: "shutdown")
    }

    // MARK: - 3. CRLF `\r\n` Single Return & Pure-CJK IME Temporary ASCII Input Source Gate

    func testCRLFEmitSingleReturnAndPureCJKTriggersTemporaryASCIISwitchWhenIMEActive() {
        let policy = PrivacyPolicy()
        let fence = DisplayFrameFence()
        _ = fence.recordFrame(
            displayID: 1,
            displayRect: CGRect(x: 0, y: 0, width: 1440, height: 900),
            frameWidth: 1440,
            frameHeight: 900,
            scale: 2.0
        )
        let exec = CommandExecutor(
            privacyPolicy: policy,
            frameFence: fence,
            axBuilder: AXSnapshotBuilder(privacyPolicy: policy),
            modifierTracker: ModifierTracker(),
            inputTap: UserInputTap(),
            frontmostBundleIDProvider: { "com.example.Editor" },
            frontmostPIDProvider: { 42 },
            secureInputChecker: { false },
            backgroundSecureFieldChecker: { _ in false }
        )

        // 1. `chunkUnicodeForCGEvent` coalesces `\r\n` into a single `.controlKey("\n")`
        let unicodePieces = CommandExecutor.chunkUnicodeForCGEvent("你好\r\n世界\r\n")
        let controlCount = unicodePieces.filter {
            if case .controlKey("\n") = $0 { return true }
            return false
        }.count
        XCTAssertEqual(controlCount, 2, "Two CRLF line breaks must produce exactly 2 controlKey newlines, got \(unicodePieces)")

        // 2. `postUnicodeText` presses `kVK_Return` ONCE for `\r\n` (never twice and never 0xFF UTF-16 [13, 10])
        var keyDownCodes: [CGKeyCode] = []
        let delivery = exec.postUnicodeText(
            "a\r\nb",
            targetPID: nil,
            inputPID: 42,
            generation: exec.currentCancellationGeneration(),
            send: { event, _ in
                if event.type == .keyDown {
                    keyDownCodes.append(CGKeyCode(event.getIntegerValueField(.keyboardEventKeycode)))
                }
            }
        )
        XCTAssertEqual(delivery, .complete)
        XCTAssertEqual(
            keyDownCodes,
            [CGKeyCode(kVK_ANSI_A), CGKeyCode(kVK_Return), CGKeyCode(kVK_ANSI_B)],
            "CRLF must emit single kVK_Return between 'a' and 'b'"
        )

        // 3. Pure-CJK non-AX fallback typing switches temporarily to ASCII input source when IME is active
        XCTAssertTrue(
            CommandExecutor.shouldTemporarilySwitchToASCIIInputSource(
                allowTemporaryInputSourceSwitch: true,
                isVirtualSend: false,
                targetPID: nil,
                piecesEmpty: false,
                hasASCII: false,
                imeActive: true
            ),
            "Pure-CJK fallback typing must temporarily switch away from active IME so Pinyin preedit cannot swallow text"
        )
        XCTAssertFalse(
            CommandExecutor.shouldTemporarilySwitchToASCIIInputSource(
                allowTemporaryInputSourceSwitch: false,
                isVirtualSend: false,
                targetPID: nil,
                piecesEmpty: false,
                hasASCII: false,
                imeActive: true
            )
        )
        XCTAssertFalse(
            CommandExecutor.shouldTemporarilySwitchToASCIIInputSource(
                allowTemporaryInputSourceSwitch: true,
                isVirtualSend: false,
                targetPID: 99,
                piecesEmpty: false,
                hasASCII: true,
                imeActive: true
            ),
            "Background PID typing must never mutate global TIS input source"
        )
    }

    // MARK: - 4. ActionSettlerStateMachine `< 1%` Localized Checkbox Change Detection

    func testActionSettlerDetectsSubOnePercentLocalizedCheckboxChangeWithoutTimingOut() {
        let gridCount = 256 * 160 // 40,960 cells
        let baseline = [UInt8](repeating: 235, count: gridCount)

        // Case A: Tiny 16-cell (4x4 = 0.039% < 0.1% << 1%) checkbox toggle on a 256x160 grid (luma 235 -> 85, whole-screen meanDelta = 0.058 << 2.0)
        var checkboxToggled = baseline
        for row in 40..<44 {
            for col in 60..<64 {
                checkboxToggled[row * 256 + col] = 85
            }
        }
        XCTAssertLessThan(ActionSettlerStateMachine.meanAbsoluteDelta(baseline, checkboxToggled), 0.1)

        var checkboxSettler = ActionSettlerStateMachine(
            baselineGrid: baseline,
            targetPID: 55,
            startedAtMs: 1_000.0,
            timeoutMs: 380.0,
            requiredStableFrames: 2
        )
        XCTAssertEqual(checkboxSettler.ingestFrame(grid: checkboxToggled, frameSeq: 2, nowMs: 1_035.0), .pending)
        XCTAssertTrue(checkboxSettler.sawBaselineChange, "< 1% localized checkbox toggle must set sawBaselineChange on Frame 1")
        let settledCheckbox = checkboxSettler.ingestFrame(grid: checkboxToggled, frameSeq: 3, nowMs: 1_070.0)
        XCTAssertEqual(settledCheckbox, .settled(reason: .framesStable, settledFrameSeq: 3, settleMs: 70.0))

        // Case B: Subtle 0.25% (`100` cells out of `40,960`, delta = 16 luma >= 14) caret/focus highlight
        var subtleFocus = baseline
        for i in 1_000..<1_100 {
            subtleFocus[i] = 219
        }
        XCTAssertLessThan(ActionSettlerStateMachine.meanAbsoluteDelta(baseline, subtleFocus), 0.05)
        var focusSettler = ActionSettlerStateMachine(
            baselineGrid: baseline,
            targetPID: 55,
            startedAtMs: 2_000.0,
            timeoutMs: 380.0,
            requiredStableFrames: 2
        )
        XCTAssertEqual(focusSettler.ingestFrame(grid: subtleFocus, frameSeq: 11, nowMs: 2_030.0), .pending)
        XCTAssertTrue(focusSettler.sawBaselineChange)
        XCTAssertEqual(
            focusSettler.ingestFrame(grid: subtleFocus, frameSeq: 12, nowMs: 2_060.0),
            .settled(reason: .framesStable, settledFrameSeq: 12, settleMs: 60.0)
        )

        // Case C: Sub-threshold 1-2 LSB compression dither with zero AX events MUST NOT falsely settle (`quiet != success`)
        var noisyUnchanged = baseline
        for i in stride(from: 0, to: gridCount, by: 4) {
            noisyUnchanged[i] = 233
        }
        var noOpSettler = ActionSettlerStateMachine(
            baselineGrid: baseline,
            targetPID: 55,
            startedAtMs: 3_000.0,
            timeoutMs: 180.0,
            requiredStableFrames: 2
        )
        XCTAssertEqual(noOpSettler.ingestFrame(grid: noisyUnchanged, frameSeq: 21, nowMs: 3_040.0), .pending)
        XCTAssertEqual(noOpSettler.ingestFrame(grid: noisyUnchanged, frameSeq: 22, nowMs: 3_080.0), .pending)
        XCTAssertFalse(noOpSettler.sawBaselineChange)
        XCTAssertEqual(noOpSettler.ingestFrame(grid: noisyUnchanged, frameSeq: 23, nowMs: 3_190.0), .timedOut(elapsed: 190.0))
    }

    // MARK: - 5. Mic Zero-Buffer Warning, Route-Change Deduplication, Peek Coalescing, InkClosePanel & Hidden-Capsule Confirm

    func testMicZeroBufferDetectionAndHotSwapRouteDeduplication() {
        final class ZeroEventsBox: @unchecked Sendable {
            let lock = NSLock()
            var transitions: [Bool] = []
        }
        let zeroBox = ZeroEventsBox()
        let mic = MicAudioCapture(
            authorizationProvider: { true },
            tapStarterOverride: { true },
            hotSwapRetryDelays: [0.02],
            startRetryDelaySeconds: 0.0
        )
        mic.onZeroSilenceChanged = { isSilent in
            zeroBox.lock.withLock { zeroBox.transitions.append(isSilent) }
        }

        let zeroChunk = Data(repeating: 0, count: PCMChunker.defaultChunkBytes)
        var nonZeroSamples = [Int16](repeating: 0, count: PCMChunker.defaultChunkSamples)
        nonZeroSamples[10] = 420
        let nonZeroChunk = nonZeroSamples.withUnsafeBufferPointer { Data(buffer: $0) }

        for _ in 0..<74 {
            mic.ingestPCMChunkForZeroSilenceTesting(zeroChunk)
        }
        XCTAssertFalse(mic.isDeliveringZeroSilence)
        XCTAssertEqual(mic.consecutiveZeroBuffersForTesting, 74)

        // 75th consecutive zero buffer triggers warning once per episode
        mic.ingestPCMChunkForZeroSilenceTesting(zeroChunk)
        XCTAssertTrue(mic.isDeliveringZeroSilence)
        XCTAssertEqual(zeroBox.lock.withLock { zeroBox.transitions }, [true])

        // Additional zero buffers in same episode do not spam duplicate warnings
        for _ in 0..<10 {
            mic.ingestPCMChunkForZeroSilenceTesting(zeroChunk)
        }
        XCTAssertEqual(zeroBox.lock.withLock { zeroBox.transitions }, [true])

        // First non-zero audio buffer clears `isDeliveringZeroSilence` immediately
        mic.ingestPCMChunkForZeroSilenceTesting(nonZeroChunk)
        XCTAssertFalse(mic.isDeliveringZeroSilence)
        XCTAssertEqual(mic.consecutiveZeroBuffersForTesting, 0)
        XCTAssertEqual(zeroBox.lock.withLock { zeroBox.transitions }, [true, false])

        // Hot-swap route deduplicator: 0.75s self-trigger guard + 0.30s coalescing + 2.0s storm backoff (>=4 in 8.0s)
        var dedup = MicHotSwapDeduplicator()
        dedup.noteEngineStarted(at: 100.0, deviceID: 11)
        XCTAssertEqual(
            dedup.evaluateNotification(at: 100.20, currentDeviceID: 11, engineIsRunning: true),
            .ignoreSelfTrigger
        )
        XCTAssertEqual(
            dedup.evaluateNotification(at: 100.74, currentDeviceID: 11, engineIsRunning: true),
            .ignoreSelfTrigger
        )
        // Genuine device ID change within 0.75s is NOT ignored, and concurrent notifications coalesce!
        XCTAssertEqual(
            dedup.evaluateNotification(at: 100.40, currentDeviceID: 22, engineIsRunning: true),
            .scheduleAfter(delaySeconds: 0.30)
        )
        XCTAssertEqual(
            dedup.evaluateNotification(at: 100.43, currentDeviceID: 22, engineIsRunning: false),
            .coalescedIntoPending
        )
        dedup.markPendingFired()

        // Route changes 2 and 3 within 8.0s keep normal 0.30s debounce; 4th within 8.0s escalates to 2.0s storm backoff!
        XCTAssertEqual(
            dedup.evaluateNotification(at: 102.0, currentDeviceID: 33, engineIsRunning: false),
            .scheduleAfter(delaySeconds: 0.30)
        )
        dedup.markPendingFired()
        XCTAssertEqual(
            dedup.evaluateNotification(at: 103.5, currentDeviceID: 44, engineIsRunning: false),
            .scheduleAfter(delaySeconds: 0.30)
        )
        dedup.markPendingFired()
        XCTAssertEqual(
            dedup.evaluateNotification(at: 105.0, currentDeviceID: 55, engineIsRunning: false),
            .scheduleAfter(delaySeconds: 2.0)
        )
        dedup.markPendingFired()

        // Once the 8.0s storm window expires (`114.0 - 105.0 = 9.0 > 8.0s`), returns to normal 0.30s debounce.
        XCTAssertEqual(
            dedup.evaluateNotification(at: 114.0, currentDeviceID: 66, engineIsRunning: false),
            .scheduleAfter(delaySeconds: 0.30)
        )
    }

    @MainActor
    func testPeekCoalescingDuringStreamSwitchHiddenCapsuleAutoRevealAndInkClosePanelSuppression() async throws {
        // 1. `ScreenCaptureManager.peek(displayID:)` coalesces onto an in-flight stream switch instead of dropping!
        let fence = DisplayFrameFence()
        let capture = ScreenCaptureManager(privacyPolicy: PrivacyPolicy(), frameFence: fence)
        capture.configureForPeekCoalescingTesting(
            isRunning: true,
            mode: .drive,
            activeDisplayID: 1,
            knownDisplayIDs: [1, 2],
            isSwitching: true,
            pendingSwitch: false,
            frameGen: 5
        )
        XCTAssertTrue(
            capture.peek(displayID: 2, generation: 5, requestID: "req-switch-display-2", allowSingleDisplay: true),
            "peek during isSwitchingStream must latch pendingPeek instead of returning false"
        )
        let peekState = capture.currentPeekStateForTesting()
        XCTAssertEqual(peekState.pendingPeek?.id, 2)
        XCTAssertEqual(peekState.pendingPeek?.request, "req-switch-display-2")
        XCTAssertTrue(peekState.pendingStreamSwitch)
        XCTAssertEqual(peekState.frameGen, 6)

        // 2. Hidden-capsule `showConfirmRequest` and `showReview` auto-reveal instead of silently auto-denying!
        _ = NSApplication.shared
        let overlay = OverlayWindowController(allowDemoCapture: true)
        overlay.updateMode(.drive)
        overlay.setVisibility(visible: false)
        try await Task.sleep(nanoseconds: 40_000_000)
        XCTAssertFalse(overlay.isHudVisible)

        var autoRevealCount = 0
        overlay.onAutoRevealedForConfirmation = { autoRevealCount += 1 }
        let shownWhenHidden: Bool = await withCheckedContinuation { continuation in
            overlay.showConfirmRequest(
                ConfirmRequestPayload(
                    checkId: "chk-hidden-1",
                    frameGen: 1,
                    command: ComputerCommand(line: "click 100 100", verb: "click", args: [.int(100), .int(100)]),
                    mode: .drive,
                    inputCapturePID: getpid(),
                    targetBundleId: "com.apple.TextEdit",
                    confirmId: "cfm-hidden-1",
                    cmdId: "cmd-hidden-1",
                    summary: "Allow Click?",
                    countdownS: 8,
                    turnId: "t-1",
                    actionId: "a-1"
                ),
                onShown: { continuation.resume(returning: $0) }
            )
        }
        try await Task.sleep(nanoseconds: 40_000_000)
        XCTAssertTrue(shownWhenHidden, "Confirm request arriving while HUD is hidden must auto-reveal")
        XCTAssertTrue(overlay.isHudVisible)
        XCTAssertTrue(overlay.isConfirmCardVisible)
        XCTAssertEqual(autoRevealCount, 1)
        overlay.cancelPendingConfirm(id: "cfm-hidden-1")

        // Hide again and verify `showReview` ALSO auto-reveals and routes onto target display canvas
        overlay.setVisibility(visible: false)
        try await Task.sleep(nanoseconds: 40_000_000)
        XCTAssertFalse(overlay.isHudVisible)
        let screenAnchor = CGPoint(x: 160, y: 160)
        let review = try XCTUnwrap(ClickReview(point: screenAnchor, milliseconds: 400, action: "click", showsTab: true))
        overlay.showReview(review)
        try await Task.sleep(nanoseconds: 50_000_000)
        XCTAssertTrue(overlay.isHudVisible)
        XCTAssertTrue(overlay.isClickReviewPillVisible)
        XCTAssertEqual(review.state(), .reviewing)
        _ = review.finish(tab: false)
        let dismissedExp = expectation(description: "review hidden")
        overlay.hideReview(review) { dismissedExp.fulfill() }
        await fulfillment(of: [dismissedExp], timeout: 1.0)

        // 3. `InkClosePanel` stays suppressed during driving actuation / `prepareForPointerInput`
        overlay.drawInk(payload: InkDrawPayload(
            shape: "ink",
            rect: [200, 200, 80, 40],
            end: nil,
            color: "#FF3366",
            text: nil,
            ttlMs: 30_000,
            clip: [0, 0, 600, 500],
            tool: "bg",
            gesture: "on"
        ))
        try await Task.sleep(nanoseconds: 50_000_000)
        overlay.setDrivingActuationActive(false)
        overlay.refreshInkCloseButtonsForTesting(cursorOverride: CGPoint(x: 220, y: 220))
        XCTAssertTrue(overlay.isInkCloseButtonVisibleForTesting, "Idle non-driving ink background shows close button")

        overlay.setDrivingActuationActive(true)
        XCTAssertFalse(overlay.isInkCloseButtonVisibleForTesting, "Driving actuation must immediately hide InkClosePanel")
        overlay.refreshInkCloseButtonsForTesting(cursorOverride: CGPoint(x: 220, y: 220))
        XCTAssertFalse(overlay.isInkCloseButtonVisibleForTesting, "refreshCloseButton must remain suppressed while actuating")
        _ = overlay.prepareForPointerInput(at: CGPoint(x: 220, y: 220))
        XCTAssertFalse(overlay.isInkCloseButtonVisibleForTesting)

        overlay.setDrivingActuationActive(false)
        overlay.clearInk()
        overlay.setVisibility(visible: false)
    }

    // MARK: - 6. User-Muted Privacy Exit, Rapid Off-Main Privacy Recovery Race, Native->Server Hold Clear & Thread-Safe Ink Flag

    @MainActor
    func testUserMutedMicNeverSilentlyUnmutesOnPasswordFieldExitAndRapidOffMainPrivacyRaceRecovers() async throws {
        let server = try MockControlServer()
        let coordinator = SkydiveCoordinator(
            socketPath: server.sockPath,
            authToken: "tok-privacy-mute-race",
            appVersion: "0.1.0",
            shouldExitOnStop: false
        )
        coordinator.micStarterOverrideForTesting = { true }
        coordinator.connectSocketOnlyForTesting()
        try await Task.sleep(nanoseconds: 100_000_000)

        // (A) User-muted microphone entering & exiting a password field MUST stay off/not streaming (never silently unmute!).
        coordinator.setSessionAndMicActiveForTesting(
            sessionId: "sess-muted-privacy",
            visible: true,
            streaming: true,
            sttMode: .server,
            micState: .listening
        )
        coordinator.handleEnvelopeForTesting(WireEnvelope(
            type: "mic.control",
            id: "mic-mute-1",
            seq: 1,
            ts: 10,
            data: ["action": .string("mute")]
        ))
        XCTAssertEqual(coordinator.micCaptureStateForTesting(), .muted)

        let mutedBlockedAt = SkydiveProtocolConstants.monotonicNowMs()
        coordinator.suppressMicForPrivacyForTesting()
        XCTAssertFalse(
            coordinator.isMicSuspendedByPrivacyForTesting(),
            "User-muted mic must never set micSuspendedByPrivacy = true"
        )
        try await Task.sleep(nanoseconds: 50_000_000)
        XCTAssertFalse(coordinator.isMicStreamingForTesting())

        coordinator.observePrivacyFrameMetadataForTesting([
            "capture_monotonic_ms": .double(mutedBlockedAt + 50.0),
            "secure_input": .bool(false),
            "tile_budget_tier": .string("standard"),
        ])
        try await Task.sleep(nanoseconds: 70_000_000)
        XCTAssertFalse(
            coordinator.isMicStreamingForTesting(),
            "Exiting password field after user mute must never silently unmute into live listening"
        )
        XCTAssertFalse(coordinator.isMicSuspendedByPrivacyForTesting())
        let audioStartsAfterMute = server.snapshotEnvelopes().filter { $0.type == "input.audio.start" }
        XCTAssertTrue(audioStartsAfterMute.isEmpty)

        // (B) Rapid off-main `suppressMicForPrivacy()` vs `onFrameReady` recovery race BEFORE main queue drains `stopMicIfNeeded`:
        coordinator.setSessionAndMicActiveForTesting(
            sessionId: "sess-race-privacy",
            visible: true,
            streaming: true,
            sttMode: .server,
            micState: .listening
        )
        let raceBlockedAt = SkydiveProtocolConstants.monotonicNowMs()
        let offMainDone = DispatchSemaphore(value: 0)
        DispatchQueue.global(qos: .userInitiated).async {
            // Both suppression and recovery arrive off-main while main thread is busy before `stopMicIfNeeded` runs!
            coordinator.suppressMicForPrivacyForTesting()
            coordinator.observePrivacyFrameMetadataForTesting([
                "capture_monotonic_ms": .double(raceBlockedAt + 40.0),
                "secure_input": .bool(false),
                "tile_budget_tier": .string("standard"),
            ])
            offMainDone.signal()
        }
        XCTAssertEqual(offMainDone.wait(timeout: .now() + .seconds(2)), .success)
        try await Task.sleep(nanoseconds: 100_000_000)
        XCTAssertTrue(
            coordinator.isMicStreamingForTesting(),
            "Rapid off-main privacy recovery before stopMicIfNeeded runs on main must cleanly resume hands-free mic"
        )
        XCTAssertFalse(coordinator.isMicSuspendedByPrivacyForTesting())

        // (C) New `session.created` (`newSession == true`) clears `micSuspendedByPrivacy` and stops old session mic:
        coordinator.suppressMicForPrivacyForTesting()
        try await Task.sleep(nanoseconds: 50_000_000)
        XCTAssertTrue(coordinator.isMicSuspendedByPrivacyForTesting())
        coordinator.handleEnvelopeForTesting(WireEnvelope(
            type: "session.created",
            id: "sess-new",
            seq: 5,
            ts: 30,
            data: [
                "session_id": .string("sess-fresh-2"),
                "mode": .string("dry-run"),
                "visible": .bool(true),
            ]
        ))
        XCTAssertFalse(coordinator.isMicSuspendedByPrivacyForTesting())
        XCTAssertFalse(coordinator.isMicStreamingForTesting())

        coordinator.stop(reason: "shutdown")
    }

    func testRuntimeNativeToServerVoiceSttModeSwitchClearsPendingClientSpeechHold() throws {
        let server = try MockControlServer()
        let coordinator = SkydiveCoordinator(
            socketPath: server.sockPath,
            authToken: "tok-stt-switch",
            appVersion: "0.1.0",
            shouldExitOnStop: false
        )
        coordinator.connectSocketOnlyForTesting()
        Thread.sleep(forTimeInterval: 0.12)

        coordinator.handleEnvelopeForTesting(WireEnvelope(
            type: "session.created",
            id: "sess-native-hold",
            seq: 1,
            ts: 10,
            data: [
                "session_id": .string("s-native-hold"),
                "mode": .string("dry-run"),
                "visible": .bool(true),
                "voice_stt_mode": .string("native"),
                "capabilities": .array([.string("speech_hold_v2")]),
            ]
        ))
        coordinator.setSessionAndMicActiveForTesting(
            sessionId: "s-native-hold",
            visible: true,
            streaming: true,
            sttMode: .native,
            micState: .listening
        )
        XCTAssertEqual(coordinator.currentBuddyState(), .listening)

        // Trigger speech onset in `.native` mode with `speech_hold_v2`: sets pending client speech hold!
        for _ in 0..<4 { coordinator.feedMicLevelForTesting(0.55) }
        XCTAssertTrue(coordinator.isHeldForVoiceForTesting())

        // Switch at runtime from `.native` -> `.server` while streaming:
        coordinator.handleEnvelopeForTesting(WireEnvelope(
            type: "settings.response",
            id: "set-server-switch",
            seq: 2,
            ts: 11,
            data: ["voice_stt_mode": .string("server")]
        ))
        Thread.sleep(forTimeInterval: 0.08)
        XCTAssertEqual(coordinator.currentVoiceSttModeForTesting(), .server)
        XCTAssertFalse(
            coordinator.isHeldForVoiceForTesting(),
            "Switching .native -> .server must clear unacknowledged client speech hold"
        )
        XCTAssertEqual(coordinator.currentBuddyState(), .idle)

        // Subsequent server-owned `computer.hold` (without client `speech_seq`) is accepted cleanly:
        coordinator.handleEnvelopeForTesting(WireEnvelope(
            type: "computer.hold",
            id: "hold-srv-1",
            seq: 3,
            ts: 12,
            data: ["held": .bool(true), "hold_epoch": .int(5)]
        ))
        XCTAssertTrue(coordinator.isHeldForVoiceForTesting())
        coordinator.handleEnvelopeForTesting(WireEnvelope(
            type: "computer.hold",
            id: "hold-srv-2",
            seq: 4,
            ts: 13,
            data: ["held": .bool(false), "hold_epoch": .int(6)]
        ))
        XCTAssertFalse(coordinator.isHeldForVoiceForTesting())

        coordinator.stop(reason: "shutdown")
    }

    @MainActor
    func testHasActiveAnnotationsThreadSafeTracksInkLabelsAndStreamingOffMain() async throws {
        _ = NSApplication.shared
        let overlay = OverlayWindowController(allowDemoCapture: true)
        overlay.setVisibility(visible: true)
        try await Task.sleep(nanoseconds: 40_000_000)
        XCTAssertFalse(overlay.hasActiveAnnotationsThreadSafe)

        // Draw a `no_bg` label annotation and read `hasActiveAnnotationsThreadSafe` from an off-main thread.
        overlay.drawInk(payload: InkDrawPayload(
            shape: "label",
            rect: [180, 180, 120, 32],
            end: nil,
            color: "#FF3366",
            text: "No background label",
            ttlMs: 15_000,
            clip: nil,
            tool: "no_bg",
            gesture: nil
        ))
        try await Task.sleep(nanoseconds: 40_000_000)
        let offMainReadTrue: Bool = await Task.detached {
            overlay.hasActiveAnnotationsThreadSafe
        }.value
        XCTAssertTrue(offMainReadTrue)

        overlay.clearInk()
        try await Task.sleep(nanoseconds: 40_000_000)
        let offMainReadCleared: Bool = await Task.detached {
            overlay.hasActiveAnnotationsThreadSafe
        }.value
        XCTAssertFalse(offMainReadCleared)

        // Streaming preview delta (during an active turn) also updates `hasActiveAnnotationsThreadSafe` on main under lock.
        overlay.updateState(.working, label: "Drawing", detail: nil)
        overlay.applyStreamingDelta(
            commandId: "stream-ink-1",
            commandType: "arrow",
            append: "Target",
            points: [[120, 120], [180, 180]]
        )
        try await Task.sleep(nanoseconds: 40_000_000)
        XCTAssertTrue(overlay.hasActiveAnnotationsThreadSafe)

        overlay.cancelStreamingAnnotation(commandId: "stream-ink-1")
        try await Task.sleep(nanoseconds: 40_000_000)
        XCTAssertFalse(overlay.hasActiveAnnotationsThreadSafe)

        overlay.setVisibility(visible: false)
    }

    @MainActor
    func testNativeVoiceSurvivesAllowedAppActivationAndPointerTakeoverButFailsClosedOnPrivacyOrModeEscalation() async throws {
        let server = try MockControlServer()
        let coordinator = SkydiveCoordinator(
            socketPath: server.sockPath,
            authToken: "tok-native-whi2011",
            appVersion: "0.1.0",
            shouldExitOnStop: false
        )
        defer { coordinator.stop(reason: "shutdown") }
        coordinator.micStarterOverrideForTesting = { true }
        coordinator.connectSocketOnlyForTesting()
        try await Task.sleep(nanoseconds: 120_000_000)

        coordinator.handleEnvelopeForTesting(WireEnvelope(
            type: "session.created",
            id: "sess-native-2011",
            seq: 1,
            ts: 10,
            data: [
                "session_id": .string("s-native-2011"),
                "mode": .string("drive"),
                "visible": .bool(true),
                "voice_stt_mode": .string("native"),
                "capabilities": .array([.string("speech_hold_v2")]),
            ]
        ))
        coordinator.setSessionAndMicActiveForTesting(
            sessionId: "s-native-2011",
            visible: true,
            streaming: true,
            sttMode: .native,
            micState: .listening
        )
        coordinator.clearLastRequestedBannerForTesting()

        // 1. User begins speaking ("打开浏览器搜索小红书") in `.native` mode.
        for _ in 0..<4 { coordinator.feedMicLevelForTesting(0.55) }
        XCTAssertTrue(coordinator.isMicStreamingForTesting())
        XCTAssertFalse(coordinator.isMicInterruptedForTesting())

        // 2. Speculative instant `open_app("Google Chrome")` brings Chrome to front:
        //    must NOT tear down `.native` mic or show "Audio interrupted. Please try again.".
        coordinator.simulateFrontmostApplicationActivationForTesting(
            bundleID: "com.google.Chrome",
            localizedName: "Google Chrome",
            pid: 5151
        )
        try await Task.sleep(nanoseconds: 60_000_000)
        XCTAssertTrue(coordinator.isMicStreamingForTesting(), "Allowed app activation must not stop .native mic")
        XCTAssertFalse(coordinator.isMicInterruptedForTesting(), "Allowed app activation must not mark mic interrupted")
        XCTAssertNil(coordinator.lastRequestedBannerForTesting(), "Allowed app activation must not flash Audio interrupted banner")

        // 3. Cooperative pointer takeover ("point and talk" or moving pointer toward stop button):
        //    emits `computer.input.nack` (`user_takeover`) without killing `.native` speech.
        coordinator.triggerUserTakeoverForTesting(scope: .pointer)
        try await Task.sleep(nanoseconds: 60_000_000)
        XCTAssertTrue(coordinator.isMicStreamingForTesting(), "Pointer takeover must not stop .native mic")
        XCTAssertFalse(coordinator.isMicInterruptedForTesting(), "Pointer takeover must not mark mic interrupted")
        XCTAssertNil(coordinator.lastRequestedBannerForTesting(), "Pointer takeover must not flash Audio interrupted banner")
        let nacks = server.snapshotEnvelopes().filter { $0.type == "computer.input.nack" }
        XCTAssertTrue(
            nacks.contains { $0.data["reason"]?.stringValue == "user_takeover" },
            "Pointer takeover must still emit user_takeover input NACK"
        )

        // 4. Finalized native speech submission check:
        //    - Allowed newly activated app (`com.google.Chrome`) is permitted.
        //    - Mode escalation mismatch (`.dryRun` -> `.drive`) is rejected.
        //    - Protected app (`com.apple.Passwords` / localized "Passwords") is rejected fail-closed.
        XCTAssertTrue(coordinator.canSubmitFinalizedNativeSpeechForTesting(
            capturedMode: .drive,
            frontmostBundleID: "com.google.Chrome",
            frontmostLocalizedName: "Google Chrome"
        ))
        XCTAssertFalse(coordinator.canSubmitFinalizedNativeSpeechForTesting(
            capturedMode: .dryRun,
            frontmostBundleID: "com.google.Chrome",
            frontmostLocalizedName: "Google Chrome"
        ))
        XCTAssertFalse(coordinator.canSubmitFinalizedNativeSpeechForTesting(
            capturedMode: .drive,
            frontmostBundleID: "com.apple.Passwords",
            frontmostLocalizedName: "Google Chrome"
        ))
        try await Task.sleep(nanoseconds: 60_000_000)
        // Clear privacy state set by the rejected protected-app submission probe above, then verify localized name protection too.
        coordinator.observePrivacyFrameMetadataForTesting([
            "capture_monotonic_ms": .double(SkydiveProtocolConstants.monotonicNowMs() + 10.0),
            "secure_input": .bool(false),
            "tile_budget_tier": .string("standard"),
        ])
        try await Task.sleep(nanoseconds: 60_000_000)
        XCTAssertFalse(coordinator.canSubmitFinalizedNativeSpeechForTesting(
            capturedMode: .drive,
            frontmostBundleID: "com.example.CustomApp",
            frontmostLocalizedName: "Passwords"
        ))
        try await Task.sleep(nanoseconds: 60_000_000)
        coordinator.observePrivacyFrameMetadataForTesting([
            "capture_monotonic_ms": .double(SkydiveProtocolConstants.monotonicNowMs() + 20.0),
            "secure_input": .bool(false),
            "tile_budget_tier": .string("standard"),
        ])
        try await Task.sleep(nanoseconds: 60_000_000)

        // 5. Protected app activation (`Passwords.app`) suspends mic for privacy WITHOUT flashing
        //    "Audio interrupted. Please try again.", and auto-resumes when returning to Chrome.
        coordinator.setSessionAndMicActiveForTesting(
            sessionId: "s-native-2011",
            visible: true,
            streaming: true,
            sttMode: .native,
            micState: .listening
        )
        let blockedAt = SkydiveProtocolConstants.monotonicNowMs()
        coordinator.clearLastRequestedBannerForTesting()
        coordinator.simulateFrontmostApplicationActivationForTesting(
            bundleID: "com.apple.Passwords",
            localizedName: "Passwords",
            pid: 6161
        )
        try await Task.sleep(nanoseconds: 80_000_000)
        XCTAssertFalse(coordinator.isMicStreamingForTesting(), "Protected app must suspend active mic")
        XCTAssertTrue(coordinator.isMicSuspendedByPrivacyForTesting(), "Protected app must preserve privacy suspension for auto-resume")
        XCTAssertNotEqual(
            coordinator.lastRequestedBannerForTesting(),
            "Audio interrupted. Please try again.",
            "Privacy suppression must never misreport Audio interrupted"
        )

        coordinator.observePrivacyFrameMetadataForTesting([
            "capture_monotonic_ms": .double(blockedAt + 50.0),
            "secure_input": .bool(false),
            "tile_budget_tier": .string("standard"),
        ])
        try await Task.sleep(nanoseconds: 80_000_000)
        XCTAssertTrue(coordinator.isMicStreamingForTesting(), "Leaving protected app must auto-resume hands-free .native mic")

        // 6. `.background` mode voice submission stays pinned to bound background target PID
        //    and fails closed when unbound (`nil`) or mismatched.
        coordinator.handleEnvelopeForTesting(WireEnvelope(
            type: "settings.response",
            id: "set-background",
            seq: 2,
            ts: 19,
            data: ["mode": .string("background")]
        ))
        try await Task.sleep(nanoseconds: 50_000_000)
        coordinator.setBoundBackgroundTargetForTesting(bundleID: "com.apple.Notes", pid: nil)
        XCTAssertFalse(
            coordinator.canSubmitFinalizedNativeSpeechForTesting(
                capturedMode: .background,
                capturedBackgroundPID: nil,
                frontmostBundleID: "com.google.Chrome",
                frontmostLocalizedName: "Google Chrome"
            ),
            ".background mode without a live bound PID must reject finalized speech"
        )
        coordinator.setBoundBackgroundTargetForTesting(bundleID: "com.apple.Notes", pid: 7171)
        XCTAssertTrue(coordinator.canSubmitFinalizedNativeSpeechForTesting(
            capturedMode: .background,
            capturedBackgroundPID: 7171,
            frontmostBundleID: "com.google.Chrome",
            frontmostLocalizedName: "Google Chrome"
        ))
        XCTAssertFalse(coordinator.canSubmitFinalizedNativeSpeechForTesting(
            capturedMode: .background,
            capturedBackgroundPID: 8282,
            frontmostBundleID: "com.google.Chrome",
            frontmostLocalizedName: "Google Chrome"
        ))
        coordinator.submitVoiceTextForTesting("整理当前备忘录")
        try await Task.sleep(nanoseconds: 60_000_000)
        let submittedInputs = server.snapshotEnvelopes().filter { $0.type == "input.text" }
        XCTAssertEqual(submittedInputs.last?.data["target_bundle_id"]?.stringValue, "com.apple.Notes")
        XCTAssertEqual(submittedInputs.last?.data["target_pid"]?.intValue, 7171)

        // 7. Mode escalation (`.dryRun` -> `.drive`) while speaking STILL retires unsubmitted speech.
        coordinator.handleEnvelopeForTesting(WireEnvelope(
            type: "settings.response",
            id: "set-dry-run",
            seq: 3,
            ts: 20,
            data: ["mode": .string("dry-run")]
        ))
        try await Task.sleep(nanoseconds: 50_000_000)
        coordinator.setSessionAndMicActiveForTesting(
            sessionId: "s-native-2011",
            visible: true,
            streaming: true,
            sttMode: .native,
            micState: .listening
        )
        coordinator.clearLastRequestedBannerForTesting()
        for _ in 0..<4 { coordinator.feedMicLevelForTesting(0.55) }
        coordinator.handleEnvelopeForTesting(WireEnvelope(
            type: "settings.response",
            id: "set-escalate-drive",
            seq: 4,
            ts: 21,
            data: ["mode": .string("drive")]
        ))
        try await Task.sleep(nanoseconds: 80_000_000)
        XCTAssertFalse(
            coordinator.isMicStreamingForTesting(),
            "Live mode escalation during active .native speech must still retire unsubmitted utterance"
        )
        XCTAssertEqual(
            coordinator.lastRequestedBannerForTesting(),
            "Audio interrupted. Please try again."
        )
    }
}
