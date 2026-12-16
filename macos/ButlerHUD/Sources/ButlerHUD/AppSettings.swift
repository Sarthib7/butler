import Foundation
import Observation
import Security

enum ButlerProvider: String, CaseIterable, Identifiable {
  case openai
  case anthropic

  var id: Self { self }
  var displayName: String { self == .openai ? "OpenAI" : "Anthropic" }
  var apiKeyEnv: String { self == .openai ? "OPENAI_API_KEY" : "ANTHROPIC_API_KEY" }
  var defaultModel: String { self == .openai ? "gpt-4.1" : "claude-sonnet-4-5" }
  var runtimeType: String { self == .openai ? "openai-compatible" : "anthropic" }
}

@MainActor
@Observable
final class AppSettings {
  private let defaults: UserDefaults
  var provider: ButlerProvider {
    didSet { defaults.set(provider.rawValue, forKey: "provider") }
  }
  var model: String {
    didSet { defaults.set(model, forKey: "model") }
  }
  var onboardingCompleted: Bool {
    didSet { defaults.set(onboardingCompleted, forKey: "onboardingCompleted") }
  }

  init(defaults: UserDefaults = .standard) {
    self.defaults = defaults
    let provider = defaults.string(forKey: "provider").flatMap(ButlerProvider.init(rawValue:)) ?? .openai
    self.provider = provider
    model = defaults.string(forKey: "model") ?? provider.defaultModel
    onboardingCompleted = defaults.bool(forKey: "onboardingCompleted")
  }

  private func query(for provider: ButlerProvider) -> [String: Any] {
    [
      kSecClass as String: kSecClassGenericPassword,
      kSecAttrService as String: "ai.butler.app",
      kSecAttrAccount as String: provider.rawValue,
    ]
  }

  func saveAPIKey(_ key: String, for provider: ButlerProvider) throws {
    guard !key.isEmpty, key.utf8.count <= 4096, !key.contains(where: \.isWhitespace), !key.utf8.contains(0) else {
      throw SettingsError.invalidKey
    }
    let query = query(for: provider)
    let value = [kSecValueData as String: Data(key.utf8)]
    var status = SecItemUpdate(query as CFDictionary, value as CFDictionary)
    if status == errSecItemNotFound {
      status = SecItemAdd(query.merging(value) { _, value in value } as CFDictionary, nil)
    }
    guard status == errSecSuccess else { throw SettingsError.keychain(status) }
    AppLogger.registerSecrets(key)
  }

  func loadAPIKey(for provider: ButlerProvider) -> String? {
    var request = query(for: provider)
    request[kSecReturnData as String] = true
    request[kSecMatchLimit as String] = kSecMatchLimitOne
    var item: CFTypeRef?
    guard SecItemCopyMatching(request as CFDictionary, &item) == errSecSuccess,
          let data = item as? Data, let key = String(data: data, encoding: .utf8), !key.isEmpty else { return nil }
    AppLogger.registerSecrets(key)
    return key
  }

  func hasAPIKey(for provider: ButlerProvider) -> Bool {
    loadAPIKey(for: provider) != nil
  }

  func deleteAPIKey(for provider: ButlerProvider) throws {
    let status = SecItemDelete(query(for: provider) as CFDictionary)
    guard status == errSecSuccess || status == errSecItemNotFound else { throw SettingsError.keychain(status) }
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
      if value.count >= 2, value.first == value.last, value.first == "\"" || value.first == "'" {
        value = String(value.dropFirst().dropLast())
      }
      guard value.hasPrefix("sk-"), value.range(of: #"^sk-[A-Za-z0-9_-]+$"#, options: .regularExpression) != nil else { return }
      do {
        try saveAPIKey(value, for: .openai)
        AppLogger.logHUD("Imported an existing OpenAI key into Keychain.")
      } catch {
        AppLogger.logHUD("Could not import the existing OpenAI key into Keychain.")
      }
      return
    }
  }
}

enum SettingsError: LocalizedError {
  case invalidKey
  case keychain(OSStatus)

  var errorDescription: String? {
    switch self {
    case .invalidKey: return "Enter an API key without spaces."
    case .keychain(let status): return "Keychain returned error \(status)."
    }
  }
}
