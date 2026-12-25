import AppKit
import Foundation

@main
struct HudToggleChecks {
  @MainActor static func main() throws {
    // ---- FnKeyMonitor: one toggle per PRESS of the Fn+Cmd/Ctrl combo ----

    // Fires on the press transition, not on release.
    do {
      let m = FnKeyMonitor()
      var toggles = 0
      m.onToggle = { toggles += 1 }
      m.handleFlags([.function, .command])
      precondition(toggles == 1, "Pressing the combo must toggle once")
      m.handleFlags([])
      precondition(toggles == 1, "Releasing the combo must not toggle")
    }

    // Holding the combo (auto-repeated flags events) never re-toggles.
    do {
      let m = FnKeyMonitor()
      var toggles = 0
      m.onToggle = { toggles += 1 }
      for _ in 0..<5 { m.handleFlags([.function, .command]) }
      precondition(toggles == 1, "Auto-repeat while holding must not re-toggle")
      m.handleFlags([])
      m.handleFlags([.function, .command])
      precondition(toggles == 2, "A new press must toggle again")
    }

    // Fn+Ctrl works too; partial combos never fire.
    do {
      let m = FnKeyMonitor()
      var toggles = 0
      m.onToggle = { toggles += 1 }
      m.handleFlags([.function])
      m.handleFlags([.command])
      precondition(toggles == 0, "Fn or Cmd alone must not toggle")
      m.handleFlags([.function, .control])
      precondition(toggles == 1, "Fn+Ctrl must toggle")
    }

    // Extra modifiers suppress the toggle; cleaning them mid-hold never re-fires.
    do {
      let m = FnKeyMonitor()
      var toggles = 0
      m.onToggle = { toggles += 1 }
      m.handleFlags([.function, .command, .shift])
      precondition(toggles == 0, "Shift-dirty combo must not toggle")
      m.handleFlags([.function, .command])
      precondition(toggles == 0, "Cleaning a held dirty combo must not toggle mid-hold")
      m.handleFlags([])
      m.handleFlags([.function, .command])
      precondition(toggles == 1, "Next clean press must toggle")
    }

    // Two quick presses are start-then-stop: no double-tap lock mode exists.
    do {
      let m = FnKeyMonitor()
      var toggles = 0
      m.onToggle = { toggles += 1 }
      m.handleFlags([.function, .command]); m.handleFlags([])
      m.handleFlags([.function, .command]); m.handleFlags([])
      precondition(toggles == 2, "Quick second press must be a plain toggle, not a lock")
    }

    // ---- HUDState: one continuing conversation, toggled by the same action ----

    let suiteName = "ai.butler.hudtoggle.\(UUID())"
    let defaults = UserDefaults(suiteName: suiteName)!
    defer { defaults.removePersistentDomain(forName: suiteName) }
    func makeState() -> HUDState {
      let settings = AppSettings(defaults: defaults)
      let client = ButlerClient(endpoint: { ButlerEndpoint(url: ButlerEndpoint.localURL, token: "") })
      return HUDState(client: client, voice: VoiceRecognizer(settings: settings), speaker: VoiceSpeaker())
    }

    // First press starts a listening conversation; second press ends it.
    do {
      let s = makeState()
      var glows: [EdgeGlowMode] = []
      s.onEdgeGlowChanged = { glows.append($0) }
      precondition(!s.inConversation && s.phase == .idle, "Conversation must default to off")
      s.toggleConversation()
      precondition(s.inConversation && s.phase == .listening, "First press must open listening")
      precondition(glows.last == .listening, "Edge glow must be listening while the conversation is on")
      s.toggleConversation()
      precondition(!s.inConversation && s.phase == .idle, "Second press must end the conversation")
      precondition(glows.last == .off, "Second press must turn the glow off")
    }

    // Esc always releases.
    do {
      let s = makeState()
      var glows: [EdgeGlowMode] = []
      s.onEdgeGlowChanged = { glows.append($0) }
      s.toggleConversation()
      precondition(s.inConversation)
      s.takeOver()
      precondition(!s.inConversation, "Esc must end the conversation")
      precondition(s.phase == .idle, "Esc must stop to idle")
      precondition(glows.last == .off, "Esc must turn the glow off")
    }

    // Completion never ends the conversation: it resumes listening for follow-ups.
    do {
      let s = makeState()
      var glows: [EdgeGlowMode] = []
      s.onEdgeGlowChanged = { glows.append($0) }
      s.toggleConversation()
      s.showDone("All set")
      precondition(s.inConversation, "Task completion must keep the conversation open")
      precondition(s.phase == .listening, "With speech off the next listening turn starts immediately")
      precondition(glows.last == .listening, "Edge glow must return to listening")
      s.showDone("Second done")
      s.showDone("Third done")
      precondition(s.inConversation && s.phase == .listening, "Repeated follow-ups must keep listening")
      s.takeOver()
      precondition(!s.inConversation && s.phase == .idle, "Esc must still end everything")
      precondition(glows.last == .off, "Esc must turn the glow off")
    }

    // Error ends the conversation and surfaces the message.
    do {
      let s = makeState()
      s.toggleConversation()
      precondition(s.inConversation)
      s.showError("boom")
      precondition(!s.inConversation, "Error must end the conversation")
      if case .error(let line) = s.phase {
        precondition(line.contains("boom"), "Error must surface the message")
      } else {
        preconditionFailure("Error must enter the error phase")
      }
    }

    // Stop releases.
    do {
      let s = makeState()
      s.toggleConversation()
      precondition(s.inConversation)
      s.endConversation()
      precondition(!s.inConversation, "Stop must end the conversation")
      precondition(s.phase == .idle, "Stop must return to idle")
    }

    print("HUD toggle: press-transition actuation, auto-repeat guard, continuing conversation, and release checks passed")
  }
}