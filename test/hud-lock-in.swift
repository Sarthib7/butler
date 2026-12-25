import AppKit
import Foundation

@main
struct HudLockInChecks {
  @MainActor static func main() throws {
    // ---- FnKeyMonitor: double-tap of the Fn+Cmd/Ctrl combo locks hands-free ----

    // Double-tap within the window: first release fires talk, second fires lock.
    do {
      let m = FnKeyMonitor()
      var toggles = 0, locks = 0
      var t: CFAbsoluteTime = 1000
      m.onToggle = { toggles += 1 }
      m.onLockToggled = { locks += 1 }
      m.now = { t }
      m.handleFlags([.function, .command]); m.handleFlags([])
      precondition(toggles == 1 && locks == 0, "First clean release must fire talk only")
      t += 0.1
      m.handleFlags([.function, .command]); m.handleFlags([])
      precondition(locks == 1, "Double-tap within the window must lock")
      precondition(toggles == 1, "Second tap of a double-tap must not re-fire talk")
    }

    // Single tap never locks.
    do {
      let m = FnKeyMonitor()
      var toggles = 0, locks = 0
      var t: CFAbsoluteTime = 1000
      m.onToggle = { toggles += 1 }
      m.onLockToggled = { locks += 1 }
      m.now = { t }
      m.handleFlags([.function, .command]); m.handleFlags([])
      t += 5
      precondition(toggles == 1, "Single tap must fire talk")
      precondition(locks == 0, "Single tap must not lock")
    }

    // Slow second tap is two separate talk toggles, not a lock.
    do {
      let m = FnKeyMonitor()
      var toggles = 0, locks = 0
      var t: CFAbsoluteTime = 1000
      m.onToggle = { toggles += 1 }
      m.onLockToggled = { locks += 1 }
      m.now = { t }
      m.handleFlags([.function, .command]); m.handleFlags([])
      t += 0.5
      m.handleFlags([.function, .command]); m.handleFlags([])
      precondition(locks == 0, "Slow second tap must not lock")
      precondition(toggles == 2, "Slow taps must each fire talk")
    }

    // Extra modifier dirties the combo and suppresses both talk and lock.
    do {
      let m = FnKeyMonitor()
      var toggles = 0, locks = 0
      var t: CFAbsoluteTime = 1000
      m.onToggle = { toggles += 1 }
      m.onLockToggled = { locks += 1 }
      m.now = { t }
      m.handleFlags([.function, .command]); m.handleFlags([])
      precondition(toggles == 1 && locks == 0)
      t += 0.1
      m.handleFlags([.function, .command])
      m.handleFlags([.function, .command, .shift])
      m.handleFlags([])
      precondition(toggles == 1, "Dirty release must not fire talk")
      precondition(locks == 0, "Dirty combo must suppress lock")
    }

    // ---- HUDState: locked flag and its transitions ----

    let suiteName = "ai.butler.hudlock.\(UUID())"
    let defaults = UserDefaults(suiteName: suiteName)!
    defer { defaults.removePersistentDomain(forName: suiteName) }
    func makeState() -> HUDState {
      let settings = AppSettings(defaults: defaults)
      let client = ButlerClient(endpoint: { ButlerEndpoint(url: ButlerEndpoint.localURL, token: "") })
      return HUDState(client: client, voice: VoiceRecognizer(settings: settings), speaker: VoiceSpeaker())
    }

    // Lock-in enters listening, lights the edge glow, and ignores talk release.
    do {
      let s = makeState()
      var glows: [EdgeGlowMode] = []
      s.onEdgeGlowChanged = { glows.append($0) }
      precondition(!s.locked, "locked must default to false")
      s.lockIn()
      precondition(s.locked, "lockIn must set locked")
      precondition(s.phase == .listening, "lockIn must enter the listening phase")
      precondition(glows.last == .listening, "Edge glow must be listening while locked")
      precondition(s.inConversation, "lockIn must open the conversation")
      s.toggleConversation()
      precondition(s.locked && s.phase == .listening && s.inConversation,
                   "Release-of-talk must not end listening while locked")
    }

    // Esc always releases the lock.
    do {
      let s = makeState()
      var glows: [EdgeGlowMode] = []
      s.onEdgeGlowChanged = { glows.append($0) }
      s.lockIn()
      precondition(s.locked)
      s.takeOver()
      precondition(!s.locked, "Esc must clear locked")
      precondition(s.phase == .idle, "Esc must stop to idle")
      precondition(glows.last == .off, "Esc must turn the glow off")
    }

    // Locked completion keeps the lock and resumes listening for follow-ups.
    do {
      let s = makeState()
      var glows: [EdgeGlowMode] = []
      s.onEdgeGlowChanged = { glows.append($0) }
      s.lockIn()
      precondition(s.locked)
      s.showDone("All set")
      precondition(s.locked, "Task completion must keep the lock for follow-ups")
      precondition(s.inConversation, "Follow-ups must keep the conversation open")
      precondition(s.phase == .listening, "With speech off the next listening turn starts immediately")
      precondition(glows.last == .listening, "Edge glow must return to listening")
      s.showDone("Second done")
      s.showDone("Third done")
      precondition(s.locked && s.phase == .listening, "Repeated follow-ups must keep the lock")
      s.takeOver()
      precondition(!s.locked && s.phase == .idle && !s.inConversation, "Esc must still end everything")
      precondition(glows.last == .off, "Esc must turn the glow off")
    }

    // Error auto-releases the lock.
    do {
      let s = makeState()
      s.lockIn()
      precondition(s.locked)
      s.showError("boom")
      precondition(!s.locked, "Error must auto-release the lock")
    }

    // Stop auto-releases the lock.
    do {
      let s = makeState()
      s.lockIn()
      precondition(s.locked)
      s.endConversation()
      precondition(!s.locked, "Stop must auto-release the lock")
      precondition(s.phase == .idle, "Stop must return to idle")
    }

    print("HUD lock-in: double-tap lock, talk preservation, follow-up resume, and release checks passed")
  }
}
