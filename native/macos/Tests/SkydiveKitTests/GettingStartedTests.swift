import XCTest
import SwiftUI
@testable import SkydiveKit

final class GettingStartedTests: XCTestCase {
    func testPermissionPromptOnlyInterruptsExplicitDesktopWork() {
        let denied = PermissionsSnapshot(screenRecording: "denied", accessibility: "denied",
            microphone: "not_determined", relaunchRequired: false)
        let viewOnly = PermissionsSnapshot(screenRecording: "granted", accessibility: "denied",
            microphone: "denied", relaunchRequired: false)
        for prompt in ["只告诉我屏幕上的入场码，不要操作。", "Read the code on my screen", "请圈出日期"] {
            XCTAssertTrue(GuidePermissionPrompt.needed(prompt, mode: .drive, permissions: denied))
            XCTAssertFalse(GuidePermissionPrompt.needed(prompt, mode: .drive, permissions: viewOnly))
        }
        for prompt in ["打开权限要怎么做", "上一条你读到的入场码是什么？", "How can I click a button?", "二加二等于几"] {
            XCTAssertFalse(GuidePermissionPrompt.needed(prompt, mode: .drive, permissions: denied))
        }
        XCTAssertTrue(GuidePermissionPrompt.needed("请点击登录", mode: .drive, permissions: viewOnly))
        XCTAssertTrue(GuidePermissionPrompt.needed("打开计算器算 55+55", mode: .drive, permissions: denied))
        XCTAssertTrue(GuidePermissionPrompt.needed("打开计算器", mode: .drive, permissions: viewOnly))
        XCTAssertTrue(GuidePermissionPrompt.needed("Open Calculator", mode: .drive, permissions: viewOnly))
        XCTAssertFalse(GuidePermissionPrompt.needed("Click login", mode: .dryRun, permissions: denied))
    }

    func testGuideOrderAndSkipDestinations() {
        let steps = GuideStep.allCases
        XCTAssertEqual(steps.map(\.rawValue), [
            "welcome", "permissions", "shortcut", "account", "microphone",
            "expenseForm", "scheduleMeeting", "podcastTrim", "removeDuplicates",
            "finish", "openingLauncher", "complete",
        ])
        XCTAssertEqual(steps.filter(\.exercise), [.expenseForm, .scheduleMeeting, .podcastTrim, .removeDuplicates])
        XCTAssertEqual(GuideStep.welcome.previous, .welcome)
        XCTAssertEqual(GuideStep.complete.next, .complete)
        for step in steps.dropLast() { XCTAssertEqual(step.next.previous, step) }
        XCTAssertEqual(GuideStep.microphone.skipTarget, .expenseForm)
        for step in GuideStep.exercises { XCTAssertEqual(step.skipTarget, .finish) }
        for step in steps where !step.exercise && step != .microphone { XCTAssertNil(step.skipTarget) }
    }

    func testAllExercisesRequireAResultInTheLocalDocument() {
        var answer = PracticeAnswer()
        for step in GuideStep.allCases { XCTAssertFalse(answer.correct(for: step)) }
        answer.amount = "90.00"
        XCTAssertFalse(answer.correct(for: .expenseForm))
        answer.amount = "86.50"
        XCTAssertTrue(answer.correct(for: .expenseForm))
        answer.selected = 1
        XCTAssertFalse(answer.correct(for: .scheduleMeeting))
        answer.selected = 2
        XCTAssertTrue(answer.correct(for: .scheduleMeeting))
        answer.cutPoint = 2
        XCTAssertFalse(answer.correct(for: .podcastTrim))
        answer.cutPoint = 3
        XCTAssertTrue(answer.correct(for: .podcastTrim))
        answer.removed = [0, 4]
        XCTAssertFalse(answer.correct(for: .removeDuplicates))
        answer.removed = [2, 4]
        XCTAssertTrue(answer.correct(for: .removeDuplicates))
    }

    @MainActor
    private func makeGuide(_ store: UserDefaults) -> GuideModel {
        GuideModel(status: PermissionsSnapshot(screenRecording: "granted", accessibility: "denied",
            microphone: "not_determined", relaunchRequired: false), shortcut: "Control+Option+Space",
            model: "gpt-6.3-astra", defaults: store)
    }

    @MainActor
    func testLegacyProgressResumesAtTheNextSurvivingExercise() throws {
        let suite = "SkydiveSuite-" + UUID().uuidString
        let store = try XCTUnwrap(UserDefaults(suiteName: suite))
        defer { store.removePersistentDomain(forName: suite) }
        let migrations: [String: GuideStep] = [
            "videoSearch": .expenseForm, "flyerAnnotate": .expenseForm, "readablePoster": .removeDuplicates,
        ]
        for (old, target) in migrations {
            store.set(old, forKey: GuideModel.key)
            XCTAssertEqual(makeGuide(store).step, target)
            XCTAssertEqual(store.string(forKey: GuideModel.key), target.rawValue)
        }
        for step in GuideStep.allCases {
            store.set(step.rawValue, forKey: GuideModel.key)
            XCTAssertEqual(makeGuide(store).step, step)
        }
        store.set("futureStep", forKey: GuideModel.key)
        XCTAssertEqual(makeGuide(store).step, .welcome)
        XCTAssertEqual(store.string(forKey: GuideModel.key), "futureStep")
    }

    @MainActor
    func testGuideReviewPreservesCompletionWithoutReplayingTheFinalLaunch() throws {
        let suite = "SkydiveSuite-" + UUID().uuidString
        let store = try XCTUnwrap(UserDefaults(suiteName: suite))
        defer { store.removePersistentDomain(forName: suite) }
        let guide = makeGuide(store)
        XCTAssertEqual(guide.step, .welcome)
        guide.move(to: .podcastTrim)
        guide.solved = true
        guide.move(to: guide.step.next)
        XCTAssertFalse(guide.solved)
        XCTAssertEqual(makeGuide(store).step, .removeDuplicates)
        var launches = 0
        guide.openLauncher = { launches += 1 }
        guide.move(to: .openingLauncher)
        guide.move(to: guide.step.next)
        guide.move(to: .complete)
        XCTAssertEqual(launches, 1)
        let review = makeGuide(store)
        XCTAssertEqual(review.step, .complete)
        review.openLauncher = { launches += 1 }
        review.reviewIfCompleted()
        XCTAssertEqual(review.step, .welcome)
        review.move(to: .permissions)
        XCTAssertEqual(review.step, .permissions)
        XCTAssertEqual(makeGuide(store).step, .complete)
        XCTAssertEqual(launches, 1)
    }

    @MainActor
    func testVisibleGuideSnapshotsOnDemand() throws {
        guard let dir = ProcessInfo.processInfo.environment["SKYDIVE_SNAPSHOT_DIR"] else { return }
        _ = NSApplication.shared
        let suite = "SkydiveSuite-" + UUID().uuidString
        let store = try XCTUnwrap(UserDefaults(suiteName: suite))
        defer { store.removePersistentDomain(forName: suite) }
        let guide = makeGuide(store)
        let size = NSSize(width: 620, height: 502)
        let frames = GuideStep.allCases.filter { $0 != .complete }
        XCTAssertEqual(frames.count, 11)
        for step in frames {
            guide.move(to: step)
            // The offscreen view lacks the window backing. JPEG otherwise turns dark-mode pages white.
            let view = NSHostingView(rootView: GettingStartedView(model: guide)
                .background(Color(nsColor: .windowBackgroundColor)))
            view.frame = NSRect(origin: .zero, size: size)
            let window = NSWindow(contentRect: view.bounds, styleMask: [.borderless], backing: .buffered, defer: false)
            window.contentView = view
            view.layoutSubtreeIfNeeded()
            XCTAssertEqual(view.fittingSize, size, step.rawValue)
            let bitmap = try XCTUnwrap(view.bitmapImageRepForCachingDisplay(in: view.bounds))
            view.cacheDisplay(in: view.bounds, to: bitmap)
            let jpg = try XCTUnwrap(bitmap.representation(using: .jpeg, properties: [.compressionFactor: 0.94]))
            try jpg.write(to: URL(fileURLWithPath: dir).appendingPathComponent(step.rawValue + ".jpg"))
        }
    }
}
