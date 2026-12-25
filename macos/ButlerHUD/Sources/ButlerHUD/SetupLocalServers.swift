import Foundation

/// A running local server reported by `GET /v1/local-providers`.
/// Shape consumed: `{ "servers": [{ "name": String, "baseUrl": String, "models": [String] }] }`.
struct ButlerLocalServer: Decodable, Sendable, Equatable, Identifiable {
  let name: String
  let baseUrl: String
  let models: [String]
  var id: String { baseUrl }
  var modelCount: Int { models.count }
}

/// One catalog row from `GET /v1/power-sources`. `keyFound` is a presence boolean only;
/// `apiKeyEnv` is an environment-variable NAME. No key material is ever carried.
struct ButlerPowerSource: Decodable, Sendable, Equatable, Identifiable {
  let id: String
  let label: String
  let type: String
  let baseUrl: String
  let local: Bool
  let sampleModels: [String]
  let keyFound: Bool
  let apiKeyEnv: String?
}

/// The engine's currently attached provider, as returned alongside the catalog.
struct ButlerProviderSnapshot: Decodable, Sendable, Equatable {
  let type: String
  let baseUrl: String
  let model: String
  let apiKeyEnv: String?
}

/// Shape consumed: `{ "sources": [ButlerPowerSource], "current": ButlerProviderSnapshot? }`.
struct ButlerPowerSources: Decodable, Sendable, Equatable {
  let sources: [ButlerPowerSource]
  let current: ButlerProviderSnapshot?
}

enum SetupDetectionError: LocalizedError, Equatable {
  case invalidResponse

  var errorDescription: String? {
    "The engine returned an unreadable server list. Detect again, or choose a provider manually."
  }
}

/// Read-only local-server detection and the first-run completion gate.
/// Nothing here attaches, switches, or starts the engine; selection only fills Setup fields.
enum SetupLocalServers {
  static let maxBytes = 256 * 1024
  static let maxModels = 50

  /// Loopback candidates probed directly when the engine is not running (first run).
  /// Mirrors the daemon's `localServerCandidates` so both paths report the same servers.
  static let directCandidates: [(name: String, baseUrl: String)] = [
    ("Ollama", "http://127.0.0.1:11434/v1"),
    ("LM Studio", "http://127.0.0.1:1234/v1"),
    ("Nativ / mlx-vlm", "http://127.0.0.1:8080/v1"),
  ]

  private static func sanitize(_ raw: String, maxBytes: Int = 200) -> String? {
    let value = raw.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !value.isEmpty, value.utf8.count <= maxBytes,
          value.rangeOfCharacter(from: .controlCharacters) == nil,
          AppLogger.scrubSecrets(value) == value else { return nil }
    return value
  }

  static func parseServers(_ data: Data) throws -> [ButlerLocalServer] {
    guard data.count <= maxBytes else { throw SetupDetectionError.invalidResponse }
    struct Envelope: Decodable { let servers: [Row] }
    struct Row: Decodable { let name: String; let baseUrl: String; let models: [String]? }
    let envelope: Envelope
    do { envelope = try JSONDecoder().decode(Envelope.self, from: data) }
    catch { throw SetupDetectionError.invalidResponse }
    var rows: [ButlerLocalServer] = []
    var seen = Set<String>()
    for row in envelope.servers {
      guard let name = sanitize(row.name, maxBytes: 100),
            let address = CustomEndpoint(row.baseUrl),
            seen.insert(address.baseURL).inserted else { continue }
      var models: [String] = []
      var seenModels = Set<String>()
      for raw in row.models ?? [] {
        guard let id = sanitize(raw), seenModels.insert(id).inserted else { continue }
        models.append(id)
        if models.count >= maxModels { break }
      }
      rows.append(ButlerLocalServer(name: name, baseUrl: address.baseURL, models: models))
    }
    return rows
  }

  static func parsePowerSources(_ data: Data) throws -> ButlerPowerSources {
    guard data.count <= maxBytes else { throw SetupDetectionError.invalidResponse }
    struct Envelope: Decodable { let sources: [SourceRow]; let current: CurrentRow? }
    struct SourceRow: Decodable {
      let id: String; let label: String; let type: String; let baseUrl: String
      let local: Bool; let sampleModels: [String]?; let keyFound: Bool; let apiKeyEnv: String?
    }
    struct CurrentRow: Decodable { let type: String; let baseUrl: String; let model: String; let apiKeyEnv: String? }
    let envelope: Envelope
    do { envelope = try JSONDecoder().decode(Envelope.self, from: data) }
    catch { throw SetupDetectionError.invalidResponse }
    let sources = envelope.sources.compactMap { row -> ButlerPowerSource? in
      guard let id = sanitize(row.id, maxBytes: 64),
            let label = sanitize(row.label, maxBytes: 100),
            let type = sanitize(row.type, maxBytes: 64),
            let address = CustomEndpoint(row.baseUrl) else { return nil }
      let samples = (row.sampleModels ?? []).compactMap { sanitize($0) }
      return ButlerPowerSource(id: id, label: label, type: type, baseUrl: address.baseURL,
                               local: row.local, sampleModels: samples, keyFound: row.keyFound,
                               apiKeyEnv: row.apiKeyEnv.flatMap { sanitize($0, maxBytes: 100) })
    }
    let current = envelope.current.flatMap { row -> ButlerProviderSnapshot? in
      guard let type = sanitize(row.type, maxBytes: 64),
            let address = CustomEndpoint(row.baseUrl),
            let model = sanitize(row.model, maxBytes: 256) else { return nil }
      return ButlerProviderSnapshot(type: type, baseUrl: address.baseURL, model: model,
                                    apiKeyEnv: row.apiKeyEnv.flatMap { sanitize($0, maxBytes: 100) })
    }
    return ButlerPowerSources(sources: sources, current: current)
  }

  /// A canonical `scheme://host:port` key for a base URL, used to match presets to detected servers.
  /// Loopback hosts (`localhost`, `::1`, `[::1]`) canonicalize to `127.0.0.1`, the host is lowercased,
  /// and an absent port falls back to 443 for https else 80 — so a detected
  /// `http://127.0.0.1:11434/v1` matches the Ollama preset's `http://localhost:11434/v1`.
  private static func matchKey(_ baseURL: String) -> String? {
    guard let components = URLComponents(string: baseURL),
          let scheme = components.scheme?.lowercased(), !scheme.isEmpty,
          let rawHost = components.host?.lowercased(), !rawHost.isEmpty else { return nil }
    let host: String
    switch rawHost {
    case "localhost", "::1", "[::1]": host = "127.0.0.1"
    default: host = rawHost
    }
    let port = components.port ?? (scheme == "https" ? 443 : 80)
    return "\(scheme)://\(host):\(port)"
  }

  /// The preset that owns a detected baseUrl, or `.custom` for anything else (e.g. Nativ).
  static func provider(for baseUrl: String) -> ButlerProvider {
    guard let address = CustomEndpoint(baseUrl), let key = matchKey(address.baseURL) else { return .custom }
    for preset in [ButlerProvider.ollama, .lmStudio, .lemonade] {
      if matchKey(preset.defaultBaseURL) == key { return preset }
    }
    return .custom
  }

  /// Direct, read-only probe of this Mac used when the engine is not running.
  /// Loopback only, bounded by ModelDiscovery's timeout, no retries; a dead server is skipped.
  static func probeDirectly() async -> [ButlerLocalServer] {
    await withTaskGroup(of: ButlerLocalServer?.self) { group in
      for candidate in directCandidates {
        group.addTask {
          guard let entries = try? await ModelDiscovery.listModelEntries(endpoint: candidate.baseUrl, key: "", provider: .custom) else { return nil }
          return ButlerLocalServer(name: candidate.name, baseUrl: candidate.baseUrl, models: entries.map(\.id))
        }
      }
      var found: [ButlerLocalServer] = []
      for await row in group { if let row { found.append(row) } }
      return found.sorted { $0.baseUrl < $1.baseUrl }
    }
  }
}

/// The items a first-run Setup must collect before Butler may act.
enum SetupRequirement: String, CaseIterable, Sendable {
  case provider, endpoint, key, model
}

/// Pure completion gate. ADR-0006: nothing is preselected; every required item must be
/// explicitly chosen. Safety-relevant validation (endpoint form, key presence) fails here,
/// locally and instantly, before any network call or save.
struct SetupGate: Equatable, Sendable {
  let provider: ButlerProvider
  let endpoint: String
  let model: String
  let keyEntered: Bool
  let keySaved: Bool

  var providerChosen: Bool { provider != .unselected }
  var endpointRequired: Bool { provider.usesEditableEndpoint }
  var endpointReady: Bool { !endpointRequired || CustomEndpoint(endpoint) != nil }
  var keyRequired: Bool { provider.requiresAPIKey(at: endpoint) }
  var keyReady: Bool { !keyRequired || keyEntered || keySaved }
  var modelChosen: Bool { !model.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }
  var canSave: Bool { providerChosen && endpointReady && keyReady && modelChosen }

  var missing: [SetupRequirement] {
    var items: [SetupRequirement] = []
    if !providerChosen { items.append(.provider) }
    if !endpointReady { items.append(.endpoint) }
    if !keyReady { items.append(.key) }
    if !modelChosen { items.append(.model) }
    return items
  }

  /// One specific cause + fix for the first missing item, in step order.
  var hint: String? {
    switch missing.first {
    case .provider: return "Choose where your AI runs: a cloud provider, a detected local server, or Custom."
    case .endpoint: return "Enter an endpoint URL (HTTPS, or HTTP on this Mac) for \(provider.displayName)."
    case .key: return "Paste an API key for \(provider.displayName) to save."
    case .model: return "Choose a model from the list, or enter a model ID, to save."
    case nil: return nil
    }
  }
}