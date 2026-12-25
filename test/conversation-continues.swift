import AppKit
import Darwin
import Foundation

/// Scripted loopback daemon so the suite drives HUDState's REAL completion path:
/// startTask -> poll (getTask + listApprovals) -> terminal branch -> showDone ->
/// reply speech completion -> listening again. Loopback only.
private final class ScriptedDaemon: @unchecked Sendable {
  private let lock = NSLock()
  private var listenFD: Int32 = -1
  private(set) var port: UInt16 = 0

  private var terminalAfter = 1
  private var terminalStatus = "completed"
  private var finalText: String? = "All set."
  private var taskError: String?
  private var failStart = false
  private var approval: ButlerApproval?
  private var approvalDecided = false
  private var polls = 0
  private var decisions: [(digest: String, approve: Bool)] = []

  var url: URL { URL(string: "http://127.0.0.1:\(port)")! }
  var recordedDecisions: [(digest: String, approve: Bool)] {
    lock.lock(); defer { lock.unlock() }
    return decisions
  }

  func configure(terminalAfter: Int = 1, status: String = "completed",
                 finalText: String? = "All set.", error: String? = nil,
                 failStart: Bool = false, approval: ButlerApproval? = nil) {
    lock.lock(); defer { lock.unlock() }
    self.terminalAfter = terminalAfter
    self.terminalStatus = status
    self.finalText = finalText
    self.taskError = error
    self.failStart = failStart
    self.approval = approval
    self.approvalDecided = false
    self.polls = 0
  }

  func start() throws {
    listenFD = socket(AF_INET, SOCK_STREAM, 0)
    guard listenFD >= 0 else { throw NSError(domain: "conversation-continues", code: 1) }
    var one: Int32 = 1
    setsockopt(listenFD, SOL_SOCKET, SO_REUSEADDR, &one, socklen_t(MemoryLayout<Int32>.size))
    var addr = sockaddr_in()
    addr.sin_family = sa_family_t(AF_INET)
    addr.sin_port = 0
    addr.sin_addr = in_addr(s_addr: inet_addr("127.0.0.1"))
    let bound = withUnsafePointer(to: &addr) { pointer in
      pointer.withMemoryRebound(to: sockaddr.self, capacity: 1) {
        bind(listenFD, $0, socklen_t(MemoryLayout<sockaddr_in>.size))
      }
    }
    guard bound == 0, listen(listenFD, 8) == 0 else { throw NSError(domain: "conversation-continues", code: 2) }
    var actual = sockaddr_in()
    var length = socklen_t(MemoryLayout<sockaddr_in>.size)
    _ = withUnsafeMutablePointer(to: &actual) { pointer in
      pointer.withMemoryRebound(to: sockaddr.self, capacity: 1) {
        getsockname(listenFD, $0, &length)
      }
    }
    port = UInt16(bigEndian: actual.sin_port)
    let fd = listenFD
    Thread { [weak self] in self?.acceptLoop(fd) }.start()
  }

  func stop() {
    if listenFD >= 0 {
      close(listenFD)
      listenFD = -1
    }
  }

  private func acceptLoop(_ fd: Int32) {
    while true {
      let client = accept(fd, nil, nil)
      guard client >= 0 else { break }
      var noSigPipe: Int32 = 1
      setsockopt(client, SOL_SOCKET, SO_NOSIGPIPE, &noSigPipe, socklen_t(MemoryLayout<Int32>.size))
      let request = readRequest(client)
      let (status, body) = handle(request)
      let response = "HTTP/1.1 \(status) Status\r\nContent-Type: application/json\r\nContent-Length: \(body.utf8.count)\r\nConnection: close\r\n\r\n\(body)"
      _ = response.withCString { pointer in send(client, pointer, strlen(pointer), 0) }
      close(client)
    }
  }

  private func readRequest(_ client: Int32) -> String {
    var data = Data()
    var buffer = [UInt8](repeating: 0, count: 8192)
    let separator = Data("\r\n\r\n".utf8)
    while true {
      let n = recv(client, &buffer, buffer.count, 0)
      if n <= 0 { break }
      data.append(contentsOf: buffer[0..<n])
      if let headerEnd = data.range(of: separator) {
        let headers = String(decoding: data[..<headerEnd.lowerBound], as: UTF8.self)
        let contentLength = headers.split(separator: "\r\n")
          .first { $0.lowercased().hasPrefix("content-length:") }
          .flatMap { Int($0.split(separator: ":")[1].trimmingCharacters(in: .whitespaces)) } ?? 0
        if data.count >= headerEnd.upperBound + contentLength { break }
      }
    }
    return String(decoding: data, as: UTF8.self)
  }

  private func taskJSON(status: String, finalText: String?, error: String?) -> String {
    let ft = finalText.map { "\"\($0)\"" } ?? "null"
    let er = error.map { "\"\($0)\"" } ?? "null"
    return #"{"task":{"id":"abc123","prompt":"p","status":"\#(status)","finalText":\#(ft),"error":\#(er),"actions":[]}}"#
  }

  private func handle(_ request: String) -> (Int, String) {
    let line = request.split(separator: "\r\n", maxSplits: 1).first.map(String.init) ?? ""
    let parts = line.split(separator: " ")
    guard parts.count >= 2 else { return (400, #"{"error":{"message":"bad request"}}"#) }
    let method = String(parts[0])
    let path = String(parts[1])
    lock.lock(); defer { lock.unlock() }
    if method == "POST" && path == "/v1/tasks" {
      if failStart {
        return (500, #"{"error":{"code":"internal_error","message":"start exploded"}}"#)
      }
      polls = 0
      return (200, taskJSON(status: "running", finalText: nil, error: nil))
    }
    if method == "GET" && path.hasPrefix("/v1/tasks/") {
      if approval != nil && !approvalDecided {
        return (200, taskJSON(status: "running", finalText: nil, error: nil))
      }
      polls += 1
      if polls > terminalAfter {
        return (200, taskJSON(status: terminalStatus, finalText: finalText, error: taskError))
      }
      return (200, taskJSON(status: "running", finalText: nil, error: nil))
    }
    if method == "GET" && path == "/v1/approvals" {
      if let a = approval, !approvalDecided {
        let tid = a.taskId.map { "\"\($0)\"" } ?? "null"
        return (200, #"{"approvals":[{"id":\#(a.id),"digest":"\#(a.digest)","readback":"\#(a.readback)","tier":"\#(a.tier)","needsKey":\#(a.needsKey),"taskId":\#(tid)}]}"#)
      }
      return (200, #"{"approvals":[]}"#)
    }
    if method == "POST" && path.hasPrefix("/v1/approvals/") {
      approvalDecided = true
      decisions.append((String(path.dropFirst("/v1/approvals/".count)), request.contains("\"approve\":true")))
      return (200, #"{"ok":true}"#)
    }
    if method == "POST" && path.hasSuffix("/stop") {
      return (200, #"{"ok":true}"#)
    }
    return (404, #"{"error":{"message":"unknown path"}}"#)
  }
}

@main
struct ConversationContinuesChecks {
  /// Mic-state evidence straight from the recognizer's own log lines: the engine
  /// logs "audioEngine started" when the mic opens and "stopped listening" when it
  /// closes. AppLogger.tail reads under the same serial queue as the writes, so a
  /// tail issued after an action sees that action's lines.
  @MainActor
  static func lastMicEvent(since: Date) -> String? {
    let formatter = ISO8601DateFormatter()
    var last: String?
    for line in AppLogger.tail(AppLogger.hudLogURL, maxLines: 400).split(separator: "\n") {
      let isStart = line.contains("audioEngine started")
      let isStop = line.contains("stopped listening")
      guard isStart || isStop, line.hasPrefix("[") else { continue }
      let stamp = String(line.dropFirst().prefix(20))
      guard let date = formatter.date(from: stamp) else { continue }
      // ISO8601Format truncates to whole seconds; allow one second of slack.
      guard date >= since.addingTimeInterval(-1) else { continue }
      last = isStart ? "audioEngine started" : "stopped listening"
    }
    return last
  }

  @MainActor
  static func waitFor(_ label: String, timeout: TimeInterval = 8, _ condition: @MainActor () -> Bool) async throws {
    let deadline = Date().addingTimeInterval(timeout)
    while Date() < deadline {
      if condition() { return }
      try await Task.sleep(for: .milliseconds(25))
    }
    preconditionFailure("Timed out waiting for: \(label)")
  }

  @MainActor
  static func isDone(_ phase: HUDPhase) -> Bool {
    if case .done = phase { return true }
    return false
  }

  @MainActor
  static func isError(_ phase: HUDPhase) -> Bool {
    if case .error = phase { return true }
    return false
  }

  @MainActor
  static func main() async throws {
    signal(SIGPIPE, SIG_IGN)
    let suiteName = "ai.butler.conversationcontinues.\(UUID())"
    let defaults = UserDefaults(suiteName: suiteName)!
    defer { defaults.removePersistentDomain(forName: suiteName) }
    func makeState(url: URL) -> HUDState {
      let settings = AppSettings(defaults: defaults)
      let client = ButlerClient(endpoint: { ButlerEndpoint(url: url, token: "") })
      let speaker = VoiceSpeaker()
      speaker.volume = 0  // silent harness: TTS sequencing without audible output
      return HUDState(client: client, voice: VoiceRecognizer(settings: settings), speaker: speaker)
    }

    let daemon = ScriptedDaemon()
    try daemon.start()
    defer { daemon.stop() }

    // ---- Menu entry, default settings (speech off): turn 1 and turn 2 must both
    // return to listening; the same menu action ("Stop listening") ends it. ----
    do {
      daemon.configure(terminalAfter: 1, finalText: "Done.")
      let s = makeState(url: daemon.url)
      var glows: [EdgeGlowMode] = []
      s.onEdgeGlowChanged = { glows.append($0) }
      // The menu item's action (main.swift talkToButler) after its engine guard.
      s.toggleConversation()
      precondition(s.phase == .listening && s.inConversation, "Menu must open a continuing conversation")
      s.submitPrompt("make a taco list")  // exactly what onUtteranceComplete calls
      try await waitFor("menu: still listening after turn 1") { s.phase == .listening && s.inConversation }
      precondition(glows.last == .listening, "Turn 1 must leave the glow listening")
      s.submitPrompt("add chips")
      try await waitFor("menu: still listening after turn 2") { s.phase == .listening && s.inConversation }
      precondition(s.inConversation, "Task completion must never end the conversation")
      // The same trigger (menu item, now "Stop listening") ends it.
      s.toggleConversation()
      precondition(s.phase == .idle && !s.inConversation && glows.last == .off, "Menu toggle must stop")
      try await Task.sleep(for: .milliseconds(600))
      precondition(s.phase == .idle && !s.inConversation, "Stopping must not resume")
    }

    // ---- Menu entry, speech on: a barge-in mic stays hot while the task runs, but the
    // reply speaks with the mic CLOSED and only speech completion reopens listening.
    // Real poll terminal branch -> showDone. ----
    do {
      daemon.configure(terminalAfter: 1, finalText: "All set. Your taco shopping list is ready for you.")
      let s = makeState(url: daemon.url)
      s.speaker.enabled = true
      var glows: [EdgeGlowMode] = []
      s.onEdgeGlowChanged = { glows.append($0) }
      let startAt = Date()
      s.toggleConversation()
      precondition(s.phase == .listening && s.inConversation)
      try await waitFor("mic opens after menu start") { lastMicEvent(since: startAt) == "audioEngine started" }

      let submitAt = Date()
      s.submitPrompt("make a taco list")
      precondition(s.phase == .working, "Utterance must start working")
      try await waitFor("barge-in mic hot while the task runs") { lastMicEvent(since: submitAt) == "audioEngine started" }

      try await waitFor("reply shown via the real poll path") { isDone(s.phase) }
      precondition(s.inConversation, "Reply must keep the conversation open")
      precondition(glows.last == .listening, "Glow must signal the conversation is live during the reply")
      precondition(lastMicEvent(since: submitAt) == "stopped listening",
                   "Mic must stay closed while Butler speaks the reply")

      try await waitFor("listening resumes after the reply") { s.phase == .listening }
      try await waitFor("mic reopens only after the reply finishes") { lastMicEvent(since: submitAt) == "audioEngine started" }
      precondition(s.inConversation && glows.last == .listening, "Follow-up listening must be live and visible")

      // Turn 2 proves the conversation continues indefinitely, not just once.
      daemon.configure(terminalAfter: 1, finalText: "Added chips.")
      s.submitPrompt("add chips")
      try await waitFor("second reply shown") { isDone(s.phase) }
      try await waitFor("second follow-up listening") { s.phase == .listening && s.inConversation }
      s.takeOver()
      precondition(s.phase == .idle && !s.inConversation && glows.last == .off)
    }

    // ---- Key combo entry: act on the PRESS transition, one toggle per press,
    // auto-repeat ignored; second press stops. Two turns through the real path. ----
    do {
      daemon.configure(terminalAfter: 1, finalText: "Done.")
      let s = makeState(url: daemon.url)
      var glows: [EdgeGlowMode] = []
      s.onEdgeGlowChanged = { glows.append($0) }
      let m = FnKeyMonitor()
      var toggles = 0
      m.onToggle = { toggles += 1; s.toggleConversation() }
      m.onEscapePressed = { s.takeOver() }
      m.handleFlags([.function, .command])  // press only — no release needed
      precondition(toggles == 1 && s.phase == .listening && s.inConversation,
                   "The press transition must start the conversation")
      for _ in 0..<4 { m.handleFlags([.function, .command]) }  // auto-repeat while held
      precondition(toggles == 1 && s.inConversation, "Holding must not re-toggle")
      s.submitPrompt("open notes")
      try await waitFor("keys: still listening after turn 1") { s.phase == .listening && s.inConversation }
      s.submitPrompt("make a list")
      try await waitFor("keys: still listening after turn 2") { s.phase == .listening && s.inConversation }
      precondition(glows.last == .listening)
      m.handleFlags([])  // release must not toggle
      precondition(toggles == 1 && s.inConversation && s.phase == .listening,
                   "Releasing the combo must not end the conversation")
      m.handleFlags([.function, .command])  // second press stops
      precondition(toggles == 2 && s.phase == .idle && !s.inConversation && glows.last == .off,
                   "The second press must stop the conversation")
      try await Task.sleep(for: .milliseconds(600))
      precondition(s.phase == .idle && !s.inConversation, "Second press must not resume")
    }

    // ---- Esc during the reply cancels the pending resume: no hot mic ----
    // "```" cleans to empty speech, so the speaker fires its completion synchronously
    // and the 350ms resume delay is the only thing pending when Esc lands.
    do {
      daemon.configure(terminalAfter: 0, finalText: "```")
      let s = makeState(url: daemon.url)
      s.speaker.enabled = true
      var glows: [EdgeGlowMode] = []
      s.onEdgeGlowChanged = { glows.append($0) }
      s.toggleConversation()
      s.submitPrompt("do it")
      try await waitFor("reply pending") { isDone(s.phase) }
      let escAt = Date()
      s.takeOver()  // exactly what FnKeyMonitor.onEscapePressed calls
      precondition(s.phase == .idle && !s.inConversation)
      try await Task.sleep(for: .milliseconds(700))
      precondition(s.phase == .idle && !s.inConversation, "Esc during the reply must prevent the resume")
      precondition(glows.last == .off, "Esc must leave the glow off")
      precondition(lastMicEvent(since: escAt) != "audioEngine started", "Esc during reply must leave the mic closed")
    }

    // ---- Esc while listening ends the conversation ----
    do {
      daemon.configure(terminalAfter: 1)
      let s = makeState(url: daemon.url)
      var glows: [EdgeGlowMode] = []
      s.onEdgeGlowChanged = { glows.append($0) }
      s.toggleConversation()
      precondition(s.phase == .listening)
      s.takeOver()
      let escAt = Date()
      precondition(s.phase == .idle && !s.inConversation && glows.last == .off)
      try await Task.sleep(for: .milliseconds(600))
      precondition(s.phase == .idle && !s.inConversation, "Esc while listening must not resume")
      precondition(lastMicEvent(since: escAt) != "audioEngine started", "Esc must leave the mic closed")
    }

    // ---- Error ends the conversation and surfaces the message; no resume ----
    do {
      daemon.configure(terminalAfter: 0, status: "failed", error: "The provider exploded")
      let s = makeState(url: daemon.url)
      s.speaker.enabled = true
      var glows: [EdgeGlowMode] = []
      s.onEdgeGlowChanged = { glows.append($0) }
      s.toggleConversation()
      s.submitPrompt("do it")
      try await waitFor("error surfaced") { isError(s.phase) }
      let errAt = Date()
      if case .error(let line) = s.phase {
        precondition(line.contains("provider exploded"), "Error must surface the cause: \(line)")
      }
      precondition(!s.inConversation, "Error must end the conversation")
      precondition(glows.last == .off, "Error must turn the glow off")
      try await Task.sleep(for: .milliseconds(900))
      precondition(isError(s.phase) && !s.inConversation, "A spoken error must not resume listening")
      precondition(lastMicEvent(since: errAt) != "audioEngine started", "Error must leave the mic closed")
      s.takeOver()
    }

    // ---- A failed task start also ends cleanly with a surfaced message ----
    do {
      daemon.configure(failStart: true)
      let s = makeState(url: daemon.url)
      s.toggleConversation()
      s.submitPrompt("do it")
      try await waitFor("start error surfaced") { isError(s.phase) }
      precondition(!s.inConversation, "Start failure must end the conversation")
      try await Task.sleep(for: .milliseconds(500))
      precondition(isError(s.phase) && !s.inConversation, "Start failure must not resume")
      s.takeOver()
    }

    // ---- Approval takes over the pill; the conversation resumes only after resolution ----
    do {
      let approval = ButlerApproval(id: 1, digest: "deadbeef01", readback: "Run ls",
                                    tier: "T2", needsKey: false, taskId: "abc123")
      daemon.configure(terminalAfter: 0, approval: approval)
      let s = makeState(url: daemon.url)
      s.speaker.enabled = true
      var glows: [EdgeGlowMode] = []
      s.onEdgeGlowChanged = { glows.append($0) }
      let m = FnKeyMonitor()
      m.onToggle = { s.toggleConversation() }
      m.handleFlags([.function, .command])
      precondition(s.phase == .listening && s.inConversation)
      s.submitPrompt("list files")
      try await waitFor("approval takes over the pill") { s.phase == .approval && s.pendingApproval != nil }
      precondition(s.inConversation, "Approval must not end the conversation")
      precondition(glows.last == .approval, "Approval must own the glow")
      s.decideApproval(approve: true)
      precondition(s.phase == .working, "Decision must reflect immediately")
      try await waitFor("conversation resumes after approval", timeout: 12) {
        s.pendingApproval == nil && s.phase == .listening && s.inConversation
      }
      precondition(glows.last == .listening, "Post-approval follow-up must be live")
      precondition(daemon.recordedDecisions.contains { $0.digest == "deadbeef01" && $0.approve },
                   "Decision must reach the daemon")
      s.takeOver()
      precondition(s.phase == .idle && !s.inConversation)
    }

    print("Conversation continues: menu and key press keep listening across turns; second press/Esc/error end; approval resumes; mic closed while speaking")
  }
}