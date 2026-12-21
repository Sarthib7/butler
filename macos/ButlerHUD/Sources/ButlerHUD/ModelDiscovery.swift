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
    case .httpStatus(let code): return "Model server returned HTTP \(code)."
    case .responseTooLarge: return "Model list is too large."
    case .invalidResponse: return "Model server returned an unexpected model list."
    case .transport: return "Could not reach the model server. Enter a model ID manually."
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

  static func request(endpoint: String, key: String) -> URLRequest? {
    guard let address = CustomEndpoint(endpoint),
          let url = URL(string: "\(address.baseURL)/models") else { return nil }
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
    if !trimmedKey.isEmpty {
      request.setValue("Bearer \(trimmedKey)", forHTTPHeaderField: "authorization")
    }
    return request
  }

  static func parseModels(_ data: Data) throws -> [String] {
    guard data.count <= maxBytes else { throw ModelDiscoveryError.responseTooLarge }
    struct Envelope: Decodable { let data: [Row] }
    struct Row: Decodable { let id: String }
    let envelope: Envelope
    do {
      envelope = try JSONDecoder().decode(Envelope.self, from: data)
    } catch {
      throw ModelDiscoveryError.invalidResponse
    }
    var seen = Set<String>()
    var models: [String] = []
    for row in envelope.data {
      let id = row.id.trimmingCharacters(in: .whitespacesAndNewlines)
      guard !id.isEmpty, id.utf8.count <= 200,
            id.rangeOfCharacter(from: .controlCharacters) == nil,
            AppLogger.scrubSecrets(id) == id else { continue }
      if seen.insert(id).inserted { models.append(id) }
    }
    return models.sorted()
  }

  static func listModels(endpoint: String, key: String) async throws -> [String] {
    guard let request = request(endpoint: endpoint, key: key) else { throw ModelDiscoveryError.invalidEndpoint }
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
      return try parseModels(data)
    } catch let error as ModelDiscoveryError {
      throw error
    } catch {
      throw ModelDiscoveryError.transport
    }
  }
}
