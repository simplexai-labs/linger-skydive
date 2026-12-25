import Carbon
import CoreGraphics
import Foundation

public struct ResolvedKeyStroke: Equatable, Sendable {
    public let code: CGKeyCode
    public let flags: CGEventFlags

    public init(code: CGKeyCode, flags: CGEventFlags = []) {
        self.code = code
        self.flags = flags
    }
}

/// Dynamic keyboard layout resolver backed by Carbon `TIS` + `UCKeyTranslate`
/// with ASCII-capable fallback so shortcuts work reliably across Latin and
/// non-Latin (IME, Cyrillic, Arabic, etc.) input sources.
public final class KeyboardLayout: @unchecked Sendable {
    public static let shared = KeyboardLayout()

    private let lock = NSLock()
    private var table: [String: ResolvedKeyStroke] = [:]
    private var asciiTable: [String: ResolvedKeyStroke] = [:]
    private var activeLayoutData: Data?
    private var asciiFallbackLayoutData: Data?
    private var keyboardType: UInt32 = 40 // ANSI default fallback
    private var isWarmedUp = false
    private var notificationObserver: NSObjectProtocol?

    public init() {}

    deinit {
        if let obs = notificationObserver {
            DistributedNotificationCenter.default().removeObserver(obs)
        }
    }

    /// Warms up the layout table on the main thread and subscribes to live input source changes.
    public func warmUp() {
        let setup = { [weak self] in
            guard let self else { return }
            self.reloadOnMainThread()
            let needsObserver = self.lock.withLock { () -> Bool in
                if self.isWarmedUp { return false }
                self.isWarmedUp = true
                return true
            }
            if needsObserver {
                let name = Notification.Name(kTISNotifySelectedKeyboardInputSourceChanged as String)
                let obs = DistributedNotificationCenter.default().addObserver(
                    forName: name,
                    object: nil,
                    queue: .main
                ) { [weak self] _ in
                    self?.reloadOnMainThread()
                }
                self.lock.withLock {
                    self.notificationObserver = obs
                }
            }
        }
        if Thread.isMainThread {
            setup()
        } else {
            DispatchQueue.main.sync(execute: setup)
        }
    }

    public func reloadOnMainThread() {
        let kbdType = UInt32(LMGetKbdType())
        let currentData = Self.copyCurrentLayoutData(asciiCapableOnly: false)
        let asciiData = Self.copyCurrentLayoutData(asciiCapableOnly: true)
        let built: [String: ResolvedKeyStroke]
        if let primary = currentData ?? asciiData {
            built = Self.buildTable(
                from: primary,
                fallbackASCIIData: asciiData,
                keyboardType: kbdType
            )
        } else {
            built = Self.staticANSIFallbackTable()
        }
        let asciiBuilt: [String: ResolvedKeyStroke]
        if let asciiData {
            asciiBuilt = Self.buildTable(
                from: asciiData,
                keyboardType: kbdType
            )
        } else {
            asciiBuilt = Self.staticANSIFallbackTable()
        }

        lock.withLock {
            self.activeLayoutData = currentData ?? asciiData
            self.asciiFallbackLayoutData = asciiData
            self.keyboardType = kbdType
            self.table = built
            self.asciiTable = asciiBuilt
        }
    }

    /// Resolves a named key or single character into its hardware `CGKeyCode` and required flags.
    public func resolveStroke(_ rawKey: String) -> ResolvedKeyStroke? {
        if rawKey == " " {
            return ResolvedKeyStroke(code: CGKeyCode(kVK_Space))
        }
        if rawKey == "\t" {
            return ResolvedKeyStroke(code: CGKeyCode(kVK_Tab))
        }
        if rawKey == "\n" || rawKey == "\r" {
            return ResolvedKeyStroke(code: CGKeyCode(kVK_Return))
        }
        let trimmed = rawKey.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return nil }
        let lower = trimmed.lowercased()

        if let named = Self.namedKeyStroke(lower) {
            return named
        }

        let needsInit = lock.withLock { table.isEmpty }
        if needsInit {
            if Thread.isMainThread {
                reloadOnMainThread()
            } else {
                DispatchQueue.main.sync { [weak self] in
                    self?.reloadOnMainThread()
                }
            }
        }

        // Exact case match first (e.g. "+", "_", uppercase chars), then lowercased match.
        let hit: ResolvedKeyStroke? = lock.withLock {
            if let exact = table[trimmed] {
                return exact
            }
            if let alias = Self.punctuationAlias(lower), let mapped = table[alias] {
                return mapped
            }
            return table[lower]
        }
        if let hit {
            return hit
        }
        return Self.staticANSIFallbackTable()[trimmed]
            ?? Self.punctuationAlias(lower).flatMap { Self.staticANSIFallbackTable()[$0] }
            ?? Self.staticANSIFallbackTable()[lower]
    }

    /// Resolves any single printable ASCII character (`0x20..0x7E`) into its authentic
    /// hardware `CGKeyCode` and required `.maskShift` / `.maskAlternate` flags against
    /// the ASCII-capable keyboard layout (with a complete 95-character ANSI fallback).
    public func resolveASCIIPrintable(_ ch: Character) -> ResolvedKeyStroke? {
        guard ch.unicodeScalars.count == 1,
              let scalar = ch.unicodeScalars.first,
              scalar.value >= 0x20,
              scalar.value <= 0x7E else {
            return nil
        }
        if scalar.value == 0x20 {
            return ResolvedKeyStroke(code: CGKeyCode(kVK_Space))
        }
        let needsInit = lock.withLock { asciiTable.isEmpty }
        if needsInit {
            if Thread.isMainThread {
                reloadOnMainThread()
            } else {
                DispatchQueue.main.sync { [weak self] in
                    self?.reloadOnMainThread()
                }
            }
        }
        let key = String(ch)
        let hit: ResolvedKeyStroke? = lock.withLock { asciiTable[key] }
        return hit ?? Self.staticANSIFallbackTable()[key]
    }

    /// Translates a physical `CGKeyCode` and modifier flags into UTF-8 characters
    /// using the active keyboard layout (used by Reverse Virtual Focus Routing).
    public func translate(keyCode: CGKeyCode, flags: CGEventFlags) -> String? {
        let (primaryData, asciiData, kbdType) = lock.withLock {
            (activeLayoutData, asciiFallbackLayoutData, keyboardType)
        }
        if let primaryData,
           let str = Self.translateKeyCode(keyCode, flags: flags, layoutData: primaryData, keyboardType: kbdType) {
            return str
        }
        if let asciiData,
           let str = Self.translateKeyCode(keyCode, flags: flags, layoutData: asciiData, keyboardType: kbdType) {
            return str
        }
        return nil
    }

    /// Pure deterministic table builder probing main keycodes before aux/keypad across
    /// 4 modifier layers (`0`, `shift`, `option`, `shift|option`), then merging ASCII fallback.
    public static func buildTable(
        from layoutData: Data,
        fallbackASCIIData: Data? = nil,
        keyboardType: UInt32 = 40
    ) -> [String: ResolvedKeyStroke] {
        var mapping: [String: ResolvedKeyStroke] = [:]
        populateTable(&mapping, from: layoutData, keyboardType: keyboardType)
        if let fallbackASCIIData, fallbackASCIIData != layoutData {
            populateTable(&mapping, from: fallbackASCIIData, keyboardType: keyboardType)
        }
        // Guarantee baseline ASCII keys even if TIS data is unavailable in headless environments.
        for (k, v) in staticANSIFallbackTable() where mapping[k] == nil {
            mapping[k] = v
        }
        return mapping
    }

    /// Translates a single keyCode + CGEventFlags against raw `UCKeyboardLayout` bytes.
    public static func translateKeyCode(
        _ keyCode: CGKeyCode,
        flags: CGEventFlags,
        layoutData: Data,
        keyboardType: UInt32 = 40
    ) -> String? {
        var carbonMods: UInt32 = 0
        if flags.contains(.maskShift) {
            carbonMods |= UInt32(shiftKey)
        }
        if flags.contains(.maskAlternate) {
            carbonMods |= UInt32(optionKey)
        }
        if flags.contains(.maskAlphaShift) {
            carbonMods |= UInt32(alphaLock)
        }
        let modifierKeyState = (carbonMods >> 8) & 0xFF
        return ucTranslate(
            keyCode: UInt16(keyCode),
            modifierKeyState: modifierKeyState,
            layoutData: layoutData,
            keyboardType: keyboardType
        )
    }

    public static func copyCurrentLayoutData(asciiCapableOnly: Bool) -> Data? {
        let sourceRef: TISInputSource?
        if asciiCapableOnly {
            sourceRef = TISCopyCurrentASCIICapableKeyboardLayoutInputSource()?.takeRetainedValue()
        } else {
            sourceRef = TISCopyCurrentKeyboardLayoutInputSource()?.takeRetainedValue()
        }
        guard let source = sourceRef,
              let rawPtr = TISGetInputSourceProperty(source, kTISPropertyUnicodeKeyLayoutData) else {
            return nil
        }
        let cfData = Unmanaged<CFData>.fromOpaque(rawPtr).takeUnretainedValue()
        return cfData as Data
    }

    private static func populateTable(
        _ mapping: inout [String: ResolvedKeyStroke],
        from layoutData: Data,
        keyboardType: UInt32
    ) {
        let mainCodes = Array(0...50) + [93, 94]
        let auxCodes = Array(65..<128)
        let layers: [(carbonModShift: UInt32, cgFlags: CGEventFlags)] = [
            (0, []),
            (UInt32(shiftKey >> 8), .maskShift),
            (UInt32(optionKey >> 8), .maskAlternate),
            (UInt32((shiftKey | optionKey) >> 8), [.maskShift, .maskAlternate]),
        ]

        // Probe all modifier layers on main keyboard keycodes BEFORE keypad/aux keycodes
        // so main-key shifted characters (e.g. Shift+= for '+') win over keypad equivalents.
        for group in [mainCodes, auxCodes] {
            for (modState, cgFlags) in layers {
                for rawCode in group {
                    guard let ch = ucTranslate(
                        keyCode: UInt16(rawCode),
                        modifierKeyState: modState,
                        layoutData: layoutData,
                        keyboardType: keyboardType
                    ),
                          ch.count == 1,
                          let scalar = ch.unicodeScalars.first,
                          scalar.value >= 0x20,
                          scalar.value != 0x7F else {
                        continue
                    }
                    if mapping[ch] == nil {
                        mapping[ch] = ResolvedKeyStroke(code: CGKeyCode(rawCode), flags: cgFlags)
                    }
                }
            }
        }
    }

    private static func ucTranslate(
        keyCode: UInt16,
        modifierKeyState: UInt32,
        layoutData: Data,
        keyboardType: UInt32
    ) -> String? {
        guard !layoutData.isEmpty else { return nil }
        return layoutData.withUnsafeBytes { rawBuf -> String? in
            guard let base = rawBuf.baseAddress else { return nil }
            let layoutPtr = base.assumingMemoryBound(to: UCKeyboardLayout.self)
            var deadKeyState: UInt32 = 0
            var chars = [UniChar](repeating: 0, count: 4)
            var actualLength: Int = 0
            let status = UCKeyTranslate(
                layoutPtr,
                keyCode,
                UInt16(kUCKeyActionDown),
                modifierKeyState,
                keyboardType,
                OptionBits(kUCKeyTranslateNoDeadKeysMask),
                &deadKeyState,
                chars.count,
                &actualLength,
                &chars
            )
            guard status == noErr, actualLength > 0 else {
                return nil
            }
            return String(utf16CodeUnits: chars, count: actualLength)
        }
    }

    private static func punctuationAlias(_ lower: String) -> String? {
        switch lower {
        case "minus": return "-"
        case "underscore": return "_"
        case "equal", "equals": return "="
        case "plus": return "+"
        case "leftbracket": return "["
        case "rightbracket": return "]"
        case "backslash": return "\\"
        case "semicolon": return ";"
        case "quote": return "'"
        case "comma": return ","
        case "period": return "."
        case "slash": return "/"
        case "grave", "backtick": return "`"
        default: return nil
        }
    }

    public static func namedKeyStroke(_ lower: String) -> ResolvedKeyStroke? {
        switch lower {
        case "return", "enter": return ResolvedKeyStroke(code: CGKeyCode(kVK_Return))
        case "tab": return ResolvedKeyStroke(code: CGKeyCode(kVK_Tab))
        case "space", "spacebar": return ResolvedKeyStroke(code: CGKeyCode(kVK_Space))
        case "delete", "backspace": return ResolvedKeyStroke(code: CGKeyCode(kVK_Delete))
        case "forwarddelete", "del": return ResolvedKeyStroke(code: CGKeyCode(kVK_ForwardDelete))
        case "escape", "esc": return ResolvedKeyStroke(code: CGKeyCode(kVK_Escape))
        case "left", "leftarrow", "arrowleft": return ResolvedKeyStroke(code: CGKeyCode(kVK_LeftArrow))
        case "right", "rightarrow", "arrowright": return ResolvedKeyStroke(code: CGKeyCode(kVK_RightArrow))
        case "up", "uparrow", "arrowup": return ResolvedKeyStroke(code: CGKeyCode(kVK_UpArrow))
        case "down", "downarrow", "arrowdown": return ResolvedKeyStroke(code: CGKeyCode(kVK_DownArrow))
        case "home": return ResolvedKeyStroke(code: CGKeyCode(kVK_Home))
        case "end": return ResolvedKeyStroke(code: CGKeyCode(kVK_End))
        case "pageup", "pgup": return ResolvedKeyStroke(code: CGKeyCode(kVK_PageUp))
        case "pagedown", "pgdn": return ResolvedKeyStroke(code: CGKeyCode(kVK_PageDown))
        case "f1": return ResolvedKeyStroke(code: CGKeyCode(kVK_F1))
        case "f2": return ResolvedKeyStroke(code: CGKeyCode(kVK_F2))
        case "f3": return ResolvedKeyStroke(code: CGKeyCode(kVK_F3))
        case "f4": return ResolvedKeyStroke(code: CGKeyCode(kVK_F4))
        case "f5": return ResolvedKeyStroke(code: CGKeyCode(kVK_F5))
        case "f6": return ResolvedKeyStroke(code: CGKeyCode(kVK_F6))
        case "f7": return ResolvedKeyStroke(code: CGKeyCode(kVK_F7))
        case "f8": return ResolvedKeyStroke(code: CGKeyCode(kVK_F8))
        case "f9": return ResolvedKeyStroke(code: CGKeyCode(kVK_F9))
        case "f10": return ResolvedKeyStroke(code: CGKeyCode(kVK_F10))
        case "f11": return ResolvedKeyStroke(code: CGKeyCode(kVK_F11))
        case "f12": return ResolvedKeyStroke(code: CGKeyCode(kVK_F12))
        case "f13": return ResolvedKeyStroke(code: CGKeyCode(kVK_F13))
        case "f14": return ResolvedKeyStroke(code: CGKeyCode(kVK_F14))
        case "f15": return ResolvedKeyStroke(code: CGKeyCode(kVK_F15))
        case "f16": return ResolvedKeyStroke(code: CGKeyCode(kVK_F16))
        case "f17": return ResolvedKeyStroke(code: CGKeyCode(kVK_F17))
        case "f18": return ResolvedKeyStroke(code: CGKeyCode(kVK_F18))
        case "f19": return ResolvedKeyStroke(code: CGKeyCode(kVK_F19))
        case "f20": return ResolvedKeyStroke(code: CGKeyCode(kVK_F20))
        default: return nil
        }
    }

    private static func staticANSIFallbackTable() -> [String: ResolvedKeyStroke] {
        [
            " ": ResolvedKeyStroke(code: CGKeyCode(kVK_Space)),
            "-": ResolvedKeyStroke(code: CGKeyCode(kVK_ANSI_Minus)),
            "_": ResolvedKeyStroke(code: CGKeyCode(kVK_ANSI_Minus), flags: .maskShift),
            "=": ResolvedKeyStroke(code: CGKeyCode(kVK_ANSI_Equal)),
            "+": ResolvedKeyStroke(code: CGKeyCode(kVK_ANSI_Equal), flags: .maskShift),
            "[": ResolvedKeyStroke(code: CGKeyCode(kVK_ANSI_LeftBracket)),
            "{": ResolvedKeyStroke(code: CGKeyCode(kVK_ANSI_LeftBracket), flags: .maskShift),
            "]": ResolvedKeyStroke(code: CGKeyCode(kVK_ANSI_RightBracket)),
            "}": ResolvedKeyStroke(code: CGKeyCode(kVK_ANSI_RightBracket), flags: .maskShift),
            "\\": ResolvedKeyStroke(code: CGKeyCode(kVK_ANSI_Backslash)),
            "|": ResolvedKeyStroke(code: CGKeyCode(kVK_ANSI_Backslash), flags: .maskShift),
            ";": ResolvedKeyStroke(code: CGKeyCode(kVK_ANSI_Semicolon)),
            ":": ResolvedKeyStroke(code: CGKeyCode(kVK_ANSI_Semicolon), flags: .maskShift),
            "'": ResolvedKeyStroke(code: CGKeyCode(kVK_ANSI_Quote)),
            "\"": ResolvedKeyStroke(code: CGKeyCode(kVK_ANSI_Quote), flags: .maskShift),
            ",": ResolvedKeyStroke(code: CGKeyCode(kVK_ANSI_Comma)),
            "<": ResolvedKeyStroke(code: CGKeyCode(kVK_ANSI_Comma), flags: .maskShift),
            ".": ResolvedKeyStroke(code: CGKeyCode(kVK_ANSI_Period)),
            ">": ResolvedKeyStroke(code: CGKeyCode(kVK_ANSI_Period), flags: .maskShift),
            "/": ResolvedKeyStroke(code: CGKeyCode(kVK_ANSI_Slash)),
            "?": ResolvedKeyStroke(code: CGKeyCode(kVK_ANSI_Slash), flags: .maskShift),
            "`": ResolvedKeyStroke(code: CGKeyCode(kVK_ANSI_Grave)),
            "~": ResolvedKeyStroke(code: CGKeyCode(kVK_ANSI_Grave), flags: .maskShift),
            "a": ResolvedKeyStroke(code: CGKeyCode(kVK_ANSI_A)),
            "b": ResolvedKeyStroke(code: CGKeyCode(kVK_ANSI_B)),
            "c": ResolvedKeyStroke(code: CGKeyCode(kVK_ANSI_C)),
            "d": ResolvedKeyStroke(code: CGKeyCode(kVK_ANSI_D)),
            "e": ResolvedKeyStroke(code: CGKeyCode(kVK_ANSI_E)),
            "f": ResolvedKeyStroke(code: CGKeyCode(kVK_ANSI_F)),
            "g": ResolvedKeyStroke(code: CGKeyCode(kVK_ANSI_G)),
            "h": ResolvedKeyStroke(code: CGKeyCode(kVK_ANSI_H)),
            "i": ResolvedKeyStroke(code: CGKeyCode(kVK_ANSI_I)),
            "j": ResolvedKeyStroke(code: CGKeyCode(kVK_ANSI_J)),
            "k": ResolvedKeyStroke(code: CGKeyCode(kVK_ANSI_K)),
            "l": ResolvedKeyStroke(code: CGKeyCode(kVK_ANSI_L)),
            "m": ResolvedKeyStroke(code: CGKeyCode(kVK_ANSI_M)),
            "n": ResolvedKeyStroke(code: CGKeyCode(kVK_ANSI_N)),
            "o": ResolvedKeyStroke(code: CGKeyCode(kVK_ANSI_O)),
            "p": ResolvedKeyStroke(code: CGKeyCode(kVK_ANSI_P)),
            "q": ResolvedKeyStroke(code: CGKeyCode(kVK_ANSI_Q)),
            "r": ResolvedKeyStroke(code: CGKeyCode(kVK_ANSI_R)),
            "s": ResolvedKeyStroke(code: CGKeyCode(kVK_ANSI_S)),
            "t": ResolvedKeyStroke(code: CGKeyCode(kVK_ANSI_T)),
            "u": ResolvedKeyStroke(code: CGKeyCode(kVK_ANSI_U)),
            "v": ResolvedKeyStroke(code: CGKeyCode(kVK_ANSI_V)),
            "w": ResolvedKeyStroke(code: CGKeyCode(kVK_ANSI_W)),
            "x": ResolvedKeyStroke(code: CGKeyCode(kVK_ANSI_X)),
            "y": ResolvedKeyStroke(code: CGKeyCode(kVK_ANSI_Y)),
            "z": ResolvedKeyStroke(code: CGKeyCode(kVK_ANSI_Z)),
            "A": ResolvedKeyStroke(code: CGKeyCode(kVK_ANSI_A), flags: .maskShift),
            "B": ResolvedKeyStroke(code: CGKeyCode(kVK_ANSI_B), flags: .maskShift),
            "C": ResolvedKeyStroke(code: CGKeyCode(kVK_ANSI_C), flags: .maskShift),
            "D": ResolvedKeyStroke(code: CGKeyCode(kVK_ANSI_D), flags: .maskShift),
            "E": ResolvedKeyStroke(code: CGKeyCode(kVK_ANSI_E), flags: .maskShift),
            "F": ResolvedKeyStroke(code: CGKeyCode(kVK_ANSI_F), flags: .maskShift),
            "G": ResolvedKeyStroke(code: CGKeyCode(kVK_ANSI_G), flags: .maskShift),
            "H": ResolvedKeyStroke(code: CGKeyCode(kVK_ANSI_H), flags: .maskShift),
            "I": ResolvedKeyStroke(code: CGKeyCode(kVK_ANSI_I), flags: .maskShift),
            "J": ResolvedKeyStroke(code: CGKeyCode(kVK_ANSI_J), flags: .maskShift),
            "K": ResolvedKeyStroke(code: CGKeyCode(kVK_ANSI_K), flags: .maskShift),
            "L": ResolvedKeyStroke(code: CGKeyCode(kVK_ANSI_L), flags: .maskShift),
            "M": ResolvedKeyStroke(code: CGKeyCode(kVK_ANSI_M), flags: .maskShift),
            "N": ResolvedKeyStroke(code: CGKeyCode(kVK_ANSI_N), flags: .maskShift),
            "O": ResolvedKeyStroke(code: CGKeyCode(kVK_ANSI_O), flags: .maskShift),
            "P": ResolvedKeyStroke(code: CGKeyCode(kVK_ANSI_P), flags: .maskShift),
            "Q": ResolvedKeyStroke(code: CGKeyCode(kVK_ANSI_Q), flags: .maskShift),
            "R": ResolvedKeyStroke(code: CGKeyCode(kVK_ANSI_R), flags: .maskShift),
            "S": ResolvedKeyStroke(code: CGKeyCode(kVK_ANSI_S), flags: .maskShift),
            "T": ResolvedKeyStroke(code: CGKeyCode(kVK_ANSI_T), flags: .maskShift),
            "U": ResolvedKeyStroke(code: CGKeyCode(kVK_ANSI_U), flags: .maskShift),
            "V": ResolvedKeyStroke(code: CGKeyCode(kVK_ANSI_V), flags: .maskShift),
            "W": ResolvedKeyStroke(code: CGKeyCode(kVK_ANSI_W), flags: .maskShift),
            "X": ResolvedKeyStroke(code: CGKeyCode(kVK_ANSI_X), flags: .maskShift),
            "Y": ResolvedKeyStroke(code: CGKeyCode(kVK_ANSI_Y), flags: .maskShift),
            "Z": ResolvedKeyStroke(code: CGKeyCode(kVK_ANSI_Z), flags: .maskShift),
            "0": ResolvedKeyStroke(code: CGKeyCode(kVK_ANSI_0)),
            ")": ResolvedKeyStroke(code: CGKeyCode(kVK_ANSI_0), flags: .maskShift),
            "1": ResolvedKeyStroke(code: CGKeyCode(kVK_ANSI_1)),
            "!": ResolvedKeyStroke(code: CGKeyCode(kVK_ANSI_1), flags: .maskShift),
            "2": ResolvedKeyStroke(code: CGKeyCode(kVK_ANSI_2)),
            "@": ResolvedKeyStroke(code: CGKeyCode(kVK_ANSI_2), flags: .maskShift),
            "3": ResolvedKeyStroke(code: CGKeyCode(kVK_ANSI_3)),
            "#": ResolvedKeyStroke(code: CGKeyCode(kVK_ANSI_3), flags: .maskShift),
            "4": ResolvedKeyStroke(code: CGKeyCode(kVK_ANSI_4)),
            "$": ResolvedKeyStroke(code: CGKeyCode(kVK_ANSI_4), flags: .maskShift),
            "5": ResolvedKeyStroke(code: CGKeyCode(kVK_ANSI_5)),
            "%": ResolvedKeyStroke(code: CGKeyCode(kVK_ANSI_5), flags: .maskShift),
            "6": ResolvedKeyStroke(code: CGKeyCode(kVK_ANSI_6)),
            "^": ResolvedKeyStroke(code: CGKeyCode(kVK_ANSI_6), flags: .maskShift),
            "7": ResolvedKeyStroke(code: CGKeyCode(kVK_ANSI_7)),
            "&": ResolvedKeyStroke(code: CGKeyCode(kVK_ANSI_7), flags: .maskShift),
            "8": ResolvedKeyStroke(code: CGKeyCode(kVK_ANSI_8)),
            "*": ResolvedKeyStroke(code: CGKeyCode(kVK_ANSI_8), flags: .maskShift),
            "9": ResolvedKeyStroke(code: CGKeyCode(kVK_ANSI_9)),
            "(": ResolvedKeyStroke(code: CGKeyCode(kVK_ANSI_9), flags: .maskShift),
        ]
    }
}

/// Log-distance calibrated pointer kinematics shared by the overlay cursor
/// and HID pointer/drag interpolation.
public enum PointerKinematics {
    public static let referenceDistancePt: Double = 600.0
    public static let balancedSpeedPtPerSec: Double = 5_200.0
    public static let deliberateSpeedPtPerSec: Double = 2_600.0
    // Local per-command budget, shared with the planner's receipt deadline.
    static let maximumMoveDuration: TimeInterval = 10

    public static func durationSeconds(
        distancePt d: Double,
        mode: PointerSpeedMode,
        explicitSpeedPtPerSec: Double? = nil,
        reduceMotion: Bool = false,
        dragging: Bool = false
    ) -> TimeInterval {
        guard !reduceMotion, d.isFinite, d > 0 else { return 0 }
        if let speed = explicitSpeedPtPerSec {
            guard speed.isFinite, speed >= 1, dragging || speed <= balancedSpeedPtPerSec else { return 0 }
            return d / speed
        }
        guard mode != .fast else { return 0 }
        let speed = mode == .deliberate ? deliberateSpeedPtPerSec : balancedSpeedPtPerSec
        if dragging { return d / speed }
        return referenceDistancePt * log1p(d / 100) / log(7.0) / speed
    }

    static func smoothstep(_ fraction: Double) -> Double {
        let t = min(1, max(0, fraction))
        return t * t * (3 - 2 * t)
    }

    static func easedProgress(_ fraction: Double) -> Double {
        if fraction <= 0 { return 0 }
        if fraction >= 1 { return 1 }
        let t = 7 * fraction
        return (1 - (1 + t) * exp(-t)) / (1 - 8 * exp(-7.0))
    }

    public static func distance(_ a: CGPoint, _ b: CGPoint) -> Double {
        Double(hypot(b.x - a.x, b.y - a.y))
    }
}

private extension NSLock {
    func withLock<T>(_ body: () -> T) -> T {
        lock()
        defer { unlock() }
        return body()
    }
}
