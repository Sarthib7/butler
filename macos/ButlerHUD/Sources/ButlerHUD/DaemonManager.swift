import Foundation
import Observation
import Security
import os

@MainActor
@Observable
final class DaemonManager {
  enum Status: Equatable {
    case stopped
    case starting
    case running(external: Bool)
    case error(String)

    var label: String {
      switch self {
      case .stopped: return "Not started"
      case .starting: return "Starting…"
      case .running(let external): return external ? "Running (external)" : "Running"
      case .error(let message): return "Error: \(message)"
      }
    }
  }

  private(set) var status: Status = .stopped {
    didSet { if oldValue != status { onStatusChange?() } }
  }
  private(set) var resolvedNodePath: String?
  private(set) var resolvedNodeVersion: String?
  private(set) var resolvedRuntimePath: String?
  private(set) var runningProvider: (provider: ButlerProvider, model: String)?
  let workspacePath = FileManager.default.homeDirectoryForCurrentUser
    .appendingPathComponent("Library/Application Support/Butler/workspace", isDirectory: true).path
  var baseURLString: String { endpoint.withLock { $0.url.absoluteString } }
  var authToken: String { endpoint.withLock { $0.token } }
  var onStatusChange: (@MainActor () -> Void)?

  @ObservationIgnored private let endpoint = OSAllocatedUnfairLock(
    initialState: ButlerEndpoint(url: ButlerEndpoint.localURL, token: "")
  )
  private let environment = ProcessInfo.processInfo.environment
  private var process: Process?
  private var generation = 0

  func makeClient() -> ButlerClient {
    ButlerClient { [endpoint] in endpoint.withLock { $0 } }
  }

  func resolveRuntimeRoot() -> URL? {
    let bundled = Bundle.main.resourceURL?.appendingPathComponent("runtime", isDirectory: true)
    if let bundled, Self.hasRuntime(bundled) { return bundled }
    for origin in [Bundle.main.bundleURL, URL(fileURLWithPath: FileManager.default.currentDirectoryPath)] {
      var root = origin
      while root.path != "/" {
        if Self.hasRuntime(root) { return root }
        let parent = root.deletingLastPathComponent()
        guard parent.path != root.path else { break }
        root = parent
      }
    }
    return nil
  }

  private static func hasRuntime(_ root: URL) -> Bool {
    FileManager.default.isReadableFile(atPath: root.appendingPathComponent("dist/cli.js").path)
  }

  private nonisolated static func resolveNodeBinary(runtime: URL, path: String) -> (String, String)? {
    let fm = FileManager.default
    let home = fm.homeDirectoryForCurrentUser
    let nvm = home.appendingPathComponent(".nvm/versions/node")
    let installed = ((try? fm.contentsOfDirectory(atPath: nvm.path)) ?? [])
      .filter { $0.hasPrefix("v") }
      .sorted { $0.compare($1, options: .numeric) == .orderedDescending }
      .map { nvm.appendingPathComponent($0).appendingPathComponent("bin/node").path }
    let available = [runtime.appendingPathComponent("bin/node").path, "/opt/homebrew/bin/node", "/usr/local/bin/node"]
      + installed + [home.appendingPathComponent(".volta/bin/node").path]
      + path.split(separator: ":").filter { $0.hasPrefix("/") }.map { "\($0)/node" }
    var fallback: (String, String)?
    var tried = Set<String>()
    for executable in available where tried.insert(executable).inserted && fm.isExecutableFile(atPath: executable) {
      let probe = Process()
      let pipe = Pipe()
      probe.executableURL = URL(fileURLWithPath: executable)
      probe.arguments = ["-v"]
      probe.environment = ["PATH": path, "HOME": home.path]
      probe.standardOutput = pipe
      probe.standardError = FileHandle.nullDevice
      guard (try? probe.run()) != nil else { continue }
      let deadline = ContinuousClock.now.advanced(by: .milliseconds(500))
      while probe.isRunning && ContinuousClock.now < deadline { Thread.sleep(forTimeInterval: 0.01) }
      if probe.isRunning {
        probe.terminate()
        continue
      }
      let data = pipe.fileHandleForReading.availableData
      let version = String(decoding: data, as: UTF8.self).trimmingCharacters(in: .whitespacesAndNewlines)
      guard probe.terminationStatus == 0, version.hasPrefix("v"),
            let major = Int(version.dropFirst().split(separator: ".").first ?? ""), major >= 22 else { continue }
      if major >= 24 { return (executable, version) }
      if fallback == nil { fallback = (executable, version) }
    }
    return fallback
  }

  /// Bundled Blood helpers are preferred when present and executable; a non-empty
  /// operator value in the app's inherited environment always wins. A var left unset
  /// makes the daemon fall back to the Swift butler-ax helper.
  nonisolated static func bloodHelperEnvironment(runtime: URL, inherited: [String: String]) -> [String: String] {
    var env: [String: String] = [:]
    for (key, name) in [("BUTLER_NATIVE", "butler-native"), ("BUTLER_STREAM_BIN", "butler-capture")] {
      if let override = inherited[key], !override.isEmpty {
        env[key] = override
      } else {
        let bundled = runtime.appendingPathComponent("blood/\(name)").path
        if FileManager.default.isExecutableFile(atPath: bundled) { env[key] = bundled }
      }
    }
    return env
  }

  func startIfNeeded(settings: AppSettings, allowBundled: Bool = true) async -> Bool {
    if case .running = status { return true }
    guard status != .starting else { return false }
    generation += 1
    let start = generation
    status = .starting
    if let external = externalEndpoint() {
      let probe = ButlerClient { external }
      if await probe.health(), await probe.authenticated(), generation == start {
        endpoint.withLock { $0 = external }
        status = .running(external: true)
        AppLogger.logHUD("Connected to the external Butler engine.")
        return true
      }
    }
    guard generation == start else { return false }
    guard allowBundled else {
      status = .stopped
      return false
    }
    guard await waitForStop(), generation == start else {
      if generation == start { setError("The previous engine has not stopped. Try again.") }
      return false
    }
    let provider = settings.provider
    let model = settings.effectiveModel
    let baseURL: String?
    switch provider {
    case .openai, .deepseek: baseURL = settings.effectiveBaseURL
    case .anthropic: baseURL = ButlerProvider.normalizedBaseURL(settings.effectiveBaseURL, for: provider)
    case .unselected:
      setError(SettingsError.missingProvider.localizedDescription)
      return false
    case .ollama, .lmStudio, .lemonade, .custom:
      guard let endpoint = CustomEndpoint(settings.effectiveBaseURL) else {
        setError(SettingsError.invalidEndpoint.localizedDescription)
        return false
      }
      baseURL = endpoint.baseURL
    }
    guard !model.isEmpty else {
      setError(SettingsError.missingModel.localizedDescription)
      return false
    }
    let key = settings.loadAPIKey(for: provider)
    guard key != nil || !settings.requiresAPIKey else {
      setError("No API key saved for \(provider.displayName). Add it in Setup, then start again.")
      return false
    }
    guard let runtime = resolveRuntimeRoot() else {
      setError("The Butler runtime is missing. Reinstall Butler.")
      return false
    }
    resolvedRuntimePath = runtime.path
    let path = environment["PATH"] ?? "/usr/bin:/bin:/usr/sbin:/sbin"
    let node = await Task.detached(priority: .userInitiated) {
      Self.resolveNodeBinary(runtime: runtime, path: path)
    }.value
    guard generation == start else { return false }
    guard let (nodePath, version) = node else {
      setError("Could not find a working Node.js binary. Reinstall Butler.")
      return false
    }
    resolvedNodePath = nodePath
    resolvedNodeVersion = version
    guard let token = Self.randomToken() else {
      setError("Could not generate a secure token. Restart Butler and try again.")
      return false
    }
    let local = ButlerEndpoint(url: ButlerEndpoint.localURL, token: token)
    AppLogger.registerSecrets(token, key ?? "")
    let daemon = Process()
    daemon.executableURL = URL(fileURLWithPath: nodePath)
    daemon.arguments = [runtime.appendingPathComponent("dist/cli.js").path, "serve", "--port", "4777", "--host", "127.0.0.1", "--app-managed"]
    daemon.currentDirectoryURL = URL(fileURLWithPath: workspacePath, isDirectory: true)
    var safe = environment.filter { ["PATH", "HOME", "USER", "LANG", "TMPDIR"].contains($0.key) }
    safe["PATH"] = path
    safe["BUTLER_PROVIDER_TYPE"] = provider.runtimeType
    safe["BUTLER_PROVIDER_BASE_URL"] = baseURL
    safe["BUTLER_MODEL"] = model
    safe["BUTLER_PROVIDER_API_KEY_ENV"] = provider.apiKeyEnv
    // Prefer the bundled Blood helpers; unset vars fall back to butler-ax in the daemon.
    for (key, value) in Self.bloodHelperEnvironment(runtime: runtime, inherited: environment) {
      safe[key] = value
    }
    daemon.environment = safe
    // V20: the bearer token and the provider API key travel over stdin as one JSON
    // line, never in the daemon environment, so they cannot be read from the process
    // environment block or from spawn-time crash dumps.
    let secretPipe = Pipe()
    daemon.standardInput = secretPipe
    let stream = DaemonLogStream()
    let pipe = Pipe()
    daemon.standardOutput = pipe
    daemon.standardError = pipe
    pipe.fileHandleForReading.readabilityHandler = { handle in
      let data = handle.availableData
      if data.isEmpty { handle.readabilityHandler = nil }
      stream.accept(data)
    }
    daemon.terminationHandler = { [weak self] process in
      let code = process.terminationStatus
      let pid = process.processIdentifier
      Task { @MainActor [weak self] in
        guard let self, self.process?.processIdentifier == pid else { return }
        self.process = nil
        guard self.generation == start else { return }
        if self.status == .running(external: false) {
          self.runningProvider = nil
          self.endpoint.withLock { $0 = ButlerEndpoint(url: ButlerEndpoint.localURL, token: "") }
          self.setError("Butler engine exited (code \(code)). Check Diagnostics, then start again.")
        }
      }
    }
    do {
      try FileManager.default.createDirectory(atPath: workspacePath, withIntermediateDirectories: true,
                                              attributes: [.posixPermissions: 0o700])
      AppLogger.appendDaemon("Starting the Butler engine.")
      signal(SIGPIPE, SIG_IGN)
      try daemon.run()
      process = daemon
      var secrets: [String: String] = ["token": token]
      if let key {
        secrets["apiKeyEnv"] = provider.apiKeyEnv
        secrets["apiKey"] = key
      }
      if let data = try? JSONSerialization.data(withJSONObject: secrets, options: [.sortedKeys]) {
        try? secretPipe.fileHandleForWriting.write(contentsOf: data + Data([0x0A]))
      }
      try? secretPipe.fileHandleForWriting.close()
    } catch {
      pipe.fileHandleForReading.readabilityHandler = nil
      try? secretPipe.fileHandleForWriting.close()
      setError("Could not start Butler: \(error.localizedDescription)")
      return false
    }
    let probe = ButlerClient { local }
    let deadline = ContinuousClock.now.advanced(by: .seconds(15))
    while generation == start && daemon.isRunning && ContinuousClock.now < deadline {
      if stream.isListening, await probe.health(), await probe.authenticated(), generation == start, daemon.isRunning {
        endpoint.withLock { $0 = local }
        runningProvider = (provider, model)
        status = .running(external: false)
        return true
      }
      try? await Task.sleep(for: .milliseconds(150))
    }
    guard generation == start else { return false }
    if daemon.isRunning { daemon.terminate() }
    let lastLine = AppLogger.tail(AppLogger.daemonLogURL, maxLines: 1)
    setError(lastLine.isEmpty ? "Butler engine did not become ready. Check Diagnostics for the engine log." : "Butler engine did not become ready. \(lastLine) Check Diagnostics for details.")
    return false
  }

  func restart(settings: AppSettings) async -> Bool {
    guard status != .starting else { return false }
    stop()
    return await startIfNeeded(settings: settings)
  }

  func stop() {
    generation += 1
    if let process, process.isRunning { process.terminate() }
    endpoint.withLock { $0 = ButlerEndpoint(url: ButlerEndpoint.localURL, token: "") }
    runningProvider = nil
    status = .stopped
  }

  func waitForStop() async -> Bool {
    let deadline = ContinuousClock.now.advanced(by: .seconds(2))
    while process?.isRunning == true && ContinuousClock.now < deadline {
      try? await Task.sleep(for: .milliseconds(50))
    }
    if let proc = process, proc.isRunning {
      kill(proc.processIdentifier, SIGKILL)
      let killDeadline = ContinuousClock.now.advanced(by: .milliseconds(500))
      while proc.isRunning && ContinuousClock.now < killDeadline {
        try? await Task.sleep(for: .milliseconds(50))
      }
    }
    return process?.isRunning != true
  }

  private func externalEndpoint() -> ButlerEndpoint? {
    guard let token = environment["BUTLER_TOKEN"], !token.isEmpty,
          let components = URLComponents(string: environment["BUTLER_URL"] ?? ButlerEndpoint.localURL.absoluteString),
          components.user == nil, components.password == nil, components.query == nil, components.fragment == nil,
          let host = components.host, let url = components.url else { return nil }
    guard components.scheme == "https" ||
      (components.scheme == "http" && ["localhost", "127.0.0.1", "::1", "[::1]"].contains(host)) else { return nil }
    AppLogger.registerSecrets(token)
    return ButlerEndpoint(url: url, token: token)
  }

  private func setError(_ message: String) {
    let safe = AppLogger.scrubSecrets(message)
    status = .error(String(safe.prefix(300)))
    AppLogger.logHUD(safe)
  }

  private static func randomToken() -> String? {
    var bytes = [UInt8](repeating: 0, count: 32)
    let result = bytes.withUnsafeMutableBytes {
      SecRandomCopyBytes(kSecRandomDefault, $0.count, $0.baseAddress!)
    }
    guard result == errSecSuccess else { return nil }
    return bytes.map { String(format: "%02x", $0) }.joined()
  }
}
