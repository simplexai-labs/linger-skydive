import AppKit
import CommonCrypto
import Foundation
import Network
import Security

/// 3-tier outbound priority scheduler for UDS WebSocket framing [D2-06]:
/// - `.control` (0): JSON control envelopes, NACKs, receipts, mic audio, and pinned settled frames (NEVER dropped).
/// - `.roi` (1): 1:1 Retina `.roiJPEG` + paired `media.frame.meta` (NEVER dropped, behind control).
/// - `.video` (2): Live `.screenJPEG` + paired `media.frame.meta` (sheds stale older unpinned frames under backpressure).
public enum OutboundFramePriority: Int, Comparable, Sendable {
    case control = 0
    case roi = 1
    case video = 2

    public static func < (lhs: OutboundFramePriority, rhs: OutboundFramePriority) -> Bool {
        lhs.rawValue < rhs.rawValue
    }
}

public struct OutboundScheduledUnit: Sendable, Equatable {
    public struct WireChunk: Sendable, Equatable {
        public let opcode: UInt8
        public let payload: Data

        public init(opcode: UInt8, payload: Data) {
            self.opcode = opcode
            self.payload = payload
        }
    }

    public let priority: OutboundFramePriority
    public let frameSeq: UInt32?
    public let chunks: [WireChunk]

    public init(priority: OutboundFramePriority, frameSeq: UInt32? = nil, chunks: [WireChunk]) {
        self.priority = priority
        self.frameSeq = frameSeq
        self.chunks = chunks
    }
}

public enum PinVideoFrameResult: Equatable, Sendable {
    case alreadyTransmitted(UInt32)
    case promoted(UInt32)
    case substituted(UInt32)
    case unavailable
}

public struct OutboundFrameScheduler: Sendable {
    public let maxInFlightUnits: Int
    public let maxQueuedVideoUnits: Int

    public private(set) var inFlightUnits: Int = 0
    public private(set) var droppedVideoFrames: UInt64 = 0

    private var controlQueue: [OutboundScheduledUnit] = []
    private var roiQueue: [OutboundScheduledUnit] = []
    private var videoQueue: [OutboundScheduledUnit] = []
    private var recentTransmittedSeqs: [UInt32] = []

    public init(maxInFlightUnits: Int = 2, maxQueuedVideoUnits: Int = 1) {
        self.maxInFlightUnits = max(1, maxInFlightUnits)
        self.maxQueuedVideoUnits = max(1, maxQueuedVideoUnits)
    }

    public var queuedControlCount: Int { controlQueue.count }
    public var queuedROICount: Int { roiQueue.count }
    public var queuedVideoCount: Int { videoQueue.count }

    mutating func invalidateCapture() {
        // Control contains receipts, mic data and promoted screen frames.
        // Keep unrelated traffic and preserve the actual in-flight count.
        controlQueue.removeAll { $0.frameSeq != nil }
        roiQueue.removeAll()
        videoQueue.removeAll()
        recentTransmittedSeqs.removeAll()
    }

    // AX cannot overtake its own metadata and pixels. If the source video
    // was already shed, a newer sequence must never inherit this AX table.
    mutating func enqueueAX(_ payload: Data, after seq: UInt32) -> Bool {
        let chunk = OutboundScheduledUnit.WireChunk(opcode: 0x1, payload: payload)
        if let i = videoQueue.firstIndex(where: { $0.frameSeq == seq }) {
            let video = videoQueue.remove(at: i)
            controlQueue.append(.init(priority: .control, frameSeq: seq, chunks: video.chunks + [chunk]))
        } else if let i = controlQueue.firstIndex(where: { $0.frameSeq == seq }) {
            let video = controlQueue[i]
            controlQueue[i] = .init(priority: .control, frameSeq: seq, chunks: video.chunks + [chunk])
        } else {
            guard recentTransmittedSeqs.contains(seq) else { return false }
            controlQueue.append(.init(priority: .control, frameSeq: seq, chunks: [chunk]))
        }
        return true
    }

    public mutating func reset() {
        inFlightUnits = 0
        controlQueue.removeAll()
        roiQueue.removeAll()
        videoQueue.removeAll()
        recentTransmittedSeqs.removeAll()
    }

    public mutating func enqueue(_ unit: OutboundScheduledUnit) {
        switch unit.priority {
        case .control:
            controlQueue.append(unit)
        case .roi:
            roiQueue.append(unit)
        case .video:
            if videoQueue.count >= maxQueuedVideoUnits {
                let overflow = (videoQueue.count - maxQueuedVideoUnits) + 1
                let dropCount = min(overflow, videoQueue.count)
                if dropCount > 0 {
                    videoQueue.removeFirst(dropCount)
                    droppedVideoFrames &+= UInt64(dropCount)
                }
            }
            videoQueue.append(unit)
        }
    }

    /// Ensures a settled frame reference can NEVER point at a video frame dropped by backpressure:
    /// - `.promoted(seq)` if `seq` was waiting in `videoQueue` (moved into `controlQueue` ahead of receipts),
    /// - `.alreadyTransmitted(seq)` if `seq` is already transmitted or in `controlQueue`,
    /// - `.substituted(newerSeq)` if `seq` was shed in favor of a fresher `newerSeq > seq` (promoting `newerSeq` if queued),
    /// - `.unavailable` if no frame `>= seq` was retained or transmitted.
    public mutating func resolveOrPinSettledVideoFrame(seq: UInt32) -> PinVideoFrameResult {
        if let idx = videoQueue.firstIndex(where: { $0.frameSeq == seq }) {
            let unit = videoQueue.remove(at: idx)
            controlQueue.append(
                OutboundScheduledUnit(priority: .control, frameSeq: unit.frameSeq, chunks: unit.chunks)
            )
            return .promoted(seq)
        }
        if controlQueue.contains(where: { $0.frameSeq == seq }) ||
            recentTransmittedSeqs.contains(seq) {
            return .alreadyTransmitted(seq)
        }
        if let newestIdx = videoQueue.indices.last,
           let newestSeq = videoQueue[newestIdx].frameSeq,
           newestSeq > seq {
            let unit = videoQueue.remove(at: newestIdx)
            controlQueue.append(
                OutboundScheduledUnit(priority: .control, frameSeq: unit.frameSeq, chunks: unit.chunks)
            )
            return .substituted(newestSeq)
        }
        if let newestSent = recentTransmittedSeqs.last(where: { $0 > seq }) {
            return .substituted(newestSent)
        }
        return .unavailable
    }

    @discardableResult
    public mutating func pinVideoFrame(seq: UInt32) -> Bool {
        if case .promoted = resolveOrPinSettledVideoFrame(seq: seq) {
            return true
        }
        return false
    }

    private mutating func noteTransmitted(_ unit: OutboundScheduledUnit) {
        guard unit.priority != .roi, let seq = unit.frameSeq,
              unit.chunks.contains(where: { $0.opcode == 0x2 }) else { return }
        recentTransmittedSeqs.append(seq)
        if recentTransmittedSeqs.count > 64 {
            recentTransmittedSeqs.removeFirst(recentTransmittedSeqs.count - 64)
        }
    }

    public mutating func popNextForSend() -> OutboundScheduledUnit? {
        guard inFlightUnits < maxInFlightUnits else {
            return nil
        }
        if !controlQueue.isEmpty {
            inFlightUnits += 1
            let unit = controlQueue.removeFirst()
            noteTransmitted(unit)
            return unit
        }
        if !roiQueue.isEmpty {
            inFlightUnits += 1
            let unit = roiQueue.removeFirst()
            noteTransmitted(unit)
            return unit
        }
        if !videoQueue.isEmpty {
            inFlightUnits += 1
            let unit = videoQueue.removeFirst()
            noteTransmitted(unit)
            return unit
        }
        return nil
    }

    public mutating func didCompleteSend() {
        if inFlightUnits > 0 {
            inFlightUnits -= 1
        }
    }
}

public final class ControlSocketClient: @unchecked Sendable {
    public typealias TextHandler = @Sendable (WireEnvelope) -> Void
    public typealias BinaryHandler = @Sendable (MediaFrame) -> Void
    public typealias StateHandler = @Sendable (Bool, Error?) -> Void

    private let socketPath: String
    private let authToken: String
    private let appVersion: String
    private let queue = DispatchQueue(label: "com.heylinger.skydive.control-socket", qos: .userInitiated)
    private var connection: NWConnection?
    private let lock = NSLock()
    private var outgoingSeq: UInt64 = 0
    private var isStopped = false
    private var handshakeComplete = false
    private var expectedAcceptKey: String = ""
    private var readBuffer = Data()
    private var fragmentedOpcode: UInt8?
    private var fragmentedPayload = Data()
    private var scheduler = OutboundFrameScheduler(maxInFlightUnits: 1, maxQueuedVideoUnits: 1)

    public var onTextFrame: TextHandler?
    public var onBinaryFrame: BinaryHandler?
    public var onConnectionStateChanged: StateHandler?

    public init(socketPath: String, authToken: String, appVersion: String) {
        self.socketPath = socketPath
        self.authToken = authToken
        self.appVersion = appVersion
    }

    public func connect() {
        lock.lock()
        isStopped = false
        handshakeComplete = false
        expectedAcceptKey = ""
        readBuffer.removeAll()
        fragmentedOpcode = nil
        fragmentedPayload.removeAll()
        scheduler.reset()
        lock.unlock()

        let tcpOptions = NWProtocolTCP.Options()
        tcpOptions.noDelay = true
        let params = NWParameters(tls: nil, tcp: tcpOptions)
        let endpoint = NWEndpoint.unix(path: socketPath)
        let conn = NWConnection(to: endpoint, using: params)

        lock.lock()
        self.connection = conn
        lock.unlock()

        conn.stateUpdateHandler = { [weak self] state in
            self?.handleState(state, for: conn)
        }
        conn.start(queue: queue)
    }

    public func disconnect() {
        lock.lock()
        let alreadyStopped = isStopped
        isStopped = true
        let conn = connection
        connection = nil
        scheduler.reset()
        lock.unlock()

        if !alreadyStopped, let conn {
            let closeFrame = encodeWebSocketFrame(opcode: 0x8, payload: Data())
            conn.send(content: closeFrame, completion: .contentProcessed { _ in
                conn.cancel()
            })
        } else {
            conn?.cancel()
        }
    }

    public func nextSeq() -> UInt64 {
        lock.lock()
        defer { lock.unlock() }
        outgoingSeq += 1
        return outgoingSeq
    }

    public func droppedVideoFrameCount() -> UInt64 {
        lock.withLock { scheduler.droppedVideoFrames }
    }

    public func resolveOrPinSettledVideoFrame(seq: UInt32) -> PinVideoFrameResult {
        let outcome = lock.withLock { scheduler.resolveOrPinSettledVideoFrame(seq: seq) }
        switch outcome {
        case .promoted, .substituted:
            drainOutboundQueue()
        case .alreadyTransmitted, .unavailable:
            break
        }
        return outcome
    }

    func invalidateQueuedCapture() {
        lock.withLock { scheduler.invalidateCapture() }
    }

    @discardableResult
    public func pinVideoFrame(seq: UInt32) -> Bool {
        if case .promoted = resolveOrPinSettledVideoFrame(seq: seq) {
            return true
        }
        return false
    }

    public func sendText(
        type: String,
        id: String = UUID().uuidString,
        data: [String: JSONValue],
        correlationId: String? = nil
    ) {
        let envelope = WireEnvelope(
            type: type,
            id: id,
            seq: nextSeq(),
            ts: Date().timeIntervalSince1970 * 1000.0,
            data: data,
            correlationId: correlationId
        )
        guard let encoded = try? WireEnvelope.encode(envelope) else {
            return
        }
        enqueueScheduledUnit(
            OutboundScheduledUnit(
                priority: .control,
                chunks: [.init(opcode: 0x1, payload: encoded)]
            )
        )
    }

    enum AXMessage: String {
        case elements = "ax.elements"
        case unchanged = "ax.unchanged"
        case invalidated = "ax.invalidated"
        case verified = "ax.verified"
    }

    @discardableResult
    func sendAXElements(_ data: [String: JSONValue], kind: AXMessage = .elements) -> Bool {
        guard let seq = data["frame_seq"]?.intValue.flatMap(UInt32.init(exactly:)) else { return false }
        let envelope = WireEnvelope(type: kind.rawValue, id: UUID().uuidString, seq: nextSeq(),
                                    ts: Date().timeIntervalSince1970 * 1_000, data: data)
        guard let payload = try? WireEnvelope.encode(envelope) else { return false }
        let queued = lock.withLock {
            !isStopped && handshakeComplete && connection != nil && scheduler.enqueueAX(payload, after: seq)
        }
        if queued { drainOutboundQueue() }
        return queued
    }

    public func sendBinary(_ frame: MediaFrame) {
        guard let encoded = try? MediaFrameCodec.encode(frame) else {
            return
        }
        let priority: OutboundFramePriority
        switch frame.kind {
        case .micPCM16, .ttsPCM16:
            priority = .control
        case .roiJPEG:
            priority = .roi
        case .screenJPEG:
            priority = .video
        }
        enqueueScheduledUnit(
            OutboundScheduledUnit(
                priority: priority,
                frameSeq: frame.kind == .screenJPEG ? frame.seq : nil,
                chunks: [.init(opcode: 0x2, payload: encoded)]
            )
        )
    }

    /// Atomically pairs `media.frame.meta` + `.screenJPEG` as a single unit so shedding
    /// a stale video frame under UDS backpressure never orphans `media.frame.meta`.
    public func sendScreenFrame(meta: [String: JSONValue], frame: MediaFrame, pinned: Bool = false) {
        let envelope = WireEnvelope(
            type: "media.frame.meta",
            id: UUID().uuidString,
            seq: nextSeq(),
            ts: Date().timeIntervalSince1970 * 1000.0,
            data: meta
        )
        guard let metaBytes = try? WireEnvelope.encode(envelope),
              let mediaBytes = try? MediaFrameCodec.encode(frame) else {
            return
        }
        enqueueScheduledUnit(
            OutboundScheduledUnit(
                priority: pinned ? .control : .video,
                frameSeq: frame.seq,
                chunks: [
                    .init(opcode: 0x1, payload: metaBytes),
                    .init(opcode: 0x2, payload: mediaBytes),
                ]
            )
        )
    }

    /// Atomically pairs `media.frame.meta` + `.roiJPEG` on the non-droppable `.roi` tier.
    public func sendROIFrame(meta: [String: JSONValue]?, frame: MediaFrame) {
        // Feature crops without their own metadata depend on the matching
        // full image. Inspect crops carry an independent metadata envelope.
        if meta == nil {
            switch resolveOrPinSettledVideoFrame(seq: frame.seq) {
            case .alreadyTransmitted, .promoted: break
            case .substituted, .unavailable: return
            }
        }
        guard let mediaBytes = try? MediaFrameCodec.encode(frame) else {
            return
        }
        var chunks: [OutboundScheduledUnit.WireChunk] = []
        if let meta {
            let envelope = WireEnvelope(
                type: "media.frame.meta",
                id: UUID().uuidString,
                seq: nextSeq(),
                ts: Date().timeIntervalSince1970 * 1000.0,
                data: meta
            )
            guard let metaBytes = try? WireEnvelope.encode(envelope) else {
                return
            }
            chunks.append(.init(opcode: 0x1, payload: metaBytes))
        }
        chunks.append(.init(opcode: 0x2, payload: mediaBytes))
        enqueueScheduledUnit(
            OutboundScheduledUnit(
                priority: .roi,
                frameSeq: frame.seq,
                chunks: chunks
            )
        )
    }

    private func enqueueScheduledUnit(_ unit: OutboundScheduledUnit) {
        let shouldDrain = lock.withLock { () -> Bool in
            guard !isStopped, handshakeComplete, connection != nil else {
                return false
            }
            scheduler.enqueue(unit)
            return true
        }
        if shouldDrain {
            drainOutboundQueue()
        }
    }

    private func drainOutboundQueue() {
        let next: (NWConnection, Data)? = lock.withLock {
            guard !isStopped, handshakeComplete, let conn = connection else {
                return nil
            }
            guard let unit = scheduler.popNextForSend() else {
                return nil
            }
            var combined = Data()
            for chunk in unit.chunks {
                combined.append(encodeWebSocketFrame(opcode: chunk.opcode, payload: chunk.payload))
            }
            return (conn, combined)
        }
        guard let (conn, wireBytes) = next else {
            return
        }
        conn.send(content: wireBytes, completion: .contentProcessed { [weak self] error in
            guard let self else { return }
            if let error {
                self.notifyDisconnected(error, from: conn)
                return
            }
            self.lock.withLock {
                guard self.connection === conn else { return }
                self.scheduler.didCompleteSend()
            }
            self.drainOutboundQueue()
        })
    }

    private func handleState(_ state: NWConnection.State, for conn: NWConnection) {
        guard lock.withLock({ connection === conn && !isStopped }) else { return }
        switch state {
        case .ready:
            startWebSocketHandshake(on: conn)
        case .failed(let error):
            notifyDisconnected(error, from: conn)
        case .cancelled:
            notifyDisconnected(nil, from: conn)
        case .waiting(let error):
            if case .posix(let code) = error, code == .ENOENT || code == .ECONNREFUSED {
                notifyDisconnected(error, from: conn)
            }
        default:
            break
        }
    }

    private func notifyDisconnected(_ error: Error?, from source: NWConnection) {
        lock.lock()
        guard connection === source else { lock.unlock(); return }
        let stopped = isStopped
        isStopped = true
        let conn = connection
        connection = nil
        scheduler.reset()
        lock.unlock()
        conn?.cancel()
        if !stopped {
            onConnectionStateChanged?(false, error)
        }
    }

    private func startWebSocketHandshake(on conn: NWConnection) {
        var keyBytes = [UInt8](repeating: 0, count: 16)
        _ = SecRandomCopyBytes(kSecRandomDefault, keyBytes.count, &keyBytes)
        let clientKey = Data(keyBytes).base64EncodedString()
        let accept = computeAcceptKey(clientKey)

        lock.lock()
        guard connection === conn && !isStopped else { lock.unlock(); return }
        expectedAcceptKey = accept
        lock.unlock()

        let request = [
            "GET / HTTP/1.1",
            "Host: localhost",
            "Upgrade: websocket",
            "Connection: Upgrade",
            "Sec-WebSocket-Key: \(clientKey)",
            "Sec-WebSocket-Version: 13",
            "",
            "",
        ].joined(separator: "\r\n")

        conn.send(content: Data(request.utf8), completion: .contentProcessed { [weak self] error in
            if let error {
                self?.notifyDisconnected(error, from: conn)
                return
            }
            self?.receiveLoop(on: conn)
        })
    }

    private func receiveLoop(on conn: NWConnection) {
        conn.receive(minimumIncompleteLength: 1, maximumLength: 256 * 1024) { [weak self] content, _, isComplete, error in
            guard let self, self.lock.withLock({ self.connection === conn && !self.isStopped }) else { return }
            if let error {
                self.notifyDisconnected(error, from: conn)
                return
            }

            if let content, !content.isEmpty {
                self.processIncomingBytes(content, on: conn)
            }
            if isComplete {
                self.notifyDisconnected(nil, from: conn)
                return
            }
            self.receiveLoop(on: conn)
        }
    }

    private func processIncomingBytes(_ data: Data, on conn: NWConnection) {
        var justUpgraded = false
        var framesToHandle: [(opcode: UInt8, payload: Data)] = []
        var closeRequested = false

        lock.lock()
        guard connection === conn && !isStopped else { lock.unlock(); return }
        readBuffer.append(data)

        if !handshakeComplete {
            let delimiter = Data([0x0D, 0x0A, 0x0D, 0x0A]) // "\r\n\r\n"
            guard let range = readBuffer.range(of: delimiter) else {
                lock.unlock()
                return
            }
            let headerData = readBuffer.subdata(in: readBuffer.startIndex..<range.upperBound)
            readBuffer.removeSubrange(readBuffer.startIndex..<range.upperBound)

            guard let headerStr = String(data: headerData, encoding: .utf8),
                  validateHandshakeResponse(headerStr, expectedAccept: expectedAcceptKey) else {
                lock.unlock()
                notifyDisconnected(NWError.posix(.EPROTO), from: conn)
                return
            }
            handshakeComplete = true
            justUpgraded = true
        }

        while let frame = popNextFrameLocked() {
            if frame.opcode == 0x8 { // Close
                closeRequested = true
                break
            } else if frame.opcode == 0x9 { // Ping -> Pong
                let pong = encodeWebSocketFrame(opcode: 0xA, payload: frame.payload)
                conn.send(content: pong, completion: .contentProcessed { _ in })
            } else if frame.opcode == 0xA { // Pong
                continue
            } else if frame.opcode == 0x1 || frame.opcode == 0x2 {
                framesToHandle.append((frame.opcode, frame.payload))
            }
        }
        lock.unlock()

        if justUpgraded {
            sendAuthFrame()
            onConnectionStateChanged?(true, nil)
        }

        for item in framesToHandle {
            guard lock.withLock({ connection === conn && !isStopped }) else { return }
            if item.opcode == 0x1 {
                if let envelope = try? WireEnvelope.decode(item.payload) {
                    onTextFrame?(envelope)
                }
            } else if item.opcode == 0x2 {
                if let media = try? MediaFrameCodec.decode(item.payload) {
                    onBinaryFrame?(media)
                }
            }
        }

        if closeRequested {
            notifyDisconnected(nil, from: conn)
        }
    }

    private func popNextFrameLocked() -> (opcode: UInt8, payload: Data)? {
        while true {
            guard readBuffer.count >= 2 else { return nil }
            let start = readBuffer.startIndex
            let b0 = readBuffer[start]
            let b1 = readBuffer[readBuffer.index(start, offsetBy: 1)]
            let fin = (b0 & 0x80) != 0
            let opcode = b0 & 0x0F
            let masked = (b1 & 0x80) != 0
            let len7 = Int(b1 & 0x7F)

            var headerLen = 2
            var payloadLen = len7
            if len7 == 126 {
                guard readBuffer.count >= 4 else { return nil }
                let hi = UInt16(readBuffer[readBuffer.index(start, offsetBy: 2)])
                let lo = UInt16(readBuffer[readBuffer.index(start, offsetBy: 3)])
                payloadLen = Int((hi << 8) | lo)
                headerLen = 4
            } else if len7 == 127 {
                guard readBuffer.count >= 10 else { return nil }
                var val: UInt64 = 0
                for i in 0..<8 {
                    val = (val << 8) | UInt64(readBuffer[readBuffer.index(start, offsetBy: 2 + i)])
                }
                guard val <= UInt64(16 * 1024 * 1024) else {
                    readBuffer.removeAll()
                    return (0x8, Data())
                }
                payloadLen = Int(val)
                headerLen = 10
            }

            let maskLen = masked ? 4 : 0
            let totalLen = headerLen + maskLen + payloadLen
            guard readBuffer.count >= totalLen else { return nil }

            var payload = readBuffer.subdata(
                in: readBuffer.index(start, offsetBy: headerLen + maskLen)..<readBuffer.index(start, offsetBy: totalLen)
            )
            if masked {
                let maskStart = readBuffer.index(start, offsetBy: headerLen)
                let mask = [
                    readBuffer[maskStart],
                    readBuffer[readBuffer.index(maskStart, offsetBy: 1)],
                    readBuffer[readBuffer.index(maskStart, offsetBy: 2)],
                    readBuffer[readBuffer.index(maskStart, offsetBy: 3)],
                ]
                for i in 0..<payload.count {
                    payload[i] ^= mask[i % 4]
                }
            }
            readBuffer.removeSubrange(start..<readBuffer.index(start, offsetBy: totalLen))

            // Control frames cannot be fragmented per RFC6455.
            if opcode >= 0x8 {
                return (opcode, payload)
            }
            if opcode != 0x0 {
                if fin {
                    return (opcode, payload)
                }
                fragmentedOpcode = opcode
                fragmentedPayload = payload
            } else {
                fragmentedPayload.append(payload)
                if fin, let origOpcode = fragmentedOpcode {
                    let complete = fragmentedPayload
                    fragmentedOpcode = nil
                    fragmentedPayload.removeAll()
                    return (origOpcode, complete)
                }
            }
        }
    }

    private func encodeWebSocketFrame(opcode: UInt8, payload: Data) -> Data {
        var frame = Data()
        frame.append(0x80 | (opcode & 0x0F))

        let len = payload.count
        if len < 126 {
            frame.append(0x80 | UInt8(len))
        } else if len <= 0xFFFF {
            frame.append(0x80 | 126)
            var len16 = UInt16(len).bigEndian
            withUnsafeBytes(of: &len16) { frame.append(contentsOf: $0) }
        } else {
            frame.append(0x80 | 127)
            var len64 = UInt64(len).bigEndian
            withUnsafeBytes(of: &len64) { frame.append(contentsOf: $0) }
        }

        var mask = [UInt8](repeating: 0, count: 4)
        _ = SecRandomCopyBytes(kSecRandomDefault, 4, &mask)
        frame.append(contentsOf: mask)

        var maskedPayload = Data(count: len)
        payload.withUnsafeBytes { src in
            let bytes = src.bindMemory(to: UInt8.self)
            for i in 0..<len {
                maskedPayload[i] = bytes[i] ^ mask[i % 4]
            }
        }
        frame.append(maskedPayload)
        return frame
    }

    private func validateHandshakeResponse(_ header: String, expectedAccept: String) -> Bool {
        let lines = header.split(separator: "\r\n", omittingEmptySubsequences: false)
        guard let statusLine = lines.first, statusLine.contains("101") else {
            return false
        }
        for line in lines.dropFirst() {
            let parts = line.split(separator: ":", maxSplits: 1)
            if parts.count == 2 && parts[0].trimmingCharacters(in: .whitespaces).lowercased() == "sec-websocket-accept" {
                let actual = parts[1].trimmingCharacters(in: .whitespaces)
                return actual == expectedAccept
            }
        }
        return false
    }

    private func computeAcceptKey(_ clientKey: String) -> String {
        let combined = clientKey + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"
        let data = Data(combined.utf8)
        var digest = [UInt8](repeating: 0, count: Int(CC_SHA1_DIGEST_LENGTH))
        data.withUnsafeBytes { ptr in
            _ = CC_SHA1(ptr.baseAddress, CC_LONG(data.count), &digest)
        }
        return Data(digest).base64EncodedString()
    }

    // Launch Services resolves the handler locally without opening a URL.
    // Never expose an arbitrary app path or a user-defined bundle name.
    private static func defaultBrowser() -> [String] {
        guard let url = URL(string: "https://example.invalid/"),
              let app = NSWorkspace.shared.urlForApplication(toOpen: url) else { return [] }
        switch Bundle(url: app)?.bundleIdentifier {
        case "com.google.Chrome": return ["browser.chrome"]
        case "com.apple.Safari": return ["browser.safari"]
        default: return []
        }
    }

    private func sendAuthFrame() {
        sendText(
            type: "auth",
            data: [
                "token": .string(authToken),
                "protocol_version": .int(Int64(SkydiveProtocolConstants.protocolVersion)),
                "protocol_minor": .int(Int64(SkydiveProtocolConstants.protocolMinorVersion)),
                "app_version": .string(appVersion),
                "pid": .int(Int64(ProcessInfo.processInfo.processIdentifier)),
                "capabilities": .array((SkydiveProtocolConstants.companionCapabilities + Self.defaultBrowser()).map { .string($0) }),
                "visual_primitives": VisualPrimitiveCapabilityProfile(maxTargets: 2).toJSONValue(),
            ]
        )
    }
}

private extension NSLock {
    func withLock<T>(_ body: () -> T) -> T {
        lock()
        defer { unlock() }
        return body()
    }
}
