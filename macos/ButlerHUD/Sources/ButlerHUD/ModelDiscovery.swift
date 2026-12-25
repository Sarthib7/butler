import Foundation

enum ModelDiscoveryError: LocalizedError, Equatable {
  case invalidEndpoint
  case httpStatus(Int)
  case responseTooLarge
  case invalidResponse
  case transport

  var errorDescription: String? {
    switch self {
    case .invalidEndpoint: return "Enter an HTTPS URL or loopback HTTP URL before refreshing models."
    case .httpStatus(let code):
      if code == 401 || code == 403 {
        return "The provider rejected the API key (HTTP \(code)). Check the key for this provider, then refresh models."
      }
      if code == 404 {
        return "Provider returned 404: the endpoint path is wrong. Check the Endpoint URL includes /v1, then refresh models."
      }
      return "Model server returned HTTP \(code)."
    case .responseTooLarge: return "Model list is too large."
    case .invalidResponse: return "Model server returned an unexpected model list. Enter a model ID manually."
    case .transport: return "Could not reach the model server. Check the endpoint URL and that the server is running, or enter a model ID manually."
    }
  }
}

private final class ModelDiscoveryRedirectBlocker: NSObject, URLSessionTaskDelegate, Sendable {
  func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
                  newRequest request: URLRequest, completionHandler: @escaping @Sendable (URLRequest?) -> Void) {
    completionHandler(nil)
  }
}

enum ModelDiscovery {
  static let timeout: TimeInterval = 5
  static let maxBytes = 512 * 1024

  struct DiscoveredModel: Equatable {
    let id: String
    let displayName: String?
  }

  static func request(endpoint: String, key: String, provider: ButlerProvider = .custom) -> URLRequest? {
    guard let address = CustomEndpoint(endpoint) else { return nil }
    // Anthropic rejects Bearer auth, so it must use x-api-key.
    let path = (provider == .anthropic && !address.baseURL.hasSuffix("/v1")) ? "/v1/models" : "/models"
    guard let url = URL(string: address.baseURL + path) else { return nil }
    let trimmedKey = key.trimmingCharacters(in: .whitespacesAndNewlines)
    if !trimmedKey.isEmpty {
      guard trimmedKey.utf8.count <= 4096,
            !trimmedKey.contains(where: \.isWhitespace),
            trimmedKey.rangeOfCharacter(from: .controlCharacters) == nil else { return nil }
    }
    var request = URLRequest(url: url)
    request.httpMethod = "GET"
    request.timeoutInterval = timeout
    request.setValue("application/json", forHTTPHeaderField: "accept")
    request.setValue("no-store", forHTTPHeaderField: "cache-control")
    if provider == .anthropic {
      request.setValue("2023-06-01", forHTTPHeaderField: "anthropic-version")
      if !trimmedKey.isEmpty {
        request.setValue(trimmedKey, forHTTPHeaderField: "x-api-key")
      }
    } else if !trimmedKey.isEmpty {
      request.setValue("Bearer \(trimmedKey)", forHTTPHeaderField: "Authorization")
    }
    return request
  }

  static func parseModelEntries(_ data: Data) throws -> [DiscoveredModel] {
    guard data.count <= maxBytes else { throw ModelDiscoveryError.responseTooLarge }
    struct Envelope: Decodable { let data: [Row] }
    struct Row: Decodable { let id: String; let display_name: String? }
    let envelope: Envelope
    do {
      envelope = try JSONDecoder().decode(Envelope.self, from: data)
    } catch {
      throw ModelDiscoveryError.invalidResponse
    }
    func sanitize(_ raw: String?) -> String? {
      guard let raw else { return nil }
      let value = raw.trimmingCharacters(in: .whitespacesAndNewlines)
      guard !value.isEmpty, value.utf8.count <= 200,
            value.rangeOfCharacter(from: .controlCharacters) == nil,
            AppLogger.scrubSecrets(value) == value else { return nil }
      return value
    }
    var seen = Set<String>()
    var models: [DiscoveredModel] = []
    for row in envelope.data {
      guard let id = sanitize(row.id), seen.insert(id).inserted else { continue }
      let displayName = sanitize(row.display_name).flatMap { $0 == id ? nil : $0 }
      models.append(DiscoveredModel(id: id, displayName: displayName))
    }
    return models.sorted { $0.id < $1.id }
  }

  static func parseModels(_ data: Data) throws -> [String] {
    try parseModelEntries(data).map(\.id)
  }

  static func listModelEntries(endpoint: String, key: String, provider: ButlerProvider = .custom) async throws -> [DiscoveredModel] {
    guard let request = request(endpoint: endpoint, key: key, provider: provider) else { throw ModelDiscoveryError.invalidEndpoint }
    let configuration = URLSessionConfiguration.ephemeral
    configuration.timeoutIntervalForRequest = timeout
    configuration.timeoutIntervalForResource = timeout
    configuration.requestCachePolicy = .reloadIgnoringLocalCacheData
    configuration.httpCookieStorage = nil
    configuration.urlCache = nil
    let session = URLSession(configuration: configuration, delegate: ModelDiscoveryRedirectBlocker(), delegateQueue: nil)
    defer { session.finishTasksAndInvalidate() }
    do {
      let (bytes, response) = try await session.bytes(for: request)
      guard let http = response as? HTTPURLResponse else { throw ModelDiscoveryError.invalidResponse }
      guard http.statusCode == 200 else { throw ModelDiscoveryError.httpStatus(http.statusCode) }
      var data = Data()
      data.reserveCapacity(min(maxBytes, 64 * 1024))
      for try await byte in bytes {
        guard data.count < maxBytes else { throw ModelDiscoveryError.responseTooLarge }
        data.append(byte)
      }
      return try parseModelEntries(data)
    } catch let error as ModelDiscoveryError {
      throw error
    } catch {
      throw ModelDiscoveryError.transport
    }
  }

  static func listModels(endpoint: String, key: String, provider: ButlerProvider = .custom) async throws -> [String] {
    try await listModelEntries(endpoint: endpoint, key: key, provider: provider).map(\.id)
  }
}
