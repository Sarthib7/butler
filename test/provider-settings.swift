import Foundation

@main
struct ProviderSettingsChecks {
  @MainActor static func main() throws {
    let name = "ai.butler.test.\(UUID())"
    let defaults = UserDefaults(suiteName: name)!
    defer { defaults.removePersistentDomain(forName: name) }
    defaults.set("  ", forKey: "model")
    var settings = AppSettings(defaults: defaults)
    precondition(settings.effectiveModel == "gpt-4.1")
    precondition(settings.effectiveBaseURL == "https://api.openai.com/v1")
    precondition(settings.requiresAPIKey)
    defaults.set(ButlerProvider.anthropic.rawValue, forKey: "provider")
    settings = AppSettings(defaults: defaults)
    precondition(settings.effectiveModel == "claude-sonnet-4-5")
    precondition(settings.effectiveBaseURL == "https://api.anthropic.com")
    precondition(settings.requiresAPIKey)
    defaults.set(ButlerProvider.custom.rawValue, forKey: "provider")
    settings = AppSettings(defaults: defaults)
    precondition(settings.effectiveModel.isEmpty)
    precondition(settings.effectiveBaseURL == "https://openrouter.ai/api/v1")
    precondition(settings.requiresAPIKey)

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
    print("Provider settings: model defaults, URL normalization, origin scope, and key requirements passed")
  }
}
