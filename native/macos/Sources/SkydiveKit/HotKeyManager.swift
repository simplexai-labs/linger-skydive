import Carbon
import Foundation

public struct HotKeySpec: Equatable, Sendable {
    public let keyCode: UInt32
    public let carbonModifiers: UInt32

    public static let defaultLauncher = HotKeySpec(
        keyCode: UInt32(kVK_Space),
        carbonModifiers: UInt32(controlKey)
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

        let code: Int
        switch keyToken {
        case "space": code = kVK_Space
        case "return", "enter": code = kVK_Return
        case "escape", "esc": code = kVK_Escape
        case "tab": code = kVK_Tab
        case "a": code = kVK_ANSI_A
        case "k": code = kVK_ANSI_K
        case "s": code = kVK_ANSI_S
        case "l": code = kVK_ANSI_L
        default:
            return nil
        }

        return HotKeySpec(keyCode: UInt32(code), carbonModifiers: mods)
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
