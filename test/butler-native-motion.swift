import CoreGraphics
import Foundation
import IOKit.hid

// BL-05 (issue #57): skydive-feel motion + protocol parity checks for the Blood binary
// blood/butler-native, mirroring test/butler-ax-motion.swift against macos/ButlerAX/butler-ax.swift.
// The suite builds the package with `blood build` (resolving the tool from PATH, falling back to
// $HOME/.blood/bin/blood), spawns `position`/`move`/`click`, and times the wall clock with Date().
// The default path must interpolate a 500 px move (>= 180 ms, <= 450 ms net of process launch);
// BUTLER_MOTION=0 must warp instantly (< 100 ms net of launch); click dwell must add >= 120 ms over
// an instant move; and every reply's JSON key set must equal butler-ax's wire shapes exactly:
// position -> PointOut {x,y} (butler-ax.swift:61-64, :592), move/click -> MouseActionOut
// {start,end,method} (butler-ax.swift:66-70, :599, :606), points nested as {x,y}.
// Skips cleanly (exit 0) when post-event access is not granted so headless runners stay green.
// BUTLER_NATIVE_BIN overrides the build with a prebuilt (or stub) binary and bypasses the
// post-event gate — stubs post nothing; that is how the red proof runs without Accessibility.
// Compile standalone: swiftc -O -parse-as-library test/butler-native-motion.swift
@main
struct ButlerNativeMotionChecks {
  // butler-ax's exact top-level JSON key sets, sorted for a drift-free equality check.
  static let positionKeys = ["x", "y"]
  static let mouseActionKeys = ["end", "method", "start"]

  static func spawn(_ executable: String, _ args: [String], env: [String: String] = [:],
                    cwd: String? = nil) throws -> (Double, Data, Data, Int32) {
    let process = Process()
    process.executableURL = URL(fileURLWithPath: executable)
    process.arguments = args
    var merged = ProcessInfo.processInfo.environment
    for (key, value) in env { merged[key] = value }
    process.environment = merged
    if let cwd { process.currentDirectoryURL = URL(fileURLWithPath: cwd) }
    let stdout = Pipe()
    let stderr = Pipe()
    process.standardOutput = stdout
    process.standardError = stderr
    let started = Date()
    try process.run()
    process.waitUntilExit()
    let elapsed = Date().timeIntervalSince(started)
    return (elapsed, stdout.fileHandleForReading.readDataToEndOfFile(),
            stderr.fileHandleForReading.readDataToEndOfFile(), process.terminationStatus)
  }

  static func jsonObject(from data: Data, args: [String]) -> [String: Any] {
    guard let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else {
      preconditionFailure("unexpected JSON for \(args): \(String(data: data, encoding: .utf8) ?? "<binary>")")
    }
    return json
  }

  static func requireKeys(_ json: [String: Any], _ expected: [String], args: [String]) {
    precondition(json.keys.sorted() == expected,
                 "protocol drift for \(args): keys \(json.keys.sorted()) != butler-ax \(expected)")
  }

  static func point(from data: Data, args: [String]) -> CGPoint {
    let json = jsonObject(from: data, args: args)
    requireKeys(json, positionKeys, args: args)
    guard let x = (json["x"] as? NSNumber)?.doubleValue,
          let y = (json["y"] as? NSNumber)?.doubleValue else {
      preconditionFailure("non-numeric position JSON for \(args): \(String(data: data, encoding: .utf8) ?? "<binary>")")
    }
    return CGPoint(x: x, y: y)
  }

  static func mouseAction(from data: Data, args: [String], expectedMethod: String) -> (start: CGPoint, end: CGPoint) {
    let json = jsonObject(from: data, args: args)
    requireKeys(json, mouseActionKeys, args: args)
    guard json["method"] as? String == expectedMethod,
          let rawStart = json["start"] as? [String: Any], let rawEnd = json["end"] as? [String: Any],
          rawStart.keys.sorted() == positionKeys, rawEnd.keys.sorted() == positionKeys,
          let sx = (rawStart["x"] as? NSNumber)?.doubleValue, let sy = (rawStart["y"] as? NSNumber)?.doubleValue,
          let ex = (rawEnd["x"] as? NSNumber)?.doubleValue, let ey = (rawEnd["y"] as? NSNumber)?.doubleValue else {
      preconditionFailure("unexpected mouse JSON for \(args): \(String(data: data, encoding: .utf8) ?? "<binary>")")
    }
    return (CGPoint(x: sx, y: sy), CGPoint(x: ex, y: ey))
  }

  // The pinned Blood tool: PATH first, then the installer's wrapper at $HOME/.blood/bin/blood.
  static func bloodTool() -> String {
    let path = ProcessInfo.processInfo.environment["PATH"] ?? ""
    for dir in path.split(separator: ":") {
      let candidate = "\(dir)/blood"
      if FileManager.default.isExecutableFile(atPath: candidate) { return candidate }
    }
    let home = ProcessInfo.processInfo.environment["HOME"] ?? NSHomeDirectory()
    let fallback = "\(home)/.blood/bin/blood"
    guard FileManager.default.isExecutableFile(atPath: fallback) else {
      preconditionFailure("blood toolchain not found on PATH or at \(fallback)")
    }
    return fallback
  }

  static func buildBinary(tempDir: String) throws -> String {
    if let prebuilt = ProcessInfo.processInfo.environment["BUTLER_NATIVE_BIN"], !prebuilt.isEmpty {
      return prebuilt
    }
    let repoRoot = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent().path
    let packageDir = "\(repoRoot)/blood/butler-native"
    guard FileManager.default.fileExists(atPath: "\(packageDir)/package.blood") else {
      preconditionFailure("butler-native package not found: \(packageDir)")
    }
    let binary = "\(tempDir)/butler-native"
    // AUTO lets a missing pinned toolchain download headlessly instead of prompting (docs/guide/packages.md).
    let (_, _, buildErr, buildStatus) = try spawn(bloodTool(), ["build", "butler_native.main", "-o", binary],
                                                  env: ["BLOOD_TOOLCHAIN_AUTO": "1"], cwd: packageDir)
    precondition(buildStatus == 0,
                 "blood build butler_native.main failed: \(String(data: buildErr, encoding: .utf8) ?? "")")
    return binary
  }

  static func main() throws {
    let prebuilt = ProcessInfo.processInfo.environment["BUTLER_NATIVE_BIN"] ?? ""
    if prebuilt.isEmpty && IOHIDCheckAccess(kIOHIDRequestTypePostEvent) != kIOHIDAccessTypeGranted {
      print("Butler native motion: SKIPPED (post-event access not granted for this session)")
      return
    }

    let tempDir = NSTemporaryDirectory() + "butler-native-motion-\(UUID().uuidString)"
    try FileManager.default.createDirectory(atPath: tempDir, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(atPath: tempDir) }
    let binary = try buildBinary(tempDir: tempDir)

    // Warm dyld, then measure process-launch cost via the motion-free `position` command.
    // Every reply doubles as the protocol-key parity check against butler-ax's shapes.
    _ = try spawn(binary, ["position"])
    var launch = Double.infinity
    for _ in 0..<3 {
      let (elapsed, out, err, code) = try spawn(binary, ["position"])
      precondition(code == 0, "position failed: \(String(data: err, encoding: .utf8) ?? "")")
      _ = point(from: out, args: ["position"])
      launch = min(launch, elapsed)
    }

    let start = point(from: try spawn(binary, ["position"]).1, args: ["position"])
    let bounds = CGDisplayBounds(CGMainDisplayID())
    var target: CGPoint?
    for offset in [CGSize(width: -500, height: 0), CGSize(width: 500, height: 0),
                   CGSize(width: -400, height: -300), CGSize(width: 400, height: -300),
                   CGSize(width: -400, height: 300), CGSize(width: 400, height: 300),
                   CGSize(width: 0, height: -500), CGSize(width: 0, height: 500)] {
      let candidate = CGPoint(x: start.x + offset.width, y: start.y + offset.height)
      if candidate.x >= bounds.minX + 5, candidate.x <= bounds.maxX - 5,
         candidate.y >= bounds.minY + 5, candidate.y <= bounds.maxY - 5 {
        target = candidate
        break
      }
    }
    guard let destination = target else {
      print("Butler native motion: SKIPPED (no room for a 500 px move inside the main display)")
      return
    }
    let distance = hypot(destination.x - start.x, destination.y - start.y)
    precondition(distance >= 400, "synthetic move distance too small: \(distance)")

    // Default path: interpolated travel. durationMs is validated for protocol
    // compatibility only, so 0 must still trigger the distance-scaled motion.
    let (defaultElapsed, defaultOut, defaultErr, defaultCode) = try spawn(binary, ["move", "\(destination.x)", "\(destination.y)", "0"])
    precondition(defaultCode == 0, "default move failed: \(String(data: defaultErr, encoding: .utf8) ?? "")")
    let moved = mouseAction(from: defaultOut, args: ["move", "\(destination.x)"], expectedMethod: "move")
    precondition(abs(moved.end.x - destination.x) <= 3 && abs(moved.end.y - destination.y) <= 3,
                 "cursor did not reach the default move target: \(moved.end) vs \(destination)")
    let defaultMotion = defaultElapsed - launch
    precondition(defaultMotion >= 0.18, "500 px move interpolated in \(defaultMotion)s, expected >= 0.18s")
    precondition(defaultMotion <= 0.45, "500 px move interpolated in \(defaultMotion)s, expected <= 0.45s")

    // BUTLER_MOTION=0: instant warp back to the original position (old behavior).
    let (instantElapsed, instantOut, instantErr, instantCode) = try spawn(binary, ["move", "\(start.x)", "\(start.y)", "0"], env: ["BUTLER_MOTION": "0"])
    precondition(instantCode == 0, "BUTLER_MOTION=0 move failed: \(String(data: instantErr, encoding: .utf8) ?? "")")
    let warped = mouseAction(from: instantOut, args: ["move", "\(start.x)"], expectedMethod: "move")
    precondition(abs(warped.end.x - start.x) <= 3 && abs(warped.end.y - start.y) <= 3,
                 "instant warp did not reach the origin: \(warped.end) vs \(start)")
    let instantMotion = instantElapsed - launch
    precondition(instantMotion < 0.10, "BUTLER_MOTION=0 move took \(instantMotion)s net of launch, expected an instant warp")
    precondition(defaultMotion - instantMotion >= 0.10,
                 "default path (\(defaultMotion)s) did not visibly outlast the instant path (\(instantMotion)s)")

    // Press dwell: click at the origin (zero travel, instant path) must still dwell >= 120 ms
    // (CLICK_DWELL_MS, butler-ax.swift:285; blood/butler-native/motion.blood:28).
    let (clickElapsed, clickOut, clickErr, clickCode) = try spawn(binary, ["click", "\(start.x)", "\(start.y)", "0"], env: ["BUTLER_MOTION": "0"])
    precondition(clickCode == 0, "click failed: \(String(data: clickErr, encoding: .utf8) ?? "")")
    _ = mouseAction(from: clickOut, args: ["click", "\(start.x)"], expectedMethod: "click")
    precondition(clickElapsed - instantElapsed >= 0.12,
                 "click dwell only added \(clickElapsed - instantElapsed)s over a plain instant move, expected >= 0.12s of press dwell")

    print(String(format: "Butler native motion: 500px default %.0fms, instant %.0fms, click %.0fms (launch %.0fms) passed",
                 defaultMotion * 1000, instantMotion * 1000, (clickElapsed - launch) * 1000, launch * 1000))
  }
}
