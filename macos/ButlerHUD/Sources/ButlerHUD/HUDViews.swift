import AppKit
import SwiftUI

struct AudioBarsView: View {
  let level: Float
  private let weights: [CGFloat] = [0.45, 0.85, 1.0, 0.78, 0.5]

  var body: some View {
    HStack(spacing: 3) {
      ForEach(0..<weights.count, id: \.self) { idx in
        let height = max(4, min(20, CGFloat(level) * 22 * weights[idx]))
        RoundedRectangle(cornerRadius: 2)
          .fill(Color.cyan)
          .frame(width: 3, height: height)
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
            .frame(width: 9, height: 9)
            .shadow(color: Color.cyan.opacity(0.8), radius: 5)
          AudioBarsView(level: state.audioLevel)
          Text(state.transcript.isEmpty ? "Listening… speak naturally (Fn+Cmd to stop)" : state.transcript)
            .font(.system(size: 13.5, weight: .medium))
            .foregroundStyle(state.transcript.isEmpty ? Color.white.opacity(0.65) : Color.white)
            .lineLimit(2)
            .frame(maxWidth: 340, alignment: .leading)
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
            Text("Butler is working")
              .font(.system(size: 11, weight: .semibold))
              .foregroundStyle(Color.cyan.opacity(0.9))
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
          .tint(Color.white.opacity(0.16))
          .controlSize(.small)
          .help("Stop Butler immediately (Esc)")
        }

      case .approval:
        if let approval = state.pendingApproval {
          VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 8) {
              Text(approval.tier)
                .font(.system(size: 11, weight: .bold, design: .monospaced))
                .padding(.horizontal, 6)
                .padding(.vertical, 2)
                .background(approval.tier == "T3" ? Color.red.opacity(0.85) : Color.orange.opacity(0.85))
                .foregroundStyle(.white)
                .clipShape(Capsule())
              Text("Approval needed")
                .font(.system(size: 12, weight: .semibold))
                .foregroundStyle(.white.opacity(0.85))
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
            }

            if approval.tier != "T3" && state.inConversation {
              Text("Say \"approve\" / \"okay\" or \"decline\"")
                .font(.system(size: 11, weight: .medium))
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
            .foregroundStyle(.green)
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
      RoundedRectangle(cornerRadius: 18, style: .continuous)
        .fill(Color(red: 0.08, green: 0.09, blue: 0.12).opacity(0.92))
        .overlay(
          RoundedRectangle(cornerRadius: 18, style: .continuous)
            .strokeBorder(Color.white.opacity(0.14), lineWidth: 1)
        )
        .shadow(color: .black.opacity(0.45), radius: 18, y: 8)
    )
    .fixedSize()
  }
}

struct CursorBadgeView: View {
  let label: String

  var body: some View {
    HStack(spacing: 6) {
      Circle()
        .fill(Color.cyan)
        .frame(width: 7, height: 7)
      Text(label)
        .font(.system(size: 11.5, weight: .semibold))
        .foregroundStyle(.white)
        .lineLimit(1)
        .truncationMode(.tail)
        .frame(maxWidth: 210, alignment: .leading)
    }
    .padding(.horizontal, 10)
    .padding(.vertical, 5)
    .background(
      Capsule()
        .fill(Color(red: 0.07, green: 0.08, blue: 0.11).opacity(0.9))
        .overlay(Capsule().strokeBorder(Color.cyan.opacity(0.55), lineWidth: 1))
        .shadow(color: .black.opacity(0.35), radius: 8, y: 3)
    )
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
  private let hostingView: NSHostingView<CursorBadgeView>
  private var followTimer: Timer?

  init() {
    hostingView = NSHostingView(rootView: CursorBadgeView(label: ""))
    panel = NSPanel(
      contentRect: NSRect(x: 0, y: 0, width: 220, height: 30),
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
      hostingView.rootView = CursorBadgeView(label: label)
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
    let width = max(80, fitting.width)
    let height = max(24, fitting.height)
    let mouse = NSEvent.mouseLocation
    panel.setFrame(NSRect(x: mouse.x + 18, y: mouse.y - height - 10, width: width, height: height), display: true)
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
      return [.cyan, .blue, Color(red: 0.45, green: 0.35, blue: 1.0), .cyan]
    case .working:
      return [.cyan, Color(red: 0.25, green: 0.65, blue: 1.0), Color(red: 0.55, green: 0.35, blue: 1.0), .cyan]
    case .approval:
      return [.orange, .yellow, .red, .orange]
    }
  }

  var body: some View {
    GeometryReader { geo in
      let radius: CGFloat = 14
      let gradient = AngularGradient(
        gradient: Gradient(colors: colors),
        center: .center,
        angle: .degrees(angle)
      )
      ZStack {
        RoundedRectangle(cornerRadius: radius, style: .continuous)
          .strokeBorder(gradient, lineWidth: pulse ? 18 : 12)
          .blur(radius: 12)
          .opacity(mode == .off ? 0 : 0.85)

        RoundedRectangle(cornerRadius: radius, style: .continuous)
          .strokeBorder(gradient, lineWidth: 4)
          .opacity(mode == .off ? 0 : 0.98)
      }
      .frame(width: geo.size.width, height: geo.size.height)
      .ignoresSafeArea()
    }
    .allowsHitTesting(false)
    .onAppear {
      withAnimation(.linear(duration: 4.0).repeatForever(autoreverses: false)) {
        angle = 360
      }
      withAnimation(.easeInOut(duration: 1.4).repeatForever(autoreverses: true)) {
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
