import Foundation

@main
struct LogRetentionChecks {
  @MainActor static func main() throws {
    // ---- Default is Keep forever; nothing finite is preselected (ADR-0006 / AGENTS.md:30) ----
    let suite = "ai.butler.logretention.\(UUID())"
    let defaults = UserDefaults(suiteName: suite)!
    defer { defaults.removePersistentDomain(forName: suite) }
    let settings = AppSettings(defaults: defaults)
    precondition(settings.logRetention == .forever, "Default retention must be Keep forever")
    precondition(settings.logRetention.days == nil, "Keep forever must map to no finite window")
    precondition(defaults.object(forKey: "logRetention") == nil, "Default must not persist a finite choice")
    precondition(LogRetention.forever.displayName == "Keep forever")
    precondition(LogRetention.allCases.map(\.days) == [nil, 1, 7, 30])
    settings.logRetention = .sevenDays
    precondition(AppSettings(defaults: defaults).logRetention == .sevenDays, "A chosen window must round-trip")
    precondition(AppSettings(defaults: defaults).logRetention.days == 7)

    let today = "2026-12-25"

    // ---- Pure pruning: Keep forever deletes nothing ----
    precondition(AppLogger.filesToPrune(today: today, windowDays: nil,
                                       filenames: ["hud-2020-01-01.log", "daemon-2019-05-05.log"]) == [])
    precondition(AppLogger.filesToPrune(today: today, windowDays: 0, filenames: ["hud-2020-01-01.log"]) == [])

    // ---- 7 days keeps exactly the last 7 day-files (today + previous 6), deletes older ----
    let names = [
      "hud-2026-12-25.log", "hud-2026-12-24.log", "hud-2026-12-23.log", "hud-2026-12-22.log",
      "hud-2026-12-21.log", "hud-2026-12-20.log", "hud-2026-12-19.log", // kept: 7 day-files
      "hud-2026-12-18.log", "daemon-2026-12-18.log", "hud-2020-01-01.log", "daemon-2019-05-05.log.1",
    ]
    let prune7 = Set(AppLogger.filesToPrune(today: today, windowDays: 7, filenames: names))
    precondition(prune7 == ["hud-2026-12-18.log", "daemon-2026-12-18.log", "hud-2020-01-01.log", "daemon-2019-05-05.log.1"],
                 "Unexpected 7-day prune set: \(prune7)")

    // ---- Today's file is never deleted, even with a 1-day window ----
    let todayFiles = ["hud-2026-12-25.log", "daemon-2026-12-25.log", "hud-2026-12-25.log.1"]
    precondition(AppLogger.filesToPrune(today: today, windowDays: 1, filenames: todayFiles) == [])
    precondition(AppLogger.filesToPrune(today: today, windowDays: 1,
                                       filenames: ["hud-2026-12-25.log", "hud-2026-12-24.log"]) == ["hud-2026-12-24.log"])

    // ---- Non-matching, live, and transcript-like names are never deleted ----
    let protected = ["hud.log", "daemon.log", "hud.log.1", "daemon.log.1",
                     "transcript-2020-01-01.log", "transcripts.jsonl", "hud-2020-01-01.txt",
                     "notes-2020-01-01.log", "hud-2020-01-01.log.bak", "README.md", "session-2020-01-01.json"]
    precondition(AppLogger.filesToPrune(today: today, windowDays: 1, filenames: protected) == [])

    // ---- Malformed / impossible dates are ignored, never deleted ----
    let malformed = ["hud-2026-02-30.log", "hud-2026-13-01.log", "hud-2026-00-10.log",
                     "hud-2026-1-1.log", "hud-20260101.log", "hud-20-01-01.log"]
    precondition(AppLogger.filesToPrune(today: today, windowDays: 1, filenames: malformed) == [])

    // ---- Symlink-ish / path-traversal entries are refused by the pure decision ----
    let tricky = ["hud-2020-01-01.log/../../etc/passwd", "../hud-2020-01-01.log", "./hud-2020-01-01.log",
                  "/abs/hud-2020-01-01.log", "hud-2020-01-01.log -> /etc/passwd", "hud-2020-01-01.log\u{0}"]
    precondition(AppLogger.filesToPrune(today: today, windowDays: 1, filenames: tricky) == [])

    // ---- Structural redaction: dictated words + credential URL never persist ----
    let entry = #"voice heard="open my secret diary" url=https://user:pass@api.example.com/v1?token=sk-abc123 title="Private Window""#
    let redacted = AppLogger.redactForLog(entry)
    precondition(!redacted.contains("open my secret diary"), "Dictated text must not persist")
    precondition(!redacted.contains("Private Window"), "Window title must not persist")
    precondition(!redacted.contains("pass") && !redacted.contains("sk-abc123") && !redacted.contains("api.example.com"),
                 "Credential-bearing URL must not persist")
    precondition(redacted.contains("[OMITTED]") && redacted.contains("[URL]"))
    precondition(!AppLogger.redactForLog("connect https://u:p@host/x").contains("host"))
    // The credential-free readiness sentinel is preserved for tail-based tooling.
    precondition(AppLogger.redactForLog(AppLogger.readinessSentinel) == AppLogger.readinessSentinel)
    // Ordinary status lines pass through unchanged.
    precondition(AppLogger.redactForLog("audioEngine started") == "audioEngine started")

    // ---- Disk-level prune: deletes only old Butler day files; refuses real symlinks ----
    let dir = FileManager.default.temporaryDirectory.appendingPathComponent("butler-logprune-\(UUID())")
    try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: dir) }
    func touch(_ name: String) {
      FileManager.default.createFile(atPath: dir.appendingPathComponent(name).path, contents: Data("x".utf8))
    }
    touch("hud-2020-01-01.log")        // old Butler day file -> deleted
    touch("hud-2026-12-25.log")        // today -> kept
    touch("transcript-2020-01-01.log") // transcript-like -> kept
    touch("hud.log")                   // live -> kept
    let link = dir.appendingPathComponent("daemon-2020-01-01.log")
    try FileManager.default.createSymbolicLink(at: link, withDestinationURL: dir.appendingPathComponent("hud.log"))
    AppLogger.prune(in: dir, today: today, windowDays: 7)
    let remaining = Set((try? FileManager.default.contentsOfDirectory(atPath: dir.path)) ?? [])
    precondition(!remaining.contains("hud-2020-01-01.log"), "Old Butler day file must be pruned")
    precondition(remaining.contains("hud-2026-12-25.log"), "Today's file must survive")
    precondition(remaining.contains("transcript-2020-01-01.log"), "Transcript-like file must survive")
    precondition(remaining.contains("hud.log"), "Live file must survive")
    precondition(remaining.contains("daemon-2020-01-01.log"), "Symlink must be refused, not followed")
    precondition(FileManager.default.fileExists(atPath: dir.appendingPathComponent("hud.log").path),
                 "Symlink target must remain untouched")

    print("Log retention: keep-forever default, pure day-window pruning, symlink/traversal refusal, and structural redaction passed")
  }
}
