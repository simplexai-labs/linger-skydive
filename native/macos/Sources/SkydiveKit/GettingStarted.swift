import AppKit
import SwiftUI

/// Only intercept explicit desktop requests. Permission help and recall
/// remain available in a protected, text-only session.
enum GuidePermissionPrompt {
    static func needed(_ text: String, mode: SkydiveMode, permissions: PermissionsSnapshot) -> Bool {
        guard mode != .dryRun else { return false }
        let prompt = text.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        func matches(_ pattern: String) -> Bool {
            prompt.range(of: pattern, options: .regularExpression) != nil
        }
        if matches(#"^(?:如何|怎么|为什么|解释|刚才|上一条|之前|how (?:do|can|to)|what did|why |explain )"#) { return false }
        let action = matches(#"^(?:请|帮我|请帮我|麻烦)?(?:点击|点一下|单击|双击|拖动|滚动|输入|填入|填写|领取|按下|(?:在|把).{0,26}(?:填入|填写|输入|拖到|点击))|^(?:please )?(?:click|tap|double[- ]click|drag|scroll|type|press|fill|enter)\b"#)
        if action && permissions.accessibility == "denied" && mode != .guide { return true }
        guard permissions.screenRecording == "denied" else { return false }
        return action || matches(#"(?:屏幕上|屏幕中|看屏幕|看一下屏幕|当前窗口|请圈出|帮我圈|在屏幕|当前页面)|\b(?:on (?:my |the )?screen|on[- ]screen|current window|circle|highlight|read (?:my |the )?screen)\b"#)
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
        case .permissions: return "让 Skydive 看见屏幕"
        case .shortcut: return "随时唤起 Skydive"
        case .account: return "确认当前模型"
        case .microphone: return "说话或打字都可以"
        case .expenseForm: return "填写报销金额"
        case .scheduleMeeting: return "选一个共同空档"
        case .podcastTrim: return "剪掉片头的空白"
        case .removeDuplicates: return "整理重复记录"
        case .finish: return "准备好了"
        case .openingLauncher: return "试试你的快捷键"
        case .complete: return "开始使用"
        }
    }

    var instruction: String {
        switch self {
        case .welcome: return "看屏、指引和操作，都从一个输入框开始。"
        case .permissions: return "屏幕录制用于看屏。辅助功能用于点击和输入。"
        case .shortcut: return "按快捷键打开输入框。点击麦克风可以说话。"
        case .account: return "模型和语音沿用 Linger 设置。"
        case .microphone: return "只在使用语音时才需要麦克风。"
        case .expenseForm: return "读左边的收据，输入实付金额。"
        case .scheduleMeeting: return "选出两个人都有空的时段。"
        case .podcastTrim: return "把起点拖到声音开始的第 3 秒。"
        case .removeDuplicates: return "保留每条记录的第一份。"
        case .finish: return "移动鼠标或打字就能接管。连按两次 Esc 停止。"
        case .openingLauncher: return "打开输入框后，说出或输入第一个任务。"
        case .complete: return ""
        }
    }
}

@MainActor
final class GuideModel: ObservableObject {
    @Published private(set) var step: GuideStep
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

    init(status: PermissionsSnapshot, shortcut: String, model: String, defaults: UserDefaults = .standard) {
        self.defaults = defaults
        self.status = status
        self.shortcut = shortcut
        self.modelName = model
        let saved = defaults.string(forKey: Self.key) ?? ""
        let restored = GuideStep.restored(from: saved)
        step = restored ?? .welcome
        if let restored, restored.rawValue != saved {
            defaults.set(restored.rawValue, forKey: Self.key)
        }
    }

    func reviewIfCompleted() {
        if step == .complete { move(to: .welcome) }
    }

    func move(to target: GuideStep) {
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
        VStack(spacing: 0) {
            HStack {
                if step != .welcome {
                    Button { model.move(to: step.previous) } label: {
                        Image(systemName: "chevron.left").frame(width: 24, height: 24)
                    }.buttonStyle(.plain).accessibilityLabel("上一步")
                }
                Spacer()
                if let index = GuideStep.exercises.firstIndex(of: step) {
                    Text("本机练习  \(index + 1) / \(GuideStep.exercises.count)")
                        .monospacedDigit().foregroundStyle(.secondary)
                }
                Spacer()
                Button("稍后再试") { model.move(to: .complete) }.buttonStyle(.plain).foregroundStyle(.secondary)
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
                        Label("完成", systemImage: "checkmark.circle.fill").foregroundStyle(.green)
                    } else {
                        Text("练习只影响此窗口。").foregroundStyle(.secondary)
                    }
                }
                HStack(spacing: 18) {
                    if let target = step.skipTarget {
                        Button(step.exercise ? "跳过练习" : "只用文字") {
                            model.move(to: target)
                        }.buttonStyle(.plain).foregroundStyle(.secondary)
                    }
                    Button(step == .openingLauncher ? "打开 Skydive" : step == .welcome ? "开始" : "继续") {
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
                permissionRow(.screenRecording, "屏幕录制", "rectangle.dashed.badge.record", model.status.screenRecording)
                Divider()
                permissionRow(.accessibility, "辅助功能", "accessibility", model.status.accessibility)
                if model.status.relaunchRequired {
                    if model.needsManualRestart {
                        Text("请从宿主重启 Skydive。命令行启动时，请用原命令重新打开原生端。")
                            .font(.callout).foregroundStyle(.secondary)
                    } else {
                        Button("重新启动 Skydive") { model.relaunch() }
                    }
                }
            }.padding(24).frame(width: 405)
        case .microphone:
            VStack(spacing: 24) {
                Image(systemName: "mic").font(.system(size: 40)).foregroundStyle(.blue)
                permissionRow(.microphone, "麦克风", "waveform", model.status.microphone)
                Text("麦克风不会在这里开始录音。").foregroundStyle(.secondary)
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
                if step == .shortcut { Button("更改快捷键…") { model.openSettings() }.buttonStyle(.link) }
            }
        case .account:
            VStack(spacing: 16) {
                Image(systemName: "cpu").font(.system(size: 40)).foregroundStyle(.blue)
                Text(model.modelName.isEmpty ? "使用宿主当前模型" : model.modelName).font(.title2).monospaced()
                Button("模型和语音设置…") { model.openSettings() }.buttonStyle(.link)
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
                Label("已允许", systemImage: "checkmark.circle.fill").foregroundStyle(.green)
            } else {
                Button("允许…") { model.grant(kind) }.controlSize(.large)
            }
        }
    }
}
