import Foundation

@main
struct ModelDiscoveryAuthChecks {
  @MainActor static func main() throws {
    // Per-provider request shape: Anthropic must use x-api-key + anthropic-version,
    // never Authorization. OpenAI-compatible providers use Bearer when keyed.
    let anthropic = ModelDiscovery.request(endpoint: "https://api.anthropic.com", key: "sk-ant-fixture", provider: .anthropic)
    precondition(anthropic?.url?.absoluteString == "https://api.anthropic.com/v1/models",
                 "Unexpected Anthropic models URL: \(String(describing: anthropic?.url))")
    precondition(anthropic?.httpMethod == "GET")
    precondition(anthropic?.value(forHTTPHeaderField: "x-api-key") == "sk-ant-fixture")
    precondition(anthropic?.value(forHTTPHeaderField: "anthropic-version") == "2023-06-01")
    precondition(anthropic?.value(forHTTPHeaderField: "authorization") == nil,
                 "Anthropic must not receive a Bearer Authorization header")
    precondition(anthropic?.value(forHTTPHeaderField: "accept") == "application/json")
    precondition(anthropic?.timeoutInterval == ModelDiscovery.timeout)
    // An endpoint that already carries /v1 must not double it.
    let anthropicV1 = ModelDiscovery.request(endpoint: "https://api.anthropic.com/v1", key: "sk-ant-fixture", provider: .anthropic)
    precondition(anthropicV1?.url?.absoluteString == "https://api.anthropic.com/v1/models")
    // No key: no credential headers at all.
    let anthropicKeyless = ModelDiscovery.request(endpoint: "https://api.anthropic.com", key: "  ", provider: .anthropic)
    precondition(anthropicKeyless?.value(forHTTPHeaderField: "x-api-key") == nil)
    precondition(anthropicKeyless?.value(forHTTPHeaderField: "authorization") == nil)
    // Key sanity checks still apply to Anthropic.
    precondition(ModelDiscovery.request(endpoint: "https://api.anthropic.com", key: "bad key", provider: .anthropic) == nil)
    precondition(ModelDiscovery.request(endpoint: "http://api.anthropic.com", key: "sk-ant-fixture", provider: .anthropic) == nil)

    for provider in [ButlerProvider.openai, .deepseek] {
      let request = ModelDiscovery.request(endpoint: provider.defaultBaseURL, key: "dummy-token", provider: provider)
      precondition(request?.url?.absoluteString == "\(provider.defaultBaseURL)/models")
      precondition(request?.value(forHTTPHeaderField: "authorization") == "Bearer dummy-token",
                   "\(provider) must keep Bearer auth")
      precondition(request?.value(forHTTPHeaderField: "x-api-key") == nil)
      precondition(request?.value(forHTTPHeaderField: "anthropic-version") == nil)
    }
    for provider in [ButlerProvider.ollama, .lmStudio, .lemonade] {
      let keyed = ModelDiscovery.request(endpoint: provider.defaultBaseURL, key: "dummy-token", provider: provider)
      precondition(keyed?.value(forHTTPHeaderField: "authorization") == "Bearer dummy-token")
      let keyless = ModelDiscovery.request(endpoint: provider.defaultBaseURL, key: "", provider: provider)
      precondition(keyless?.url?.absoluteString == "\(provider.defaultBaseURL)/models")
      precondition(keyless?.value(forHTTPHeaderField: "authorization") == nil,
                   "\(provider) without a key must send no auth header")
      precondition(keyless?.value(forHTTPHeaderField: "x-api-key") == nil)
    }
    let customKeyed = ModelDiscovery.request(endpoint: "https://openrouter.ai/api/v1", key: "dummy-token", provider: .custom)
    precondition(customKeyed?.value(forHTTPHeaderField: "authorization") == "Bearer dummy-token")
    precondition(customKeyed?.value(forHTTPHeaderField: "x-api-key") == nil)
    let customLocal = ModelDiscovery.request(endpoint: "http://127.0.0.1:11434/v1", key: "", provider: .custom)
    precondition(customLocal?.value(forHTTPHeaderField: "authorization") == nil)
    // The legacy two-argument call stays OpenAI-compatible (Bearer).
    let legacy = ModelDiscovery.request(endpoint: "https://models.example.com/v1", key: "dummy-token")
    precondition(legacy?.value(forHTTPHeaderField: "authorization") == "Bearer dummy-token")

    // Anthropic-shaped payload: data[].id plus display_name and pagination fields.
    let anthropicPayload = Data(#"{"data":[{"id":"claude-sonnet-4-5","display_name":"Claude Sonnet 4.5","type":"model"},{"id":"claude-opus-4-1","display_name":"Claude Opus 4.1","type":"model"}],"first_id":"claude-sonnet-4-5","last_id":"claude-opus-4-1","has_more":false}"#.utf8)
    let anthropicEntries = try ModelDiscovery.parseModelEntries(anthropicPayload)
    precondition(anthropicEntries.map(\.id) == ["claude-opus-4-1", "claude-sonnet-4-5"])
    precondition(anthropicEntries.first?.displayName == "Claude Opus 4.1")
    let anthropicIDs = try ModelDiscovery.parseModels(anthropicPayload)
    precondition(anthropicIDs == ["claude-opus-4-1", "claude-sonnet-4-5"],
                 "id contract must survive display_name support")

    // OpenAI-shaped payload: object list envelope.
    let openAIPayload = Data(#"{"object":"list","data":[{"id":"gpt-4.1","object":"model","owned_by":"openai"},{"id":"gpt-4o","object":"model","owned_by":"system"}]}"#.utf8)
    let openAIEntries = try ModelDiscovery.parseModelEntries(openAIPayload)
    precondition(openAIEntries.map(\.id) == ["gpt-4.1", "gpt-4o"])
    precondition(openAIEntries.allSatisfy { $0.displayName == nil })
    let openAIDs = try ModelDiscovery.parseModels(openAIPayload)
    precondition(openAIDs == ["gpt-4.1", "gpt-4o"])

    // Display labels are sanitized; ids keep the existing trim/dedupe/sort contract.
    let messy = Data(#"{"data":[{"id":" b ","display_name":"  Bee  "},{"id":"a"},{"id":"a","display_name":"dup"},{"id":"c","display_name":"bad\nname"},{"id":"d","display_name":"d"},{"id":""},{"id":"bad\nid"}]}"#.utf8)
    let messyEntries = try ModelDiscovery.parseModelEntries(messy)
    precondition(messyEntries.map(\.id) == ["a", "b", "c", "d"])
    precondition(messyEntries.first(where: { $0.id == "b" })?.displayName == "Bee")
    precondition(messyEntries.first(where: { $0.id == "c" })?.displayName == nil)
    precondition(messyEntries.first(where: { $0.id == "d" })?.displayName == nil)
    let messyIDs = try ModelDiscovery.parseModels(messy)
    precondition(messyIDs == ["a", "b", "c", "d"])

    // Byte cap and malformed payloads throw typed errors.
    do {
      _ = try ModelDiscovery.parseModelEntries(Data(repeating: 65, count: ModelDiscovery.maxBytes + 1))
      preconditionFailure("Expected responseTooLarge for oversized payload")
    } catch ModelDiscoveryError.responseTooLarge {}
    do {
      _ = try ModelDiscovery.parseModels(Data(repeating: 65, count: ModelDiscovery.maxBytes + 1))
      preconditionFailure("Expected responseTooLarge for oversized payload")
    } catch ModelDiscoveryError.responseTooLarge {}
    for bad in ["{}", "not json", #"{"data":"nope"}"#, #"{"data":[{"no_id":1}]}"#] {
      do {
        _ = try ModelDiscovery.parseModelEntries(Data(bad.utf8))
        preconditionFailure("Expected invalidResponse for \(bad)")
      } catch ModelDiscoveryError.invalidResponse {}
    }
    // Exactly at the cap is allowed through to parsing (then rejected as malformed).
    do {
      _ = try ModelDiscovery.parseModelEntries(Data(repeating: 65, count: ModelDiscovery.maxBytes))
      preconditionFailure("Expected invalidResponse at the byte cap")
    } catch ModelDiscoveryError.invalidResponse {}

    // Errors are actionable and never echo secrets.
    let rejected = ModelDiscoveryError.httpStatus(401).errorDescription ?? ""
    precondition(rejected.contains("key"), "401 must point at the API key: \(rejected)")
    precondition(ModelDiscoveryError.httpStatus(403).errorDescription?.contains("key") == true)
    precondition(ModelDiscoveryError.httpStatus(500).errorDescription?.contains("rejected the API key") != true)
    precondition(ModelDiscoveryError.transport.errorDescription?.contains("manually") == true)
    AppLogger.registerSecrets("sk-ant-fixture")
    precondition(AppLogger.scrubSecrets(rejected) == rejected)
    let secretBearing = Data(#"{"data":[{"id":"sk-ant-fixture"},{"id":"safe-model"}]}"#.utf8)
    let scrubbedIDs = try ModelDiscovery.parseModels(secretBearing)
    precondition(scrubbedIDs == ["safe-model"])

    print("Model discovery auth: per-provider headers, Anthropic/OpenAI parsing, display labels, byte cap, and actionable errors passed")
  }
}
