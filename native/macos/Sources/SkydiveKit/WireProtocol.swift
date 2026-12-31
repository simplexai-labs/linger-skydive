import Darwin
import Foundation

public enum SkydiveProtocolConstants {
    public static let protocolVersion = 1
    public static let protocolMinorVersion = 1
    public static let protocolVersionString = "1.1"
    public static let hostBundleIdentifier = "com.simplexai.linger.desktop.preview"
    public static let companionAppName = "LingerSkydive.app"
    public static let companionBundleIdentifier = "com.heylinger.skydive"
    public static let companionExecutableName = "linger-skydive"
    public static let packagedExecutableRelativePath =
        "Contents/Resources/skydive/LingerSkydive.app/Contents/MacOS/linger-skydive"
    public static let maxScreenFrameBytes = 8 * 1024 * 1024
    public static let mediaHeaderSize = 13
    public static let syntheticEventMagic: Int64 = 0x534B5944 // "SKYD"
    public static let validNackReasons: Set<String> = [
        "user_takeover",
        "escape_killswitch",
        "user_stop",
        "stale_display_frame",
        "background_target_unavailable",
        "protected_app",
        "secure_input",
        "tcc_denied",
        "lease_preempted",
        "stale_lease_epoch",
    ]
    public static let companionCapabilities: [String] = [
        "protocol.v1.1",
        "binary.roi_jpeg",
        "roi.native_1x",
        "settler.atomic_frame_seq",
        "nack.correlated",
        "auth.fd_token",
        "lease.actuator_epoch",
        "watchdog.kqueue_parent",
        "audio.playback_gen",
        "voice.dual_track",
        "voice.host_mic_reservation",
        "capture.idle_hibernate",
        "capture.idle_visible_v1",
        "capture.exclusion_epoch",
        "mic_control",
        "playback_state",
        "turn_cancel",
        "post_state",
        "ax_delta_stable_ids",
        "roi_frame",
        "menu",
        "set_value",
        "select",
        "scroll_to",
        "hold_epoch",
        "timed_key_hold",
        "speech_hold_v2",
        "ax.unchanged_v1",
        "ax_revision_v1",
        "ax_on_demand_v1",
        "speech_gate_ts_v1",
        "voice.partial_stop_v1",
        "safety_guardian_v1",
        "guardian_patch_v1",
        "browser_address_focus_v1",
        "item_editor_focus_v1",
        "speech_focus_v1",
        "click_pacing_v1",
        "launcher_history_v1",
        "luma_grid_64x36_v1",
        "window_geometry_v1",
        "visual_primitive_v1",
    ] + (WebRTCEchoCanceller.isAvailable ? ["audio.aec3_verified_v1"] : [])

    /// Monotonic uptime in milliseconds for cross-component freshness checks.
    public static func monotonicNowMs() -> Double {
        Double(DispatchTime.now().uptimeNanoseconds) / 1_000_000.0
    }

    /// Wall-clock Unix epoch in milliseconds.
    public static func ntpNowMs() -> Double {
        Date().timeIntervalSince1970 * 1000.0
    }
}

public enum TileBudgetTier: String, Codable, Sendable, Equatable {
    case standard
    case inspect
}

public enum StreamCommandOp: String, Codable, Sendable, Equatable {
    case begin
    case delta
    case ready
    case cancelled
}

public enum CommandResultStatus: String, Codable, Sendable, Equatable {
    case succeeded
    case skipped
    case error
}

public enum CommandResultCode: String, Codable, Sendable, Equatable {
    case ok
    case staleContext = "stale_context"
    case effectUnknown = "effect_unknown"
    case staleDisplayFrame = "stale_display_frame"
    case overlappingLiveTyping = "overlapping_live_typing"
    case reviewCancelled = "review_cancelled"
    case cancelled
    case tccDenied = "tcc_denied"
    case protectedApp = "protected_app"
    case secureInput = "secure_input"
    case leasePreempted = "lease_preempted"
    case staleLeaseEpoch = "stale_lease_epoch"
    case executionFailed = "execution_failed"
}

public enum InputNackScope: String, Codable, Sendable, Equatable {
    case pointer
    case keyboard
    case click
    case all
}

public enum InputNackReason: String, Codable, Sendable, Equatable {
    case userTakeover = "user_takeover"
    case escapeKillswitch = "escape_killswitch"
    case userStop = "user_stop"
    case staleDisplayFrame = "stale_display_frame"
    case backgroundTargetUnavailable = "background_target_unavailable"
    case protectedApp = "protected_app"
    case secureInput = "secure_input"
    case tccDenied = "tcc_denied"
    case leasePreempted = "lease_preempted"
    case staleLeaseEpoch = "stale_lease_epoch"
}

public enum AudioClearReason: String, Codable, Sendable, Equatable {
    case userBargeIn = "user_barge_in"
    case escape
    case stop
    case watchdogTimeout = "watchdog_timeout"
    case voiceReconfigure = "voice_reconfigure"
}

public enum PointerSpeedMode: String, Codable, Sendable, Equatable, CaseIterable {
    case balanced
    case deliberate
    case fast
}

public enum SkydiveMode: String, Codable, Sendable, CaseIterable {
    case dryRun = "dry-run"
    case background = "background"
    case drive = "drive"
    case guide = "guide"
}

public enum BuddyState: String, Codable, Sendable {
    case idle
    case listening
    case thinking
    case working
    case waiting
    case paused
    case error
    case done
}

public enum MediaFrameKind: UInt8, Sendable {
    case screenJPEG = 1
    case micPCM16 = 2
    case ttsPCM16 = 3
    case roiJPEG = 4
}

public struct MediaFrame: Sendable, Equatable {
    public let kind: MediaFrameKind
    public let timestamp: Double
    public let seq: UInt32
    public let payload: Data

    public init(kind: MediaFrameKind, timestamp: Double, seq: UInt32, payload: Data) {
        self.kind = kind
        self.timestamp = timestamp
        self.seq = seq
        self.payload = payload
    }
}

public enum MediaFrameCodecError: Error, Equatable {
    case truncatedHeader
    case unknownKind(UInt8)
    case payloadTooLarge(Int)
}

public enum MediaFrameCodec {
    /// Encodes a 13-byte big-endian `>BdI` header followed by raw payload bytes.
    public static func encode(_ frame: MediaFrame) throws -> Data {
        if (frame.kind == .screenJPEG || frame.kind == .roiJPEG) &&
            frame.payload.count > SkydiveProtocolConstants.maxScreenFrameBytes {
            throw MediaFrameCodecError.payloadTooLarge(frame.payload.count)
        }
        var data = Data(capacity: SkydiveProtocolConstants.mediaHeaderSize + frame.payload.count)
        data.append(frame.kind.rawValue)

        var tsBits = frame.timestamp.bitPattern.bigEndian
        withUnsafeBytes(of: &tsBits) { data.append(contentsOf: $0) }

        var seqBE = frame.seq.bigEndian
        withUnsafeBytes(of: &seqBE) { data.append(contentsOf: $0) }

        data.append(frame.payload)
        return data
    }

    /// Decodes a 13-byte big-endian `>BdI` header and raw payload.
    public static func decode(_ data: Data) throws -> MediaFrame {
        guard data.count >= SkydiveProtocolConstants.mediaHeaderSize else {
            throw MediaFrameCodecError.truncatedHeader
        }
        let start = data.startIndex
        let rawKind = data[start]
        guard let kind = MediaFrameKind(rawValue: rawKind) else {
            throw MediaFrameCodecError.unknownKind(rawKind)
        }

        var tsBitsBE: UInt64 = 0
        _ = withUnsafeMutableBytes(of: &tsBitsBE) { dst in
            data.copyBytes(to: dst, from: data.index(start, offsetBy: 1)..<data.index(start, offsetBy: 9))
        }
        let timestamp = Double(bitPattern: UInt64(bigEndian: tsBitsBE))

        var seqBE: UInt32 = 0
        _ = withUnsafeMutableBytes(of: &seqBE) { dst in
            data.copyBytes(to: dst, from: data.index(start, offsetBy: 9)..<data.index(start, offsetBy: 13))
        }
        let seq = UInt32(bigEndian: seqBE)

        let payload = data.subdata(in: data.index(start, offsetBy: 13)..<data.endIndex)
        return MediaFrame(kind: kind, timestamp: timestamp, seq: seq, payload: payload)
    }
}

public enum ControlTokenError: Error, Equatable {
    case missingToken
    case unreadableFD(Int32, Int32)
    case invalidTokenFD(Int32)
    case tokenTooLarge(Int)
    case unreadableFile(String)
}

public enum ControlTokenLoader {
    public static let maxTokenBytes = 4096
    /// Reads the control socket auth token in priority order:
    /// 1. `SKYDIVE_CONTROL_TOKEN_FD` (inherited pipe FD, read to EOF and closed)
    /// 2. `SKYDIVE_CONTROL_TOKEN_FILE` (`0600` file, unlinked immediately after reading)
    /// 3. `SKYDIVE_CONTROL_TOKEN` environment fallback
    public static func load(environment: [String: String] = ProcessInfo.processInfo.environment) throws -> String {
        if let rawFD = environment["SKYDIVE_CONTROL_TOKEN_FD"]?.trimmingCharacters(in: .whitespacesAndNewlines) {
            guard let fd = Int32(rawFD), fd >= 0 else { throw ControlTokenError.invalidTokenFD(-1) }
            let token = try readAndCloseFD(fd)
            // A broken inherited channel cannot authenticate with a stale
            // fallback left over from a different launcher or session.
            guard !token.isEmpty else { throw ControlTokenError.missingToken }
            return token
        }

        if let filePath = environment["SKYDIVE_CONTROL_TOKEN_FILE"]?.trimmingCharacters(in: .whitespacesAndNewlines),
           !filePath.isEmpty {
            let token = try readAndUnlinkFile(atPath: filePath)
            if !token.isEmpty {
                return token
            }
        }

        if let envToken = environment["SKYDIVE_CONTROL_TOKEN"]?.trimmingCharacters(in: .whitespacesAndNewlines),
           !envToken.isEmpty {
            return envToken
        }

        throw ControlTokenError.missingToken
    }

    private static func readAndCloseFD(_ fd: Int32) throws -> String {
        defer { _ = Darwin.close(fd) }
        var st = Darwin.stat()
        if Darwin.fstat(fd, &st) == 0 {
            let fileType = st.st_mode & S_IFMT
            if fileType == S_IFDIR {
                throw ControlTokenError.invalidTokenFD(fd)
            }
        }
        var collected = Data()
        var buffer = [UInt8](repeating: 0, count: 1024)
        while true {
            let n = buffer.withUnsafeMutableBytes { ptr in
                Darwin.read(fd, ptr.baseAddress, ptr.count)
            }
            if n > 0 {
                if collected.count + n > maxTokenBytes {
                    throw ControlTokenError.tokenTooLarge(collected.count + n)
                }
                collected.append(contentsOf: buffer[0..<n])
            } else if n == 0 {
                break
            } else {
                let err = errno
                if err == EINTR {
                    continue
                }
                throw ControlTokenError.unreadableFD(fd, err)
            }
        }
        return String(data: collected, encoding: .utf8)?
            .trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
    }

    private static func readAndUnlinkFile(atPath path: String) throws -> String {
        defer { _ = Darwin.unlink(path) }
        guard let data = FileManager.default.contents(atPath: path),
              let raw = String(data: data, encoding: .utf8) else {
            throw ControlTokenError.unreadableFile(path)
        }
        return raw.trimmingCharacters(in: .whitespacesAndNewlines)
    }
}

/// JSON-compatible dynamic value for wire payloads.
public enum JSONValue: Codable, Equatable, Sendable {
    case null
    case bool(Bool)
    case int(Int64)
    case double(Double)
    case string(String)
    case array([JSONValue])
    case object([String: JSONValue])

    public init(from decoder: Decoder) throws {
        let container = try decoder.singleValueContainer()
        if container.decodeNil() {
            self = .null
        } else if let b = try? container.decode(Bool.self) {
            self = .bool(b)
        } else if let i = try? container.decode(Int64.self) {
            self = .int(i)
        } else if let d = try? container.decode(Double.self) {
            self = .double(d)
        } else if let s = try? container.decode(String.self) {
            self = .string(s)
        } else if let arr = try? container.decode([JSONValue].self) {
            self = .array(arr)
        } else if let obj = try? container.decode([String: JSONValue].self) {
            self = .object(obj)
        } else {
            throw DecodingError.dataCorruptedError(in: container, debugDescription: "Unsupported JSON value")
        }
    }

    public func encode(to encoder: Encoder) throws {
        var container = encoder.singleValueContainer()
        switch self {
        case .null:
            try container.encodeNil()
        case .bool(let b):
            try container.encode(b)
        case .int(let i):
            try container.encode(i)
        case .double(let d):
            try container.encode(d)
        case .string(let s):
            try container.encode(s)
        case .array(let arr):
            try container.encode(arr)
        case .object(let obj):
            try container.encode(obj)
        }
    }

    public var stringValue: String? {
        if case .string(let s) = self { return s }
        return nil
    }

    public var boolValue: Bool? {
        if case .bool(let b) = self { return b }
        return nil
    }

    public var intValue: Int? {
        switch self {
        case .int(let i): return Int(exactly: i)
        case .double(let d): return Int(exactly: d)
        default: return nil
        }
    }

    public var doubleValue: Double? {
        switch self {
        case .double(let d): return d
        case .int(let i): return Double(i)
        default: return nil
        }
    }

    public var arrayValue: [JSONValue]? {
        if case .array(let arr) = self { return arr }
        return nil
    }

    public var objectValue: [String: JSONValue]? {
        if case .object(let obj) = self { return obj }
        return nil
    }

    public subscript(key: String) -> JSONValue? {
        objectValue?[key]
    }
}

public struct WireEnvelope: Codable, Equatable, Sendable {
    public let type: String
    public let id: String
    public let seq: UInt64
    public let ts: Double
    public let data: [String: JSONValue]
    public let v: String?
    public let correlationId: String?

    enum CodingKeys: String, CodingKey {
        case type, id, seq, ts, data, v
        case correlationId = "correlation_id"
    }

    public init(
        type: String,
        id: String,
        seq: UInt64,
        ts: Double,
        data: [String: JSONValue],
        v: String? = nil,
        correlationId: String? = nil
    ) {
        self.type = type
        self.id = id
        self.seq = seq
        self.ts = ts
        self.data = data
        self.v = v
        self.correlationId = correlationId
    }

    public static func encode(_ envelope: WireEnvelope) throws -> Data {
        let encoder = JSONEncoder()
        return try encoder.encode(envelope)
    }

    public static func decode(_ data: Data) throws -> WireEnvelope {
        let decoder = JSONDecoder()
        return try decoder.decode(WireEnvelope.self, from: data)
    }
}

public struct SkydiveAnchor: Codable, Equatable, Sendable {
    public let x: Double
    public let y: Double
    public let diameter: Double?

    public init(x: Double, y: Double, diameter: Double? = nil) {
        self.x = x
        self.y = y
        self.diameter = diameter
    }
}

public struct ElementRef: Codable, Equatable, Sendable {
    public let tableId: String
    public let index: Int
    public let cueIndex: Int?
    public let preservePoint: Bool?

    public init(tableId: String, index: Int, cueIndex: Int? = nil, preservePoint: Bool? = nil) {
        self.tableId = tableId
        self.index = index
        self.cueIndex = cueIndex
        self.preservePoint = preservePoint
    }

    enum CodingKeys: String, CodingKey {
        case tableId = "table_id"
        case index
        case cueIndex = "cue_index"
        case preservePoint = "preserve_point"
    }
}

public struct CommandTargetPoint: Codable, Equatable, Sendable {
    public let x: Double
    public let y: Double
    public let display: UInt32?
    public let space: String?
}

public struct VisualPrimitiveCapabilityProfile: Codable, Equatable, Sendable {
    public let version: Int
    public let operations: [String]
    public let conditions: [String]
    public let anchor: [String]
    public let maxTargets: Int

    enum CodingKeys: String, CodingKey {
        case version, operations, conditions, anchor
        case maxTargets = "max_targets"
    }

    public init(
        version: Int = 1,
        operations: [String] = ["hold_until", "trigger_once"],
        conditions: [String] = ["enter", "cross_x", "cross_y", "dist_lt", "gap_x_lt", "gap_y_lt"],
        anchor: [String] = ["point", "bbox"],
        maxTargets: Int = 2
    ) {
        self.version = version
        self.operations = operations
        self.conditions = conditions
        self.anchor = anchor
        self.maxTargets = maxTargets
    }

    public func toJSONValue() -> JSONValue {
        .object([
            "version": .int(Int64(version)),
            "operations": .array(operations.map { .string($0) }),
            "conditions": .array(conditions.map { .string($0) }),
            "anchor": .array(anchor.map { .string($0) }),
            "max_targets": .int(Int64(maxTargets)),
        ])
    }
}

public struct VisualPrimitiveAnchor: Codable, Equatable, Sendable {
    public let x: Double
    public let y: Double
    public let bbox: [Double]?

    public init(x: Double, y: Double, bbox: [Double]? = nil) {
        self.x = x
        self.y = y
        self.bbox = bbox
    }
}

public struct VisualPrimitiveSpec: Codable, Equatable, Sendable {
    public let operation: String
    public let condition: String
    public let anchor: VisualPrimitiveAnchor
    public let secondAnchor: VisualPrimitiveAnchor?
    public let region: [Double]?
    public let threshold: Double?
    public let direction: String?
    public let referenceFrameSeq: UInt64
    public let timeoutMs: Double
    public let key: String?
    public let clickPoint: [Double]?
    public let holdMs: Double?
    public let whileHeld: String?

    enum CodingKeys: String, CodingKey {
        case operation, condition, anchor, region, threshold, direction, key
        case secondAnchor = "second_anchor"
        case referenceFrameSeq = "reference_frame_seq"
        case timeoutMs = "timeout_ms"
        case clickPoint = "click_point"
        case holdMs = "hold_ms"
        case whileHeld = "while_held"
    }

    public init(
        operation: String,
        condition: String,
        anchor: VisualPrimitiveAnchor,
        secondAnchor: VisualPrimitiveAnchor? = nil,
        region: [Double]? = nil,
        threshold: Double? = nil,
        direction: String? = nil,
        referenceFrameSeq: UInt64,
        timeoutMs: Double,
        key: String? = nil,
        clickPoint: [Double]? = nil,
        holdMs: Double? = nil,
        whileHeld: String? = nil
    ) {
        self.operation = operation
        self.condition = condition
        self.anchor = anchor
        self.secondAnchor = secondAnchor
        self.region = region
        self.threshold = threshold
        self.direction = direction
        self.referenceFrameSeq = referenceFrameSeq
        self.timeoutMs = timeoutMs
        self.key = key
        self.clickPoint = clickPoint
        self.holdMs = holdMs
        self.whileHeld = whileHeld
    }
}

public struct VisualPrimitiveOutcome: Codable, Equatable, Sendable {
    public let status: String
    public let trackerState: String?
    public let framesProcessed: Int?
    public let backtrackMs: Double?
    public let leadCompensationMs: Double?
    public let finalPoint: [Double]?
    public let secondFinalPoint: [Double]?
    public let trackerBackend: String?

    enum CodingKeys: String, CodingKey {
        case status
        case trackerState = "tracker_state"
        case framesProcessed = "frames_processed"
        case backtrackMs = "backtrack_ms"
        case leadCompensationMs = "lead_compensation_ms"
        case finalPoint = "final_point"
        case secondFinalPoint = "second_final_point"
        case trackerBackend = "tracker_backend"
    }

    public init(
        status: String,
        trackerState: String? = nil,
        framesProcessed: Int? = nil,
        backtrackMs: Double? = nil,
        leadCompensationMs: Double? = nil,
        finalPoint: [Double]? = nil,
        secondFinalPoint: [Double]? = nil,
        trackerBackend: String? = nil
    ) {
        self.status = status
        self.trackerState = trackerState
        self.framesProcessed = framesProcessed
        self.backtrackMs = backtrackMs
        self.leadCompensationMs = leadCompensationMs
        self.finalPoint = finalPoint
        self.secondFinalPoint = secondFinalPoint
        self.trackerBackend = trackerBackend
    }

    public func toJSONObject() -> [String: JSONValue] {
        var obj: [String: JSONValue] = ["status": .string(status)]
        if let trackerState { obj["tracker_state"] = .string(trackerState) }
        if let framesProcessed { obj["frames_processed"] = .int(Int64(framesProcessed)) }
        if let backtrackMs { obj["backtrack_ms"] = .double(backtrackMs) }
        if let leadCompensationMs { obj["lead_compensation_ms"] = .double(leadCompensationMs) }
        if let finalPoint, finalPoint.count == 2 {
            obj["final_point"] = .array([.double(finalPoint[0]), .double(finalPoint[1])])
        }
        if let secondFinalPoint, secondFinalPoint.count == 2 {
            obj["second_final_point"] = .array([.double(secondFinalPoint[0]), .double(secondFinalPoint[1])])
        }
        if let trackerBackend { obj["tracker_backend"] = .string(trackerBackend) }
        return obj
    }
}

public struct ComputerCommand: Codable, Equatable, Sendable {
    public let line: String
    public let verb: String
    public let args: [JSONValue]
    public let element: ElementRef?
    /// Requires the observed address field or item editor. Never retargets or moves focus.
    public let inputFocus: ElementRef?
    public let target: CommandTargetPoint?
    public let endTarget: CommandTargetPoint?
    public let waypoints: [CommandTargetPoint]?
    public let clickCount: Int?
    public let readLabelsAfter: Bool?
    public let visualPrimitive: VisualPrimitiveSpec?

    enum CodingKeys: String, CodingKey {
        case line
        case verb
        case args
        case element
        case inputFocus = "input_focus"
        case target
        case endTarget = "end_target"
        case waypoints
        case clickCount = "click_count"
        case readLabelsAfter = "read_labels_after"
        case visualPrimitive = "visual_primitive"
    }

    public init(
        line: String,
        verb: String,
        args: [JSONValue] = [],
        element: ElementRef? = nil,
        inputFocus: ElementRef? = nil,
        target: CommandTargetPoint? = nil,
        endTarget: CommandTargetPoint? = nil,
        waypoints: [CommandTargetPoint]? = nil,
        clickCount: Int? = nil,
        readLabelsAfter: Bool? = nil,
        visualPrimitive: VisualPrimitiveSpec? = nil
    ) {
        self.line = line
        self.verb = verb
        self.args = args
        self.element = element
        self.inputFocus = inputFocus
        self.target = target
        self.endTarget = endTarget
        self.waypoints = waypoints
        self.clickCount = clickCount
        self.readLabelsAfter = readLabelsAfter
        self.visualPrimitive = visualPrimitive
    }
}

public struct StreamingCommandUpdate: Codable, Equatable, Sendable {
    public let op: StreamCommandOp
    public let commandId: String
    public let commandType: String?
    public let batchSeq: UInt64?
    public let inputCaptureMonotonicMs: Double?
    public let inputCaptureNtpMs: Double?
    public let append: String?
    public let points: [[Double]]?
    public let command: ComputerCommand?
    public let sleepMode: String?

    enum CodingKeys: String, CodingKey {
        case op
        case commandId = "command_id"
        case commandType = "command_type"
        case batchSeq = "batch_seq"
        case inputCaptureMonotonicMs = "input_capture_monotonic_ms"
        case inputCaptureNtpMs = "input_capture_ntp_ms"
        case append
        case points
        case command
        case sleepMode = "sleep_mode"
    }

    public init(
        op: StreamCommandOp,
        commandId: String,
        commandType: String? = nil,
        batchSeq: UInt64? = nil,
        inputCaptureMonotonicMs: Double? = nil,
        inputCaptureNtpMs: Double? = nil,
        append: String? = nil,
        points: [[Double]]? = nil,
        command: ComputerCommand? = nil,
        sleepMode: String? = nil
    ) {
        self.op = op
        self.commandId = commandId
        self.commandType = commandType
        self.batchSeq = batchSeq
        self.inputCaptureMonotonicMs = inputCaptureMonotonicMs
        self.inputCaptureNtpMs = inputCaptureNtpMs
        self.append = append
        self.points = points
        self.command = command
        self.sleepMode = sleepMode
    }
}

public struct ComputerCommandsPayload: Codable, Equatable, Sendable {
    public let checkId: String?
    public let cmdId: String
    public let mode: SkydiveMode
    public let frameSeq: UInt64
    public let frameGen: UInt64
    public let leaseEpoch: Int64?
    public let inputCapturePID: Int32?
    public let inputSpeechSeq: UInt64?
    public let targetBundleId: String?
    public let cmds: [ComputerCommand]
    public let batchSeq: UInt64?
    public let inputCaptureMonotonicMs: Double?
    public let inputCaptureNtpMs: Double?
    public let sleepMode: String?
    public let streamUpdates: [StreamingCommandUpdate]?

    enum CodingKeys: String, CodingKey {
        case checkId = "check_id"
        case cmdId = "cmd_id"
        case mode
        case frameSeq = "frame_seq"
        case frameGen = "frame_gen"
        case leaseEpoch = "lease_epoch"
        case inputCapturePID = "input_capture_pid"
        case inputSpeechSeq = "input_speech_seq"
        case targetBundleId = "target_bundle_id"
        case cmds
        case batchSeq = "batch_seq"
        case inputCaptureMonotonicMs = "input_capture_monotonic_ms"
        case inputCaptureNtpMs = "input_capture_ntp_ms"
        case sleepMode = "sleep_mode"
        case streamUpdates = "stream_updates"
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.checkId = try c.decodeIfPresent(String.self, forKey: .checkId)
        self.cmdId = try c.decode(String.self, forKey: .cmdId)
        self.mode = try c.decode(SkydiveMode.self, forKey: .mode)
        self.frameSeq = try c.decodeIfPresent(UInt64.self, forKey: .frameSeq) ?? 0
        self.frameGen = try c.decodeIfPresent(UInt64.self, forKey: .frameGen) ?? 0
        self.leaseEpoch = try c.decodeIfPresent(Int64.self, forKey: .leaseEpoch)
        self.inputCapturePID = try c.decodeIfPresent(Int32.self, forKey: .inputCapturePID)
        self.inputSpeechSeq = try c.decodeIfPresent(UInt64.self, forKey: .inputSpeechSeq)
        self.targetBundleId = try c.decodeIfPresent(String.self, forKey: .targetBundleId)
        self.cmds = try c.decodeIfPresent([ComputerCommand].self, forKey: .cmds) ?? []
        self.batchSeq = try c.decodeIfPresent(UInt64.self, forKey: .batchSeq)
        self.inputCaptureMonotonicMs = try c.decodeIfPresent(Double.self, forKey: .inputCaptureMonotonicMs)
        self.inputCaptureNtpMs = try c.decodeIfPresent(Double.self, forKey: .inputCaptureNtpMs)
        self.sleepMode = try c.decodeIfPresent(String.self, forKey: .sleepMode)
        self.streamUpdates = try c.decodeIfPresent([StreamingCommandUpdate].self, forKey: .streamUpdates)
    }

    public init(
        cmdId: String,
        checkId: String? = nil,
        mode: SkydiveMode,
        frameSeq: UInt64,
        frameGen: UInt64,
        leaseEpoch: Int64? = nil,
        inputCapturePID: Int32? = nil,
        inputSpeechSeq: UInt64? = nil,
        targetBundleId: String? = nil,
        cmds: [ComputerCommand] = [],
        batchSeq: UInt64? = nil,
        inputCaptureMonotonicMs: Double? = nil,
        inputCaptureNtpMs: Double? = nil,
        sleepMode: String? = nil,
        streamUpdates: [StreamingCommandUpdate]? = nil
    ) {
        self.checkId = checkId
        self.cmdId = cmdId
        self.mode = mode
        self.frameSeq = frameSeq
        self.frameGen = frameGen
        self.leaseEpoch = leaseEpoch
        self.inputCapturePID = inputCapturePID
        self.inputSpeechSeq = inputSpeechSeq
        self.targetBundleId = targetBundleId
        self.cmds = cmds
        self.batchSeq = batchSeq
        self.inputCaptureMonotonicMs = inputCaptureMonotonicMs
        self.inputCaptureNtpMs = inputCaptureNtpMs
        self.sleepMode = sleepMode
        self.streamUpdates = streamUpdates
    }
}

public struct ComputerInspectRequestPayload: Codable, Equatable, Sendable {
    public let requestId: String
    public let tier: TileBudgetTier
    public let readLabels: Bool?
    public let axFrameSeq: UInt64?
    public let peekDisplayID: UInt32?
    public let peekStatic: Bool?
    public let sourceFrameGen: UInt64?
    public let rect: [Double]?
    public let roiNative1x: Bool?
    public let captureMonotonicMs: Double?

    enum CodingKeys: String, CodingKey {
        case requestId = "request_id"
        case tier
        case readLabels = "read_labels"
        case axFrameSeq = "ax_frame_seq"
        case peekDisplayID = "peek_display_id"
        case peekStatic = "peek_static"
        case sourceFrameGen = "source_frame_gen"
        case rect
        case roiNative1x = "roi_native_1x"
        case captureMonotonicMs = "capture_monotonic_ms"
    }

    public init(
        requestId: String,
        tier: TileBudgetTier = .inspect,
        rect: [Double]? = nil,
        readLabels: Bool? = nil,
        axFrameSeq: UInt64? = nil,
        peekDisplayID: UInt32? = nil,
        peekStatic: Bool? = nil,
        sourceFrameGen: UInt64? = nil,
        roiNative1x: Bool? = nil,
        captureMonotonicMs: Double? = nil
    ) {
        self.requestId = requestId
        self.tier = tier
        self.rect = rect
        self.readLabels = readLabels
        self.axFrameSeq = axFrameSeq
        self.peekDisplayID = peekDisplayID
        self.peekStatic = peekStatic
        self.sourceFrameGen = sourceFrameGen
        self.roiNative1x = roiNative1x
        self.captureMonotonicMs = captureMonotonicMs
    }
}

public struct AudioClearPayload: Codable, Equatable, Sendable {
    public let reason: AudioClearReason
    public let clearedBeforeSeq: UInt32?

    enum CodingKeys: String, CodingKey {
        case reason
        case clearedBeforeSeq = "cleared_before_seq"
    }

    public init(reason: AudioClearReason, clearedBeforeSeq: UInt32? = nil) {
        self.reason = reason
        self.clearedBeforeSeq = clearedBeforeSeq
    }
}

public struct ConfirmRequestPayload: Codable, Equatable, Sendable {
    func isBound(to session: String?, nowMs: Double) -> Bool {
        guard let session, sessionId == session, !session.isEmpty,
              let turnId, !turnId.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
              let actionId, !actionId.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
              let expiresAtMs, expiresAtMs.isFinite, nowMs < expiresAtMs,
              countdownS > 0, countdownS <= 30 else { return false }
        return true
    }

    func responseData(approved: Bool, stale: Bool = false) -> [String: JSONValue] {
        var data: [String: JSONValue] = [
            "confirm_id": .string(confirmId),
            "check_id": .string(checkId),
            "cmd_id": .string(cmdId),
            "source": .string(approved ? "tab" : "cancel"),
            "approved": .bool(approved)
        ]
        if stale && !approved { data["code"] = .string("stale_context") }
        if let sessionId, !sessionId.isEmpty, let turnId, !turnId.isEmpty, let actionId, !actionId.isEmpty {
            data["session_id"] = .string(sessionId)
            data["turn_id"] = .string(turnId)
            data["action_id"] = .string(actionId)
        }
        return data
    }

    public let checkId: String
    public let frameGen: UInt64
    public let frameSeq: UInt64?
    // Populated only by NativeGuardian. Neither peers nor a JSON number can supply this proof.
    public internal(set) var targetPatchHash: UInt64? = nil
    public let command: ComputerCommand
    public let mode: SkydiveMode
    public let inputCapturePID: Int32?
    public let targetBundleId: String?
    public let confirmId: String
    public let cmdId: String
    public let summary: String
    public let countdownS: Double
    public let sessionId: String?
    public let turnId: String?
    public let actionId: String?
    public let expiresAtMs: Double?

    public init(checkId: String, frameGen: UInt64, command: ComputerCommand, mode: SkydiveMode,
                inputCapturePID: Int32?, targetBundleId: String?, confirmId: String, cmdId: String,
                summary: String, countdownS: Double, sessionId: String? = nil, turnId: String? = nil,
                actionId: String? = nil, expiresAtMs: Double? = nil, frameSeq: UInt64? = nil) {
        self.frameSeq = frameSeq
        self.checkId = checkId
        self.frameGen = frameGen
        self.command = command
        self.mode = mode
        self.inputCapturePID = inputCapturePID
        self.targetBundleId = targetBundleId
        self.confirmId = confirmId
        self.cmdId = cmdId
        self.summary = summary
        self.countdownS = countdownS
        self.sessionId = sessionId
        self.turnId = turnId
        self.actionId = actionId
        self.expiresAtMs = expiresAtMs
    }

    enum CodingKeys: String, CodingKey {
        case checkId = "check_id"
        case frameGen = "frame_gen"
        case frameSeq = "frame_seq"
        case command, mode
        case inputCapturePID = "input_capture_pid"
        case targetBundleId = "target_bundle_id"
        case confirmId = "confirm_id"
        case cmdId = "cmd_id"
        case summary
        case countdownS = "countdown_s"
        case sessionId = "session_id"
        case turnId = "turn_id"
        case actionId = "action_id"
        case expiresAtMs = "expires_at_ms"
    }
}

public struct ActuatorLeaseSnapshot: Codable, Equatable, Sendable {
    public let sessionId: String
    public let owner: String
    public let leaseId: String
    public let epoch: Int64
    public let expiresAtMs: Double
    public let lockDisplay: Bool?
    public let lockedDisplayId: UInt32?

    enum CodingKeys: String, CodingKey {
        case sessionId = "session_id"
        case owner
        case leaseId = "lease_id"
        case epoch
        case expiresAtMs = "expires_at_ms"
        case lockDisplay = "lock_display"
        case lockedDisplayId = "locked_display_id"
    }

    public init(
        sessionId: String,
        owner: String,
        leaseId: String,
        epoch: Int64,
        expiresAtMs: Double,
        lockDisplay: Bool? = nil,
        lockedDisplayId: UInt32? = nil
    ) {
        self.sessionId = sessionId
        self.owner = owner
        self.leaseId = leaseId
        self.epoch = epoch
        self.expiresAtMs = expiresAtMs
        self.lockDisplay = lockDisplay
        self.lockedDisplayId = lockedDisplayId
    }
}

public enum SkydiveTCCMatrix {
    public static let requiredCompanionUsageKeys: Set<String> = [
        "NSScreenCaptureUsageDescription",
        "NSMicrophoneUsageDescription",
        "NSSpeechRecognitionUsageDescription",
        "NSAppleEventsUsageDescription",
    ]
    public static let requiredOuterUsageKeys: Set<String> = [
        "NSScreenCaptureUsageDescription",
        "NSMicrophoneUsageDescription",
        "NSSpeechRecognitionUsageDescription",
        "NSAppleEventsUsageDescription",
    ]
}

public struct InkDrawPayload: Codable, Equatable, Sendable {
    public let shape: String
    public let rect: [Double]
    public let end: [Double]?
    public let color: String?
    public let text: String?
    public let ttlMs: Int
    public let clip: [Double]?
    public var points: [[Double]]? = nil
    public var angles: [Double]? = nil
    public var tool: String? = nil
    public var gesture: String? = nil

    enum CodingKeys: String, CodingKey {
        case points, angles, tool, gesture
        case shape
        case rect
        case end
        case color
        case text
        case ttlMs = "ttl_ms"
        case clip
    }
}

public struct DisplayDescriptor: Codable, Equatable, Sendable {
    public let displayId: UInt32
    public let rect: [Double]
    public let scale: Double
    public let isActive: Bool

    enum CodingKeys: String, CodingKey {
        case displayId = "display_id"
        case rect
        case scale
        case isActive = "is_active"
    }

    public init(displayId: UInt32, rect: [Double], scale: Double, isActive: Bool) {
        self.displayId = displayId
        self.rect = rect
        self.scale = scale
        self.isActive = isActive
    }
}

public struct CommandPostState: Codable, Equatable, Sendable {
    public var appActivated: String?
    public var focusChanged: Bool?
    public var valueChanged: Bool?
    public var valueReadback: String?
    public var windowOpened: Bool?
    public var menuInvoked: Bool?
    public var settledFrameSeq: UInt64?
    public var settleMs: Double?
    public var settleReason: String?

    enum CodingKeys: String, CodingKey {
        case appActivated = "app_activated"
        case focusChanged = "focus_changed"
        case valueChanged = "value_changed"
        case valueReadback = "value_readback"
        case windowOpened = "window_opened"
        case menuInvoked = "menu_invoked"
        case settledFrameSeq = "settled_frame_seq"
        case settleMs = "settle_ms"
        case settleReason = "settle_reason"
    }

    public init(
        appActivated: String? = nil,
        focusChanged: Bool? = nil,
        valueChanged: Bool? = nil,
        valueReadback: String? = nil,
        windowOpened: Bool? = nil,
        menuInvoked: Bool? = nil,
        settledFrameSeq: UInt64? = nil,
        settleMs: Double? = nil,
        settleReason: String? = nil
    ) {
        self.appActivated = appActivated
        self.focusChanged = focusChanged
        self.valueChanged = valueChanged
        self.valueReadback = valueReadback
        self.windowOpened = windowOpened
        self.menuInvoked = menuInvoked
        self.settledFrameSeq = settledFrameSeq
        self.settleMs = settleMs
        self.settleReason = settleReason
    }

    public var isEmpty: Bool {
        appActivated == nil &&
        focusChanged == nil &&
        valueChanged == nil &&
        valueReadback == nil &&
        windowOpened == nil &&
        menuInvoked == nil &&
        settledFrameSeq == nil &&
        settleMs == nil &&
        settleReason == nil
    }

    public func toJSONObject() -> [String: JSONValue] {
        var obj: [String: JSONValue] = [:]
        if let appActivated { obj["app_activated"] = .string(appActivated) }
        if let focusChanged { obj["focus_changed"] = .bool(focusChanged) }
        if let valueChanged { obj["value_changed"] = .bool(valueChanged) }
        if let valueReadback { obj["value_readback"] = .string(valueReadback) }
        if let windowOpened { obj["window_opened"] = .bool(windowOpened) }
        if let menuInvoked { obj["menu_invoked"] = .bool(menuInvoked) }
        if let settledFrameSeq { obj["settled_frame_seq"] = .int(Int64(settledFrameSeq)) }
        if let settleMs { obj["settle_ms"] = .double(settleMs) }
        if let settleReason { obj["settle_reason"] = .string(settleReason) }
        return obj
    }
}

public struct AXElementEntry: Codable, Equatable, Sendable {
    public let n: Int
    public let role: String
    public let name: String
    public let value: String?
    public let enabled: Bool?
    public let bounds: [Double]
    public let actions: [String]
    public let axIdentifier: String?
    public let windowId: UInt32?
    public let isDefault: Bool?
    public let isCancel: Bool?
    public let inDialog: Bool?
    public let shortcut: String?
    public let parentN: Int?
    public let selectionGroup: Int?
    public let isSelectableRow: Bool?
    public let isFocusedEditable: Bool?
    public let scrollX: Double?
    public let scrollY: Double?

    enum CodingKeys: String, CodingKey {
        case n, role, name, value, enabled, bounds, actions
        case axIdentifier = "ax_identifier"
        case windowId = "window_id"
        case isDefault = "is_default"
        case isCancel = "is_cancel"
        case inDialog = "in_dialog"
        case shortcut
        case parentN = "parent_n"
        case selectionGroup = "selection_group"
        case isSelectableRow = "is_selectable_row"
        case isFocusedEditable = "is_focused_editable"
        case scrollX = "scroll_x"
        case scrollY = "scroll_y"
    }

    public init(
        n: Int,
        role: String,
        name: String,
        value: String? = nil,
        enabled: Bool? = nil,
        bounds: [Double],
        actions: [String],
        axIdentifier: String? = nil,
        windowId: UInt32? = nil,
        isDefault: Bool? = nil,
        isCancel: Bool? = nil,
        inDialog: Bool? = nil,
        shortcut: String? = nil,
        parentN: Int? = nil,
        selectionGroup: Int? = nil,
        isSelectableRow: Bool? = nil,
        isFocusedEditable: Bool? = nil,
        scrollX: Double? = nil,
        scrollY: Double? = nil
    ) {
        self.n = n
        self.role = role
        self.name = name
        self.value = value
        self.enabled = enabled
        self.bounds = bounds
        self.actions = actions
        self.axIdentifier = axIdentifier
        self.windowId = windowId
        self.isDefault = isDefault
        self.isCancel = isCancel
        self.inDialog = inDialog
        self.shortcut = shortcut
        self.parentN = parentN
        self.selectionGroup = selectionGroup
        self.isSelectableRow = isSelectableRow
        self.isFocusedEditable = isFocusedEditable
        self.scrollX = scrollX
        self.scrollY = scrollY
    }
}

public struct PermissionsSnapshot: Codable, Equatable, Sendable {
    public let screenRecording: String
    public let accessibility: String
    public let microphone: String
    public let relaunchRequired: Bool

    enum CodingKeys: String, CodingKey {
        case screenRecording = "screen_recording"
        case accessibility
        case microphone
        case relaunchRequired = "relaunch_required"
    }

    public func toJSONObject() -> [String: JSONValue] {
        [
            "screen_recording": .string(screenRecording),
            "accessibility": .string(accessibility),
            "microphone": .string(microphone),
            "relaunch_required": .bool(relaunchRequired),
        ]
    }
}
