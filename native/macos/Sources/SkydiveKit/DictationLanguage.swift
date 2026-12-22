import Carbon.HIToolbox
import Foundation
import Speech

/// macOS may use English menus and a Chinese input source. Do not infer
/// the language from the region or a keyboard layout supporting many languages.
enum DictationLanguage {
    static func preferred(input: [String], languages: [String],
                          available: (String) -> Bool) -> Locale? {
        guard input.count == 1,
              let code = input.first?.replacingOccurrences(of: "_", with: "-").lowercased(),
              code == "zh-hans" || code == "zh-cn",
              languages.contains(where: {
                  let lang = $0.replacingOccurrences(of: "_", with: "-").lowercased()
                  return lang == "zh-cn" || lang == "zh-hans" || lang.hasPrefix("zh-hans-")
              }),
              available("zh-CN") else { return nil }
        return Locale(identifier: "zh-CN")
    }

    static func current() -> Locale? {
        guard Thread.isMainThread,
              let source = TISCopyCurrentKeyboardInputSource()?.takeRetainedValue(),
              let value = TISGetInputSourceProperty(source, kTISPropertyInputSourceLanguages),
              let input = Unmanaged<CFArray>.fromOpaque(value).takeUnretainedValue() as? [String]
        else { return nil }
        return preferred(input: input, languages: Locale.preferredLanguages) { id in
            guard let recognizer = SFSpeechRecognizer(locale: Locale(identifier: id)) else { return false }
            return recognizer.locale.language.languageCode?.identifier == "zh" &&
                recognizer.isAvailable && recognizer.supportsOnDeviceRecognition
        }
    }
}
