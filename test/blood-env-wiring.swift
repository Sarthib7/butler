import Foundation

@main
struct BloodEnvWiringChecks {
  @MainActor static func main() throws {
    let fm = FileManager.default
    let root = fm.temporaryDirectory.appendingPathComponent("butler-blood-env-\(UUID())", isDirectory: true)
    let blood = root.appendingPathComponent("blood", isDirectory: true)
    try fm.createDirectory(at: blood, withIntermediateDirectories: true)
    defer { try? fm.removeItem(at: root) }
    let native = blood.appendingPathComponent("butler-native")
    let capture = blood.appendingPathComponent("butler-capture")

    // Missing helpers: neither var is set, so the daemon falls back to butler-ax.
    var env = DaemonManager.bloodHelperEnvironment(runtime: root, inherited: [:])
    precondition(env["BUTLER_NATIVE"] == nil, "Missing butler-native must leave BUTLER_NATIVE unset")
    precondition(env["BUTLER_STREAM_BIN"] == nil, "Missing butler-capture must leave BUTLER_STREAM_BIN unset")

    // Present but not executable: still unset.
    precondition(fm.createFile(atPath: native.path, contents: Data("#!/bin/sh\n".utf8),
                               attributes: [.posixPermissions: 0o644]))
    env = DaemonManager.bloodHelperEnvironment(runtime: root, inherited: [:])
    precondition(env["BUTLER_NATIVE"] == nil, "Non-executable butler-native must leave BUTLER_NATIVE unset")

    // Bundled and executable: each var is set independently to its absolute path.
    try fm.setAttributes([.posixPermissions: 0o755], ofItemAtPath: native.path)
    env = DaemonManager.bloodHelperEnvironment(runtime: root, inherited: [:])
    precondition(env["BUTLER_NATIVE"] == native.path, "BUTLER_NATIVE must point at the bundled helper")
    precondition(env["BUTLER_STREAM_BIN"] == nil, "butler-capture is still missing")
    precondition(fm.createFile(atPath: capture.path, contents: Data("#!/bin/sh\n".utf8),
                               attributes: [.posixPermissions: 0o755]))
    env = DaemonManager.bloodHelperEnvironment(runtime: root, inherited: [:])
    precondition(env["BUTLER_NATIVE"] == native.path)
    precondition(env["BUTLER_STREAM_BIN"] == capture.path, "BUTLER_STREAM_BIN must point at the bundled capture helper")

    // Operator-provided values win over bundled helpers; empty values fall back.
    env = DaemonManager.bloodHelperEnvironment(runtime: root,
      inherited: ["BUTLER_NATIVE": "/opt/dev/butler-native", "BUTLER_STREAM_BIN": ""])
    precondition(env["BUTLER_NATIVE"] == "/opt/dev/butler-native", "Operator BUTLER_NATIVE must be preserved")
    precondition(env["BUTLER_STREAM_BIN"] == capture.path, "Empty override must fall back to the bundled helper")

    // Overrides apply even when no bundled helper exists.
    try fm.removeItem(at: blood)
    env = DaemonManager.bloodHelperEnvironment(runtime: root, inherited: ["BUTLER_STREAM_BIN": "/opt/dev/butler-capture"])
    precondition(env["BUTLER_NATIVE"] == nil)
    precondition(env["BUTLER_STREAM_BIN"] == "/opt/dev/butler-capture", "Operator BUTLER_STREAM_BIN must be preserved")

    print("Blood env wiring: bundled preference, per-helper independence, and operator overrides passed")
  }
}
