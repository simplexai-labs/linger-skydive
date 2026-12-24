import AppKit
import SwiftUI

/// Only intercept explicit desktop requests. Permission help and recall
/// remain available in a protected, text-only session.
enum GuidePermissionPrompt {
    static func needed(_ text: String, mode: SkydiveMode, permissions: PermissionsSnapshot) -> Bool {
        guard mode != .dryRun else { return false }
        let prompt = text.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        guard !prompt.isEmpty else { return false }
        func matches(_ pattern: String) -> Bool {
            prompt.range(of: pattern, options: .regularExpression) != nil
        }
        if matches(#"^(?:\#u{5982}\#u{4F55}|\#u{600E}\#u{4E48}|\#u{4E3A}\#u{4EC0}\#u{4E48}|\#u{89E3}\#u{91CA}|\#u{521A}\#u{624D}|\#u{4E0A}\#u{4E00}\#u{6761}|\#u{4E4B}\#u{524D}|how (?:do|can|to)|what did|why |explain )|(?:\#u{8981}?\#u{600E}\#u{4E48}(?:\#u{505A}|\#u{5F00}|\#u{5F00}\#u{542F}|\#u{6388}\#u{6743}|\#u{8BBE}\#u{7F6E})|\#u{5982}\#u{4F55}(?:\#u{5F00}\#u{542F}|\#u{6388}\#u{6743}|\#u{8BBE}\#u{7F6E}))"#) { return false }
        let readOnlyOverride = matches(#"(?:\#u{4E0D}\#u{8981}\#u{64CD}\#u{4F5C}|\#u{522B}\#u{64CD}\#u{4F5C}|\#u{53EA}\#u{544A}\#u{8BC9}\#u{6211}|without (?:clicking|acting|operating)|do not (?:click|act|operate))"#)
        let action = !readOnlyOverride && matches(#"^(?:\#u{8BF7}|\#u{5E2E}\#u{6211}|\#u{8BF7}\#u{5E2E}\#u{6211}|\#u{9EBB}\#u{70E6}|\#u{5148}|\#u{53BB})*(?:\#u{6253}\#u{5F00}|\#u{542F}\#u{52A8}|\#u{5F00}\#u{542F}|\#u{8FD0}\#u{884C}|\#u{5173}\#u{95ED}|\#u{5173}\#u{6389}|\#u{9000}\#u{51FA}|\#u{70B9}\#u{51FB}|\#u{70B9}\#u{4E00}\#u{4E0B}|\#u{70B9}\#u{5F00}|\#u{5355}\#u{51FB}|\#u{53CC}\#u{51FB}|\#u{53F3}\#u{952E}|\#u{62D6}\#u{52A8}|\#u{62D6}\#u{62FD}|\#u{6EDA}\#u{52A8}|\#u{8F93}\#u{5165}|\#u{586B}\#u{5165}|\#u{586B}\#u{5199}|\#u{9886}\#u{53D6}|\#u{6309}\#u{4E0B}|\#u{641C}\#u{7D22}|\#u{67E5}\#u{627E}|\#u{5207}\#u{6362}|\#u{5207}\#u{5230}|\#u{590D}\#u{5236}|\#u{7C98}\#u{8D34}|\#u{4FDD}\#u{5B58}|\#u{5220}\#u{9664}|\#u{8BA1}\#u{7B97}|\#u{7B97}\#u{4E00}\#u{4E0B}|(?:\#u{5728}|\#u{628A}).{0,30}(?:\#u{6253}\#u{5F00}|\#u{5173}\#u{95ED}|\#u{5173}\#u{6389}|\#u{586B}\#u{5165}|\#u{586B}\#u{5199}|\#u{8F93}\#u{5165}|\#u{62D6}\#u{5230}|\#u{70B9}\#u{51FB}|\#u{641C}\#u{7D22}))|^(?:(?:please|can you|could you|help me) )*(?:open|launch|start|quit|close|click|tap|double[- ]click|right[- ]click|drag|scroll|type|press|fill|enter|search|switch to|calculate|compute)\b"#)
        if action && permissions.accessibility == "denied" && mode != .guide { return true }
        guard permissions.screenRecording == "denied" || permissions.relaunchRequired else { return false }
        return action || matches(#"(?:\#u{5C4F}\#u{5E55}\#u{4E0A}|\#u{5C4F}\#u{5E55}\#u{4E2D}|\#u{770B}\#u{5C4F}\#u{5E55}|\#u{770B}\#u{4E00}\#u{4E0B}\#u{5C4F}\#u{5E55}|\#u{770B}\#u{770B}\#u{5C4F}\#u{5E55}|\#u{5F53}\#u{524D}\#u{7A97}\#u{53E3}|\#u{8BF7}\#u{5708}\#u{51FA}|\#u{5E2E}\#u{6211}\#u{5708}|\#u{5728}\#u{5C4F}\#u{5E55}|\#u{5F53}\#u{524D}\#u{9875}\#u{9762})|\b(?:on (?:my |the )?screen|on[- ]screen|current window|circle|highlight|read (?:.*?\s+)?on (?:my |the )?screen|read (?:my |the )?screen)\b"#)
    }
}

enum GuideStep: String, CaseIterable {
    case welcome, permissions, shortcut, account, microphone
    case expenseForm, scheduleMeeting, podcastTrim, removeDuplicates
    case finish, openingLauncher, complete

    // 26.1217.1002610 retains four practice screens in SkydiveOnboarding.Step.
    static let exercises = Array(allCases[expenseForm.position...removeDuplicates.position])
    private var position: Int { Self.allCases.firstIndex(of: self) ?? 0 }
    var exercise: Bool { Self.exercises.contains(self) }
    var skipTarget: GuideStep? {
        if self == .microphone { return next }
        return exercise ? .finish : nil
    }
    var next: GuideStep { Self.allCases[min(position + 1, Self.allCases.count - 1)] }
    var previous: GuideStep { Self.allCases[max(position - 1, 0)] }

    // Resume at the next surviving screen for progress saved by the 15-step guide.
    static func restored(from value: String) -> GuideStep? {
        switch value {
        case "videoSearch", "flyerAnnotate": return .expenseForm
        case "readablePoster": return .removeDuplicates
        default: return GuideStep(rawValue: value)
        }
    }

    var title: String {
        switch self {
        case .welcome: return "Skydive"
        case .permissions: return "\u{8BA9} Skydive \u{770B}\u{89C1}\u{5C4F}\u{5E55}"
        case .shortcut: return "\u{968F}\u{65F6}\u{5524}\u{8D77} Skydive"
        case .account: return "\u{786E}\u{8BA4}\u{5F53}\u{524D}\u{6A21}\u{578B}"
        case .microphone: return "\u{8BF4}\u{8BDD}\u{6216}\u{6253}\u{5B57}\u{90FD}\u{53EF}\u{4EE5}"
        case .expenseForm: return "\u{586B}\u{5199}\u{62A5}\u{9500}\u{91D1}\u{989D}"
        case .scheduleMeeting: return "\u{9009}\u{4E00}\u{4E2A}\u{5171}\u{540C}\u{7A7A}\u{6863}"
        case .podcastTrim: return "\u{526A}\u{6389}\u{7247}\u{5934}\u{7684}\u{7A7A}\u{767D}"
        case .removeDuplicates: return "\u{6574}\u{7406}\u{91CD}\u{590D}\u{8BB0}\u{5F55}"
        case .finish: return "\u{51C6}\u{5907}\u{597D}\u{4E86}"
        case .openingLauncher: return "\u{8BD5}\u{8BD5}\u{4F60}\u{7684}\u{5FEB}\u{6377}\u{952E}"
        case .complete: return "\u{5F00}\u{59CB}\u{4F7F}\u{7528}"
        }
    }

    var instruction: String {
        switch self {
        case .welcome: return "\u{770B}\u{5C4F}、\u{6307}\u{5F15}\u{548C}\u{64CD}\u{4F5C}，\u{90FD}\u{4ECE}\u{4E00}\u{4E2A}\u{8F93}\u{5165}\u{6846}\u{5F00}\u{59CB}。"
        case .permissions: return "\u{5C4F}\u{5E55}\u{5F55}\u{5236}\u{7528}\u{4E8E}\u{770B}\u{5C4F}。\u{8F85}\u{52A9}\u{529F}\u{80FD}\u{7528}\u{4E8E}\u{70B9}\u{51FB}\u{548C}\u{8F93}\u{5165}。"
        case .shortcut: return "\u{6309}\u{5FEB}\u{6377}\u{952E}\u{6253}\u{5F00}\u{8F93}\u{5165}\u{6846}。\u{70B9}\u{51FB}\u{9EA6}\u{514B}\u{98CE}\u{53EF}\u{4EE5}\u{8BF4}\u{8BDD}。"
        case .account: return "\u{6A21}\u{578B}\u{548C}\u{8BED}\u{97F3}\u{6CBF}\u{7528} Linger \u{8BBE}\u{7F6E}。"
        case .microphone: return "\u{53EA}\u{5728}\u{4F7F}\u{7528}\u{8BED}\u{97F3}\u{65F6}\u{624D}\u{9700}\u{8981}\u{9EA6}\u{514B}\u{98CE}。"
        case .expenseForm: return "\u{8BFB}\u{5DE6}\u{8FB9}\u{7684}\u{6536}\u{636E}，\u{8F93}\u{5165}\u{5B9E}\u{4ED8}\u{91D1}\u{989D}。"
        case .scheduleMeeting: return "\u{9009}\u{51FA}\u{4E24}\u{4E2A}\u{4EBA}\u{90FD}\u{6709}\u{7A7A}\u{7684}\u{65F6}\u{6BB5}。"
        case .podcastTrim: return "\u{628A}\u{8D77}\u{70B9}\u{62D6}\u{5230}\u{58F0}\u{97F3}\u{5F00}\u{59CB}\u{7684}\u{7B2C} 3 \u{79D2}。"
        case .removeDuplicates: return "\u{4FDD}\u{7559}\u{6BCF}\u{6761}\u{8BB0}\u{5F55}\u{7684}\u{7B2C}\u{4E00}\u{4EFD}。"
        case .finish: return "\u{79FB}\u{52A8}\u{9F20}\u{6807}\u{6216}\u{6253}\u{5B57}\u{5C31}\u{80FD}\u{63A5}\u{7BA1}。\u{8FDE}\u{6309}\u{4E24}\u{6B21} Esc \u{505C}\u{6B62}。"
        case .openingLauncher: return "\u{6253}\u{5F00}\u{8F93}\u{5165}\u{6846}\u{540E}，\u{8BF4}\u{51FA}\u{6216}\u{8F93}\u{5165}\u{7B2C}\u{4E00}\u{4E2A}\u{4EFB}\u{52A1}。"
        case .complete: return ""
        }
    }
}

@MainActor
final class GuideModel: ObservableObject {
    @Published private(set) var step: GuideStep
    @Published var permissionsOnly: Bool
    @Published var status: PermissionsSnapshot
    @Published var shortcut: String
    @Published var modelName: String
    @Published var solved = false
    @Published var needsManualRestart = false
    private let defaults: UserDefaults
    static let key = "skydive.onboardingStep"
    var grant: (SkydivePermissionKind) -> Void = { _ in }
    var openSettings: () -> Void = {}
    var relaunch: () -> Void = {}
    var openLauncher: () -> Void = {}
    var dismiss: (Bool) -> Void = { _ in }

    init(
        status: PermissionsSnapshot,
        shortcut: String,
        model: String,
        permissionsOnly: Bool = false,
        defaults: UserDefaults = .standard
    ) {
        self.defaults = defaults
        self.permissionsOnly = permissionsOnly
        self.status = status
        self.shortcut = shortcut
        self.modelName = model
        if permissionsOnly {
            step = .permissions
        } else {
            let saved = defaults.string(forKey: Self.key) ?? ""
            let restored = GuideStep.restored(from: saved)
            step = restored ?? .welcome
            if let restored, restored.rawValue != saved {
                defaults.set(restored.rawValue, forKey: Self.key)
            }
        }
    }

    var allRequiredPermissionsGranted: Bool {
        status.screenRecording == "granted"
            && status.accessibility == "granted"
            && !status.relaunchRequired
    }

    func reviewIfCompleted() {
        guard !permissionsOnly else { return }
        if step == .complete { move(to: .welcome) }
    }

    func move(to target: GuideStep) {
        if permissionsOnly {
            if target == .complete { dismiss(allRequiredPermissionsGranted) }
            return
        }
        guard step != target else { return }
        solved = false
        step = target
        // A manual review must never re-enable automatic onboarding.
        if defaults.string(forKey: Self.key) != GuideStep.complete.rawValue {
            defaults.set(target.rawValue, forKey: Self.key)
        }
        if target == .complete { openLauncher() }
    }
}

struct GettingStartedView: View {
    @ObservedObject var model: GuideModel
    private var step: GuideStep { model.step }

    var body: some View {
        if model.permissionsOnly {
            permissionsOnlyBody
        } else {
            fullGuideBody
        }
    }

    private var permissionsOnlyBody: some View {
        VStack(spacing: 16) {
            VStack(spacing: 6) {
                Text(GuideStep.permissions.title)
                    .font(.system(size: 19, weight: .semibold))
                Text(GuideStep.permissions.instruction)
                    .font(.system(size: 13))
                    .foregroundStyle(.secondary)
            }
            .multilineTextAlignment(.center)
            .padding(.top, 8)

            VStack(spacing: 12) {
                permissionRow(.screenRecording, "\u{5C4F}\u{5E55}\u{5F55}\u{5236}", "rectangle.dashed.badge.record", model.status.screenRecording)
                Divider()
                permissionRow(.accessibility, "\u{8F85}\u{52A9}\u{529F}\u{80FD}", "accessibility", model.status.accessibility)
                if model.status.relaunchRequired {
                    Divider()
                    if model.needsManualRestart {
                        Text("\u{5DF2}\u{5F00}\u{542F}\u{5C4F}\u{5E55}\u{5F55}\u{5236}\u{FF1F}\u{8BF7}\u{91CD}\u{65B0}\u{6253}\u{5F00} Linger \u{4EE5}\u{4F7F}\u{6743}\u{9650}\u{751F}\u{6548}\u{3002}")
                            .font(.caption)
                            .foregroundStyle(.secondary)
                            .multilineTextAlignment(.center)
                    } else {
                        HStack(spacing: 10) {
                            Text("\u{5F00}\u{542F}\u{5C4F}\u{5E55}\u{5F55}\u{5236}\u{540E}\u{9700}\u{91CD}\u{542F}\u{751F}\u{6548}")
                                .font(.caption)
                                .foregroundStyle(.secondary)
                            Spacer()
                            Button("\u{91CD}\u{542F} Linger") { model.relaunch() }
                                .controlSize(.regular)
                                .buttonStyle(.borderedProminent)
                        }
                    }
                }
            }
            .padding(.horizontal, 18)
            .padding(.vertical, 14)
            .background(.regularMaterial, in: RoundedRectangle(cornerRadius: 14))
            .overlay(RoundedRectangle(cornerRadius: 14).stroke(.primary.opacity(0.08)))

            HStack(spacing: 12) {
                if model.allRequiredPermissionsGranted {
                    Button("\u{5B8C}\u{6210}") { model.dismiss(true) }
                        .controlSize(.large)
                        .buttonStyle(.borderedProminent)
                        .buttonBorderShape(.capsule)
                        .keyboardShortcut(.defaultAction)
                } else {
                    Button("\u{7A0D}\u{540E}\u{518D}\u{8BD5}") { model.dismiss(false) }
                        .controlSize(.regular)
                        .buttonStyle(.plain)
                        .foregroundStyle(.secondary)
                        .keyboardShortcut(.cancelAction)
                }
            }
        }
        .padding(.horizontal, 24)
        .padding(.vertical, 20)
        .frame(width: 420, height: 296)
        .background {
            LinearGradient(
                colors: [.blue.opacity(0.05), .clear, .indigo.opacity(0.06)],
                startPoint: .topLeading,
                endPoint: .bottomTrailing
            )
        }
    }

    private var fullGuideBody: some View {
        VStack(spacing: 0) {
            HStack {
                if step != .welcome {
                    Button { model.move(to: step.previous) } label: {
                        Image(systemName: "chevron.left").frame(width: 24, height: 24)
                    }.buttonStyle(.plain).accessibilityLabel("\u{4E0A}\u{4E00}\u{6B65}")
                }
                Spacer()
                if let index = GuideStep.exercises.firstIndex(of: step) {
                    Text("\u{672C}\u{673A}\u{7EC3}\u{4E60}  \(index + 1) / \(GuideStep.exercises.count)")
                        .monospacedDigit().foregroundStyle(.secondary)
                }
                Spacer()
                Button("\u{7A0D}\u{540E}\u{518D}\u{8BD5}") { model.move(to: .complete) }.buttonStyle(.plain).foregroundStyle(.secondary)
            }
            .frame(height: 32)
            Spacer()
            Group {
                Text(step.title).font(.system(size: step == .welcome ? 36 : 26, weight: .semibold))
                Text(step.instruction).font(.system(size: 15)).foregroundStyle(.secondary).padding(.top, 10)
            }
            .multilineTextAlignment(.center)
            content.frame(maxWidth: .infinity).frame(height: 242)
                .id(step)
            VStack(spacing: 12) {
                if step.exercise {
                    if model.solved {
                        Label("\u{5B8C}\u{6210}", systemImage: "checkmark.circle.fill").foregroundStyle(.green)
                    } else {
                        Text("\u{7EC3}\u{4E60}\u{53EA}\u{5F71}\u{54CD}\u{6B64}\u{7A97}\u{53E3}。").foregroundStyle(.secondary)
                    }
                }
                HStack(spacing: 18) {
                    if let target = step.skipTarget {
                        Button(step.exercise ? "\u{8DF3}\u{8FC7}\u{7EC3}\u{4E60}" : "\u{53EA}\u{7528}\u{6587}\u{5B57}") {
                            model.move(to: target)
                        }.buttonStyle(.plain).foregroundStyle(.secondary)
                    }
                    Button(step == .openingLauncher ? "\u{6253}\u{5F00} Skydive" : step == .welcome ? "\u{5F00}\u{59CB}" : "\u{7EE7}\u{7EED}") {
                        model.move(to: step.next)
                    }
                    .controlSize(.large).buttonStyle(.borderedProminent).buttonBorderShape(.capsule)
                    .keyboardShortcut(.defaultAction)
                    .disabled(step.exercise && !model.solved)
                    .accessibilityIdentifier("guide.continue")
                }
            }.frame(height: 74)
            Spacer()
        }
        .padding(.horizontal, 46).padding(.vertical, 24)
        .frame(width: 620, height: 502)
        .onAppear { model.reviewIfCompleted() }
        .background {
            LinearGradient(colors: [.blue.opacity(step == .welcome ? 0.19 : 0.04), .clear, .indigo.opacity(0.06)],
                           startPoint: .topLeading, endPoint: .bottomTrailing)
        }
    }

    @ViewBuilder private var content: some View {
        switch step {
        case .welcome:
            ZStack {
                Circle().fill(.blue.opacity(0.08)).frame(width: 188, height: 188)
                Circle().fill(.blue.opacity(0.12)).frame(width: 136, height: 136)
                Image(systemName: "paperplane.fill").resizable().scaledToFit().frame(width: 82, height: 82)
                    .foregroundStyle(.blue.gradient).shadow(color: .indigo.opacity(0.2), radius: 15, y: 10)
            }
        case .permissions:
            VStack(spacing: 14) {
                permissionRow(.screenRecording, "\u{5C4F}\u{5E55}\u{5F55}\u{5236}", "rectangle.dashed.badge.record", model.status.screenRecording)
                Divider()
                permissionRow(.accessibility, "\u{8F85}\u{52A9}\u{529F}\u{80FD}", "accessibility", model.status.accessibility)
                if model.status.relaunchRequired {
                    if model.needsManualRestart {
                        Text("\u{8BF7}\u{4ECE}\u{5BBF}\u{4E3B}\u{91CD}\u{542F} Skydive。\u{547D}\u{4EE4}\u{884C}\u{542F}\u{52A8}\u{65F6}，\u{8BF7}\u{7528}\u{539F}\u{547D}\u{4EE4}\u{91CD}\u{65B0}\u{6253}\u{5F00}\u{539F}\u{751F}\u{7AEF}。")
                            .font(.callout).foregroundStyle(.secondary)
                    } else {
                        Button("\u{91CD}\u{65B0}\u{542F}\u{52A8} Skydive") { model.relaunch() }
                    }
                }
            }.padding(24).frame(width: 405)
        case .microphone:
            VStack(spacing: 24) {
                Image(systemName: "mic").font(.system(size: 40)).foregroundStyle(.blue)
                permissionRow(.microphone, "\u{9EA6}\u{514B}\u{98CE}", "waveform", model.status.microphone)
                Text("\u{9EA6}\u{514B}\u{98CE}\u{4E0D}\u{4F1A}\u{5728}\u{8FD9}\u{91CC}\u{5F00}\u{59CB}\u{5F55}\u{97F3}。").foregroundStyle(.secondary)
            }.frame(width: 340)
        case .shortcut, .openingLauncher:
            VStack(spacing: 18) {
                HStack(spacing: 8) {
                    ForEach(Array(model.shortcut.split(separator: "+").enumerated()), id: \.offset) { _, key in
                        Text(String(key)).font(.system(size: 17, weight: .medium))
                            .padding(.horizontal, 17).frame(height: 49)
                            .background(.regularMaterial, in: RoundedRectangle(cornerRadius: 11))
                            .overlay(RoundedRectangle(cornerRadius: 11).stroke(.primary.opacity(0.1)))
                    }
                }
                if step == .shortcut { Button("\u{66F4}\u{6539}\u{5FEB}\u{6377}\u{952E}…") { model.openSettings() }.buttonStyle(.link) }
            }
        case .account:
            VStack(spacing: 16) {
                Image(systemName: "cpu").font(.system(size: 40)).foregroundStyle(.blue)
                Text(model.modelName.isEmpty ? "\u{4F7F}\u{7528}\u{5BBF}\u{4E3B}\u{5F53}\u{524D}\u{6A21}\u{578B}" : model.modelName).font(.title2).monospaced()
                Button("\u{6A21}\u{578B}\u{548C}\u{8BED}\u{97F3}\u{8BBE}\u{7F6E}…") { model.openSettings() }.buttonStyle(.link)
            }
        case .finish, .complete:
            Image(systemName: "checkmark.circle.fill").font(.system(size: 80)).foregroundStyle(.green.gradient)
        case .expenseForm, .scheduleMeeting, .podcastTrim, .removeDuplicates:
            PracticeView(step: step, solved: $model.solved)
        }
    }

    private func permissionRow(_ kind: SkydivePermissionKind, _ name: String, _ symbol: String, _ status: String) -> some View {
        HStack(spacing: 12) {
            Image(systemName: symbol).frame(width: 24).foregroundStyle(.tint)
            Text(name).font(.headline)
            Spacer()
            if status == "granted" {
                Label("\u{5DF2}\u{5141}\u{8BB8}", systemImage: "checkmark.circle.fill").foregroundStyle(.green)
            } else {
                Button("\u{5141}\u{8BB8}…") { model.grant(kind) }.controlSize(.large)
            }
        }
    }
}
