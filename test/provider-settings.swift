import Foundation

@main
struct ProviderSettingsChecks {
  @MainActor static func main() throws {
    let name = "ai.butler.test.\(UUID())"
    let defaults = UserDefaults(suiteName: name)!
    defer { defaults.removePersistentDomain(forName: name) }
    precondition(AppSettings(defaults: defaults).setupProvider.rawValue == "unselected")
    precondition(defaults.object(forKey: "provider") == nil)
    defaults.set("  ", forKey: "model")
    var settings = AppSettings(defaults: defaults)
    precondition(settings.provider.rawValue == "unselected")
    precondition(settings.effectiveModel.isEmpty)
    precondition(settings.effectiveBaseURL.isEmpty)
    precondition(settings.requiresAPIKey)
    defaults.set(ButlerProvider.anthropic.rawValue, forKey: "provider")
    settings = AppSettings(defaults: defaults)
    precondition(settings.setupProvider == .anthropic)
    precondition(settings.effectiveModel.isEmpty)
    precondition(settings.effectiveBaseURL == "https://api.anthropic.com/v1")
    precondition(settings.requiresAPIKey)
    defaults.set("claude-opus-4-1", forKey: "model")
    settings = AppSettings(defaults: defaults)
    precondition(settings.effectiveModel == "claude-opus-4-1")
    defaults.set("  ", forKey: "model")
    defaults.set(ButlerProvider.deepseek.rawValue, forKey: "provider")
    settings = AppSettings(defaults: defaults)
    precondition(settings.setupProvider == .deepseek)
    precondition(ButlerProvider.deepseek.displayName == "DeepSeek")
    precondition(ButlerProvider.deepseek.apiKeyEnv == "DEEPSEEK_API_KEY")
    precondition(ButlerProvider.deepseek.defaultBaseURL == "https://api.deepseek.com")
    precondition(ButlerProvider.deepseek.runtimeType == "openai-compatible")
    precondition(settings.effectiveModel.isEmpty)
    precondition(settings.effectiveBaseURL == "https://api.deepseek.com")
    precondition(settings.requiresAPIKey)
    precondition(ButlerProvider.deepseek.recommendedModels == ["deepseek-flash", "deepseek-chat"])
    precondition(!ButlerProvider.deepseek.usesEditableEndpoint)
    defaults.set(ButlerProvider.custom.rawValue, forKey: "provider")
    settings = AppSettings(defaults: defaults)
    precondition(settings.effectiveModel.isEmpty)
    precondition(settings.effectiveBaseURL == "https://openrouter.ai/api/v1")
    precondition(settings.requiresAPIKey)

    for (provider, expectedURL) in [
      (ButlerProvider.ollama, "http://localhost:11434/v1"),
      (ButlerProvider.lmStudio, "http://localhost:1234/v1"),
      (ButlerProvider.lemonade, "http://localhost:13305/v1"),
    ] {
      defaults.set(provider.rawValue, forKey: "provider")
      defaults.set("", forKey: "model")
      settings = AppSettings(defaults: defaults)
      precondition(settings.effectiveBaseURL == expectedURL, "Unexpected preset URL for \(provider): \(settings.effectiveBaseURL)")
      precondition(settings.effectiveModel.isEmpty)
      precondition(!settings.requiresAPIKey)
      precondition(provider.requiresAPIKey(at: "https://models.example.com/v1"))
      precondition(provider.requiresAPIKey(at: "http://models.example.com/v1"))
      precondition(!provider.requiresAPIKey(at: "http://127.0.0.1:11434/v1"))
    }

    defaults.set(ButlerProvider.ollama.rawValue, forKey: "provider")
    settings = AppSettings(defaults: defaults)
    do {
      try settings.saveConfiguration(provider: .ollama, model: "", endpoint: "http://localhost:11434/v1", key: "")
      preconditionFailure("Expected missing model rejection for local provider")
    } catch SettingsError.missingModel {}
    do {
      try settings.saveConfiguration(provider: .ollama, model: "llama3.3", endpoint: "http://example.com/v1", key: "")
      preconditionFailure("Expected non-loopback HTTP rejection")
    } catch SettingsError.invalidEndpoint {}
    do {
      try settings.saveConfiguration(provider: .ollama, model: "llama3.3", endpoint: "https://models.example.com/v1", key: "")
      preconditionFailure("Expected missing key rejection for non-loopback endpoint")
    } catch SettingsError.missingKey {}
    try settings.saveConfiguration(provider: .ollama, model: "llama3.3", endpoint: "http://127.0.0.1:11434/v1/", key: "")
    precondition(settings.provider == .ollama)
    precondition(settings.effectiveBaseURL == "http://127.0.0.1:11434/v1")
    precondition(settings.effectiveModel == "llama3.3")
    precondition(!settings.requiresAPIKey)
    precondition(AppSettings(defaults: defaults).ollamaBaseURL == "http://127.0.0.1:11434/v1")

    defaults.set("legacy-voice-id", forKey: "voiceIdentifier")
    defaults.set(1.2, forKey: "speechRate")
    settings = AppSettings(defaults: defaults)
    precondition(!settings.onDeviceSpeechOnly)
    settings.onDeviceSpeechOnly = true
    precondition(AppSettings(defaults: defaults).onDeviceSpeechOnly)
    precondition(!settings.speakReplies)
    settings.speakReplies = true
    precondition(settings.speakReplies)
    precondition(AppSettings(defaults: defaults).speakReplies)
    settings.speakReplies = false
    precondition(!AppSettings(defaults: defaults).speakReplies)

    let request = ModelDiscovery.request(endpoint: "http://localhost:11434/v1", key: "")
    precondition(request?.url?.absoluteString == "http://localhost:11434/v1/models")
    precondition(request?.httpMethod == "GET")
    precondition(request?.value(forHTTPHeaderField: "authorization") == nil)
    let keyedRequest = ModelDiscovery.request(endpoint: "https://models.example.com/v1", key: "dummy-token")
    precondition(keyedRequest?.url?.absoluteString == "https://models.example.com/v1/models")
    precondition(keyedRequest?.value(forHTTPHeaderField: "authorization") == "Bearer dummy-token")
    precondition(ModelDiscovery.request(endpoint: "http://example.com/v1", key: "") == nil)
    precondition(ModelDiscovery.request(endpoint: "file:///v1", key: "") == nil)
    precondition(ModelDiscovery.request(endpoint: "https://models.example.com/v1", key: "bad key") == nil)
    let parsedModels = try ModelDiscovery.parseModels(Data(#"{"data":[{"id":" b "},{"id":"a"},{"id":"a"},{"id":""},{"id":"bad\nid"}]}"#.utf8))
    precondition(parsedModels == ["a", "b"], "Unexpected parsed models: \(parsedModels)")
    precondition((try? ModelDiscovery.parseModels(Data("{}".utf8))) == nil)
    precondition((try? ModelDiscovery.parseModels(Data("not json".utf8))) == nil)
    precondition((try? ModelDiscovery.parseModels(Data(repeating: 65, count: ModelDiscovery.maxBytes + 1))) == nil)

    precondition(CustomEndpoint(" https://openrouter.ai/api/v1/// ")?.baseURL == "https://openrouter.ai/api/v1")
    precondition(CustomEndpoint("https://EXAMPLE.com/v1")?.origin == CustomEndpoint("https://example.com:443/v2")?.origin)
    precondition(CustomEndpoint("https://example.com/v1")?.origin != CustomEndpoint("https://example.com:8443/v1")?.origin)
    for url in ["http://127.0.0.1:11434/v1", "http://localhost/v1", "http://[::1]:8080/v1", "https://localhost/v1"] {
      precondition(CustomEndpoint(url)?.isLoopback == true)
      precondition(!ButlerProvider.custom.requiresAPIKey(at: url))
    }
    for url in ["http://127.0.0.1.example/v1", "http://%6cocalhost/v1", "http://127.0.0.1:65536/v1",
                "http://localhost@evil.example/v1", "http://localhost\\@evil.example/v1",
                "file:///v1", "https://user:password@example.com/v1", "https://example.com/v1?token=abc",
                "https://example.com/v1#key", "https://example.com/v1/sk-fixture"] {
      precondition(CustomEndpoint(url) == nil, "Unexpected endpoint acceptance: \(url)")
    }
    // V21: request paths must stay on the endpoint origin and server ids must be hex-only.
    let local = ButlerEndpoint(url: URL(string: "http://127.0.0.1:4777")!, token: "fixture-token")
    precondition(ButlerClient.requestURL(endpoint: local, path: "/health")?.absoluteString == "http://127.0.0.1:4777/health")
    precondition(ButlerClient.requestURL(endpoint: local, path: "/v1/tasks/0f8fad5b-d9cb-469f-a165-70867728950e") != nil)
    let hostilePaths = ["https://attacker.example/collect", "//attacker.example/collect",
                        "http://127.0.0.1:4778/v1/tasks", "http://localhost@attacker.example/x",
                        "health", "file:///etc/passwd", "/v1/tasks/" + String(repeating: "\\", count: 2)]
    for hostile in hostilePaths {
      precondition(ButlerClient.requestURL(endpoint: local, path: hostile) == nil, "Unexpected request URL acceptance: \(hostile)")
    }
    precondition(ButlerClient.safeIdentifier("0123456789abcdefABCDEF-") != nil)
    precondition(ButlerClient.safeIdentifier("0f8fad5b-d9cb-469f-a165-70867728950e") != nil)
    for badID in ["", "https://attacker.example/collect", "../../etc/passwd", "a b", "%2F", "id?x=1",
                  String(repeating: "a", count: 129)] {
      precondition(ButlerClient.safeIdentifier(badID) == nil, "Unexpected identifier acceptance: \(badID)")
    }

    // V22: the legacy plaintext key file is tightened after a Keychain import.
    let legacy = FileManager.default.temporaryDirectory.appendingPathComponent("butler-legacy-env-\(UUID())")
    FileManager.default.createFile(atPath: legacy.path, contents: Data("OPENAI_API_KEY=sk-fixture\n".utf8),
                                   attributes: [.posixPermissions: 0o644])
    defer { try? FileManager.default.removeItem(at: legacy) }
    precondition(AppSettings.tightenLegacyKeyFile(at: legacy))
    let legacyAttributes = (try? FileManager.default.attributesOfItem(atPath: legacy.path)) ?? [:]
    precondition((legacyAttributes[.posixPermissions] as? NSNumber)?.uint16Value == 0o600,
                 "Unexpected legacy key file mode: \(String(describing: legacyAttributes[.posixPermissions]))")
    precondition(!AppSettings.tightenLegacyKeyFile(at: legacy.appendingPathComponent("missing")))

    print("Provider settings: presets, URL normalization, origin scope, discovery parsing, reply toggle, and key requirements passed")
  }
}
