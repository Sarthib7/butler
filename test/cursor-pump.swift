import Foundation

@main
struct CursorPumpChecks {
  @MainActor static func main() {
    // Hidden: the pump never ticks, whatever else is true.
    for animating in [true, false] {
      for reduceMotion in [true, false] {
        precondition(
          CursorPumpGate.mode(visible: false, animating: animating, reduceMotion: reduceMotion) == .off,
          "Hidden badge must not tick (animating: \(animating), reduceMotion: \(reduceMotion))")
      }
    }

    // Visible and animating: per-frame display link ticks.
    precondition(
      CursorPumpGate.mode(visible: true, animating: true, reduceMotion: false) == .frames,
      "Visible + animating must use the display link")

    // Reduce motion: never continuous animation, even mid-animation.
    precondition(
      CursorPumpGate.mode(visible: true, animating: true, reduceMotion: true) == .coarse,
      "Reduce motion must suppress per-frame ticks")

    // Visible but settled: coarse follow cadence, not 60 Hz.
    precondition(
      CursorPumpGate.mode(visible: true, animating: false, reduceMotion: false) == .coarse,
      "Settled badge must fall back to the coarse cadence")
    precondition(
      CursorPumpGate.mode(visible: true, animating: false, reduceMotion: true) == .coarse,
      "Settled badge under reduce motion must stay coarse")

    // The coarse fallback is ~250 ms, far below frame rate.
    precondition(CursorPumpGate.coarseInterval == 0.25, "Coarse cadence must be 250 ms")
    precondition(CursorPumpGate.coarseInterval >= 0.2, "Coarse cadence must not approach 60 Hz")

    print("Cursor pump: gating checks passed")
  }
}
