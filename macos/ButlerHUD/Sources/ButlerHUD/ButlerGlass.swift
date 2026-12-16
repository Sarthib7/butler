import SwiftUI

enum ButlerGlass {
  static let canvas = Color(red: 0.043, green: 0.051, blue: 0.082)
  static let inset = Color(red: 0.031, green: 0.039, blue: 0.067)
  static let card = Color(red: 0.075, green: 0.090, blue: 0.149)
  static let border = Color.white.opacity(0.09)
  static let muted = Color(red: 0.64, green: 0.68, blue: 0.77)
  static let cyan = Color(red: 0.38, green: 0.92, blue: 1)
  static let violet = Color(red: 0.68, green: 0.59, blue: 1)
  static let emerald = Color(red: 0.40, green: 0.91, blue: 0.73)
  static let amber = Color(red: 1, green: 0.76, blue: 0.41)
  static let rose = Color(red: 1, green: 0.54, blue: 0.61)
  static let accent = LinearGradient(colors: [cyan, violet], startPoint: .topLeading, endPoint: .bottomTrailing)
}

struct GlassBackdrop: View {
  var body: some View {
    ButlerGlass.canvas
      .overlay {
        RadialGradient(colors: [ButlerGlass.cyan.opacity(0.18), ButlerGlass.violet.opacity(0.09), .clear],
                       center: .topLeading, startRadius: 10, endRadius: 480)
      }
      .ignoresSafeArea()
  }
}

struct GlassCard<Content: View>: View {
  var inset: CGFloat = 14
  @ViewBuilder let content: Content

  var body: some View {
    content
      .padding(inset)
      .frame(maxWidth: .infinity, alignment: .leading)
      .background(ButlerGlass.card.opacity(0.86), in: RoundedRectangle(cornerRadius: 16))
      .overlay {
        RoundedRectangle(cornerRadius: 16).strokeBorder(ButlerGlass.border, lineWidth: 1)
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
    HStack(spacing: 3) {
      ForEach(values, id: \.self) { value in
        let selected = selection == value
        Button {
          withAnimation(reduceMotion ? nil : .easeInOut(duration: 0.18)) { selection = value }
        } label: {
          Text(title(value))
            .font(.system(size: 12, weight: .semibold))
            .foregroundStyle(selected ? .white : ButlerGlass.muted)
            .lineLimit(1)
            .frame(maxWidth: .infinity)
            .padding(.vertical, 8)
            .contentShape(Capsule())
            .background {
              if selected {
                Capsule()
                  .fill(ButlerGlass.accent.opacity(0.16))
                  .overlay { Capsule().strokeBorder(ButlerGlass.accent.opacity(0.45), lineWidth: 1) }
                  .matchedGeometryEffect(id: "selection", in: highlight)
              }
            }
        }
        .buttonStyle(.plain)
        .accessibilityAddTraits(selected ? .isSelected : [])
      }
    }
    .padding(3)
    .background(ButlerGlass.inset.opacity(0.8), in: Capsule())
    .overlay { Capsule().strokeBorder(ButlerGlass.border, lineWidth: 1).allowsHitTesting(false) }
  }
}

struct GlassButtonStyle: ButtonStyle {
  var primary = false
  @Environment(\.isEnabled) private var enabled

  func makeBody(configuration: Configuration) -> some View {
    configuration.label
      .font(.system(size: 12, weight: .semibold))
      .foregroundStyle(primary ? ButlerGlass.inset : .white)
      .padding(.horizontal, 13)
      .padding(.vertical, primary ? 11 : 7)
      .background {
        let shape = RoundedRectangle(cornerRadius: primary ? 12 : 9)
        shape.fill(primary ? AnyShapeStyle(ButlerGlass.accent) : AnyShapeStyle(.white.opacity(0.06)))
          .overlay { shape.strokeBorder(ButlerGlass.border, lineWidth: 1) }
      }
      .opacity(enabled ? (configuration.isPressed ? 0.72 : 1) : 0.46)
      .shadow(color: primary && enabled ? ButlerGlass.violet.opacity(0.25) : .clear, radius: 10, y: 4)
  }
}

struct GlassPill: View {
  let title: String
  let color: Color
  var icon = "circle.fill"

  var body: some View {
    HStack(spacing: 5) {
      Image(systemName: icon)
        .font(.system(size: icon == "circle.fill" ? 6 : 9, weight: .bold))
        .shadow(color: color.opacity(0.5), radius: 4)
        .accessibilityHidden(true)
      Text(title).font(.system(size: 11, weight: .semibold))
    }
    .foregroundStyle(color)
    .padding(.horizontal, 8)
    .padding(.vertical, 5)
    .background(color.opacity(0.11), in: Capsule())
  }
}
