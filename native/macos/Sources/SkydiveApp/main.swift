#if canImport(SkydiveKit)
import SkydiveKit
#endif
import Foundation

if #available(macOS 14.0, *) {
    SkydiveAppMain.run()
} else {
    fputs("error: macOS 14.0 or later is required\n", stderr)
    exit(1)
}
