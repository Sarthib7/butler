import AppKit
import Foundation
import SwiftUI

/// The notch pill must stay a fixed-size island: text length never changes its
/// footprint, the dot scope is driven by audioLevel with gated animation, state
/// changes ride eased springs, and placement stays notch-aware.
@main
struct PillResponsiveChecks {
  @MainActor static func main() throws {
    setvbuf(stdout, nil, _IONBF, 0)
    setvbuf(stderr, nil, _IONBF, 0)

    let suiteName = "ai.butler.pillresponsive.\(UUID())"
    let defaults = UserDefaults(suiteName: suiteName)!
    defer { defaults.removePersistentDomain(forName: suiteName) }

    func makeState() -> HUDState {
      let settings = AppSettings(defaults: defaults)
      let client = ButlerClient(endpoint: { ButlerEndpoint(url: ButlerEndpoint.localURL, token: "") })
      return HUDState(client: client, voice: VoiceRecognizer(settings: settings), speaker: VoiceSpeaker())
    }

    // Real SwiftUI fitting size of the pill, exactly what the panel controller measures.
    func measure(_ state: HUDState) -> NSSize {
      let hosting = NSHostingView(rootView: HUDPillView(state: state))
      hosting.frame = NSRect(x: 0, y: 0, width: HUDIslandLayout.panelWidth, height: 400)
      hosting.layoutSubtreeIfNeeded()
      return hosting.fittingSize
    }

    // The controller keeps its panel private; read it without a production test hook.
    func panelFrame(_ controller: HUDPanelController) -> NSRect {
      for child in Mirror(reflecting: controller).children where child.label == "panel" {
        return (child.value as! NSPanel).frame
      }
      preconditionFailure("HUDPanelController must own a panel")
    }

    // Walk the SwiftUI view tree looking for the dot scope.
    func containsScope(_ value: Any, depth: Int = 0) -> Bool {
      if value is DotScopeView { return true }
      guard depth < 24 else { return false }
      for child in Mirror(reflecting: value).children {
        if containsScope(child.value, depth: depth + 1) { return true }
      }
      return false
    }

    let longTranscript = (1...40).map { "line \($0) " + String(repeating: "word ", count: 30) }
      .joined(separator: "\n")
    let longReply = String(repeating: "butler finished the step and wrote a fairly long reply ", count: 6)
    let longError = String(repeating: "the daemon could not reach the browser session ", count: 4)

    // ---- Listening: transcript length must never move the footprint ----
    do {
      let s = makeState()
      s.toggleConversation()
      precondition(s.phase == .listening, "Setup must enter listening")
      s.transcript = "hi"
      let short = measure(s)
      s.transcript = longTranscript
      let long = measure(s)
      precondition(short.width == HUDIslandLayout.panelWidth, "Listening width must be the constant pill width")
      precondition(long.width == HUDIslandLayout.panelWidth, "Long transcripts must not widen the pill")
      precondition(short.height == long.height,
                   "Listening height must be identical for short and very long transcripts (got \(short.height) vs \(long.height))")
      precondition(short.height == HUDIslandLayout.restingHeight, "Listening must sit at the fixed resting height")
      precondition(containsScope(HUDPillView(state: s).body), "Listening pill must show the dot scope")
      s.dismiss()
    }

    // ---- Working: action label length must never move the footprint ----
    do {
      let s = makeState()
      s.submitPrompt("go")
      precondition(s.phase == .working, "Setup must enter working")
      s.currentActionLabel = "Thinking…"
      let short = measure(s)
      s.currentActionLabel = String(repeating: "clicking the submit button in the browser ", count: 8)
      let long = measure(s)
      precondition(short.width == HUDIslandLayout.panelWidth, "Working width must be the constant pill width")
      precondition(short.height == long.height,
                   "Working height must be identical for short and very long action labels (got \(short.height) vs \(long.height))")
      precondition(short.height == HUDIslandLayout.restingHeight, "Working must sit at the fixed resting height")
      precondition(containsScope(HUDPillView(state: s).body), "Working pill must keep a calm dot scope as its activity indicator")
      s.dismiss()
    }

    // ---- Done: reply length must never move the footprint ----
    do {
      let s = makeState()
      s.showDone("ok")
      let short = measure(s)
      s.showDone(longReply)
      let long = measure(s)
      precondition(short.width == HUDIslandLayout.panelWidth, "Done width must be the constant pill width")
      precondition(short.height == long.height,
                   "Done height must be identical for short and very long replies (got \(short.height) vs \(long.height))")
      precondition(short.height == HUDIslandLayout.restingHeight, "Done must sit at the fixed resting height")
      s.dismiss()
    }

    // ---- Error: message length must never move the footprint ----
    do {
      let s = makeState()
      s.showError("no")
      let short = measure(s)
      s.showError(longError)
      let long = measure(s)
      precondition(short.width == HUDIslandLayout.panelWidth, "Error width must be the constant pill width")
      precondition(short.height == long.height,
                   "Error height must be identical for short and very long messages (got \(short.height) vs \(long.height))")
      precondition(short.height == HUDIslandLayout.restingHeight, "Error must sit at the fixed resting height")
      s.dismiss()
    }

    // ---- Idle hides the scope entirely: no animation cost when nothing is shown ----
    do {
      let s = makeState()
      precondition(!containsScope(HUDPillView(state: s).body), "Idle pill must not carry a dot scope")
    }

    // ---- The actual panel: height constant across text lengths ----
    do {
      let s = makeState()
      let controller = HUDPanelController(state: s)
      s.showDone("ok")
      controller.setVisible(true)
      let shortPanel = panelFrame(controller).height
      s.showDone(longReply)
      controller.setVisible(true)
      let longPanel = panelFrame(controller).height
      precondition(shortPanel == longPanel,
                   "Panel height must not grow with reply length (got \(shortPanel) vs \(longPanel))")
      precondition(shortPanel == HUDIslandLayout.restingHeight, "Panel must use the fixed resting height")
      precondition(panelFrame(controller).width == HUDIslandLayout.panelWidth,
                   "Panel width must stay constant")
      s.dismiss()
      controller.setVisible(false)
    }

    // ---- Layout policy: only approval may expand, and only bounded ----
    for fitting in [1.0, 26, 40, 44, 400, 10_000] {
      for phase in [HUDPhase.listening, .working, .done("x"), .error("x")] {
        precondition(HUDIslandLayout.panelHeight(fittingHeight: fitting, phase: phase) == HUDIslandLayout.restingHeight,
                     "Non-approval panel height must never depend on fitting height")
      }
    }
    precondition(HUDIslandLayout.panelHeight(fittingHeight: 10_000, phase: .approval) == HUDIslandLayout.approvalMaxHeight,
                 "Approval expansion must stay bounded")
    precondition(HUDIslandLayout.panelHeight(fittingHeight: 150, phase: .approval) == 150,
                 "Approval may use the room it needs below the bound")

    // ---- Dot scope pump: same gated discipline as the cursor overlay ----
    precondition(DotScopePump.mode(visible: false, calm: false, reduceMotion: false) == .off,
                 "Hidden scope must never tick")
    precondition(DotScopePump.mode(visible: false, calm: true, reduceMotion: false) == .off,
                 "Hidden calm scope must never tick")
    precondition(DotScopePump.mode(visible: true, calm: false, reduceMotion: false) == .frames,
                 "Listening scope must tick per-frame while lively")
    precondition(DotScopePump.mode(visible: true, calm: true, reduceMotion: false) == .coarse,
                 "Working scope must settle to the coarse cadence")
    precondition(DotScopePump.mode(visible: true, calm: false, reduceMotion: true) == .coarse,
                 "Reduce motion must never get continuous animation")
    precondition(DotScopePump.frameInterval >= 1.0 / 30.0, "Scope frame interval must not exceed 30 Hz")
    precondition(DotScopePump.frameInterval < CursorPumpGate.coarseInterval,
                 "Lively ticks must be faster than the coarse cadence")

    // ---- Oscilloscope geometry: silence centers, loud swings the braid apart ----
    let (silentUpper, silentLower) = DotScopeTrace.traceRows(sample: 0, rows: DotScopeView.rows)
    precondition(silentUpper == 1 && silentLower == 1, "Silence must rest both traces on the center row")
    let (loudUpper, loudLower) = DotScopeTrace.traceRows(sample: 1, rows: DotScopeView.rows)
    precondition(loudUpper == 0 && loudLower == 2, "Full level must swing the traces to the outer rows")
    precondition(DotScopeTrace.intensity(row: 1, sample: 0, rows: 3) == 1,
                 "The center dot must be fully lit at silence")
    precondition(DotScopeTrace.intensity(row: 0, sample: 0, rows: 3) == 0,
                 "Outer dots must stay dim at silence")
    precondition(DotScopeTrace.intensity(row: 0, sample: 1, rows: 3) == 1,
                 "Outer dots must light at full level")
    precondition(DotScopeTrace.intensity(row: 1, sample: 1, rows: 3) == 0,
                 "The center dot must dim when the braid opens")

    // ---- audioLevel drives the trace: voice passes through, silence breathes ----
    for level in [0.2, 0.5, 0.8, 1.0] as [Float] {
      precondition(DotScopeTrace.nextSample(level: level, time: 1.0, calm: false) == level,
                   "Voice levels must reach the trace unchanged")
      precondition(DotScopeTrace.nextSample(level: level, time: 1.0, calm: true) == level,
                   "Calm mode must still pass voice levels through")
    }
    var previous: Float = 0
    for step in 0...20 {
      let level = Float(step) / 20
      let sample = DotScopeTrace.nextSample(level: level, time: 0.7, calm: false)
      precondition(sample >= previous, "Louder audio must never dim the trace")
      previous = sample
    }
    for tick in 0..<64 {
      let time = Double(tick) / 30
      let lively = DotScopeTrace.nextSample(level: 0.08, time: time, calm: false)
      let calm = DotScopeTrace.nextSample(level: 0.08, time: time, calm: true)
      precondition(lively >= 0.08 && lively <= 0.13 + 1e-6, "Idle breath must stay a subtle ripple")
      precondition(calm >= 0.08 && calm <= 0.10 + 1e-6, "Working breath must be calmer than listening")
      precondition(DotScopeTrace.nextSample(level: 0.08, time: time, calm: false, reduceMotion: true) == 0.08,
                   "Reduce motion must freeze the breath")
    }
    let ring = DotScopeHistory(capacity: DotScopeView.columns)
    for step in 0..<DotScopeView.columns {
      let level = Float(0.2 + 0.8 * Double(step) / Double(DotScopeView.columns - 1))
      ring.push(DotScopeTrace.nextSample(level: level, time: Double(step) / 30, calm: false))
    }
    precondition(ring.sample(back: 0) == 1.0, "Newest trace sample must be the newest audio level")
    precondition(ring.sample(back: DotScopeView.columns - 1) == 0.2,
                 "Oldest trace sample must scroll with the ring")

    // ---- The scope view itself: present, compact, fixed-size ----
    let scopeHost = NSHostingView(rootView: DotScopeView(level: 0.9))
    scopeHost.layoutSubtreeIfNeeded()
    precondition(scopeHost.fittingSize.width == DotScopeView.scopeSize.width,
                 "Scope must keep its compact fixed width")
    precondition(abs(scopeHost.fittingSize.height - DotScopeView.scopeSize.height) <= 0.5,
                 "Scope must keep its compact fixed height")
    let calmHost = NSHostingView(rootView: DotScopeView(level: 0.3, calm: true))
    calmHost.layoutSubtreeIfNeeded()
    precondition(calmHost.fittingSize == scopeHost.fittingSize,
                 "Calm and lively scopes must share one footprint")

    // ---- Springs: eased state transitions, reduce-motion fallback ----
    precondition(HUDPillMotion.springResponse == 0.30, "State morph must ride the 0.30 s spring")
    precondition(HUDPillMotion.springDamping == 0.80, "Spring must be eased, not bouncy")
    precondition(HUDPillMotion.reduceMotionDuration == 0.16, "Reduce motion must fade quickly instead of springing")
    precondition(HUDPillMotion.panelMorphDuration == HUDPillMotion.springResponse,
                 "Panel frame morph must match the content spring")

    // ---- Placement stays notch-aware at the fixed footprint ----
    let screen = NSRect(x: 0, y: 0, width: 1440, height: 900)
    let visible = NSRect(x: 0, y: 0, width: 1440, height: 875)
    let notched = HUDIslandLayout.frame(
      screenFrame: screen, visibleFrame: visible,
      safeAreaTop: 38, hasAuxiliaryAreas: false, panelHeight: HUDIslandLayout.restingHeight)
    precondition(notched.midX == screen.midX, "Notch island must stay centered on the full screen width")
    precondition(notched.maxY == screen.maxY - 38 - HUDIslandLayout.notchGap,
                 "Notch island must keep hanging 6pt below the notch")
    precondition(notched.width == HUDIslandLayout.panelWidth, "Notch placement must keep the fixed width")
    let plain = HUDIslandLayout.frame(
      screenFrame: screen, visibleFrame: visible,
      safeAreaTop: 0, hasAuxiliaryAreas: false, panelHeight: HUDIslandLayout.restingHeight)
    precondition(plain.maxY == visible.maxY - HUDIslandLayout.menuBarGap,
                 "Non-notch displays must keep the menu-bar gap")
    let aux = HUDIslandLayout.frame(
      screenFrame: screen, visibleFrame: visible,
      safeAreaTop: 0, hasAuxiliaryAreas: true, panelHeight: HUDIslandLayout.restingHeight)
    precondition(aux.maxY == screen.maxY - (screen.maxY - visible.maxY) - HUDIslandLayout.notchGap,
                 "Auxiliary-area notch must keep using the menu-bar height as notch depth")

    print("Pill responsive: fixed footprint, audio-driven dot scope, and notch-aware placement checks passed")
  }
}
