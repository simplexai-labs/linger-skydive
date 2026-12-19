import CommonCrypto
import Foundation
import Network
import Security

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

    public func sendText(type: String, id: String = UUID().uuidString, data: [String: JSONValue]) {
        let envelope = WireEnvelope(
            type: type,
            id: id,
            seq: nextSeq(),
            ts: Date().timeIntervalSince1970 * 1000.0,
            data: data
        )
        guard let encoded = try? WireEnvelope.encode(envelope) else {
            return
        }
        sendWebSocketFrame(opcode: 0x1, payload: encoded)
    }

    public func sendBinary(_ frame: MediaFrame) {
        guard let encoded = try? MediaFrameCodec.encode(frame) else {
            return
        }
        sendWebSocketFrame(opcode: 0x2, payload: encoded)
    }

    private func sendWebSocketFrame(opcode: UInt8, payload: Data) {
        lock.lock()
        let conn = connection
        let stopped = isStopped
        let ready = handshakeComplete
        lock.unlock()
        guard !stopped, ready, let conn else {
            return
        }
        let wire = encodeWebSocketFrame(opcode: opcode, payload: payload)
        conn.send(content: wire, completion: .contentProcessed { [weak self] error in
            if let error {
                self?.notifyDisconnected(error)
            }
        })
    }

    private func handleState(_ state: NWConnection.State, for conn: NWConnection) {
        switch state {
        case .ready:
            startWebSocketHandshake(on: conn)
        case .failed(let error):
            notifyDisconnected(error)
        case .cancelled:
            notifyDisconnected(nil)
        case .waiting(let error):
            if case .posix(let code) = error, code == .ENOENT || code == .ECONNREFUSED {
                notifyDisconnected(error)
            }
        default:
            break
        }
    }

    private func notifyDisconnected(_ error: Error?) {
        lock.lock()
        let stopped = isStopped
        isStopped = true
        let conn = connection
        connection = nil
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
                self?.notifyDisconnected(error)
                return
            }
            self?.receiveLoop(on: conn)
        })
    }

    private func receiveLoop(on conn: NWConnection) {
        conn.receive(minimumIncompleteLength: 1, maximumLength: 256 * 1024) { [weak self] content, _, isComplete, error in
            guard let self else { return }
            if let error {
                self.notifyDisconnected(error)
                return
            }
            let stopped = self.lock.withLock { self.isStopped }
            if stopped { return }

            if let content, !content.isEmpty {
                self.processIncomingBytes(content, on: conn)
            }
            if isComplete {
                self.notifyDisconnected(nil)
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
                notifyDisconnected(NWError.posix(.EPROTO))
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
            notifyDisconnected(nil)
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

    private func sendAuthFrame() {
        sendText(
            type: "auth",
            data: [
                "token": .string(authToken),
                "protocol_version": .int(Int64(SkydiveProtocolConstants.protocolVersion)),
                "app_version": .string(appVersion),
                "pid": .int(Int64(ProcessInfo.processInfo.processIdentifier)),
                "capabilities": .array([
                    .string("mic_control"),
                    .string("playback_state"),
                    .string("turn_cancel"),
                    .string("post_state"),
                    .string("ax_delta_stable_ids"),
                    .string("menu"),
                    .string("set_value"),
                    .string("select"),
                    .string("scroll_to"),
                    .string("hold_epoch"),
                    .string("timed_key_hold"),
                    .string("speech_hold_v2"),
                    .string("safety_guardian_v1"),
                    .string("click_pacing_v1"),
                    .string("launcher_history_v1"),
                ]),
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
