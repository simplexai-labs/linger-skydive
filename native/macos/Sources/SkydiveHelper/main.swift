import SkydiveKit
import Foundation

do {
    try ShortcutHelperMain.run()
} catch {
    fputs("SkydiveHelper requires its signed enclosing app.\n", stderr)
    exit(1)
}
