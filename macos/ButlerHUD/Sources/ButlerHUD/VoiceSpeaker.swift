import AVFoundation
import Foundation

@MainActor
final class VoiceSpeaker: NSObject, AVSpeechSynthesizerDelegate {
  private let synthesizer = AVSpeechSynthesizer()
  private var onFinishedCallback: (@MainActor () -> Void)?
  var enabled: Bool = true

  override init() {
    super.init()
    synthesizer.delegate = self
  }

  func speak(_ rawText: String, maxWords: Int = 5, onFinished: (@MainActor () -> Void)? = nil) {
    guard enabled else {
      onFinished?()
      return
    }
    let text = Self.cleanForSpeech(rawText, maxWords: maxWords)
    guard !text.isEmpty else {
      onFinished?()
      return
    }
    if synthesizer.isSpeaking {
      onFinishedCallback = nil
      synthesizer.stopSpeaking(at: .immediate)
    }
    onFinishedCallback = onFinished
    let utterance = AVSpeechUtterance(string: text)
    utterance.voice = AVSpeechSynthesisVoice(language: "en-US")
    utterance.rate = AVSpeechUtteranceDefaultSpeechRate * 1.06
    synthesizer.speak(utterance)
  }

  func stop() {
    onFinishedCallback = nil
    if synthesizer.isSpeaking {
      synthesizer.stopSpeaking(at: .immediate)
    }
  }

  nonisolated func speechSynthesizer(_ synthesizer: AVSpeechSynthesizer, didFinish utterance: AVSpeechUtterance) {
    Task { @MainActor [weak self] in
      guard let self else { return }
      let callback = self.onFinishedCallback
      self.onFinishedCallback = nil
      callback?()
    }
  }

  nonisolated func speechSynthesizer(_ synthesizer: AVSpeechSynthesizer, didCancel utterance: AVSpeechUtterance) {
    Task { @MainActor [weak self] in
      self?.onFinishedCallback = nil
    }
  }

  static func cleanForSpeech(_ text: String, maxWords: Int = 5) -> String {
    let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
    if trimmed.contains("401") && trimmed.lowercased().contains("auth") {
      return "Butler could not authenticate with the model provider. Check your API key."
    }
    if trimmed.contains("ECONNREFUSED") || trimmed.contains("fetch failed") {
      return "Butler could not reach the model provider."
    }
    let singleLine = trimmed
      .replacingOccurrences(of: "[`*#_]", with: "", options: .regularExpression)
      .replacingOccurrences(of: "\\s+", with: " ", options: .regularExpression)
    let words = singleLine.split(separator: " ")
    if maxWords > 0 && words.count > maxWords {
      return words.prefix(maxWords).joined(separator: " ")
    }
    return singleLine
  }
}
