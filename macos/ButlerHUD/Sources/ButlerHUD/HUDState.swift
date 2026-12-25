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
  var approvalNotice: String = ""
  private var decisionInFlight = false
  private var turnGeneration: UInt64 = 0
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
  var onCursorBadgeChanged: ((CursorBadgeState) -> Void)?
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

  /// One mode: the same trigger starts and stops a continuing conversation.
  /// While it is on, every reply is followed by listening again; only the
  /// trigger, Esc/stop, or an error ends it.
  func toggleConversation() {
    if inConversation {
      endConversation()
    } else {
      if phase != .idle { dismiss() }
      startConversation()
    }
  }

  func startConversation() {
    history.removeAll()
    inConversation = true
    beginListeningTurn()
  }

  func endConversation() {
    history.removeAll()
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
    onCursorBadgeChanged?(.hidden)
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
          self.showError(Self.errorLine(for: err))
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
          // A spoken error must not reopen the mic and repeat a failed startup.
          self.inConversation = false
          self.showError(message)
        }
      )
    }
  }

  func submitPrompt(_ prompt: String) {
    let trimmed = prompt.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty else { return }
    // Barge-in: a new utterance while a task executes interrupts it through the
    // same stop path as Esc (kernel stop event -> provider/shell/browser) before
    // the new prompt runs. A decision in flight owns the task until it resolves.
    var interrupted: ButlerTask?
    if phase == .working, !decisionInFlight, let task = activeTask, !task.isTerminal {
      interrupted = task
    }
    turnGeneration &+= 1
    let generation = turnGeneration
    resumeListeningTask?.cancel()
    _ = voice.stop()
    speaker.stop()
    transcript = trimmed
    currentActionLabel = interrupted == nil ? "Thinking…" : "Interrupting…"
    setPhase(.working)
    onCursorBadgeChanged?(CursorBadgeModel.working(readback: "", hasActions: false))
    onEdgeGlowChanged?(.working)
    if interrupted != nil {
      pollTask?.cancel()
      activeTask = nil
    }

    let promptWithContext = buildContextualPrompt(current: trimmed)
    history.append((role: "User", text: trimmed))
    if history.count > 8 {
      history.removeFirst(history.count - 8)
    }

    Task {
      if let interrupted {
        _ = await client.stopTask(id: interrupted.id)
        // Esc or a newer utterance during the stop round-trip wins.
        guard self.turnGeneration == generation else { return }
      }
      do {
        let task = try await client.startTask(prompt: promptWithContext)
        daemonConnected = true
        activeTask = task
        startPolling(taskId: task.id)
      } catch {
        if let clientError = error as? ButlerClientError, clientError.isTransportFailure {
          daemonConnected = false
        }
        showError(Self.errorLine(for: error))
      }
    }
    // Keep the mic hot while the task executes so the user can barge in; it is
    // closed again before Butler speaks its own reply (speakWithMicClosed).
    if inConversation { beginBargeInListening() }
  }

  /// Barge-in listening: the mic stays hot while a task executes so a spoken
  /// interrupt can stop it and continue the conversation. Callbacks are scoped
  /// to .working; speakWithMicClosed closes the mic before Butler's own TTS,
  /// so Butler's voice can never trigger this.
  private func beginBargeInListening() {
    guard inConversation, phase == .working else { return }
    voice.start(
      onUpdate: { [weak self] text, level in
        guard let self, self.inConversation, self.phase == .working else { return }
        self.audioLevel = level
        if !text.isEmpty { self.transcript = text }
      },
      onUtteranceComplete: { [weak self] spoken in
        guard let self, self.inConversation, self.phase == .working else { return }
        self.submitPrompt(spoken)
      },
      onError: { message in
        // A failed interrupt mic must not kill the running task; the next
        // listening turn surfaces persistent mic errors.
        hudLog("barge-in mic unavailable: \(message)")
      }
    )
  }

  private func buildContextualPrompt(current: String) -> String {
    guard !history.isEmpty else { return current }
    let recent = history.suffix(6).map { "\($0.role): \($0.text)" }.joined(separator: "\n")
    return "Conversation so far:\n\(recent)\n\nLatest user request:\n\(current)"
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
    approvalNotice = ""
    // Immediate feedback: reflect the decision in the pill before the network round trip.
    decisionInFlight = true
    if activeTask != nil {
      currentActionLabel = approve ? "Approved — continuing…" : "Declined — stopping…"
      setPhase(.working)
      onCursorBadgeChanged?(CursorBadgeModel.working(readback: currentActionLabel, hasActions: true))
      onEdgeGlowChanged?(.working)
    }
    Task { [weak self] in
      guard let self else { return }
      defer { self.decisionInFlight = false }
      do {
        try await self.client.decideApproval(digest: approval.digest, approve: approve, confirmation: confirmation)
        self.t3Confirmation = ""
        self.pendingApproval = nil
        if self.activeTask == nil, !self.inConversation { self.dismiss() }
      } catch {
        guard self.phase != .idle else { return }
        // Restore the approval so the user can retry; surface the cause inline.
        self.pendingApproval = approval
        self.approvalNotice = Self.errorLine(for: error)
        self.setPhase(.approval)
        self.onCursorBadgeChanged?(CursorBadgeModel.approval(tier: approval.tier))
        self.onEdgeGlowChanged?(.approval)
      }
    }
  }

  func dismiss() {
    inConversation = false
    turnGeneration &+= 1
    resumeListeningTask?.cancel()
    pollTask?.cancel()
    speaker.stop()
    _ = voice.stop()
    pendingApproval = nil
    approvalNotice = ""
    activeTask = nil
    currentActionLabel = ""
    setPhase(.idle)
    onCursorBadgeChanged?(.hidden)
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
          if Task.isCancelled { break }
          consecutiveErrors = 0
          activeTask = task

          let shownApproval = decisionInFlight ? nil : approvals.first(where: { $0.taskId == taskId || $0.taskId == nil })
          if let approval = shownApproval {
            let isNewApproval = pendingApproval != approval
            if isNewApproval {
              pendingApproval = approval
              t3Confirmation = ""
              approvalNotice = ""
            }
            currentActionLabel = approval.readback
            if phase != .approval {
              setPhase(.approval)
              onEdgeGlowChanged?(.approval)
            }
            if isNewApproval {
              onCursorBadgeChanged?(CursorBadgeModel.approval(tier: approval.tier))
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
              onCursorBadgeChanged?(.hidden)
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
              onCursorBadgeChanged?(CursorBadgeModel.working(readback: currentActionLabel, hasActions: !task.actions.isEmpty))
            }
          }
        } catch {
          if Task.isCancelled { break }
          consecutiveErrors += 1
          if consecutiveErrors >= 3 {
            onCursorBadgeChanged?(.hidden)
            showError(Self.errorLine(for: error))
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

  func showDone(_ message: String) {
    setPhase(.done(Self.conciseReply(message)))
    speakReply(message)
  }

  func showError(_ message: String) {
    inConversation = false
    resumeListeningTask?.cancel()
    pollTask?.cancel()
    _ = voice.stop()
    onCursorBadgeChanged?(.hidden)
    let line = ButlerErrorText.bounded(AppLogger.scrubSecrets(message))
    setPhase(.error(line))
    speakReply(line)
  }

  static func errorLine(for error: Error) -> String {
    if let clientError = error as? ButlerClientError { return clientError.userLine }
    return ButlerErrorText.bounded(AppLogger.scrubSecrets(error.localizedDescription))
  }

  private func speakReply(_ message: String) {
    guard speaker.enabled else {
      if inConversation {
        // No spoken reply: take the next command right away.
        beginListeningTurn()
      } else {
        onEdgeGlowChanged?(.off)
      }
      return
    }
    if inConversation {
      onEdgeGlowChanged?(.listening)
      let replyPhase = phase
      speakWithMicClosed(message) { state in
        guard state.inConversation, state.phase == replyPhase else { return }
        state.beginListeningTurn()
      }
    } else {
      onEdgeGlowChanged?(.off)
      speakWithMicClosed(message)
    }
  }
}