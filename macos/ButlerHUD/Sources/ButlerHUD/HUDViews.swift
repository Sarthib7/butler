import AppKit
import Combine
import QuartzCore
import SwiftUI

enum HUDIslandLayout {
  static let panelWidth: CGFloat = 260
  static let horizontalPadding: CGFloat = 12
  static let minHeight: CGFloat = 36
  static let maxHeight: CGFloat = 44
  static let approvalMaxHeight: CGFloat = 200
  static let notchGap: CGFloat = 6
  static let menuBarGap: CGFloat = 16

  /// One fixed footprint for every non-approval state: text length never sizes the pill.
  static let restingHeight: CGFloat = 44

  static func isNotched(safeAreaTop: CGFloat, hasAuxiliaryAreas: Bool) -> Bool {
    safeAreaTop > 0 || hasAuxiliaryAreas
  }

  static func clampedHeight(_ fittingHeight: CGFloat, approval: Bool = false) -> CGFloat {
    let cap = approval ? approvalMaxHeight : maxHeight
    return min(cap, max(minHeight, fittingHeight))
  }

  static func panelHeight(fittingHeight: CGFloat, phase: HUDPhase) -> CGFloat {
    phase == .approval ? clampedHeight(fittingHeight, approval: true) : restingHeight
  }

  static func frame(
    screenFrame: NSRect, visibleFrame: NSRect,
    safeAreaTop: CGFloat, hasAuxiliaryAreas: Bool, panelHeight: CGFloat
  ) -> NSRect {
    let x = screenFrame.midX - panelWidth / 2
    let y: CGFloat
    if isNotched(safeAreaTop: safeAreaTop, hasAuxiliaryAreas: hasAuxiliaryAreas) {
      let notchDepth = safeAreaTop > 0 ? safeAreaTop : max(0, screenFrame.maxY - visibleFrame.maxY)
      y = screenFrame.maxY - notchDepth - notchGap - panelHeight
    } else {
      y = visibleFrame.maxY - panelHeight - menuBarGap
    }
    return NSRect(x: x, y: y, width: panelWidth, height: panelHeight)
  }
}

enum HUDTranscriptTail {
  static let lineLimit = 1
  static let tailHeight: CGFloat = 12
  static let fontSize: CGFloat = 10

  static func tail(_ text: String, limit: Int = lineLimit) -> String {
    let lines = text.split(separator: "\n", omittingEmptySubsequences: false)
    guard lines.count > limit else { return text }
    return lines.suffix(limit).joined(separator: "\n")
  }
}

/// Spring vocabulary for pill state changes (Hex morphs in 0.30 s; reduce motion fades in 0.16 s).
enum HUDPillMotion {
  static let springResponse: Double = 0.30
  static let springDamping: Double = 0.80
  static let reduceMotionDuration: Double = 0.16

  static func phaseTransition(reduceMotion: Bool) -> Animation {
    reduceMotion
      ? .easeOut(duration: reduceMotionDuration)
      : .spring(response: springResponse, dampingFraction: springDamping)
  }

  static var panelMorphDuration: Double { springResponse }
  /// Slight overshoot reads as a spring without a physics solver.
  static var panelMorphCurve: CAMediaTimingFunction {
    CAMediaTimingFunction(controlPoints: 0.22, 1.15, 0.36, 1)
  }
}

/// Same gated-pump discipline as the cursor overlay: per-frame ticks only while the
/// scope is shown and lively, a coarse 250 ms cadence when calm or reduce-motion,
/// and nothing at all when hidden.
enum DotScopePump {
  static let frameInterval: TimeInterval = 1.0 / 30.0

  static func mode(visible: Bool, calm: Bool, reduceMotion: Bool) -> CursorPumpMode {
    CursorPumpGate.mode(visible: visible, animating: !calm, reduceMotion: reduceMotion)
  }
}

/// Pure oscilloscope geometry: silence rests at the center row, loud samples swing
/// the braided traces apart toward the edges.
enum DotScopeTrace {
  static func traceRows(sample: Float, rows: Int) -> (upper: Double, lower: Double) {
    let clamped = Double(max(0, min(1, sample)))
    let center = Double(rows - 1) / 2
    return (center - clamped * center, center + clamped * center)
  }

  static func intensity(row: Int, sample: Float, rows: Int) -> Double {
    let (upper, lower) = traceRows(sample: sample, rows: rows)
    let distance = min(abs(Double(row) - upper), abs(Double(row) - lower))
    return max(0, 1 - distance)
  }

  /// Sample pushed on every tick: voice levels pass straight through; near-silence
  /// gets a small breath so the trace stays alive without a microphone signal.
  static func nextSample(level: Float, time: TimeInterval, calm: Bool, reduceMotion: Bool = false) -> Float {
    let clamped = max(0, min(1, level))
    guard !reduceMotion, clamped < 0.15 else { return clamped }
    let amplitude: Float = calm ? 0.02 : 0.05
    let rate: Double = calm ? 1.6 : 3.2
    let breath = amplitude * Float(0.5 + 0.5 * sin(time * rate))
    return max(0, min(1, clamped + breath))
  }
}

final class DotScopeHistory {
  let capacity: Int
  private var values: [Float]
  private var head = 0
  private(set) var count = 0

  init(capacity: Int) {
    self.capacity = max(1, capacity)
    values = Array(repeating: 0, count: self.capacity)
  }

  func push(_ level: Float) {
    values[head] = max(0, min(1, level))
    head = (head + 1) % capacity
    if count < capacity { count += 1 }
  }

  func sample(back offset: Int) -> Float {
    guard offset >= 0, offset < count else { return 0 }
    return values[(head - 1 - offset + capacity * 2) % capacity]
  }
}

struct DotScopeView: View {
  let level: Float
  var calm: Bool = false
  @Environment(\.accessibilityReduceMotion) private var reduceMotion
  @State private var history = DotScopeHistory(capacity: Self.columns)

  static let columns = 20
  static let rows = 3
  static let spacing: CGFloat = 2.5
  static var scopeSize: CGSize {
    CGSize(width: CGFloat(columns) * spacing, height: CGFloat(rows) * spacing)
  }

  var body: some View {
    Group {
      if DotScopePump.mode(visible: true, calm: calm, reduceMotion: reduceMotion) == .frames {
        TimelineView(.animation(minimumInterval: DotScopePump.frameInterval, paused: false)) { timeline in
          scopeCanvas(timeline)
        }
      } else {
        TimelineView(.periodic(from: .now, by: CursorPumpGate.coarseInterval)) { timeline in
          scopeCanvas(timeline)
        }
      }
    }
    .frame(width: Self.scopeSize.width, height: Self.scopeSize.height)
    .onAppear {
      // Prewarm the whole trace so the first visible frame is already a waveform.
      for _ in 0..<Self.columns { history.push(level) }
    }
    .accessibilityHidden(true)
  }

  private func scopeCanvas(_ timeline: TimelineViewDefaultContext) -> some View {
    Canvas { context, _ in
      let time = timeline.date.timeIntervalSinceReferenceDate
      history.push(DotScopeTrace.nextSample(level: level, time: time, calm: calm, reduceMotion: reduceMotion))
      for column in 0..<Self.columns {
        let sample = history.sample(back: Self.columns - 1 - column)
        let headBoost = column == Self.columns - 1 ? 1.0 : 0.82
        for row in 0..<Self.rows {
          let intensity = DotScopeTrace.intensity(row: row, sample: sample, rows: Self.rows)
          let opacity = 0.10 + 0.90 * intensity * headBoost
          let radius = 0.6 + 0.55 * intensity
          let x = Self.spacing / 2 + CGFloat(column) * Self.spacing
          let y = Self.spacing / 2 + CGFloat(row) * Self.spacing
          let dot = CGRect(x: x - radius, y: y - radius, width: radius * 2, height: radius * 2)
          context.fill(Path(ellipseIn: dot), with: .color(ButlerGlass.cyan.opacity(opacity)))
        }
      }
    }
  }
}

private struct TranscriptTailView: View {
  let text: String

  var body: some View {
    ScrollViewReader { proxy in
      ScrollView(.vertical, showsIndicators: false) {
        Text(text.isEmpty ? "Listening…" : HUDTranscriptTail.tail(text))
          .font(.system(size: HUDTranscriptTail.fontSize, weight: .medium))
          .foregroundStyle(.white.opacity(0.92))
          .lineLimit(1)
          .truncationMode(.tail)
          .frame(maxWidth: .infinity, alignment: .leading)
          .id("transcript-tail")
      }
      .frame(height: HUDTranscriptTail.tailHeight)
      .onChange(of: text) { _, _ in proxy.scrollTo("transcript-tail", anchor: .bottom) }
      .onAppear { proxy.scrollTo("transcript-tail", anchor: .bottom) }
    }
    .help(text)
  }
}

struct HUDPillView: View {
  @Bindable var state: HUDState
  @Environment(\.accessibilityReduceMotion) private var reduceMotion

  private var takeOverButton: some View {
    Button {
      state.takeOver()
    } label: {
      Text("Take over · Esc")
        .font(.system(size: 10.5, weight: .medium))
        .padding(.horizontal, 8)
        .padding(.vertical, 2.5)
        .background(Color.white.opacity(0.08), in: Capsule())
        .overlay { Capsule().strokeBorder(Color.white.opacity(0.18), lineWidth: 0.75) }
        .contentShape(Capsule())
    }
    .buttonStyle(.plain)
    .help("Stop Butler immediately (Esc)")
  }

  var body: some View {
    let glassShape = state.phase == .approval
      ? AnyShape(RoundedRectangle(cornerRadius: 16, style: .continuous))
      : AnyShape(Capsule())

    VStack(alignment: .leading, spacing: 8) {
      switch state.phase {
      case .idle:
        EmptyView()

      case .listening, .working:
        let listening = state.phase == .listening
        VStack(alignment: .leading, spacing: 2) {
          HStack(spacing: 8) {
            DotScopeView(level: state.audioLevel, calm: !listening)
            if !listening {
              Text(state.currentActionLabel)
                .font(.system(size: 13, weight: .medium))
                .lineLimit(1)
                .truncationMode(.middle)
                .help(state.currentActionLabel)
            }
            Spacer(minLength: 0)
            if state.inConversation {
              Image(systemName: "mic.fill")
                .font(.system(size: 11, weight: .semibold))
                .foregroundStyle(ButlerGlass.cyan)
                .help("Keeps listening — press Esc or Fn + Command again to stop")
                .accessibilityLabel("Conversation keeps listening")
            }
            takeOverButton
          }
          if listening {
            TranscriptTailView(text: state.transcript)
          }
        }
        .frame(width: HUDIslandLayout.panelWidth - 2 * HUDIslandLayout.horizontalPadding, alignment: .leading)

      case .approval:
        if let approval = state.pendingApproval {
          let prefix = String(approval.digest.prefix(8))
          let typed = state.t3Confirmation.trimmingCharacters(in: .whitespacesAndNewlines)
          let canApprove = approval.tier != "T3" || (typed.count >= 8 && approval.digest.hasPrefix(typed))
          VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 5) {
              ButlerBowtieMark(width: 15)
              Text(approval.tier)
                .font(.system(size: 10, weight: .bold, design: .monospaced))
                .padding(.horizontal, 6)
                .padding(.vertical, 2)
                .background(approval.tier == "T3" ? ButlerGlass.rose.opacity(0.24) : ButlerGlass.amber.opacity(0.22), in: Capsule())
                .foregroundStyle(approval.tier == "T3" ? ButlerGlass.rose : ButlerGlass.amber)
              Text("Review action")
                .font(.system(size: 11.5, weight: .semibold))
                .foregroundStyle(.white.opacity(0.88))
              if state.inConversation {
                Image(systemName: "mic.fill")
                  .font(.system(size: 10, weight: .semibold))
                  .foregroundStyle(ButlerGlass.cyan)
                  .accessibilityLabel("Conversation keeps listening")
              }
              Spacer()
              takeOverButton
            }

            Text(approval.readback)
              .font(.system(size: 12, weight: .medium))
              .foregroundStyle(.white.opacity(0.92))
              .lineLimit(3)
              .help(approval.readback)

            if !state.approvalNotice.isEmpty {
              Text(state.approvalNotice)
                .font(.system(size: 11, weight: .medium))
                .foregroundStyle(ButlerGlass.amber)
                .lineLimit(2)
                .truncationMode(.tail)
                .frame(maxWidth: .infinity, alignment: .leading)
                .help(state.approvalNotice)
            }

            if approval.tier == "T3" {
              Text("Type \(prefix) to confirm this action.")
                .font(.system(size: 12, weight: .medium, design: .monospaced))
              TextField("Confirmation code", text: $state.t3Confirmation)
                .textFieldStyle(.roundedBorder)
                .font(.system(size: 11.5, design: .monospaced))
            } else if state.inConversation {
              Text("Say “approve” or “decline”.")
                .font(.system(size: 10.5, weight: .medium, design: .monospaced))
                .foregroundStyle(ButlerGlass.cyan.opacity(0.85))
            }

            HStack(spacing: 7) {
              Button("Approve") {
                state.decideApproval(approve: true)
              }
              .buttonStyle(.plain)
              .font(.system(size: 11.5, weight: .semibold))
              .foregroundStyle(Color(red: 0.04, green: 0.06, blue: 0.09))
              .padding(.horizontal, 11)
              .padding(.vertical, 4)
              .background(ButlerGlass.cyan, in: Capsule())
              .disabled(!canApprove)
              .opacity(canApprove ? 1 : 0.5)

              Button("Decline") {
                state.decideApproval(approve: false)
              }
              .buttonStyle(.plain)
              .font(.system(size: 11.5, weight: .medium))
              .foregroundStyle(.white.opacity(0.8))
              .padding(.horizontal, 10)
              .padding(.vertical, 4)
              .background(Color.white.opacity(0.09), in: Capsule())
            }
          }
          .frame(width: HUDIslandLayout.panelWidth - 2 * HUDIslandLayout.horizontalPadding, alignment: .leading)
        }

      case .done(let message):
        HStack(spacing: 8) {
          ButlerBowtieMark(width: 16)
          Circle()
            .fill(ButlerGlass.emerald)
            .frame(width: 6, height: 6)
          Text(message)
            .font(.system(size: 12.5, weight: .medium))
            .foregroundStyle(.white.opacity(0.95))
            .lineLimit(1)
            .truncationMode(.tail)
            .frame(maxWidth: .infinity, alignment: .leading)
            .help(message)
          Button {
            state.dismiss()
          } label: {
            Image(systemName: "xmark")
              .font(.system(size: 9.5, weight: .bold))
              .foregroundStyle(.white.opacity(0.5))
          }
          .buttonStyle(.plain)
          .accessibilityLabel("Dismiss")
        }

      case .error(let message):
        HStack(spacing: 8) {
          ButlerBowtieMark(width: 16)
          Circle()
            .fill(ButlerGlass.amber)
            .frame(width: 6, height: 6)
          Text(message)
            .font(.system(size: 12.5, weight: .medium))
            .foregroundStyle(.white.opacity(0.92))
            .lineLimit(1)
            .truncationMode(.tail)
            .help(message)
            .frame(maxWidth: .infinity, alignment: .leading)
          Button {
            state.dismiss()
          } label: {
            Image(systemName: "xmark")
              .font(.system(size: 9.5, weight: .bold))
              .foregroundStyle(.white.opacity(0.5))
          }
          .buttonStyle(.plain)
          .accessibilityLabel("Dismiss")
        }
      }
    }
    .padding(.horizontal, HUDIslandLayout.horizontalPadding)
    .padding(.vertical, state.phase == .approval ? 14 : 4)
    .frame(width: HUDIslandLayout.panelWidth, height: state.phase == .approval ? nil : HUDIslandLayout.restingHeight)
    .background {
      glassShape
        .fill(
          LinearGradient(
            colors: [
              Color(red: 0.115, green: 0.122, blue: 0.145).opacity(0.72),
              Color(red: 0.048, green: 0.052, blue: 0.068).opacity(0.78),
            ],
            startPoint: .top,
            endPoint: .bottom
          )
        )
        .overlay {
          glassShape.stroke(
            LinearGradient(
              colors: [state.phase == .listening ? ButlerGlass.cyan.opacity(0.62) : .white.opacity(0.22), .white.opacity(0.09)],
              startPoint: .top,
              endPoint: .bottom
            ),
            lineWidth: 1
          )
        }
        .shadow(color: .black.opacity(0.5), radius: 14, y: 6)
    }
    .environment(\.colorScheme, .dark)
    .animation(HUDPillMotion.phaseTransition(reduceMotion: reduceMotion), value: state.phase)
  }
}

@MainActor
final class HUDPanelController {
  private let state: HUDState
  private let panel: NSPanel
  private let hostingView: NSHostingView<HUDPillView>

  init(state: HUDState) {
    self.state = state
    hostingView = NSHostingView(rootView: HUDPillView(state: state))
    panel = NSPanel(
      contentRect: NSRect(x: 0, y: 0, width: HUDIslandLayout.panelWidth, height: HUDIslandLayout.minHeight),
      styleMask: [.borderless, .nonactivatingPanel],
      backing: .buffered,
      defer: false
    )
    panel.isOpaque = false
    panel.backgroundColor = .clear
    panel.hasShadow = false
    panel.level = .floating
    panel.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .transient]
    panel.isMovableByWindowBackground = true
    panel.contentView = hostingView
  }

  func setVisible(_ visible: Bool) {
    if visible {
      let height = HUDIslandLayout.panelHeight(fittingHeight: hostingView.fittingSize.height, phase: state.phase)
      reposition(size: NSSize(width: HUDIslandLayout.panelWidth, height: height))
      if !panel.isVisible { panel.orderFrontRegardless() }
    } else if panel.isVisible {
      panel.orderOut(nil)
    }
  }

  private func reposition(size: NSSize) {
    let mouse = NSEvent.mouseLocation
    let screen = NSScreen.screens.first(where: { NSMouseInRect(mouse, $0.frame, false) }) ?? NSScreen.main
    let screenFrame = screen?.frame ?? NSRect(x: 0, y: 0, width: 1440, height: 900)
    let frame = HUDIslandLayout.frame(
      screenFrame: screenFrame,
      visibleFrame: screen?.visibleFrame ?? screenFrame,
      safeAreaTop: screen?.safeAreaInsets.top ?? 0,
      hasAuxiliaryAreas: screen?.auxiliaryTopLeftArea != nil || screen?.auxiliaryTopRightArea != nil,
      panelHeight: size.height
    )
    if panel.frame != frame {
      if panel.isVisible {
        let reduceMotion = NSWorkspace.shared.accessibilityDisplayShouldReduceMotion
        NSAnimationContext.runAnimationGroup { context in
          context.duration = reduceMotion ? HUDPillMotion.reduceMotionDuration : HUDPillMotion.panelMorphDuration
          context.timingFunction = reduceMotion
            ? CAMediaTimingFunction(name: .easeOut)
            : HUDPillMotion.panelMorphCurve
          panel.animator().setFrame(frame, display: true)
        }
      } else {
        panel.setFrame(frame, display: true)
      }
    }
  }
}

enum EdgeGlowMode: Hashable {
  case off
  case listening
  case working
  case approval
}

@MainActor
final class EdgeGlowLayerView: NSView {
  private let glow = CALayer()
  private let breathing = CALayer()
  private let edges = (0..<4).map { _ in CAGradientLayer() }
  private let border = CAShapeLayer()
  private var mode: EdgeGlowMode = .off
  private static let transitionDuration = 0.25

  override init(frame: NSRect) {
    super.init(frame: frame)
    let root = CALayer()
    layer = root
    wantsLayer = true
    glow.opacity = 0
    root.addSublayer(glow)
    glow.addSublayer(breathing)

    let directions: [(CGPoint, CGPoint)] = [
      (CGPoint(x: 0.5, y: 1), CGPoint(x: 0.5, y: 0)),
      (CGPoint(x: 0.5, y: 0), CGPoint(x: 0.5, y: 1)),
      (CGPoint(x: 0, y: 0.5), CGPoint(x: 1, y: 0.5)),
      (CGPoint(x: 1, y: 0.5), CGPoint(x: 0, y: 0.5)),
    ]
    for (edge, (start, end)) in zip(edges, directions) {
      edge.startPoint = start
      edge.endPoint = end
      edge.locations = [0, 0.45, 1]
      breathing.addSublayer(edge)
    }
    border.fillColor = nil
    border.lineWidth = 2
    border.cornerRadius = 12
    border.shadowRadius = 10
    border.shadowOpacity = 0.75
    border.shadowOffset = .zero
    breathing.addSublayer(border)
  }

  required init?(coder: NSCoder) { nil }

  override func layout() {
    super.layout()
    let width = bounds.width
    let height = bounds.height
    let depth: CGFloat = 44
    CATransaction.begin()
    CATransaction.setDisableActions(true)
    glow.frame = bounds
    breathing.frame = glow.bounds
    edges[0].frame = CGRect(x: 0, y: height - depth, width: width, height: depth)
    edges[1].frame = CGRect(x: 0, y: 0, width: width, height: depth)
    edges[2].frame = CGRect(x: 0, y: 0, width: depth, height: height)
    edges[3].frame = CGRect(x: width - depth, y: 0, width: depth, height: height)
    border.frame = breathing.bounds
    let path = CGPath(roundedRect: border.bounds.insetBy(dx: 1, dy: 1), cornerWidth: 12, cornerHeight: 12, transform: nil)
    border.path = path
    border.shadowPath = path.copy(strokingWithWidth: border.lineWidth, lineCap: .round, lineJoin: .round, miterLimit: 0)
    CATransaction.commit()
  }

  func setMode(_ mode: EdgeGlowMode) {
    guard mode != self.mode else { return }
    self.mode = mode
    CATransaction.begin()
    CATransaction.setDisableActions(true)
    if mode != .off {
      let palette = Self.palette(for: mode).map { r, g, b in
        CGColor(red: r, green: g, blue: b, alpha: 1)
      }
      for (edge, color) in zip(edges, palette) {
        let stops = [0.38, 0.12, 0.0].compactMap { color.copy(alpha: $0) }
        animate(edge, key: "colors", to: stops)
      }
      animate(border, key: "strokeColor", to: palette[0])
      animate(border, key: "shadowColor", to: palette[0])
      if breathing.animation(forKey: "breathing") == nil {
        let breath = CABasicAnimation(keyPath: "opacity")
        breath.fromValue = 0.65
        breath.toValue = 1.0
        breath.duration = 1.6
        breath.autoreverses = true
        breath.repeatCount = .infinity
        breath.timingFunction = CAMediaTimingFunction(name: .easeInEaseOut)
        breathing.add(breath, forKey: "breathing")
      }
    }
    animate(glow, key: "opacity", to: mode == .off ? 0.0 : 1.0)
    CATransaction.commit()
  }

  func stopBreathing() {
    breathing.removeAnimation(forKey: "breathing")
  }

  private func animate(_ layer: CALayer, key: String, to value: Any) {
    let current = layer.presentation()?.value(forKeyPath: key) ?? layer.value(forKeyPath: key)
    layer.setValue(value, forKeyPath: key)
    if let current {
      let animation = CABasicAnimation(keyPath: key)
      animation.fromValue = current
      animation.toValue = value
      animation.duration = Self.transitionDuration
      animation.timingFunction = CAMediaTimingFunction(name: .easeInEaseOut)
      layer.add(animation, forKey: key)
    }
  }

  private static func palette(for mode: EdgeGlowMode) -> [(CGFloat, CGFloat, CGFloat)] {
    switch mode {
    case .off: return []
    case .listening: return [(0.2, 0.94, 1), (0.26, 0.56, 1), (0.2, 0.56, 1), (0.60, 0.43, 1)]
    case .working: return [(0.24, 0.92, 1), (0.66, 0.32, 1), (0.53, 0.25, 1), (1, 0.24, 0.70)]
    case .approval: return [(1, 0.64, 0.25), (1, 0.45, 0.32), (1, 0.62, 0.22), (1, 0.82, 0.32)]
    }
  }
}

@MainActor
final class EdgeGlowController {
  private var overlays: [(panel: NSPanel, view: EdgeGlowLayerView)] = []
  private var screenFrames: [NSRect] = []
  private var currentMode: EdgeGlowMode = .off
  private var hideTask: Task<Void, Never>?
  private var screenObserver: AnyCancellable?

  init() {
    screenObserver = NotificationCenter.default.publisher(for: NSApplication.didChangeScreenParametersNotification)
      .receive(on: RunLoop.main)
      .sink { [weak self] _ in
        guard let self else { return }
        self.update(mode: self.currentMode)
      }
  }

  func update(mode: EdgeGlowMode) {
    if mode == .off {
      guard currentMode != .off else { return }
      currentMode = .off
      for overlay in overlays { overlay.view.setMode(.off) }
      hideTask = Task { [weak self] in
        try? await Task.sleep(for: .milliseconds(250))
        guard !Task.isCancelled, let self else { return }
        for overlay in self.overlays {
          overlay.panel.orderOut(nil)
          overlay.view.stopBreathing()
        }
      }
      return
    }

    hideTask?.cancel()
    let frames = NSScreen.screens.map(\.frame).sorted {
      ($0.minX, $0.minY, $0.width, $0.height) < ($1.minX, $1.minY, $1.width, $1.height)
    }
    if frames != screenFrames {
      rebuildPanels(frames: frames)
    }
    currentMode = mode
    for (panel, view) in overlays {
      if !panel.isVisible {
        panel.orderFrontRegardless()
      }
      view.setMode(mode)
    }
  }

  private func rebuildPanels(frames: [NSRect]) {
    for overlay in overlays {
      overlay.panel.orderOut(nil)
    }
    screenFrames = frames
    overlays = frames.map { frame in
      let glow = EdgeGlowLayerView(frame: NSRect(origin: .zero, size: frame.size))
      let panel = NSPanel(
        contentRect: frame,
        styleMask: [.borderless, .nonactivatingPanel],
        backing: .buffered,
        defer: false
      )
      panel.isOpaque = false
      panel.backgroundColor = .clear
      panel.hasShadow = false
      panel.ignoresMouseEvents = true
      panel.level = NSWindow.Level(rawValue: NSWindow.Level.screenSaver.rawValue - 1)
      panel.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .transient, .ignoresCycle]
      panel.contentView = glow
      return (panel, glow)
    }
  }
}
