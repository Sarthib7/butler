import AppKit
import SwiftUI

struct AudioBarsView: View {
  let level: Float
  private let weights: [CGFloat] = [0.42, 0.85, 1.0, 0.76, 0.48]

  var body: some View {
    HStack(spacing: 3) {
      ForEach(0..<weights.count, id: \.self) { idx in
        let height = max(4, min(20, CGFloat(level) * 22 * weights[idx]))
        RoundedRectangle(cornerRadius: 1.5)
          .fill(
            LinearGradient(
              colors: [Color.cyan, Color(red: 0.65, green: 0.35, blue: 1.0)],
              startPoint: .bottom,
              endPoint: .top
            )
          )
          .frame(width: 3, height: height)
          .shadow(color: Color.cyan.opacity(0.65), radius: 3)
          .animation(.easeOut(duration: 0.08), value: level)
      }
    }
    .frame(height: 20)
  }
}

struct HUDPillView: View {
  @Bindable var state: HUDState

  var body: some View {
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
          VStack(alignment: .leading, spacing: 1) {
            Text("LISTEN // LIVE")
              .font(.system(size: 9.5, weight: .bold, design: .monospaced))
              .foregroundStyle(Color.cyan.opacity(0.9))
            Text(state.transcript.isEmpty ? "Speak naturally (Fn+Cmd to stop)" : state.transcript)
              .font(.system(size: 13.5, weight: .medium))
              .foregroundStyle(state.transcript.isEmpty ? Color.white.opacity(0.62) : Color.white)
              .lineLimit(2)
              .frame(maxWidth: 340, alignment: .leading)
          }
          Button("End") {
            state.endConversation()
          }
          .buttonStyle(.borderedProminent)
          .tint(Color.white.opacity(0.14))
          .controlSize(.small)
        }

      case .working:
        HStack(spacing: 10) {
          ProgressView()
            .controlSize(.small)
            .tint(.cyan)
          VStack(alignment: .leading, spacing: 2) {
            Text("DRIVE // AUTO-T2")
              .font(.system(size: 9.5, weight: .bold, design: .monospaced))
              .foregroundStyle(Color.cyan.opacity(0.95))
            Text(state.currentActionLabel)
              .font(.system(size: 13, weight: .medium))
              .foregroundStyle(Color.white)
              .lineLimit(1)
              .truncationMode(.tail)
              .frame(maxWidth: 320, alignment: .leading)
          }
          Spacer(minLength: 8)
          Button("Take over") {
            state.takeOver()
          }
          .buttonStyle(.borderedProminent)
          .tint(Color(red: 0.9, green: 0.2, blue: 0.45).opacity(0.35))
          .controlSize(.small)
          .help("Stop Butler immediately (Esc)")
        }

      case .approval:
        if let approval = state.pendingApproval {
          VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 8) {
              Text("GATE // \(approval.tier)")
                .font(.system(size: 10.5, weight: .bold, design: .monospaced))
                .padding(.horizontal, 7)
                .padding(.vertical, 2)
                .background(approval.tier == "T3" ? Color.red.opacity(0.88) : Color.orange.opacity(0.88))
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

            if approval.tier == "T3" {
              let prefix = String(approval.digest.prefix(8))
              TextField("Type \(prefix) to confirm T3", text: $state.t3Confirmation)
                .textFieldStyle(.roundedBorder)
                .font(.system(size: 12, design: .monospaced))
            } else if state.inConversation {
              Text("Say \"approve\" / \"okay\" or \"decline\"")
                .font(.system(size: 11, weight: .medium, design: .monospaced))
                .foregroundStyle(Color.cyan.opacity(0.9))
            }

            HStack(spacing: 8) {
              Button("Approve") {
                state.decideApproval(approve: true)
              }
              .buttonStyle(.borderedProminent)
              .tint(.cyan)
              .controlSize(.small)

              Button("Decline") {
                state.decideApproval(approve: false)
              }
              .buttonStyle(.bordered)
              .controlSize(.small)
            }
          }
          .frame(width: 400, alignment: .leading)
        }

      case .done(let message):
        HStack(spacing: 10) {
          Image(systemName: "checkmark.circle.fill")
            .foregroundStyle(Color.cyan)
          Text(message)
            .font(.system(size: 13, weight: .medium))
            .foregroundStyle(.white)
            .lineLimit(2)
            .frame(maxWidth: 360, alignment: .leading)
          Button {
            state.dismiss()
          } label: {
            Image(systemName: "xmark")
              .font(.system(size: 10, weight: .bold))
              .foregroundStyle(.white.opacity(0.6))
          }
          .buttonStyle(.plain)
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
        }
      }
    }
    .padding(.horizontal, 16)
    .padding(.vertical, 12)
    .background(
      RoundedRectangle(cornerRadius: 16, style: .continuous)
        .fill(Color(red: 0.04, green: 0.05, blue: 0.09).opacity(0.92))
        .overlay(
          RoundedRectangle(cornerRadius: 16, style: .continuous)
            .strokeBorder(
              LinearGradient(
                colors: [Color.cyan.opacity(0.55), Color(red: 0.65, green: 0.25, blue: 1.0).opacity(0.45)],
                startPoint: .topLeading,
                endPoint: .bottomTrailing
              ),
              lineWidth: 1.1
            )
        )
        .shadow(color: Color.cyan.opacity(0.18), radius: 16, y: 4)
        .shadow(color: .black.opacity(0.55), radius: 20, y: 10)
    )
    .fixedSize()
  }
}

struct CyberpunkCursorReticleView: View {
  let label: String
  @State private var spin: Double = 0
  @State private var pulse: Bool = false

  var body: some View {
    HStack(alignment: .center, spacing: 8) {
      ZStack {
        Circle()
          .stroke(
            AngularGradient(
              colors: [Color.cyan, Color(red: 0.72, green: 0.22, blue: 1.0), Color.clear, Color.cyan],
              center: .center
            ),
            style: StrokeStyle(lineWidth: 2, dash: [7, 5])
          )
          .frame(width: 28, height: 28)
          .rotationEffect(.degrees(spin))
          .shadow(color: Color.cyan.opacity(0.85), radius: 5)

        Circle()
          .strokeBorder(Color(red: 1.0, green: 0.2, blue: 0.6).opacity(0.75), lineWidth: 1.2)
          .frame(width: pulse ? 18 : 14, height: pulse ? 18 : 14)

        Circle()
          .fill(Color.cyan)
          .frame(width: 4, height: 4)
          .shadow(color: Color.cyan, radius: 4)
      }
      .frame(width: 32, height: 32)

      HStack(spacing: 6) {
        Text("BUTLER")
          .font(.system(size: 9, weight: .black, design: .monospaced))
          .foregroundStyle(Color.cyan)
        Rectangle()
          .fill(Color.white.opacity(0.22))
          .frame(width: 1, height: 11)
        Text(label)
          .font(.system(size: 11, weight: .semibold, design: .monospaced))
          .foregroundStyle(.white)
          .lineLimit(1)
          .truncationMode(.tail)
          .frame(maxWidth: 200, alignment: .leading)
      }
      .padding(.horizontal, 10)
      .padding(.vertical, 5)
      .background(
        RoundedRectangle(cornerRadius: 6, style: .continuous)
          .fill(Color(red: 0.04, green: 0.05, blue: 0.09).opacity(0.92))
          .overlay(
            RoundedRectangle(cornerRadius: 6, style: .continuous)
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
    }
    .fixedSize()
    .onAppear {
      withAnimation(.linear(duration: 2.2).repeatForever(autoreverses: false)) {
        spin = 360
      }
      withAnimation(.easeInOut(duration: 0.9).repeatForever(autoreverses: true)) {
        pulse = true
      }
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
      panel.orderFrontRegardless()
    } else {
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
    panel.setFrame(NSRect(x: x, y: y, width: width, height: height), display: true)
  }
}

@MainActor
final class CursorBadgeController {
  private let panel: NSPanel
  private let hostingView: NSHostingView<CyberpunkCursorReticleView>
  private var followTimer: Timer?

  init() {
    hostingView = NSHostingView(rootView: CyberpunkCursorReticleView(label: ""))
    panel = NSPanel(
      contentRect: NSRect(x: 0, y: 0, width: 260, height: 36),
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
      hostingView.rootView = CyberpunkCursorReticleView(label: label)
      updatePosition()
      panel.orderFrontRegardless()
      if followTimer == nil {
        followTimer = Timer.scheduledTimer(withTimeInterval: 1.0 / 60.0, repeats: true) { [weak self] _ in
          Task { @MainActor [weak self] in
            self?.updatePosition()
          }
        }
      }
    } else {
      followTimer?.invalidate()
      followTimer = nil
      panel.orderOut(nil)
    }
  }

  private func updatePosition() {
    let fitting = hostingView.fittingSize
    let width = max(120, fitting.width)
    let height = max(32, fitting.height)
    let mouse = NSEvent.mouseLocation
    // Center the 32x32 reticle directly over the cursor tip so the neon ring hugs the pointer
    panel.setFrame(NSRect(x: mouse.x - 16, y: mouse.y - height / 2, width: width, height: height), display: true)
  }
}

enum EdgeGlowMode: Equatable {
  case off
  case listening
  case working
  case approval
}

struct EdgeGlowView: View {
  let mode: EdgeGlowMode
  @State private var angle: Double = 0
  @State private var pulse: Bool = false

  private var colors: [Color] {
    switch mode {
    case .off:
      return [.clear]
    case .listening:
      return [
        Color.cyan,
        Color(red: 0.2, green: 0.55, blue: 1.0),
        Color(red: 0.65, green: 0.22, blue: 1.0),
        Color(red: 0.95, green: 0.2, blue: 0.65),
        Color.cyan,
      ]
    case .working:
      return [
        Color.cyan,
        Color(red: 0.15, green: 0.85, blue: 0.95),
        Color(red: 0.55, green: 0.25, blue: 1.0),
        Color(red: 0.95, green: 0.22, blue: 0.62),
        Color.cyan,
      ]
    case .approval:
      return [.orange, .yellow, Color(red: 1.0, green: 0.22, blue: 0.3), .orange]
    }
  }

  var body: some View {
    GeometryReader { geo in
      let radius: CGFloat = 12
      let gradient = AngularGradient(
        gradient: Gradient(colors: colors),
        center: .center,
        angle: .degrees(angle)
      )
      ZStack {
        // Wide soft ambient inward aura (Ego-style screen-edge wash)
        RoundedRectangle(cornerRadius: radius, style: .continuous)
          .strokeBorder(gradient, lineWidth: pulse ? 34 : 24)
          .blur(radius: 26)
          .opacity(mode == .off ? 0 : 0.65)

        // Mid-bloom neon halo
        RoundedRectangle(cornerRadius: radius, style: .continuous)
          .strokeBorder(gradient, lineWidth: pulse ? 10 : 7)
          .blur(radius: 8)
          .opacity(mode == .off ? 0 : 0.85)

        // Crisp inner hairline rim
        RoundedRectangle(cornerRadius: radius, style: .continuous)
          .strokeBorder(gradient, lineWidth: 2.2)
          .opacity(mode == .off ? 0 : 0.96)
      }
      .frame(width: geo.size.width, height: geo.size.height)
      .ignoresSafeArea()
    }
    .allowsHitTesting(false)
    .onAppear {
      withAnimation(.linear(duration: 3.6).repeatForever(autoreverses: false)) {
        angle = 360
      }
      withAnimation(.easeInOut(duration: 1.5).repeatForever(autoreverses: true)) {
        pulse = true
      }
    }
  }
}

@MainActor
final class EdgeGlowController {
  private var panels: [NSPanel] = []
  private var currentMode: EdgeGlowMode = .off

  func update(mode: EdgeGlowMode) {
    guard mode != currentMode else { return }
    currentMode = mode
    if mode == .off {
      for panel in panels {
        panel.orderOut(nil)
      }
      panels.removeAll()
      return
    }
    rebuildPanels(mode: mode)
  }

  private func rebuildPanels(mode: EdgeGlowMode) {
    for panel in panels {
      panel.orderOut(nil)
    }
    panels.removeAll()
    for screen in NSScreen.screens {
      let hosting = NSHostingView(rootView: EdgeGlowView(mode: mode))
      hosting.frame = NSRect(origin: .zero, size: screen.frame.size)
      let panel = NSPanel(
        contentRect: screen.frame,
        styleMask: [.borderless, .nonactivatingPanel],
        backing: .buffered,
        defer: false
      )
      panel.isOpaque = false
      panel.backgroundColor = .clear
      panel.hasShadow = false
      panel.ignoresMouseEvents = true
      panel.level = .screenSaver
      panel.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .transient, .ignoresCycle]
      panel.contentView = hosting
      panel.orderFrontRegardless()
      panels.append(panel)
    }
  }
}
