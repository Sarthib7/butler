import AppKit
import Foundation

@MainActor
final class AppDelegate: NSObject, NSApplicationDelegate {
  private let client = ButlerClient.fromEnvironment()
  private let voice = VoiceRecognizer()
  private let speaker = VoiceSpeaker()
  private let fnMonitor = FnKeyMonitor()
  private lazy var state = HUDState(client: client, voice: voice, speaker: speaker)
  private var speakMenuItem: NSMenuItem?
  private lazy var hudController = HUDPanelController(state: state)
  private let cursorBadge = CursorBadgeController()
  private let edgeGlow = EdgeGlowController()
  private var statusItem: NSStatusItem?

  func applicationDidFinishLaunching(_ notification: Notification) {
    NSApp.setActivationPolicy(.accessory)
    setupMenuBar()

    state.onVisibilityChanged = { [weak self] visible in
      self?.hudController.setVisible(visible)
    }
    state.onCursorBadgeChanged = { [weak self] visible, label in
      self?.cursorBadge.update(visible: visible, label: label)
    }
    state.onEdgeGlowChanged = { [weak self] mode in
      self?.edgeGlow.update(mode: mode)
    }

    fnMonitor.onToggle = { [weak self] in
      self?.state.toggleConversation()
    }
    fnMonitor.onEscapePressed = { [weak self] in
      self?.state.takeOver()
    }
    fnMonitor.start()
    state.checkHealth()
  }

  func applicationWillTerminate(_ notification: Notification) {
    fnMonitor.stop()
  }

  private func setupMenuBar() {
    let item = NSStatusBar.system.statusItem(withLength: NSStatusItem.squareLength)
    if let button = item.button {
      button.image = NSImage(systemSymbolName: "waveform.circle.fill", accessibilityDescription: "ButlerHUD")
      button.toolTip = "ButlerHUD: Press Fn+Cmd or Fn+Ctrl to start/stop"
    }
    let menu = NSMenu()
    let hint = NSMenuItem(title: "Press Fn+Cmd or Fn+Ctrl to start/stop a task", action: nil, keyEquivalent: "")
    hint.isEnabled = false
    menu.addItem(hint)
    menu.addItem(NSMenuItem.separator())
    let typeItem = NSMenuItem(title: "Type a task…", action: #selector(promptTextTask), keyEquivalent: "k")
    typeItem.target = self
    menu.addItem(typeItem)
    let stopItem = NSMenuItem(title: "Take over / Stop (Esc)", action: #selector(stopCurrentTask), keyEquivalent: "")
    stopItem.target = self
    menu.addItem(stopItem)
    let speakItem = NSMenuItem(title: "Speak replies aloud", action: #selector(toggleSpeech), keyEquivalent: "")
    speakItem.target = self
    speakItem.state = .on
    menu.addItem(speakItem)
    speakMenuItem = speakItem
    menu.addItem(NSMenuItem.separator())
    let quitItem = NSMenuItem(title: "Quit ButlerHUD", action: #selector(quitApp), keyEquivalent: "q")
    quitItem.target = self
    menu.addItem(quitItem)
    item.menu = menu
    statusItem = item
  }

  @objc private func promptTextTask() {
    let alert = NSAlert()
    alert.messageText = "Send task to Butler"
    alert.informativeText = "Type a prompt (or hold Fn anywhere to speak)."
    alert.addButton(withTitle: "Run")
    alert.addButton(withTitle: "Cancel")
    let input = NSTextField(frame: NSRect(x: 0, y: 0, width: 320, height: 24))
    input.placeholderString = "Move cursor to top left and open Notes"
    alert.accessoryView = input
    NSApp.activate(ignoringOtherApps: true)
    if alert.runModal() == .alertFirstButtonReturn {
      state.submitPrompt(input.stringValue)
    }
  }

  @objc private func stopCurrentTask() {
    state.takeOver()
  }

  @objc private func toggleSpeech() {
    speaker.enabled.toggle()
    if !speaker.enabled { speaker.stop() }
    speakMenuItem?.state = speaker.enabled ? .on : .off
  }

  @objc private func quitApp() {
    NSApp.terminate(nil)
  }
}

let app = NSApplication.shared
let delegate = AppDelegate()
app.delegate = delegate
app.run()
