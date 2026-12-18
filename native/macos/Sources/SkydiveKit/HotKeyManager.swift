import Carbon
import Foundation

public struct HotKeySpec: Equatable, Sendable {
    public let keyCode: UInt32
    public let carbonModifiers: UInt32

    public static let defaultLauncher = HotKeySpec(
        keyCode: UInt32(kVK_Space),
        carbonModifiers: UInt32(optionKey)
    )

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
            case "cmd", "command", "meta":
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
    private let signature: OSType = 0x534B4456 // "SKDV"
    private let hotKeyID: UInt32 = 1

    public var onPressed: (@Sendable () -> Void)?
    public var onReleased: (@Sendable () -> Void)?

    public init() {}

    deinit {
        unregister()
    }

    @discardableResult
    public func register(spec: HotKeySpec = .defaultLauncher) -> Bool {
        unregister()

        var eventTypes = [
            EventTypeSpec(eventClass: OSType(kEventClassKeyboard), eventKind: UInt32(kEventHotKeyPressed)),
            EventTypeSpec(eventClass: OSType(kEventClassKeyboard), eventKind: UInt32(kEventHotKeyReleased)),
        ]

        let userData = Unmanaged.passUnretained(self).toOpaque()
        var handlerRef: EventHandlerRef?
        let installStatus = InstallEventHandler(
            GetApplicationEventTarget(),
            { _, event, userData -> OSStatus in
                guard let userData, let event else { return noErr }
                let manager = Unmanaged<HotKeyManager>.fromOpaque(userData).takeUnretainedValue()
                let kind = GetEventKind(event)
                if kind == UInt32(kEventHotKeyPressed) {
                    manager.onPressed?()
                } else if kind == UInt32(kEventHotKeyReleased) {
                    manager.onReleased?()
                }
                return noErr
            },
            eventTypes.count,
            &eventTypes,
            userData,
            &handlerRef
        )
        guard installStatus == noErr else {
            return false
        }

        let hkID = EventHotKeyID(signature: signature, id: hotKeyID)
        var hkRef: EventHotKeyRef?
        let regStatus = RegisterEventHotKey(
            spec.keyCode,
            spec.carbonModifiers,
            hkID,
            GetApplicationEventTarget(),
            0,
            &hkRef
        )
        if regStatus != noErr {
            if let handlerRef {
                RemoveEventHandler(handlerRef)
            }
            return false
        }

        lock.lock()
        eventHandlerRef = handlerRef
        hotKeyRef = hkRef
        lock.unlock()
        return true
    }

    public func unregister() {
        lock.lock()
        let hk = hotKeyRef
        let eh = eventHandlerRef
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
