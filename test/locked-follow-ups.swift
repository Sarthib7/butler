import AppKit
import Foundation

@main
struct LockedFollowUpChecks {
  @MainActor static func main() async throws {
    let suiteName = "ai.butler.lockedfollowups.\(UUID())"
    let defaults = UserDefaults(suiteName: suiteName)!
    defer { defaults.removePersistentDomain(forName: suiteName) }
    func makeState() -> HUDState {
      let settings = AppSettings(defaults: defaults)
      let client = ButlerClient(endpoint: { ButlerEndpoint(url: ButlerEndpoint.localURL, token: "") })
      return HUDState(client: client, voice: VoiceRecognizer(settings: settings), speaker: VoiceSpeaker())
    }

    // Unlocked single-command behavior is unchanged: one command, reply, done.
    do {
      let s = makeState()
      var glows: [EdgeGlowMode] = []
      s.onEdgeGlowChanged = { glows.append($0) }
      s.startConversation()
      precondition(!s.locked)
      s.showDone("All set")
      precondition(!s.locked && !s.inConversation, "Unlocked completion must end the conversation")
      precondition(s.phase == .done("All set"), "Unlocked completion must show the reply")
      precondition(glows.last == .off, "Unlocked completion must turn the glow off")
    }

    // Speech-enabled locked reply: the mic stays closed while the reply speaks,
    // listening resumes only after the reply finishes, and the lock survives.
    // "```" cleans to empty speech, so the speaker fires its completion
    // synchronously without producing audio; the 350ms resume delay still applies.
    do {
      let s = makeState()
      s.speaker.enabled = true
      var glows: [EdgeGlowMode] = []
      s.onEdgeGlowChanged = { glows.append($0) }
      s.lockIn()
      s.showDone("```")
      precondition(s.locked, "Locked reply must keep the lock")
      precondition(s.inConversation, "Locked reply must keep the conversation open")
      precondition(s.phase == .done("```"), "Mic must not reopen before the reply finishes")
      try await Task.sleep(for: .milliseconds(500))
      precondition(s.phase == .listening, "Listening must resume after the reply finishes")
      precondition(s.locked && s.inConversation, "Follow-up listening must stay locked")
      precondition(glows.last == .listening, "Edge glow must return to listening")
      s.takeOver()
      precondition(!s.locked && s.phase == .idle, "Esc must still release after a follow-up")
    }

    // Esc while the reply is speaking cancels the pending resume: no hot mic.
    do {
      let s = makeState()
      s.speaker.enabled = true
      var glows: [EdgeGlowMode] = []
      s.onEdgeGlowChanged = { glows.append($0) }
      s.lockIn()
      s.showDone("```")
      precondition(s.phase == .done("```"), "Reply must still be pending before Esc")
      s.takeOver()
      precondition(!s.locked && s.phase == .idle)
      try await Task.sleep(for: .milliseconds(500))
      precondition(s.phase == .idle && !s.inConversation && !s.locked,
                   "Esc during the reply must prevent the follow-up resume")
      precondition(glows.last == .off, "Esc must leave the glow off")
    }

    // Error releases the lock even with speech enabled: no silent retry loop.
    do {
      let s = makeState()
      s.speaker.enabled = true
      s.lockIn()
      precondition(s.locked)
      s.showError("boom")
      precondition(!s.locked, "Error must auto-release the lock")
      s.takeOver()
    }

    print("Locked follow-ups: speech-sequenced resume, Esc race, and unlocked single-command checks passed")
  }
}
