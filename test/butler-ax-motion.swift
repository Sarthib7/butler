import CoreGraphics
import Foundation
import IOKit.hid

// S4 skydive-feel cursor checks for macos/ButlerAX/butler-ax.swift.
// Standalone suite: compiles the binary, spawns `move`/`click`, and times the
// wall clock with Date() around each call. The default path must interpolate a
// 500 px move (>= 180 ms, <= 450 ms net of process launch); BUTLER_MOTION=0
// must warp instantly; click dwell must stay >= 120 ms. Skips cleanly (exit 0)
// when post-event access is not granted so headless runners stay green.
// Compile standalone: swiftc -O -parse-as-library test/butler-ax-motion.swift
@main
struct ButlerAxMotionChecks {
  static func spawn(_ executable: String, _ args: [String], env: [String: String] = [:]) throws -> (Double, Data, Data, Int32) {
    let process = Process()
    process.executableURL = URL(fileURLWithPath: executable)
    process.arguments = args
    var merged = ProcessInfo.processInfo.environment
    for (key, value) in env { merged[key] = value }
    process.environment = merged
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

  static func point(from data: Data, args: [String]) -> CGPoint {
    guard let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
          let x = json["x"] as? Double ?? (json["x"] as? NSNumber)?.doubleValue,
          let y = json["y"] as? Double ?? (json["y"] as? NSNumber)?.doubleValue else {
      preconditionFailure("unexpected position JSON for \(args): \(String(data: data, encoding: .utf8) ?? "<binary>")")
    }
    return CGPoint(x: x, y: y)
  }

  static func mouseAction(from data: Data, args: [String], expectedMethod: String) -> (start: CGPoint, end: CGPoint) {
    guard let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
          json["method"] as? String == expectedMethod,
          let rawStart = json["start"] as? [String: Any], let rawEnd = json["end"] as? [String: Any],
          let sx = (rawStart["x"] as? NSNumber)?.doubleValue, let sy = (rawStart["y"] as? NSNumber)?.doubleValue,
          let ex = (rawEnd["x"] as? NSNumber)?.doubleValue, let ey = (rawEnd["y"] as? NSNumber)?.doubleValue else {
      preconditionFailure("unexpected mouse JSON for \(args): \(String(data: data, encoding: .utf8) ?? "<binary>")")
    }
    return (CGPoint(x: sx, y: sy), CGPoint(x: ex, y: ey))
  }

  static func main() throws {
    let repoRoot = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent().path
    let sourcePath = "\(repoRoot)/macos/ButlerAX/butler-ax.swift"
    guard FileManager.default.fileExists(atPath: sourcePath) else {
      preconditionFailure("butler-ax source not found: \(sourcePath)")
    }
    if IOHIDCheckAccess(kIOHIDRequestTypePostEvent) != kIOHIDAccessTypeGranted {
      print("Butler ax motion: SKIPPED (post-event access not granted for this session)")
      return
    }

    let tempDir = NSTemporaryDirectory() + "butler-ax-motion-\(UUID().uuidString)"
    let binary = "\(tempDir)/butler-ax"
    try FileManager.default.createDirectory(atPath: tempDir, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(atPath: tempDir) }
    let (_, _, compileErr, compileStatus) = try spawn("/usr/bin/swiftc", ["-O", sourcePath, "-o", binary])
    precondition(compileStatus == 0, "swiftc -O butler-ax.swift failed: \(String(data: compileErr, encoding: .utf8) ?? "")")

    // Warm dyld, then measure process-launch cost via the motion-free `position` command.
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
      print("Butler ax motion: SKIPPED (no room for a 500 px move inside the main display)")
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

    // Press dwell: click at the origin (zero travel, instant path) must still dwell >= 120 ms.
    let (clickElapsed, clickOut, clickErr, clickCode) = try spawn(binary, ["click", "\(start.x)", "\(start.y)", "0"], env: ["BUTLER_MOTION": "0"])
    precondition(clickCode == 0, "click failed: \(String(data: clickErr, encoding: .utf8) ?? "")")
    _ = mouseAction(from: clickOut, args: ["click", "\(start.x)"], expectedMethod: "click")
    precondition(clickElapsed - instantElapsed >= 0.10,
                 "click dwell only added \(clickElapsed - instantElapsed)s over a plain instant move, expected >= 0.10s of press dwell")

    print(String(format: "Butler ax motion: 500px default %.0fms, instant %.0fms, click %.0fms (launch %.0fms) passed",
                 defaultMotion * 1000, instantMotion * 1000, (clickElapsed - launch) * 1000, launch * 1000))
  }
}
