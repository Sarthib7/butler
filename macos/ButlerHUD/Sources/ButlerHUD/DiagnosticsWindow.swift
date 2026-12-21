import AppKit
import SwiftUI

@MainActor
final class DiagnosticsWindowController {
  private let window = ButlerUtilityWindow()

  func show(settings: AppSettings, daemon: DaemonManager, client: ButlerClient, restart: @escaping () async -> Void) {
    window.show(title: "Butler Diagnostics & Logs", size: NSSize(width: 620, height: 470)) {
      DiagnosticsView(settings: settings, daemon: daemon, client: client, restart: restart)
    }
  }
}

private struct DiagnosticsMetric: View {
  let title: String
  let icon: String
  let value: String
  let detail: String
  let color: Color

  var body: some View {
    GlassCard(inset: 11) {
      VStack(alignment: .leading, spacing: 5) {
        Label(title, systemImage: icon).font(.system(size: 10, weight: .semibold))
          .foregroundStyle(ButlerGlass.muted)
        Text(value).font(.system(size: 13, weight: .semibold)).foregroundStyle(color).lineLimit(1)
        Text(detail).font(.system(size: 10, design: .monospaced)).foregroundStyle(ButlerGlass.muted)
          .lineLimit(1).truncationMode(.middle)
      }
      .help(detail)
      .textSelection(.enabled)
    }
  }
}

private struct DiagnosticsStatus: View {
  let status: DaemonManager.Status
  let permissions: Set<ButlerPermission>
  let provider: String
  let model: String
  let runtimeVersion: String
  let runtimePath: String

  private var engine: (value: String, detail: String, color: Color) {
    switch status {
    case .running(let external): ("Connected", external ? "External engine" : "Local engine", ButlerGlass.emerald)
    case .starting: ("Starting", "Waiting for health", ButlerGlass.cyan)
    case .stopped: ("Stopped", "Engine is offline", ButlerGlass.amber)
    case .error(let message): ("Engine error", message, ButlerGlass.rose)
    }
  }

  var body: some View {
    let missing = ButlerPermission.allCases.filter { !permissions.contains($0) }
    HStack(spacing: 8) {
      DiagnosticsMetric(title: "Engine", icon: "bolt", value: engine.value, detail: engine.detail, color: engine.color)
      DiagnosticsMetric(title: "Permissions", icon: "lock.shield", value: "\(permissions.count) of \(ButlerPermission.allCases.count) granted",
                        detail: missing.isEmpty ? "All enabled" : missing.map(\.rawValue).joined(separator: ", "),
                        color: missing.isEmpty ? ButlerGlass.emerald : ButlerGlass.amber)
      DiagnosticsMetric(title: "Provider / Model", icon: "cpu", value: provider, detail: model, color: ButlerGlass.violet)
      DiagnosticsMetric(title: "Runtime", icon: "terminal", value: runtimeVersion, detail: runtimePath, color: ButlerGlass.cyan)
    }
  }
}

private struct DiagnosticsView: View {
  private enum Tab: String, CaseIterable, Identifiable {
    case daemon = "Daemon Log"
    case hud = "HUD Log"
    case tasks = "Recent Tasks"
    var id: Self { self }
  }

  let settings: AppSettings
  let daemon: DaemonManager
  let client: ButlerClient
  let restart: () async -> Void
  @State private var tab: Tab = .daemon
  @State private var permissions: Set<ButlerPermission> = []
  @State private var output = ""
  @State private var copied = false
  @State private var folderError = false

  private var external: Bool { daemon.status == .running(external: true) }
  private var provider: String {
    external ? "External" : (daemon.runningProvider?.provider ?? settings.provider).displayName
  }
  private var model: String {
    if external { return "Managed externally" }
    let value = daemon.runningProvider?.model ?? settings.effectiveModel
    return value.isEmpty ? "Not configured" : AppLogger.scrubSecrets(value)
  }

  var body: some View {
    VStack(alignment: .leading, spacing: 11) {
      HStack(spacing: 12) {
        ButlerBrandBadge(size: 34)
        VStack(alignment: .leading, spacing: 4) {
          Text("Diagnostics").font(.system(size: 19, weight: .semibold))
          Text("Inspect Butler’s engine, permissions, and recent activity.")
            .font(.system(size: 12)).foregroundStyle(ButlerGlass.muted)
        }
      }
      DiagnosticsStatus(status: daemon.status, permissions: permissions, provider: provider, model: model,
                        runtimeVersion: external ? "External" : daemon.resolvedNodeVersion.map { "Node \($0)" } ?? "Not resolved",
                        runtimePath: external ? "Managed externally" : daemon.resolvedNodePath ?? "Node path unavailable")
      GlassSegments(values: Tab.allCases, selection: $tab, title: \.rawValue)
        .accessibilityLabel("Diagnostics tab")
      VStack(spacing: 0) {
        HStack {
          Label(tab.rawValue, systemImage: tab == .tasks ? "list.bullet.rectangle" : "terminal")
          Spacer()
          Label("Live", systemImage: "circle.fill").foregroundStyle(ButlerGlass.emerald)
        }
        .font(.system(size: 10, weight: .semibold, design: .monospaced))
        .foregroundStyle(ButlerGlass.muted)
        .padding(.horizontal, 12)
        .padding(.vertical, 9)
        Divider().overlay(ButlerGlass.border)
        ScrollView {
          Text(verbatim: output)
            .font(.system(size: 11, design: .monospaced))
            .foregroundStyle(.white.opacity(0.86))
            .textSelection(.enabled)
            .frame(maxWidth: .infinity, alignment: .topLeading)
            .padding(12)
        }
        .id(tab)
      }
      .background(ButlerGlass.inset, in: RoundedRectangle(cornerRadius: 12))
      .overlay { RoundedRectangle(cornerRadius: 12).strokeBorder(ButlerGlass.border, lineWidth: 1).allowsHitTesting(false) }
      HStack {
        Button("Restart Engine", systemImage: "arrow.clockwise") { Task { await restart() } }
          .disabled(daemon.status == .starting || external)
          .help(external ? "The external engine cannot be restarted here." : "Restart the local Butler engine.")
        Button("Open Logs Folder") {
          do {
            try AppLogger.prepareDirectory()
            folderError = !NSWorkspace.shared.open(AppLogger.logsDirectoryURL)
          } catch {
            folderError = true
          }
        }
        Spacer()
        Button(copied ? "Copied" : "Copy Debug Report", systemImage: copied ? "checkmark" : "doc.on.doc",
               action: copyReport)
      }
      .buttonStyle(GlassButtonStyle())
    }
    .padding(.horizontal, 20)
    .padding(.vertical, 16)
    .background { GlassBackdrop() }
    .alert("Could not open the logs folder", isPresented: $folderError) { Button("OK", role: .cancel) {} }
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
    case .daemon:
      text = await Task.detached(priority: .utility) { AppLogger.tail(AppLogger.daemonLogURL, maxLines: 180) }.value
    case .hud:
      text = await Task.detached(priority: .utility) { AppLogger.tail(AppLogger.hudLogURL, maxLines: 180) }.value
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
      - Provider: \(provider)
      - Model: \(model)
      - Node: \(daemon.resolvedNodeVersion ?? "Not resolved") \(daemon.resolvedNodePath ?? "")
      - Runtime: \(daemon.resolvedRuntimePath ?? "Not resolved")
      - Workspace: \(external ? "Managed externally" : daemon.workspacePath)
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
