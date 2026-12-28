import ApplicationServices
import CoreFoundation
import CoreGraphics
import Darwin
import Foundation

/// Session-scoped configuration controlling whether audited macOS private SPI
/// fast paths are permitted. When `enablePrivateSPI` is `false`, zero `dlopen`
/// or `dlsym` calls are ever executed and 100% public APIs are used.
public struct SkydiveSPIConfig: Equatable, Sendable {
    public var enablePrivateSPI: Bool

    public init(enablePrivateSPI: Bool = true) {
        self.enablePrivateSPI = enablePrivateSPI
    }
}

/// Auditable, crash-safe dynamic SPI loader for the three Stage-1-approved
/// performance fast paths:
/// 1. `AXUIElementCopyHierarchy` (`HIServices`) — 1-IPC batch AX hierarchy
///    (strictly WITHOUT `AXValue`/`AXSelectedText`; shape-validated on first call
///    with permanent public-API fallback on mismatch).
/// 2. `_AXUIElementGetWindow` (`HIServices`) — exact `CGWindowID` verification.
/// 3. `CGEventCopyIOHIDEvent` (`CoreGraphics`) + `IOHIDEventGetType` (`IOKit`) —
///    hardware-event verification for small `mouseMoved` jitter filtering while
///    preserving remote-desktop (UU Remote) key/click/scroll takeover.
///
/// Explicitly excluded: `_SLSHWCaptureWindowListInRect`, `CPS*Focus*`,
/// `SLS*SymbolicHotKey*`, `SLS*CornerRadii*`, and all private `TCC.framework` APIs.
public final class DynamicSPI: @unchecked Sendable {
    public static let shared = DynamicSPI()

    // Absolute system framework paths only (P0.8g).
    public static let hiServicesPath = "/System/Library/Frameworks/ApplicationServices.framework/Versions/A/Frameworks/HIServices.framework/HIServices"
    public static let coreGraphicsPath = "/System/Library/Frameworks/CoreGraphics.framework/CoreGraphics"
    public static let ioKitPath = "/System/Library/Frameworks/IOKit.framework/IOKit"

    private typealias AXCopyHierarchyFn = @convention(c) (
        AXUIElement,
        CFArray,
        CFDictionary?,
        UnsafeMutablePointer<Unmanaged<CFDictionary>?>
    ) -> AXError

    private typealias AXGetWindowFn = @convention(c) (
        AXUIElement,
        UnsafeMutablePointer<CGWindowID>
    ) -> AXError

    private typealias CGEventCopyIOHIDEventFn = @convention(c) (
        CGEvent
    ) -> Unmanaged<CFTypeRef>?

    private typealias IOHIDEventGetTypeFn = @convention(c) (
        CFTypeRef
    ) -> UInt32

    private let lock = NSLock()
    private var config: SkydiveSPIConfig
    private var symbolsLoaded = false
    private var dlsymInvocations = 0
    private var hierarchyShapeVerified = false
    private var hierarchyPermanentlyDisabled = false

    private var hiServicesHandle: UnsafeMutableRawPointer?
    private var coreGraphicsHandle: UnsafeMutableRawPointer?
    private var ioKitHandle: UnsafeMutableRawPointer?

    private var axCopyHierarchyFn: AXCopyHierarchyFn?
    private var axGetWindowFn: AXGetWindowFn?
    private var cgEventCopyIOHIDEventFn: CGEventCopyIOHIDEventFn?
    private var ioHIDEventGetTypeFn: IOHIDEventGetTypeFn?

    // Dereferenced CFString constants for AXUIElementCopyHierarchy options (P0.8b).
    private var keyArrayAttributes: CFString?
    private var keyTruncateStrings: CFString?
    private var keyMaxArrayCount: CFString?
    private var keyMaxDepth: CFString?
    private var keySkipInspection: CFString?

    public init(config: SkydiveSPIConfig = SkydiveSPIConfig()) {
        self.config = config
    }

    public func isEnabled() -> Bool {
        lock.withLock { config.enablePrivateSPI }
    }

    public func setEnabled(_ enabled: Bool) {
        lock.withLock {
            config.enablePrivateSPI = enabled
        }
    }

    /// Testing & audit counter: guaranteed to remain `0` when `enablePrivateSPI == false`.
    public func dlsymCallCountForTesting() -> Int {
        lock.withLock { dlsymInvocations }
    }

    public func isHierarchyPermanentlyDisabledForTesting() -> Bool {
        lock.withLock { hierarchyPermanentlyDisabled }
    }

    /// Strict attribute allowlist for `AXUIElementCopyHierarchy`:
    /// NEVER includes `kAXValueAttribute` or `kAXSelectedTextAttribute` (P0.5).
    public static let safeHierarchyAttributes: [String] = [
        kAXRoleAttribute as String,
        kAXSubroleAttribute as String,
        kAXTitleAttribute as String,
        kAXDescriptionAttribute as String,
        kAXHelpAttribute as String,
        kAXIdentifierAttribute as String,
        kAXEnabledAttribute as String,
        kAXFocusedAttribute as String,
        kAXSelectedAttribute as String, // Boolean only. Never AXSelectedText.
        kAXPositionAttribute as String,
        kAXSizeAttribute as String,
        kAXChildrenAttribute as String,
        kAXTitleUIElementAttribute as String,
        kAXDefaultButtonAttribute as String,
        kAXCancelButtonAttribute as String,
        kAXRoleDescriptionAttribute as String,
        kAXMenuItemCmdCharAttribute as String,
        kAXMenuItemCmdModifiersAttribute as String,
    ]

    /// Pure sanitizer guaranteeing `AXValue` / `AXSelectedText` can never be requested
    /// in a batch hierarchy IPC call.
    public static func sanitizedHierarchyAttributes(_ requested: [String]) -> [String] {
        let forbidden: Set<String> = [
            kAXValueAttribute as String,
            kAXSelectedTextAttribute as String,
            "AXValue",
            "AXSelectedText",
            "AXSelectedTextRange",
        ]
        return requested.filter { !forbidden.contains($0) }
    }

    /// Resolves the exact `CGWindowID` backing an `AXUIElement` via `_AXUIElementGetWindow`.
    /// Returns `nil` when private SPI is disabled or the symbol is unavailable.
    public func windowID(for element: AXUIElement) -> CGWindowID? {
        guard ensureLoadedIfEnabled() else { return nil }
        guard let fn = lock.withLock({ axGetWindowFn }) else { return nil }
        var wid: CGWindowID = 0
        let err = fn(element, &wid)
        guard err == .success, wid != 0 else { return nil }
        return wid
    }

    /// Queries whether a `CGEvent` is backed by a real hardware `IOHIDEvent`
    /// (`CGEventCopyIOHIDEvent` + `IOHIDEventGetType`), releasing the `+1` CFTypeRef
    /// immediately before returning (P0.8a, P1.8).
    /// Returns `nil` when SPI is disabled or unavailable so callers fall back cleanly.
    public func ioHIDEventType(for event: CGEvent) -> UInt32? {
        guard ensureLoadedIfEnabled() else { return nil }
        let (copyFn, getTypeFn) = lock.withLock { (cgEventCopyIOHIDEventFn, ioHIDEventGetTypeFn) }
        guard let copyFn else { return nil }
        guard let unmanaged = copyFn(event) else {
            return 0 // Explicitly no hardware IOHIDEvent attached.
        }
        // Copy function returns +1 retained object; takeRetainedValue() balances ownership.
        let hidEvent: CFTypeRef = unmanaged.takeRetainedValue()
        if let getTypeFn {
            return getTypeFn(hidEvent)
        }
        return 1
    }

    /// Default array-typed attributes traversed by `AXUIElementCopyHierarchy` (`AXCHAA`).
    /// MUST be passed as a `CFArray` of attribute names, NEVER as a `CFBoolean`!
    public static let defaultHierarchyArrayAttributes: [String] = [
        kAXChildrenAttribute as String,
    ]

    /// Builds the typed options dictionary for `AXUIElementCopyHierarchy`.
    /// Enforces exact CF value types expected by `HIServices._XCopyHierarchy`:
    /// - `AXCHAA` (`keyArrayAttributes`): `CFArray` of attribute names (NEVER `CFBoolean`).
    /// - `AXTRUNC` (`keyTruncateStrings`): `CFNumber` (`NSNumber`).
    /// - `AXCHMAC` (`keyMaxArrayCount`): `CFNumber` (`NSNumber`).
    /// - `AXCHMD` (`keyMaxDepth`): `CFNumber` (`NSNumber`).
    public static func buildHierarchyOptions(
        keyArrayAttributes: CFString?,
        keyTruncateStrings: CFString?,
        keyMaxArrayCount: CFString?,
        keyMaxDepth: CFString?,
        arrayAttributes: [String] = DynamicSPI.defaultHierarchyArrayAttributes,
        truncateStrings: Int = 160,
        maxArrayCount: Int = 96,
        maxDepth: Int = 12
    ) -> [CFString: Any] {
        var options: [CFString: Any] = [:]
        if let keyArrayAttributes, !arrayAttributes.isEmpty {
            options[keyArrayAttributes] = arrayAttributes as CFArray
        }
        if let keyTruncateStrings, truncateStrings > 0 {
            options[keyTruncateStrings] = NSNumber(value: truncateStrings)
        }
        if let keyMaxArrayCount, maxArrayCount > 0 {
            options[keyMaxArrayCount] = NSNumber(value: maxArrayCount)
        }
        if let keyMaxDepth, maxDepth > 0 {
            options[keyMaxDepth] = NSNumber(value: maxDepth)
        }
        return options
    }

    /// Unwraps a per-element attribute dictionary returned by `AXUIElementCopyHierarchy`.
    /// On macOS, HIServices wraps each attribute entry as `{ "value": <val>, "count"?: Int }`
    /// or `{ "error": <AXError> }`. Also accepts flat `{ attrName: <val> }` maps cleanly.
    public static func unwrapHierarchyAttributeMap(_ raw: [AnyHashable: Any]) -> [String: Any] {
        var unwrapped: [String: Any] = [:]
        unwrapped.reserveCapacity(raw.count)
        for (rawKey, rawVal) in raw {
            guard let attrName = rawKey as? String else { continue }
            if let wrapper = rawVal as? [AnyHashable: Any] {
                if let val = wrapper["value"] {
                    unwrapped[attrName] = val
                }
                // Entries with only `"error"` (no `"value"`) are omitted cleanly.
            } else {
                unwrapped[attrName] = rawVal
            }
        }
        return unwrapped
    }

    /// Executes 1-IPC `AXUIElementCopyHierarchy` using ONLY non-value structural attributes
    /// (P0.5), unwraps HIServices `{ "value": ... }` attribute boxes into a typed
    /// `[AXUIElement: [String: Any]]` map (preserving `CFEqual`/`CFHash` lookup), and
    /// validates the result dictionary shape on first invocation (P0.8d).
    /// Permanently disables hierarchy SPI for the process lifetime on any shape mismatch.
    public func copySafeHierarchy(
        root: AXUIElement,
        attributes: [String] = DynamicSPI.safeHierarchyAttributes,
        arrayAttributes: [String] = DynamicSPI.defaultHierarchyArrayAttributes,
        maxArrayCount: Int = 48,
        truncateStrings: Int = 160,
        maxDepth: Int = 8
    ) -> [AXUIElement: [String: Any]]? {
        guard ensureLoadedIfEnabled() else { return nil }
        let (fn, disabled, kArr, kTrunc, kMax, kDepth) = lock.withLock {
            (axCopyHierarchyFn, hierarchyPermanentlyDisabled, keyArrayAttributes, keyTruncateStrings, keyMaxArrayCount, keyMaxDepth)
        }
        guard !disabled, let fn else { return nil }

        let safeAttrs = Self.sanitizedHierarchyAttributes(attributes)
        guard !safeAttrs.isEmpty else { return nil }
        let safeArrayAttrs = Self.sanitizedHierarchyAttributes(arrayAttributes)

        let optionsDict = Self.buildHierarchyOptions(
            keyArrayAttributes: kArr,
            keyTruncateStrings: kTrunc,
            keyMaxArrayCount: kMax,
            keyMaxDepth: kDepth,
            arrayAttributes: safeArrayAttrs,
            truncateStrings: truncateStrings,
            maxArrayCount: maxArrayCount,
            maxDepth: maxDepth
        )
        let cfOptions: CFDictionary? = optionsDict.isEmpty ? nil : (optionsDict as CFDictionary)

        var outUnmanaged: Unmanaged<CFDictionary>?
        let status = fn(root, safeAttrs as CFArray, cfOptions, &outUnmanaged)
        guard status == .success, let unmanagedDict = outUnmanaged else {
            return nil
        }
        // Copy function transfers +1 ownership to caller (P0.8a).
        let cfDict: CFDictionary = unmanagedDict.takeRetainedValue()
        let count = CFDictionaryGetCount(cfDict)
        guard count > 0 else {
            return nil
        }

        // Extract raw CFDictionary keys/values directly so AXUIElement keys keep
        // true CFHash/CFEqual semantics instead of AnyHashable NSObject bridging.
        var rawKeys = [UnsafeRawPointer?](repeating: nil, count: count)
        var rawVals = [UnsafeRawPointer?](repeating: nil, count: count)
        CFDictionaryGetKeysAndValues(cfDict, &rawKeys, &rawVals)

        var typed: [AXUIElement: [String: Any]] = [:]
        typed.reserveCapacity(count)
        var nonElementKeys = 0
        for i in 0..<count {
            guard let kPtr = rawKeys[i], let vPtr = rawVals[i] else { continue }
            let cfKey = Unmanaged<CFTypeRef>.fromOpaque(kPtr).takeUnretainedValue()
            guard CFGetTypeID(cfKey) == AXUIElementGetTypeID() else {
                nonElementKeys += 1
                continue
            }
            let cfVal = Unmanaged<CFTypeRef>.fromOpaque(vPtr).takeUnretainedValue()
            guard let rawAttrMap = cfVal as? [AnyHashable: Any] else {
                nonElementKeys += 1
                continue
            }
            let element = unsafeBitCast(cfKey, to: AXUIElement.self)
            let unwrapped = Self.unwrapHierarchyAttributeMap(rawAttrMap)
            if !unwrapped.isEmpty {
                typed[element] = unwrapped
            }
        }

        let needsShapeCheck = lock.withLock { !hierarchyShapeVerified }
        if needsShapeCheck {
            let valid = nonElementKeys == 0 && Self.validateTypedHierarchyShape(typed, rootElement: root)
            if valid {
                lock.withLock { hierarchyShapeVerified = true }
            } else {
                markHierarchyPermanentlyDisabled()
                return nil
            }
        }
        return typed
    }

    /// Validates a typed `[AXUIElement: [String: Any]]` hierarchy result (P0.8d).
    public static func validateTypedHierarchyShape(
        _ dict: [AXUIElement: [String: Any]],
        rootElement: AXUIElement? = nil
    ) -> Bool {
        guard !dict.isEmpty else { return false }
        let sawValidRole = dict.values.contains { attrs in
            if let role = attrs[kAXRoleAttribute as String] as? String, !role.isEmpty {
                return true
            }
            return false
        }
        guard sawValidRole else { return false }
        if let rootElement, dict[rootElement] == nil {
            var childRef: CFTypeRef?
            if AXUIElementCopyAttributeValue(rootElement, kAXChildrenAttribute as CFString, &childRef) == .success,
               let children = childRef as? [AXUIElement], !children.isEmpty {
                let hasOverlap = children.prefix(8).contains { dict[$0] != nil }
                if !hasOverlap { return false }
            }
        }
        return true
    }

    /// Validates a generic `[AnyHashable: Any]` dictionary shape returned by `AXUIElementCopyHierarchy` (P0.8d).
    /// Rejects empty, non-AXUIElement-keyed, or role-less results.
    public static func validateHierarchyShape(
        _ dict: [AnyHashable: Any],
        rootElement: AXUIElement? = nil
    ) -> Bool {
        guard !dict.isEmpty else { return false }
        var typed: [AXUIElement: [String: Any]] = [:]
        typed.reserveCapacity(dict.count)
        for (key, value) in dict {
            let cfKey = key.base as CFTypeRef
            guard CFGetTypeID(cfKey) == AXUIElementGetTypeID() else {
                return false
            }
            guard let attrDict = value as? [AnyHashable: Any] else {
                return false
            }
            let element = unsafeBitCast(cfKey, to: AXUIElement.self)
            typed[element] = unwrapHierarchyAttributeMap(attrDict)
        }
        return validateTypedHierarchyShape(typed, rootElement: rootElement)
    }

    /// Marks hierarchy SPI permanently disabled for this process lifetime (public fallback only).
    public func markHierarchyPermanentlyDisabled() {
        lock.withLock {
            hierarchyPermanentlyDisabled = true
        }
    }

    @discardableResult
    private func ensureLoadedIfEnabled() -> Bool {
        lock.lock()
        defer { lock.unlock() }
        guard config.enablePrivateSPI else {
            return false
        }
        if symbolsLoaded {
            return true
        }
        symbolsLoaded = true

        // Absolute /System framework paths only (P0.8g).
        if let hi = dlopen(Self.hiServicesPath, RTLD_LAZY | RTLD_LOCAL) {
            hiServicesHandle = hi
            if let sym = resolveSymbol(hi, "AXUIElementCopyHierarchy") {
                axCopyHierarchyFn = unsafeBitCast(sym, to: AXCopyHierarchyFn.self)
            }
            if let sym = resolveSymbol(hi, "_AXUIElementGetWindow") {
                axGetWindowFn = unsafeBitCast(sym, to: AXGetWindowFn.self)
            }
            // Dereference CFString* globals via assumingMemoryBound(to: CFString.self).pointee (P0.8b).
            keyArrayAttributes = resolveCFStringConstant(hi, "kAXUIElementCopyHierarchyArrayAttributesKey")
            keyTruncateStrings = resolveCFStringConstant(hi, "kAXUIElementCopyHierarchyTruncateStringsKey")
            keyMaxArrayCount = resolveCFStringConstant(hi, "kAXUIElementCopyHierarchyMaxArrayCountKey")
            keyMaxDepth = resolveCFStringConstant(hi, "kAXUIElementCopyHierarchyMaxDepthKey")
            keySkipInspection = resolveCFStringConstant(hi, "kAXUIElementCopyHierarchySkipInspectionForAttributesKey")
        }

        if let cg = dlopen(Self.coreGraphicsPath, RTLD_LAZY | RTLD_LOCAL) {
            coreGraphicsHandle = cg
            if let sym = resolveSymbol(cg, "CGEventCopyIOHIDEvent") {
                cgEventCopyIOHIDEventFn = unsafeBitCast(sym, to: CGEventCopyIOHIDEventFn.self)
            }
        }

        if let io = dlopen(Self.ioKitPath, RTLD_LAZY | RTLD_LOCAL) {
            ioKitHandle = io
            if let sym = resolveSymbol(io, "IOHIDEventGetType") {
                ioHIDEventGetTypeFn = unsafeBitCast(sym, to: IOHIDEventGetTypeFn.self)
            }
        }

        return true
    }

    private func resolveSymbol(_ handle: UnsafeMutableRawPointer, _ name: String) -> UnsafeMutableRawPointer? {
        dlsymInvocations += 1
        return dlsym(handle, name)
    }

    private func resolveCFStringConstant(_ handle: UnsafeMutableRawPointer, _ name: String) -> CFString? {
        guard let sym = resolveSymbol(handle, name) else { return nil }
        // External CFStringRef constant symbol stores a pointer to CFString (P0.8b).
        return sym.assumingMemoryBound(to: CFString.self).pointee
    }
}

private extension NSLock {
    func withLock<T>(_ body: () -> T) -> T {
        lock()
        defer { unlock() }
        return body()
    }
}
