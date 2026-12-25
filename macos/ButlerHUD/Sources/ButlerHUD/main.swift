import AppKit
import Foundation

@MainActor
final class AppDelegate: NSObject, NSApplicationDelegate, NSMenuDelegate {
  private let settings = AppSettings()
  private let daemonManager = DaemonManager()
  private lazy var client = daemonManager.makeClient()
  private let onboarding = OnboardingWindowController()
  private let diagnostics = DiagnosticsWindowController()
  private let authority = AuthorityWindowController()
  private lazy var voice = VoiceRecognizer(settings: settings)
  private let speaker = VoiceSpeaker()
  private let fnMonitor = FnKeyMonitor()
  private lazy var state = HUDState(client: client, voice: voice, speaker: speaker)
  private var talkMenuItem: NSMenuItem?
  private var speakMenuItem: NSMenuItem?
  private var engineMenuItem: NSMenuItem?
  private lazy var hudController = HUDPanelController(state: state)
  private let cursorBadge = CursorBadgeController()
  private let edgeGlow = EdgeGlowController()
  private var statusItem: NSStatusItem?
  private var monitoredAccessibility: Bool?
  private var quitting = false

  func applicationDidFinishLaunching(_ notification: Notification) {
    NSApp.setActivationPolicy(.accessory)
    speaker.enabled = settings.speakReplies
    setupMainMenu()
    setupMenuBar()
    AppLogger.logHUD("Butler opened.")

    state.onVisibilityChanged = { [weak self] visible in
      self?.hudController.setVisible(visible)
    }
    state.onCursorBadgeChanged = { [weak self] state in
      self?.cursorBadge.update(state: state)
    }
    state.onEdgeGlowChanged = { [weak self] mode in
      self?.edgeGlow.update(mode: mode)
    }

    fnMonitor.onToggle = { [weak self] in
      guard let self, self.requireEngine() else { return }
      self.state.toggleConversation()
    }
    fnMonitor.onEscapePressed = { [weak self] in
      self?.state.takeOver()
    }
    daemonManager.onStatusChange = { [weak self] in self?.updateEngineStatus() }
    refreshHotkeys()
    updateEngineStatus()
    Task { await startEngine() }
  }

  func applicationWillTerminate(_ notification: Notification) {
    cursorBadge.shutdown()
    fnMonitor.stop()
    daemonManager.stop()
  }

  func applicationShouldTerminate(_ sender: NSApplication) -> NSApplication.TerminateReply {
    if quitting { return .terminateLater }
    quitting = true
    daemonManager.stop()
    Task {
      _ = await daemonManager.waitForStop()
      sender.reply(toApplicationShouldTerminate: true)
    }
    return .terminateLater
  }

  private func startEngine() async {
    if ProcessInfo.processInfo.environment["BUTLER_TOKEN"]?.isEmpty == false,
       await daemonManager.startIfNeeded(settings: settings, allowBundled: false) { return }
    guard !quitting else { return }
    settings.importLegacyOpenAIKeyOnce()
    if (settings.requiresAPIKey && !settings.hasAPIKey(for: settings.provider)) ||
       settings.effectiveModel.isEmpty || !AXIsProcessTrusted() {
      openSetup()
    } else if !(await daemonManager.startIfNeeded(settings: settings)) {
      openDiagnostics()
    }
  }

  private func refreshHotkeys() {
    let trusted = AXIsProcessTrusted()
    if monitoredAccessibility != trusted {
      monitoredAccessibility = trusted
      fnMonitor.stop()
      fnMonitor.start()
    }
  }

  private func updateEngineStatus() {
    switch daemonManager.status {
    case .running:
      state.daemonConnected = true
      engineMenuItem?.title = "Butler: Connected"
    case .starting:
      state.daemonConnected = false
      engineMenuItem?.title = "Butler: Starting…"
    case .stopped, .error:
      state.daemonConnected = false
      engineMenuItem?.title = "Butler: Setup Needed"
    }
  }

  private func requireEngine() -> Bool {
    if case .running = daemonManager.status { return true }
    openSetup()
    return false
  }

  private func setupMainMenu() {
    let mainMenu = NSMenu()
    let appMenuItem = NSMenuItem()
    let appMenu = NSMenu()
    appMenu.addItem(withTitle: "Quit Butler", action: #selector(quitApp), keyEquivalent: "q")
    appMenuItem.submenu = appMenu
    mainMenu.addItem(appMenuItem)

    let editMenuItem = NSMenuItem()
    let editMenu = NSMenu(title: "Edit")
    editMenu.addItem(withTitle: "Undo", action: Selector(("undo:")), keyEquivalent: "z")
    let redo = editMenu.addItem(withTitle: "Redo", action: Selector(("redo:")), keyEquivalent: "z")
    redo.keyEquivalentModifierMask = [.command, .shift]
    editMenu.addItem(.separator())
    editMenu.addItem(withTitle: "Cut", action: #selector(NSText.cut(_:)), keyEquivalent: "x")
    editMenu.addItem(withTitle: "Copy", action: #selector(NSText.copy(_:)), keyEquivalent: "c")
    editMenu.addItem(withTitle: "Paste", action: #selector(NSText.paste(_:)), keyEquivalent: "v")
    editMenu.addItem(withTitle: "Select All", action: #selector(NSText.selectAll(_:)), keyEquivalent: "a")
    editMenuItem.submenu = editMenu
    mainMenu.addItem(editMenuItem)

    NSApp.mainMenu = mainMenu
  }

  private func setupMenuBar() {
    let item = NSStatusBar.system.statusItem(withLength: NSStatusItem.squareLength)
    if let button = item.button {
      button.image = ButlerBrand.menuBarImage()
      button.toolTip = "Butler"
    }
    let menu = NSMenu()
    menu.delegate = self
    let engine = NSMenuItem(title: "Butler: Setup Needed", action: nil, keyEquivalent: "")
    engine.isEnabled = false
    menu.addItem(engine)
    engineMenuItem = engine
    menu.addItem(NSMenuItem.separator())
    let talkItem = NSMenuItem(title: "Talk to Butler", action: #selector(talkToButler), keyEquivalent: "")
    talkItem.target = self
    talkItem.image = NSImage(systemSymbolName: "mic", accessibilityDescription: nil)
    menu.addItem(talkItem)
    talkMenuItem = talkItem
    let typeItem = NSMenuItem(title: "Type a task…", action: #selector(promptTextTask), keyEquivalent: "k")
    typeItem.target = self
    menu.addItem(typeItem)
    let stopItem = NSMenuItem(title: "Take over / Stop (Esc)", action: #selector(stopCurrentTask), keyEquivalent: "")
    stopItem.target = self
    menu.addItem(stopItem)
    let speakItem = NSMenuItem(title: "Speak replies aloud", action: #selector(toggleSpeech), keyEquivalent: "")
    speakItem.target = self
    speakItem.state = settings.speakReplies ? .on : .off
    menu.addItem(speakItem)
    speakMenuItem = speakItem
    menu.addItem(NSMenuItem.separator())
    for (title, action, shortcut) in [
      ("Setup & API Key…", #selector(openSetup), ","),
      ("Authority & Grants…", #selector(openAuthority), ""),
      ("Diagnostics & Logs…", #selector(openDiagnostics), "d"),
      ("Restart Butler Engine", #selector(restartEngineFromMenu), ""),
    ] {
      let item = NSMenuItem(title: title, action: action, keyEquivalent: shortcut)
      item.target = self
      menu.addItem(item)
    }
    menu.addItem(NSMenuItem.separator())
    let quitItem = NSMenuItem(title: "Quit Butler", action: #selector(quitApp), keyEquivalent: "q")
    quitItem.target = self
    menu.addItem(quitItem)
    item.menu = menu
    statusItem = item
  }

  func menuWillOpen(_ menu: NSMenu) {
    // Setup can also change the voice preference.
    speakMenuItem?.state = settings.speakReplies ? .on : .off
    refreshTalkMenuItem()
  }

  @objc private func talkToButler() {
    guard requireEngine() else { return }
    state.toggleConversation()
    refreshTalkMenuItem()
  }

  private func refreshTalkMenuItem() {
    let active = state.inConversation
    talkMenuItem?.title = active ? "Stop listening" : "Talk to Butler"
    talkMenuItem?.image = NSImage(systemSymbolName: active ? "stop.fill" : "mic", accessibilityDescription: nil)
  }

  @objc private func promptTextTask() {
    guard requireEngine() else { return }
    let alert = NSAlert()
    alert.messageText = "Send task to Butler"
    alert.informativeText = "Type a task, or press Fn + Command anywhere to speak."
    alert.addButton(withTitle: "Run")
    alert.addButton(withTitle: "Cancel")
    let input = NSTextField(frame: NSRect(x: 0, y: 0, width: 320, height: 24))
    input.placeholderString = "Open Notes and make a shopping list for tacos"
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
    let next = !speaker.enabled
    settings.speakReplies = next
    speaker.enabled = next
    if !next { speaker.stop() }
    speakMenuItem?.state = next ? .on : .off
  }

  @objc private func openSetup() {
    guard !quitting else { return }
    onboarding.show(settings: settings, daemon: daemonManager, speaker: speaker, permissionsChanged: { [weak self] in
      self?.refreshHotkeys()
    }, openDiagnostics: { [weak self] in self?.openDiagnostics() })
  }

  @objc private func openAuthority() {
    guard !quitting, requireEngine() else { return }
    authority.show(client: client)
  }

  @objc private func openDiagnostics() {
    guard !quitting else { return }
    diagnostics.show(settings: settings, daemon: daemonManager, client: client, restart: { [weak self] in
      await self?.restartEngine()
    })
  }

  @objc private func restartEngineFromMenu() {
    Task { await restartEngine() }
  }

  private func restartEngine() async {
    guard daemonManager.status != .starting else { return }
    state.takeOver()
    _ = await daemonManager.restart(settings: settings)
  }

  @objc private func quitApp() {
    NSApp.terminate(nil)
  }
}

let app = NSApplication.shared
let delegate = AppDelegate()
app.delegate = delegate
app.run()
