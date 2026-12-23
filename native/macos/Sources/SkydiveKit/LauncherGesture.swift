import Foundation

/// The launcher and stop key share a Carbon target, but each owns its press state.
struct HotKeyRegistration {
    enum Effect: Equatable { case unhandled, consumed, trigger }
    let spec: HotKeySpec
    let signature: UInt32
    let id: UInt32
    private var pressed = false

    init(spec: HotKeySpec, signature: UInt32, id: UInt32) {
        self.spec = spec
        self.signature = signature
        self.id = id
    }

    mutating func receive(signature: UInt32, id: UInt32, down: Bool) -> Effect {
        guard signature == self.signature, id == self.id else { return .unhandled }
        let trigger = down && !pressed
        pressed = down
        return trigger ? .trigger : .consumed
    }
}

enum LauncherShortcutIntent: Equatable, Sendable {
    case show, toggle

    /// The host can already have opened the launcher before the helper is ready.
    /// Returning nil skips all presentation side effects, including starting voice.
    func nextVisibility(currentlyVisible: Bool) -> Bool? {
        switch self {
        case .show: return currentlyVisible ? nil : true
        case .toggle: return !currentlyVisible
        }
    }
}

/// Coalesce presses while the helper waits for a client. An old launch completion
/// or timeout cannot clear a newer request.
struct ShortcutDelivery {
    enum Effect: Equatable { case none, launch(UInt64), deliver(LauncherShortcutIntent) }
    static let timeout: TimeInterval = 10
    private var generation: UInt64 = 0
    private(set) var pending: UInt64?
    private var ready = false

    mutating func press() -> Effect {
        if ready { return .deliver(.toggle) }
        guard pending == nil else { return .none }
        generation &+= 1
        pending = generation
        return .launch(generation)
    }

    mutating func clientReady() -> Effect {
        ready = true
        guard pending != nil else { return .none }
        pending = nil
        return .deliver(.show)
    }

    mutating func disconnected() { ready = false }
    mutating func cancelPending() { pending = nil }

    mutating func expire(_ token: UInt64) {
        if pending == token { pending = nil }
    }
}

struct ShortcutReconnect {
    private static let delays: [TimeInterval] = [1, 3, 10]
    private var index = 0

    mutating func nextDelay() -> TimeInterval? {
        guard index < Self.delays.count else { return nil }
        defer { index += 1 }
        return Self.delays[index]
    }
}
