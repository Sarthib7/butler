import AppKit
import SwiftUI

struct ButlerBowtieWing: Shape {
  let isRight: Bool

  func path(in rect: CGRect) -> Path {
    var path = Path()
    let outerR = min(rect.width, rect.height) * 0.16
    let innerR = min(rect.width, rect.height) * 0.06
    let taper = rect.height * 0.17

    if !isRight {
      let tl = CGPoint(x: rect.minX, y: rect.minY)
      let bl = CGPoint(x: rect.minX, y: rect.maxY)
      let tr = CGPoint(x: rect.maxX, y: rect.midY - taper)
      let br = CGPoint(x: rect.maxX, y: rect.midY + taper)
      path.move(to: CGPoint(x: tl.x + outerR, y: tl.y))
      path.addLine(to: CGPoint(x: tr.x - innerR, y: tr.y))
      path.addQuadCurve(to: CGPoint(x: tr.x, y: tr.y + innerR), control: tr)
      path.addLine(to: CGPoint(x: br.x, y: br.y - innerR))
      path.addQuadCurve(to: CGPoint(x: br.x - innerR, y: br.y), control: br)
      path.addLine(to: CGPoint(x: bl.x + outerR, y: bl.y))
      path.addQuadCurve(to: CGPoint(x: bl.x, y: bl.y - outerR), control: bl)
      path.addLine(to: CGPoint(x: tl.x, y: tl.y + outerR))
      path.addQuadCurve(to: CGPoint(x: tl.x + outerR, y: tl.y), control: tl)
    } else {
      let tr = CGPoint(x: rect.maxX, y: rect.minY)
      let br = CGPoint(x: rect.maxX, y: rect.maxY)
      let tl = CGPoint(x: rect.minX, y: rect.midY - taper)
      let bl = CGPoint(x: rect.minX, y: rect.midY + taper)
      path.move(to: CGPoint(x: tr.x - outerR, y: tr.y))
      path.addLine(to: CGPoint(x: tl.x + innerR, y: tl.y))
      path.addQuadCurve(to: CGPoint(x: tl.x, y: tl.y + innerR), control: tl)
      path.addLine(to: CGPoint(x: bl.x, y: bl.y - innerR))
      path.addQuadCurve(to: CGPoint(x: bl.x + innerR, y: bl.y), control: bl)
      path.addLine(to: CGPoint(x: br.x - outerR, y: br.y))
      path.addQuadCurve(to: CGPoint(x: br.x, y: br.y - outerR), control: br)
      path.addLine(to: CGPoint(x: tr.x, y: tr.y + outerR))
      path.addQuadCurve(to: CGPoint(x: tr.x - outerR, y: tr.y), control: tr)
    }
    path.closeSubpath()
    return path
  }
}

struct ButlerBowtieMark: View {
  var width: CGFloat = 28

  var body: some View {
    let wingW = width * 0.40
    let wingH = width * 0.47
    let knotW = width * 0.125
    let knotH = width * 0.18
    let gap = width * 0.036

    HStack(spacing: gap) {
      ButlerBowtieWing(isRight: false)
        .fill(
          LinearGradient(
            colors: [.white, Color(white: 0.78)],
            startPoint: .topLeading,
            endPoint: .bottomTrailing
          )
        )
        .frame(width: wingW, height: wingH)

      RoundedRectangle(cornerRadius: knotW * 0.35, style: .continuous)
        .fill(Color(red: 0.48, green: 0.92, blue: 1.0))
        .frame(width: knotW, height: knotH)
        .shadow(color: ButlerGlass.cyan.opacity(0.45), radius: width * 0.12)

      ButlerBowtieWing(isRight: true)
        .fill(
          LinearGradient(
            colors: [Color(white: 0.94), Color(white: 0.74)],
            startPoint: .topTrailing,
            endPoint: .bottomLeading
          )
        )
        .frame(width: wingW, height: wingH)
    }
  }
}

struct ButlerBrandBadge: View {
  var size: CGFloat = 46

  var body: some View {
    let radius = size * 0.225
    ZStack {
      RoundedRectangle(cornerRadius: radius, style: .continuous)
        .fill(
          LinearGradient(
            colors: [
              Color(red: 0.115, green: 0.122, blue: 0.145),
              Color(red: 0.048, green: 0.052, blue: 0.068),
            ],
            startPoint: .top,
            endPoint: .bottom
          )
        )
        .overlay(
          RoundedRectangle(cornerRadius: radius, style: .continuous)
            .strokeBorder(
              LinearGradient(
                colors: [Color.white.opacity(0.24), Color.white.opacity(0.05)],
                startPoint: .top,
                endPoint: .bottom
              ),
              lineWidth: 1
            )
        )
      ButlerBowtieMark(width: size * 0.64)
    }
    .frame(width: size, height: size)
    .shadow(color: .black.opacity(0.35), radius: 8, y: 4)
    .accessibilityHidden(true)
  }
}

enum ButlerBrand {
  static func menuBarImage() -> NSImage {
    let size = NSSize(width: 18, height: 18)
    let image = NSImage(size: size, flipped: false) { rect in
      NSColor.labelColor.setFill()

      let midY = rect.midY
      let wingH: CGFloat = 8.4
      let halfH = wingH / 2
      let innerHalf: CGFloat = 1.6

      // Left wing
      let left = NSBezierPath()
      left.move(to: NSPoint(x: 1.5, y: midY + halfH))
      left.line(to: NSPoint(x: 7.1, y: midY + innerHalf))
      left.line(to: NSPoint(x: 7.1, y: midY - innerHalf))
      left.line(to: NSPoint(x: 1.5, y: midY - halfH))
      left.close()
      left.lineJoinStyle = .round
      left.fill()

      // Center knot
      let knot = NSBezierPath(
        roundedRect: NSRect(x: 7.8, y: midY - 2.1, width: 2.4, height: 4.2),
        xRadius: 0.9,
        yRadius: 0.9
      )
      knot.fill()

      // Right wing
      let right = NSBezierPath()
      right.move(to: NSPoint(x: 16.5, y: midY + halfH))
      right.line(to: NSPoint(x: 10.9, y: midY + innerHalf))
      right.line(to: NSPoint(x: 10.9, y: midY - innerHalf))
      right.line(to: NSPoint(x: 16.5, y: midY - halfH))
      right.close()
      right.lineJoinStyle = .round
      right.fill()

      return true
    }
    image.isTemplate = true
    image.accessibilityDescription = "Butler"
    return image
  }
}
