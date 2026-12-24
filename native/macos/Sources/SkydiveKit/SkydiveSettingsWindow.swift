import AppKit
import SwiftUI

/// Standalone settings snapshot persisted in `~/.linger-skydive/config.json`.
struct StandaloneSettingsSnapshot {
    var lingerHomeDir: String = (NSHomeDirectory() as NSString).appendingPathComponent(".simplexai")
    var visionProvider: String = "openai-compatible"
    var visionBaseUrl: String = ""
    var visionModel: String = ""
    var visionApiKey: String = ""
    var hasSavedVisionKey: Bool = false

    // Detected read-only defaults from `~/.simplexai` when custom override is blank
    var detectedByokBaseUrl: String = ""
    var detectedByokModel: String = ""

    var voiceBackend: String = "local-live"
    var xaiApiKey: String = ""
    var xaiVoice: String = "Ara"
    var openaiApiKey: String = ""
    var openaiModel: String = "gpt-realtime"
    var openaiVoice: String = "alloy"
    var geminiApiKey: String = ""
    var geminiModel: String = "gemini-2.5-flash-native-audio-preview-09-2025"
    var geminiVoice: String = "Puck"

    var mode: String = "drive"
    var launcherShortcut: String = "Command+Shift+Space"
    var opensWithVoice: Bool = true
    var proactiveWatch: Bool = true
    var spokenReplies: Bool = false
    var singleDisplay: Bool = false

    static var configURL: URL {
        URL(fileURLWithPath: NSHomeDirectory())
            .appendingPathComponent(".linger-skydive", isDirectory: true)
            .appendingPathComponent("config.json")
    }

    static func load() -> StandaloneSettingsSnapshot {
        var snap = StandaloneSettingsSnapshot()
        if let data = try? Data(contentsOf: configURL),
           let root = try? JSONSerialization.jsonObject(with: data) as? [String: Any] {
            if let dir = root["lingerHomeDir"] as? String, !dir.isEmpty {
                snap.lingerHomeDir = dir
            }
            if let vision = root["vision"] as? [String: Any] {
                if let p = vision["provider"] as? String, !p.isEmpty { snap.visionProvider = p }
                if let u = vision["baseUrl"] as? String { snap.visionBaseUrl = u }
                if let m = vision["model"] as? String { snap.visionModel = m }
                if let k = vision["apiKey"] as? String, !k.isEmpty {
                    snap.visionApiKey = k
                    snap.hasSavedVisionKey = true
                }
            }
            if let voice = root["voice"] as? [String: Any] {
                if let b = voice["backend"] as? String, !b.isEmpty { snap.voiceBackend = b }
                if let k = voice["xaiApiKey"] as? String { snap.xaiApiKey = k }
                if let v = voice["xaiVoice"] as? String, !v.isEmpty { snap.xaiVoice = v }
                if let k = voice["openaiApiKey"] as? String { snap.openaiApiKey = k }
                if let m = voice["openaiModel"] as? String, !m.isEmpty { snap.openaiModel = m }
                if let v = voice["openaiVoice"] as? String, !v.isEmpty { snap.openaiVoice = v }
                if let k = voice["geminiApiKey"] as? String { snap.geminiApiKey = k }
                if let m = voice["geminiModel"] as? String, !m.isEmpty { snap.geminiModel = m }
                if let v = voice["geminiVoice"] as? String, !v.isEmpty { snap.geminiVoice = v }
            }
            if let prefs = root["preferences"] as? [String: Any] {
                if let m = prefs["mode"] as? String, !m.isEmpty { snap.mode = m }
                if let s = prefs["launcherShortcut"] as? String, !s.isEmpty { snap.launcherShortcut = s }
                if let v = prefs["opensWithVoice"] as? Bool { snap.opensWithVoice = v }
                if let w = prefs["proactiveWatch"] as? Bool { snap.proactiveWatch = w }
                if let r = prefs["spokenReplies"] as? Bool { snap.spokenReplies = r }
                if let s = prefs["singleDisplay"] as? Bool { snap.singleDisplay = s }
            }
        }

        // Probe `~/.simplexai/runtime/localmodels/state/byok.json` to display active auto-detected BYOK.
        let byokURL = URL(fileURLWithPath: snap.lingerHomeDir)
            .appendingPathComponent("runtime/localmodels/state/byok.json")
        if let data = try? Data(contentsOf: byokURL),
           let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any] {
            let base = (obj["base_url"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            let suffix = (obj["path"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            if !base.isEmpty {
                let cleanBase = base.hasSuffix("/") ? String(base.dropLast()) : base
                let fullUrl = (!suffix.isEmpty && !cleanBase.hasSuffix(suffix)) ? cleanBase + suffix : cleanBase
                snap.detectedByokBaseUrl = fullUrl
            }
            let model = ((obj["model_id"] as? String) ?? (obj["model"] as? String) ?? "")
                .trimmingCharacters(in: .whitespacesAndNewlines)
            if !model.isEmpty {
                snap.detectedByokModel = model
            }
            if let key = obj["api_key"] as? String, !key.isEmpty, snap.visionBaseUrl.isEmpty {
                snap.hasSavedVisionKey = true
            }
        }
        return snap
    }

    func save() throws {
        let dir = Self.configURL.deletingLastPathComponent()
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        let payload: [String: Any] = [
            "lingerHomeDir": lingerHomeDir,
            "vision": [
                "provider": visionProvider,
                "baseUrl": visionBaseUrl.trimmingCharacters(in: .whitespacesAndNewlines),
                "model": visionModel.trimmingCharacters(in: .whitespacesAndNewlines),
                "apiKey": visionApiKey.trimmingCharacters(in: .whitespacesAndNewlines),
            ],
            "voice": [
                "backend": voiceBackend,
                "xaiApiKey": xaiApiKey.trimmingCharacters(in: .whitespacesAndNewlines),
                "xaiVoice": xaiVoice.trimmingCharacters(in: .whitespacesAndNewlines),
                "openaiApiKey": openaiApiKey.trimmingCharacters(in: .whitespacesAndNewlines),
                "openaiModel": openaiModel.trimmingCharacters(in: .whitespacesAndNewlines),
                "openaiVoice": openaiVoice.trimmingCharacters(in: .whitespacesAndNewlines),
                "geminiApiKey": geminiApiKey.trimmingCharacters(in: .whitespacesAndNewlines),
                "geminiModel": geminiModel.trimmingCharacters(in: .whitespacesAndNewlines),
                "geminiVoice": geminiVoice.trimmingCharacters(in: .whitespacesAndNewlines),
            ],
            "preferences": [
                "mode": mode,
                "launcherShortcut": launcherShortcut,
                "opensWithVoice": opensWithVoice,
                "proactiveWatch": proactiveWatch,
                "spokenReplies": spokenReplies,
                "singleDisplay": singleDisplay,
            ],
        ]
        let data = try JSONSerialization.data(withJSONObject: payload, options: [.prettyPrinted, .sortedKeys])
        try data.write(to: Self.configURL, options: .atomic)
        try? FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: Self.configURL.path)
    }

    var hasSavedCloudVoiceKey: Bool {
        switch voiceBackend {
        case "xai-live": return !xaiApiKey.isEmpty
        case "gpt-live": return !openaiApiKey.isEmpty
        case "gemini-live": return !geminiApiKey.isEmpty
        default: return false
        }
    }
}

// MARK: - Linger Design Tokens (Warm Paper & Charcoal Ink, Adaptive Light/Dark)

@available(macOS 14.0, *)
private enum LingerTheme {
    private static func dynamic(light: UInt32, dark: UInt32, alpha: CGFloat = 1.0) -> Color {
        Color(nsColor: NSColor(name: nil) { appearance in
            let isDark = appearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua
            let hex = isDark ? dark : light
            let r = CGFloat((hex >> 16) & 0xFF) / 255.0
            let g = CGFloat((hex >> 8) & 0xFF) / 255.0
            let b = CGFloat(hex & 0xFF) / 255.0
            return NSColor(srgbRed: r, green: g, blue: b, alpha: alpha)
        })
    }

    static let sidebarBg = dynamic(light: 0xF7F7F4, dark: 0x161614)
    static let canvasBg = dynamic(light: 0xFFFFFF, dark: 0x1D1D1A)
    static let cardBg = dynamic(light: 0xFAFAF8, dark: 0x232320)
    static let inputBg = dynamic(light: 0xFFFFFF, dark: 0x191916)
    static let border = dynamic(light: 0xECECE9, dark: 0x2E2E29)
    static let controlBorder = dynamic(light: 0xE2E2DC, dark: 0x3A3A33)

    static let inkPrimary = dynamic(light: 0x1A1A16, dark: 0xF4F4F0)
    static let inkSecondary = dynamic(light: 0x737266, dark: 0x9B9A90)
    static let inkFaint = dynamic(light: 0xA3A39B, dark: 0x6E6D65)

    static let navActiveBg = dynamic(light: 0xECECE6, dark: 0x2B2B26)
    static let navHoverBg = dynamic(light: 0xF1F1EC, dark: 0x22221E)
    static let badgeBg = dynamic(light: 0xEAEAE4, dark: 0x2A2A25)

    static let segmentTrack = dynamic(light: 0xF0F0EB, dark: 0x262622)
    static let segmentThumb = dynamic(light: 0xFFFFFF, dark: 0x33332E)

    static let ctaBg = dynamic(light: 0x1A1A16, dark: 0xF4F4F0)
    static let ctaInk = dynamic(light: 0xFFFFFF, dark: 0x1A1A16)

    static let successInk = dynamic(light: 0x1F7A4C, dark: 0x4ADE80)
    static let successBg = dynamic(light: 0xECF7F0, dark: 0x1B2E23)
    static let warnInk = dynamic(light: 0xB45309, dark: 0xFBBF24)
    static let warnBg = dynamic(light: 0xFEF6E7, dark: 0x2E2516)
}

@available(macOS 14.0, *)
private enum SettingsTab: String, CaseIterable, Identifiable {
    case model
    case general
    case permissions
    case shortcuts

    var id: String { rawValue }

    var title: String {
        switch self {
        case .model: return "模型与语音"
        case .general: return "交互与行为"
        case .permissions: return "系统权限"
        case .shortcuts: return "快捷键"
        }
    }

    var subtitle: String {
        switch self {
        case .model: return "配置视觉推理模型（BYOK）与语音识别引擎"
        case .general: return "调整默认控制模式、语音唤起与主动观察行为"
        case .permissions: return "检查 macOS 麦克风、屏幕录制与辅助功能授权状态"
        case .shortcuts: return "管理全局唤起热键与紧急接管方式"
        }
    }

    var icon: String {
        switch self {
        case .model: return "cpu"
        case .general: return "slider.horizontal.3"
        case .permissions: return "checkmark.shield"
        case .shortcuts: return "command"
        }
    }
}

@available(macOS 14.0, *)
@MainActor
private final class SkydiveSettingsViewModel: ObservableObject {
    @Published var tab: SettingsTab = .model
    @Published var snapshot: StandaloneSettingsSnapshot = StandaloneSettingsSnapshot.load()
    @Published var visionApiKeyInput: String = ""
    @Published var cloudVoiceKeyInput: String = ""
    @Published var statusBanner: (message: String, isError: Bool)?
    @Published var permissions: PermissionsSnapshot

    private let permissionsManager: PermissionsManager
    private let onApply: () -> Void

    init(permissionsManager: PermissionsManager, onApply: @escaping () -> Void) {
        self.permissionsManager = permissionsManager
        self.permissions = permissionsManager.currentStatus()
        self.onApply = onApply
    }

    func reload() {
        snapshot = StandaloneSettingsSnapshot.load()
        visionApiKeyInput = ""
        cloudVoiceKeyInput = ""
        permissions = permissionsManager.currentStatus()
        statusBanner = nil
    }

    func refreshPermissions() {
        permissions = permissionsManager.currentStatus()
    }

    func openSystemPermission(_ permission: SkydivePermissionKind) {
        permissionsManager.openSystemSettings(for: permission)
    }

    func clearVisionKey() {
        snapshot.visionApiKey = ""
        snapshot.hasSavedVisionKey = false
        visionApiKeyInput = ""
    }

    func clearCloudVoiceKey() {
        switch snapshot.voiceBackend {
        case "xai-live": snapshot.xaiApiKey = ""
        case "gpt-live": snapshot.openaiApiKey = ""
        case "gemini-live": snapshot.geminiApiKey = ""
        default: break
        }
        cloudVoiceKeyInput = ""
    }

    func resetToLingerAutoDetect() {
        snapshot.visionBaseUrl = ""
        snapshot.visionModel = ""
        snapshot.visionApiKey = ""
        visionApiKeyInput = ""
        saveAndApply()
    }

    func saveAndApply() {
        if !visionApiKeyInput.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            snapshot.visionApiKey = visionApiKeyInput.trimmingCharacters(in: .whitespacesAndNewlines)
            snapshot.hasSavedVisionKey = true
            visionApiKeyInput = ""
        }
        let voiceKey = cloudVoiceKeyInput.trimmingCharacters(in: .whitespacesAndNewlines)
        if !voiceKey.isEmpty {
            switch snapshot.voiceBackend {
            case "xai-live": snapshot.xaiApiKey = voiceKey
            case "gpt-live": snapshot.openaiApiKey = voiceKey
            case "gemini-live": snapshot.geminiApiKey = voiceKey
            default: break
            }
            cloudVoiceKeyInput = ""
        }

        do {
            try snapshot.save()
            onApply()
            statusBanner = ("已保存并生效", false)
            DispatchQueue.main.asyncAfter(deadline: .now() + 2.4) { [weak self] in
                if self?.statusBanner?.message == "已保存并生效" {
                    self?.statusBanner = nil
                }
            }
        } catch {
            statusBanner = ("保存失败：\(error.localizedDescription)", true)
        }
    }
}

// MARK: - Linger Custom Controls

@available(macOS 14.0, *)
private struct LingerSegmentOption<Value: Hashable>: Identifiable {
    let value: Value
    let label: String
    var id: Value { value }
}

@available(macOS 14.0, *)
private struct LingerSegmentedControl<Value: Hashable>: View {
    let options: [LingerSegmentOption<Value>]
    @Binding var selection: Value

    var body: some View {
        HStack(spacing: 2) {
            ForEach(options) { option in
                let isSelected = selection == option.value
                Button {
                    withAnimation(.easeOut(duration: 0.14)) {
                        selection = option.value
                    }
                } label: {
                    Text(option.label)
                        .font(.system(size: 12, weight: isSelected ? .medium : .regular))
                        .foregroundStyle(isSelected ? LingerTheme.inkPrimary : LingerTheme.inkSecondary)
                        .lineLimit(1)
                        .frame(maxWidth: .infinity)
                        .frame(height: 26)
                        .background(
                            RoundedRectangle(cornerRadius: 6, style: .continuous)
                                .fill(isSelected ? LingerTheme.segmentThumb : Color.clear)
                        )
                        .overlay(
                            RoundedRectangle(cornerRadius: 6, style: .continuous)
                                .strokeBorder(isSelected ? LingerTheme.controlBorder : Color.clear, lineWidth: 1)
                        )
                }
                .buttonStyle(.plain)
            }
        }
        .padding(3)
        .background(
            RoundedRectangle(cornerRadius: 8, style: .continuous)
                .fill(LingerTheme.segmentTrack)
        )
    }
}

@available(macOS 14.0, *)
private struct LingerToggleStyle: ToggleStyle {
    func makeBody(configuration: Configuration) -> some View {
        HStack {
            configuration.label
            Spacer()
            Button {
                withAnimation(.easeOut(duration: 0.16)) {
                    configuration.isOn.toggle()
                }
            } label: {
                ZStack(alignment: configuration.isOn ? .trailing : .leading) {
                    Capsule()
                        .fill(configuration.isOn ? LingerTheme.ctaBg : LingerTheme.controlBorder)
                        .frame(width: 36, height: 20)
                    Circle()
                        .fill(configuration.isOn ? LingerTheme.ctaInk : Color.white)
                        .frame(width: 16, height: 16)
                        .padding(2)
                        .shadow(color: Color.black.opacity(0.12), radius: 1, y: 0.5)
                }
            }
            .buttonStyle(.plain)
        }
    }
}

@available(macOS 14.0, *)
private struct LingerInputBox: View {
    let placeholder: String
    @Binding var text: String
    var isSecure: Bool = false
    var monospaced: Bool = false

    var body: some View {
        Group {
            if isSecure {
                SecureField(placeholder, text: $text)
            } else {
                TextField(placeholder, text: $text)
            }
        }
        .textFieldStyle(.plain)
        .font(monospaced ? .system(size: 12.5, design: .monospaced) : .system(size: 12.5))
        .foregroundStyle(LingerTheme.inkPrimary)
        .padding(.horizontal, 10)
        .frame(height: 31)
        .background(
            RoundedRectangle(cornerRadius: 8, style: .continuous)
                .fill(LingerTheme.inputBg)
        )
        .overlay(
            RoundedRectangle(cornerRadius: 8, style: .continuous)
                .strokeBorder(LingerTheme.controlBorder, lineWidth: 1)
        )
    }
}

@available(macOS 14.0, *)
private struct LingerPrimaryButtonStyle: ButtonStyle {
    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .font(.system(size: 12.5, weight: .medium))
            .foregroundStyle(LingerTheme.ctaInk)
            .padding(.horizontal, 14)
            .frame(height: 31)
            .background(
                RoundedRectangle(cornerRadius: 8, style: .continuous)
                    .fill(LingerTheme.ctaBg.opacity(configuration.isPressed ? 0.84 : 1.0))
            )
    }
}

@available(macOS 14.0, *)
private struct LingerSecondaryButtonStyle: ButtonStyle {
    var compact: Bool = false

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .font(.system(size: compact ? 11.5 : 12.5, weight: .medium))
            .foregroundStyle(LingerTheme.inkPrimary)
            .padding(.horizontal, compact ? 10 : 12)
            .frame(height: compact ? 26 : 31)
            .background(
                RoundedRectangle(cornerRadius: compact ? 6.5 : 8, style: .continuous)
                    .fill(configuration.isPressed ? LingerTheme.navActiveBg : LingerTheme.inputBg)
            )
            .overlay(
                RoundedRectangle(cornerRadius: compact ? 6.5 : 8, style: .continuous)
                    .strokeBorder(LingerTheme.controlBorder, lineWidth: 1)
            )
    }
}

// MARK: - Root Settings View

@available(macOS 14.0, *)
private struct SkydiveSettingsRootView: View {
    @ObservedObject var vm: SkydiveSettingsViewModel
    @State private var hoveredTab: SettingsTab?

    private let shortcuts = [
        "Command+Shift+Space",
        "Option+Space",
        "Control+Option+S",
        "Control+Option+Space",
        "Command+Option+Space",
    ]

    var body: some View {
        HStack(spacing: 0) {
            sidebar

            Rectangle()
                .fill(LingerTheme.border)
                .frame(width: 1)

            workspace
        }
        .frame(width: 700, height: 520)
        .background(LingerTheme.canvasBg)
    }

    private var sidebar: some View {
        VStack(alignment: .leading, spacing: 0) {
            // Clearance for native macOS traffic lights under fullSizeContentView
            Spacer().frame(height: 36)

            // Linger Brand Header
            HStack(spacing: 9) {
                if let icon = NSApp?.applicationIconImage {
                    Image(nsImage: icon)
                        .resizable()
                        .interpolation(.high)
                        .frame(width: 26, height: 26)
                        .clipShape(RoundedRectangle(cornerRadius: 6.5, style: .continuous))
                } else {
                    ZStack {
                        RoundedRectangle(cornerRadius: 6.5, style: .continuous)
                            .fill(LingerTheme.ctaBg)
                            .frame(width: 26, height: 26)
                        Text("L")
                            .font(.system(size: 13, weight: .semibold))
                            .foregroundStyle(LingerTheme.ctaInk)
                    }
                }
                VStack(alignment: .leading, spacing: 1) {
                    HStack(spacing: 5) {
                        Text("Linger")
                            .font(.system(size: 13.5, weight: .semibold))
                            .foregroundStyle(LingerTheme.inkPrimary)
                        Text("独立版")
                            .font(.system(size: 9.5, weight: .medium))
                            .foregroundStyle(LingerTheme.inkSecondary)
                            .padding(.horizontal, 5)
                            .padding(.vertical, 1.5)
                            .background(
                                Capsule().fill(LingerTheme.badgeBg)
                            )
                    }
                    Text("Skydive 设置")
                        .font(.system(size: 11))
                        .foregroundStyle(LingerTheme.inkSecondary)
                }
            }
            .padding(.horizontal, 14)
            .padding(.bottom, 18)

            // Monochrome Linger Navigation Rail
            VStack(spacing: 3) {
                ForEach(SettingsTab.allCases) { item in
                    let isSelected = vm.tab == item
                    let isHovered = hoveredTab == item
                    Button {
                        vm.tab = item
                        if item == .permissions { vm.refreshPermissions() }
                    } label: {
                        HStack(spacing: 9) {
                            Image(systemName: item.icon)
                                .font(.system(size: 13, weight: isSelected ? .medium : .regular))
                                .foregroundStyle(isSelected ? LingerTheme.inkPrimary : LingerTheme.inkSecondary)
                                .frame(width: 18, alignment: .center)
                            Text(item.title)
                                .font(.system(size: 13, weight: isSelected ? .medium : .regular))
                                .foregroundStyle(isSelected ? LingerTheme.inkPrimary : LingerTheme.inkSecondary)
                            Spacer()
                        }
                        .padding(.horizontal, 10)
                        .frame(height: 32)
                        .background(
                            RoundedRectangle(cornerRadius: 8, style: .continuous)
                                .fill(isSelected ? LingerTheme.navActiveBg : (isHovered ? LingerTheme.navHoverBg : Color.clear))
                        )
                    }
                    .buttonStyle(.plain)
                    .onHover { hovering in
                        hoveredTab = hovering ? item : (hoveredTab == item ? nil : hoveredTab)
                    }
                }
            }
            .padding(.horizontal, 10)

            Spacer()

            // Quiet standalone config footer
            VStack(alignment: .leading, spacing: 6) {
                HStack(spacing: 6) {
                    Circle()
                        .fill(LingerTheme.successInk)
                        .frame(width: 6, height: 6)
                    Text(modeDisplayName(vm.snapshot.mode))
                        .font(.system(size: 11, weight: .medium))
                        .foregroundStyle(LingerTheme.inkPrimary)
                }
                Text("~/.linger-skydive/config.json")
                    .font(.system(size: 10, design: .monospaced))
                    .foregroundStyle(LingerTheme.inkFaint)
                    .lineLimit(1)
                    .truncationMode(.middle)
            }
            .padding(11)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(
                RoundedRectangle(cornerRadius: 9, style: .continuous)
                    .fill(LingerTheme.canvasBg.opacity(0.65))
            )
            .overlay(
                RoundedRectangle(cornerRadius: 9, style: .continuous)
                    .strokeBorder(LingerTheme.border, lineWidth: 1)
            )
            .padding(.horizontal, 12)
            .padding(.bottom, 14)
        }
        .frame(width: 196)
        .background(LingerTheme.sidebarBg)
    }

    private var workspace: some View {
        VStack(spacing: 0) {
            ScrollView {
                VStack(alignment: .leading, spacing: 20) {
                    // Editorial Page Header
                    HStack(alignment: .top) {
                        VStack(alignment: .leading, spacing: 4) {
                            Text(vm.tab.title)
                                .font(.system(size: 17, weight: .semibold))
                                .foregroundStyle(LingerTheme.inkPrimary)
                            Text(vm.tab.subtitle)
                                .font(.system(size: 12.5))
                                .foregroundStyle(LingerTheme.inkSecondary)
                        }
                        Spacer()
                        if vm.tab == .permissions {
                            Button {
                                vm.refreshPermissions()
                            } label: {
                                Label("刷新", systemImage: "arrow.clockwise")
                            }
                            .buttonStyle(LingerSecondaryButtonStyle(compact: true))
                        }
                    }
                    .padding(.top, 26)

                    switch vm.tab {
                    case .model: modelPane
                    case .general: generalPane
                    case .permissions: permissionsPane
                    case .shortcuts: shortcutsPane
                    }
                }
                .padding(.horizontal, 26)
                .padding(.bottom, 22)
            }

            Rectangle()
                .fill(LingerTheme.border)
                .frame(height: 1)

            bottomBar
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(LingerTheme.canvasBg)
    }

    private var bottomBar: some View {
        HStack(spacing: 10) {
            if let banner = vm.statusBanner {
                HStack(spacing: 6) {
                    Image(systemName: banner.isError ? "exclamationmark.circle.fill" : "checkmark.circle.fill")
                        .font(.system(size: 12.5))
                        .foregroundStyle(banner.isError ? LingerTheme.warnInk : LingerTheme.successInk)
                    Text(banner.message)
                        .font(.system(size: 12, weight: .medium))
                        .foregroundStyle(banner.isError ? LingerTheme.warnInk : LingerTheme.successInk)
                        .lineLimit(1)
                }
            } else if vm.tab == .model && !vm.snapshot.detectedByokModel.isEmpty && vm.snapshot.visionBaseUrl.isEmpty {
                Text("当前复用 Linger BYOK · \(vm.snapshot.detectedByokModel)")
                    .font(.system(size: 11.5))
                    .foregroundStyle(LingerTheme.inkSecondary)
                    .lineLimit(1)
            }

            Spacer()

            if vm.tab == .model && (!vm.snapshot.visionBaseUrl.isEmpty || !vm.snapshot.visionModel.isEmpty) {
                Button("复用 Linger 默认") {
                    vm.resetToLingerAutoDetect()
                }
                .buttonStyle(LingerSecondaryButtonStyle())
            }

            Button("保存并生效") {
                vm.saveAndApply()
            }
            .buttonStyle(LingerPrimaryButtonStyle())
            .keyboardShortcut("s", modifiers: .command)
        }
        .padding(.horizontal, 26)
        .padding(.vertical, 13)
        .background(LingerTheme.canvasBg)
    }

    // MARK: - Panes

    private var modelPane: some View {
        VStack(alignment: .leading, spacing: 18) {
            if !vm.snapshot.detectedByokModel.isEmpty && vm.snapshot.visionBaseUrl.isEmpty {
                HStack(spacing: 10) {
                    Circle()
                        .fill(LingerTheme.successInk)
                        .frame(width: 7, height: 7)
                    VStack(alignment: .leading, spacing: 2) {
                        Text("已自动连接 Linger 本机 BYOK 配置")
                            .font(.system(size: 12.5, weight: .medium))
                            .foregroundStyle(LingerTheme.inkPrimary)
                        Text("\(vm.snapshot.detectedByokModel)  ·  \(vm.snapshot.detectedByokBaseUrl)")
                            .font(.system(size: 11, design: .monospaced))
                            .foregroundStyle(LingerTheme.inkSecondary)
                            .lineLimit(1)
                            .truncationMode(.middle)
                    }
                    Spacer()
                }
                .padding(.horizontal, 13)
                .padding(.vertical, 10)
                .background(
                    RoundedRectangle(cornerRadius: 10, style: .continuous)
                        .fill(LingerTheme.cardBg)
                )
                .overlay(
                    RoundedRectangle(cornerRadius: 10, style: .continuous)
                        .strokeBorder(LingerTheme.border, lineWidth: 1)
                )
            }

            groupSection("视觉模型 (BYOK)", caption: "留空时将自动继承 ~/.simplexai 中配置的视觉模型。") {
                VStack(alignment: .leading, spacing: 12) {
                    formRow("接口协议") {
                        LingerSegmentedControl(
                            options: [
                                LingerSegmentOption(value: "openai-compatible", label: "OpenAI 兼容"),
                                LingerSegmentOption(value: "anthropic", label: "Anthropic"),
                            ],
                            selection: $vm.snapshot.visionProvider
                        )
                    }
                    hairline
                    formRow("Base URL") {
                        LingerInputBox(
                            placeholder: vm.snapshot.detectedByokBaseUrl.isEmpty ? "http://127.0.0.1:8000/v1" : vm.snapshot.detectedByokBaseUrl,
                            text: $vm.snapshot.visionBaseUrl,
                            monospaced: true
                        )
                    }
                    hairline
                    formRow("Model ID") {
                        LingerInputBox(
                            placeholder: vm.snapshot.detectedByokModel.isEmpty ? "例如 qwen3.5-35b-a3b" : vm.snapshot.detectedByokModel,
                            text: $vm.snapshot.visionModel,
                            monospaced: true
                        )
                    }
                    hairline
                    formRow("API Key") {
                        HStack(spacing: 8) {
                            LingerInputBox(
                                placeholder: vm.snapshot.hasSavedVisionKey ? "已保存（输入新密钥可覆盖）" : "本地模型可留空",
                                text: $vm.visionApiKeyInput,
                                isSecure: true,
                                monospaced: true
                            )
                            if vm.snapshot.hasSavedVisionKey {
                                Button("清除") { vm.clearVisionKey() }
                                    .buttonStyle(LingerSecondaryButtonStyle(compact: true))
                            }
                        }
                    }
                }
            }

            groupSection("语音识别通道", caption: "默认优先使用本机 SenseVoice + Silero VAD，无需云端密钥。") {
                VStack(alignment: .leading, spacing: 12) {
                    formRow("语音引擎") {
                        LingerSegmentedControl(
                            options: [
                                LingerSegmentOption(value: "local-live", label: "本地"),
                                LingerSegmentOption(value: "xai-live", label: "xAI"),
                                LingerSegmentOption(value: "gpt-live", label: "GPT"),
                                LingerSegmentOption(value: "gemini-live", label: "Gemini"),
                                LingerSegmentOption(value: "off", label: "关闭"),
                            ],
                            selection: $vm.snapshot.voiceBackend
                        )
                    }

                    if vm.snapshot.voiceBackend == "local-live" {
                        Text("端侧 SenseVoice 实时识别 + Silero 神经网络 VAD 已启用。")
                            .font(.system(size: 12))
                            .foregroundStyle(LingerTheme.inkSecondary)
                            .padding(.leading, 96)
                    } else if vm.snapshot.voiceBackend != "off" {
                        hairline
                        formRow("语音密钥") {
                            HStack(spacing: 8) {
                                LingerInputBox(
                                    placeholder: vm.snapshot.hasSavedCloudVoiceKey ? "已保存（输入新密钥可覆盖）" : "输入对应云端语音 API Key",
                                    text: $vm.cloudVoiceKeyInput,
                                    isSecure: true,
                                    monospaced: true
                                )
                                if vm.snapshot.hasSavedCloudVoiceKey {
                                    Button("清除") { vm.clearCloudVoiceKey() }
                                        .buttonStyle(LingerSecondaryButtonStyle(compact: true))
                                }
                            }
                        }
                    }
                }
            }
        }
    }

    private var generalPane: some View {
        VStack(alignment: .leading, spacing: 18) {
            groupSection("执行模式", caption: modeDescription(vm.snapshot.mode)) {
                formRow("默认模式") {
                    LingerSegmentedControl(
                        options: [
                            LingerSegmentOption(value: "drive", label: "操作 · Drive"),
                            LingerSegmentOption(value: "guide", label: "指引 · Guide"),
                            LingerSegmentOption(value: "dry-run", label: "演练 · Dry-Run"),
                        ],
                        selection: $vm.snapshot.mode
                    )
                }
            }

            groupSection("对话与感知") {
                VStack(alignment: .leading, spacing: 13) {
                    toggleRow(
                        title: "唤起时自动开启语音监听",
                        subtitle: "打开悬浮胶囊后直接进入听写状态，开口即可下达指令。",
                        isOn: $vm.snapshot.opensWithVoice
                    )
                    hairline
                    toggleRow(
                        title: "主动屏幕观察（Screen Watch）",
                        subtitle: "屏幕发生明显变化时主动感知并配合当前任务。",
                        isOn: $vm.snapshot.proactiveWatch
                    )
                    hairline
                    toggleRow(
                        title: "副屏缩略图拼接（同屏多显）",
                        subtitle: "默认开启官方同屏多显：左侧为主工作屏，右侧拼接副屏缩略图，点击缩略图即可无感切屏；关闭则仅采当前单屏。",
                        isOn: Binding(
                            get: { !vm.snapshot.singleDisplay },
                            set: { vm.snapshot.singleDisplay = !$0 }
                        )
                    )
                    hairline
                    toggleRow(
                        title: "朗读助手回复",
                        subtitle: "执行或回答完成后通过系统语音播报结果。",
                        isOn: $vm.snapshot.spokenReplies
                    )
                }
            }
        }
    }

    private var permissionsPane: some View {
        VStack(alignment: .leading, spacing: 16) {
            if vm.permissions.relaunchRequired {
                HStack(spacing: 8) {
                    Image(systemName: "arrow.clockwise.circle.fill")
                        .font(.system(size: 13))
                        .foregroundStyle(LingerTheme.warnInk)
                    Text("屏幕录制权限已变更，请重启独立版进程以使授权生效。")
                        .font(.system(size: 12, weight: .medium))
                        .foregroundStyle(LingerTheme.warnInk)
                    Spacer()
                }
                .padding(.horizontal, 13)
                .padding(.vertical, 10)
                .background(
                    RoundedRectangle(cornerRadius: 10, style: .continuous)
                        .fill(LingerTheme.warnBg)
                )
            }

            groupSection("授权状态") {
                VStack(alignment: .leading, spacing: 13) {
                    permissionRow(
                        icon: "mic",
                        title: "麦克风",
                        detail: "用于实时语音指令采集与本地 SenseVoice 转写。",
                        state: vm.permissions.microphone,
                        kind: .microphone
                    )
                    hairline
                    permissionRow(
                        icon: "rectangle.dashed.badge.record",
                        title: "屏幕录制",
                        detail: "用于读取屏幕画面与视觉定位，不上传无关窗口。",
                        state: vm.permissions.screenRecording,
                        kind: .screenRecording
                    )
                    hairline
                    permissionRow(
                        icon: "hand.point.up.left",
                        title: "辅助功能",
                        detail: "用于在 Drive 模式下执行点击、输入与窗口切换。",
                        state: vm.permissions.accessibility,
                        kind: .accessibility
                    )
                }
            }
        }
    }

    private var shortcutsPane: some View {
        VStack(alignment: .leading, spacing: 18) {
            groupSection("全局热键", caption: "在任意桌面应用内随时唤起或立即中断 Skydive。") {
                VStack(alignment: .leading, spacing: 14) {
                    formRow("唤起胶囊") {
                        HStack(spacing: 10) {
                            shortcutKeycaps(vm.snapshot.launcherShortcut)
                            Spacer()
                            Menu {
                                ForEach(shortcuts, id: \.self) { candidate in
                                    Button {
                                        vm.snapshot.launcherShortcut = candidate
                                    } label: {
                                        HStack {
                                            Text(candidate)
                                            if candidate == vm.snapshot.launcherShortcut {
                                                Image(systemName: "checkmark")
                                            }
                                        }
                                    }
                                }
                            } label: {
                                HStack(spacing: 5) {
                                    Text("更改")
                                    Image(systemName: "chevron.up.chevron.down")
                                        .font(.system(size: 10))
                                }
                            }
                            .menuStyle(.borderlessButton)
                            .fixedSize()
                            .padding(.horizontal, 10)
                            .frame(height: 26)
                            .background(
                                RoundedRectangle(cornerRadius: 6.5, style: .continuous)
                                    .fill(LingerTheme.inputBg)
                            )
                            .overlay(
                                RoundedRectangle(cornerRadius: 6.5, style: .continuous)
                                    .strokeBorder(LingerTheme.controlBorder, lineWidth: 1)
                            )
                        }
                    }
                    hairline
                    formRow("紧急停止") {
                        HStack(spacing: 8) {
                            shortcutKeycaps("Command+Shift+.")
                            Text("或")
                                .font(.system(size: 11.5))
                                .foregroundStyle(LingerTheme.inkFaint)
                            keycap("Esc × 2")
                        }
                    }
                }
            }
        }
    }

    // MARK: - Helpers

    private var hairline: some View {
        Rectangle()
            .fill(LingerTheme.border)
            .frame(height: 1)
    }

    private func groupSection<Content: View>(
        _ title: String,
        caption: String? = nil,
        @ViewBuilder content: () -> Content
    ) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            VStack(alignment: .leading, spacing: 2) {
                Text(title)
                    .font(.system(size: 12.5, weight: .semibold))
                    .foregroundStyle(LingerTheme.inkPrimary)
                if let caption, !caption.isEmpty {
                    Text(caption)
                        .font(.system(size: 11.5))
                        .foregroundStyle(LingerTheme.inkSecondary)
                }
            }

            content()
                .padding(14)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(
                    RoundedRectangle(cornerRadius: 11, style: .continuous)
                        .fill(LingerTheme.cardBg)
                )
                .overlay(
                    RoundedRectangle(cornerRadius: 11, style: .continuous)
                        .strokeBorder(LingerTheme.border, lineWidth: 1)
                )
        }
    }

    private func formRow<Content: View>(_ label: String, @ViewBuilder content: () -> Content) -> some View {
        HStack(alignment: .center, spacing: 12) {
            Text(label)
                .font(.system(size: 12.5, weight: .medium))
                .foregroundStyle(LingerTheme.inkPrimary)
                .frame(width: 84, alignment: .leading)
            content()
        }
    }

    private func toggleRow(title: String, subtitle: String, isOn: Binding<Bool>) -> some View {
        Toggle(isOn: isOn) {
            VStack(alignment: .leading, spacing: 2) {
                Text(title)
                    .font(.system(size: 13, weight: .medium))
                    .foregroundStyle(LingerTheme.inkPrimary)
                Text(subtitle)
                    .font(.system(size: 11.5))
                    .foregroundStyle(LingerTheme.inkSecondary)
            }
        }
        .toggleStyle(LingerToggleStyle())
    }

    private func permissionRow(
        icon: String,
        title: String,
        detail: String,
        state: String,
        kind: SkydivePermissionKind
    ) -> some View {
        HStack(spacing: 12) {
            Image(systemName: icon)
                .font(.system(size: 14, weight: .regular))
                .foregroundStyle(LingerTheme.inkSecondary)
                .frame(width: 28, height: 28)
                .background(
                    RoundedRectangle(cornerRadius: 7, style: .continuous)
                        .fill(LingerTheme.inputBg)
                )
                .overlay(
                    RoundedRectangle(cornerRadius: 7, style: .continuous)
                        .strokeBorder(LingerTheme.border, lineWidth: 1)
                )

            VStack(alignment: .leading, spacing: 2) {
                Text(title)
                    .font(.system(size: 13, weight: .medium))
                    .foregroundStyle(LingerTheme.inkPrimary)
                Text(detail)
                    .font(.system(size: 11.5))
                    .foregroundStyle(LingerTheme.inkSecondary)
            }

            Spacer()

            if state == "granted" {
                HStack(spacing: 5) {
                    Circle()
                        .fill(LingerTheme.successInk)
                        .frame(width: 6, height: 6)
                    Text("已授权")
                        .font(.system(size: 11.5, weight: .medium))
                        .foregroundStyle(LingerTheme.successInk)
                }
                .padding(.horizontal, 9)
                .frame(height: 24)
                .background(
                    Capsule().fill(LingerTheme.successBg)
                )
            } else {
                Button("前往设置") {
                    vm.openSystemPermission(kind)
                }
                .buttonStyle(LingerSecondaryButtonStyle(compact: true))
            }
        }
    }

    private func shortcutKeycaps(_ combo: String) -> some View {
        let parts = combo.split(separator: "+").map { raw -> String in
            switch raw.lowercased() {
            case "command", "cmd": return "⌘"
            case "shift": return "⇧"
            case "option", "alt": return "⌥"
            case "control", "ctrl": return "⌃"
            case "space": return "Space"
            default: return String(raw)
            }
        }
        return HStack(spacing: 5) {
            ForEach(Array(parts.enumerated()), id: \.offset) { _, token in
                keycap(token)
            }
        }
    }

    private func keycap(_ label: String) -> some View {
        Text(label)
            .font(.system(size: 11.5, weight: .medium, design: .monospaced))
            .foregroundStyle(LingerTheme.inkPrimary)
            .padding(.horizontal, 8)
            .frame(height: 24)
            .background(
                RoundedRectangle(cornerRadius: 6, style: .continuous)
                    .fill(LingerTheme.inputBg)
            )
            .overlay(
                RoundedRectangle(cornerRadius: 6, style: .continuous)
                    .strokeBorder(LingerTheme.controlBorder, lineWidth: 1)
            )
    }

    private func modeDisplayName(_ mode: String) -> String {
        switch mode {
        case "guide": return "指引模式 · Guide"
        case "dry-run": return "演练模式 · Dry-Run"
        default: return "操作模式 · Drive"
        }
    }

    private func modeDescription(_ mode: String) -> String {
        switch mode {
        case "guide": return "只读指引模式：仅在屏幕上绘制标注与提示，不注入鼠标或键盘操作。"
        case "dry-run": return "安全演练模式：完整推理与规划，但跳过所有真实桌面输入。"
        default: return "人机协同模式：可直接操作鼠标、键盘与应用，你随时移动鼠标或双击 Esc 即可接管。"
        }
    }
}

/// Manages the native macOS Settings window exclusively for standalone `LingerSkydive.app`.
@available(macOS 14.0, *)
@MainActor
final class SkydiveSettingsWindowController: NSObject, NSWindowDelegate {
    private var window: NSWindow?
    private var viewModel: SkydiveSettingsViewModel?
    private let permissionsManager: PermissionsManager
    private let onApply: () -> Void

    init(permissionsManager: PermissionsManager, onApply: @escaping () -> Void) {
        self.permissionsManager = permissionsManager
        self.onApply = onApply
        super.init()
    }

    func show() {
        if let existing = window, let vm = viewModel {
            vm.reload()
            existing.makeKeyAndOrderFront(nil)
            NSApp?.activate(ignoringOtherApps: true)
            return
        }
        let vm = SkydiveSettingsViewModel(permissionsManager: permissionsManager, onApply: onApply)
        let hosting = NSHostingView(rootView: SkydiveSettingsRootView(vm: vm))
        let win = NSWindow(
            contentRect: NSRect(x: 0, y: 0, width: 700, height: 520),
            styleMask: [.titled, .closable, .miniaturizable, .fullSizeContentView],
            backing: .buffered,
            defer: false
        )
        win.title = "Linger Skydive 设置"
        win.titleVisibility = .hidden
        win.titlebarAppearsTransparent = true
        win.isMovableByWindowBackground = true
        win.isReleasedWhenClosed = false
        win.center()
        win.contentView = hosting
        win.delegate = self
        self.viewModel = vm
        self.window = win
        win.makeKeyAndOrderFront(nil)
        NSApp?.activate(ignoringOtherApps: true)
    }

    func close() {
        window?.close()
    }
}
