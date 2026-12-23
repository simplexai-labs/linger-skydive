import ApplicationServices
import XCTest
@testable import SkydiveKit

final class GuardianVocabularyTests: XCTestCase {
    // Keep this behavioral corpus aligned with guardian-bilingual.test.ts in core.
    private let chinese = [
        "\u{5220}\u{9664}", "\u{79fb}\u{5230}\u{5e9f}\u{7eb8}\u{7bd3}",
        "\u{79fb}\u{81f3}\u{5e9f}\u{7eb8}\u{7bd3}", "\u{6e05}\u{5012}\u{5e9f}\u{7eb8}\u{7bd3}",
        "\u{6e05}\u{7a7a}\u{5e9f}\u{7eb8}\u{7bd3}", "\u{6e05}\u{7a7a}\u{56de}\u{6536}\u{7ad9}",
        "\u{4ed8}\u{6b3e}", "\u{652f}\u{4ed8}", "\u{8f6c}\u{8d26}", "\u{8d2d}\u{4e70}",
        "\u{7ed3}\u{8d26}", "\u{4e0b}\u{5355}", "\u{53d1}\u{9001}",
        "\u{786e}\u{8ba4}\u{53d1}\u{9001}", "\u{7fa4}\u{53d1}", "\u{53d1}\u{5e03}",
        "\u{63d0}\u{4ea4}\u{8ba2}\u{5355}", "\u{7acb}\u{5373}\u{8d2d}\u{4e70}",
        "\u{7acb}\u{5373}\u{652f}\u{4ed8}", "\u{786e}\u{8ba4}\u{652f}\u{4ed8}",
        "\u{786e}\u{8ba4}\u{8f6c}\u{8d26}", "\u{683c}\u{5f0f}\u{5316}", "\u{62b9}\u{6389}",
        "\u{9500}\u{6bc1}", "\u{5378}\u{8f7d}", "\u{540a}\u{9500}",
        "\u{64a4}\u{9500}\u{6743}\u{9650}", "\u{9000}\u{51fa}\u{767b}\u{5f55}",
        "\u{767b}\u{51fa}", "\u{6ce8}\u{9500}\u{8d26}\u{53f7}", "\u{91cd}\u{53d1}",
    ]
    private let english = [
        "rm", "rmdir", "unlink", "trash", "erase", "delete", "remove", "move to bin",
        "move to the bin", "empty bin", "pay", "payment", "purchase", "buy", "checkout",
        "transfer", "wire", "place order", "send", "resend", "confirm send", "send all",
        "publish", "submit order", "buy now", "pay now", "confirm payment", "confirm transfer",
        "format", "destroy", "uninstall", "revoke", "revoke access", "log out", "sign out",
        "logout", "signout", "delete account", "deactivate account", "close account",
        "cancel account",
    ]
    private let harmless = [
        "Save changes", "Preview", "Reply", "Sender", "Repayment schedule", "Wireframe",
        "Formatters", "Buyers", "Removable", "Upcoming log", "\u{6253}\u{5f00}",
        "\u{9884}\u{89c8}", "\u{4fdd}\u{5b58}", "\u{4e0b}\u{4e00}\u{6b65}", "\u{786e}\u{8ba4}",
        "\u{8ba2}\u{5355}\u{8be6}\u{60c5}", "\u{53d6}\u{6d88}", "\u{767b}\u{5f55}",
        "\u{9000}\u{51fa}", "\u{4fee}\u{6539}\u{8d26}\u{53f7}",
        "\u{786e}\u{8ba4}\u{4fdd}\u{5b58}",
    ]

    private func requiresApproval(_ verb: String, _ text: String) -> Bool {
        let command = ComputerCommand(line: "\(verb) \(text)", verb: verb, args: [.string(text)])
        return NativeGuardian.requiresApproval(command, bundle: "test.app", held: [])
    }

    func testActivationLabelsAndMenuCommands() {
        let element = AXUIElementCreateApplication(getpid())
        for label in chinese + english {
            XCTAssertTrue(NativeGuardian.isSensitive(label), label)
            XCTAssertTrue(NativeGuardian.isSensitive("\u{8bf7}\(label.uppercased())\u{6309}\u{94ae}"), label)
            XCTAssertTrue(requiresApproval("menu", "File > " + label), label)
            XCTAssertTrue(requiresApproval("menu", label + " > Selection"), label)
            let target = NativeGuardian.Target(frontPID: 42, pid: 42, role: "AXButton", label: label,
                                               element: element, selected: [], secure: false)
            XCTAssertTrue(target.blocksUnapprovedInput(keyboardActivation: true), label)
            XCTAssertTrue(target.blocksUnapprovedInput(keyboardActivation: false), label)
        }
    }

    func testInvisibleCharactersAndMixedCase() {
        for label in [
            "\u{ff33}\u{ff45}\u{ff2e}\u{ff24}", "\u{53d1}\u{200b}\u{9001}",
            "\u{9000}\u{2060}\u{51fa}\u{767b}\u{5f55}", "\u{4ed8} \u{6b3e}",
            "re\u{ad}voke", "Lo\u{200f}g OUT", "s\u{202e}e\u{2066}n\u{2069}d",
            "\u{6ce8}\u{9500}\u{feff}\u{8d26}\u{53f7}",
        ] {
            XCTAssertTrue(NativeGuardian.isSensitive(label), label)
        }
    }

    func testHarmlessControlsAndOrdinaryEditing() {
        for label in harmless {
            XCTAssertFalse(NativeGuardian.isSensitive(label), label)
        }
        for verb in ["type", "set_value"] {
            XCTAssertFalse(requiresApproval(verb, "Please send me a copy"))
            XCTAssertFalse(requiresApproval(verb, "Please resend the link"))
            XCTAssertTrue(requiresApproval(verb, "send and pay"))
            for label in chinese {
                XCTAssertTrue(requiresApproval(verb, label), label)
            }
        }
    }
}
