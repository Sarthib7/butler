import AppKit
import Combine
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
            .frame(maxWidth: 280, alignment: .leading)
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
            .frame(maxWidth: 180, alignment: .leading)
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
final class CursorBadgeModel: ObservableObject {
  @Published var tag = "ACTIVE"
  @Published var pulseId = 0
}

struct CyberpunkCursorReticleView: View {
  @ObservedObject var model: CursorBadgeModel
  @State private var outerSpin = 0.0
  @State private var innerSpin = 0.0

  var body: some View {
    HStack(spacing: 5) {
      ZStack {
        Circle()
          .stroke(
            AngularGradient(
              colors: [.cyan, Color(red: 0.68, green: 0.30, blue: 1.0), .cyan],
              center: .center
            ),
            style: StrokeStyle(lineWidth: 1.5, lineCap: .round, dash: [5, 3])
          )
          .frame(width: 28, height: 28)
          .rotationEffect(.degrees(outerSpin))
          .shadow(color: .cyan.opacity(0.72), radius: 3)

        Circle()
          .stroke(
            AngularGradient(colors: [.pink, .cyan, .pink], center: .center),
            style: StrokeStyle(lineWidth: 1, lineCap: .round, dash: [1, 2])
          )
          .frame(width: 19, height: 19)
          .rotationEffect(.degrees(innerSpin))

        ForEach(0..<4) { tick in
          Capsule()
            .fill(.cyan.opacity(0.78))
            .frame(width: 1, height: 3)
            .offset(y: -11.5)
            .rotationEffect(.degrees(Double(tick) * 90))
        }

        Circle()
          .fill(.cyan)
          .frame(width: 3.5, height: 3.5)
          .shadow(color: .cyan, radius: 4)

        Circle()
          .strokeBorder(.cyan, lineWidth: 1)
          .frame(width: 24, height: 24)
          .keyframeAnimator(initialValue: 1.0, trigger: model.pulseId) { ring, progress in
            ring.scaleEffect(0.65 + progress * 0.7).opacity(0.7 * (1 - progress))
          } keyframes: { _ in
            MoveKeyframe(0)
            CubicKeyframe(1, duration: 0.45)
          }
      }
      .frame(width: 32, height: 32)

      Text(model.tag)
        .font(.system(size: 9.5, weight: .bold, design: .monospaced))
        .tracking(0.8)
        .foregroundStyle(.white)
        .lineLimit(1)
        .padding(.horizontal, 7)
        .padding(.vertical, 3.5)
        .background(
          Capsule()
            .fill(Color(red: 0.05, green: 0.06, blue: 0.10).opacity(0.92))
            .overlay(
              Capsule()
                .strokeBorder(
                  LinearGradient(
                    colors: [Color.cyan.opacity(0.85), Color(red: 0.85, green: 0.2, blue: 0.75).opacity(0.7)],
                    startPoint: .leading,
                    endPoint: .trailing
                  ),
                  lineWidth: 1
                )
            )
            .shadow(color: Color.cyan.opacity(0.35), radius: 8, y: 2)
        )
        .frame(maxWidth: 86, alignment: .leading)
    }
    .fixedSize()
    .onAppear {
      withAnimation(.linear(duration: 2.4).repeatForever(autoreverses: false)) { outerSpin = 360 }
      withAnimation(.linear(duration: 1.8).repeatForever(autoreverses: false)) { innerSpin = -360 }
    }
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
      reposition()
      if !panel.isVisible { panel.orderFrontRegardless() }
    } else if panel.isVisible {
      panel.orderOut(nil)
    }
  }

  func reposition() {
    let fitting = hostingView.fittingSize
    let width = max(240, fitting.width)
    let height = max(48, fitting.height)
    let mouse = NSEvent.mouseLocation
    let screen = NSScreen.screens.first(where: { NSMouseInRect(mouse, $0.frame, false) }) ?? NSScreen.main
    let visibleFrame = screen?.visibleFrame ?? NSRect(x: 0, y: 0, width: 1440, height: 900)
    let x = visibleFrame.midX - width / 2
    let y = visibleFrame.minY + 28
    let frame = NSRect(x: x, y: y, width: width, height: height)
    if panel.frame != frame { panel.setFrame(frame, display: true) }
  }
}

@MainActor
final class CursorBadgeController {
  private let panel: NSPanel
  private let hostingView: NSHostingView<CyberpunkCursorReticleView>
  private let model = CursorBadgeModel()
  private var followTimer: Timer?
  private var panelSize = NSSize(width: 116, height: 36)

  init() {
    hostingView = NSHostingView(rootView: CyberpunkCursorReticleView(model: model))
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
    panel.contentView = hostingView
  }

  func update(visible: Bool, label: String) {
    if visible && !label.isEmpty {
      if model.tag != label {
        model.tag = label
        model.pulseId += 1
        let fitting = hostingView.fittingSize
        panelSize = NSSize(width: max(116, fitting.width), height: max(36, fitting.height))
        panel.setContentSize(panelSize)
        updatePosition()
      }
      if followTimer == nil {
        updatePosition()
        panel.orderFrontRegardless()
        let timer = Timer(timeInterval: 1.0 / 120.0, repeats: true) { [weak self] _ in
          MainActor.assumeIsolated {
            self?.updatePosition()
          }
        }
        RunLoop.main.add(timer, forMode: .common)
        followTimer = timer
      }
    } else {
      followTimer?.invalidate()
      followTimer = nil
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
final class EdgeGlowModel: ObservableObject {
  @Published var mode: EdgeGlowMode = .off
}

struct EdgeGlowView: View {
  @ObservedObject var model: EdgeGlowModel

  var body: some View {
    ZStack {
      if model.mode != .off {
        EdgeGlowPalette(mode: model.mode)
          .id(model.mode)
          .transition(.opacity)
      }
    }
    .frame(maxWidth: .infinity, maxHeight: .infinity)
    .ignoresSafeArea()
    .allowsHitTesting(false)
    .accessibilityHidden(true)
    .animation(.easeInOut(duration: 0.3), value: model.mode)
  }
}

private struct EdgeGlowPalette: View {
  let mode: EdgeGlowMode

  private var colors: (first: Color, middle: Color, last: Color) {
    switch mode {
    case .off:
      return (.clear, .clear, .clear)
    case .listening:
      return (.cyan, Color(red: 0.2, green: 0.44, blue: 1), Color(red: 0.72, green: 0.50, blue: 1))
    case .working:
      return (.cyan, Color(red: 0.55, green: 0.25, blue: 1), Color(red: 1, green: 0.19, blue: 0.70))
    case .approval:
      return (Color(red: 1, green: 0.61, blue: 0.17), Color(red: 1, green: 0.37, blue: 0.32), Color(red: 1, green: 0.83, blue: 0.32))
    }
  }

  var body: some View {
    TimelineView(.animation(minimumInterval: 1.0 / 60.0)) { timeline in
      let time = timeline.date.timeIntervalSinceReferenceDate
      let pulse = (1 + sin(time * .pi / 1.8)) / 2
      let palette = colors
      let rim = AngularGradient(
        colors: [palette.first, palette.middle, palette.last, palette.first],
        center: .center,
        angle: .degrees(time.truncatingRemainder(dividingBy: 4.8) * 75)
      )
      let border = RoundedRectangle(cornerRadius: 14, style: .continuous)

      ZStack {
        Color.clear
          .overlay(alignment: .top) {
            wash(palette.first, edge: .top, inward: .bottom).frame(height: 56)
          }
          .overlay(alignment: .bottom) {
            wash(palette.last, edge: .bottom, inward: .top).frame(height: 56)
          }
          .overlay(alignment: .leading) {
            wash(palette.middle, edge: .leading, inward: .trailing).frame(width: 56)
          }
          .overlay(alignment: .trailing) {
            wash(palette.last, edge: .trailing, inward: .leading).frame(width: 56)
          }
          .opacity(0.24 + 0.10 * pulse)

        border.strokeBorder(rim, lineWidth: 8)
          .blur(radius: 7)
          .opacity(0.48 + 0.20 * pulse)

        border.strokeBorder(rim, lineWidth: 1.8)
      }
    }
  }

  private func wash(_ color: Color, edge: UnitPoint, inward: UnitPoint) -> some View {
    LinearGradient(colors: [color, color.opacity(0.32), color.opacity(0)], startPoint: edge, endPoint: inward)
  }
}

@MainActor
final class EdgeGlowController {
  private let model = EdgeGlowModel()
  private var panels: [NSPanel] = []
  private var screenFrames: [NSRect] = []
  private var currentMode: EdgeGlowMode = .off
  private var revision = 0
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
      revision += 1
      let closingRevision = revision
      NSAnimationContext.runAnimationGroup { context in
        context.duration = 0.25
        context.timingFunction = CAMediaTimingFunction(name: .easeInEaseOut)
        for panel in panels { panel.animator().alphaValue = 0 }
      } completionHandler: { [weak self] in
        Task { @MainActor [weak self] in
          guard let self, self.revision == closingRevision else { return }
          for panel in self.panels { panel.orderOut(nil) }
          self.model.mode = .off
        }
      }
      return
    }

    let frames = NSScreen.screens.map(\.frame).sorted {
      ($0.minX, $0.minY, $0.width, $0.height) < ($1.minX, $1.minY, $1.width, $1.height)
    }
    if frames != screenFrames {
      rebuildPanels(frames: frames)
    }
    let wasOff = currentMode == .off
    if currentMode != mode {
      currentMode = mode
      revision += 1
      model.mode = mode
    }
    for panel in panels {
      if !panel.isVisible {
        panel.alphaValue = 1
        panel.orderFrontRegardless()
      } else if wasOff {
        NSAnimationContext.runAnimationGroup { context in
          context.duration = 0.25
          panel.animator().alphaValue = 1
        }
      }
    }
  }

  private func rebuildPanels(frames: [NSRect]) {
    for panel in panels {
      panel.orderOut(nil)
    }
    screenFrames = frames
    panels = frames.map { frame in
      let hosting = NSHostingView(rootView: EdgeGlowView(model: model))
      hosting.frame = NSRect(origin: .zero, size: frame.size)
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
      panel.contentView = hosting
      return panel
    }
  }
}
