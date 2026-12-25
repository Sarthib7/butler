import AVFoundation
import Foundation
import Speech

@main
struct HudVoiceApprovalChecks {
  @MainActor static func main() {
    precondition(VoiceRecognizer.makeRequest(supportsOnDevice: false, localOnly: true) == nil)
    for localOnly in [false, true] {
      let request = VoiceRecognizer.makeRequest(supportsOnDevice: true, localOnly: localOnly)
      precondition(request?.requiresOnDeviceRecognition == true)
    }
    precondition(VoiceRecognizer.makeRequest(supportsOnDevice: false, localOnly: false)?.requiresOnDeviceRecognition == false)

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

    // Speech cleanup keeps the full text when the user enables voice.
    let readback = "Approval needed: Run shell command git push origin main. Say approve or decline."
    let spoken = VoiceSpeaker.cleanForSpeech(readback)
    precondition(spoken == readback, "Approval readback was truncated: \(spoken)")
    let full = VoiceSpeaker.cleanForSpeech("one two three four five six seven")
    precondition(full == "one two three four five six seven", "Full reply was truncated: \(full)")
    let cleaned = VoiceSpeaker.cleanForSpeech("**Done.**  All `tasks` finished.")
    precondition(cleaned == "Done. All tasks finished.", "Unexpected cleanup: \(cleaned)")

    // Voice is off by default and a disabled speaker finishes immediately without audio.
    let speaker = VoiceSpeaker()
    precondition(!speaker.enabled)
    var finished = false
    speaker.speak("This should not be spoken.") { finished = true }
    precondition(finished, "Disabled speaker did not finish immediately")

    // Text-first reply formatter normalizes whitespace and applies word and character caps.
    precondition(HUDState.conciseReply("  OK.  ") == "OK.")
    precondition(HUDState.conciseReply("first\n  second\tthird") == "first second third")
    precondition(HUDState.conciseReply("   ") == "Done")
    let fiftyFive = (1...55).map { "w\($0)" }.joined(separator: " ")
    precondition(HUDState.conciseReply(fiftyFive) == fiftyFive)
    let sixtyFive = (1...65).map { "w\($0)" }.joined(separator: " ")
    let capped = HUDState.conciseReply(sixtyFive)
    precondition(capped.hasSuffix("…"), "Word cap did not add an ellipsis")
    precondition(capped.dropLast().split(separator: " ").count == 60, "Word cap count mismatch: \(capped)")
    let longToken = String(repeating: "a", count: 400)
    let charCapped = HUDState.conciseReply(longToken)
    precondition(charCapped.count == 361 && charCapped.hasSuffix("…"), "Character cap mismatch: \(charCapped.count)")
    let exact = String(repeating: "b", count: 360)
    precondition(HUDState.conciseReply(exact) == exact)

    print("HUD voice approval, text-first reply, and single-voice checks passed")
  }
}
