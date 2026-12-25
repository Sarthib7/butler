import AppKit
import Darwin
import Foundation

/// Minimal loopback HTTP server that holds its response for a fixed delay. Used to
/// prove the pill publishes user-caused state before the network round trip and that
/// the main actor stays responsive while a request is in flight. Loopback only.
private final class SlowLoopbackServer: @unchecked Sendable {
  private var listenFD: Int32 = -1
  private(set) var port: UInt16 = 0
  private let status: Int
  private let body: String
  private let delay: TimeInterval

  init(status: Int, body: String, delay: TimeInterval) {
    self.status = status
    self.body = body
    self.delay = delay
  }

  var url: URL { URL(string: "http://127.0.0.1:\(port)")! }

  func start() throws {
    listenFD = socket(AF_INET, SOCK_STREAM, 0)
    guard listenFD >= 0 else { throw NSError(domain: "ui-fast-test", code: 1) }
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
    guard bound == 0, listen(listenFD, 8) == 0 else { throw NSError(domain: "ui-fast-test", code: 2) }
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

  private func acceptLoop(_ fd: Int32) {
    while true {
      let client = accept(fd, nil, nil)
      guard client >= 0 else { break }
      var noSigPipe: Int32 = 1
      setsockopt(client, SOL_SOCKET, SO_NOSIGPIPE, &noSigPipe, socklen_t(MemoryLayout<Int32>.size))
      var buffer = [UInt8](repeating: 0, count: 8192)
      _ = recv(client, &buffer, buffer.count, 0)
      Thread.sleep(forTimeInterval: delay)
      let response = "HTTP/1.1 \(status) Status\r\nContent-Type: application/json\r\nContent-Length: \(body.utf8.count)\r\nConnection: close\r\n\r\n\(body)"
      _ = response.withCString { pointer in send(client, pointer, strlen(pointer), 0) }
      close(client)
    }
  }

  func stop() {
    if listenFD >= 0 {
      close(listenFD)
      listenFD = -1
    }
  }
}

@main
struct UIFastFeedbackChecks {
  @MainActor static func main() async throws {
    signal(SIGPIPE, SIG_IGN)

    // ---- Error decoding: code -> user-facing cause + next step; hint optional ----

    let noProvider = ButlerClientError.fromResponse(
      status: 409,
      data: Data(#"{"error":{"code":"no_provider","message":"no provider selected: pick a provider and model in Setup"}}"#.utf8))
    guard case .server(let npStatus, let npCode, _, let npHint) = noProvider else {
      preconditionFailure("409 error payload must decode to a typed server error")
    }
    precondition(npStatus == 409 && npCode == "no_provider" && npHint == nil,
                 "code/message/hint must decode; absent hint must be tolerated")
    precondition(noProvider.presentation == ButlerClientError.Presentation(
      cause: "No provider selected.", nextStep: "Pick a provider in Setup."))

    let noModel = ButlerClientError.fromResponse(
      status: 409,
      data: Data(#"{"error":{"code":"no_model","message":"no model selected for this provider"}}"#.utf8))
    precondition(noModel.presentation == ButlerClientError.Presentation(
      cause: "No model selected.", nextStep: "Pick a model in Setup."))

    let hinted = ButlerClientError.fromResponse(
      status: 502,
      data: Data(#"{"error":{"code":"provider_unreachable","message":"connect ECONNREFUSED","hint":"Check that the base URL ends in /v1."}}"#.utf8))
    precondition(hinted.presentation.cause == "The AI provider didn't respond.")
    precondition(hinted.presentation.nextStep == "Check that the base URL ends in /v1.",
                 "A server hint must become the next step")

    let unhinted = ButlerClientError.fromResponse(
      status: 502,
      data: Data(#"{"error":{"code":"provider_unreachable","message":"connect ECONNREFUSED"}}"#.utf8))
    precondition(unhinted.presentation.nextStep == "Check its URL and API key in Setup.",
                 "Missing hint must fall back to an actionable default")

    let unauthorized = ButlerClientError.fromResponse(
      status: 401,
      data: Data(#"{"error":{"code":"unauthorized","message":"missing or invalid Butler token"}}"#.utf8))
    precondition(unauthorized.presentation.cause == "Butler sign-in failed.")

    let codeless = ButlerClientError.fromResponse(status: 500, data: Data(#"{"error":{"message":"boom"}}"#.utf8))
    guard case .server(_, let codelessCode, _, _) = codeless else { preconditionFailure("codeless payload must decode") }
    precondition(codelessCode == nil, "Absent code must be tolerated")
    precondition(codeless.presentation.cause == "Butler error (500).")
    precondition(codeless.presentation.nextStep == "boom")

    let opaque = ButlerClientError.fromResponse(status: 503, data: Data("not json".utf8))
    precondition(!opaque.userLine.isEmpty, "Non-JSON error bodies must still produce a line")

    // ---- Offline vs missing provider must be distinguishable ----

    let offline = ButlerClientError.offline
    precondition(offline.isTransportFailure && !noProvider.isTransportFailure)
    precondition(offline.presentation != noProvider.presentation)
    precondition(offline.userLine != noProvider.userLine && offline.userLine != unauthorized.userLine)
    precondition(offline.userLine.contains("offline"))
    precondition(noProvider.userLine.contains("provider"))
    precondition(ButlerClientError.fromTransport(URLError(.cannotConnectToHost)).userLine == offline.userLine)
    if case .timedOut = ButlerClientError.fromTransport(URLError(.timedOut)) {} else {
      preconditionFailure("Transport timeout must map to timedOut")
    }

    // ---- Error text is bounded to fit the 260pt pill ----

    precondition(ButlerErrorText.maxCharacters == 120)
    let long = String(repeating: "word ", count: 200)
    let boundedLong = ButlerErrorText.bounded(long)
    precondition(boundedLong.count <= ButlerErrorText.maxCharacters + 1, "Long error text must be truncated")
    precondition(boundedLong.hasSuffix("…"), "Truncation must be marked with an ellipsis")
    precondition(ButlerErrorText.bounded("  keep   me \n please ") == "keep me please",
                 "Whitespace must collapse so the line stays compact")
    for error in [noProvider, noModel, hinted, unhinted, unauthorized, offline, .timedOut, .invalidURL, codeless] {
      precondition(error.userLine.count <= ButlerErrorText.maxCharacters + 1,
                   "Every mapped error line must fit the pill budget: \(error.userLine)")
    }
    let verbose = ButlerClientError.fromResponse(
      status: 400,
      data: Data((#"{"error":{"code":"invalid_request","message":""# + String(repeating: "x", count: 400) + #""}}"#).utf8))
    precondition(verbose.userLine.count <= ButlerErrorText.maxCharacters + 1 && verbose.userLine.hasSuffix("…"),
                 "A verbose server message must be bounded, not dumped into the pill")
    // The resting pill never grows: error height stays clamped outside approval.
    precondition(HUDIslandLayout.clampedHeight(10_000) == HUDIslandLayout.maxHeight)

    // ---- No secret may appear in the rendered string ----

    AppLogger.registerSecrets("ui-fast-secret-token-98765")
    let leakyMessage = ButlerClientError.fromResponse(
      status: 400,
      data: Data(#"{"error":{"code":"invalid_request","message":"provider rejected ui-fast-secret-token-98765"}}"#.utf8))
    precondition(!leakyMessage.userLine.contains("ui-fast-secret-token-98765"))
    precondition(leakyMessage.userLine.contains("[REDACTED]"))
    let leakyHint = ButlerClientError.fromResponse(
      status: 400,
      data: Data(#"{"error":{"code":"invalid_request","message":"bad request","hint":"retry with Bearer abcdef1234567890"}}"#.utf8))
    precondition(!leakyHint.userLine.contains("abcdef1234567890"), "Bearer tokens in hints must be scrubbed")

    // ---- Bounded timeouts: probes instant, interactive fast, polls tolerant ----

    precondition(ButlerTimeouts.probe == 0.5, "Health/auth probes stay at 0.5s")
    precondition(ButlerTimeouts.interactive == 5, "Interactive calls fail within 5s")
    precondition(ButlerTimeouts.poll == 3, "Status polls fail within 3s without aborting server-side tasks")
    precondition(ButlerTimeouts.probe < ButlerTimeouts.poll && ButlerTimeouts.poll < ButlerTimeouts.interactive)

    // ---- HUDState plumbing ----

    let suiteName = "ai.butler.uifast.\(UUID())"
    let defaults = UserDefaults(suiteName: suiteName)!
    defer { defaults.removePersistentDomain(forName: suiteName) }
    func makeState(url: URL = ButlerEndpoint.localURL) -> HUDState {
      let settings = AppSettings(defaults: defaults)
      let client = ButlerClient(endpoint: { ButlerEndpoint(url: url, token: "") })
      return HUDState(client: client, voice: VoiceRecognizer(settings: settings), speaker: VoiceSpeaker())
    }

    precondition(HUDState.errorLine(for: noProvider) == noProvider.userLine)
    let foreign = NSError(domain: "ui-fast-test", code: 1,
                          userInfo: [NSLocalizedDescriptionKey: String(repeating: "z", count: 400)])
    let foreignLine = HUDState.errorLine(for: foreign)
    precondition(foreignLine.count <= ButlerErrorText.maxCharacters + 1 && foreignLine.hasSuffix("…"))

    let errorState = makeState()
    errorState.showError("failed with ui-fast-secret-token-98765 " + String(repeating: "y", count: 300))
    guard case .error(let shown) = errorState.phase else { preconditionFailure("showError must enter the error phase") }
    precondition(!shown.contains("ui-fast-secret-token-98765"), "showError must scrub secrets")
    precondition(shown.count <= ButlerErrorText.maxCharacters + 1, "showError must bound the pill text")

    // Talk/stop stay synchronous (no network involved).
    let sync = makeState()
    var syncGlows: [EdgeGlowMode] = []
    sync.onEdgeGlowChanged = { syncGlows.append($0) }
    sync.toggleConversation()
    precondition(sync.phase == .listening && sync.inConversation && syncGlows.last == .listening,
                 "Starting a conversation must show listening synchronously")
    sync.takeOver()
    precondition(sync.phase == .idle && !sync.inConversation && syncGlows.last == .off,
                 "Esc must stop to idle synchronously")

    // ---- Approve reflects in the pill BEFORE the network round trip ----

    let server = SlowLoopbackServer(status: 200, body: #"{"ok":true}"#, delay: 0.6)
    try server.start()
    defer { server.stop() }
    let decideState = makeState(url: server.url)
    var decideGlows: [EdgeGlowMode] = []
    decideState.onEdgeGlowChanged = { decideGlows.append($0) }
    decideState.activeTask = ButlerTask(id: "abc123", prompt: "p", status: "running",
                                        finalText: nil, error: nil, actions: [])
    decideState.pendingApproval = ButlerApproval(id: 1, digest: "abc123def456", readback: "Open Notes",
                                                 tier: "T2", needsKey: false, taskId: "abc123")
    decideState.decideApproval(approve: true)
    precondition(decideState.phase == .working, "Approve must reflect in the pill immediately, not after the round trip")
    precondition(decideGlows.last == .working, "Edge glow must follow the optimistic decision")
    precondition(decideState.currentActionLabel.contains("Approved"))
    try await Task.sleep(for: .milliseconds(1000))
    precondition(decideState.pendingApproval == nil, "A successful decision must clear the approval")
    precondition(decideState.phase == .working)

    // ---- A failed decision restores the approval and surfaces the cause inline ----

    let failServer = SlowLoopbackServer(
      status: 400,
      body: #"{"error":{"code":"confirmation_required","message":"T3 approval needs typed confirmation"}}"#,
      delay: 0.2)
    try failServer.start()
    defer { failServer.stop() }
    let retryState = makeState(url: failServer.url)
    var retryGlows: [EdgeGlowMode] = []
    retryState.onEdgeGlowChanged = { retryGlows.append($0) }
    retryState.activeTask = ButlerTask(id: "abc123", prompt: "p", status: "running",
                                       finalText: nil, error: nil, actions: [])
    retryState.pendingApproval = ButlerApproval(id: 2, digest: "feedface0123", readback: "Delete file",
                                                tier: "T3", needsKey: true, taskId: "abc123")
    retryState.t3Confirmation = "feedface"
    retryState.decideApproval(approve: true)
    precondition(retryState.phase == .working, "Decision feedback must be immediate even when it will fail")
    try await Task.sleep(for: .milliseconds(600))
    precondition(retryState.phase == .approval, "A failed decision must restore the approval for retry")
    precondition(retryState.pendingApproval != nil)
    precondition(retryState.approvalNotice.contains("Confirmation needed."),
                 "The failure cause must be visible in the approval card")
    precondition(retryState.approvalNotice.count <= ButlerErrorText.maxCharacters + 1)
    precondition(retryGlows.last == .approval)
    precondition(retryState.t3Confirmation == "feedface", "Typed confirmation must survive a failed decision")

    // Esc during the round trip wins over a late decision failure.
    let escState = makeState(url: failServer.url)
    escState.activeTask = ButlerTask(id: "abc123", prompt: "p", status: "running",
                                     finalText: nil, error: nil, actions: [])
    escState.pendingApproval = ButlerApproval(id: 3, digest: "feedface0123", readback: "Delete file",
                                              tier: "T3", needsKey: true, taskId: "abc123")
    escState.decideApproval(approve: true)
    escState.takeOver()
    try await Task.sleep(for: .milliseconds(500))
    precondition(escState.phase == .idle && escState.pendingApproval == nil,
                 "Esc must win over a late decision failure")

    // ---- No main-actor blocking: the main actor keeps running during a slow request ----

    let blockingServer = SlowLoopbackServer(
      status: 200,
      body: #"{"task":{"id":"deadbeef","prompt":"p","status":"running","finalText":null,"error":null,"actions":[]}}"#,
      delay: 0.5)
    try blockingServer.start()
    defer { blockingServer.stop() }
    let blockingClient = ButlerClient(endpoint: { ButlerEndpoint(url: blockingServer.url, token: "") })
    let callStart = Date()
    let probe = Task { @MainActor in _ = try? await blockingClient.getTask(id: "deadbeef") }
    var beats = 0
    let windowEnd = Date().addingTimeInterval(0.3)
    while Date() < windowEnd {
      beats += 1
      await Task.yield()
    }
    precondition(beats > 20, "Main actor stalled during the network await (\(beats) beats in 0.3s)")
    _ = await probe.value
    precondition(Date().timeIntervalSince(callStart) >= 0.45,
                 "The delayed response must really have been awaited, not skipped")

    print("UI fast feedback: typed error mapping, bounded pill text, secret scrubbing, immediate decision feedback, and non-blocking main actor checks passed")
  }
}
