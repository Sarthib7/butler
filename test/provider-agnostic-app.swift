import Foundation

@main
struct ProviderAgnosticAppChecks {
  @MainActor static func main() async throws {
    let name = "ai.butler.test.agnostic.\(UUID())"
    let defaults = UserDefaults(suiteName: name)!
    defer { defaults.removePersistentDomain(forName: name) }

    // First run: no preselected provider, no preselected model, no branded endpoint.
    var settings = AppSettings(defaults: defaults)
    precondition(settings.provider == .unselected)
    precondition(settings.setupProvider == .unselected)
    precondition(settings.model.isEmpty)
    precondition(settings.effectiveModel.isEmpty)
    precondition(settings.effectiveBaseURL.isEmpty)
    precondition(settings.requiresAPIKey)
    precondition(defaults.object(forKey: "provider") == nil)
    precondition(defaults.object(forKey: "model") == nil)

    // Save and start stay gated until the user chooses a provider.
    do {
      try settings.saveConfiguration(provider: .unselected, model: "some-model", endpoint: "", key: "")
      preconditionFailure("Expected missing provider rejection")
    } catch SettingsError.missingProvider {}
    let daemon = DaemonManager()
    let startUnselected = await daemon.startIfNeeded(settings: settings)
    precondition(startUnselected == false)
    if case .error(let message) = daemon.status {
      precondition(message == SettingsError.missingProvider.localizedDescription)
    } else {
      preconditionFailure("Expected unselected-provider start error, got \(daemon.status)")
    }

    // A chosen provider with no model must not silently substitute a recommended one.
    defaults.set(ButlerProvider.openai.rawValue, forKey: "provider")
    settings = AppSettings(defaults: defaults)
    precondition(settings.provider == .openai)
    precondition(settings.model.isEmpty)
    precondition(settings.effectiveModel.isEmpty)
    do {
      try settings.saveConfiguration(provider: .openai, model: "   ", endpoint: "", key: "")
      preconditionFailure("Expected missing model rejection for branded provider")
    } catch SettingsError.missingModel {}
    let startNoModel = await daemon.startIfNeeded(settings: settings)
    precondition(startNoModel == false)
    if case .error(let message) = daemon.status {
      precondition(message == SettingsError.missingModel.localizedDescription)
    } else {
      preconditionFailure("Expected missing-model start error, got \(daemon.status)")
    }

    // Stored explicit choices are honored exactly.
    defaults.set(ButlerProvider.anthropic.rawValue, forKey: "provider")
    defaults.set("claude-opus-4-1", forKey: "model")
    settings = AppSettings(defaults: defaults)
    precondition(settings.provider == .anthropic)
    precondition(settings.setupProvider == .anthropic)
    precondition(settings.effectiveModel == "claude-opus-4-1")
    precondition(settings.effectiveBaseURL == "https://api.anthropic.com/v1")
    precondition(ButlerProvider.anthropic.defaultBaseURL == "https://api.anthropic.com/v1")
    precondition(ButlerProvider.anthropic.runtimeType == "anthropic")
    defaults.set(ButlerProvider.deepseek.rawValue, forKey: "provider")
    defaults.set("deepseek-chat", forKey: "model")
    settings = AppSettings(defaults: defaults)
    precondition(settings.provider == .deepseek)
    precondition(settings.effectiveModel == "deepseek-chat")
    precondition(settings.effectiveBaseURL == "https://api.deepseek.com")

    // Anthropic base normalization: one rule, idempotent, never doubles /v1.
    let anthropic = ButlerProvider.anthropic
    precondition(ButlerProvider.normalizedBaseURL("https://api.anthropic.com", for: anthropic) == "https://api.anthropic.com/v1")
    precondition(ButlerProvider.normalizedBaseURL("https://api.anthropic.com/", for: anthropic) == "https://api.anthropic.com/v1")
    precondition(ButlerProvider.normalizedBaseURL("https://api.anthropic.com///", for: anthropic) == "https://api.anthropic.com/v1")
    precondition(ButlerProvider.normalizedBaseURL("  https://api.anthropic.com  ", for: anthropic) == "https://api.anthropic.com/v1")
    precondition(ButlerProvider.normalizedBaseURL("https://api.anthropic.com/v1", for: anthropic) == "https://api.anthropic.com/v1")
    precondition(ButlerProvider.normalizedBaseURL("https://api.anthropic.com/v1/", for: anthropic) == "https://api.anthropic.com/v1")
    precondition(ButlerProvider.normalizedBaseURL("https://api.anthropic.com/v1/messages", for: anthropic) == "https://api.anthropic.com/v1/messages")
    precondition(ButlerProvider.normalizedBaseURL("", for: anthropic) == "https://api.anthropic.com/v1")
    // Other providers' bases pass through untouched.
    precondition(ButlerProvider.normalizedBaseURL("https://api.openai.com/v1", for: .openai) == "https://api.openai.com/v1")
    precondition(ButlerProvider.normalizedBaseURL("https://api.deepseek.com", for: .deepseek) == "https://api.deepseek.com")
    precondition(ButlerProvider.normalizedBaseURL("http://localhost:11434/v1", for: .ollama) == "http://localhost:11434/v1")
    precondition(ButlerProvider.normalizedBaseURL("https://openrouter.ai/api/v1", for: .custom) == "https://openrouter.ai/api/v1")
    precondition(ButlerProvider.normalizedBaseURL("https://api.anthropic.com", for: .custom) == "https://api.anthropic.com")

    // Local endpoint validation and loopback key rules are preserved.
    precondition(CustomEndpoint("http://example.com/v1") == nil)
    precondition(CustomEndpoint("http://127.0.0.1:11434/v1/")?.baseURL == "http://127.0.0.1:11434/v1")
    precondition(!ButlerProvider.ollama.requiresAPIKey(at: "http://127.0.0.1:11434/v1"))
    precondition(ButlerProvider.ollama.requiresAPIKey(at: "https://models.example.com/v1"))

    // 404 stays distinguishable from generic HTTP failures (wrong path vs other).
    precondition(ModelDiscoveryError.httpStatus(404).errorDescription == "Provider returned 404: the endpoint path is wrong. Check the Endpoint URL includes /v1, then refresh models.")
    precondition(ModelDiscoveryError.httpStatus(500).errorDescription == "Model server returned HTTP 500.")

    print("Provider-agnostic app: no implicit provider/model defaults, stored choices honored, Anthropic /v1 normalization, save/start gates passed")
  }
}