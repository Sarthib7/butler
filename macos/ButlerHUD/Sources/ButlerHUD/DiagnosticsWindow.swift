import AppKit
import SwiftUI

@MainActor
final class DiagnosticsWindowController {
  private let window = ButlerUtilityWindow()

  func show(daemon: DaemonManager, client: ButlerClient, restart: @escaping () async -> Void) {
    window.show(title: "Butler Diagnostics & Logs", size: NSSize(width: 640, height: 520)) {
      DiagnosticsView(daemon: daemon, client: client, restart: restart)
    }
  }
}

private struct DiagnosticsStatus: View {
  let daemon: DaemonManager
  let permissions: Set<ButlerPermission>

  var body: some View {
    VStack(alignment: .leading, spacing: 6) {
      Text(daemon.status.label).font(.headline).lineLimit(2)
      HStack {
        ForEach(ButlerPermission.allCases) { permission in
          let granted = permissions.contains(permission)
          Label(permission.rawValue, systemImage: granted ? "checkmark.circle.fill" : "exclamationmark.circle")
            .foregroundStyle(granted ? .green : .orange)
            .accessibilityValue(granted ? "Granted" : "Not granted")
        }
      }
      Text("Node: \(daemon.resolvedNodeVersion ?? "Not resolved") \(daemon.resolvedNodePath ?? "")")
      Text("Workspace: \(daemon.status == .running(external: true) ? "Managed by external engine" : daemon.workspacePath)")
    }
    .font(.callout)
    .textSelection(.enabled)
    .frame(maxWidth: .infinity, alignment: .leading)
    .padding(12)
    .background(.quaternary, in: RoundedRectangle(cornerRadius: 10))
  }
}

private struct DiagnosticsView: View {
  private enum Tab: String, CaseIterable, Identifiable {
    case daemon = "Daemon Log"
    case hud = "HUD Log"
    case tasks = "Recent Tasks"
    var id: Self { self }
  }

  let daemon: DaemonManager
  let client: ButlerClient
  let restart: () async -> Void
  @State private var tab: Tab = .daemon
  @State private var permissions: Set<ButlerPermission> = []
  @State private var output = ""
  @State private var copied = false

  var body: some View {
    VStack(spacing: 12) {
      DiagnosticsStatus(daemon: daemon, permissions: permissions)
      Picker("Diagnostics", selection: $tab) {
        ForEach(Tab.allCases) { tab in Text(tab.rawValue).tag(tab) }
      }
      .pickerStyle(.segmented)
      .labelsHidden()
      ScrollView {
        Text(output)
          .font(.system(.caption, design: .monospaced))
          .textSelection(.enabled)
          .frame(maxWidth: .infinity, alignment: .topLeading)
          .padding(11)
      }
      .background(.quaternary, in: RoundedRectangle(cornerRadius: 10))
      HStack {
        Button("Restart Daemon") { Task { await restart() } }
          .disabled(daemon.status == .starting)
        Button("Open Logs Folder") {
          try? AppLogger.prepareDirectory()
          NSWorkspace.shared.open(AppLogger.logsDirectoryURL)
        }
        Spacer()
        Button(copied ? "Copied!" : "Copy Debug Report", action: copyReport)
      }
    }
    .padding(17)
    .background(.regularMaterial)
    .task(id: tab) {
      let selection = tab
      output = "Loading…"
      while !Task.isCancelled {
        await refresh(selection)
        do { try await Task.sleep(for: .seconds(2)) } catch { return }
      }
    }
    .task(id: copied) {
      if copied {
        do { try await Task.sleep(for: .seconds(2)) } catch { return }
        copied = false
      }
    }
  }

  private func refresh(_ selection: Tab) async {
    permissions = ButlerPermission.grantedPermissions()
    let text: String
    switch selection {
    case .daemon: text = AppLogger.tail(AppLogger.daemonLogURL, maxLines: 180)
    case .hud: text = AppLogger.tail(AppLogger.hudLogURL, maxLines: 180)
    case .tasks:
      do {
        let tasks = try await client.listTasks()
        text = tasks.prefix(15).map { task in
          let prompt = AppLogger.scrubSecrets(task.prompt)
          let result = AppLogger.scrubSecrets(task.error ?? task.finalText ?? task.latestReadback)
          return "[\(task.status)] \(task.id.prefix(8))  \(prompt.prefix(120))\n\(result.prefix(240))"
        }.joined(separator: "\n\n")
      } catch {
        text = "Recent tasks are unavailable. \(AppLogger.scrubSecrets(error.localizedDescription))"
      }
    }
    guard !Task.isCancelled else { return }
    output = text.isEmpty ? (selection == .tasks ? "No tasks yet." : "No log entries yet.") : text
  }

  private func copyReport() {
    let version = Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? "Unknown"
    let granted = ButlerPermission.grantedPermissions()
    let permissions = ButlerPermission.allCases.map {
      "- \($0.rawValue): \(granted.contains($0) ? "Granted" : "Not granted")"
    }.joined(separator: "\n")
    let report = """
      # Butler Debug Report
      - macOS: \(ProcessInfo.processInfo.operatingSystemVersionString)
      - Butler: \(version)
      - Engine: \(daemon.status.label)
      - Node: \(daemon.resolvedNodeVersion ?? "Not resolved") \(daemon.resolvedNodePath ?? "")
      - Runtime: \(daemon.resolvedRuntimePath ?? "Not resolved")
      \(permissions)

      ## Daemon Log
      ```
      \(AppLogger.tail(AppLogger.daemonLogURL, maxLines: 60))
      ```

      ## HUD Log
      ```
      \(AppLogger.tail(AppLogger.hudLogURL, maxLines: 60))
      ```
      """
    let clipboard = NSPasteboard.general
    clipboard.clearContents()
    copied = clipboard.setString(AppLogger.scrubSecrets(report), forType: .string)
  }
}
