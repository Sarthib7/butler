import AppKit
import Combine
import QuartzCore
import SwiftUI

struct AudioBarsView: View {
  let level: Float
  private let weights: [CGFloat] = [0.38, 0.72, 0.91, 1.0, 0.82, 0.65, 0.43]

  var body: some View {
    HStack(spacing: 3) {
      ForEach(weights.indices, id: \.self) { idx in
        let height = max(3, min(18, CGFloat(level) * 22 * weights[idx]))
        Capsule()
          .fill(
            LinearGradient(
              colors: [Color.cyan, Color(red: 0.65, green: 0.35, blue: 1.0)],
              startPoint: .bottom,
              endPoint: .top
            )
          )
          .frame(width: 3, height: height)
          .shadow(color: Color.cyan.opacity(0.65), radius: 3)
          .animation(.spring(response: 0.18, dampingFraction: 0.68), value: level)
      }
    }
    .frame(height: 18)
    .accessibilityHidden(true)
  }
}

private struct OrbitalSpinner: View {
  @State private var angle = 0.0

  var body: some View {
    Circle()
      .strokeBorder(Color.cyan.opacity(0.2), lineWidth: 1)
      .overlay {
        Circle()
          .trim(from: 0, to: 0.33)
          .stroke(Color.cyan, style: StrokeStyle(lineWidth: 1.6, lineCap: .round))
          .shadow(color: .cyan.opacity(0.7), radius: 2)
          .rotationEffect(.degrees(angle))
      }
      .frame(width: 12, height: 12)
      .accessibilityHidden(true)
      .onAppear {
        withAnimation(.linear(duration: 0.9).repeatForever(autoreverses: false)) { angle = 360 }
      }
  }
}

struct HUDPillView: View {
  @Bindable var state: HUDState

  var body: some View {
    let glassShape = state.phase == .approval
      ? AnyShape(RoundedRectangle(cornerRadius: 20, style: .continuous))
      : AnyShape(Capsule())
    VStack(alignment: .leading, spacing: 10) {
      switch state.phase {
      case .idle:
        EmptyView()

      case .listening:
        HStack(spacing: 12) {
          Circle()
            .fill(Color.cyan)
            .frame(width: 8, height: 8)
            .shadow(color: Color.cyan.opacity(0.95), radius: 6)
          AudioBarsView(level: state.audioLevel)
          Text(state.transcript.isEmpty ? "Listening…" : state.transcript)
            .font(.system(size: 13.5, weight: .medium))
            .foregroundStyle(state.transcript.isEmpty ? Color.white.opacity(0.62) : Color.white)
            .lineLimit(1)
            .truncationMode(.head)
            .frame(width: 280, alignment: .leading)
          Button("End") {
            state.endConversation()
          }
          .buttonStyle(.borderedProminent)
          .buttonBorderShape(.capsule)
          .tint(Color.white.opacity(0.16))
          .controlSize(.small)
        }

      case .working:
        HStack(spacing: 10) {
          OrbitalSpinner()
          Text(state.currentActionLabel)
            .font(.system(size: 13, weight: .medium))
            .foregroundStyle(Color.white)
            .lineLimit(1)
            .truncationMode(.tail)
            .frame(width: 180, alignment: .leading)
          Button("Take over · Esc") {
            state.takeOver()
          }
          .buttonStyle(.borderedProminent)
          .buttonBorderShape(.capsule)
          .tint(Color(red: 0.94, green: 0.28, blue: 0.59).opacity(0.39))
          .controlSize(.small)
          .help("Stop Butler immediately (Esc)")
        }

      case .approval:
        if let approval = state.pendingApproval {
          VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 8) {
              Text(approval.tier)
                .font(.system(size: 10.5, weight: .bold, design: .monospaced))
                .padding(.horizontal, 7)
                .padding(.vertical, 2)
                .background(approval.tier == "T3"
                  ? Color(red: 0.8, green: 0.18, blue: 0.27)
                  : Color(red: 0.66, green: 0.36, blue: 0.04))
                .foregroundStyle(.white)
                .clipShape(Capsule())
              Text("Approval required")
                .font(.system(size: 12, weight: .semibold))
                .foregroundStyle(.white.opacity(0.88))
              Spacer()
              Button("Take over") {
                state.takeOver()
              }
              .buttonStyle(.plain)
              .font(.system(size: 11, weight: .medium))
              .foregroundStyle(.white.opacity(0.6))
            }

            Text(approval.readback)
              .font(.system(size: 13, weight: .medium))
              .foregroundStyle(.white)
              .lineLimit(3)
              .help(approval.readback)

            if approval.tier == "T3" {
              let prefix = String(approval.digest.prefix(8))
              TextField("Type \(prefix) to confirm T3", text: $state.t3Confirmation)
                .textFieldStyle(.roundedBorder)
                .font(.system(size: 12, design: .monospaced))
            } else if state.inConversation {
              Text("Say “approve” or “decline”.")
                .font(.system(size: 11, weight: .medium, design: .monospaced))
                .foregroundStyle(Color.cyan.opacity(0.9))
            }

            HStack(spacing: 8) {
              Button("Approve") {
                state.decideApproval(approve: true)
              }
              .buttonStyle(.borderedProminent)
              .buttonBorderShape(.capsule)
              .tint(.cyan)
              .controlSize(.small)

              Button("Decline") {
                state.decideApproval(approve: false)
              }
              .buttonStyle(.bordered)
              .buttonBorderShape(.capsule)
              .controlSize(.small)
            }
          }
          .frame(width: 400, alignment: .leading)
        }

      case .done(let message):
        HStack(spacing: 10) {
          Image(systemName: "checkmark.circle.fill")
            .foregroundStyle(
              LinearGradient(colors: [Color(red: 0.3, green: 1.0, blue: 0.65), .cyan], startPoint: .topLeading, endPoint: .bottomTrailing)
            )
          Text(message)
            .font(.system(size: 13, weight: .medium))
            .foregroundStyle(.white)
            .lineLimit(1)
            .frame(maxWidth: 280, alignment: .leading)
          Button {
            state.dismiss()
          } label: {
            Image(systemName: "xmark")
              .font(.system(size: 10, weight: .bold))
              .foregroundStyle(.white.opacity(0.6))
          }
          .buttonStyle(.plain)
          .accessibilityLabel("Dismiss")
        }

      case .error(let message):
        HStack(spacing: 10) {
          Image(systemName: "exclamationmark.triangle.fill")
            .foregroundStyle(.orange)
          Text(message)
            .font(.system(size: 12.5, weight: .medium))
            .foregroundStyle(.white)
            .lineLimit(3)
            .frame(maxWidth: 380, alignment: .leading)
          Button {
            state.dismiss()
          } label: {
            Image(systemName: "xmark")
              .font(.system(size: 10, weight: .bold))
              .foregroundStyle(.white.opacity(0.6))
          }
          .buttonStyle(.plain)
          .accessibilityLabel("Dismiss")
        }
      }
    }
    .padding(.horizontal, 15)
    .padding(.vertical, state.phase == .approval ? 14 : 9)
    .background {
      glassShape
        .fill(.ultraThinMaterial)
        .overlay {
          glassShape.fill(Color(red: 0.05, green: 0.06, blue: 0.10).opacity(0.88))
        }
        .overlay {
          glassShape.stroke(
            LinearGradient(colors: [.white.opacity(0.32), .white.opacity(0.06), .cyan.opacity(0.11)],
              startPoint: .top, endPoint: .bottom),
            lineWidth: 1
          )
        }
        .shadow(color: .black.opacity(0.55), radius: 12, y: 5)
    }
    .environment(\.colorScheme, .dark)
    .fixedSize()
  }
}

@MainActor
final class CursorReticleNSView: NSView {
  private let outer = CAShapeLayer()
  private let inner = CAShapeLayer()
  private let ripple = CAShapeLayer()
  private let chip = CALayer()
  private let text = CATextLayer()
  private let font = NSFont.monospacedSystemFont(ofSize: 9.5, weight: .bold)
  private let cyan = NSColor(srgbRed: 0.36, green: 0.96, blue: 1, alpha: 1).cgColor
  private(set) var statusTag = ""

  override init(frame: NSRect) {
    super.init(frame: frame)
    let root = CALayer()
    layer = root
    wantsLayer = true

    configureRing(outer, size: 28, color: cyan, width: 1.6)
    outer.lineDashPattern = [5, 3]
    outer.shadowColor = cyan
    outer.shadowRadius = 3
    outer.shadowOpacity = 0.8
    root.addSublayer(outer)

    configureRing(inner, size: 18, color: NSColor(srgbRed: 0.82, green: 0.32, blue: 1, alpha: 1).cgColor, width: 1)
    inner.lineDashPattern = [1, 2]
    root.addSublayer(inner)

    let ticks = CAShapeLayer()
    let marks = CGMutablePath()
    for (start, end) in [
      (CGPoint(x: 16, y: 28), CGPoint(x: 16, y: 31)),
      (CGPoint(x: 16, y: 5), CGPoint(x: 16, y: 8)),
      (CGPoint(x: 3, y: 18), CGPoint(x: 6, y: 18)),
      (CGPoint(x: 26, y: 18), CGPoint(x: 29, y: 18)),
    ] {
      marks.move(to: start)
      marks.addLine(to: end)
    }
    ticks.path = marks
    ticks.strokeColor = cyan.copy(alpha: 0.68)
    ticks.lineCap = .round
    root.addSublayer(ticks)

    let dot = CALayer()
    dot.frame = CGRect(x: 14, y: 16, width: 4, height: 4)
    dot.cornerRadius = 2
    dot.backgroundColor = cyan
    dot.shadowColor = cyan
    dot.shadowRadius = 4
    dot.shadowOpacity = 1
    dot.shadowOffset = .zero
    root.addSublayer(dot)

    configureRing(ripple, size: 24, color: cyan, width: 1)
    ripple.opacity = 0
    root.addSublayer(ripple)

    chip.backgroundColor = NSColor(srgbRed: 0.05, green: 0.06, blue: 0.10, alpha: 0.93).cgColor
    chip.borderColor = cyan.copy(alpha: 0.64)
    chip.borderWidth = 0.8
    chip.cornerRadius = 9
    root.addSublayer(chip)
    text.alignmentMode = .center
    text.truncationMode = .end
    chip.addSublayer(text)
  }

  required init?(coder: NSCoder) { nil }

  override func viewDidChangeBackingProperties() {
    super.viewDidChangeBackingProperties()
    text.contentsScale = window?.backingScaleFactor ?? 1
  }

  func setTag(_ tag: String) -> NSSize {
    statusTag = tag
    let label = NSAttributedString(string: tag, attributes: [
      .font: font, .foregroundColor: NSColor.white, .kern: 0.8,
    ])
    let size = label.size()
    let width = min(86, ceil(size.width) + 14)
    CATransaction.begin()
    CATransaction.setDisableActions(true)
    text.contentsScale = window?.backingScaleFactor ?? 1
    chip.frame = CGRect(x: 37, y: 9, width: width, height: 18)
    text.frame = CGRect(x: 7, y: (18 - ceil(size.height)) / 2, width: width - 14, height: ceil(size.height))
    text.string = label
    CATransaction.commit()

    let scale = CABasicAnimation(keyPath: "transform.scale")
    scale.fromValue = 0.65
    scale.toValue = 1.35
    let opacity = CABasicAnimation(keyPath: "opacity")
    opacity.fromValue = 0.8
    opacity.toValue = 0
    scale.duration = 0.45
    opacity.duration = scale.duration
    let pulse = CAAnimationGroup()
    pulse.animations = [scale, opacity]
    pulse.duration = scale.duration
    pulse.timingFunction = CAMediaTimingFunction(name: .easeOut)
    ripple.add(pulse, forKey: "tag")
    return NSSize(width: 37 + width + 4, height: 36)
  }

  func setSpinning(_ spinning: Bool) {
    if spinning {
      spin(outer, angle: -2 * .pi, duration: 2.4)
      spin(inner, angle: 2 * .pi, duration: 1.8)
    } else {
      outer.removeAnimation(forKey: "spin")
      inner.removeAnimation(forKey: "spin")
    }
  }

  private func configureRing(_ ring: CAShapeLayer, size: CGFloat, color: CGColor, width: CGFloat) {
    ring.bounds = CGRect(x: 0, y: 0, width: size, height: size)
    ring.position = CGPoint(x: 16, y: 18)
    ring.path = CGPath(ellipseIn: ring.bounds.insetBy(dx: width / 2, dy: width / 2), transform: nil)
    ring.strokeColor = color
    ring.fillColor = nil
    ring.lineWidth = width
    ring.lineCap = .round
    ring.shadowOffset = .zero
  }

  private func spin(_ ring: CAShapeLayer, angle: Double, duration: Double) {
    let rotation = CABasicAnimation(keyPath: "transform.rotation.z")
    rotation.fromValue = 0
    rotation.toValue = angle
    rotation.duration = duration
    rotation.repeatCount = .infinity
    ring.add(rotation, forKey: "spin")
  }
}

@MainActor
final class HUDPanelController {
  private let panel: NSPanel
  private let hostingView: NSHostingView<HUDPillView>

  init(state: HUDState) {
    hostingView = NSHostingView(rootView: HUDPillView(state: state))
    panel = NSPanel(
      contentRect: NSRect(x: 0, y: 0, width: 420, height: 64),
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
      let fitting = hostingView.fittingSize
      let size = NSSize(width: max(240, fitting.width), height: max(48, fitting.height))
      if !panel.isVisible || panel.frame.size != size { reposition(size: size) }
      if !panel.isVisible { panel.orderFrontRegardless() }
    } else if panel.isVisible {
      panel.orderOut(nil)
    }
  }

  private func reposition(size: NSSize) {
    let mouse = NSEvent.mouseLocation
    let screen = NSScreen.screens.first(where: { NSMouseInRect(mouse, $0.frame, false) }) ?? NSScreen.main
    let visibleFrame = screen?.visibleFrame ?? NSRect(x: 0, y: 0, width: 1440, height: 900)
    let x = visibleFrame.midX - size.width / 2
    let y = visibleFrame.minY + 28
    let frame = NSRect(origin: NSPoint(x: x, y: y), size: size)
    if panel.frame != frame { panel.setFrame(frame, display: true) }
  }
}

@MainActor
final class CursorBadgeController {
  private let panel: NSPanel
  private let reticle = CursorReticleNSView(frame: .zero)
  private var followTimer: Timer?
  private var panelSize = NSSize(width: 80, height: 36)

  init() {
    panel = NSPanel(
      contentRect: NSRect(origin: .zero, size: panelSize),
      styleMask: [.borderless, .nonactivatingPanel],
      backing: .buffered,
      defer: false
    )
    panel.isOpaque = false
    panel.backgroundColor = .clear
    panel.hasShadow = false
    panel.ignoresMouseEvents = true
    panel.level = .screenSaver
    panel.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .transient]
    panel.contentView = reticle
  }

  func update(visible: Bool, label: String) {
    if visible && !label.isEmpty {
      if reticle.statusTag != label {
        panelSize = reticle.setTag(label)
        panel.setContentSize(panelSize)
        updatePosition()
      }
      if followTimer == nil {
        updatePosition()
        reticle.setSpinning(true)
        panel.orderFrontRegardless()
        let timer = Timer(timeInterval: 1.0 / 120.0, repeats: true) { [weak self] _ in
          MainActor.assumeIsolated {
            self?.updatePosition()
          }
        }
        RunLoop.main.add(timer, forMode: .common)
        followTimer = timer
      }
    } else if followTimer != nil {
      followTimer?.invalidate()
      followTimer = nil
      reticle.setSpinning(false)
      panel.orderOut(nil)
    }
  }

  private func updatePosition() {
    let mouse = NSEvent.mouseLocation
    panel.setFrameOrigin(NSPoint(x: mouse.x - 16, y: mouse.y - panelSize.height / 2))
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
