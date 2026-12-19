import AppKit
import XCTest
@testable import SkydiveKit

final class SettingsActionTests: XCTestCase {
    private func sections(_ status: String = "ready") -> [JSONValue] {
        [.object(["controls": .array([
            .object(["id": .string("stopShortcut"), "label": .string("Stop"), "kind": .string("info"),
                     "value": .string("Command+Shift+Period"), "enabled": .bool(false)]),
            .object(["id": .string("showInputStatusHUD"), "label": .string("Input Status Banners"),
                     "kind": .string("info"), "value": .string("Automatic"), "enabled": .bool(false)]),
            .object(["id": .string("runDryRunCheck"), "label": .string("Run Dry-Run Check"),
                     "kind": .string("action"), "value": .string(status), "enabled": .bool(true)])
        ])])]
    }

    @MainActor
    func testStandaloneCheckRunsOnceAndRespondsOnlyToTheOriginalSession() throws {
        _ = NSApplication.shared
        let owner = ComposerMenu()
        let request = owner.requestSettings(session: "a")
        let menu = try XCTUnwrap(owner.settingsMenu(for: request, session: "a", sections: sections()))
        XCTAssertEqual(menu.items.map(\.isEnabled), [false, false, true])
        XCTAssertTrue(menu.items[0].title.contains("Command+Shift+Period"))
        XCTAssertTrue(menu.items[1].title.contains("Automatic"))
        var updates = [[String]]()
        var check: String?
        owner.updateSetting = { [weak owner] key, value in
            updates.append([key, value])
            check = owner?.requestCheck(session: "a")
        }
        menu.performActionForItem(at: 2)
        XCTAssertEqual(updates, [["runDryRunCheck", "ready"]])
        let id = try XCTUnwrap(check)
        XCTAssertTrue(id.hasPrefix(ComposerMenu.checkPrefix))
        let pending = try XCTUnwrap(owner.settingsMenu(for: owner.requestSettings(session: "a"),
                                                       session: "a", sections: sections()))
        XCTAssertFalse(pending.items[2].isEnabled)
        let success: [String: JSONValue] = ["sections": .array(sections("passed"))]
        XCTAssertNil(owner.finishCheck(for: "refresh", session: "a", response: success))
        XCTAssertEqual(owner.finishCheck(for: id, session: "a", response: success), "Dry-run check passed.")
        XCTAssertNil(owner.finishCheck(for: id, session: "a", response: nil))
        let stale = owner.requestCheck(session: "a")
        XCTAssertNil(owner.finishCheck(for: stale, session: "b", response: success))
        let expired = owner.requestCheck(session: "b")
        XCTAssertEqual(owner.finishCheck(for: expired, session: "b", response: nil), "Dry-run check timed out.")
        XCTAssertNil(owner.finishCheck(for: expired, session: "b", response: success))
        let failed = owner.requestCheck(session: "b")
        XCTAssertEqual(owner.finishCheck(for: failed, session: "b", response: [
            "sections": .array(sections("failed")), "error": .string("internal details")
        ]), "Dry-run check failed.")
    }

    @MainActor
    func testStopShortcutFallbackOnlyWarnsOnVisibleConflictAndResetsOnSuccess() throws {
        _ = NSApplication.shared
        let owner = ComposerMenu()
        XCTAssertNil(owner.updateStopShortcut(available: false, conflict: false, visible: true))
        XCTAssertNil(owner.updateStopShortcut(available: false, conflict: true, visible: false))
        XCTAssertNotNil(owner.updateStopShortcut(available: false, conflict: true, visible: true))
        XCTAssertNil(owner.updateStopShortcut(available: false, conflict: true, visible: true))
        let menu = try XCTUnwrap(owner.settingsMenu(for: owner.requestSettings(session: "a"),
                                                    session: "a", sections: sections()))
        XCTAssertTrue(menu.items[0].title.contains("Press Esc twice"))
        XCTAssertNil(owner.updateStopShortcut(available: true, conflict: false, visible: true))
        XCTAssertNotNil(owner.updateStopShortcut(available: false, conflict: true, visible: true))
    }
}
