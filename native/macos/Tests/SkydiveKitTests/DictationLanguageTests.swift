import Foundation
import XCTest
@testable import SkydiveKit

final class DictationLanguageTests: XCTestCase {
    func testUsesPreferredMandarinForActiveSimplifiedChineseInput() {
        let selected = DictationLanguage.preferred(input: ["zh-Hans"], languages: ["en-US", "zh-Hans-CN"]) {
            $0 == "zh-CN"
        }
        XCTAssertEqual(selected?.identifier, "zh-CN")
    }

    func testRequiresUnambiguousInputAndLocalLanguageSupport() {
        for input in [[], ["en", "zh-Hans"], ["en"], ["zh-Hant"], ["fr"]] {
            XCTAssertNil(DictationLanguage.preferred(input: input, languages: ["zh-Hans-CN"]) { _ in true })
        }
        XCTAssertNil(DictationLanguage.preferred(input: ["zh-Hans"], languages: ["en-US"]) { _ in true })
        XCTAssertNil(DictationLanguage.preferred(input: ["zh-Hans"], languages: ["zh-Hans-CN"]) { _ in false })
    }
}
