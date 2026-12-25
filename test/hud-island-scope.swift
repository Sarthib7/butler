import AppKit
import Foundation

@main
struct HudIslandScopeChecks {
  @MainActor static func main() throws {
    // ---- Placement: fixed width, always centered, notch-aware ----

    let primary = NSRect(x: 0, y: 0, width: 1440, height: 900)
    let primaryVisible = NSRect(x: 0, y: 0, width: 1440, height: 875)

    // Non-notch display: top-center below the menu bar with the 16pt gap.
    let plain = HUDIslandLayout.frame(
      screenFrame: primary, visibleFrame: primaryVisible,
      safeAreaTop: 0, hasAuxiliaryAreas: false, panelHeight: 64)
    precondition(plain.width == HUDIslandLayout.panelWidth, "Panel width must be the constant pill width")
    precondition(plain.midX == primary.midX, "Non-notch pill must be horizontally centered")
    precondition(plain.maxY == primaryVisible.maxY - HUDIslandLayout.menuBarGap,
                 "Non-notch pill must sit below the menu bar with the standard gap")

    // Notch via safeAreaInsets: 6pt below the notch, centered on the FULL screen width.
    let notched = HUDIslandLayout.frame(
      screenFrame: primary, visibleFrame: primaryVisible,
      safeAreaTop: 38, hasAuxiliaryAreas: false, panelHeight: 64)
    precondition(notched.midX == primary.midX, "Notch island must be centered on the full screen width")
    precondition(notched.maxY == primary.maxY - 38 - HUDIslandLayout.notchGap,
                 "Notch island must hang 6pt below the notch")
    precondition(notched.width == HUDIslandLayout.panelWidth, "Notch placement must not change the width")

    // Auxiliary top areas alone mark a notch display; fall back to the menu-bar height.
    let aux = HUDIslandLayout.frame(
      screenFrame: primary, visibleFrame: primaryVisible,
      safeAreaTop: 0, hasAuxiliaryAreas: true, panelHeight: 64)
    precondition(aux.maxY == primary.maxY - (primary.maxY - primaryVisible.maxY) - HUDIslandLayout.notchGap,
                 "Auxiliary-area notch must use the menu-bar height as the notch depth")

    // Secondary display with an offset origin: centering follows that screen, not the primary.
    let secondary = NSRect(x: 1440, y: -200, width: 1920, height: 1080)
    let secondaryVisible = NSRect(x: 1440, y: -200, width: 1920, height: 1055)
    let secondaryPlain = HUDIslandLayout.frame(
      screenFrame: secondary, visibleFrame: secondaryVisible,
      safeAreaTop: 0, hasAuxiliaryAreas: false, panelHeight: 80)
    precondition(secondaryPlain.midX == secondary.midX, "Secondary display must center on its own frame")
    precondition(secondaryPlain.maxY == secondaryVisible.maxY - HUDIslandLayout.menuBarGap)
    let secondaryNotched = HUDIslandLayout.frame(
      screenFrame: secondary, visibleFrame: secondaryVisible,
      safeAreaTop: 32, hasAuxiliaryAreas: true, panelHeight: 80)
    precondition(secondaryNotched.midX == secondary.midX, "Notched secondary display must center on its own frame")
    precondition(secondaryNotched.maxY == secondary.maxY - 32 - HUDIslandLayout.notchGap)

    // Width is constant no matter how tall the content gets; height stays bounded.
    for height in [48.0, 64.0, 120.0, 400.0] {
      let f = HUDIslandLayout.frame(
        screenFrame: primary, visibleFrame: primaryVisible,
        safeAreaTop: 38, hasAuxiliaryAreas: false, panelHeight: height)
      precondition(f.width == HUDIslandLayout.panelWidth, "Width must never depend on content height")
      precondition(f.midX == primary.midX, "Centering must hold at every height")
    }
    precondition(HUDIslandLayout.clampedHeight(10_000) == HUDIslandLayout.maxHeight,
                 "Transcript-driven fitting height must be clamped to the max")
    precondition(HUDIslandLayout.clampedHeight(1) == HUDIslandLayout.minHeight,
                 "Panel height must keep its minimum")
    precondition(HUDIslandLayout.clampedHeight(84) == 84, "In-range heights pass through")

    // ---- Transcript tail window keeps only the latest lines ----

    let tenLines = (1...10).map { "line \($0)" }.joined(separator: "\n")
    precondition(HUDTranscriptTail.tail(tenLines) == "line 8\nline 9\nline 10",
                 "Tail window must keep only the latest 3 lines")
    precondition(HUDTranscriptTail.tail(tenLines, limit: 2) == "line 9\nline 10",
                 "Tail window limit must be honored")
    precondition(HUDTranscriptTail.tail("short") == "short", "Short transcripts pass through unchanged")
    precondition(HUDTranscriptTail.tail("") == "", "Empty transcript stays empty")
    precondition(HUDTranscriptTail.tail("a\nb\nc") == "a\nb\nc", "Exactly-at-limit transcripts are untouched")

    // ---- Dot scope sample ring is bounded ----

    let ring = DotScopeHistory(capacity: 32)
    precondition(ring.count == 0, "Ring starts empty")
    precondition(ring.sample(back: 0) == 0, "Unfilled ring reads silence")
    for i in 1...100 { ring.push(Float(i) / 100) }
    precondition(ring.count == 32, "Ring must never grow past capacity")
    precondition(ring.sample(back: 0) == 1.0, "Newest sample must be the last push")
    precondition(ring.sample(back: 31) == Float(69) / 100, "Oldest retained sample must be the 32nd newest")
    precondition(ring.sample(back: 32) == 0, "Samples past capacity must read silence")
    ring.push(2.5)
    precondition(ring.sample(back: 0) == 1, "Levels above 1 must clamp to 1")
    ring.push(-1)
    precondition(ring.sample(back: 0) == 0, "Negative levels must clamp to 0")
    precondition(ring.count == 32, "Clamped pushes must not grow the ring")

    print("HUD island scope: placement, fixed width, transcript tail, and scope ring checks passed")
  }
}
