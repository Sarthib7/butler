import AppKit
import Foundation

@main
struct ConversationFollowUpChecks {
  @MainActor static func main() async throws {
    let suiteName = "ai.butler.lockedfollowups.\(UUID())"
    let defaults = UserDefaults(suiteName: suiteName)!
    defer { defaults.removePersistentDomain(forName: suiteName) }
    func makeState() -> HUDState {
      let settings = AppSettings(defaults: defaults)
      let client = ButlerClient(endpoint: { ButlerEndpoint(url: ButlerEndpoint.localURL, token: "") })
      let speaker = VoiceSpeaker()
      speaker.volume = 0  // silent harness: TTS sequencing without audible output
      return HUDState(client: client, voice: VoiceRecognizer(settings: settings), speaker: speaker)
    }

    // Every conversation continues: with speech off the reply is shown and the
    // next listening turn starts immediately — no single-command dead end.
    do {
      let s = makeState()
      var glows: [EdgeGlowMode] = []
      s.onEdgeGlowChanged = { glows.append($0) }
      s.startConversation()
      s.showDone("All set")
      precondition(s.inConversation, "Completion must keep the conversation open for follow-ups")
      precondition(s.phase == .listening, "With speech off the next listening turn starts immediately")
      precondition(glows.last == .listening, "Completion must return the glow to listening")
      s.takeOver()
      precondition(!s.inConversation && s.phase == .idle, "Esc must end the conversation")
      precondition(glows.last == .off, "Esc must turn the glow off")
    }

    // Speech-enabled reply: the mic stays closed while the reply speaks,
    // listening resumes only after the reply finishes, and the conversation survives.
    // "```" cleans to empty speech, so the speaker fires its completion
    // synchronously without producing audio; the 350ms resume delay still applies.
    do {
      let s = makeState()
      s.speaker.enabled = true
      var glows: [EdgeGlowMode] = []
      s.onEdgeGlowChanged = { glows.append($0) }
      s.startConversation()
      s.showDone("```")
      precondition(s.inConversation, "Reply must keep the conversation open")
      precondition(s.phase == .done("```"), "Mic must not reopen before the reply finishes")
      try await Task.sleep(for: .milliseconds(500))
      precondition(s.phase == .listening, "Listening must resume after the reply finishes")
      precondition(s.inConversation, "Follow-up listening must stay in the conversation")
      precondition(glows.last == .listening, "Edge glow must return to listening")
      s.takeOver()
      precondition(!s.inConversation && s.phase == .idle, "Esc must still release after a follow-up")
    }

    // Esc while the reply is speaking cancels the pending resume: no hot mic.
    do {
      let s = makeState()
      s.speaker.enabled = true
      var glows: [EdgeGlowMode] = []
      s.onEdgeGlowChanged = { glows.append($0) }
      s.startConversation()
      s.showDone("```")
      precondition(s.phase == .done("```"), "Reply must still be pending before Esc")
      s.takeOver()
      precondition(!s.inConversation && s.phase == .idle)
      try await Task.sleep(for: .milliseconds(500))
      precondition(s.phase == .idle && !s.inConversation,
                   "Esc during the reply must prevent the follow-up resume")
      precondition(glows.last == .off, "Esc must leave the glow off")
    }

    // Error ends the conversation even with speech enabled: no silent retry loop.
    do {
      let s = makeState()
      s.speaker.enabled = true
      s.startConversation()
      s.showError("boom")
      precondition(!s.inConversation, "Error must end the conversation")
      s.takeOver()
    }

    print("Follow-ups: speech-sequenced resume, Esc race, error release, and continuing-conversation checks passed")
  }
}