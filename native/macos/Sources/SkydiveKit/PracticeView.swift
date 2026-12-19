import SwiftUI

/// Exercises are isolated from real calendars, files, payments and the pasteboard.
struct PracticeAnswer {
    var selected: Int?
    var amount = ""
    var cutPoint = 0.0
    var removed: Set<Int> = []

    static let rows = ["海风.m4a", "日落.jpg", "海风.m4a", "海报.pdf", "日落.jpg"]
    static let waveform: [CGFloat] = (0..<64).map { (i: Int) -> CGFloat in
        guard i >= 16 else { return 3 }
        let signal = sin(Double(i) * 0.45) * cos(Double(i) * 1.1)
        return CGFloat(8.0 + abs(signal) * 58.0)
    }

    func correct(for step: GuideStep) -> Bool {
        switch step {
        case .expenseForm: return Double(amount.trimmingCharacters(in: .whitespaces)) == 86.50
        case .scheduleMeeting: return selected == 2
        case .podcastTrim: return cutPoint == 3
        case .removeDuplicates: return removed == [2, 4]
        default: return false
        }
    }
}

struct PracticeView: View {
    let step: GuideStep
    @Binding var solved: Bool
    @State private var answer = PracticeAnswer()

    var body: some View {
        content
            .padding(.horizontal, 24)
            .frame(width: 460, height: 214)
            .background(.regularMaterial, in: RoundedRectangle(cornerRadius: 18))
            .overlay(RoundedRectangle(cornerRadius: 18).stroke(.primary.opacity(0.06)))
            .onChange(of: answer.correct(for: step)) { _, complete in solved = complete }
    }

    @ViewBuilder private var content: some View {
        switch step {
        case .expenseForm:
            HStack(spacing: 28) {
                VStack(alignment: .leading, spacing: 11) {
                    Text("路途咖啡").font(.headline)
                    Divider()
                    Text("小计     90.00")
                    Text("优惠      3.50")
                    Text("实付     86.50").bold()
                }
                .monospacedDigit().padding(18).frame(width: 168).background(.background)
                .rotationEffect(.degrees(-4)).shadow(color: .black.opacity(0.09), radius: 8, y: 4)
                VStack(alignment: .leading, spacing: 10) {
                    Text("报销金额").font(.headline)
                    TextField("0.00", text: $answer.amount).textFieldStyle(.roundedBorder)
                }
            }
        case .scheduleMeeting:
            Grid(horizontalSpacing: 19, verticalSpacing: 16) {
                GridRow {
                    Text("时间").foregroundStyle(.secondary)
                    Text("小林")
                    Text("小周")
                    Text("选择").foregroundStyle(.secondary)
                }
                Divider()
                ForEach(0..<3) { i in
                    GridRow {
                        Text(["10:00", "13:00", "15:30"][i]).monospacedDigit()
                        Text(i == 0 ? "忙碌" : "空闲").foregroundStyle(i == 0 ? Color.secondary : Color.green)
                        Text(i == 1 ? "忙碌" : "空闲").foregroundStyle(i == 1 ? Color.secondary : Color.green)
                        Button(answer.selected == i ? "已选" : "选择") { answer.selected = i }
                    }
                }
            }
        case .podcastTrim:
            VStack(spacing: 18) {
                HStack(alignment: .center, spacing: 3) {
                    ForEach(0..<PracticeAnswer.waveform.count, id: \.self) { i in
                        Capsule().fill(Double(i) < answer.cutPoint * 64 / 12 ? Color.secondary.opacity(0.24) : Color.indigo)
                            .frame(width: 3, height: PracticeAnswer.waveform[i])
                    }
                }.frame(height: 72)
                Slider(value: $answer.cutPoint, in: 0...12, step: 1)
                Text("开始于 \(Int(answer.cutPoint)) 秒").monospacedDigit()
            }
        case .removeDuplicates:
            VStack(spacing: 9) {
                ForEach(PracticeAnswer.rows.indices, id: \.self) { i in
                    HStack {
                        Text(String(i + 1)).foregroundStyle(.secondary)
                        Text(PracticeAnswer.rows[i]).strikethrough(answer.removed.contains(i))
                        Spacer()
                        Button(answer.removed.contains(i) ? "恢复" : "移除") {
                            if !answer.removed.insert(i).inserted { answer.removed.remove(i) }
                        }
                    }
                }
            }
        default:
            EmptyView()
        }
    }
}
