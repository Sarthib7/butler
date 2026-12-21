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
  private(set) var phase: HUDPhase = .idle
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
  private var resumeListeningTask: Task<Void, Never>?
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

  private func setPhase(_ next: HUDPhase) {
    guard phase != next else { return }
    phase = next
    onVisibilityChanged?(next != .idle)
  }

  func checkHealth() {
    Task {
      daemonConnected = await client.health()
    }
  }

  private var showsReply: Bool {
    switch phase {
    case .done, .error: return true
    default: return false
    }
  }

  func toggleConversation() {
    if inConversation {
      endConversation()
    } else if showsReply {
      dismiss()
      startConversation()
    } else if phase != .idle {
      endConversation()
    } else {
      startConversation()
    }
  }

  func startConversation() {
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
    transcript = ""
    audioLevel = 0.08
    setPhase(.listening)
    onCursorBadgeChanged?(false, "")
    onEdgeGlowChanged?(.listening)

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
    resumeListeningTask?.cancel()
    _ = voice.stop()
    speaker.stop()
    transcript = trimmed
    currentActionLabel = "Thinking…"
    setPhase(.working)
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
    if text.hasPrefix("Drag ") { return "DRAGGING" }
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
    resumeListeningTask?.cancel()
    _ = voice.stop()
    speaker.stop()
    let confirmation = approval.tier == "T3" ? t3Confirmation.trimmingCharacters(in: .whitespacesAndNewlines) : nil
    Task {
      do {
        try await client.decideApproval(digest: approval.digest, approve: approve, confirmation: confirmation)
        t3Confirmation = ""
        pendingApproval = nil
        if activeTask != nil {
          setPhase(.working)
          onCursorBadgeChanged?(true, Self.shortCursorTag(for: currentActionLabel))
          onEdgeGlowChanged?(.working)
        }
      } catch {
        showError(error.localizedDescription)
      }
    }
  }

  func dismiss() {
    resumeListeningTask?.cancel()
    pollTask?.cancel()
    pendingApproval = nil
    activeTask = nil
    currentActionLabel = ""
    setPhase(.idle)
    onCursorBadgeChanged?(false, "")
    onEdgeGlowChanged?(.off)
  }

  private func startPolling(taskId: String) {
    pollTask?.cancel()
    pollTask = Task { [weak self] in
      var consecutiveErrors = 0
      while !Task.isCancelled {
        guard let self else { break }
        try? await Task.sleep(for: .milliseconds(350))
        if Task.isCancelled { break }
        do {
          async let fetchedTask = client.getTask(id: taskId)
          async let fetchedApprovals = client.listApprovals()
          let task = try await fetchedTask
          let approvals = (try? await fetchedApprovals) ?? []
          consecutiveErrors = 0
          activeTask = task

          if let approval = approvals.first(where: { $0.taskId == taskId || $0.taskId == nil }) {
            let isNewApproval = pendingApproval != approval
            if isNewApproval {
              pendingApproval = approval
              t3Confirmation = ""
            }
            currentActionLabel = approval.readback
            if phase != .approval {
              setPhase(.approval)
              onCursorBadgeChanged?(false, "")
              onEdgeGlowChanged?(.approval)
            }
            if isNewApproval {
              if approval.tier == "T3" {
                speakWithMicClosed("High risk approval needed: \(approval.readback). Type the confirmation code to approve.")
              } else {
                speakWithMicClosed("Approval needed: \(approval.readback). Say approve or decline.") { state in
                  state.listenForVoiceApproval(digest: approval.digest)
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
              if phase != .working {
                setPhase(.working)
                onEdgeGlowChanged?(.working)
              }
              let tag = task.actions.isEmpty ? "THINKING" : Self.shortCursorTag(for: currentActionLabel)
              onCursorBadgeChanged?(true, tag)
            }
          }
        } catch {
          consecutiveErrors += 1
          if consecutiveErrors >= 3 {
            onCursorBadgeChanged?(false, "")
            showError(error.localizedDescription)
            break
          }
          try? await Task.sleep(for: .seconds(1))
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

  static func parseVoiceApproval(_ text: String) -> Bool? {
    let words = text.lowercased()
      .split { !$0.isLetter && $0 != "'" }
      .map(String.init)
    if words.isEmpty { return nil }
    let joined = words.joined(separator: " ")
    let declineSingle: Set<String> = ["decline", "deny", "reject", "cancel", "stop", "nope", "no", "don't"]
    let declinePhrases = ["do not"]
    if words.contains(where: { declineSingle.contains($0) }) || declinePhrases.contains(where: { joined.contains($0) }) {
      return false
    }
    let approveSingle: Set<String> = ["approve", "approved", "okay", "ok", "yes", "yeah", "yep", "sure", "confirm", "allow"]
    let approvePhrases = ["go ahead", "do it"]
    if words.contains(where: { approveSingle.contains($0) }) || approvePhrases.contains(where: { joined.contains($0) }) {
      return true
    }
    return nil
  }

  private func speakWithMicClosed(_ message: String, resume: ((HUDState) -> Void)? = nil) {
    resumeListeningTask?.cancel()
    _ = voice.stop()
    guard let resume else {
      speaker.speak(message)
      return
    }
    speaker.speak(message) { [weak self] in
      self?.resumeListeningTask = Task { @MainActor [weak self] in
        try? await Task.sleep(for: .milliseconds(350))
        guard !Task.isCancelled, let self, self.inConversation else { return }
        resume(self)
      }
    }
  }

  static func conciseReply(_ message: String) -> String {
    let cleaned = message
      .split(whereSeparator: \.isWhitespace)
      .joined(separator: " ")
    guard !cleaned.isEmpty else { return "Done" }
    var text = cleaned
    var truncated = false
    let words = text.split(separator: " ")
    if words.count > 60 {
      text = words.prefix(60).joined(separator: " ")
      truncated = true
    }
    if text.count > 360 {
      text = String(text.prefix(360)).trimmingCharacters(in: .whitespacesAndNewlines)
      truncated = true
    }
    return truncated ? text + "…" : text
  }

  private func showDone(_ message: String) {
    setPhase(.done(Self.conciseReply(message)))
    speakReply(message)
  }

  private func showError(_ message: String) {
    onCursorBadgeChanged?(false, "")
    setPhase(.error(message))
    speakReply(message)
  }

  private func speakReply(_ message: String) {
    guard speaker.enabled else {
      if inConversation { inConversation = false }
      onEdgeGlowChanged?(.off)
      return
    }
    if inConversation {
      onEdgeGlowChanged?(.listening)
      let replyPhase = phase
      speakWithMicClosed(message) { state in
        guard state.phase == replyPhase else { return }
        state.beginListeningTurn()
      }
    } else {
      onEdgeGlowChanged?(.off)
      speakWithMicClosed(message)
    }
  }
}
