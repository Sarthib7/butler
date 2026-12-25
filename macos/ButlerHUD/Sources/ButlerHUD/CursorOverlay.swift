import AppKit
import Combine
import CoreVideo
import QuartzCore

enum CursorTone: Equatable {
  case active
  case approval
  case critical
}

struct CursorBadgeState: Equatable {
  let visible: Bool
  let label: String
  let tone: CursorTone

  static let hidden = CursorBadgeState(visible: false, label: "", tone: .active)
}

enum CursorBadgeModel {
  static func working(readback: String, hasActions: Bool) -> CursorBadgeState {
    guard hasActions else { return CursorBadgeState(visible: true, label: "THINKING", tone: .active) }
    return forAction(readback)
  }

  static func forAction(_ readback: String) -> CursorBadgeState {
    let label: String
    if readback.hasPrefix("Open ") {
      label = "OPENING"
    } else if readback.hasPrefix("Press ") || readback.hasPrefix("Click ") ||
                (readback.hasPrefix("Move ") && readback.hasSuffix(" and click")) {
      label = "CLICKING"
    } else if readback.hasPrefix("Move ") {
      label = "MOVING"
    } else if readback.hasPrefix("Drag ") {
      label = "DRAGGING"
    } else if readback.hasPrefix("Type ") {
      label = "TYPING"
    } else if readback.hasPrefix("Scroll ") {
      label = "SCROLLING"
    } else if readback.hasPrefix("Inspect ") || readback.hasPrefix("Read ") {
      label = "READING"
    } else if readback.hasPrefix("Trigger ") {
      label = "MENU"
    } else {
      label = "ACTIVE"
    }
    return CursorBadgeState(visible: true, label: label, tone: .active)
  }

  static func approval(tier: String) -> CursorBadgeState {
    if tier == "T3" {
      return CursorBadgeState(visible: true, label: "CONFIRM", tone: .critical)
    }
    return CursorBadgeState(visible: true, label: "APPROVAL", tone: .approval)
  }
}

enum CursorPressEvent: Equatable {
  case pressed
  case released
}

struct CursorPressTracker: Equatable {
  private var wasPressed = false

  mutating func update(isPressed: Bool) -> CursorPressEvent? {
    defer { wasPressed = isPressed }
    if isPressed && !wasPressed { return .pressed }
    if !isPressed && wasPressed { return .released }
    return nil
  }

  mutating func reset() {
    wasPressed = false
  }
}

struct CursorVisibilityTracker: Equatable {
  private(set) var holdsHide = false

  mutating func requestHide(_ operation: () -> Bool) -> Bool {
    guard !holdsHide else { return false }
    guard operation() else { return false }
    holdsHide = true
    return true
  }

  mutating func requestShow(_ operation: () -> Bool) -> Bool {
    guard holdsHide else { return false }
    guard operation() else { return false }
    holdsHide = false
    return true
  }
}

enum CursorChipPlacement: Equatable {
  case right
  case left
}

struct CursorOverlayLayout: Equatable {
  let panelFrame: CGRect
  let tipPoint: CGPoint
  let chipFrame: CGRect
  let placement: CursorChipPlacement

  static let arrowSize = CGSize(width: 20, height: 28)
  static let chipHeight: CGFloat = 20
  static let chipGap: CGFloat = 7
  static let panelPadding: CGFloat = 3
  static let edgeMargin: CGFloat = 4

  static func solve(pointer: CGPoint, chipSize: CGSize, visibleFrame: CGRect) -> CursorOverlayLayout {
    let chipWidth = min(max(ceil(chipSize.width), 44), 120)
    let arrowRect = CGRect(
      x: pointer.x,
      y: pointer.y - arrowSize.height,
      width: arrowSize.width,
      height: arrowSize.height
    )
    let leftX = pointer.x - chipGap - chipWidth
    let rightX = pointer.x + arrowSize.width + chipGap
    let minChipX = visibleFrame.minX + edgeMargin
    let maxChipX = visibleFrame.maxX - edgeMargin
    let rightFits = rightX + chipWidth <= maxChipX
    let leftFits = leftX >= minChipX

    let placement: CursorChipPlacement
    if rightFits {
      placement = .right
    } else if leftFits {
      placement = .left
    } else {
      let spaceRight = max(0, maxChipX - (pointer.x + arrowSize.width))
      let spaceLeft = max(0, (pointer.x - arrowSize.width) - minChipX)
      placement = spaceRight >= spaceLeft ? .right : .left
    }

    let proposedX = placement == .right ? rightX : leftX
    let chipX: CGFloat
    if maxChipX - minChipX >= chipWidth {
      chipX = min(max(proposedX, minChipX), maxChipX - chipWidth)
    } else {
      chipX = visibleFrame.midX - chipWidth / 2
    }

    let minChipY = visibleFrame.minY + edgeMargin
    let maxChipY = visibleFrame.maxY - edgeMargin
    let proposedY = pointer.y - arrowSize.height / 2 - chipHeight / 2
    let chipY: CGFloat
    if maxChipY - minChipY >= chipHeight {
      chipY = min(max(proposedY, minChipY), maxChipY - chipHeight)
    } else {
      chipY = visibleFrame.midY - chipHeight / 2
    }

    let chipScreen = CGRect(x: chipX, y: chipY, width: chipWidth, height: chipHeight)
    let panelScreen = arrowRect.union(chipScreen).insetBy(dx: -panelPadding, dy: -panelPadding)
    let localChip = chipScreen.offsetBy(dx: -panelScreen.minX, dy: -panelScreen.minY)
    let tip = CGPoint(x: pointer.x - panelScreen.minX, y: pointer.y - panelScreen.minY)
    return CursorOverlayLayout(
      panelFrame: panelScreen,
      tipPoint: tip,
      chipFrame: localChip,
      placement: placement
    )
  }
}

/// Pump gating for the cursor overlay: off when hidden, per-frame CVDisplayLink
/// ticks only while shown and animating, a coarse ~250 ms follow cadence when
/// shown but settled. Reduce motion never gets continuous animation.
enum CursorPumpMode: Equatable {
  case off
  case frames
  case coarse
}

enum CursorPumpGate {
  static let coarseInterval: TimeInterval = 0.25

  static func mode(visible: Bool, animating: Bool, reduceMotion: Bool) -> CursorPumpMode {
    guard visible else { return .off }
    if animating && !reduceMotion { return .frames }
    return .coarse
  }
}

@MainActor
final class CursorPointerView: NSView {
  private static let font = NSFont.monospacedSystemFont(ofSize: 10, weight: .semibold)
  private static let textHeight: CGFloat = 12

  private let pointerGroup = CALayer()
  private let cursorShadow = CAShapeLayer()
  private let fill = CAShapeLayer()
  private let facet = CAShapeLayer()
  private let ticks = CAShapeLayer()
  private let outline = CAShapeLayer()
  private let chip = CALayer()
  private let text = CATextLayer()

  private var renderState: CursorBadgeState = .hidden
  private var layoutResult: CursorOverlayLayout?
  private var pressAnimationEnd: TimeInterval = 0

  /// True while the press spring is still settling.
  var isAnimating: Bool { CACurrentMediaTime() < pressAnimationEnd }

  override init(frame frameRect: NSRect) {
    super.init(frame: frameRect)
    wantsLayer = true
    layerContentsRedrawPolicy = .onSetNeedsDisplay
    setAccessibilityElement(false)
    setupLayers()
  }

  required init?(coder: NSCoder) { nil }

  override var isOpaque: Bool { false }
  override func hitTest(_ point: NSPoint) -> NSView? { nil }

  override func makeBackingLayer() -> CALayer {
    let backing = CALayer()
    backing.masksToBounds = false
    backing.backgroundColor = NSColor.clear.cgColor
    return backing
  }

  static func chipSize(for label: String) -> CGSize {
    let attributed = NSAttributedString(string: label, attributes: [
      .font: font, .kern: 0.6,
    ])
    let size = attributed.size()
    let width = min(120, max(44, ceil(size.width) + 20))
    return CGSize(width: width, height: CursorOverlayLayout.chipHeight)
  }

  private static func arrowPath() -> CGPath {
    let path = CGMutablePath()
    // Top-left tip in screen space is (0, maxY) in layer coordinates.
    path.move(to: CGPoint(x: 0, y: 28))
    path.addLine(to: CGPoint(x: 20, y: 14))
    path.addLine(to: CGPoint(x: 11, y: 13))
    path.addLine(to: CGPoint(x: 6, y: 4))
    path.closeSubpath()
    return path
  }

  private func setupLayers() {
    guard let host = layer else { return }
    host.masksToBounds = false
    host.backgroundColor = NSColor.clear.cgColor

    pointerGroup.bounds = CGRect(origin: .zero, size: CursorOverlayLayout.arrowSize)
    pointerGroup.anchorPoint = CGPoint(x: 0, y: 1)
    pointerGroup.masksToBounds = false
    let path = Self.arrowPath()
    for shape in [cursorShadow, fill, facet, outline, ticks] {
      shape.frame = pointerGroup.bounds
      shape.path = path
      shape.masksToBounds = false
      shape.lineJoin = .round
      pointerGroup.addSublayer(shape)
    }
    cursorShadow.fillColor = nil
    cursorShadow.strokeColor = NSColor(white: 0, alpha: 0.55).cgColor
    cursorShadow.lineWidth = 3.8
    // A folded edge and two short signal marks, clear of the click target.
    let fold = CGMutablePath()
    fold.move(to: CGPoint(x: 4, y: 22))
    fold.addLine(to: CGPoint(x: 11, y: 13))
    fold.addLine(to: CGPoint(x: 6, y: 4))
    fold.closeSubpath()
    facet.path = fold
    facet.fillColor = NSColor(white: 0, alpha: 0.5).cgColor
    let signal = CGMutablePath()
    signal.move(to: CGPoint(x: 13, y: 10))
    signal.addLine(to: CGPoint(x: 17, y: 5))
    signal.move(to: CGPoint(x: 17, y: 11))
    signal.addLine(to: CGPoint(x: 19, y: 8.5))
    ticks.path = signal
    ticks.fillColor = nil
    ticks.lineWidth = 1.8
    outline.fillColor = nil
    outline.strokeColor = NSColor(white: 1, alpha: 0.96).cgColor
    outline.lineWidth = 1.4

    chip.cornerRadius = 5
    chip.backgroundColor = NSColor(srgbRed: 0.06, green: 0.07, blue: 0.09, alpha: 0.94).cgColor
    chip.borderWidth = 1
    chip.shadowColor = NSColor.black.cgColor
    chip.shadowOpacity = 0.32
    chip.shadowRadius = 5
    chip.shadowOffset = CGSize(width: 0, height: -2)

    text.alignmentMode = .center
    text.truncationMode = .end
    text.isWrapped = false

    host.addSublayer(chip)
    chip.addSublayer(text)
    host.addSublayer(pointerGroup)

    applyTone(.active)
  }

  func apply(state: CursorBadgeState, layout: CursorOverlayLayout) {
    renderState = state
    applyTone(state.tone)
    let attributed = NSAttributedString(string: state.label, attributes: [
      .font: Self.font,
      .foregroundColor: NSColor(cgColor: toneColor(state.tone)) ?? .white,
      .kern: 0.6,
    ])
    CATransaction.begin()
    CATransaction.setDisableActions(true)
    text.string = attributed
    CATransaction.commit()
    setLayout(layout)
  }

  func setLayout(_ layout: CursorOverlayLayout) {
    guard layoutResult != layout else { return }
    layoutResult = layout
    applyGeometry()
  }

  func setPressed(_ pressed: Bool) {
    let target: CGFloat = pressed ? 0.90 : 1.0
    CATransaction.begin()
    CATransaction.setDisableActions(true)
    pointerGroup.setAffineTransform(CGAffineTransform(scaleX: target, y: target))
    CATransaction.commit()
    guard !NSWorkspace.shared.accessibilityDisplayShouldReduceMotion else {
      pressAnimationEnd = 0
      return
    }
    let animation = CASpringAnimation(keyPath: "transform.scale")
    animation.fromValue = pressed ? 1.0 : 0.90
    animation.toValue = target
    animation.damping = 16
    animation.stiffness = 260
    animation.mass = 1
    animation.duration = animation.settlingDuration
    pointerGroup.add(animation, forKey: "pressScale")
    pressAnimationEnd = CACurrentMediaTime() + animation.duration
  }

  override func layout() {
    super.layout()
    applyGeometry()
  }

  override func viewDidChangeBackingProperties() {
    super.viewDidChangeBackingProperties()
    applyGeometry()
  }

  private func applyTone(_ tone: CursorTone) {
    let color = toneColor(tone)
    CATransaction.begin()
    CATransaction.setDisableActions(true)
    fill.fillColor = color
    ticks.strokeColor = color
    chip.borderColor = color.copy(alpha: 0.55)
    CATransaction.commit()
  }

  private func toneColor(_ tone: CursorTone) -> CGColor {
    switch tone {
    case .active: return NSColor(srgbRed: 0.48, green: 0.92, blue: 1.0, alpha: 1).cgColor
    case .approval: return NSColor(srgbRed: 0.98, green: 0.75, blue: 0.14, alpha: 1).cgColor
    case .critical: return NSColor(srgbRed: 0.98, green: 0.44, blue: 0.52, alpha: 1).cgColor
    }
  }

  private func applyGeometry() {
    guard let host = layer, let layout = layoutResult else { return }
    let scale = window?.backingScaleFactor ?? NSScreen.main?.backingScaleFactor ?? 2
    CATransaction.begin()
    CATransaction.setDisableActions(true)
    host.contentsScale = scale
    for sublayer in [cursorShadow, fill, facet, ticks, outline, pointerGroup, chip, text] {
      sublayer.contentsScale = scale
    }
    pointerGroup.position = layout.tipPoint
    chip.frame = layout.chipFrame
    text.frame = CGRect(
      x: 6,
      y: ceil((layout.chipFrame.height - Self.textHeight) / 2),
      width: max(0, layout.chipFrame.width - 12),
      height: Self.textHeight
    )
    CATransaction.commit()
  }
}

/// Display-link callback context. Holds the controller weakly so the link never
/// keeps it alive; `controller` is only read/written on the main actor.
final class CursorPumpContext: @unchecked Sendable {
  weak var controller: CursorBadgeController?
}

@MainActor
final class CursorBadgeController {
  private let panel: NSPanel
  private let pointer: CursorPointerView
  private var coarseTimer: Timer?
  private var displayLink: CVDisplayLink?
  private var retainedContext: UnsafeMutableRawPointer?
  private let pumpContext = CursorPumpContext()
  private var movementEnd: TimeInterval = 0
  private var currentState: CursorBadgeState = .hidden
  private var currentLayout: CursorOverlayLayout?
  private var chipSize = CGSize(width: 44, height: CursorOverlayLayout.chipHeight)
  private var pressTracker = CursorPressTracker()
  private var visibilityTracker = CursorVisibilityTracker()
  private var screenObserver: AnyCancellable?

  init() {
    let initialSize = NSSize(width: 48, height: 48)
    pointer = CursorPointerView(frame: NSRect(origin: .zero, size: initialSize))
    pointer.autoresizingMask = [.width, .height]
    panel = NSPanel(
      contentRect: NSRect(origin: .zero, size: initialSize),
      styleMask: [.borderless, .nonactivatingPanel],
      backing: .buffered,
      defer: false
    )
    panel.isOpaque = false
    panel.backgroundColor = .clear
    panel.hasShadow = false
    panel.ignoresMouseEvents = true
    panel.hidesOnDeactivate = false
    panel.canHide = false
    panel.isReleasedWhenClosed = false
    panel.level = .screenSaver
    panel.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .stationary, .ignoresCycle]
    panel.contentView = pointer
    screenObserver = NotificationCenter.default.publisher(for: NSApplication.didChangeScreenParametersNotification)
      .receive(on: RunLoop.main)
      .sink { [weak self] _ in
        self?.handleScreenChange()
      }
    pumpContext.controller = self
    // Prewarm: draw the first frame at alpha 0 so the first visible frame never stutters.
    let warmLayout = solveLayout(pointer: NSEvent.mouseLocation, chipSize: chipSize)
    pointer.apply(state: CursorBadgeState(visible: true, label: "ACTIVE", tone: .active), layout: warmLayout)
    panel.setFrame(warmLayout.panelFrame, display: true)
    panel.alphaValue = 0
    panel.orderFrontRegardless()
    panel.displayIfNeeded()
    panel.orderOut(nil)
    panel.alphaValue = 1
  }

  func update(state: CursorBadgeState) {
    let normalized = state.visible && !state.label.isEmpty ? state : .hidden
    if normalized == currentState {
      if normalized.visible {
        updatePosition()
        refreshPump()
      }
      return
    }
    let wasVisible = currentState.visible
    currentState = normalized
    if !normalized.visible {
      hide()
      return
    }
    chipSize = CursorPointerView.chipSize(for: normalized.label)
    let layout = solveLayout(pointer: NSEvent.mouseLocation, chipSize: chipSize)
    currentLayout = layout
    pointer.apply(state: normalized, layout: layout)
    panel.setFrame(layout.panelFrame, display: true)
    let needsOrderFront = !wasVisible || !isPumping
    refreshPump()
    if needsOrderFront {
      panel.orderFrontRegardless()
      hideSystemCursor()
    }
  }

  func shutdown() {
    stopDisplayLink()
    stopCoarseTimer()
    screenObserver?.cancel()
    screenObserver = nil
    panel.orderOut(nil)
    currentState = .hidden
    currentLayout = nil
    pressTracker.reset()
    showSystemCursor(retries: 2)
  }

  private func hide() {
    stopDisplayLink()
    stopCoarseTimer()
    movementEnd = 0
    pressTracker.reset()
    pointer.setPressed(false)
    panel.orderOut(nil)
    currentLayout = nil
    showSystemCursor(retries: 1)
  }

  private func hideSystemCursor() {
    _ = visibilityTracker.requestHide {
      CGDisplayHideCursor(CGMainDisplayID()) == .success
    }
  }

  private func showSystemCursor(retries: Int) {
    guard visibilityTracker.holdsHide else { return }
    if visibilityTracker.requestShow({ CGDisplayShowCursor(CGMainDisplayID()) == .success }) { return }
    if retries > 0 {
      showSystemCursor(retries: retries - 1)
    }
  }

  private var isPumping: Bool { displayLink != nil || coarseTimer != nil }

  private func refreshPump() {
    let animating = pointer.isAnimating || CACurrentMediaTime() < movementEnd
    let mode = CursorPumpGate.mode(
      visible: currentState.visible,
      animating: animating,
      reduceMotion: NSWorkspace.shared.accessibilityDisplayShouldReduceMotion
    )
    switch mode {
    case .off:
      stopDisplayLink()
      stopCoarseTimer()
    case .frames:
      stopCoarseTimer()
      startDisplayLink()
    case .coarse:
      stopDisplayLink()
      startCoarseTimer()
    }
  }

  private func startDisplayLink() {
    guard displayLink == nil else { return }
    var link: CVDisplayLink?
    guard CVDisplayLinkCreateWithActiveCGDisplays(&link) == kCVReturnSuccess, let link else {
      startCoarseTimer()
      return
    }
    // Retained for the link's lifetime so in-flight callbacks never see a freed box.
    let context = Unmanaged.passRetained(pumpContext).toOpaque()
    CVDisplayLinkSetOutputCallback(link, Self.displayLinkOutput, context)
    guard CVDisplayLinkStart(link) == kCVReturnSuccess else {
      Unmanaged<CursorPumpContext>.fromOpaque(context).release()
      startCoarseTimer()
      return
    }
    retainedContext = context
    displayLink = link
  }

  private func stopDisplayLink() {
    guard let link = displayLink else { return }
    CVDisplayLinkStop(link)
    displayLink = nil
    if let context = retainedContext {
      Unmanaged<CursorPumpContext>.fromOpaque(context).release()
      retainedContext = nil
    }
  }

  // CVDisplayLink fires on a non-main thread: this callback only hops to the
  // main actor; every layer/frame mutation stays in @MainActor code below.
  private static let displayLinkOutput: CVDisplayLinkOutputCallback = { _, _, _, _, _, context in
    guard let context else { return kCVReturnSuccess }
    let box = Unmanaged<CursorPumpContext>.fromOpaque(context).takeUnretainedValue()
    DispatchQueue.main.async {
      MainActor.assumeIsolated {
        box.controller?.displayLinkDidFire()
      }
    }
    return kCVReturnSuccess
  }

  private func displayLinkDidFire() {
    pumpTick()
  }

  private func startCoarseTimer() {
    guard coarseTimer == nil else { return }
    let timer = Timer(timeInterval: CursorPumpGate.coarseInterval, repeats: true) { [weak self] _ in
      MainActor.assumeIsolated {
        self?.pumpTick()
      }
    }
    timer.tolerance = 0.05
    RunLoop.main.add(timer, forMode: .common)
    coarseTimer = timer
  }

  private func stopCoarseTimer() {
    coarseTimer?.invalidate()
    coarseTimer = nil
  }

  private func pumpTick() {
    guard currentState.visible else {
      refreshPump()
      return
    }
    tick()
    refreshPump()
  }

  isolated deinit {
    if let link = displayLink {
      CVDisplayLinkStop(link)
    }
    if let context = retainedContext {
      Unmanaged<CursorPumpContext>.fromOpaque(context).release()
    }
    coarseTimer?.invalidate()
  }

  private func handleScreenChange() {
    guard currentState.visible else { return }
    updatePosition()
  }

  private func tick() {
    updatePosition()
    let pressed = CGEventSource.buttonState(.combinedSessionState, button: .left)
    if let event = pressTracker.update(isPressed: pressed) {
      switch event {
      case .pressed:
        pointer.setPressed(true)
      case .released:
        pointer.setPressed(false)
      }
    }
  }

  private func updatePosition() {
    guard currentState.visible else { return }
    let pointer = NSEvent.mouseLocation
    let layout = solveLayout(pointer: pointer, chipSize: chipSize)
    if layout != currentLayout {
      currentLayout = layout
      // Cursor movement keeps the per-frame pump alive until it settles.
      movementEnd = CACurrentMediaTime() + CursorPumpGate.coarseInterval
      self.pointer.setLayout(layout)
      panel.setFrame(layout.panelFrame, display: true)
    }
  }

  private func solveLayout(pointer: CGPoint, chipSize: CGSize) -> CursorOverlayLayout {
    let screen = NSScreen.screens.first(where: { NSMouseInRect(pointer, $0.frame, false) }) ?? NSScreen.main
    let visibleFrame = screen?.visibleFrame ?? CGRect(x: 0, y: 0, width: 1440, height: 900)
    return CursorOverlayLayout.solve(pointer: pointer, chipSize: chipSize, visibleFrame: visibleFrame)
  }
}
