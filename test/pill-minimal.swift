import AppKit
import Foundation

@main
struct PillMinimalChecks {
  @MainActor static func main() throws {
    // ---- Minimal resting footprint: constant narrow width, short bounded height ----

    precondition(HUDIslandLayout.panelWidth == 260, "Resting pill must be 260pt wide")
    precondition((240...280).contains(HUDIslandLayout.panelWidth),
                 "Resting width must land in the minimal 240-280pt band")
    precondition(HUDIslandLayout.minHeight == 36, "Resting height floor must be 36pt")
    precondition(HUDIslandLayout.maxHeight == 44, "Non-approval states must cap at 44pt")
    precondition(HUDIslandLayout.horizontalPadding == 12, "Compact pill uses 12pt side padding")

    // Any fitting height outside approval stays inside the minimal band.
    for fitting in [1.0, 20, 40, 64, 400, 10_000] {
      let h = HUDIslandLayout.clampedHeight(fitting)
      precondition(h >= HUDIslandLayout.minHeight && h <= HUDIslandLayout.maxHeight,
                   "Listening/working/done/error must never exceed the minimal band")
    }
    precondition(HUDIslandLayout.clampedHeight(40) == 40, "In-range listening height passes through")

    // Approval is the ONLY state allowed to expand, and only up to a bound.
    precondition(HUDIslandLayout.approvalMaxHeight == 200, "Approval expansion must stay bounded at 200pt")
    precondition(HUDIslandLayout.clampedHeight(10_000, approval: true) == HUDIslandLayout.approvalMaxHeight,
                 "Approval fitting height must clamp to the approval bound")
    precondition(HUDIslandLayout.clampedHeight(150, approval: true) == 150,
                 "Approval may use the room it needs below the bound")
    precondition(HUDIslandLayout.clampedHeight(1, approval: true) == HUDIslandLayout.minHeight,
                 "Approval keeps the same height floor")
    precondition(HUDIslandLayout.clampedHeight(150) == HUDIslandLayout.maxHeight,
                 "Without approval the panel must never expand")

    // ---- Transcript tail: one newest line, fixed height, can never grow the panel ----

    precondition(HUDTranscriptTail.lineLimit == 1, "Minimal tail keeps only the newest line")
    precondition(HUDTranscriptTail.tailHeight == 12, "Tail height must be a fixed compact constant")
    precondition(HUDTranscriptTail.fontSize == 10, "Tail uses the compact 10pt font")
    let manyLines = (1...1000).map { "line \($0)" }.joined(separator: "\n")
    precondition(HUDTranscriptTail.tail(manyLines) == "line 1000",
                 "A 1000-line transcript must collapse to its newest line")
    precondition(HUDTranscriptTail.tail("a\nb\nc") == "c", "Multi-line transcripts keep only the last line")
    precondition(HUDTranscriptTail.tail("solo") == "solo", "Single-line transcripts pass through")
    precondition(HUDTranscriptTail.tail("") == "", "Empty transcript stays empty")

    // Width stays constant and centered no matter how long the transcript gets:
    // the tail contributes at most its fixed height, so placement never drifts.
    let screen = NSRect(x: 0, y: 0, width: 1440, height: 900)
    let visible = NSRect(x: 0, y: 0, width: 1440, height: 875)
    for lineCount in [0, 1, 5, 500] {
      let text = lineCount == 0 ? "" : (1...lineCount).map { "word \($0)" }.joined(separator: "\n")
      let tailLines = HUDTranscriptTail.tail(text).split(separator: "\n", omittingEmptySubsequences: false).count
      precondition(tailLines <= HUDTranscriptTail.lineLimit,
                   "Tail must never exceed one line regardless of transcript length")
      let fitting = 40 + HUDTranscriptTail.tailHeight * CGFloat(tailLines)
      let f = HUDIslandLayout.frame(
        screenFrame: screen, visibleFrame: visible,
        safeAreaTop: 38, hasAuxiliaryAreas: false,
        panelHeight: HUDIslandLayout.clampedHeight(fitting))
      precondition(f.width == HUDIslandLayout.panelWidth,
                   "Width must stay constant regardless of transcript length")
      precondition(f.midX == screen.midX, "Pill must re-center at every transcript length")
      precondition(f.height <= HUDIslandLayout.maxHeight, "Transcript must never grow the listening panel")
    }

    // ---- Dot scope: smaller grid, still a bounded scrolling ring ----

    precondition(DotScopeView.columns == 20, "Minimal scope uses 20 columns")
    precondition(DotScopeView.rows == 3, "Minimal scope uses 3 rows")
    precondition(DotScopeView.spacing == 2.5, "Minimal scope uses 2.5pt dot spacing")
    precondition(DotScopeView.columns < 32 && DotScopeView.rows < 5,
                 "Scope grid must shrink from the old 32x5 grid")
    precondition(DotScopeView.scopeSize == CGSize(width: 50, height: 7.5),
                 "Scope must measure 50x7.5pt in the minimal pill")
    let innerWidth = HUDIslandLayout.panelWidth - 2 * HUDIslandLayout.horizontalPadding
    precondition(DotScopeView.scopeSize.width <= innerWidth / 2,
                 "Scope must leave room for the state label, lock glyph and take-over button")

    let ring = DotScopeHistory(capacity: DotScopeView.columns)
    for i in 1...200 { ring.push(Float(i % 100) / 100) }
    precondition(ring.count == DotScopeView.columns, "Scope ring must stay bounded at the new column count")
    precondition(ring.sample(back: DotScopeView.columns - 1) == Float(181 % 100) / 100,
                 "Oldest retained sample must be the 20th newest")
    precondition(ring.sample(back: DotScopeView.columns) == 0, "Samples past the grid must read silence")

    print("Pill minimal: resting footprint, bounded approval expansion, one-line tail, and compact scope checks passed")
  }
}
