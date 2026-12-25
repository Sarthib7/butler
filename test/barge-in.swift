import AppKit
import Darwin
import Foundation

/// Scripted loopback daemon for barge-in: assigns a fresh hex id per task,
/// records every start prompt and every /stop hit, and can delay the stop
/// response to exercise the Esc-during-interrupt race. Loopback only.
private final class BargeInDaemon: @unchecked Sendable {
  private let lock = NSLock()
  private var listenFD: Int32 = -1
  private(set) var port: UInt16 = 0

  private var nextId = 0
  private var stoppedIds: Set<String> = []
  private var polls: [String: Int] = [:]
  private var terminalAfter = 100
  private var finalText = "All set."
  private var stopDelay: TimeInterval = 0
  private var starts: [String] = []
  private var stops: [String] = []
  private var taskIds: [String] = []

  var url: URL { URL(string: "http://127.0.0.1:\(port)")! }
  var recordedStarts: [String] { lock.lock(); defer { lock.unlock() }; return starts }
  var recordedStops: [String] { lock.lock(); defer { lock.unlock() }; return stops }
  var recordedTaskIds: [String] { lock.lock(); defer { lock.unlock() }; return taskIds }

  func configure(terminalAfter: Int = 100, finalText: String = "All set.", stopDelay: TimeInterval = 0) {
    lock.lock(); defer { lock.unlock() }
    self.terminalAfter = terminalAfter
    self.finalText = finalText
    self.stopDelay = stopDelay
    nextId = 0
    stoppedIds = []
    polls = [:]
    starts = []
    stops = []
    taskIds = []
  }

  /// Let the current task finish after N more polls without resetting records.
  func armCompletion(afterPolls: Int, finalText: String) {
    lock.lock(); defer { lock.unlock() }
    terminalAfter = afterPolls
    self.finalText = finalText
  }

  func start() throws {
    listenFD = socket(AF_INET, SOCK_STREAM, 0)
    guard listenFD >= 0 else { throw NSError(domain: "barge-in", code: 1) }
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
    guard bound == 0, listen(listenFD, 8) == 0 else { throw NSError(domain: "barge-in", code: 2) }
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

  private func taskJSON(id: String, status: String, finalText: String?) -> String {
    let ft = finalText.map { "\"\($0)\"" } ?? "null"
    return #"{"task":{"id":"\#(id)","prompt":"p","status":"\#(status)","finalText":\#(ft),"error":null,"actions":[]}}"#
  }

  private func handle(_ request: String) -> (Int, String) {
    let line = request.split(separator: "\r\n", maxSplits: 1).first.map(String.init) ?? ""
    let parts = line.split(separator: " ")
    guard parts.count >= 2 else { return (400, #"{"error":{"message":"bad request"}}"#) }
    let method = String(parts[0])
    let path = String(parts[1])
    lock.lock(); defer { lock.unlock() }
    if method == "POST" && path == "/v1/tasks" {
      var prompt = ""
      if let bodyStart = request.range(of: "\r\n\r\n") {
        let body = Data(request[bodyStart.upperBound...].utf8)
        if let json = try? JSONSerialization.jsonObject(with: body) as? [String: Any] {
          prompt = json["prompt"] as? String ?? ""
        }
      }
      nextId += 1
      let id = String(format: "%06x", nextId)
      taskIds.append(id)
      starts.append(prompt)
      polls[id] = 0
      return (200, taskJSON(id: id, status: "running", finalText: nil))
    }
    if method == "GET" && path.hasPrefix("/v1/tasks/") {
      let id = String(path.dropFirst("/v1/tasks/".count))
      if stoppedIds.contains(id) {
        return (200, taskJSON(id: id, status: "stopped", finalText: nil))
      }
      let count = (polls[id] ?? 0) + 1
      polls[id] = count
      if count > terminalAfter {
        return (200, taskJSON(id: id, status: "completed", finalText: finalText))
      }
      return (200, taskJSON(id: id, status: "running", finalText: nil))
    }
    if method == "GET" && path == "/v1/approvals" {
      return (200, #"{"approvals":[]}"#)
    }
    if method == "POST" && path.hasSuffix("/stop") {
      let id = String(path.dropFirst("/v1/tasks/".count).dropLast("/stop".count))
      stoppedIds.insert(id)
      stops.append(id)
      let delay = stopDelay
      lock.unlock()
      if delay > 0 { Thread.sleep(forTimeInterval: delay) }
      lock.lock()
      return (200, #"{"ok":true}"#)
    }
    return (404, #"{"error":{"message":"unknown path"}}"#)
  }
}

@main
struct BargeInChecks {
  /// Mic-state evidence straight from the recognizer's own log lines, the same
  /// technique as conversation-continues: "audioEngine started" = mic open,
  /// "stopped listening" = mic closed.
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
    fputs("RED/GREEN failure: Timed out waiting for: \(label)\n", stderr)
    fflush(stderr)
    preconditionFailure("Timed out waiting for: \(label)")
  }

  @MainActor
  static func isDone(_ phase: HUDPhase) -> Bool {
    if case .done = phase { return true }
    return false
  }

  @MainActor
  static func main() async throws {
    signal(SIGPIPE, SIG_IGN)
    let suiteName = "ai.butler.bargein.\(UUID())"
    let defaults = UserDefaults(suiteName: suiteName)!
    defer { defaults.removePersistentDomain(forName: suiteName) }
    func makeState(url: URL) -> HUDState {
      let settings = AppSettings(defaults: defaults)
      let client = ButlerClient(endpoint: { ButlerEndpoint(url: url, token: "") })
      let speaker = VoiceSpeaker()
      speaker.volume = 0  // silent harness: TTS sequencing without audible output
      return HUDState(client: client, voice: VoiceRecognizer(settings: settings), speaker: speaker)
    }

    let daemon = BargeInDaemon()
    try daemon.start()
    defer { daemon.stop() }

    // ---- Speaking during .working: the mic stays hot, the interrupting
    // utterance stops the running task through the daemon stop path, and the
    // conversation continues with the new prompt as the next turn. ----
    do {
      daemon.configure(terminalAfter: 100)  // task 1 never finishes on its own
      let s = makeState(url: daemon.url)
      s.speaker.enabled = true
      var glows: [EdgeGlowMode] = []
      s.onEdgeGlowChanged = { glows.append($0) }
      let convStart = Date()
      s.toggleConversation()
      precondition(s.phase == .listening && s.inConversation, "Trigger must open the conversation")
      try await waitFor("mic opens for the listening turn") { lastMicEvent(since: convStart) == "audioEngine started" }

      let submitAt = Date()
      s.submitPrompt("open notes and write a taco list")
      precondition(s.phase == .working && s.inConversation, "Utterance must start working")
      try await waitFor("task 1 reaches the daemon") { daemon.recordedTaskIds.count == 1 }
      try await waitFor("mic stays hot while the task executes (barge-in)") {
        s.phase == .working && lastMicEvent(since: submitAt) == "audioEngine started"
      }
      let firstId = daemon.recordedTaskIds[0]
      precondition(daemon.recordedStops.isEmpty, "Nothing may be stopped before the interrupt")

      // Exactly what the barge-in recognizer's onUtteranceComplete calls.
      let interruptAt = Date()
      s.submitPrompt("actually make it a shopping list instead")
      try await waitFor("interrupt stops the running task") { daemon.recordedStops.contains(firstId) }
      try await waitFor("interrupt starts the next turn") { daemon.recordedTaskIds.count == 2 }
      let secondId = daemon.recordedTaskIds[1]
      precondition(secondId != firstId, "The next turn must be a fresh task")
      try await waitFor("new task is polled") { s.activeTask?.id == secondId }
      precondition(s.phase == .working && s.inConversation, "Barge-in must continue the conversation, not end it")
      precondition(s.transcript == "actually make it a shopping list instead", "Pill must show the interrupting utterance")
      precondition(glows.last == .working, "Glow must stay working through the interrupt")
      try await waitFor("mic hot again during the new task") { lastMicEvent(since: interruptAt) == "audioEngine started" }
      precondition(daemon.recordedStarts.count == 2, "Only the two user prompts may start tasks")

      // Let task 2 finish: its reply (not the interrupted task's) is shown,
      // the mic closes while Butler speaks, and listening resumes afterwards.
      daemon.armCompletion(afterPolls: 0, finalText: "Shopping list ready.")
      try await waitFor("new task's reply shown") { isDone(s.phase) }
      if case .done(let reply) = s.phase {
        precondition(reply.contains("Shopping list ready"), "Reply must come from the NEW task: \(reply)")
      }
      let doneAt = Date()
      precondition(s.inConversation, "Barge-in must keep the conversation open")
      precondition(lastMicEvent(since: interruptAt) == "stopped listening",
                   "Mic must close before Butler speaks its reply (no self-trigger)")
      precondition(daemon.recordedTaskIds.count == 2, "Butler's own voice must not start a task")
      try await waitFor("listening resumes after the reply") { s.phase == .listening && s.inConversation }
      try await waitFor("mic reopens only after the reply finishes") { lastMicEvent(since: doneAt) == "audioEngine started" }
      precondition(daemon.recordedStops == [firstId], "Only the interrupted task may be stopped")
      s.takeOver()
      precondition(s.phase == .idle && !s.inConversation && glows.last == .off)
    }

    // ---- TTS feedback guard: the barge-in mic closes for Butler's own reply
    // and no task starts from Butler's voice. "```" cleans to empty speech so
    // the speaker fires completion synchronously; the resume delay still applies. ----
    do {
      daemon.configure(terminalAfter: 0, finalText: "```")
      let s = makeState(url: daemon.url)
      s.speaker.enabled = true
      let convStart = Date()
      s.toggleConversation()
      try await waitFor("mic opens for the listening turn") { lastMicEvent(since: convStart) == "audioEngine started" }
      let submitAt = Date()
      s.submitPrompt("do it")
      try await waitFor("reply pending") { isDone(s.phase) }
      precondition(lastMicEvent(since: submitAt) == "stopped listening",
                   "Barge-in mic must close for Butler's reply")
      precondition(daemon.recordedTaskIds.count == 1, "Butler's own voice must not barge in")
      try await waitFor("listening resumes after the reply") { s.phase == .listening && s.inConversation }
      precondition(daemon.recordedTaskIds.count == 1, "Follow-up listening must not self-start a task")
      s.takeOver()
      precondition(s.phase == .idle && !s.inConversation)
    }

    // ---- Esc while a task executes (mic hot) ends the whole conversation,
    // stops the task, and leaves the mic closed. ----
    do {
      daemon.configure(terminalAfter: 100)
      let s = makeState(url: daemon.url)
      var glows: [EdgeGlowMode] = []
      s.onEdgeGlowChanged = { glows.append($0) }
      let convStart = Date()
      s.toggleConversation()
      try await waitFor("mic opens for the listening turn") { lastMicEvent(since: convStart) == "audioEngine started" }
      let submitAt = Date()
      s.submitPrompt("long running task")
      try await waitFor("task running with hot mic") {
        s.activeTask != nil && s.phase == .working && lastMicEvent(since: submitAt) == "audioEngine started"
      }
      let taskId = daemon.recordedTaskIds[0]
      let escAt = Date()
      s.takeOver()  // exactly what FnKeyMonitor.onEscapePressed calls
      precondition(s.phase == .idle && !s.inConversation && glows.last == .off, "Esc must end the conversation")
      try await waitFor("Esc stops the running task") { daemon.recordedStops.contains(taskId) }
      try await Task.sleep(for: .milliseconds(600))
      precondition(s.phase == .idle && !s.inConversation, "Esc must not resume")
      precondition(lastMicEvent(since: escAt) != "audioEngine started", "Esc must leave the mic closed")
      precondition(daemon.recordedTaskIds.count == 1, "Esc must not start a new task")
    }

    // ---- Second trigger press while a task executes ends the conversation. ----
    do {
      daemon.configure(terminalAfter: 100)
      let s = makeState(url: daemon.url)
      var glows: [EdgeGlowMode] = []
      s.onEdgeGlowChanged = { glows.append($0) }
      let m = FnKeyMonitor()
      var toggles = 0
      m.onToggle = { toggles += 1; s.toggleConversation() }
      m.onEscapePressed = { s.takeOver() }
      let convStart = Date()
      m.handleFlags([.function, .command])
      precondition(toggles == 1 && s.phase == .listening && s.inConversation)
      try await waitFor("mic opens for the listening turn") { lastMicEvent(since: convStart) == "audioEngine started" }
      let submitAt = Date()
      s.submitPrompt("long running task")
      try await waitFor("task running with hot mic") {
        s.activeTask != nil && lastMicEvent(since: submitAt) == "audioEngine started"
      }
      m.handleFlags([])  // release; the next press is a fresh transition
      let pressAt = Date()
      m.handleFlags([.function, .command])  // second press ends
      precondition(toggles == 2 && s.phase == .idle && !s.inConversation && glows.last == .off,
                   "The second press must end the conversation mid-task")
      try await waitFor("second press stops the task") { daemon.recordedStops.count == 1 }
      try await Task.sleep(for: .milliseconds(600))
      precondition(s.phase == .idle && !s.inConversation, "Second press must not resume")
      precondition(lastMicEvent(since: pressAt) != "audioEngine started", "Second press must leave the mic closed")
      precondition(daemon.recordedTaskIds.count == 1, "Second press must not start a new task")
    }

    // ---- Esc during the interrupt's stop round-trip wins: the task is still
    // stopped, but the interrupted prompt never runs and nothing resumes. ----
    do {
      daemon.configure(terminalAfter: 100, stopDelay: 0.4)
      let s = makeState(url: daemon.url)
      s.toggleConversation()
      s.submitPrompt("first task")
      try await waitFor("task 1 running") { daemon.recordedTaskIds.count == 1 && s.activeTask != nil }
      let escAt = Date()
      s.submitPrompt("interrupt")  // stop round-trip now takes 0.4s
      s.takeOver()                 // Esc lands mid-stop
      precondition(s.phase == .idle && !s.inConversation)
      try await waitFor("interrupted task still stopped") { daemon.recordedStops.count == 1 }
      try await Task.sleep(for: .milliseconds(500))
      precondition(s.phase == .idle && !s.inConversation, "Esc must win over the pending interrupt")
      precondition(daemon.recordedTaskIds.count == 1, "The interrupted prompt must not run after Esc")
      precondition(lastMicEvent(since: escAt) != "audioEngine started", "Esc must leave the mic closed")
    }

    // ---- Voice replies OFF (the default): the reply is visual only — the speaker
    // stays disabled so nothing is spoken, the barge-in mic is still hot during
    // work, and listening resumes after completion without waiting on any TTS. ----
    do {
      daemon.configure(terminalAfter: 0, finalText: "All set.")
      let s = makeState(url: daemon.url)
      precondition(!s.speaker.enabled, "Voice replies must be off by default")
      s.toggleConversation()
      let submitAt = Date()
      s.submitPrompt("do it")
      try await waitFor("barge-in mic hot during work (voice off)") { lastMicEvent(since: submitAt) == "audioEngine started" }
      try await waitFor("listening resumes after completion with voice off", timeout: 4) { s.phase == .listening && s.inConversation }
      precondition(!s.speaker.enabled, "Nothing may re-enable spoken replies")
      s.takeOver()
      precondition(s.phase == .idle && !s.inConversation)
    }

    // ---- Barge-in with voice replies OFF: the interrupt still stops the running
    // task and continues the conversation, and listening resumes after the new
    // task without any spoken reply. ----
    do {
      daemon.configure(terminalAfter: 100)
      let s = makeState(url: daemon.url)
      precondition(!s.speaker.enabled, "Voice replies off")
      s.toggleConversation()
      let submitAt = Date()
      s.submitPrompt("first task")
      try await waitFor("task 1 running with hot mic (voice off)") { daemon.recordedTaskIds.count == 1 && lastMicEvent(since: submitAt) == "audioEngine started" }
      let firstId = daemon.recordedTaskIds[0]
      s.submitPrompt("interrupt it")
      try await waitFor("voice-off interrupt stops task 1") { daemon.recordedStops.contains(firstId) }
      try await waitFor("voice-off interrupt starts task 2") { daemon.recordedTaskIds.count == 2 }
      daemon.armCompletion(afterPolls: 0, finalText: "Done.")
      try await waitFor("listening resumes after barge-in with voice off", timeout: 4) { s.phase == .listening && s.inConversation }
      precondition(!s.speaker.enabled, "Spoken replies must stay off")
      precondition(daemon.recordedStops == [firstId], "Only the interrupted task may be stopped")
      s.takeOver()
      precondition(s.phase == .idle && !s.inConversation)
    }

    print("Barge-in: hot mic during work, interrupt stops and continues, TTS mic-closed, Esc and second press end, Esc wins the stop race, voice-off replies stay silent and resume listening")
  }
}
