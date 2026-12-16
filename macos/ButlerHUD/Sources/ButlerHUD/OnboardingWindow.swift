import AppKit
import AVFoundation
import Speech
import SwiftUI

enum ButlerPermission: String, CaseIterable, Identifiable {
  case accessibility = "Accessibility"
  case microphone = "Microphone"
  case speech = "Speech Recognition"

  var id: Self { self }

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
                          styleMask: [.titled, .closable, .miniaturizable, .resizable],
                          backing: .buffered, defer: false)
    window.title = title
    window.isReleasedWhenClosed = false
    window.appearance = NSAppearance(named: .darkAqua)
    window.contentViewController = NSHostingController(rootView: content())
    window.setContentSize(size)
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
    window.show(title: "Butler Setup", size: NSSize(width: 480, height: 560)) {
      OnboardingForm(settings: settings, daemon: daemon, permissionsChanged: permissionsChanged,
                     openDiagnostics: openDiagnostics, close: { [weak self] in self?.window.close() })
    }
  }
}

private struct SetupHeader: View {
  var body: some View {
    HStack(spacing: 13) {
      Image(systemName: "waveform.circle.fill")
        .font(.system(size: 37))
        .foregroundStyle(.cyan)
        .accessibilityHidden(true)
      VStack(alignment: .leading, spacing: 4) {
        Text("Welcome to Butler").font(.title.bold())
        Text("Grant permissions, add your API key, and press Fn + Command.")
          .foregroundStyle(.secondary)
      }
    }
  }
}

private struct SetupPermissions: View {
  let granted: Set<ButlerPermission>
  let refresh: () -> Void

  var body: some View {
    GroupBox("Permissions") {
      VStack(spacing: 8) {
        ForEach(ButlerPermission.allCases) { permission in
          HStack {
            Text(permission.rawValue)
            Spacer()
            if granted.contains(permission) {
              Label("Granted", systemImage: "checkmark.circle.fill")
                .foregroundStyle(.green)
            } else {
              Button("Grant") {
                Task {
                  await permission.request()
                  refresh()
                }
              }
              .accessibilityLabel("Grant \(permission.rawValue)")
            }
          }
        }
      }
      .padding(8)
    }
  }
}

private struct SetupProvider: View {
  @Binding var provider: ButlerProvider
  @Binding var key: String
  @Binding var model: String
  let saved: Bool
  let clearKey: () -> Void

  var body: some View {
    GroupBox("API Key") {
      VStack(alignment: .leading, spacing: 10) {
        Picker("Provider", selection: $provider) {
          ForEach(ButlerProvider.allCases) { provider in
            Text(provider.displayName).tag(provider)
          }
        }
        SecureField("Paste API key (sk-…)", text: $key)
          .textFieldStyle(.roundedBorder)
          .accessibilityLabel("API key")
        if saved {
          HStack {
            Label("Saved in Keychain", systemImage: "lock.fill").foregroundStyle(.green)
            Spacer()
            Button("Clear", action: clearKey)
              .controlSize(.small)
          }
        }
        HStack {
          Text("Model")
          TextField("Model", text: $model).textFieldStyle(.roundedBorder)
        }
      }
      .padding(8)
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
  @State private var model: String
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
    _model = State(initialValue: settings.model)
  }

  var body: some View {
    ScrollView {
      VStack(alignment: .leading, spacing: 16) {
        SetupHeader()
        SetupPermissions(granted: granted, refresh: refreshPermissions)
        SetupProvider(provider: $provider, key: $key, model: $model, saved: saved, clearKey: { confirmClear = true })
          .disabled(daemon.status == .starting)
        Label(daemon.status.label, systemImage: "circle.fill")
          .font(.callout.weight(.semibold))
          .padding(.horizontal, 10)
          .padding(.vertical, 5)
          .background(.quaternary, in: Capsule())
          .lineLimit(2)
        if let error { Text(error).foregroundStyle(.red) }
        if started {
          Text(granted.contains(.accessibility) ? "Ready! Press Fn + Command anywhere" : "Engine running. Grant Accessibility to use Butler.")
            .foregroundStyle(.green)
        }
        HStack {
          Button("Open Diagnostics", action: openDiagnostics)
          Spacer()
          if started {
            Button("Done", action: close).keyboardShortcut(.defaultAction)
          } else {
            Button("Save & Start Butler") { Task { await saveAndStart() } }
              .disabled(daemon.status == .starting || (!saved && key.isEmpty))
              .buttonStyle(.borderedProminent)
              .keyboardShortcut(.defaultAction)
          }
        }
      }
      .padding(23)
    }
    .background(.regularMaterial)
    .task {
      while !Task.isCancelled {
        refreshPermissions()
        do { try await Task.sleep(for: .seconds(1)) } catch { return }
      }
    }
    .onChange(of: provider, initial: true) { previous, current in
      if previous != current {
        if model.isEmpty || model == previous.defaultModel { model = current.defaultModel }
        key = ""
        started = false
        error = nil
      }
      saved = settings.hasAPIKey(for: current)
    }
    .onChange(of: key) { started = false }
    .onChange(of: model) { started = false }
    .confirmationDialog("Clear the saved \(provider.displayName) key?", isPresented: $confirmClear, titleVisibility: .visible) {
      Button("Clear Key", role: .destructive) {
        do {
          try settings.deleteAPIKey(for: provider)
          if settings.provider == provider, daemon.status == .running(external: false) { daemon.stop() }
          saved = false
          started = false
        } catch {
          self.error = AppLogger.scrubSecrets(error.localizedDescription)
        }
      }
    }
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
    let newKey = key.trimmingCharacters(in: .whitespacesAndNewlines)
    let newModel = model.trimmingCharacters(in: .whitespacesAndNewlines)
    if !newKey.isEmpty { AppLogger.registerSecrets(newKey) }
    guard AppLogger.scrubSecrets(newModel) == newModel,
          newModel.isEmpty || newModel.range(of: #"^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$"#, options: .regularExpression) != nil else {
      error = "Enter a model name, not an API key."
      return
    }
    do {
      if !newKey.isEmpty { try settings.saveAPIKey(newKey, for: provider) }
      guard settings.hasAPIKey(for: provider) else {
        error = "Enter an API key before starting Butler."
        return
      }
      key = ""
      saved = true
      settings.provider = provider
      settings.model = newModel.isEmpty ? provider.defaultModel : newModel
      started = await daemon.restart(settings: settings)
      if started { settings.onboardingCompleted = true }
    } catch {
      self.error = AppLogger.scrubSecrets(error.localizedDescription)
    }
  }
}
