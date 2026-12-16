import AppKit
import AVFoundation
import Speech
import SwiftUI

enum ButlerPermission: String, CaseIterable, Identifiable {
  case accessibility = "Accessibility"
  case microphone = "Microphone"
  case speech = "Speech Recognition"

  var id: Self { self }

  var icon: String {
    switch self {
    case .accessibility: "cursorarrow.rays"
    case .microphone: "mic"
    case .speech: "waveform"
    }
  }

  var detail: String {
    switch self {
    case .accessibility: "Control apps & cursor"
    case .microphone: "Listen while you speak"
    case .speech: "On-device voice to text when available"
    }
  }

  @MainActor var granted: Bool {
    switch self {
    case .accessibility: return AXIsProcessTrusted()
    case .microphone: return AVCaptureDevice.authorizationStatus(for: .audio) == .authorized
    case .speech: return SFSpeechRecognizer.authorizationStatus() == .authorized
    }
  }

  @MainActor func request() async {
    let pane: String
    switch self {
    case .accessibility:
      if AXIsProcessTrustedWithOptions(["AXTrustedCheckOptionPrompt": true] as CFDictionary) { return }
      pane = "Privacy_Accessibility"
    case .microphone:
      if await AVCaptureDevice.requestAccess(for: .audio) { return }
      pane = "Privacy_Microphone"
    case .speech:
      let authorized = await withCheckedContinuation { continuation in
        SFSpeechRecognizer.requestAuthorization { status in
          continuation.resume(returning: status == .authorized)
        }
      }
      if authorized { return }
      pane = "Privacy_SpeechRecognition"
    }
    if let url = URL(string: "x-apple.systempreferences:com.apple.preference.security?\(pane)") {
      NSWorkspace.shared.open(url)
    }
  }

  @MainActor static func grantedPermissions() -> Set<ButlerPermission> {
    Set(allCases.filter(\.granted))
  }
}

@MainActor
final class ButlerUtilityWindow: NSObject, NSWindowDelegate {
  private var window: NSWindow?

  func show(title: String, size: NSSize, @ViewBuilder content: () -> some View) {
    if let window {
      NSApp.activate()
      window.makeKeyAndOrderFront(nil)
      return
    }
    let window = NSWindow(contentRect: NSRect(origin: .zero, size: size),
                          styleMask: [.titled, .closable, .fullSizeContentView, .resizable],
                          backing: .buffered, defer: false)
    window.title = title
    window.titlebarAppearsTransparent = true
    window.titleVisibility = .hidden
    window.isMovableByWindowBackground = true
    window.backgroundColor = NSColor(calibratedRed: 0.043, green: 0.051, blue: 0.082, alpha: 1)
    window.isReleasedWhenClosed = false
    window.appearance = NSAppearance(named: .darkAqua)
    window.contentViewController = NSHostingController(rootView: content())
    window.setContentSize(size)
    window.contentMinSize = size
    window.center()
    window.delegate = self
    self.window = window
    NSApp.activate()
    window.makeKeyAndOrderFront(nil)
  }

  func close() { window?.close() }

  func windowWillClose(_ notification: Notification) {
    window?.contentViewController = nil
    window = nil
  }
}

@MainActor
final class OnboardingWindowController {
  private let window = ButlerUtilityWindow()

  func show(settings: AppSettings, daemon: DaemonManager, permissionsChanged: @escaping () -> Void,
            openDiagnostics: @escaping () -> Void) {
    window.show(title: "Butler Setup", size: NSSize(width: 520, height: 620)) {
      OnboardingForm(settings: settings, daemon: daemon, permissionsChanged: permissionsChanged,
                     openDiagnostics: openDiagnostics, close: { [weak self] in self?.window.close() })
    }
  }
}

private struct SetupHeader: View {
  let status: DaemonManager.Status

  var body: some View {
    HStack(spacing: 14) {
      ZStack {
        Circle()
          .fill(ButlerGlass.accent.opacity(0.10))
          .overlay { Circle().strokeBorder(ButlerGlass.accent.opacity(0.72), lineWidth: 1) }
        Circle().strokeBorder(ButlerGlass.accent.opacity(0.27), lineWidth: 1).padding(4)
        Image(systemName: "waveform")
          .font(.system(size: 21, weight: .semibold))
          .foregroundStyle(ButlerGlass.accent)
      }
      .frame(width: 47, height: 47)
      .shadow(color: ButlerGlass.cyan.opacity(0.4), radius: 13)
      .accessibilityHidden(true)
      VStack(alignment: .leading, spacing: 4) {
        Text("Butler").font(.system(size: 24, weight: .semibold))
        Text("Local voice computer-use for macOS").font(.system(size: 12)).foregroundStyle(ButlerGlass.muted)
      }
      Spacer(minLength: 8)
      switch status {
      case .running(let external):
        GlassPill(title: "Connected", color: ButlerGlass.emerald)
          .help(external ? "Connected to an external engine. Setup changes apply to the local engine." : "Local engine is connected.")
      case .starting: GlassPill(title: "Starting", color: ButlerGlass.cyan)
      case .stopped, .error: GlassPill(title: "Setup", color: ButlerGlass.amber)
      }
    }
  }
}

private struct SetupPermissions: View {
  let granted: Set<ButlerPermission>
  let refresh: () -> Void

  var body: some View {
    GlassCard {
      VStack(alignment: .leading, spacing: 8) {
        Label("Permissions", systemImage: "lock.shield").font(.system(size: 13, weight: .semibold))
        ForEach(ButlerPermission.allCases) { permission in
          HStack(spacing: 10) {
            Image(systemName: permission.icon)
              .font(.system(size: 13, weight: .semibold))
              .foregroundStyle(ButlerGlass.cyan)
              .frame(width: 30, height: 30)
              .background(ButlerGlass.cyan.opacity(0.09), in: RoundedRectangle(cornerRadius: 8))
              .accessibilityHidden(true)
            VStack(alignment: .leading, spacing: 3) {
              Text(permission.rawValue).font(.system(size: 12, weight: .semibold))
              Text(permission.detail).font(.system(size: 11)).foregroundStyle(ButlerGlass.muted)
            }
            Spacer()
            if granted.contains(permission) {
              GlassPill(title: "Granted", color: ButlerGlass.emerald, icon: "checkmark")
            } else {
              Button("Grant") {
                Task {
                  await permission.request()
                  refresh()
                }
              }
              .buttonStyle(GlassButtonStyle())
              .accessibilityLabel("Grant \(permission.rawValue)")
            }
          }
        }
      }
    }
  }
}

private struct RecessedField<Content: View>: View {
  let icon: String
  @ViewBuilder let content: Content

  var body: some View {
    HStack(spacing: 8) {
      Image(systemName: icon)
        .font(.system(size: 12))
        .foregroundStyle(ButlerGlass.violet)
        .frame(width: 15)
        .accessibilityHidden(true)
      content
        .font(.system(size: 12))
        .textFieldStyle(.plain)
    }
    .padding(.horizontal, 10)
    .frame(minHeight: 34)
    .background(ButlerGlass.inset, in: RoundedRectangle(cornerRadius: 9))
    .overlay { RoundedRectangle(cornerRadius: 9).strokeBorder(ButlerGlass.border, lineWidth: 1).allowsHitTesting(false) }
  }
}

private struct RecommendedModel: View {
  let provider: ButlerProvider
  @Binding var model: String
  @State private var expanded = false
  @Environment(\.accessibilityReduceMotion) private var reduceMotion

  var body: some View {
    let selected = model.isEmpty ? provider.defaultModel : model
    VStack(alignment: .leading, spacing: 8) {
      HStack(spacing: 5) {
        Text("Model:").foregroundStyle(ButlerGlass.muted)
        Text(selected).font(.system(.caption, design: .monospaced)).lineLimit(1)
        if selected == provider.defaultModel {
          Text("(recommended)").foregroundStyle(ButlerGlass.muted)
        }
        Spacer()
        Button {
          withAnimation(reduceMotion ? nil : .easeInOut(duration: 0.18)) { expanded.toggle() }
        } label: {
          Label(expanded ? "Hide" : "Change", systemImage: expanded ? "chevron.up" : "chevron.down")
            .foregroundStyle(ButlerGlass.cyan)
        }
        .buttonStyle(.plain)
        .accessibilityLabel("Customize model")
        .accessibilityValue(expanded ? "Expanded" : "Collapsed")
      }
      if expanded {
        HStack(spacing: 6) {
          ForEach(provider.recommendedModels, id: \.self) { name in
            Button {
              model = name
            } label: {
              GlassPill(title: name, color: selected == name ? ButlerGlass.cyan : ButlerGlass.muted,
                        icon: selected == name ? "checkmark" : "circle.fill")
            }
            .buttonStyle(.plain)
            .accessibilityAddTraits(selected == name ? .isSelected : [])
          }
        }
        RecessedField(icon: "cpu") {
          TextField("Any model ID…", text: $model).accessibilityLabel("Model ID")
        }
      }
    }
    .font(.system(size: 11))
  }
}

private struct SetupProvider: View {
  @Binding var provider: ButlerProvider
  @Binding var key: String
  @Binding var model: String
  @Binding var endpoint: String
  let saved: Bool
  let clearKey: () -> Void
  @State private var showKey = false

  var body: some View {
    GlassCard {
      VStack(alignment: .leading, spacing: 10) {
        Label("API Access", systemImage: "key.horizontal").font(.system(size: 13, weight: .semibold))
        GlassSegments(values: ButlerProvider.allCases, selection: $provider, title: \.displayName)
          .accessibilityLabel("Provider")
        if provider == .custom {
          VStack(alignment: .leading, spacing: 5) {
            Text("Endpoint URL").foregroundStyle(ButlerGlass.muted)
            RecessedField(icon: "link") {
              TextField("https://openrouter.ai/api/v1", text: $endpoint)
                .accessibilityLabel("Endpoint URL")
            }
            Text("Local example: http://127.0.0.1:11434/v1")
              .font(.system(size: 10, design: .monospaced)).foregroundStyle(ButlerGlass.muted)
          }
          VStack(alignment: .leading, spacing: 5) {
            Text("Model ID").foregroundStyle(ButlerGlass.muted)
            RecessedField(icon: "cpu") {
              TextField("e.g. openai/gpt-4.1 or llama3.3", text: $model)
                .accessibilityLabel("Model ID")
            }
          }
        }
        RecessedField(icon: "key") {
          let hint = provider.requiresAPIKey(at: endpoint) ? "Paste API key" : "API key (optional for this endpoint)"
          Group {
            if showKey { TextField(hint, text: $key) }
            else { SecureField(hint, text: $key) }
          }
          .accessibilityLabel("API key")
          .privacySensitive()
          Button("Paste") {
            if let pasted = NSPasteboard.general.string(forType: .string)?.trimmingCharacters(in: .whitespacesAndNewlines),
               !pasted.isEmpty {
              key = pasted
            }
          }
          .font(.system(size: 11, weight: .semibold))
          .foregroundStyle(ButlerGlass.cyan)
          .buttonStyle(.plain)
          .accessibilityLabel("Paste API key from clipboard")
          Button {
            showKey.toggle()
          } label: {
            Image(systemName: showKey ? "eye.slash" : "eye")
              .foregroundStyle(ButlerGlass.muted)
          }
          .buttonStyle(.plain)
          .disabled(key.isEmpty)
          .accessibilityLabel(showKey ? "Hide API key" : "Show API key")
        }
        if saved {
          HStack {
            GlassPill(title: "Saved in Keychain", color: ButlerGlass.emerald, icon: "lock.fill")
            Spacer()
            Button("Clear", action: clearKey).buttonStyle(GlassButtonStyle())
          }
        }
        if provider != .custom {
          RecommendedModel(provider: provider, model: $model)
        }
      }
      .font(.system(size: 11, weight: .medium))
    }
    .onChange(of: provider) { showKey = false }
    .onChange(of: key) { if key.isEmpty { showKey = false } }
  }
}

private struct SetupFooter: View {
  let error: String?
  let started: Bool
  let ready: Bool
  let starting: Bool
  let canSave: Bool
  let openDiagnostics: () -> Void
  let startOrClose: () -> Void

  var body: some View {
    VStack(spacing: 9) {
      if let error {
        Label(error, systemImage: "exclamationmark.circle.fill")
          .font(.system(size: 12))
          .foregroundStyle(ButlerGlass.rose)
          .lineLimit(3)
          .frame(maxWidth: .infinity, alignment: .leading)
          .padding(10)
          .background(ButlerGlass.rose.opacity(0.11), in: RoundedRectangle(cornerRadius: 10))
      } else if started && !ready {
        Text("Engine running. Grant Accessibility to use Fn + Command.")
          .font(.system(size: 11)).foregroundStyle(ButlerGlass.amber)
      }
      Button(action: startOrClose) {
        Text(ready ? "Ready · Press Fn + Command" : started ? "Done" : starting ? "Starting…" : "Save & Start Butler")
          .frame(maxWidth: .infinity)
      }
      .buttonStyle(GlassButtonStyle(primary: true))
      .keyboardShortcut(.defaultAction)
      .disabled(starting || (!started && !canSave))
      Button("Diagnostics", action: openDiagnostics)
        .buttonStyle(.plain)
        .font(.system(size: 11, weight: .medium))
        .foregroundStyle(ButlerGlass.muted)
    }
  }
}

private struct OnboardingForm: View {
  let settings: AppSettings
  let daemon: DaemonManager
  let permissionsChanged: () -> Void
  let openDiagnostics: () -> Void
  let close: () -> Void
  @State private var provider: ButlerProvider
  @State private var models: [ButlerProvider: String]
  @State private var endpoint: String
  @State private var key = ""
  @State private var saved = false
  @State private var granted: Set<ButlerPermission> = []
  @State private var error: String?
  @State private var started = false
  @State private var confirmClear = false

  init(settings: AppSettings, daemon: DaemonManager, permissionsChanged: @escaping () -> Void,
       openDiagnostics: @escaping () -> Void, close: @escaping () -> Void) {
    self.settings = settings
    self.daemon = daemon
    self.permissionsChanged = permissionsChanged
    self.openDiagnostics = openDiagnostics
    self.close = close
    _provider = State(initialValue: settings.provider)
    _models = State(initialValue: [settings.provider: settings.model])
    _endpoint = State(initialValue: settings.customBaseURL)
  }

  private var credentialScope: String {
    provider == .custom ? "custom:\(CustomEndpoint(endpoint)?.origin ?? "")" : provider.rawValue
  }

  var body: some View {
    let running = started && (daemon.status == .running(external: false) || daemon.status == .running(external: true))
    let model = Binding(get: { models[provider] ?? "" }, set: { models[provider] = $0 })
    VStack(spacing: 13) {
      SetupHeader(status: daemon.status).padding(.horizontal, 24)
      ScrollView {
        VStack(spacing: 11) {
          SetupProvider(provider: $provider, key: $key, model: model, endpoint: $endpoint, saved: saved,
                        clearKey: { confirmClear = true })
            .disabled(daemon.status == .starting)
          SetupPermissions(granted: granted, refresh: refreshPermissions)
        }
        .padding(.horizontal, 24)
        .padding(.vertical, 1)
      }
      SetupFooter(error: error ?? daemonError, started: running,
                  ready: running && granted.contains(.accessibility), starting: daemon.status == .starting,
                  canSave: saved || !key.isEmpty || !provider.requiresAPIKey(at: endpoint),
                  openDiagnostics: openDiagnostics) {
        if running { close() }
        else { Task { await saveAndStart() } }
      }
      .padding(.horizontal, 24)
    }
    .padding(.top, 16)
    .padding(.bottom, 16)
    .background { GlassBackdrop() }
    .task {
      while !Task.isCancelled {
        refreshPermissions()
        do { try await Task.sleep(for: .seconds(1)) } catch { return }
      }
    }
    .onChange(of: provider) {
      key = ""
      discardResult()
    }
    .onChange(of: credentialScope, initial: true) { previous, current in
      if previous != current { key = "" }
      saved = settings.hasAPIKey(for: provider, endpoint: endpoint)
    }
    .onChange(of: key) { discardResult() }
    .onChange(of: models) { discardResult() }
    .onChange(of: endpoint) { discardResult() }
    .confirmationDialog("Clear the saved \(provider.displayName) key?", isPresented: $confirmClear, titleVisibility: .visible) {
      Button("Clear Key", role: .destructive) {
        do {
          let inUse = settings.provider == provider && (provider != .custom ||
            CustomEndpoint(settings.customBaseURL)?.origin == CustomEndpoint(endpoint)?.origin)
          try settings.deleteAPIKey(for: provider)
          if inUse, daemon.status == .running(external: false) { daemon.stop() }
          saved = false
          started = false
        } catch {
          self.error = AppLogger.scrubSecrets(error.localizedDescription)
        }
      }
    }
  }

  private var daemonError: String? {
    if case .error(let message) = daemon.status { return message }
    return nil
  }

  private func discardResult() {
    started = false
    error = nil
  }

  private func refreshPermissions() {
    let current = ButlerPermission.grantedPermissions()
    if current != granted {
      granted = current
      permissionsChanged()
    }
  }

  private func saveAndStart() async {
    error = nil
    do {
      try settings.saveConfiguration(provider: provider, model: models[provider] ?? "", endpoint: endpoint, key: key)
      key = ""
      saved = settings.hasAPIKey(for: provider, endpoint: endpoint)
      started = await daemon.restart(settings: settings)
      if started { settings.onboardingCompleted = true }
    } catch {
      self.error = AppLogger.scrubSecrets(error.localizedDescription)
    }
  }
}
