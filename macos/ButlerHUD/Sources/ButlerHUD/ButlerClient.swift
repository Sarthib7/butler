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
  struct Inner: Decodable { let message: String }
  let error: Inner?
}

enum ButlerClientError: LocalizedError {
  case invalidURL
  case httpError(Int, String)

  var errorDescription: String? {
    switch self {
    case .invalidURL: return "Invalid Butler server URL"
    case .httpError(let code, let message): return "Butler error (\(code)): \(message)"
    }
  }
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
                       timeout: TimeInterval = 10, requireStatus: Int? = nil) async throws -> Data {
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
    let (data, response) = try await Self.session.data(for: req)
    guard let http = response as? HTTPURLResponse else {
      throw ButlerClientError.httpError(0, "No HTTP response")
    }
    guard requireStatus.map({ $0 == http.statusCode }) ?? (200..<300).contains(http.statusCode) else {
      let decoded = try? JSONDecoder().decode(ErrorEnvelope.self, from: data)
      let message = decoded?.error?.message ?? HTTPURLResponse.localizedString(forStatusCode: http.statusCode)
      throw ButlerClientError.httpError(http.statusCode, AppLogger.scrubSecrets(message))
    }
    return data
  }

  func health() async -> Bool {
    guard let data = try? await request(path: "/health", timeout: 0.5, requireStatus: 200) else { return false }
    return (try? JSONDecoder().decode(HealthEnvelope.self, from: data).ok) == true
  }

  func authenticated() async -> Bool {
    (try? await request(path: "/v1/tools", timeout: 0.5, requireStatus: 200)) != nil
  }

  func startTask(prompt: String, maxSteps: Int = 16) async throws -> ButlerTask {
    let data = try await request(path: "/v1/tasks", method: "POST", body: ["prompt": prompt, "maxSteps": maxSteps])
    return try JSONDecoder().decode(TaskEnvelope.self, from: data).task
  }

  func getTask(id: String) async throws -> ButlerTask {
    guard let id = Self.safeIdentifier(id) else { throw ButlerClientError.invalidURL }
    let data = try await request(path: "/v1/tasks/\(id)")
    return try JSONDecoder().decode(TaskEnvelope.self, from: data).task
  }

  func listTasks() async throws -> [ButlerTask] {
    let data = try await request(path: "/v1/tasks")
    return try JSONDecoder().decode(TasksEnvelope.self, from: data).tasks
  }

  func stopTask(id: String) async -> Bool {
    guard let id = Self.safeIdentifier(id) else { return false }
    return (try? await request(path: "/v1/tasks/\(id)/stop", method: "POST")) != nil
  }

  func listApprovals() async throws -> [ButlerApproval] {
    let data = try await request(path: "/v1/approvals")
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
