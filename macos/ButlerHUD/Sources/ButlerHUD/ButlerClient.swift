import Foundation

struct ButlerProposal: Decodable, Sendable {
  let id: Int
  let tool: String
  let tier: String
  let readback: String
}

struct ButlerAction: Decodable, Sendable {
  let proposal: ButlerProposal
  let digest: String
  let tier: String
  let status: String
  let ok: Bool
  let output: String
}

struct ButlerTask: Decodable, Sendable {
  let id: String
  let prompt: String
  let status: String
  let finalText: String?
  let error: String?
  let actions: [ButlerAction]

  var isTerminal: Bool {
    status == "completed" || status == "failed" || status == "max_steps" || status == "stopped"
  }

  var latestReadback: String {
    if let last = actions.last {
      return last.proposal.readback
    }
    return prompt
  }
}

struct ButlerApproval: Decodable, Sendable, Equatable {
  let id: Int
  let digest: String
  let readback: String
  let tier: String
  let needsKey: Bool
  let taskId: String?
}

struct ButlerGrant: Decodable, Sendable, Equatable, Identifiable {
  let id: String
  let tool: String
  let tier: String
  let source: String
}

struct ButlerAuthority: Decodable, Sendable, Equatable {
  let revision: Int
  let autoT2: Bool
  let grants: [ButlerGrant]
}

struct ButlerTool: Decodable, Sendable, Equatable, Identifiable {
  let name: String
  let tier: String
  var id: String { name }
}

private struct TaskEnvelope: Decodable { let task: ButlerTask }
private struct TasksEnvelope: Decodable { let tasks: [ButlerTask] }
private struct HealthEnvelope: Decodable { let ok: Bool }
private struct ApprovalsEnvelope: Decodable { let approvals: [ButlerApproval] }
private struct AuthorityEnvelope: Decodable { let authority: ButlerAuthority }
private struct ToolsEnvelope: Decodable { let tools: [ButlerTool] }
private struct ErrorEnvelope: Decodable {
  struct Inner: Decodable {
    let code: String?
    let message: String?
    let hint: String?
  }
  let error: Inner?
}

/// Bounded, user-facing error text for the 260pt pill. The view clamps display to two
/// lines (tail truncation, full text on hover) and the panel height is clamped, so the
/// resting pill never grows; this cap keeps the stored/spoken string terse.
enum ButlerErrorText {
  static let maxCharacters = 120

  static func bounded(_ text: String) -> String {
    let cleaned = text.split(whereSeparator: \.isWhitespace).joined(separator: " ")
    guard cleaned.count > maxCharacters else { return cleaned }
    return String(cleaned.prefix(maxCharacters)).trimmingCharacters(in: .whitespacesAndNewlines) + "…"
  }

  static func line(cause: String, nextStep: String) -> String {
    bounded(AppLogger.scrubSecrets("\(cause) \(nextStep)"))
  }
}

/// Purposeful, bounded timeouts. The daemon is loopback, so reads should be fast.
/// - probe: liveness/auth checks must feel instant (0.5s).
/// - interactive: user-initiated calls fail fast enough to feel responsive (5s).
/// - poll: task/approval status reads. The long task runs server-side; these are short
///   status fetches, so 3s tolerates a busy daemon without aborting a legitimate task.
enum ButlerTimeouts {
  static let probe: TimeInterval = 0.5
  static let interactive: TimeInterval = 5
  static let poll: TimeInterval = 3
}

enum ButlerClientError: LocalizedError {
  case invalidURL
  case offline
  case timedOut
  case server(status: Int, code: String?, message: String, hint: String?)

  struct Presentation: Equatable {
    let cause: String
    let nextStep: String
  }

  var isTransportFailure: Bool {
    switch self {
    case .offline, .timedOut: return true
    default: return false
    }
  }

  static func fromTransport(_ error: URLError) -> ButlerClientError {
    error.code == .timedOut ? .timedOut : .offline
  }

  static func fromResponse(status: Int, data: Data) -> ButlerClientError {
    let decoded = try? JSONDecoder().decode(ErrorEnvelope.self, from: data)
    let message = decoded?.error?.message ?? HTTPURLResponse.localizedString(forStatusCode: status)
    return .server(
      status: status,
      code: decoded?.error?.code,
      message: AppLogger.scrubSecrets(message),
      hint: decoded?.error?.hint.map { AppLogger.scrubSecrets($0) }
    )
  }

  static func presentation(status: Int, code: String?, message: String, hint: String?) -> Presentation {
    switch code {
    case "unauthorized":
      return Presentation(cause: "Butler sign-in failed.", nextStep: "Restart Butler to reconnect.")
    case "no_provider":
      return Presentation(cause: "No provider selected.", nextStep: "Pick a provider in Setup.")
    case "no_model":
      return Presentation(cause: "No model selected.", nextStep: "Pick a model in Setup.")
    case "provider_unreachable":
      return Presentation(cause: "The AI provider didn't respond.", nextStep: hint ?? "Check its URL and API key in Setup.")
    case "confirmation_required":
      return Presentation(cause: "Confirmation needed.", nextStep: "Type the code shown to approve.")
    case "not_found":
      return Presentation(cause: "That item is no longer available.", nextStep: "Start a new request.")
    case "internal_error":
      return Presentation(cause: "Butler hit an internal error.", nextStep: "Try again; see Diagnostics if it repeats.")
    case "invalid_request":
      return Presentation(cause: "Butler rejected the request.", nextStep: hint ?? message)
    default:
      let label = code.map { "Butler error (\($0))." } ?? "Butler error (\(status))."
      return Presentation(cause: label, nextStep: hint ?? message)
    }
  }

  var presentation: Presentation {
    switch self {
    case .invalidURL:
      return Presentation(cause: "Bad Butler address.", nextStep: "Check the endpoint in Setup.")
    case .offline:
      return Presentation(cause: "Butler is offline.", nextStep: "Start the Butler daemon, then try again.")
    case .timedOut:
      return Presentation(cause: "Butler isn't responding.", nextStep: "Try again in a moment.")
    case .server(let status, let code, let message, let hint):
      return Self.presentation(status: status, code: code, message: message, hint: hint)
    }
  }

  var userLine: String {
    let p = presentation
    return ButlerErrorText.line(cause: p.cause, nextStep: p.nextStep)
  }

  var errorDescription: String? { userLine }
}

struct ButlerEndpoint: Sendable {
  static let localURL = URL(string: "http://127.0.0.1:4777")!
  let url: URL
  let token: String
}

private final class NoRedirects: NSObject, URLSessionTaskDelegate, Sendable {
  func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
                  newRequest request: URLRequest, completionHandler: @escaping @Sendable (URLRequest?) -> Void) {
    completionHandler(nil)
  }
}

final class ButlerClient: Sendable {
  private let endpoint: @Sendable () -> ButlerEndpoint
  private static let session = URLSession(configuration: .ephemeral, delegate: NoRedirects(), delegateQueue: nil)

  init(endpoint: @escaping @Sendable () -> ButlerEndpoint) {
    self.endpoint = endpoint
  }

  // V21: server-supplied ids and digests must be plain hex identifiers before they
  // are interpolated into a request path.
  static let identifierCharacters = CharacterSet(charactersIn: "0123456789abcdefABCDEF-")

  static func safeIdentifier(_ value: String) -> String? {
    guard !value.isEmpty, value.count <= 128,
          value.unicodeScalars.allSatisfy({ identifierCharacters.contains($0) }) else { return nil }
    return value
  }

  // V21: resolve a request path against the endpoint and refuse any URL that leaves
  // the endpoint origin, so a server-supplied string can never redirect the bearer token.
  static func requestURL(endpoint: ButlerEndpoint, path: String) -> URL? {
    guard path.hasPrefix("/"), !path.contains("\\"),
          let resolved = URL(string: path, relativeTo: endpoint.url)?.absoluteURL,
          resolved.scheme == endpoint.url.scheme,
          resolved.host == endpoint.url.host,
          resolved.port == endpoint.url.port,
          resolved.user == nil, resolved.password == nil else { return nil }
    return resolved
  }

  private func request(path: String, method: String = "GET", body: [String: Any]? = nil,
                       timeout: TimeInterval = ButlerTimeouts.interactive, requireStatus: Int? = nil) async throws -> Data {
    let endpoint = endpoint()
    guard let url = Self.requestURL(endpoint: endpoint, path: path) else {
      throw ButlerClientError.invalidURL
    }
    var req = URLRequest(url: url)
    req.httpMethod = method
    req.timeoutInterval = timeout
    if path != "/health", !endpoint.token.isEmpty {
      req.setValue("Bearer \(endpoint.token)", forHTTPHeaderField: "Authorization")
    }
    if let body {
      req.setValue("application/json", forHTTPHeaderField: "content-type")
      req.httpBody = try JSONSerialization.data(withJSONObject: body)
    }
    let data: Data
    let response: URLResponse
    do {
      (data, response) = try await Self.session.data(for: req)
    } catch let urlError as URLError {
      if urlError.code == .cancelled { throw CancellationError() }
      throw ButlerClientError.fromTransport(urlError)
    }
    guard let http = response as? HTTPURLResponse else {
      throw ButlerClientError.server(status: 0, code: nil, message: "No HTTP response", hint: nil)
    }
    guard requireStatus.map({ $0 == http.statusCode }) ?? (200..<300).contains(http.statusCode) else {
      throw ButlerClientError.fromResponse(status: http.statusCode, data: data)
    }
    return data
  }

  func health() async -> Bool {
    guard let data = try? await request(path: "/health", timeout: ButlerTimeouts.probe, requireStatus: 200) else { return false }
    return (try? JSONDecoder().decode(HealthEnvelope.self, from: data).ok) == true
  }

  func authenticated() async -> Bool {
    (try? await request(path: "/v1/tools", timeout: ButlerTimeouts.probe, requireStatus: 200)) != nil
  }

  func startTask(prompt: String, maxSteps: Int = 16) async throws -> ButlerTask {
    let data = try await request(path: "/v1/tasks", method: "POST", body: ["prompt": prompt, "maxSteps": maxSteps])
    return try JSONDecoder().decode(TaskEnvelope.self, from: data).task
  }

  func getTask(id: String) async throws -> ButlerTask {
    guard let id = Self.safeIdentifier(id) else { throw ButlerClientError.invalidURL }
    let data = try await request(path: "/v1/tasks/\(id)", timeout: ButlerTimeouts.poll)
    return try JSONDecoder().decode(TaskEnvelope.self, from: data).task
  }

  func listTasks() async throws -> [ButlerTask] {
    let data = try await request(path: "/v1/tasks", timeout: ButlerTimeouts.poll)
    return try JSONDecoder().decode(TasksEnvelope.self, from: data).tasks
  }

  func stopTask(id: String) async -> Bool {
    guard let id = Self.safeIdentifier(id) else { return false }
    return (try? await request(path: "/v1/tasks/\(id)/stop", method: "POST")) != nil
  }

  func listApprovals() async throws -> [ButlerApproval] {
    let data = try await request(path: "/v1/approvals", timeout: ButlerTimeouts.poll)
    return try JSONDecoder().decode(ApprovalsEnvelope.self, from: data).approvals
  }

  func decideApproval(digest: String, approve: Bool, confirmation: String? = nil) async throws {
    guard let digest = Self.safeIdentifier(digest) else { throw ButlerClientError.invalidURL }
    var payload: [String: Any] = ["approve": approve]
    if let confirmation, !confirmation.isEmpty {
      payload["confirmation"] = confirmation
    }
    _ = try await request(path: "/v1/approvals/\(digest)", method: "POST", body: payload)
  }

  func listTools() async throws -> [ButlerTool] {
    let data = try await request(path: "/v1/tools")
    return try JSONDecoder().decode(ToolsEnvelope.self, from: data).tools
  }

  // Read-only detection for Setup: the daemon reports what it found on this machine, so
  // these calls never mutate state. They ride the default interactive timeout and are
  // deliberately not retried — a stale reading is refreshed by the next Setup pass.
  func localProviders() async throws -> [ButlerLocalServer] {
    let data = try await request(path: "/v1/local-providers")
    return try SetupLocalServers.parseServers(data)
  }

  func powerSources() async throws -> ButlerPowerSources {
    let data = try await request(path: "/v1/power-sources")
    return try SetupLocalServers.parsePowerSources(data)
  }

  func authority() async throws -> ButlerAuthority {
    let data = try await request(path: "/v1/authority")
    return try JSONDecoder().decode(AuthorityEnvelope.self, from: data).authority
  }

  func setAutoT2(_ enabled: Bool) async throws -> ButlerAuthority {
    let data = try await request(path: "/v1/authority", method: "POST", body: ["autoT2": enabled])
    return try JSONDecoder().decode(AuthorityEnvelope.self, from: data).authority
  }

  func addGrant(tool: String, tier: String) async throws -> ButlerAuthority {
    let data = try await request(path: "/v1/grants", method: "POST", body: ["tool": tool, "tier": tier])
    return try JSONDecoder().decode(AuthorityEnvelope.self, from: data).authority
  }

  func revokeGrant(id: String) async throws -> ButlerAuthority {
    let safe = id.addingPercentEncoding(withAllowedCharacters: CharacterSet(charactersIn: "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789:-._")) ?? ""
    let data = try await request(path: "/v1/grants/\(safe)", method: "DELETE")
    return try JSONDecoder().decode(AuthorityEnvelope.self, from: data).authority
  }
}
