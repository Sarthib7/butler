# Bundled local inference with MLX Swift (ADR-0004 phase 2)

Date: 2026-12-25. Question: can Butler.app embed [mlx-swift](https://github.com/ml-explore/mlx-swift) to serve an OpenAI-compatible loopback endpoint in-process, replacing an external local model server?

## 1. mlx-swift maturity

- **Project**: Swift API for MLX (Apple's array framework for Apple silicon), MIT license, Apple-maintained (`ml-explore`), ~2.1k stars ([repo](https://github.com/ml-explore/mlx-swift)). Latest core release 0.33.1 (2025-12-07), tracking MLX C++ v0.32.5 ([release notes](https://github.com/ml-explore/mlx-swift/releases/tag/0.33.1)).
- **Split repos**: LLM/VLM implementations moved to [mlx-swift-lm](https://github.com/ml-explore/mlx-swift-lm) (`MLXLLMCommon`, `MLXLLM`, `MLXVLM`), currently 3.x (README pins `.upToNextMinor(from: "3.32.3")`); examples in [mlx-swift-examples](https://github.com/ml-explore/mlx-swift-examples) (`MLXChatExample`, `LLMEval`).
- **Qwen3-class 4-bit models**: `LLMTypeRegistry` implements `qwen3`, `qwen3_moe`, `qwen3_next`, `qwen3_5`, plus gemma/llama/phi/deepseek/gpt_oss etc.; `LLMRegistry.qwen3_8b_4bit` (`mlx-community/Qwen3-8B-4bit`) is LLMEval's default ([LLMModelFactory.swift](https://github.com/ml-explore/mlx-swift-lm/blob/main/Libraries/MLXLLM/LLMModelFactory.swift), [LLMEvaluator.swift](https://github.com/ml-explore/mlx-swift-examples/blob/main/Applications/LLMEval/ViewModels/LLMEvaluator.swift)). Models load from Hugging Face safetensors; quantized (4-bit) checkpoints are first-class.
- **Streaming chat**: `ModelContainer.generate(input:parameters:)` returns an async stream of chunks; LLMEvaluator consumes it token-by-token with TTFT/tokens-per-second metrics (source above).
- **Tool/function calls**: dedicated `Tool/` subsystem in `MLXLMCommon` — `ToolCall` (Codable, `function.name` + typed `[String: JSONValue]` arguments), `ToolCallProcessor`, `ToolCallFormatInference`, `ToolSchemaValidator`, `TextToolCallRecoveryScanner` ([ToolCall.swift](https://github.com/ml-explore/mlx-swift-lm/blob/main/Libraries/MLXLMCommon/Tool/ToolCall.swift), [dir listing](https://github.com/ml-explore/mlx-swift-lm/tree/main/Libraries/MLXLMCommon/Tool)). The generate stream yields `toolCall` events that apps execute and feed back as `.tool(...)` messages (LLMEvaluator). Guided/grammar-constrained generation exists via `MLXGuidedGeneration` ([README](https://github.com/ml-explore/mlx-swift-lm)).
- **Chat templates**: [swift-transformers](https://github.com/huggingface/swift-transformers) renders HF `tokenizer.json` chat templates via swift-jinja "including tool specifications" — `applyChatTemplate(messages:tools:)` (README §Chat templates).

## 2. SPM integration into Butler.app

- **Dependency wiring**: pure SwiftPM packages — `mlx-swift` + `mlx-swift-lm` + `swift-huggingface` (≥1.0, macOS 13+) + `swift-transformers` (≥1.3) ([mlx-swift-lm README](https://github.com/ml-explore/mlx-swift-lm#packageswift), [swift-huggingface README](https://github.com/huggingface/swift-huggingface)). No embedded Python; MLX is a statically linked C++/Metal library.
- **Hard build constraint**: "SwiftPM (command line) cannot build the Metal shaders so the ultimate build has to be done via Xcode" — `xcodebuild` required ([mlx-swift README](https://github.com/ml-explore/mlx-swift#installation)). ButlerHUD currently builds with `swift build -c release` (`macos/ButlerHUD/build-app.sh:13`), so the app build must migrate to `xcodebuild -scheme ButlerHUD -destination 'platform=OS X'` (xcodebuild builds SwiftPM packages directly, as mlx-swift's own CI does).
- **Binary size**: no official number. Only data point: the optional JACCL distributed backend costs ~1 MB and is trait-gated ([0.33.1 notes](https://github.com/ml-explore/mlx-swift/releases/tag/0.33.1)). Estimate: MLX + LM libs add roughly tens of MB to the app bundle, dominated by the C++ core and compiled Metal shaders — **[INFERENCE]**, measure in a spike.
- **Code signing**: nothing unusual — statically linked code, no interpreter; existing `codesign --deep` flow in `package-release.sh` should apply unchanged, but Metal shader libraries/resources inside the bundle must be covered by the signature and verified — **[INFERENCE]**, validate with `codesign --verify --strict` on a spike build.
- **OS floor**: swift-huggingface requires macOS 13+; ButlerHUD targets macOS 14 (`Package.swift`) — compatible. (`MLXFoundationModels` bridge needs the macOS 27 SDK and is not required.)

## 3. What Butler must implement itself

- **Loopback HTTP server, in-app**: either Network.framework `NWListener` ([docs](https://developer.apple.com/documentation/network/nwlistener)) — zero dependencies, binds 127.0.0.1, but manual HTTP/1.1 framing — or [SwiftNIO](https://github.com/apple/swift-nio)/NIOHTTP1, which would be ButlerHUD's first package dependency. Recommendation: NWListener if we keep the zero-dependency ethos for the Swift side; SwiftNIO if HTTP correctness effort dominates — **[INFERENCE]** (judgment call, both viable).
- **Endpoint shapes** (verified against `src/providers/openai.ts` and `src/runtime/localProviders.ts`):
  - `POST /v1/chat/completions` — request: `{model, messages, tools:[{type:"function",function:{name,description,parameters}}], tool_choice, max_tokens?, temperature?}`. Butler does **not** send `stream: true`, so a non-streaming JSON response suffices: `choices[0].message.{content, tool_calls:[{id, type:"function", function:{name, arguments:"<JSON string>"}}]}` plus `usage.{prompt_tokens, completion_tokens, total_tokens}`. `arguments` must be a JSON *string* of an object (kernel does `JSON.parse` and rejects non-objects). Token counts map directly to `GenerationResult.promptTokens`/`generationTokenCount`/`tokensPerSecond` ([Evaluate.swift](https://github.com/ml-explore/mlx-swift-lm/blob/main/Libraries/MLXLMCommon/Evaluate.swift)).
  - `GET /v1/models` — used by `detectLocalServers()` and `cli.ts:173` for discovery/health: must return `{data:[{id:"<model-name>"}]}` with 200.
  - Butler's loopback guard (`localProviders.ts:12-33`) already restricts auto-discovery to 127.0.0.1/::1 — an in-process server satisfies it.
- **Tool-call bridging**: convert `ToolCall.function.arguments` (`[String: JSONValue]`) → JSON string for `function.arguments`; accept assistant `tool_calls` in incoming messages back into `Chat.Message.assistant(toolCalls:)` ([Chat.swift](https://github.com/ml-explore/mlx-swift-lm/blob/main/Libraries/MLXLMCommon/Chat.swift)); map Butler tool schemas to swift-transformers `ToolSpec` JSON-schema entries.
- **Model download**: `swift-huggingface` `HubClient.downloadSnapshot` with progress; resume via `resumeDownloadFile(resumeData:)`; cache honors `HF_HUB_CACHE`/`HF_HOME`, sandbox default `Library/Caches/huggingface/hub` (README). Butler must add its own **disk-space precheck** before download (this machine hit a full internal disk; models are 2–6 GB) and a retry/resume policy.
- **Memory budget (16 GB Macs)**: mlx-swift-lm provides the primitives — `GenerationEstimator` (`estimator.cache.maxTokens(fittingIn: budget)` before load), `WiredSumPolicy` clamped to `GPU.maxRecommendedWorkingSetBytes()`, `Memory.cacheLimit` ([GenerationEstimator.swift](https://github.com/ml-explore/mlx-swift-lm/blob/main/Libraries/MLXLMCommon/GenerationEstimator.swift), [WiredMemoryPolicies.swift](https://github.com/ml-explore/mlx-swift-lm/blob/main/Libraries/MLXLMCommon/WiredMemoryPolicies.swift)). Butler policy: gate 8B-4bit (~5 GB resident — **[INFERENCE]** from 4-bit weight math) behind a free-memory check; default 1–4B class on 16 GB since the Node daemon + HUD + browser coexist.

## 4. Effort estimate and recommendation

**GO** (proceed to a timeboxed spike, then implement).

Effort **[INFERENCE]** (estimate, no comparable public benchmark):
1. Build migration to xcodebuild + signing/shader validation: 2–4 days.
2. NWListener OpenAI-compat server (`/v1/chat/completions`, `/v1/models`) + JSON bridging: 3–5 days.
3. Model picker UX, download with resume + disk precheck, memory gating: 3–5 days.
4. Tool-call fidelity hardening against the Butler kernel (strict JSON args): 2–4 days.
Total: ~2–3 focused weeks.

**Two biggest risks:**
1. **Build/signing pipeline breakage**: the mandatory SwiftPM→xcodebuild switch (Metal shaders) touches ButlerHUD's release path (`build-app.sh`, `package-release.sh`, CI) — regression risk for a shipping app.
2. **Tool-call reliability of small quantized models**: parsing infrastructure is solid, but a 4-bit 4–8B model can still emit malformed/refused tool calls; the kernel requires strict object JSON args, so Butler-owned retries/validation (and `MLXGuidedGeneration`) become load-bearing for agent quality.

## Least confident decisions

- Binary-size and resident-memory numbers are **[INFERENCE]** — no official mlx-swift figures; must be measured in the spike.
- NWListener vs SwiftNIO recommendation is a judgment call, not verified against Butler's HTTP edge cases (chunked bodies, keep-alive under the kernel's 120 s timeout).
- Code-signing analysis assumes standard Developer ID flow suffices for bundled Metal shader resources; not verified against a real mlx-linked build.
- Effort estimate assumes one engineer fluent in Swift concurrency; no external data point.
- Version churn: mlx-swift-lm `main` is a new 3.x major with breaking changes vs 2.x (README warning) — API surface cited here is from `main` as of 2026-12-25 and may shift.
