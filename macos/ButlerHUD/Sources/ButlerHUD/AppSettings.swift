import Foundation
import Observation
import Security

/// How long the HUD keeps its own log file on disk. "Keep forever" is the
/// non-destructive default: nothing is ever deleted unless the user explicitly
/// picks a finite window.
enum LogRetention: String, CaseIterable, Identifiable, Hashable {
  case forever
  case oneDay
  case sevenDays
  case thirtyDays

  var id: Self { self }
  var displayName: String {
    switch self {
    case .forever: "Keep forever"
    case .oneDay: "1 day"
    case .sevenDays: "7 days"
    case .thirtyDays: "30 days"
    }
  }
  var days: Int? {
    switch self {
    case .forever: nil
    case .oneDay: 1
    case .sevenDays: 7
    case .thirtyDays: 30
    }
  }
}

enum ButlerProvider: String, CaseIterable, Identifiable {
  case unselected
  case openai
  case anthropic
  case deepseek
  case ollama
  case lmStudio
  case lemonade
  case custom

  var id: Self { self }
  var displayName: String {
    switch self {
    case .unselected: "Not selected"
    case .openai: "OpenAI"
    case .anthropic: "Anthropic"
    case .deepseek: "DeepSeek"
    case .ollama: "Ollama"
    case .lmStudio: "LM Studio"
    case .lemonade: "Lemonade"
    case .custom: "Custom"
    }
  }
  var apiKeyEnv: String {
    switch self {
    case .unselected: ""
    case .openai: "OPENAI_API_KEY"
    case .anthropic: "ANTHROPIC_API_KEY"
    case .deepseek: "DEEPSEEK_API_KEY"
    case .ollama: "OLLAMA_API_KEY"
    case .lmStudio: "LMSTUDIO_API_KEY"
    case .lemonade: "LEMONADE_API_KEY"
    case .custom: "BUTLER_CUSTOM_API_KEY"
    }
  }
  var defaultBaseURL: String {
    switch self {
    case .unselected: ""
    case .openai: "https://api.openai.com/v1"
    case .anthropic: "https://api.anthropic.com/v1"
    case .deepseek: "https://api.deepseek.com"
    case .ollama: "http://localhost:11434/v1"
    case .lmStudio: "http://localhost:1234/v1"
    case .lemonade: "http://localhost:13305/v1"
    case .custom: "https://openrouter.ai/api/v1"
    }
  }
  var runtimeType: String { self == .anthropic ? "anthropic" : "openai-compatible" }
  var recommendedModels: [String] {
    switch self {
    case .openai: ["gpt-4.1", "gpt-4.1-mini", "gpt-4o", "o4-mini"]
    case .anthropic: ["claude-sonnet-4-5", "claude-opus-4-1", "claude-haiku-4-5"]
    case .deepseek: ["deepseek-flash", "deepseek-chat"]
    case .unselected, .ollama, .lmStudio, .lemonade, .custom: []
    }
  }
  var usesEditableEndpoint: Bool {
    switch self {
    case .ollama, .lmStudio, .lemonade, .custom: true
    case .unselected, .openai, .anthropic, .deepseek: false
    }
  }
  var endpointDefaultsKey: String? {
    switch self {
    case .ollama: "ollamaBaseURL"
    case .lmStudio: "lmStudioBaseURL"
    case .lemonade: "lemonadeBaseURL"
    case .custom: "customBaseURL"
    case .unselected, .openai, .anthropic, .deepseek: nil
    }
  }

  func requiresAPIKey(at baseURL: String) -> Bool {
    switch self {
    case .unselected, .openai, .anthropic, .deepseek: return true
    case .ollama, .lmStudio, .lemonade, .custom:
      return CustomEndpoint(baseURL)?.isLoopback != true
    }
  }

  /// The daemon appends `/messages` to the base URL it receives, and Anthropic
  /// serves its API under `/v1`; a base without it yields HTTP 404. Normalize
  /// once here: idempotent, never doubles an existing `/v1`, other providers
  /// pass through untouched.
  static func normalizedBaseURL(_ baseURL: String, for provider: ButlerProvider) -> String {
    guard provider == .anthropic else { return baseURL }
    var value = baseURL.trimmingCharacters(in: .whitespacesAndNewlines)
    while value.hasSuffix("/") { value.removeLast() }
    guard !value.isEmpty else { return ButlerProvider.anthropic.defaultBaseURL }
    if value.hasSuffix("/v1") || value.contains("/v1/") { return value }
    return value + "/v1"
  }
}

struct CustomEndpoint {
  let baseURL: String
  let origin: String
  let isLoopback: Bool

  init?(_ input: String) {
    let trimmed = input.trimmingCharacters(in: .whitespacesAndNewlines)
    let decoded = trimmed.removingPercentEncoding ?? trimmed
    guard !trimmed.isEmpty, trimmed.utf8.count <= 2048, !trimmed.contains("\\"),
          !trimmed.contains(where: \.isWhitespace), trimmed.rangeOfCharacter(from: .controlCharacters) == nil,
          AppLogger.scrubSecrets(decoded) == decoded,
          var parts = URLComponents(string: trimmed),
          let scheme = parts.scheme?.lowercased(), let host = parts.host?.lowercased(), !host.isEmpty,
          parts.user == nil, parts.password == nil, parts.query == nil, parts.fragment == nil,
          parts.percentEncodedHost?.contains("%") == false,
          parts.port.map({ (1...65535).contains($0) }) ?? true else { return nil }
    let loopback = ["127.0.0.1", "localhost", "::1", "[::1]"].contains(host)
    guard scheme == "https" || (scheme == "http" && loopback) else { return nil }
    parts.scheme = scheme
    while parts.percentEncodedPath.hasSuffix("/") { parts.percentEncodedPath.removeLast() }
    guard let url = parts.url else { return nil }
    baseURL = url.absoluteString
    origin = "\(scheme)://\(host):\(parts.port ?? (scheme == "https" ? 443 : 80))"
    isLoopback = loopback
  }
}

@MainActor
@Observable
final class AppSettings {
  private let defaults: UserDefaults
  private(set) var provider: ButlerProvider {
    didSet { defaults.set(provider.rawValue, forKey: "provider") }
  }
  private(set) var model: String {
    didSet { defaults.set(model, forKey: "model") }
  }
  private(set) var customBaseURL: String {
    didSet { defaults.set(customBaseURL, forKey: "customBaseURL") }
  }
  private(set) var ollamaBaseURL: String {
    didSet { defaults.set(ollamaBaseURL, forKey: "ollamaBaseURL") }
  }
  private(set) var lmStudioBaseURL: String {
    didSet { defaults.set(lmStudioBaseURL, forKey: "lmStudioBaseURL") }
  }
  private(set) var lemonadeBaseURL: String {
    didSet { defaults.set(lemonadeBaseURL, forKey: "lemonadeBaseURL") }
  }
  var onDeviceSpeechOnly: Bool {
    didSet { defaults.set(onDeviceSpeechOnly, forKey: "onDeviceSpeechOnly") }
  }
  var speakReplies: Bool {
    didSet { defaults.set(speakReplies, forKey: "speakReplies") }
  }
  var logRetention: LogRetention {
    didSet {
      defaults.set(logRetention.rawValue, forKey: "logRetention")
      AppLogger.setRetention(days: logRetention.days)
    }
  }
  var setupProvider: ButlerProvider { provider }
  var effectiveModel: String { model.trimmingCharacters(in: .whitespacesAndNewlines) }
  var effectiveBaseURL: String { baseURL(for: provider) }
  var requiresAPIKey: Bool { provider.requiresAPIKey(at: effectiveBaseURL) }
  var onboardingCompleted: Bool {
    didSet { defaults.set(onboardingCompleted, forKey: "onboardingCompleted") }
  }

  init(defaults: UserDefaults = .standard) {
    self.defaults = defaults
    let provider = defaults.string(forKey: "provider").flatMap(ButlerProvider.init(rawValue:)) ?? .unselected
    self.provider = provider
    model = defaults.string(forKey: "model") ?? ""
    customBaseURL = defaults.string(forKey: "customBaseURL") ?? ButlerProvider.custom.defaultBaseURL
    ollamaBaseURL = defaults.string(forKey: "ollamaBaseURL") ?? ButlerProvider.ollama.defaultBaseURL
    lmStudioBaseURL = defaults.string(forKey: "lmStudioBaseURL") ?? ButlerProvider.lmStudio.defaultBaseURL
    lemonadeBaseURL = defaults.string(forKey: "lemonadeBaseURL") ?? ButlerProvider.lemonade.defaultBaseURL
    onDeviceSpeechOnly = defaults.bool(forKey: "onDeviceSpeechOnly")
    speakReplies = defaults.object(forKey: "speakReplies") as? Bool ?? false
    logRetention = defaults.string(forKey: "logRetention").flatMap(LogRetention.init(rawValue:)) ?? .forever
    onboardingCompleted = defaults.bool(forKey: "onboardingCompleted")
    // Apply the saved window once at launch (Keep forever is a no-op).
    AppLogger.setRetention(days: logRetention.days)
  }

  func baseURL(for provider: ButlerProvider) -> String {
    switch provider {
    case .ollama: ollamaBaseURL
    case .lmStudio: lmStudioBaseURL
    case .lemonade: lemonadeBaseURL
    case .custom: customBaseURL
    case .openai, .anthropic, .deepseek: provider.defaultBaseURL
    case .unselected: ""
    }
  }

  private func setBaseURL(_ value: String, for provider: ButlerProvider) {
    switch provider {
    case .ollama: ollamaBaseURL = value
    case .lmStudio: lmStudioBaseURL = value
    case .lemonade: lemonadeBaseURL = value
    case .custom: customBaseURL = value
    case .unselected, .openai, .anthropic, .deepseek: break
    }
  }

  private func query(for provider: ButlerProvider) -> [String: Any] {
    [
      kSecClass as String: kSecClassGenericPassword,
      kSecAttrService as String: "ai.butler.app",
      kSecAttrAccount as String: provider.rawValue,
    ]
  }

  func saveConfiguration(provider: ButlerProvider, model: String, endpoint: String, key: String) throws {
    guard provider != .unselected else { throw SettingsError.missingProvider }
    let key = key.trimmingCharacters(in: .whitespacesAndNewlines)
    let model = model.trimmingCharacters(in: .whitespacesAndNewlines)
    if !key.isEmpty { AppLogger.registerSecrets(key) }
    let parsed = provider.usesEditableEndpoint ? CustomEndpoint(endpoint) : nil
    guard !provider.usesEditableEndpoint || parsed != nil else { throw SettingsError.invalidEndpoint }
    let saved = loadAPIKey(for: provider, endpoint: endpoint)
    guard AppLogger.scrubSecrets(model) == model, model.utf8.count <= 256,
          model.rangeOfCharacter(from: .controlCharacters) == nil else { throw SettingsError.invalidModel }
    guard !model.isEmpty else { throw SettingsError.missingModel }
    if !key.isEmpty { try saveAPIKey(key, for: provider, endpoint: endpoint) }
    else if provider.requiresAPIKey(at: endpoint), saved == nil { throw SettingsError.missingKey }
    if let parsed { setBaseURL(parsed.baseURL, for: provider) }
    self.provider = provider
    self.model = model
  }

  func saveAPIKey(_ key: String, for provider: ButlerProvider, endpoint: String? = nil) throws {
    guard !key.isEmpty, key.utf8.count <= 4096, !key.contains(where: \.isWhitespace),
          key.rangeOfCharacter(from: .controlCharacters) == nil else {
      throw SettingsError.invalidKey
    }
    let query = query(for: provider)
    var value = [kSecValueData as String: Data(key.utf8)]
    if provider.usesEditableEndpoint {
      guard let address = CustomEndpoint(endpoint ?? baseURL(for: provider)) else { throw SettingsError.invalidEndpoint }
      value[kSecAttrGeneric as String] = Data(address.origin.utf8)
    }
    var status = SecItemUpdate(query as CFDictionary, value as CFDictionary)
    if status == errSecItemNotFound {
      status = SecItemAdd(query.merging(value) { _, value in value } as CFDictionary, nil)
    }
    guard status == errSecSuccess else { throw SettingsError.keychain(status) }
    AppLogger.registerSecrets(key)
  }

  func loadAPIKey(for provider: ButlerProvider, endpoint: String? = nil) -> String? {
    var request = query(for: provider)
    request[kSecReturnData as String] = true
    request[kSecMatchLimit as String] = kSecMatchLimitOne
    let origin: String?
    if provider.usesEditableEndpoint {
      guard let address = CustomEndpoint(endpoint ?? baseURL(for: provider)) else { return nil }
      origin = address.origin
      request[kSecReturnAttributes as String] = true
    } else {
      origin = nil
    }
    var item: CFTypeRef?
    guard SecItemCopyMatching(request as CFDictionary, &item) == errSecSuccess else { return nil }
    let data: Data?
    if let origin {
      guard let attributes = item as? [String: Any],
            attributes[kSecAttrGeneric as String] as? Data == Data(origin.utf8) else { return nil }
      data = attributes[kSecValueData as String] as? Data
    } else {
      data = item as? Data
    }
    guard let data, let key = String(data: data, encoding: .utf8), !key.isEmpty else { return nil }
    AppLogger.registerSecrets(key)
    return key
  }

  func hasAPIKey(for provider: ButlerProvider, endpoint: String? = nil) -> Bool {
    loadAPIKey(for: provider, endpoint: endpoint) != nil
  }

  func deleteAPIKey(for provider: ButlerProvider) throws {
    let status = SecItemDelete(query(for: provider) as CFDictionary)
    guard status == errSecSuccess || status == errSecItemNotFound else { throw SettingsError.keychain(status) }
  }

  // V22: restrict the legacy plaintext key file after a successful Keychain import so
  // the raw key is no longer world-readable by other local users or stale permissions.
  nonisolated static func tightenLegacyKeyFile(at url: URL) -> Bool {
    let fm = FileManager.default
    guard fm.fileExists(atPath: url.path) else { return false }
    return (try? fm.setAttributes([.posixPermissions: 0o600], ofItemAtPath: url.path)) != nil
  }

  func importLegacyOpenAIKeyOnce() {
    let marker = "checkedLegacyOpenAIKey"
    guard !defaults.bool(forKey: marker) else { return }
    defaults.set(true, forKey: marker)
    var request = query(for: .openai)
    request[kSecMatchLimit as String] = kSecMatchLimitOne
    request[kSecReturnAttributes as String] = true
    var item: CFTypeRef?
    guard SecItemCopyMatching(request as CFDictionary, &item) == errSecItemNotFound else { return }
    let file = FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent(".config/butler/env")
    guard let handle = try? FileHandle(forReadingFrom: file) else { return }
    defer { try? handle.close() }
    guard let data = try? handle.read(upToCount: 64 * 1024), data.count < 64 * 1024,
          let contents = String(data: data, encoding: .utf8) else { return }
    for line in contents.split(whereSeparator: \.isNewline).reversed() {
      let parts = line.split(separator: "=", maxSplits: 1)
      guard parts.count == 2 else { continue }
      let name = parts[0].trimmingCharacters(in: .whitespaces)
      guard name == "OPENAI_API_KEY" || name == "export OPENAI_API_KEY" else { continue }
      var value = parts[1].trimmingCharacters(in: .whitespaces)
      if value.count >= 2, value.first == value.last, (value.first == "\"" || value.first == "'") {
        value = String(value.dropFirst().dropLast())
      }
      guard value.hasPrefix("sk-"), value.range(of: #"^sk-[A-Za-z0-9_-]+$"#, options: .regularExpression) != nil else { return }
      do {
        try saveAPIKey(value, for: .openai)
        if Self.tightenLegacyKeyFile(at: file) {
          AppLogger.logHUD("Imported an existing OpenAI key into Keychain and restricted the plaintext copy in ~/.config/butler/env to this user.")
        } else {
          AppLogger.logHUD("Imported an existing OpenAI key into Keychain. A plaintext copy remains in ~/.config/butler/env; consider deleting it.")
        }
      } catch {
        AppLogger.logHUD("Could not import the existing OpenAI key into Keychain.")
      }
      return
    }
  }
}

enum SettingsError: LocalizedError {
  case invalidKey
  case missingKey
  case missingProvider
  case invalidEndpoint
  case invalidModel
  case missingModel
  case keychain(OSStatus)

  var errorDescription: String? {
    switch self {
    case .invalidKey: return "API keys can't contain spaces or line breaks. Paste the key again."
    case .missingKey: return "No API key saved for this provider or endpoint. Paste the key, then save."
    case .missingProvider: return "No provider chosen. Pick a provider in Setup, then save."
    case .invalidEndpoint: return "Enter an HTTPS URL or a loopback HTTP URL without credentials, a query, or a fragment."
    case .invalidModel: return "Enter a model ID without secrets or control characters."
    case .missingModel: return "No model chosen. Pick a model from the list, or enter a model ID."
    case .keychain(let status): return "Keychain error \(status). Unlock Keychain Access, then try again."
    }
  }
}
