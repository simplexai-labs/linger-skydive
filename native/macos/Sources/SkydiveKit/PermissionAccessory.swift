import AppKit
import SwiftUI

/// Track only System Settings' public window bounds. No credential sheets or screen buffers are read.
enum PermissionPlacement {
    static func nextToPane(_ pane: CGRect, in visible: CGRect, size: CGSize) -> CGRect {
        let gap: CGFloat = 12
        let left = pane.minX - size.width - gap
        let right = pane.maxX + gap
        let x = right + size.width <= visible.maxX ? right : max(visible.minX, left)
        let y = min(visible.maxY - size.height, max(visible.minY, pane.maxY - size.height - 52))
        return CGRect(origin: CGPoint(x: x, y: y), size: size)
    }

    static func paneFrame() -> CGRect? {
        guard let active = NSWorkspace.shared.frontmostApplication,
              active.bundleIdentifier == "com.apple.systempreferences",
              let primary = NSScreen.screens.first,
              let windows = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements],
                                                         kCGNullWindowID) as? [[String: Any]] else { return nil }
        for window in windows {
            guard (window[kCGWindowOwnerPID as String] as? NSNumber)?.int32Value == active.processIdentifier,
                  (window[kCGWindowLayer as String] as? Int) == 0,
                  let bounds = window[kCGWindowBounds as String] as? [String: Any],
                  let frame = CGRect(dictionaryRepresentation: bounds as CFDictionary),
                  frame.width >= 500, frame.height >= 380 else { continue }
            return CGRect(x: frame.minX, y: primary.frame.maxY - frame.maxY, width: frame.width, height: frame.height)
        }
        return nil
    }
}

private struct PermissionAccessoryView: View {
    let name: String
    let appURL: URL
    let pointLeft: Bool
    let back: () -> Void
    var body: some View {
        VStack(spacing: 13) {
            Text(name).font(.headline)
            HStack {
                Image(systemName: "arrow.left").opacity(pointLeft ? 1 : 0)
                Image(nsImage: NSWorkspace.shared.icon(forFile: appURL.path))
                    .resizable().frame(width: 62, height: 62)
                    .onDrag { NSItemProvider(object: appURL as NSURL) }
                    .accessibilityLabel(appURL.lastPathComponent)
                Image(systemName: "arrow.right").opacity(pointLeft ? 0 : 1)
            }.foregroundStyle(.tint)
            Text("\u{6253}\u{5F00} \(appURL.deletingPathExtension().lastPathComponent) \u{7684}\u{5F00}\u{5173}。")
                .font(.subheadline).multilineTextAlignment(.center)
            Text("\u{82E5}\u{5217}\u{8868}\u{91CC}\u{6CA1}\u{6709}\u{5E94}\u{7528}，\u{8BF7}\u{5C06}\u{56FE}\u{6807}\u{62D6}\u{8FDB}\u{5217}\u{8868}。")
                .font(.caption).multilineTextAlignment(.center).foregroundStyle(.secondary)
            Button("\u{8FD4}\u{56DE} Skydive", action: back)
        }
        .padding(18).frame(width: 226, height: 246)
        .background(.regularMaterial, in: RoundedRectangle(cornerRadius: 22))
    }
}

@MainActor
final class PermissionAccessory {
    private var panel: NSPanel?
    private var pointLeft: Bool?
    private var kind: SkydivePermissionKind?
    var back: () -> Void = {}

    func watch(_ target: SkydivePermissionKind) {
        close()
        guard target != .microphone else { return }
        kind = target
    }

    func refresh(_ state: PermissionsSnapshot) {
        guard let kind else { return }
        if (kind == .accessibility ? state.accessibility : state.screenRecording) == "granted" {
            close()
            back()
            return
        }
        guard let pane = PermissionPlacement.paneFrame(),
              let visible = NSScreen.screens.max(by: {
                $0.frame.intersection(pane).width < $1.frame.intersection(pane).width
              })?.visibleFrame else { panel?.orderOut(nil); return }
        let target = PermissionPlacement.nextToPane(pane, in: visible.insetBy(dx: 8, dy: 8),
                                                    size: CGSize(width: 226, height: 246))
        let window = panel ?? NSPanel(contentRect: target, styleMask: [.borderless, .nonactivatingPanel],
                                      backing: .buffered, defer: false)
        if panel == nil {
            window.level = .floating
            window.backgroundColor = .clear
            window.isOpaque = false
            window.hasShadow = true
            window.hidesOnDeactivate = false
            window.isReleasedWhenClosed = false
            window.collectionBehavior = [.moveToActiveSpace, .fullScreenAuxiliary]
            panel = window
        }
        let left = pane.midX < target.midX
        if left != pointLeft {
            pointLeft = left
            let app = ShortcutIdentity.host(of: Bundle.main.bundleURL) ?? Bundle.main.bundleURL
            window.contentView = NSHostingView(rootView:
                PermissionAccessoryView(name: kind == .accessibility ? "\u{8F85}\u{52A9}\u{529F}\u{80FD}" : "\u{5C4F}\u{5E55}\u{5F55}\u{5236}",
                    appURL: app, pointLeft: left) { [weak self] in self?.close(); self?.back() })
        }
        if window.frame != target {
            window.setFrame(target, display: true, animate: !NSWorkspace.shared.accessibilityDisplayShouldReduceMotion)
        }
        if !window.isVisible { window.orderFrontRegardless() }
    }

    func close() {
        panel?.orderOut(nil)
        panel = nil
        pointLeft = nil
        kind = nil
    }
}

@MainActor
final class GettingStartedController: NSObject, NSWindowDelegate {
    private let permissions: PermissionsManager
    private let accessory = PermissionAccessory()
    private var window: NSWindow?
    private var poll: Timer?
    private(set) var model: GuideModel?
    var onOpen: () -> Void = {}
    var onStatus: () -> Void = {}
    var onSettings: () -> Void = {}
    var onRelaunch: () -> Void = {}

    init(permissions: PermissionsManager) {
        self.permissions = permissions
    }

    func show(shortcut: String, modelName: String, automatic: Bool, permissionsOnly: Bool = false) {
        if automatic && UserDefaults.standard.string(forKey: GuideModel.key) == GuideStep.complete.rawValue { return }
        if let existingModel = model, existingModel.permissionsOnly != permissionsOnly {
            window?.close()
        }
        if window == nil {
            let model = GuideModel(
                status: permissions.currentStatus(),
                shortcut: shortcut,
                model: modelName,
                permissionsOnly: permissionsOnly
            )
            model.openSettings = { [weak self] in self?.onSettings() }
            model.grant = { [weak self] in self?.prompt($0) }
            model.openLauncher = { [weak self] in self?.finish() }
            model.dismiss = { [weak self] reopen in self?.closeModal(reopenLauncher: reopen) }
            model.relaunch = { [weak self] in self?.onRelaunch() }
            accessory.back = { [weak self] in self?.present() }
            self.model = model
            let view = NSHostingView(rootView: GettingStartedView(model: model))
            let initialRect = permissionsOnly
                ? NSRect(x: 0, y: 0, width: 420, height: 258)
                : NSRect(x: 0, y: 0, width: 620, height: 502)
            let window = NSWindow(
                contentRect: initialRect,
                styleMask: [.titled, .closable, .fullSizeContentView],
                backing: .buffered,
                defer: false
            )
            window.title = "Skydive"
            window.titleVisibility = .hidden
            window.titlebarAppearsTransparent = true
            window.isMovableByWindowBackground = true
            window.isReleasedWhenClosed = false
            // Always float above Linger / foreground apps so background LSUIElement
            // permission prompts are never hidden underneath the host window.
            window.level = .floating
            window.collectionBehavior = [.moveToActiveSpace, .fullScreenAuxiliary]
            window.delegate = self
            window.contentView = view
            window.center()
            self.window = window
            poll = Timer.scheduledTimer(withTimeInterval: 0.7, repeats: true) { [weak self] _ in
                DispatchQueue.main.async { self?.refresh() }
            }
        }
        present()
    }

    func finishFromShortcut() -> Bool {
        guard window?.isVisible == true, model?.step == .openingLauncher else { return false }
        model?.move(to: .complete)
        return true
    }

    private func prompt(_ permission: SkydivePermissionKind) {
        // Hide the floating modal before opening System Settings so it never
        // covers the Privacy & Security toggle list.
        if permission != .microphone {
            window?.orderOut(nil)
        }
        accessory.watch(permission)
        permissions.handlePrompt(permission: permission, action: .prompt) { [weak self] _ in
            DispatchQueue.main.async { self?.refresh() }
        }
    }

    func watchPermission(_ permission: SkydivePermissionKind) {
        if permission != .microphone {
            window?.orderOut(nil)
        }
        accessory.watch(permission)
        refresh()
    }
    private func refresh() {
        guard let model else { return }
        let status = permissions.currentStatus()
        if model.status != status {
            model.status = status
            onStatus()
        }
        if NSWorkspace.shared.frontmostApplication?.bundleIdentifier == "com.apple.systempreferences",
           window?.isVisible == true {
            window?.orderOut(nil)
        }
        accessory.refresh(status)
    }
    private func present() {
        NSApplication.shared.activate(ignoringOtherApps: true)
        window?.orderFrontRegardless()
        window?.makeKeyAndOrderFront(nil)
    }
    private func closeModal(reopenLauncher: Bool) {
        window?.close()
        if reopenLauncher { onOpen() }
    }
    private func finish() {
        closeModal(reopenLauncher: true)
    }
    func windowWillClose(_ notification: Notification) {
        poll?.invalidate()
        poll = nil
        accessory.close()
        model = nil
        window = nil
    }
}
