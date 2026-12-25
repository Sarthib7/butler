import Foundation

@main
struct SetupFirstChecks {
  @MainActor static func main() throws {
    // 1. Decode GET /v1/local-providers into selectable rows (name, baseUrl, models).
    let serversPayload = Data(#"""
    {"servers":[
      {"name":"Ollama","baseUrl":"http://127.0.0.1:11434/v1","models":["llama3.3","qwen2.5"]},
      {"name":"LM Studio","baseUrl":"http://127.0.0.1:1234/v1","models":["local-model"]},
      {"name":"Nativ / mlx-vlm","baseUrl":"http://127.0.0.1:8080/v1","models":["mlx-community/VLM"]}
    ]}
    """#.utf8)
    let servers = try SetupLocalServers.parseServers(serversPayload)
    precondition(servers.count == 3, "Expected three detected servers, got \(servers.count)")
    precondition(servers[0].name == "Ollama" && servers[0].baseUrl == "http://127.0.0.1:11434/v1")
    precondition(servers[0].models == ["llama3.3", "qwen2.5"] && servers[0].modelCount == 2)
    precondition(servers[2].name == "Nativ / mlx-vlm")

    // Selecting a detected server maps to the right provider/endpoint. Known loopback
    // presets map to themselves; anything else (Nativ) maps to custom with its own URL.
    precondition(SetupLocalServers.provider(for: servers[0].baseUrl) == .ollama)
    precondition(SetupLocalServers.provider(for: servers[1].baseUrl) == .lmStudio)
    precondition(SetupLocalServers.provider(for: servers[2].baseUrl) == .custom)
    precondition(SetupLocalServers.provider(for: "http://127.0.0.1:13305/v1") == .lemonade)
    precondition(SetupLocalServers.provider(for: "https://models.example.com/v1") == .custom)

    // 2. Selecting a server fills provider/endpoint but does NOT complete setup by itself:
    // an explicit model (and key where required) is still missing.
    let nativ = servers[2]
    let nativProvider = SetupLocalServers.provider(for: nativ.baseUrl)
    let afterSelect = SetupGate(provider: nativProvider, endpoint: nativ.baseUrl, model: "",
                                keyEntered: false, keySaved: false)
    precondition(nativProvider == .custom && afterSelect.endpoint == nativ.baseUrl)
    precondition(!afterSelect.canSave, "Selecting a server must not mark setup complete")
    precondition(afterSelect.missing == [.model], "Local loopback selection should only lack a model, got \(afterSelect.missing)")
    precondition(afterSelect.hint?.contains("model") == true)
    let afterModel = SetupGate(provider: nativProvider, endpoint: nativ.baseUrl, model: "mlx-community/VLM",
                               keyEntered: false, keySaved: false)
    precondition(afterModel.canSave, "Loopback custom with a model needs no key")

    // 3. Decode GET /v1/power-sources: keyFound booleans, env NAMES only, no key material.
    // A stray raw "apiKey" field must be ignored, never surfaced.
    let sourcesPayload = Data(#"""
    {"sources":[
      {"id":"openai","label":"OpenAI","type":"openai-compatible","baseUrl":"https://api.openai.com/v1","local":false,"sampleModels":["gpt-4o"],"keyFound":true,"apiKeyEnv":"OPENAI_API_KEY","apiKey":"sk-should-be-ignored"},
      {"id":"anthropic","label":"Anthropic","type":"anthropic","baseUrl":"https://api.anthropic.com/v1","local":false,"sampleModels":[],"keyFound":false,"apiKeyEnv":"ANTHROPIC_API_KEY"},
      {"id":"ollama","label":"Ollama","type":"openai-compatible","baseUrl":"http://127.0.0.1:11434/v1","local":true,"sampleModels":[],"keyFound":true}
    ],
    "current":{"type":"openai-compatible","baseUrl":"https://api.openai.com/v1","model":"gpt-4o","apiKeyEnv":"OPENAI_API_KEY"}}
    """#.utf8)
    let power = try SetupLocalServers.parsePowerSources(sourcesPayload)
    precondition(power.sources.count == 3)
    precondition(power.sources[0].keyFound == true && power.sources[0].apiKeyEnv == "OPENAI_API_KEY")
    precondition(power.sources[1].keyFound == false && power.sources[1].apiKeyEnv == "ANTHROPIC_API_KEY")
    precondition(power.sources[2].local == true && power.sources[2].keyFound == true && power.sources[2].apiKeyEnv == nil)
    precondition(power.current?.model == "gpt-4o" && power.current?.apiKeyEnv == "OPENAI_API_KEY")
    // No decoded field carries the stray key value; scrubbing leaves every field intact.
    for source in power.sources {
      for field in [source.id, source.label, source.type, source.baseUrl, source.apiKeyEnv ?? ""] {
        precondition(!field.contains("sk-should-be-ignored"), "Key material leaked into a power-source field")
        precondition(AppLogger.scrubSecrets(field) == field, "Power-source field altered by scrubbing: \(field)")
      }
    }

    // 4. Required-items gate per provider kind.
    // Cloud: provider + key + model (endpoint is fixed, not user-required).
    let cloudNoKey = SetupGate(provider: .openai, endpoint: ButlerProvider.openai.defaultBaseURL,
                               model: "gpt-4o", keyEntered: false, keySaved: false)
    precondition(!cloudNoKey.endpointRequired && !cloudNoKey.canSave)
    precondition(cloudNoKey.missing == [.key])
    precondition(SetupGate(provider: .openai, endpoint: ButlerProvider.openai.defaultBaseURL,
                           model: "gpt-4o", keyEntered: true, keySaved: false).canSave)
    precondition(SetupGate(provider: .openai, endpoint: ButlerProvider.openai.defaultBaseURL,
                           model: "gpt-4o", keyEntered: false, keySaved: true).canSave)
    precondition(!SetupGate(provider: .anthropic, endpoint: ButlerProvider.anthropic.defaultBaseURL,
                            model: "", keyEntered: true, keySaved: false).canSave)
    // Local loopback: provider + endpoint + model, no key.
    let local = SetupGate(provider: .ollama, endpoint: "http://127.0.0.1:11434/v1",
                          model: "llama3.3", keyEntered: false, keySaved: false)
    precondition(!local.keyRequired && local.canSave && local.missing.isEmpty)
    precondition(local.hint == nil)
    // Invalid endpoint fails locally and instantly, before any network/save.
    let badEndpoint = SetupGate(provider: .ollama, endpoint: "http://example.com/v1",
                                model: "llama3.3", keyEntered: false, keySaved: false)
    precondition(!badEndpoint.endpointReady && !badEndpoint.canSave)
    precondition(badEndpoint.missing.first == .endpoint)
    // Custom non-loopback (HTTPS) requires a key; custom loopback does not.
    let customRemote = SetupGate(provider: .custom, endpoint: "https://openrouter.ai/api/v1",
                                 model: "some/model", keyEntered: false, keySaved: false)
    precondition(customRemote.keyRequired && !customRemote.canSave && customRemote.missing == [.key])
    precondition(SetupGate(provider: .custom, endpoint: "https://openrouter.ai/api/v1",
                           model: "some/model", keyEntered: true, keySaved: false).canSave)
    precondition(SetupGate(provider: .custom, endpoint: "http://127.0.0.1:8080/v1",
                           model: "m", keyEntered: false, keySaved: false).canSave)
    // Unselected provider is an explicit incomplete state; nothing preselected.
    let unselected = SetupGate(provider: .unselected, endpoint: "", model: "", keyEntered: false, keySaved: false)
    precondition(!unselected.providerChosen && !unselected.canSave)
    precondition(unselected.missing.first == .provider)
    // Whitespace-only model is not a choice.
    precondition(!SetupGate(provider: .ollama, endpoint: "http://127.0.0.1:11434/v1",
                            model: "   ", keyEntered: false, keySaved: false).modelChosen)

    // 5. Error mapping keeps 404 (wrong path, names /v1) distinct from 401/403 and others.
    let notFound = ModelDiscoveryError.httpStatus(404).errorDescription ?? ""
    precondition(notFound.contains("404") && notFound.contains("/v1"))
    precondition(ModelDiscoveryError.httpStatus(401).errorDescription != notFound)
    precondition(ModelDiscoveryError.httpStatus(403).errorDescription != notFound)
    precondition(ModelDiscoveryError.httpStatus(500).errorDescription != notFound)
    precondition(ModelDiscoveryError.transport.errorDescription?.contains("reach") == true)
    // Daemon-side causes stay distinct and carry a next step.
    precondition(ButlerClientError.presentation(status: 400, code: "no_provider", message: "", hint: nil).cause.contains("provider"))
    precondition(ButlerClientError.presentation(status: 400, code: "no_model", message: "", hint: nil).cause.contains("model"))
    precondition(ButlerClientError.presentation(status: 502, code: "provider_unreachable", message: "", hint: "Check the URL.").nextStep == "Check the URL.")
    precondition(SetupDetectionError.invalidResponse.errorDescription?.contains("Detect again") == true)

    // 6. Sanitization and bounds: unsafe rows dropped, oversized payload rejected.
    let unsafe = Data(#"""
    {"servers":[
      {"name":"Evil","baseUrl":"http://evil.example.com/v1","models":["x"]},
      {"name":"OK","baseUrl":"http://127.0.0.1:11434/v1","models":["good","bad\u0000id","good"]}
    ]}
    """#.utf8)
    let safeRows = try SetupLocalServers.parseServers(unsafe)
    precondition(safeRows.count == 1 && safeRows[0].name == "OK")
    precondition(safeRows[0].models == ["good"], "Control-char and duplicate models must be dropped")
    do {
      _ = try SetupLocalServers.parseServers(Data(repeating: 0x7b, count: SetupLocalServers.maxBytes + 1))
      preconditionFailure("Oversized detection payload must be rejected")
    } catch SetupDetectionError.invalidResponse {}
    do {
      _ = try SetupLocalServers.parseServers(Data("not json".utf8))
      preconditionFailure("Malformed detection payload must be rejected")
    } catch SetupDetectionError.invalidResponse {}

    print("Setup-first: local-server detection decoding, power-source keyFound (no key material), selection-not-complete, per-kind gate, and 404-distinct errors passed")
  }
}