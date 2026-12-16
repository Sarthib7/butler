import Foundation
import os

enum AppLogger {
  static let logsDirectoryURL = FileManager.default.homeDirectoryForCurrentUser
    .appendingPathComponent("Library/Logs/Butler", isDirectory: true)
  static let hudLogURL = logsDirectoryURL.appendingPathComponent("hud.log")
  static let daemonLogURL = logsDirectoryURL.appendingPathComponent("daemon.log")
  private static let secrets = OSAllocatedUnfairLock(initialState: Set<String>())
  private static let queue = DispatchQueue(label: "ai.butler.app.logs")
  private static let maxBytes = 2 * 1024 * 1024

  static func registerSecrets(_ values: String...) {
    secrets.withLock { $0.formUnion(values.filter { !$0.isEmpty }) }
  }

  static func scrubSecrets(_ text: String) -> String {
    let values = secrets.withLock { $0.sorted { $0.count > $1.count } }
    let scrubbed = values.reduce(text) { $0.replacingOccurrences(of: $1, with: "[REDACTED]") }
    return scrubbed.replacingOccurrences(
      of: #"(?i)Bearer[ \t]+[A-Za-z0-9._~-]+|sk-[A-Za-z0-9_-]+|#token=[^&\s]+"#,
      with: "[REDACTED]",
      options: .regularExpression
    )
  }

  static func logHUD(_ message: String) {
    append(message, to: hudLogURL)
  }

  static func appendDaemon(_ chunk: String) {
    append(chunk, to: daemonLogURL)
  }

  static func tail(_ file: URL, maxLines: Int) -> String {
    guard maxLines > 0 else { return "" }
    let tailWindow: UInt64 = 128 * 1024
    return queue.sync {
      guard let handle = try? FileHandle(forReadingFrom: file) else { return "" }
      defer { try? handle.close() }
      let fileSize = (try? handle.seekToEnd()) ?? 0
      if fileSize > tailWindow {
        try? handle.seek(toOffset: fileSize - tailWindow)
      } else {
        try? handle.seek(toOffset: 0)
      }
      guard let bytes = try? handle.read(upToCount: Int(tailWindow)) else { return "" }
      return scrubSecrets(String(decoding: bytes, as: UTF8.self))
        .split(whereSeparator: \.isNewline).suffix(maxLines).joined(separator: "\n")
    }
  }

  static func prepareDirectory() throws {
    let fm = FileManager.default
    try fm.createDirectory(at: logsDirectoryURL, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
    let info = try fm.attributesOfItem(atPath: logsDirectoryURL.path)
    guard info[.type] as? FileAttributeType == .typeDirectory else { throw CocoaError(.fileWriteNoPermission) }
    if info[.posixPermissions] as? Int != 0o700 {
      try fm.setAttributes([.posixPermissions: 0o700], ofItemAtPath: logsDirectoryURL.path)
    }
  }

  private static func append(_ message: String, to file: URL) {
    let safe = scrubSecrets(message)
    queue.async {
      let bytes = Data("[\(Date.now.ISO8601Format())] \(safe.prefix(64 * 1024))\n".utf8)
      let fm = FileManager.default
      do {
        try prepareDirectory()
        if let info = try? fm.attributesOfItem(atPath: file.path) {
          guard info[.type] as? FileAttributeType == .typeRegular else { return }
          if (info[.size] as? Int ?? 0) + bytes.count > maxBytes {
            let backup = file.appendingPathExtension("1")
            if fm.fileExists(atPath: backup.path) { try fm.removeItem(at: backup) }
            try fm.moveItem(at: file, to: backup)
          }
        }
        if !fm.fileExists(atPath: file.path) {
          guard fm.createFile(atPath: file.path, contents: nil, attributes: [.posixPermissions: 0o600]) else { return }
        }
        let handle = try FileHandle(forWritingTo: file)
        defer { try? handle.close() }
        try handle.seekToEnd()
        try handle.write(contentsOf: bytes)
      } catch {}
    }
  }
}

final class DaemonLogStream: Sendable {
  private struct Buffer {
    var line = Data()
    var dropping = false
  }
  private let buffer = OSAllocatedUnfairLock(initialState: Buffer())
  private let ready = OSAllocatedUnfairLock(initialState: false)
  var isListening: Bool { ready.withLock { $0 } }

  func accept(_ chunk: Data) {
    buffer.withLock { pending in
      for byte in chunk {
        if byte == 10 {
          if pending.dropping {
            AppLogger.appendDaemon("[oversized daemon log line omitted]")
          } else if !pending.line.isEmpty {
            let line = String(decoding: pending.line, as: UTF8.self)
            if line == "Butler listening on http://127.0.0.1:4777" { ready.withLock { $0 = true } }
            AppLogger.appendDaemon(line)
          }
          pending = Buffer()
        } else if !pending.dropping {
          if pending.line.count < 64 * 1024 {
            pending.line.append(byte)
          } else {
            pending.line.removeAll()
            pending.dropping = true
          }
        }
      }
      if chunk.isEmpty {
        if !pending.line.isEmpty { AppLogger.appendDaemon(String(decoding: pending.line, as: UTF8.self)) }
        pending = Buffer()
      }
    }
  }
}
