import CoreGraphics
import Foundation

/// Models WindowServer's cursor hide count as probed on macOS: a single global
/// count, clamped at zero, with hide/show always reporting success.
final class FakeCursorDisplay {
  private(set) var count = 0
  private(set) var shows = 0
  private(set) var hides = 0

  func show() -> Bool {
    shows += 1
    if count > 0 { count -= 1 }
    return true
  }

  func hide() -> Bool {
    hides += 1
    count += 1
    return true
  }

  /// An external actor (AppKit) showing the cursor behind our back.
  func externalShow() { count = 0 }
  func externalStack(_ n: Int) { count = n }
}

@main
struct CursorTriangleChecks {
  @MainActor static func main() {
    // --- Modern triangle pointer: tip is the click point, dart not bowtie ---
    let size = CursorOverlayLayout.arrowSize
    let path = CursorPointerView.arrowPath()
    var points: [CGPoint] = []
    var moves = 0, lines = 0, closes = 0
    path.applyWithBlock { element in
      let e = element.pointee
      switch e.type {
      case .moveToPoint: moves += 1; points.append(e.points[0])
      case .addLineToPoint: lines += 1; points.append(e.points[0])
      case .closeSubpath: closes += 1
      default: break
      }
    }
    precondition(moves == 1 && lines == 3 && closes == 1, "Pointer must be a single four-vertex dart")
    let tip = points[0]
    precondition(tip == CGPoint(x: 0, y: size.height),
                 "Triangle tip must sit at the layer anchor corner (0, height), got \(tip)")
    let box = path.boundingBoxOfPath
    precondition(box == CGRect(origin: .zero, size: size),
                 "Triangle must use the full pointer box so layout math stays true, got \(box)")

    func cross(_ o: CGPoint, _ a: CGPoint, _ b: CGPoint) -> CGFloat {
      (a.x - o.x) * (b.y - o.y) - (a.y - o.y) * (b.x - o.x)
    }
    // Exactly one turn opposes the other three: a concave dart, not a convex
    // blob (4 alike) or a bowtie (2 and 2).
    var positive = 0, negative = 0
    for i in 0..<4 {
      let z = cross(points[i], points[(i + 1) % 4], points[(i + 2) % 4])
      if z > 0 { positive += 1 } else if z < 0 { negative += 1 }
    }
    precondition(min(positive, negative) == 1 && max(positive, negative) == 3,
                 "Modern dart must have exactly one reflex vertex, got \(positive)/\(negative)")
    // No self-intersection (bowtie check): opposite edges must not cross.
    func segmentsCross(_ p1: CGPoint, _ p2: CGPoint, _ p3: CGPoint, _ p4: CGPoint) -> Bool {
      let d1 = cross(p3, p4, p1), d2 = cross(p3, p4, p2)
      let d3 = cross(p1, p2, p3), d4 = cross(p1, p2, p4)
      return ((d1 > 0 && d2 < 0) || (d1 < 0 && d2 > 0)) &&
             ((d3 > 0 && d4 < 0) || (d3 < 0 && d4 > 0))
    }
    precondition(!segmentsCross(points[0], points[1], points[2], points[3]), "Pointer must not be a bowtie")
    precondition(!segmentsCross(points[1], points[2], points[3], points[0]), "Pointer must not be a bowtie")

    // --- Layout still anchors the rendered tip at the pointer coordinate ---
    // pointerGroup.anchorPoint is (0, 1): layer point (0, height) lands exactly
    // on tipPoint, so a path tip at (0, height) renders at the pointer.
    let anchorLayerPoint = CGPoint(x: 0, y: size.height)
    let screens: [(CGRect, CGPoint)] = [
      (CGRect(x: 0, y: 0, width: 1440, height: 900), CGPoint(x: 700, y: 450)),
      (CGRect(x: 0, y: 0, width: 1440, height: 900), CGPoint(x: 1430, y: 450)),
      (CGRect(x: 0, y: 0, width: 1440, height: 900), CGPoint(x: 10, y: 1)),
      (CGRect(x: -1920, y: -200, width: 1920, height: 1080), CGPoint(x: -1800, y: 100)),
    ]
    let chip = CGSize(width: 80, height: CursorOverlayLayout.chipHeight)
    for (visible, pointer) in screens {
      let layout = CursorOverlayLayout.solve(pointer: pointer, chipSize: chip, visibleFrame: visible)
      let renderedTip = CGPoint(
        x: layout.panelFrame.minX + layout.tipPoint.x + tip.x - anchorLayerPoint.x,
        y: layout.panelFrame.minY + layout.tipPoint.y + tip.y - anchorLayerPoint.y)
      precondition(abs(renderedTip.x - pointer.x) < 0.001 && abs(renderedTip.y - pointer.y) < 0.001,
                   "Rendered triangle tip must equal the pointer at \(pointer), got \(renderedTip)")
    }

    // --- Hide/show balance: never negative, never stacked, always restorable ---
    let display = FakeCursorDisplay()
    var tracker = CursorVisibilityTracker()
    tracker.assertHide(show: display.show, hide: display.hide)
    precondition(tracker.holdsHide && display.count == 1, "First assert must hold exactly one hide")
    for _ in 0..<5 { tracker.assertHide(show: display.show, hide: display.hide) }
    precondition(display.count == 1, "Re-asserting must never stack hides, count \(display.count)")

    // AppKit shows the cursor behind our back: the next assert must re-hide.
    display.externalShow()
    tracker.assertHide(show: display.show, hide: display.hide)
    precondition(tracker.holdsHide && display.count == 1,
                 "Assert must self-heal after an external show, count \(display.count)")

    tracker.restore(show: display.show)
    precondition(!tracker.holdsHide && display.count == 0, "Restore must return the count to zero")
    let showsAfterRestore = display.shows
    tracker.restore(show: display.show)
    precondition(display.shows == showsAfterRestore && display.count == 0,
                 "Restore without a held hide must be a no-op")

    // External actors stacked extra hides: restore drains them all.
    display.externalStack(3)
    tracker.assertHide(show: display.show, hide: display.hide)
    tracker.restore(show: display.show)
    precondition(display.count == 0, "Restore must drain stacked hides, count \(display.count)")

    // Repeated ownership cycles stay balanced and never go negative.
    for _ in 0..<3 {
      tracker.assertHide(show: display.show, hide: display.hide)
      precondition(display.count == 1)
      tracker.restore(show: display.show)
      precondition(display.count == 0 && !tracker.holdsHide)
      precondition(display.count >= 0)
    }

    // User mouse move: yield (restore) immediately, then re-own on next action.
    tracker.assertHide(show: display.show, hide: display.hide)
    tracker.restore(show: display.show)  // userTookOver's restore
    precondition(!tracker.holdsHide && display.count == 0, "User move must release the hide")
    tracker.assertHide(show: display.show, hide: display.hide)
    precondition(tracker.holdsHide && display.count == 1, "Next action must re-own cleanly")
    tracker.restore(show: display.show)

    // A failed hide must not leave the ledger claiming ownership.
    var failed = CursorVisibilityTracker()
    failed.assertHide(show: { true }, hide: { false })
    precondition(!failed.holdsHide, "Failed hide must not claim a hold")

    // --- Launch drain: unconditional and bounded, even when every show fails ---
    let fresh = CursorVisibilityTracker()
    precondition(!fresh.holdsHide, "A fresh tracker must not claim a hide at launch")
    var drainShows = 0
    CursorVisibilityTracker.drainAtLaunch(show: {
      drainShows += 1
      return false
    })
    precondition(drainShows > 0,
                 "Launch drain must be unconditional, got \(drainShows) shows")
    precondition(drainShows <= 8,
                 "Launch drain must be bounded and cannot spin forever, got \(drainShows) shows")

    print("Cursor triangle: tip anchoring, dart geometry, hide/show balance, and launch drain checks passed")
  }
}
