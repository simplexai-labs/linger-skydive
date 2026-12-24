import Carbon
import Foundation

public struct HotKeySpec: Equatable, Sendable {
    public let keyCode: UInt32
    public let carbonModifiers: UInt32

    public static let defaultLauncher = HotKeySpec(
        keyCode: UInt32(kVK_Space),
        carbonModifiers: UInt32(optionKey)
    )

    public static let defaultStop = HotKeySpec(
        keyCode: UInt32(kVK_ANSI_Period),
        carbonModifiers: UInt32(cmdKey | shiftKey)
    )

    static func fromTap(_ code: CGKeyCode, _ flags: CGEventFlags) -> HotKeySpec? {
        var mods: UInt32 = 0
        if flags.contains(.maskCommand) { mods |= UInt32(cmdKey) }
        if flags.contains(.maskAlternate) { mods |= UInt32(optionKey) }
        if flags.contains(.maskShift) { mods |= UInt32(shiftKey) }
        if flags.contains(.maskControl) { mods |= UInt32(controlKey) }
        guard mods != 0 else { return nil }
        return Self(keyCode: UInt32(code), carbonModifiers: mods)
    }

    static func launcher(_ shortcut: String) -> HotKeySpec? {
        // The stop key is registered only while needed. Reserve it even when idle.
        guard let spec = parse(shortcut), spec.carbonModifiers != 0, spec != .defaultStop else { return nil }
        return spec
    }

    // Carbon may accept an exclusive registration even when a system action
    // already owns the combination. Query once per change, never per key event.
    static func enabledSystemShortcuts() -> [HotKeySpec]? {
        guard Thread.isMainThread else { return nil }
        var entries: Unmanaged<CFArray>?
        guard CopySymbolicHotKeys(&entries) == noErr,
              let rows = entries?.takeRetainedValue() as? [[String: Any]] else { return nil }
        return rows.compactMap { row in
            guard row[kHISymbolicHotKeyEnabled as String] as? Bool == true,
                  let key = row[kHISymbolicHotKeyCode as String] as? UInt32,
                  let mods = row[kHISymbolicHotKeyModifiers as String] as? UInt32 else { return nil }
            return Self(keyCode: key, carbonModifiers: mods)
        }
    }

    public static func parse(_ shortcut: String) -> HotKeySpec? {
        let tokens = shortcut
            .split(separator: "+")
            .map { $0.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() }
            .filter { !$0.isEmpty }
        guard let keyToken = tokens.last else { return nil }

        var mods: UInt32 = 0
        for mod in tokens.dropLast() {
            switch mod {
            case "ctrl", "control":
                mods |= UInt32(controlKey)
            case "cmd", "command", "meta", "commandorcontrol", "cmdorctrl":
                mods |= UInt32(cmdKey)
            case "opt", "option", "alt":
                mods |= UInt32(optionKey)
            case "shift":
                mods |= UInt32(shiftKey)
            default:
                return nil
            }
        }

        guard let code = Self.keyCode(for: keyToken) else {
            return nil
        }

        return HotKeySpec(keyCode: UInt32(code), carbonModifiers: mods)
    }

    private static func keyCode(for token: String) -> Int? {
        switch token {
        case "space", "spacebar": return kVK_Space
        case "return", "enter": return kVK_Return
        case "escape", "esc": return kVK_Escape
        case "tab": return kVK_Tab
        case ".", "period": return kVK_ANSI_Period
        case "a": return kVK_ANSI_A
        case "b": return kVK_ANSI_B
        case "c": return kVK_ANSI_C
        case "d": return kVK_ANSI_D
        case "e": return kVK_ANSI_E
        case "f": return kVK_ANSI_F
        case "g": return kVK_ANSI_G
        case "h": return kVK_ANSI_H
        case "i": return kVK_ANSI_I
        case "j": return kVK_ANSI_J
        case "k": return kVK_ANSI_K
        case "l": return kVK_ANSI_L
        case "m": return kVK_ANSI_M
        case "n": return kVK_ANSI_N
        case "o": return kVK_ANSI_O
        case "p": return kVK_ANSI_P
        case "q": return kVK_ANSI_Q
        case "r": return kVK_ANSI_R
        case "s": return kVK_ANSI_S
        case "t": return kVK_ANSI_T
        case "u": return kVK_ANSI_U
        case "v": return kVK_ANSI_V
        case "w": return kVK_ANSI_W
        case "x": return kVK_ANSI_X
        case "y": return kVK_ANSI_Y
        case "z": return kVK_ANSI_Z
        case "0": return kVK_ANSI_0
        case "1": return kVK_ANSI_1
        case "2": return kVK_ANSI_2
        case "3": return kVK_ANSI_3
        case "4": return kVK_ANSI_4
        case "5": return kVK_ANSI_5
        case "6": return kVK_ANSI_6
        case "7": return kVK_ANSI_7
        case "8": return kVK_ANSI_8
        case "9": return kVK_ANSI_9
        case "f1": return kVK_F1
        case "f2": return kVK_F2
        case "f3": return kVK_F3
        case "f4": return kVK_F4
        case "f5": return kVK_F5
        case "f6": return kVK_F6
        case "f7": return kVK_F7
        case "f8": return kVK_F8
        case "f9": return kVK_F9
        case "f10": return kVK_F10
        case "f11": return kVK_F11
        case "f12": return kVK_F12
        default:
            return nil
        }
    }
}

public final class HotKeyManager: @unchecked Sendable {
    private let lock = NSLock()
    private var hotKeyRef: EventHotKeyRef?
    private var eventHandlerRef: EventHandlerRef?
    private let signature: OSType
    private var hotKeyID: UInt32 = 0
    private var registered: HotKeyRegistration?
    private var registrationError: OSStatus = noErr
    private var pressHandler: (@Sendable () -> Void)?
    public var lastError: OSStatus { lock.withLock { registrationError } }
    public var current: HotKeySpec? { lock.withLock { registered?.spec } }

    public var onPressed: (@Sendable () -> Void)? {
        get { lock.withLock { pressHandler } }
        set { lock.withLock { pressHandler = newValue } }
    }

    public init(signature: OSType = 0x534B4456) {
        self.signature = signature
    }

    deinit {
        unregister()
    }

    @discardableResult
    public func register(spec: HotKeySpec = .defaultLauncher) -> Bool {
        lock.lock()
        defer { lock.unlock() }
        registrationError = noErr
        guard registered?.spec != spec else { return true }
        guard let reserved = HotKeySpec.enabledSystemShortcuts() else {
            registrationError = OSStatus(paramErr)
            return false
        }
        guard !reserved.contains(spec) else {
            registrationError = OSStatus(eventHotKeyExistsErr)
            return false
        }
        // Acquire the replacement before dropping a working shortcut.
        let newID = hotKeyID &+ 1
        var newKey: EventHotKeyRef?
        let result = RegisterEventHotKey(
            spec.keyCode, spec.carbonModifiers, EventHotKeyID(signature: signature, id: newID),
            GetApplicationEventTarget(), OptionBits(kEventHotKeyExclusive), &newKey
        )
        guard result == noErr, let newKey else {
            registrationError = result
            return false
        }
        if eventHandlerRef == nil, !installHandler() {
            UnregisterEventHotKey(newKey)
            return false
        }
        if let old = hotKeyRef { UnregisterEventHotKey(old) }
        registered = HotKeyRegistration(spec: spec, signature: signature, id: newID)
        hotKeyID = newID
        hotKeyRef = newKey
        return true
    }

    private func installHandler() -> Bool {
        var eventTypes = [
            EventTypeSpec(eventClass: OSType(kEventClassKeyboard), eventKind: UInt32(kEventHotKeyPressed)),
            EventTypeSpec(eventClass: OSType(kEventClassKeyboard), eventKind: UInt32(kEventHotKeyReleased)),
        ]

        let userData = Unmanaged.passUnretained(self).toOpaque()
        var handlerRef: EventHandlerRef?
        let installStatus = InstallEventHandler(
            GetApplicationEventTarget(),
            { _, event, userData -> OSStatus in
                guard let userData, let event else { return OSStatus(eventNotHandledErr) }
                let manager = Unmanaged<HotKeyManager>.fromOpaque(userData).takeUnretainedValue()
                var key = EventHotKeyID()
                guard GetEventParameter(event, EventParamName(kEventParamDirectObject),
                    EventParamType(typeEventHotKeyID), nil, MemoryLayout<EventHotKeyID>.size,
                    nil, &key) == noErr else { return OSStatus(eventNotHandledErr) }
                return manager.receive(key, kind: GetEventKind(event))
            },
            eventTypes.count,
            &eventTypes,
            userData,
            &handlerRef
        )
        guard installStatus == noErr else {
            registrationError = installStatus
            return false
        }
        eventHandlerRef = handlerRef
        return true
    }

    private func receive(_ key: EventHotKeyID, kind: UInt32) -> OSStatus {
        let down = kind == UInt32(kEventHotKeyPressed)
        guard down || kind == UInt32(kEventHotKeyReleased) else { return OSStatus(eventNotHandledErr) }
        lock.lock()
        let effect = registered?.receive(signature: key.signature, id: key.id, down: down)
        let callback = effect == .trigger ? pressHandler : nil
        lock.unlock()
        // A callback can synchronously change or remove its registration.
        guard let effect, effect != .unhandled else { return OSStatus(eventNotHandledErr) }
        callback?()
        return noErr
    }

    public func unregister() {
        lock.lock()
        let hk = hotKeyRef
        let eh = eventHandlerRef
        registered = nil
        hotKeyRef = nil
        eventHandlerRef = nil
        lock.unlock()

        if let hk {
            UnregisterEventHotKey(hk)
        }
        if let eh {
            RemoveEventHandler(eh)
        }
    }
}
