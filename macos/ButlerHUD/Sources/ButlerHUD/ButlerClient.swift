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

private struct TaskEnvelope: Decodable { let task: ButlerTask }
private struct ApprovalsEnvelope: Decodable { let approvals: [ButlerApproval] }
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

final class ButlerClient: Sendable {
  let baseURL: URL
  let token: String

  init(baseURLString: String, token: String) {
    self.baseURL = URL(string: baseURLString) ?? URL(string: "http://127.0.0.1:4777")!
    self.token = token
  }

  static func fromEnvironment() -> ButlerClient {
    let env = ProcessInfo.processInfo.environment
    let url = env["BUTLER_URL"] ?? "http://127.0.0.1:4777"
    let token = env["BUTLER_TOKEN"] ?? ""
    return ButlerClient(baseURLString: url, token: token)
  }

  private func request(path: String, method: String = "GET", body: [String: Any]? = nil) async throws -> Data {
    guard let url = URL(string: path, relativeTo: baseURL) else {
      throw ButlerClientError.invalidURL
    }
    var req = URLRequest(url: url)
    req.httpMethod = method
    req.timeoutInterval = 10
    if !token.isEmpty {
      req.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
    }
    if let body {
      req.setValue("application/json", forHTTPHeaderField: "content-type")
      req.httpBody = try JSONSerialization.data(withJSONObject: body)
    }
    let (data, response) = try await URLSession.shared.data(for: req)
    guard let http = response as? HTTPURLResponse else {
      throw ButlerClientError.httpError(0, "No HTTP response")
    }
    guard (200..<300).contains(http.statusCode) else {
      let decoded = try? JSONDecoder().decode(ErrorEnvelope.self, from: data)
      let message = decoded?.error?.message ?? HTTPURLResponse.localizedString(forStatusCode: http.statusCode)
      throw ButlerClientError.httpError(http.statusCode, message)
    }
    return data
  }

  func health() async -> Bool {
    (try? await request(path: "/health")) != nil
  }

  func startTask(prompt: String, maxSteps: Int = 16, auto: Bool = true) async throws -> ButlerTask {
    let data = try await request(path: "/v1/tasks", method: "POST", body: ["prompt": prompt, "maxSteps": maxSteps, "auto": auto])
    return try JSONDecoder().decode(TaskEnvelope.self, from: data).task
  }

  func getTask(id: String) async throws -> ButlerTask {
    let data = try await request(path: "/v1/tasks/\(id)")
    return try JSONDecoder().decode(TaskEnvelope.self, from: data).task
  }

  func stopTask(id: String) async -> Bool {
    (try? await request(path: "/v1/tasks/\(id)/stop", method: "POST")) != nil
  }

  func listApprovals() async throws -> [ButlerApproval] {
    let data = try await request(path: "/v1/approvals")
    return try JSONDecoder().decode(ApprovalsEnvelope.self, from: data).approvals
  }

  func decideApproval(digest: String, approve: Bool, confirmation: String? = nil) async throws {
    var payload: [String: Any] = ["approve": approve]
    if let confirmation, !confirmation.isEmpty {
      payload["confirmation"] = confirmation
    }
    _ = try await request(path: "/v1/approvals/\(digest)", method: "POST", body: payload)
  }
}
