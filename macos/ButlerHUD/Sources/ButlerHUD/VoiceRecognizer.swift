import AVFoundation
import Foundation
import Speech

func hudLog(_ message: String) {
  AppLogger.logHUD(message)
}

@MainActor
final class VoiceRecognizer {
  private let settings: AppSettings
  private let audioEngine = AVAudioEngine()
  private let speechRecognizer = SFSpeechRecognizer(locale: Locale(identifier: "en-US")) ?? SFSpeechRecognizer()
  private var recognitionRequest: SFSpeechAudioBufferRecognitionRequest?
  private var recognitionTask: SFSpeechRecognitionTask?
  private var silenceTimer: Timer?
  private var lastSpeechChangeAt: Date?
  private(set) var latestTranscript = ""
  private var isListening = false
  private var bufferCount = 0
  private var sessionGeneration: UInt64 = 0

  init(settings: AppSettings) {
    self.settings = settings
  }

  // Used for both task dictation and voice approvals. Fail before opening the mic.
  static func makeRequest(supportsOnDevice: Bool, localOnly: Bool) -> SFSpeechAudioBufferRecognitionRequest? {
    guard supportsOnDevice || !localOnly else { return nil }
    let request = SFSpeechAudioBufferRecognitionRequest()
    request.shouldReportPartialResults = true
    request.requiresOnDeviceRecognition = supportsOnDevice
    return request
  }

  func requestPermissions() async -> Result<Void, Error> {
    let micGranted = await withCheckedContinuation { continuation in
      AVCaptureDevice.requestAccess(for: .audio) { granted in
        continuation.resume(returning: granted)
      }
    }
    hudLog("mic permission: \(micGranted)")
    guard micGranted else {
      return .failure(NSError(domain: "ButlerHUD", code: 1, userInfo: [
        NSLocalizedDescriptionKey: "Microphone permission is required. Enable ButlerHUD in System Settings > Privacy & Security > Microphone.",
      ]))
    }

    let speechStatus = await withCheckedContinuation { continuation in
      SFSpeechRecognizer.requestAuthorization { status in
        continuation.resume(returning: status)
      }
    }
    hudLog("speech permission: \(speechStatus.rawValue)")
    guard speechStatus == .authorized else {
      return .failure(NSError(domain: "ButlerHUD", code: 2, userInfo: [
        NSLocalizedDescriptionKey: "Speech Recognition permission is required. Enable ButlerHUD in System Settings > Privacy & Security > Speech Recognition.",
      ]))
    }
    return .success(())
  }

  func start(
    silenceSeconds: TimeInterval = 2.2,
    onUpdate: @escaping @MainActor (String, Float) -> Void,
    onUtteranceComplete: @escaping @MainActor (String) -> Void,
    onError: @escaping @MainActor (String) -> Void
  ) {
    if isListening {
      _ = stop()
    }
    guard let recognizer = speechRecognizer, recognizer.isAvailable else {
      hudLog("speech recognizer unavailable")
      onError("Apple Speech recognizer is not available right now.")
      return
    }

    sessionGeneration &+= 1
    let gen = sessionGeneration
    latestTranscript = ""
    lastSpeechChangeAt = nil
    bufferCount = 0

    guard let request = Self.makeRequest(supportsOnDevice: recognizer.supportsOnDeviceRecognition,
                                         localOnly: settings.onDeviceSpeechOnly) else {
      onError("On-device speech isn’t available. Choose Type a task from the Butler menu.")
      return
    }
    recognitionRequest = request

    audioEngine.stop()
    audioEngine.reset()
    let inputNode = audioEngine.inputNode
    let format = inputNode.outputFormat(forBus: 0)
    hudLog("audio start format sampleRate=\(format.sampleRate) channels=\(format.channelCount) onDevice=\(recognizer.supportsOnDeviceRecognition)")
    guard format.sampleRate > 0 && format.channelCount > 0 else {
      recognitionRequest = nil
      onError("No active microphone input found (sampleRate=0).")
      return
    }

    var lastLevelAt: CFAbsoluteTime = 0
    inputNode.removeTap(onBus: 0)
    inputNode.installTap(onBus: 0, bufferSize: 1024, format: format) { [weak self] buffer, _ in
      request.append(buffer)
      let now = CFAbsoluteTimeGetCurrent()
      if now - lastLevelAt < 0.05 { return }
      lastLevelAt = now
      let level = Self.rmsLevel(buffer: buffer)
      Task { @MainActor [weak self] in
        guard let self, self.isListening, self.sessionGeneration == gen else { return }
        self.bufferCount += 1
        if self.bufferCount == 1 || self.bufferCount == 50 {
          hudLog("audio buffer #\(self.bufferCount) level=\(level)")
        }
        onUpdate(self.latestTranscript, level)
      }
    }

    audioEngine.prepare()
    do {
      try audioEngine.start()
      isListening = true
      hudLog("audioEngine started")
    } catch {
      hudLog("audioEngine start failed: \(error.localizedDescription)")
      inputNode.removeTap(onBus: 0)
      recognitionRequest = nil
      onError("Could not start microphone: \(error.localizedDescription)")
      return
    }

    silenceTimer?.invalidate()
    silenceTimer = Timer.scheduledTimer(withTimeInterval: 0.2, repeats: true) { [weak self] _ in
      Task { @MainActor [weak self] in
        guard let self, self.isListening, self.sessionGeneration == gen, let lastChange = self.lastSpeechChangeAt else { return }
        let trimmed = self.latestTranscript.trimmingCharacters(in: .whitespacesAndNewlines)
        let wordCount = trimmed.split(separator: " ").count
        let neededPause = wordCount <= 2 ? max(silenceSeconds, 1.1) : silenceSeconds
        if !trimmed.isEmpty && Date().timeIntervalSince(lastChange) >= neededPause {
          hudLog("end of speech detected")
          let spoken = self.stop()
          if !spoken.isEmpty {
            onUtteranceComplete(spoken)
          }
        }
      }
    }

    recognitionTask = recognizer.recognitionTask(with: request) { [weak self] result, error in
      let text = result?.bestTranscription.formattedString
      let isFinal = result?.isFinal ?? false
      let errorMessage = error?.localizedDescription
      Task { @MainActor [weak self] in
        guard let self, self.isListening, self.sessionGeneration == gen else { return }
        if let text, !text.isEmpty {
          if text != self.latestTranscript {
            self.latestTranscript = text
            self.lastSpeechChangeAt = Date()
          }
          onUpdate(text, 0.35)
          if isFinal {
            hudLog("speech recognition finished")
            let spoken = self.stop()
            if !spoken.isEmpty {
              onUtteranceComplete(spoken)
            }
          }
        } else if let errorMessage {
          hudLog("speech recognition failed")
          let spoken = self.stop()
          if !spoken.isEmpty {
            onUtteranceComplete(spoken)
          } else {
            onError(errorMessage)
          }
        }
      }
    }
  }

  @discardableResult
  func stop() -> String {
    sessionGeneration &+= 1
    silenceTimer?.invalidate()
    silenceTimer = nil
    lastSpeechChangeAt = nil
    guard isListening else { return latestTranscript.trimmingCharacters(in: .whitespacesAndNewlines) }
    isListening = false
    audioEngine.stop()
    audioEngine.inputNode.removeTap(onBus: 0)
    recognitionRequest?.endAudio()
    recognitionTask?.finish()
    recognitionRequest = nil
    recognitionTask = nil
    hudLog("stopped listening")
    return latestTranscript.trimmingCharacters(in: .whitespacesAndNewlines)
  }

  private nonisolated static func rmsLevel(buffer: AVAudioPCMBuffer) -> Float {
    guard let channelData = buffer.floatChannelData?[0] else { return 0 }
    let frames = Int(buffer.frameLength)
    if frames == 0 { return 0 }
    var sum: Float = 0
    for index in 0..<frames {
      let sample = channelData[index]
      sum += sample * sample
    }
    let rms = sqrt(sum / Float(frames))
    return min(1.0, max(0.05, rms * 14.0))
  }
}
