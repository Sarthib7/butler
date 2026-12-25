import AppKit
import AVFoundation
import CoreGraphics
import Speech
import SwiftUI

enum ButlerPermission: String, CaseIterable, Identifiable {
  case accessibility = "Accessibility"
  case screenRecording = "Screen Recording"
  case microphone = "Microphone"
  case speech = "Speech Recognition"

  var id: Self { self }

  var icon: String {
    switch self {
    case .accessibility: "cursorarrow.rays"
    case .screenRecording: "record.circle"
    case .microphone: "mic"
    case .speech: "waveform"
    }
  }

  var detail: String {
    switch self {
    case .accessibility: "Control apps & cursor"
    case .screenRecording: "Capture screenshots (quit and reopen Butler after granting)"
    case .microphone: "Listen while you speak"
    case .speech: "May use Apple servers if local speech is unavailable"
    }
  }

  @MainActor var granted: Bool {
    switch self {
    case .accessibility: return AXIsProcessTrusted()
    case .screenRecording: return CGPreflightScreenCaptureAccess()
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
    case .screenRecording:
      if CGRequestScreenCaptureAccess() { return }
      pane = "Privacy_ScreenCapture"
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

  func show(settings: AppSettings, daemon: DaemonManager, speaker: VoiceSpeaker,
            permissionsChanged: @escaping () -> Void, openDiagnostics: @escaping () -> Void) {
    window.show(title: "Butler Setup", size: NSSize(width: 480, height: 700)) {
      OnboardingForm(settings: settings, daemon: daemon, speaker: speaker,
                     permissionsChanged: permissionsChanged, openDiagnostics: openDiagnostics,
                     close: { [weak self] in self?.window.close() })
    }
  }
}

private struct SetupHeader: View {
  let status: DaemonManager.Status

  var body: some View {
    HStack(spacing: 14) {
      ButlerBrandBadge(size: 38)
      VStack(alignment: .leading, spacing: 4) {
        Text("Butler").font(.system(size: 19, weight: .semibold))
        Text("Talk to your Mac or type a task").font(.system(size: 12)).foregroundStyle(ButlerGlass.muted)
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
              .font(.system(size: 12, weight: .medium))
              .foregroundStyle(Color.white.opacity(0.78))
              .frame(width: 26, height: 26)
              .background(Color.white.opacity(0.06), in: RoundedRectangle(cornerRadius: 7, style: .continuous))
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
        .foregroundStyle(ButlerGlass.muted)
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

private struct SetupStepHeader: View {
  let number: Int
  let title: String
  let done: Bool
  var note: String? = nil

  var body: some View {
    HStack(spacing: 7) {
      Text("\(number)")
        .font(.system(size: 10, weight: .bold, design: .rounded))
        .foregroundStyle(done ? ButlerGlass.emerald : ButlerGlass.muted)
        .frame(width: 18, height: 18)
        .background((done ? ButlerGlass.emerald : Color.white).opacity(0.10), in: Circle())
        .accessibilityHidden(true)
      Text(title).font(.system(size: 12, weight: .semibold))
      if let note {
        Text(note).font(.system(size: 10)).foregroundStyle(ButlerGlass.muted)
      }
      Spacer(minLength: 4)
      if done {
        Image(systemName: "checkmark.circle.fill")
          .font(.system(size: 12))
          .foregroundStyle(ButlerGlass.emerald)
          .accessibilityLabel("Complete")
      }
    }
  }
}

private struct SetupProvider: View {
  @Binding var provider: ButlerProvider
  @Binding var key: String
  @Binding var model: String
  @Binding var endpoint: String
  let gate: SetupGate
  let saved: Bool
  let models: [ModelDiscovery.DiscoveredModel]
  let modelsLoading: Bool
  let modelError: String?
  let detected: [ButlerLocalServer]
  let detecting: Bool
  let detectionError: String?
  let engineSources: ButlerPowerSources?
  let clearKey: () -> Void
  let refreshModels: () -> Void
  let selectModel: (String) -> Void
  let detect: () -> Void
  let selectServer: (ButlerLocalServer) -> Void
  @State private var showKey = false

  private var endpointHint: String {
    switch provider {
    case .ollama: "Default: http://localhost:11434/v1 · no key needed"
    case .lmStudio: "Default: http://localhost:1234/v1 · no key needed"
    case .lemonade: "Default: http://localhost:13305/v1 · no key needed"
    case .custom: "Local example: http://127.0.0.1:11434/v1"
    case .unselected, .openai, .anthropic, .deepseek: ""
    }
  }

  private var keyStep: Int { provider.usesEditableEndpoint ? 3 : 2 }
  private var modelStep: Int { provider.usesEditableEndpoint ? 4 : 3 }

  private func isSelected(_ server: ButlerLocalServer) -> Bool {
    provider == SetupLocalServers.provider(for: server.baseUrl)
      && CustomEndpoint(endpoint)?.origin == CustomEndpoint(server.baseUrl)?.origin
  }

  var body: some View {
    GlassCard {
      VStack(alignment: .leading, spacing: 12) {
        Label("Set up your AI — complete every step", systemImage: "desktopcomputer").font(.system(size: 13, weight: .semibold))

        SetupStepHeader(number: 1, title: "Provider", done: gate.providerChosen)
        GlassSegments(values: [ButlerProvider.ollama, .lmStudio, .lemonade, .openai, .anthropic, .deepseek, .custom], selection: $provider, title: \.displayName)
          .accessibilityLabel("Provider")
        if provider.usesEditableEndpoint && CustomEndpoint(endpoint)?.isLoopback == true {
          Text("For privacy, run a downloaded model on this Mac. Start its server, then choose Refresh models. Avoid cloud models if you want requests to stay local.")
            .foregroundStyle(ButlerGlass.cyan)
        } else {
          Text("An online provider can receive your request and app content. For local AI, choose Ollama, LM Studio, or Lemonade with a downloaded model.")
            .foregroundStyle(ButlerGlass.amber)
        }
        VStack(alignment: .leading, spacing: 6) {
          Button(action: detect) {
            HStack(spacing: 5) {
              if detecting {
                ProgressView().controlSize(.small)
              } else {
                Image(systemName: "antenna.radiowaves.left.and.right").font(.system(size: 10, weight: .semibold))
              }
              Text(detecting ? "Detecting…" : "Detect local servers").font(.system(size: 11, weight: .semibold))
            }
            .foregroundStyle(ButlerGlass.cyan)
          }
          .buttonStyle(.plain)
          .disabled(detecting)
          .accessibilityLabel("Detect local servers")
          Text("Read-only check of this Mac. Picking a server fills Setup; nothing starts or switches until you Save & Start.")
            .font(.system(size: 10)).foregroundStyle(ButlerGlass.muted)
          if detecting {
            HStack(spacing: 6) {
              ProgressView().controlSize(.small)
              Text("Checking Ollama, LM Studio, and Nativ…").font(.system(size: 10)).foregroundStyle(ButlerGlass.muted)
            }
          }
          if let detectionError {
            Text(detectionError)
              .font(.system(size: 10)).foregroundStyle(ButlerGlass.rose)
              .lineLimit(3).textSelection(.enabled)
          }
          if !detected.isEmpty {
            VStack(alignment: .leading, spacing: 3) {
              ForEach(detected) { server in
                Button {
                  selectServer(server)
                } label: {
                  HStack(spacing: 6) {
                    Image(systemName: isSelected(server) ? "checkmark" : "circle")
                      .font(.system(size: 8.5, weight: .bold))
                    VStack(alignment: .leading, spacing: 1) {
                      Text(server.name).font(.system(size: 11, weight: .semibold)).lineLimit(1)
                      Text(server.baseUrl).font(.system(size: 9, design: .monospaced)).foregroundStyle(ButlerGlass.muted).lineLimit(1)
                    }
                    Spacer(minLength: 4)
                    GlassPill(title: server.modelCount == 1 ? "1 model" : "\(server.modelCount) models", color: ButlerGlass.cyan)
                  }
                  .foregroundStyle(isSelected(server) ? ButlerGlass.cyan : Color.white.opacity(0.85))
                  .frame(maxWidth: .infinity, alignment: .leading)
                  .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel("Use \(server.name) at \(server.baseUrl)")
                .accessibilityAddTraits(isSelected(server) ? .isSelected : [])
              }
            }
            .padding(8)
            .background(ButlerGlass.inset, in: RoundedRectangle(cornerRadius: 8))
            .overlay { RoundedRectangle(cornerRadius: 8).strokeBorder(ButlerGlass.border, lineWidth: 1).allowsHitTesting(false) }
          }
          if let engineSources {
            VStack(alignment: .leading, spacing: 4) {
              Text("Engine power sources (read-only)").font(.system(size: 10, weight: .semibold)).foregroundStyle(ButlerGlass.muted)
              ForEach(engineSources.sources) { source in
                HStack(spacing: 6) {
                  Text(source.label).font(.system(size: 10)).lineLimit(1)
                  Spacer(minLength: 4)
                  if source.local {
                    GlassPill(title: "local · no key", color: ButlerGlass.cyan)
                  } else if source.keyFound {
                    GlassPill(title: "key ready", color: ButlerGlass.emerald, icon: "checkmark")
                  } else {
                    GlassPill(title: "needs \(source.apiKeyEnv ?? "key")", color: ButlerGlass.amber)
                  }
                }
              }
              if let current = engineSources.current {
                Text("Engine is using \(current.model).").font(.system(size: 9)).foregroundStyle(ButlerGlass.muted).lineLimit(1)
              }
            }
          }
        }

        if provider.usesEditableEndpoint {
          SetupStepHeader(number: 2, title: "Endpoint", done: gate.providerChosen && gate.endpointReady)
          VStack(alignment: .leading, spacing: 5) {
            Text("Endpoint URL").foregroundStyle(ButlerGlass.muted)
            RecessedField(icon: "link") {
              TextField(provider.defaultBaseURL, text: $endpoint)
                .accessibilityLabel("Endpoint URL")
            }
            Text(endpointHint)
              .font(.system(size: 10, design: .monospaced)).foregroundStyle(ButlerGlass.muted)
              .lineLimit(2)
          }
        }

        SetupStepHeader(number: keyStep, title: "API key", done: gate.keyReady, note: gate.keyRequired ? nil : "optional for this endpoint")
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

        SetupStepHeader(number: modelStep, title: "Model", done: gate.modelChosen)
        VStack(alignment: .leading, spacing: 5) {
          HStack(spacing: 8) {
            Spacer()
            Button(action: refreshModels) {
              HStack(spacing: 5) {
                if modelsLoading {
                  ProgressView().controlSize(.small)
                } else {
                  Image(systemName: "arrow.clockwise").font(.system(size: 10, weight: .semibold))
                }
                Text("Refresh models").font(.system(size: 11, weight: .semibold))
              }
              .foregroundStyle(ButlerGlass.cyan)
            }
            .buttonStyle(.plain)
            .disabled(modelsLoading)
            .accessibilityLabel("Refresh models")
          }
          if modelsLoading {
            HStack(spacing: 6) {
              ProgressView().controlSize(.small)
              Text("Loading models…").font(.system(size: 10)).foregroundStyle(ButlerGlass.muted)
            }
          }
          if !models.isEmpty {
            ScrollView {
              VStack(alignment: .leading, spacing: 3) {
                ForEach(models, id: \.id) { entry in
                  Button {
                    selectModel(entry.id)
                  } label: {
                    HStack(spacing: 5) {
                      Image(systemName: model == entry.id ? "checkmark" : "circle")
                        .font(.system(size: 8.5, weight: .bold))
                      VStack(alignment: .leading, spacing: 1) {
                        Text(entry.id)
                          .font(.system(size: 10, design: .monospaced))
                          .lineLimit(1)
                        if let label = entry.displayName {
                          Text(label)
                            .font(.system(size: 9))
                            .foregroundStyle(ButlerGlass.muted)
                            .lineLimit(1)
                        }
                      }
                      Spacer(minLength: 0)
                    }
                    .foregroundStyle(model == entry.id ? ButlerGlass.cyan : Color.white.opacity(0.85))
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .contentShape(Rectangle())
                  }
                  .buttonStyle(.plain)
                  .accessibilityLabel("Use model \(entry.id)")
                  .accessibilityAddTraits(model == entry.id ? .isSelected : [])
                }
              }
            }
            .frame(maxHeight: 170)
            .padding(8)
            .background(ButlerGlass.inset, in: RoundedRectangle(cornerRadius: 8))
            .overlay {
              RoundedRectangle(cornerRadius: 8).strokeBorder(ButlerGlass.border, lineWidth: 1).allowsHitTesting(false)
            }
          }
          if let modelError {
            Text(modelError)
              .font(.system(size: 10))
              .foregroundStyle(ButlerGlass.rose)
              .lineLimit(3)
              .textSelection(.enabled)
          }
          RecessedField(icon: "cpu") {
            TextField("Fallback: type any model ID", text: $model)
              .accessibilityLabel("Model ID")
          }
          if model.isEmpty {
            Text("Choose a model above, or type a model ID. Nothing is selected by default.")
              .font(.system(size: 10)).foregroundStyle(ButlerGlass.muted)
          }
        }
      }
      .font(.system(size: 11, weight: .medium))
    }
    .onChange(of: provider) { showKey = false }
    .onChange(of: key) { if key.isEmpty { showKey = false } }
  }
}

private struct SetupVoice: View {
  @Bindable var settings: AppSettings
  let speaker: VoiceSpeaker

  var body: some View {
    GlassCard {
      VStack(alignment: .leading, spacing: 10) {
        Label("Voice", systemImage: "waveform.badge.mic").font(.system(size: 13, weight: .semibold))
        HStack(alignment: .top, spacing: 12) {
          VStack(alignment: .leading, spacing: 4) {
            Text("Speak replies aloud").font(.system(size: 12, weight: .semibold))
            Text("Hear answers and ask follow-up questions. Leave this off for text replies. Press Esc to end the conversation.")
              .font(.system(size: 11)).foregroundStyle(ButlerGlass.muted)
          }
          Spacer(minLength: 8)
          Toggle("", isOn: Binding(
            get: { settings.speakReplies },
            set: { next in
              settings.speakReplies = next
              speaker.enabled = next
              if !next { speaker.stop() }
            }
          ))
          .labelsHidden()
          .toggleStyle(.switch)
          .accessibilityLabel("Speak replies aloud")
        }
        HStack {
          Text("Voice: macOS English")
            .font(.system(size: 10, design: .monospaced))
            .foregroundStyle(ButlerGlass.muted)
          Spacer()
          Button("Preview Voice") {
            speaker.enabled = settings.speakReplies
            speaker.speak("Butler is ready. I will speak replies with this voice.")
          }
          .buttonStyle(GlassButtonStyle())
          .disabled(!settings.speakReplies)
        }
        Divider()
        Toggle("Only recognize speech on this Mac", isOn: $settings.onDeviceSpeechOnly)
          .font(.system(size: 12, weight: .semibold))
          .toggleStyle(.switch)
        Text("Applies the next time Butler listens. If on-device speech isn’t available, type a task instead. This doesn’t change where your AI runs.")
          .foregroundStyle(ButlerGlass.muted)
      }
      .font(.system(size: 11, weight: .medium))
    }
  }
}

private struct SetupLogRetention: View {
  @Bindable var settings: AppSettings

  var body: some View {
    GlassCard {
      VStack(alignment: .leading, spacing: 8) {
        Label("Keep logs for", systemImage: "doc.text").font(.system(size: 13, weight: .semibold))
        GlassSegments(values: LogRetention.allCases, selection: $settings.logRetention, title: \.displayName)
          .accessibilityLabel("Keep logs for")
        Text("Logs stay on this Mac. Choosing a finite window deletes Butler log files older than that window; transcripts are never deleted. Keep forever deletes nothing.")
          .font(.system(size: 11)).foregroundStyle(ButlerGlass.muted)
      }
      .font(.system(size: 11, weight: .medium))
    }
  }
}

private struct SetupFooter: View {
  let error: String?
  let started: Bool
  let ready: Bool
  let starting: Bool
  let canSave: Bool
  let hint: String?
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
      if !started && !canSave, let hint {
        Text(hint)
          .font(.system(size: 11))
          .foregroundStyle(ButlerGlass.muted)
          .frame(maxWidth: .infinity, alignment: .leading)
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
  let speaker: VoiceSpeaker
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
  @State private var modelsFound: [ModelDiscovery.DiscoveredModel] = []
  @State private var modelsLoading = false
  @State private var modelError: String?
  @State private var refreshDebounce: Task<Void, Never>?
  @State private var detectedServers: [ButlerLocalServer] = []
  @State private var detecting = false
  @State private var detectionError: String?
  @State private var engineSources: ButlerPowerSources?

  init(settings: AppSettings, daemon: DaemonManager, speaker: VoiceSpeaker,
       permissionsChanged: @escaping () -> Void, openDiagnostics: @escaping () -> Void,
       close: @escaping () -> Void) {
    self.settings = settings
    self.daemon = daemon
    self.speaker = speaker
    self.permissionsChanged = permissionsChanged
    self.openDiagnostics = openDiagnostics
    self.close = close
    let initialProvider = settings.setupProvider
    _provider = State(initialValue: initialProvider)
    _models = State(initialValue: [settings.provider: settings.model])
    _endpoint = State(initialValue: settings.baseURL(for: initialProvider))
  }

  private var credentialScope: String {
    provider.usesEditableEndpoint ? "\(provider.rawValue):\(CustomEndpoint(endpoint)?.origin ?? "")" : provider.rawValue
  }

  private var gate: SetupGate {
    SetupGate(provider: provider, endpoint: endpoint, model: models[provider] ?? "",
              keyEntered: !key.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
              keySaved: saved)
  }

  private var canSave: Bool { gate.canSave }

  private var saveHint: String? { gate.hint }

  var body: some View {
    let running = started && (daemon.status == .running(external: false) || daemon.status == .running(external: true))
    let model = Binding(get: { models[provider] ?? "" }, set: { models[provider] = $0 })
    // User edits reset dependent fields; programmatic detection selection (selectServer)
    // writes state directly so it can fill provider + endpoint without clobbering them.
    let providerChoice = Binding(get: { provider }, set: { next in
      guard next != provider else { return }
      provider = next
      key = ""
      endpoint = settings.baseURL(for: next)
      modelsFound = []
      modelError = nil
      discardResult()
    })
    let endpointEdit = Binding(get: { endpoint }, set: { next in
      guard next != endpoint else { return }
      endpoint = next
      modelsFound = []
      modelError = nil
      discardResult()
      scheduleModelRefresh()
    })
    VStack(spacing: 13) {
      SetupHeader(status: daemon.status).padding(.horizontal, 24)
      ScrollView {
        VStack(spacing: 11) {
          SetupProvider(provider: providerChoice, key: $key, model: model, endpoint: endpointEdit,
                        gate: gate, saved: saved,
                        models: modelsFound, modelsLoading: modelsLoading, modelError: modelError,
                        detected: detectedServers, detecting: detecting, detectionError: detectionError,
                        engineSources: engineSources,
                        clearKey: { confirmClear = true },
                        refreshModels: { Task { await refreshModels() } },
                        selectModel: { models[provider] = $0 },
                        detect: { Task { await detectLocalServers() } },
                        selectServer: { selectServer($0) })
            .disabled(daemon.status == .starting)
          SetupPermissions(granted: granted, refresh: refreshPermissions)
          SetupVoice(settings: settings, speaker: speaker)
          SetupLogRetention(settings: settings)
          Text("Butler keeps task history on this Mac until you remove it. Apps and websites may still send or sync data.")
            .font(.system(size: 11)).foregroundStyle(ButlerGlass.muted)
        }
        .padding(.horizontal, 24)
        .padding(.vertical, 1)
      }
      SetupFooter(error: error ?? daemonError, started: running,
                  ready: running && granted.contains(.accessibility), starting: daemon.status == .starting,
                  canSave: canSave,
                  hint: saveHint,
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
    .onChange(of: credentialScope, initial: true) { previous, current in
      if previous != current { key = "" }
      saved = settings.hasAPIKey(for: provider, endpoint: endpoint)
      scheduleModelRefresh()
    }
    .onChange(of: key) {
      modelsFound = []
      modelError = nil
      discardResult()
      scheduleModelRefresh()
    }
    .onChange(of: models) { discardResult() }
    .confirmationDialog("Clear the saved \(provider.displayName) key?", isPresented: $confirmClear, titleVisibility: .visible) {
      Button("Clear Key", role: .destructive) {
        do {
          let sameEndpoint = !provider.usesEditableEndpoint ||
            CustomEndpoint(settings.baseURL(for: provider))?.origin == CustomEndpoint(endpoint)?.origin
          let inUse = settings.provider == provider && sameEndpoint
          try settings.deleteAPIKey(for: provider)
          if inUse, daemon.status == .running(external: false) { daemon.stop() }
          saved = false
          started = false
        } catch {
          self.error = AppLogger.scrubSecrets(error.localizedDescription)
        }
      }
    }
    .onDisappear { refreshDebounce?.cancel() }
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

  private func scheduleModelRefresh() {
    refreshDebounce?.cancel()
    refreshDebounce = Task {
      try? await Task.sleep(for: .milliseconds(600))
      guard !Task.isCancelled else { return }
      let hasKey = !key.isEmpty || settings.hasAPIKey(for: provider, endpoint: endpoint)
      guard hasKey || !provider.requiresAPIKey(at: endpoint) else { return }
      if provider.usesEditableEndpoint {
        guard CustomEndpoint(endpoint) != nil else { return }
      }
      await refreshModels()
    }
  }

  private func refreshModels() async {
    guard !modelsLoading else { return }
    let providerAtStart = provider
    let endpointAtStart = endpoint
    let keyAtStart = key
    let savedKey = settings.loadAPIKey(for: providerAtStart, endpoint: endpointAtStart) ?? ""
    let keyValue = keyAtStart.isEmpty ? savedKey : keyAtStart
    modelsLoading = true
    modelError = nil
    defer { modelsLoading = false }
    do {
      let found = try await ModelDiscovery.listModelEntries(endpoint: endpointAtStart, key: keyValue, provider: providerAtStart)
      guard provider == providerAtStart, endpoint == endpointAtStart, key == keyAtStart else { return }
      modelsFound = found
      if found.isEmpty {
        modelError = "No models listed for this key. Enter a model ID manually."
      }
    } catch {
      guard provider == providerAtStart, endpoint == endpointAtStart, key == keyAtStart else { return }
      modelsFound = []
      modelError = AppLogger.scrubSecrets(error.localizedDescription)
    }
  }

  /// Fill provider + endpoint from a detected server and offer its models. Never selects a
  /// model and never starts or switches the engine — the explicit gate still applies.
  private func selectServer(_ server: ButlerLocalServer) {
    let choice = SetupLocalServers.provider(for: server.baseUrl)
    if provider != choice { provider = choice }
    endpoint = server.baseUrl
    modelsFound = server.models.map { ModelDiscovery.DiscoveredModel(id: $0, displayName: nil) }
    modelError = nil
    discardResult()
    scheduleModelRefresh()
  }

  /// User-triggered, read-only detection. Prefers the running engine's reports; on first run
  /// (engine not started) probes this Mac directly. Bounded, no retries, never blocks the UI.
  private func detectLocalServers() async {
    guard !detecting else { return }
    detecting = true
    detectionError = nil
    defer { detecting = false }
    let emptyMessage = "No local servers responded. Start Ollama, LM Studio, or Nativ on this Mac, then detect again."
    if case .running = daemon.status {
      let client = daemon.makeClient()
      async let servers = client.localProviders()
      async let sources = client.powerSources()
      do {
        let found = try await servers
        engineSources = try? await sources
        detectedServers = found
        if found.isEmpty { detectionError = emptyMessage }
      } catch {
        _ = try? await sources
        detectedServers = []
        engineSources = nil
        detectionError = (error as? ButlerClientError)?.userLine ?? AppLogger.scrubSecrets(error.localizedDescription)
      }
    } else {
      engineSources = nil
      detectedServers = await SetupLocalServers.probeDirectly()
      if detectedServers.isEmpty { detectionError = emptyMessage }
    }
  }

  private func saveAndStart() async {
    error = nil
    guard canSave else { error = saveHint; return }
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