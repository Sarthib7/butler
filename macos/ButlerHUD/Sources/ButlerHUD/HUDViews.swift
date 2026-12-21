import AppKit
import Combine
import QuartzCore
import SwiftUI

struct AudioBarsView: View {
  let level: Float
  private let weights: [CGFloat] = [0.45, 0.82, 1.0, 0.78, 0.48]

  var body: some View {
    HStack(spacing: 2.5) {
      ForEach(weights.indices, id: \.self) { idx in
        let height = max(3, min(13, CGFloat(level) * 16 * weights[idx]))
        Capsule()
          .fill(idx == 2 ? ButlerGlass.cyan : Color.white.opacity(0.85))
          .frame(width: 2.2, height: height)
          .animation(.spring(response: 0.16, dampingFraction: 0.72), value: level)
      }
    }
    .frame(height: 13)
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
      ? AnyShape(RoundedRectangle(cornerRadius: 16, style: .continuous))
      : AnyShape(Capsule())

    VStack(alignment: .leading, spacing: 8) {
      switch state.phase {
      case .idle:
        EmptyView()

      case .listening:
        HStack(spacing: 9) {
          ButlerBowtieMark(width: 17)
          AudioBarsView(level: state.audioLevel)
          Text(state.transcript.isEmpty ? "Listening…" : state.transcript)
            .font(.system(size: 12.5, weight: .medium))
            .foregroundStyle(state.transcript.isEmpty ? Color.white.opacity(0.55) : Color.white.opacity(0.95))
            .lineLimit(1)
            .truncationMode(.head)
            .frame(width: 200, alignment: .leading)
          Button("End") {
            state.endConversation()
          }
          .buttonStyle(.plain)
          .font(.system(size: 11, weight: .medium))
          .foregroundStyle(Color.white.opacity(0.75))
          .padding(.horizontal, 8)
          .padding(.vertical, 3)
          .background(Color.white.opacity(0.09), in: Capsule())
        }

      case .working:
        HStack(spacing: 9) {
          ButlerBowtieMark(width: 17)
          OrbitalSpinner()
          Text(state.currentActionLabel)
            .font(.system(size: 12.5, weight: .medium))
            .foregroundStyle(Color.white.opacity(0.95))
            .lineLimit(1)
            .truncationMode(.tail)
            .frame(width: 150, alignment: .leading)
          Button("Stop · Esc") {
            state.takeOver()
          }
          .buttonStyle(.plain)
          .font(.system(size: 11, weight: .medium))
          .foregroundStyle(ButlerGlass.rose)
          .padding(.horizontal, 8)
          .padding(.vertical, 3)
          .background(ButlerGlass.rose.opacity(0.14), in: Capsule())
          .overlay { Capsule().strokeBorder(ButlerGlass.rose.opacity(0.32), lineWidth: 0.75) }
          .help("Stop Butler immediately (Esc)")
        }

      case .approval:
        if let approval = state.pendingApproval {
          VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 7) {
              ButlerBowtieMark(width: 15)
              Text(approval.tier)
                .font(.system(size: 10, weight: .bold, design: .monospaced))
                .padding(.horizontal, 6)
                .padding(.vertical, 2)
                .background(approval.tier == "T3" ? ButlerGlass.rose.opacity(0.24) : ButlerGlass.amber.opacity(0.22), in: Capsule())
                .foregroundStyle(approval.tier == "T3" ? ButlerGlass.rose : ButlerGlass.amber)
              Text("Approve action")
                .font(.system(size: 11.5, weight: .semibold))
                .foregroundStyle(.white.opacity(0.88))
              Spacer()
              Button("Esc") {
                state.takeOver()
              }
              .buttonStyle(.plain)
              .font(.system(size: 10.5, weight: .medium, design: .monospaced))
              .foregroundStyle(.white.opacity(0.5))
            }

            Text(approval.readback)
              .font(.system(size: 12, weight: .medium))
              .foregroundStyle(.white.opacity(0.92))
              .lineLimit(3)
              .help(approval.readback)

            if approval.tier == "T3" {
              let prefix = String(approval.digest.prefix(8))
              TextField("Type \(prefix) to confirm", text: $state.t3Confirmation)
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
          .frame(width: 316, alignment: .leading)
        }

      case .done(let message):
        HStack(spacing: 8) {
          ButlerBowtieMark(width: 16)
          Circle()
            .fill(ButlerGlass.emerald)
            .frame(width: 6, height: 6)
          Text(message)
            .font(.system(size: 14, weight: .medium))
            .foregroundStyle(.white.opacity(0.95))
            .lineLimit(3)
            .frame(maxWidth: 560, alignment: .leading)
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
            .font(.system(size: 14, weight: .medium))
            .foregroundStyle(.white.opacity(0.92))
            .lineLimit(3)
            .frame(maxWidth: 560, alignment: .leading)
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
    .padding(.horizontal, 12)
    .padding(.vertical, state.phase == .approval ? 12 : 7)
    .background {
      glassShape
        .fill(
          LinearGradient(
            colors: [
              Color(red: 0.115, green: 0.122, blue: 0.145).opacity(0.95),
              Color(red: 0.048, green: 0.052, blue: 0.068).opacity(0.97),
            ],
            startPoint: .top,
            endPoint: .bottom
          )
        )
        .overlay {
          glassShape.stroke(
            LinearGradient(
              colors: [.white.opacity(0.22), .white.opacity(0.05)],
              startPoint: .top,
              endPoint: .bottom
            ),
            lineWidth: 1
          )
        }
        .shadow(color: .black.opacity(0.5), radius: 14, y: 6)
    }
    .environment(\.colorScheme, .dark)
    .fixedSize()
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
    let y = visibleFrame.maxY - size.height - 16
    let frame = NSRect(origin: NSPoint(x: x, y: y), size: size)
    if panel.frame != frame { panel.setFrame(frame, display: true) }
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
