import Foundation

@main
struct HudVoiceApprovalChecks {
  @MainActor static func main() {
    // Regression check: substrings containing "ok" must never auto-approve T2
    for benign in ["look at this", "it is broken", "check the token", "smoke test", "keyboard shortcut", "book a room"] {
      precondition(HUDState.parseVoiceApproval(benign) == nil, "Unexpected approval match for: \(benign)")
    }
    for approve in ["ok", "okay", "yes", "approve", "go ahead", "please do it", "sure, confirm"] {
      precondition(HUDState.parseVoiceApproval(approve) == true, "Expected approval for: \(approve)")
    }
    for decline in ["no", "nope", "decline", "cancel", "stop", "do not approve", "don't do it"] {
      precondition(HUDState.parseVoiceApproval(decline) == false, "Expected decline for: \(decline)")
    }

    // Approval readbacks must not truncate to 5 words
    let readback = "Approval needed: Run shell command git push origin main. Say approve or decline."
    let spoken = VoiceSpeaker.cleanForSpeech(readback, maxWords: 24)
    precondition(spoken.contains("git push origin main"), "Approval readback was truncated: \(spoken)")
    let short = VoiceSpeaker.cleanForSpeech("one two three four five six seven")
    precondition(short == "one two three four five", "Default 5-word cap changed: \(short)")
    print("HUD voice approval & readback checks passed")
  }
}
