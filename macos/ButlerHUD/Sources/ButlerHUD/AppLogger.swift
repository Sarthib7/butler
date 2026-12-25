import Foundation
import os

enum AppLogger {
  static let logsDirectoryURL = FileManager.default.homeDirectoryForCurrentUser
    .appendingPathComponent("Library/Logs/Butler", isDirectory: true)
  // The plain names stay the live, current-day files so the readiness watcher and
  // `tail ~/Library/Logs/Butler/hud.log` keep working. Older days are archived as
  // hud-YYYY-MM-DD.log / daemon-YYYY-MM-DD.log (and .log.1 overflow backups).
  static let hudLogURL = logsDirectoryURL.appendingPathComponent("hud.log")
  static let daemonLogURL = logsDirectoryURL.appendingPathComponent("daemon.log")
  /// Credential-free readiness signal. Detected in memory on the raw daemon line and
  /// preserved verbatim in the persisted log so tail-based tooling can still match it.
  static let readinessSentinel = "Butler listening on http://127.0.0.1:4777"
  private static let secrets = OSAllocatedUnfairLock(initialState: Set<String>())
  private static let queue = DispatchQueue(label: "ai.butler.app.logs")
  private static let maxBytes = 2 * 1024 * 1024
  /// User-chosen retention window in days; nil means keep forever (the default).
  private static let retention = OSAllocatedUnfairLock(initialState: Int?.none)
  /// Last day written per live file, keyed by file name. Touched only on `queue`.
  private static let dayState = OSAllocatedUnfairLock(initialState: [String: String]())
  private static let dayFormatter = OSAllocatedUnfairLock(initialState: makeDayFormatter())

  private static func makeDayFormatter() -> DateFormatter {
    let formatter = DateFormatter()
    formatter.locale = Locale(identifier: "en_US_POSIX")
    formatter.calendar = Calendar(identifier: .gregorian)
    formatter.timeZone = .current
    formatter.dateFormat = "yyyy-MM-dd"
    formatter.isLenient = false
    return formatter
  }

  static func dayString(for date: Date) -> String {
    dayFormatter.withLock { $0.string(from: date) }
  }

  /// Strict calendar parse: rejects impossible dates (2026-02-30) and loose formats.
  private static func parseDay(_ text: String) -> Date? {
    dayFormatter.withLock { formatter in
      guard let date = formatter.date(from: text), formatter.string(from: date) == text else { return nil }
      return date
    }
  }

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

  /// Structural redaction applied to every persisted entry (Hex `without_words` principle):
  /// labeled sensitive fields (text/heard/transcript/reply/spoken/utterance/title/windowTitle)
  /// are cleared and full URLs are reduced to a placeholder, so credentials/tokens in URLs
  /// never persist. `scrubSecrets` remains the second net. LIMITATION: this pass only matches
  /// those LABELED fields and URLs; bare free-text dictated words, reply bodies, or window
  /// titles printed without a label (e.g. by engine stdout) are NOT structurally catchable
  /// here and must be omitted at the source. The HUD voice path logs status only, never words.
  static func redactForLog(_ text: String) -> String {
    let redacted = text.components(separatedBy: readinessSentinel).map { part -> String in
      var value = part.replacingOccurrences(
        of: #"(?i)\b(text|heard|transcript|reply|spoken|utterance|title|windowTitle)[ \t]*=[ \t]*("[^"]*"|'[^']*'|[^\s]+)"#,
        with: "$1=[OMITTED]",
        options: .regularExpression
      )
      value = value.replacingOccurrences(
        of: #"[A-Za-z][A-Za-z0-9+.\-]*://[^\s<>"']+"#,
        with: "[URL]",
        options: .regularExpression
      )
      return value
    }.joined(separator: readinessSentinel)
    return scrubSecrets(redacted)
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

  // MARK: - Retention

  /// Apply the user's retention choice. nil (Keep forever) deletes nothing. A finite window
  /// prunes once now, off the main actor; day rollover prunes again from the log queue.
  static func setRetention(days: Int?) {
    retention.withLock { $0 = days }
    guard let days, days > 0 else { return }
    queue.async { prune(in: logsDirectoryURL, today: dayString(for: Date.now), windowDays: days) }
  }

  /// PURE pruning decision: given today's date (yyyy-MM-dd), a window in days (nil = keep
  /// forever), and candidate file names, return the names to delete. Only Butler's own
  /// day-addressable log names match; the live plain names, transcript-like names, malformed
  /// dates, and path-traversal/symlink-ish names are never returned. Today is never deleted.
  static func filesToPrune(today: String, windowDays: Int?, filenames: [String]) -> [String] {
    guard let windowDays, windowDays > 0, let todayDate = parseDay(today) else { return [] }
    guard let oldestKept = Calendar.current.date(byAdding: .day, value: -(windowDays - 1), to: todayDate) else { return [] }
    return filenames.filter { name in
      guard let day = logFileDay(name), let date = parseDay(day) else { return false }
      return date < oldestKept
    }
  }

  /// Extract the day from a strict Butler log basename; rejects anything else (separators,
  /// traversal, suffixes, non-Butler stems), so symlink-ish/path entries can never match.
  private static func logFileDay(_ name: String) -> String? {
    var base = name
    // Drop the ".1" overflow suffix first, leaving a plain ".log" basename to validate.
    if base.hasSuffix(".log.1") { base.removeLast(2) }
    guard base.hasSuffix(".log") else { return nil }
    base.removeLast(4)
    let stem: String
    if base.hasPrefix("hud-") {
      stem = "hud-"
    } else if base.hasPrefix("daemon-") {
      stem = "daemon-"
    } else {
      return nil
    }
    let day = String(base.dropFirst(stem.count))
    guard day.count == 10 else { return nil }
    let parts = day.split(separator: "-", omittingEmptySubsequences: false)
    guard parts.count == 3, parts[0].count == 4, parts[1].count == 2, parts[2].count == 2,
          day.allSatisfy({ $0 == "-" || ("0"..."9").contains($0) }) else { return nil }
    return day
  }

  /// Delete only Butler's own regular log files older than the window. Never follows symlinks
  /// (attributesOfItem does not resolve them) and never touches the live or current-day files.
  static func prune(in directory: URL, today: String, windowDays: Int) {
    guard windowDays > 0 else { return }
    let fm = FileManager.default
    guard let names = try? fm.contentsOfDirectory(atPath: directory.path) else { return }
    for name in filesToPrune(today: today, windowDays: windowDays, filenames: names) {
      let url = directory.appendingPathComponent(name)
      guard let attributes = try? fm.attributesOfItem(atPath: url.path),
            attributes[.type] as? FileAttributeType == .typeRegular else { continue }
      try? fm.removeItem(at: url)
    }
  }

  private static func pruneIfFinite(today: String) {
    guard let days = retention.withLock({ $0 }), days > 0 else { return }
    prune(in: logsDirectoryURL, today: today, windowDays: days)
  }

  /// Move the live file into its day archive. If that day already has an archive (overflow or
  /// a prior run), rotate the existing archive to a dated .log.1 backup first. Modes (0600)
  /// are preserved by the move.
  private static func archiveLive(_ file: URL, day: String, fm: FileManager) {
    guard fm.fileExists(atPath: file.path) else { return }
    let stem = file.deletingPathExtension().lastPathComponent
    let target = logsDirectoryURL.appendingPathComponent("\(stem)-\(day).log")
    if fm.fileExists(atPath: target.path) {
      let backup = target.appendingPathExtension("1")
      if fm.fileExists(atPath: backup.path) { try? fm.removeItem(at: backup) }
      try? fm.moveItem(at: target, to: backup)
    }
    try? fm.moveItem(at: file, to: target)
  }

  private static func append(_ message: String, to file: URL) {
    let safe = redactForLog(message)
    queue.async {
      let bytes = Data("[\(Date.now.ISO8601Format())] \(safe.prefix(64 * 1024))\n".utf8)
      let fm = FileManager.default
      do {
        try prepareDirectory()
        let today = dayString(for: Date.now)
        let key = file.lastPathComponent
        let previousDay = dayState.withLock { $0[key] }
        if let previousDay, previousDay != today {
          // Day change: archive yesterday's live file, then prune once (not per line).
          archiveLive(file, day: previousDay, fm: fm)
          dayState.withLock { $0[key] = today }
          pruneIfFinite(today: today)
        } else if previousDay == nil {
          // Launch: adopt an existing live file's day (from mtime, for naming only) or start today.
          if let info = try? fm.attributesOfItem(atPath: file.path),
             info[.type] as? FileAttributeType == .typeRegular,
             (info[.size] as? Int ?? 0) > 0,
             let modified = info[.modificationDate] as? Date {
            let fileDay = dayString(for: modified)
            if fileDay != today { archiveLive(file, day: fileDay, fm: fm) }
          }
          dayState.withLock { $0[key] = today }
          pruneIfFinite(today: today)
        }
        if let info = try? fm.attributesOfItem(atPath: file.path) {
          guard info[.type] as? FileAttributeType == .typeRegular else { return }
          if (info[.size] as? Int ?? 0) + bytes.count > maxBytes {
            // Size cap: archive the overflow into today's day file (never pruned today).
            archiveLive(file, day: today, fm: fm)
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
            if line == AppLogger.readinessSentinel { ready.withLock { $0 = true } }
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
