import SwiftUI

enum ButlerGlass {
  static let canvas = Color(red: 0.043, green: 0.047, blue: 0.055)
  static let inset = Color(red: 0.031, green: 0.035, blue: 0.043)
  static let card = Color(red: 0.075, green: 0.082, blue: 0.098)
  static let border = Color.white.opacity(0.085)
  static let borderTop = Color.white.opacity(0.14)
  static let muted = Color(red: 0.56, green: 0.59, blue: 0.64)
  static let cyan = Color(red: 0.48, green: 0.92, blue: 1.0)
  static let violet = Color(red: 0.68, green: 0.59, blue: 1.0)
  static let emerald = Color(red: 0.20, green: 0.83, blue: 0.60)
  static let amber = Color(red: 0.98, green: 0.75, blue: 0.14)
  static let rose = Color(red: 0.98, green: 0.44, blue: 0.52)
  static let accent = LinearGradient(colors: [.white, Color(white: 0.86)], startPoint: .top, endPoint: .bottom)
}

struct GlassBackdrop: View {
  var body: some View {
    ButlerGlass.canvas
      .overlay {
        RadialGradient(
          colors: [Color.white.opacity(0.045), .clear],
          center: .top,
          startRadius: 10,
          endRadius: 360
        )
      }
      .ignoresSafeArea()
  }
}

struct GlassCard<Content: View>: View {
  var inset: CGFloat = 12
  @ViewBuilder let content: Content

  var body: some View {
    content
      .padding(inset)
      .frame(maxWidth: .infinity, alignment: .leading)
      .background(ButlerGlass.card, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
      .overlay {
        RoundedRectangle(cornerRadius: 12, style: .continuous)
          .strokeBorder(
            LinearGradient(colors: [ButlerGlass.borderTop, ButlerGlass.border], startPoint: .top, endPoint: .bottom),
            lineWidth: 1
          )
          .allowsHitTesting(false)
      }
  }
}

struct GlassSegments<Value: Hashable>: View {
  let values: [Value]
  @Binding var selection: Value
  let title: (Value) -> String
  @Namespace private var highlight
  @Environment(\.accessibilityReduceMotion) private var reduceMotion

  var body: some View {
    HStack(spacing: 2) {
      ForEach(values, id: \.self) { value in
        let selected = selection == value
        Button {
          withAnimation(reduceMotion ? nil : .easeInOut(duration: 0.15)) { selection = value }
        } label: {
          Text(title(value))
            .font(.system(size: 11.5, weight: selected ? .semibold : .medium))
            .foregroundStyle(selected ? .white : ButlerGlass.muted)
            .lineLimit(1)
            .frame(maxWidth: .infinity)
            .padding(.vertical, 6)
            .contentShape(RoundedRectangle(cornerRadius: 7, style: .continuous))
            .background {
              if selected {
                RoundedRectangle(cornerRadius: 7, style: .continuous)
                  .fill(Color.white.opacity(0.11))
                  .overlay {
                    RoundedRectangle(cornerRadius: 7, style: .continuous)
                      .strokeBorder(Color.white.opacity(0.14), lineWidth: 1)
                  }
                  .matchedGeometryEffect(id: "selection", in: highlight)
              }
            }
        }
        .buttonStyle(.plain)
        .accessibilityAddTraits(selected ? .isSelected : [])
      }
    }
    .padding(3)
    .background(ButlerGlass.inset, in: RoundedRectangle(cornerRadius: 9, style: .continuous))
    .overlay {
      RoundedRectangle(cornerRadius: 9, style: .continuous)
        .strokeBorder(ButlerGlass.border, lineWidth: 1)
        .allowsHitTesting(false)
    }
  }
}

struct GlassButtonStyle: ButtonStyle {
  var primary = false
  @Environment(\.isEnabled) private var enabled

  func makeBody(configuration: Configuration) -> some View {
    configuration.label
      .font(.system(size: 12, weight: .semibold))
      .foregroundStyle(primary ? ButlerGlass.inset : Color.white.opacity(0.92))
      .padding(.horizontal, 12)
      .padding(.vertical, primary ? 9 : 6)
      .background {
        let shape = RoundedRectangle(cornerRadius: primary ? 9 : 8, style: .continuous)
        shape.fill(primary ? AnyShapeStyle(Color.white) : AnyShapeStyle(Color.white.opacity(0.07)))
          .overlay {
            if !primary {
              shape.strokeBorder(ButlerGlass.border, lineWidth: 1)
            }
          }
      }
      .opacity(enabled ? (configuration.isPressed ? 0.78 : 1) : 0.42)
  }
}

struct GlassPill: View {
  let title: String
  let color: Color
  var icon = "circle.fill"

  var body: some View {
    HStack(spacing: 5) {
      Image(systemName: icon)
        .font(.system(size: icon == "circle.fill" ? 5.5 : 8.5, weight: .bold))
        .accessibilityHidden(true)
      Text(title).font(.system(size: 10.5, weight: .semibold))
    }
    .foregroundStyle(color)
    .padding(.horizontal, 7.5)
    .padding(.vertical, 3.5)
    .background(color.opacity(0.11), in: Capsule())
  }
}
