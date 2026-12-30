import AppKit
import ApplicationServices

/// A display name may identify multiple applications. LaunchServices and a
/// running instance can also describe the same installation.
struct WorkspaceApplication {
    enum ResolutionError: Error { case ambiguous }
    let url: URL
    let bundleID: String
    let pid: pid_t?

    // Reconstruct the requested path without checking its existence again.
    // A removed directory must not silently become a generic Finder launch.
    static func folderCandidate(for name: String) -> URL? {
        let query = name.trimmingCharacters(in: .whitespacesAndNewlines)
        switch query.lowercased() {
        case "home", "~": return FileManager.default.homeDirectoryForCurrentUser
        case "desktop", "downloads", "documents":
            return FileManager.default.homeDirectoryForCurrentUser
                .appendingPathComponent(query.lowercased().capitalized, isDirectory: true)
        default:
            guard query.hasPrefix("/") || query.hasPrefix("~/") else { return nil }
            let folder = URL(fileURLWithPath: (query as NSString).expandingTildeInPath, isDirectory: true)
            return folder.pathExtension.lowercased() == "app" ? nil : folder
        }
    }

    static func systemBundle(for name: String) -> String? {
        let normalized = name.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let key = normalized.hasSuffix(".app") ? String(normalized.dropLast(4)) : normalized
        switch key {
        case "safari", "safari浏览器", "com.apple.safari": return "com.apple.Safari"
        case "访达", "finder", "com.apple.finder": return "com.apple.finder"
        case "终端", "terminal", "com.apple.terminal": return "com.apple.Terminal"
        case "备忘录", "notes", "com.apple.notes": return "com.apple.Notes"
        case "系统设置", "设置", "settings", "system settings", "system preferences", "com.apple.systempreferences":
            return "com.apple.systempreferences"
        case "计算器", "calculator", "com.apple.calculator": return "com.apple.calculator"
        case "日历", "calendar", "com.apple.ical": return "com.apple.iCal"
        case "邮件", "mail", "com.apple.mail": return "com.apple.mail"
        case "音乐", "music", "com.apple.music": return "com.apple.Music"
        case "预览", "preview", "com.apple.preview": return "com.apple.Preview"
        case "活动监视器", "activity monitor", "com.apple.activitymonitor": return "com.apple.ActivityMonitor"
        case "信息", "messages", "com.apple.mobilesms": return "com.apple.MobileSMS"
        case "无边记", "freeform", "画板", "白板", "com.apple.freeform": return "com.apple.freeform"
        case "文本编辑", "textedit", "com.apple.textedit": return "com.apple.TextEdit"
        default: return nil
        }
    }

    static func choose(_ candidates: [Self], requiredBundle: String?) throws -> Self? {
        var match: Self?
        for candidate in candidates where requiredBundle == nil || requiredBundle == candidate.bundleID {
            if let previous = match {
                guard candidate.bundleID == previous.bundleID,
                      WorkspaceOpenVerification.sameFile(candidate.url, previous.url),
                      candidate.pid == nil || previous.pid == nil || previous.pid == candidate.pid
                else { throw ResolutionError.ambiguous }
            }
            if match == nil || candidate.pid != nil { match = candidate }
        }
        return match
    }

    static func resolve(_ query: String) throws -> Self? {
        let workspace = NSWorkspace.shared
        let system = systemBundle(for: query)
        let registered = workspace.urlsForApplications(withBundleIdentifier: system ?? query)
        let required = system ?? (registered.isEmpty ? nil : query)
        var candidates: [Self] = []
        func add(_ url: URL, pid: pid_t? = nil) {
            guard let bundle = Bundle(url: url)?.bundleIdentifier, !bundle.isEmpty else { return }
            candidates.append(Self(url: url, bundleID: bundle, pid: pid))
        }
        for url in registered { add(url) }
        let file = FileManager.default
        let explicit = query.hasPrefix("/") || query.hasPrefix("~/")
        if explicit {
            add(URL(fileURLWithPath: (query as NSString).expandingTildeInPath))
        } else if required == nil {
            let name = query.lowercased().hasSuffix(".app") ? query : query + ".app"
            let roots = ["/Applications", "/System/Applications", "/System/Applications/Utilities",
                         "/System/Library/CoreServices", file.homeDirectoryForCurrentUser.appendingPathComponent("Applications").path]
            for root in roots {
                guard let items = try? file.contentsOfDirectory(atPath: root) else { continue }
                for item in items where item.caseInsensitiveCompare(name) == .orderedSame {
                    add(URL(fileURLWithPath: root).appendingPathComponent(item))
                }
            }
        }
        for app in workspace.runningApplications where !app.isTerminated {
            guard let url = app.bundleURL else { continue }
            let matches: Bool
            if let required {
                matches = app.bundleIdentifier == required
            } else if explicit {
                matches = candidates.first.map { WorkspaceOpenVerification.sameFile($0.url, url) } ?? false
            } else {
                matches = app.localizedName?.caseInsensitiveCompare(query) == .orderedSame ||
                    app.bundleIdentifier?.caseInsensitiveCompare(query) == .orderedSame ||
                    app.executableURL?.lastPathComponent.caseInsensitiveCompare(query) == .orderedSame ||
                    url.lastPathComponent.caseInsensitiveCompare(query) == .orderedSame
            }
            if matches { add(url, pid: app.processIdentifier) }
        }
        return try choose(candidates, requiredBundle: required)
    }
}

/// Keep the requested and observed addresses on device. Only a match and
/// the actual handler/window identifiers belong in a command receipt.
struct WorkspaceOpenVerification {
    let kind: String
    let pid: pid_t
    let bundleID: String
    let windowID: CGWindowID

    init?(target: OpenTargetKind, expectedBundle: String?, pid: pid_t, bundleID: String?,
          windowID: CGWindowID?, applicationURL: URL?, document: URL?) {
        guard pid > 1, let bundleID, !bundleID.isEmpty, expectedBundle == bundleID,
              let windowID, windowID > 0 else { return nil }
        switch target {
        case .app(let requested):
            guard let applicationURL, Self.sameFile(requested, applicationURL) else { return nil }
            kind = "app"
        case .webURL(let requested):
            guard let document, Self.samePage(requested, document) else { return nil }
            kind = "url"
        case .folder(let requested):
            guard bundleID == "com.apple.finder", let document, Self.sameFile(requested, document) else { return nil }
            kind = "app"
        }
        self.pid = pid
        self.bundleID = bundleID
        self.windowID = windowID
    }

    static func sameFile(_ a: URL, _ b: URL) -> Bool {
        a.isFileURL && b.isFileURL &&
            a.standardizedFileURL.resolvingSymlinksInPath().path == b.standardizedFileURL.resolvingSymlinksInPath().path
    }

    static func samePage(_ a: URL, _ b: URL) -> Bool {
        guard let lhs = URLComponents(url: a, resolvingAgainstBaseURL: false),
              let rhs = URLComponents(url: b, resolvingAgainstBaseURL: false),
              let scheme = lhs.scheme?.lowercased(), ["http", "https"].contains(scheme),
              scheme == rhs.scheme?.lowercased(), let host = lhs.host?.lowercased(), !host.isEmpty,
              host == rhs.host?.lowercased(), lhs.user == nil, rhs.user == nil,
              lhs.password == nil, rhs.password == nil else { return false }
        func path(_ parts: URLComponents) -> String { parts.percentEncodedPath.isEmpty ? "/" : parts.percentEncodedPath }
        return lhs.port == rhs.port && path(lhs) == path(rhs) &&
            lhs.percentEncodedQuery == rhs.percentEncodedQuery && lhs.percentEncodedFragment == rhs.percentEncodedFragment
    }

    enum DocumentNode<Node> {
        case children([Node])
        case page(URL)
    }

    /// Stop at the first web area in each branch. An iframe, a matching
    /// link, or one page among several visible pages proves nothing.
    static func topLevelPage<Node: Hashable>(in root: Node, read: (Node) -> DocumentNode<Node>?) -> URL? {
        var queue = [root], seen = Set<Node>()
        var result: URL?
        while let node = queue.popLast() {
            guard seen.insert(node).inserted, seen.count <= 160, let item = read(node) else { return nil }
            switch item {
            case .children(let children):
                guard children.count <= 160 - seen.count - queue.count else { return nil }
                queue.append(contentsOf: children)
            case .page(let address):
                guard result == nil else { return nil }
                result = address
            }
        }
        return result
    }
}
