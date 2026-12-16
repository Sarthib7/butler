import Foundation
import Observation

enum HUDPhase: Equatable {
  case idle
  case listening
  case working
  case approval
  case done(String)
  case error(String)
}

@MainActor
@Observable
final class HUDState {
  var phase: HUDPhase = .idle
  var inConversation: Bool = false
  var transcript: String = ""
  var audioLevel: Float = 0.08
  var currentActionLabel: String = ""
  var activeTask: ButlerTask?
  var pendingApproval: ButlerApproval?
  var t3Confirmation: String = ""
  var daemonConnected: Bool = false

  private let client: ButlerClient
  private let voice: VoiceRecognizer
  let speaker: VoiceSpeaker
  private var pollTask: Task<Void, Never>?
  private var hideTask: Task<Void, Never>?
  private var permissionsChecked = false
  private var history: [(role: String, text: String)] = []

  var onVisibilityChanged: ((Bool) -> Void)?
  var onCursorBadgeChanged: ((Bool, String) -> Void)?
  var onEdgeGlowChanged: ((EdgeGlowMode) -> Void)?

  init(client: ButlerClient, voice: VoiceRecognizer, speaker: VoiceSpeaker) {
    self.client = client
    self.voice = voice
    self.speaker = speaker
  }

  func checkHealth() {
    Task {
      daemonConnected = await client.health()
    }
  }

  func toggleConversation() {
    if inConversation || phase != .idle {
      endConversation()
    } else {
      startConversation()
    }
  }

  func startConversation() {
    hideTask?.cancel()
    history.removeAll()
    inConversation = true
    beginListeningTurn()
  }

  func endConversation() {
    inConversation = false
    history.removeAll()
    speaker.stop()
    _ = voice.stop()
    pollTask?.cancel()
    if let task = activeTask, !task.isTerminal {
      let taskId = task.id
      Task { _ = await client.stopTask(id: taskId) }
    }
    dismiss()
  }

  private func beginListeningTurn() {
    guard inConversation else { return }
    speaker.stop()
    hideTask?.cancel()
    transcript = ""
    audioLevel = 0.08
    phase = .listening
    onCursorBadgeChanged?(false, "")
    onEdgeGlowChanged?(.listening)
    onVisibilityChanged?(true)

    Task { [weak self] in
      guard let self else { return }
      if !self.permissionsChecked {
        let result = await self.voice.requestPermissions()
        switch result {
        case .success:
          self.permissionsChecked = true
        case .failure(let err):
          self.inConversation = false
          self.showError(err.localizedDescription)
          return
        }
      }
      guard self.inConversation, self.phase == .listening else { return }
      self.voice.start(
        onUpdate: { [weak self] text, level in
          guard let self, self.phase == .listening else { return }
          self.transcript = text
          self.audioLevel = level
          self.onVisibilityChanged?(true)
        },
        onUtteranceComplete: { [weak self] spoken in
          guard let self, self.inConversation else { return }
          self.submitPrompt(spoken)
        },
        onError: { [weak self] message in
          guard let self, self.phase == .listening else { return }
          let lower = message.lowercased()
          if self.inConversation && (lower.contains("no speech") || lower.contains("canceled") || lower.contains("cancelled")) {
            Task { [weak self] in
              try? await Task.sleep(for: .milliseconds(250))
              guard let self, self.inConversation, self.phase == .listening else { return }
              self.beginListeningTurn()
            }
            return
          }
          self.showError(message)
        }
      )
    }
  }

  func submitPrompt(_ prompt: String) {
    let trimmed = prompt.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty else { return }
    _ = voice.stop()
    speaker.stop()
    hideTask?.cancel()
    transcript = trimmed
    currentActionLabel = "Thinking…"
    phase = .working
    onVisibilityChanged?(true)
    onCursorBadgeChanged?(true, "THINKING")
    onEdgeGlowChanged?(.working)

    let promptWithContext = buildContextualPrompt(current: trimmed)
    history.append((role: "User", text: trimmed))
    if history.count > 8 {
      history.removeFirst(history.count - 8)
    }

    Task {
      do {
        let task = try await client.startTask(prompt: promptWithContext)
        daemonConnected = true
        activeTask = task
        startPolling(taskId: task.id)
      } catch {
        daemonConnected = await client.health()
        showError(error.localizedDescription)
      }
    }
  }

  private func buildContextualPrompt(current: String) -> String {
    guard !history.isEmpty else { return current }
    let recent = history.suffix(6).map { "\($0.role): \($0.text)" }.joined(separator: "\n")
    return "Conversation so far:\n\(recent)\n\nLatest user request:\n\(current)"
  }

  private static func shortCursorTag(for text: String) -> String {
    if text.hasPrefix("Open ") { return "OPENING" }
    if text.hasPrefix("Press ") || text.hasPrefix("Click ") || (text.hasPrefix("Move ") && text.hasSuffix(" and click")) { return "CLICKING" }
    if text.hasPrefix("Move ") { return "MOVING" }
    if text.hasPrefix("Type ") { return "TYPING" }
    if text.hasPrefix("Scroll ") { return "SCROLLING" }
    if text.hasPrefix("Inspect ") || text.hasPrefix("Read ") { return "READING" }
    if text.hasPrefix("Trigger ") { return "MENU" }
    return "ACTIVE"
  }

  func takeOver() {
    endConversation()
  }

  func decideApproval(approve: Bool) {
    guard let approval = pendingApproval else { return }
    _ = voice.stop()
    speaker.stop()
    let confirmation = approval.tier == "T3" ? t3Confirmation.trimmingCharacters(in: .whitespacesAndNewlines) : nil
    Task {
      do {
        try await client.decideApproval(digest: approval.digest, approve: approve, confirmation: confirmation)
        t3Confirmation = ""
        pendingApproval = nil
        if activeTask != nil {
          phase = .working
          onVisibilityChanged?(true)
          onCursorBadgeChanged?(true, Self.shortCursorTag(for: currentActionLabel))
          onEdgeGlowChanged?(.working)
        }
      } catch {
        showError(error.localizedDescription)
      }
    }
  }

  func dismiss() {
    hideTask?.cancel()
    pollTask?.cancel()
    pendingApproval = nil
    activeTask = nil
    currentActionLabel = ""
    phase = .idle
    onCursorBadgeChanged?(false, "")
    onEdgeGlowChanged?(.off)
    onVisibilityChanged?(false)
  }

  private func startPolling(taskId: String) {
    pollTask?.cancel()
    pollTask = Task { [weak self] in
      while !Task.isCancelled {
        guard let self else { break }
        try? await Task.sleep(for: .milliseconds(350))
        if Task.isCancelled { break }
        do {
          async let fetchedTask = client.getTask(id: taskId)
          async let fetchedApprovals = client.listApprovals()
          let task = try await fetchedTask
          let approvals = (try? await fetchedApprovals) ?? []
          activeTask = task

          if let approval = approvals.first(where: { $0.taskId == taskId || $0.taskId == nil }) {
            let isNewApproval = pendingApproval != approval
            if isNewApproval {
              pendingApproval = approval
              t3Confirmation = ""
            }
            phase = .approval
            currentActionLabel = approval.readback
            onCursorBadgeChanged?(false, "")
            onEdgeGlowChanged?(.approval)
            onVisibilityChanged?(true)
            if isNewApproval {
              if approval.tier == "T3" {
                speaker.speak("High risk approval needed: \(approval.readback). Type the confirmation code to approve.")
              } else {
                speaker.speak("Approval needed: \(approval.readback). Say approve or decline.") { [weak self] in
                  guard let self, self.inConversation, self.phase == .approval, self.pendingApproval?.digest == approval.digest else { return }
                  self.listenForVoiceApproval(digest: approval.digest)
                }
              }
            }
          } else {
            pendingApproval = nil
            currentActionLabel = task.actions.isEmpty ? "Thinking…" : task.latestReadback
            if task.isTerminal {
              onCursorBadgeChanged?(false, "")
              if task.status == "completed" {
                let summary = task.finalText?.trimmingCharacters(in: .whitespacesAndNewlines)
                let reply = (summary?.isEmpty == false ? summary! : "Done")
                history.append((role: "Butler", text: reply))
                showDone(reply)
              } else if task.status == "stopped" {
                showDone("Stopped. You have control.")
              } else {
                let reason = task.error ?? task.finalText ?? "Task ended with status: \(task.status)"
                showError(reason)
              }
              break
            } else {
              phase = .working
              onVisibilityChanged?(true)
              let tag = task.actions.isEmpty ? "THINKING" : Self.shortCursorTag(for: currentActionLabel)
              onCursorBadgeChanged?(true, tag)
              onEdgeGlowChanged?(.working)
            }
          }
        } catch {
          onCursorBadgeChanged?(false, "")
          showError(error.localizedDescription)
          break
        }
      }
    }
  }

  private func listenForVoiceApproval(digest: String) {
    guard inConversation, phase == .approval, pendingApproval?.digest == digest else { return }
    voice.start(
      silenceSeconds: 0.75,
      onUpdate: { [weak self] text, level in
        guard let self, self.phase == .approval, self.pendingApproval?.digest == digest else { return }
        self.transcript = text
        self.audioLevel = level
        if let decision = Self.parseVoiceApproval(text) {
          _ = self.voice.stop()
          self.decideApproval(approve: decision)
        }
      },
      onUtteranceComplete: { [weak self] spoken in
        guard let self, self.phase == .approval, self.pendingApproval?.digest == digest else { return }
        if let decision = Self.parseVoiceApproval(spoken) {
          self.decideApproval(approve: decision)
        } else {
          self.listenForVoiceApproval(digest: digest)
        }
      },
      onError: { _ in }
    )
  }

  private static func parseVoiceApproval(_ text: String) -> Bool? {
    let lower = text.lowercased().trimmingCharacters(in: .whitespacesAndNewlines)
    if lower.isEmpty { return nil }
    let declineWords = ["decline", "deny", "reject", "cancel", "stop", "nope", "no ", "don't", "do not"]
    if lower == "no" || declineWords.contains(where: { lower.contains($0) }) {
      return false
    }
    let approveWords = ["approve", "approved", "okay", "ok", "yes", "yeah", "yep", "sure", "go ahead", "do it", "confirm", "allow"]
    if approveWords.contains(where: { lower.contains($0) }) {
      return true
    }
    return nil
  }

  private func startBargeInListener(spokenReply: String) {
    guard inConversation else { return }
    let replyLower = spokenReply.lowercased()
    Task { [weak self] in
      try? await Task.sleep(for: .milliseconds(450))
      guard let self, self.inConversation else { return }
      if case .done = self.phase {} else if case .error = self.phase {} else { return }
      self.voice.start(
        silenceSeconds: 2.2,
        onUpdate: { [weak self] text, level in
          guard let self, self.inConversation else { return }
          let clean = text.trimmingCharacters(in: .whitespacesAndNewlines)
          let lower = clean.lowercased()
          if !clean.isEmpty && !replyLower.contains(lower) {
            self.speaker.stop()
            self.phase = .listening
            self.transcript = clean
            self.audioLevel = level
            self.onEdgeGlowChanged?(.listening)
            self.onVisibilityChanged?(true)
          }
        },
        onUtteranceComplete: { [weak self] spoken in
          guard let self, self.inConversation else { return }
          self.speaker.stop()
          self.submitPrompt(spoken)
        },
        onError: { _ in }
      )
    }
  }

  private func showDone(_ message: String) {
    let words = message.split(maxSplits: 5, whereSeparator: \.isWhitespace)
    phase = .done(words.count <= 5 ? message : words.prefix(5).joined(separator: " ") + "…")
    onVisibilityChanged?(true)
    if inConversation {
      onEdgeGlowChanged?(.listening)
      speaker.speak(message) { [weak self] in
        guard let self, self.inConversation else { return }
        if case .done = self.phase {
          _ = self.voice.stop()
          self.beginListeningTurn()
        }
      }
      startBargeInListener(spokenReply: message)
    } else {
      onEdgeGlowChanged?(.off)
      speaker.speak(message)
      scheduleAutoHide(seconds: 4.5)
    }
  }

  private func showError(_ message: String) {
    onCursorBadgeChanged?(false, "")
    phase = .error(message)
    onVisibilityChanged?(true)
    if inConversation {
      onEdgeGlowChanged?(.listening)
      speaker.speak(message) { [weak self] in
        guard let self, self.inConversation else { return }
        if case .error = self.phase {
          _ = self.voice.stop()
          self.beginListeningTurn()
        }
      }
      startBargeInListener(spokenReply: message)
    } else {
      onEdgeGlowChanged?(.off)
      speaker.speak(message)
      scheduleAutoHide(seconds: 6.0)
    }
  }

  private func scheduleAutoHide(seconds: Double) {
    hideTask?.cancel()
    hideTask = Task {
      try? await Task.sleep(for: .seconds(seconds))
      guard !Task.isCancelled else { return }
      if case .done = phase { dismiss() }
      if case .error = phase { dismiss() }
    }
  }
}
