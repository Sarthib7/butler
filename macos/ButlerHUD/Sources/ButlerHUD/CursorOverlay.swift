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

/// Ledger for the global CG cursor hide count. WindowServer clamps the count
/// at zero and both calls always report success, so success alone cannot tell
/// us whether our hide survived AppKit showing the cursor behind our back.
/// We hold at most one hide, re-assert it with a show-then-hide pair (never
/// stacks, re-hides after interference), and drain on restore.
struct CursorVisibilityTracker: Equatable {
  private(set) var holdsHide = false
  private static let drainLimit = 8

  mutating func assertHide(show: () -> Bool, hide: () -> Bool) {
    _ = show()
    holdsHide = hide()
  }

  mutating func restore(show: () -> Bool) {
    guard holdsHide else { return }
    for _ in 0..<Self.drainLimit {
      if !show() { break }
    }
    holdsHide = false
  }

  /// A predecessor killed mid-hide can leave the system cursor hidden, and
  /// this process starts with a clean ledger so its own tracker cannot know
  /// about that stale hide. Drain unconditionally at launch; the count clamps
  /// at zero, so the extra shows are harmless.
  static func drainAtLaunch(show: () -> Bool) {
    for _ in 0..<drainLimit {
      _ = show()
    }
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

  static let cursorScale: CGFloat = 0.6
  static let arrowSize = CGSize(width: 20 * cursorScale, height: 28 * cursorScale)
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

  static func arrowPath() -> CGPath {
    let path = CGMutablePath()
    // Modern dart arrowhead. The tip is the top-left corner (0, maxY) in layer coordinates — the exact click point.
    path.move(to: CGPoint(x: 0, y: 28))
    path.addLine(to: CGPoint(x: 20, y: 12))
    path.addLine(to: CGPoint(x: 11, y: 13))
    path.addLine(to: CGPoint(x: 8, y: 0))
    path.closeSubpath()
    var transform = CGAffineTransform(scaleX: CursorOverlayLayout.cursorScale, y: CursorOverlayLayout.cursorScale)
    return path.copy(using: &transform) ?? path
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
    cursorShadow.lineWidth = 3.8 * CursorOverlayLayout.cursorScale
    // A folded edge and two short signal marks, clear of the click target.
    let fold = CGMutablePath()
    fold.move(to: CGPoint(x: 1.5, y: 24))
    fold.addLine(to: CGPoint(x: 7, y: 4))
    fold.addLine(to: CGPoint(x: 10.5, y: 12))
    fold.closeSubpath()
    var foldTransform = CGAffineTransform(scaleX: CursorOverlayLayout.cursorScale, y: CursorOverlayLayout.cursorScale)
    let scaledFold = fold.copy(using: &foldTransform) ?? fold
    facet.path = scaledFold
    facet.fillColor = NSColor(white: 0, alpha: 0.5).cgColor
    let signal = CGMutablePath()
    signal.move(to: CGPoint(x: 14, y: 8))
    signal.addLine(to: CGPoint(x: 18, y: 4))
    signal.move(to: CGPoint(x: 15, y: 10))
    signal.addLine(to: CGPoint(x: 19, y: 7))
    var signalTransform = CGAffineTransform(scaleX: CursorOverlayLayout.cursorScale, y: CursorOverlayLayout.cursorScale)
    let scaledSignal = signal.copy(using: &signalTransform) ?? signal
    ticks.path = scaledSignal
    ticks.fillColor = nil
    ticks.lineWidth = 1.8 * CursorOverlayLayout.cursorScale
    outline.fillColor = nil
    outline.strokeColor = NSColor(white: 1, alpha: 0.96).cgColor
    outline.lineWidth = 1.4 * CursorOverlayLayout.cursorScale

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
  private var userSuspended = false
  private var globalMoveMonitor: Any?
  private var localMoveMonitor: Any?
  private var activeObserver: AnyCancellable?
  private var resignObserver: AnyCancellable?

  private static let userMoveEvents: NSEvent.EventTypeMask =
    [.mouseMoved, .leftMouseDragged, .rightMouseDragged, .otherMouseDragged]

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
    // Heal a stale hide a crashed predecessor may have left behind.
    CursorVisibilityTracker.drainAtLaunch { CGDisplayShowCursor(CGMainDisplayID()) == .success }
    screenObserver = NotificationCenter.default.publisher(for: NSApplication.didChangeScreenParametersNotification)
      .receive(on: RunLoop.main)
      .sink { [weak self] _ in
        self?.handleScreenChange()
      }
    // NSEvent monitors only see hardware moves: Butler's synthetic CGEventPost
    // travel never reaches them, so any event here is the user taking over.
    globalMoveMonitor = NSEvent.addGlobalMonitorForEvents(matching: Self.userMoveEvents) { [weak self] _ in
      Task { @MainActor [weak self] in
        self?.userTookOver()
      }
    }
    localMoveMonitor = NSEvent.addLocalMonitorForEvents(matching: Self.userMoveEvents) { [weak self] event in
      self?.userTookOver()
      return event
    }
    activeObserver = NotificationCenter.default.publisher(for: NSApplication.didBecomeActiveNotification)
      .receive(on: RunLoop.main)
      .sink { [weak self] _ in
        self?.appDidBecomeActive()
      }
    resignObserver = NotificationCenter.default.publisher(for: NSApplication.didResignActiveNotification)
      .receive(on: RunLoop.main)
      .sink { [weak self] _ in
        self?.userTookOver()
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
        if userSuspended { present() } else { updatePosition(); refreshPump() }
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
    let needsOrderFront = !wasVisible || !isPumping || userSuspended
    userSuspended = false
    refreshPump()
    if needsOrderFront {
      panel.orderFrontRegardless()
      assertSystemHide()
    }
  }

  func shutdown() {
    stopDisplayLink()
    stopCoarseTimer()
    screenObserver?.cancel()
    screenObserver = nil
    activeObserver?.cancel()
    activeObserver = nil
    resignObserver?.cancel()
    resignObserver = nil
    stopMoveMonitors()
    userSuspended = false
    panel.orderOut(nil)
    currentState = .hidden
    currentLayout = nil
    pressTracker.reset()
    restoreSystemCursor()
  }

  private func hide() {
    stopDisplayLink()
    stopCoarseTimer()
    movementEnd = 0
    userSuspended = false
    pressTracker.reset()
    pointer.setPressed(false)
    panel.orderOut(nil)
    currentLayout = nil
    restoreSystemCursor()
  }

  /// Re-own the pointer after the user took over, with the same badge state.
  private func present() {
    userSuspended = false
    let layout = solveLayout(pointer: NSEvent.mouseLocation, chipSize: chipSize)
    currentLayout = layout
    pointer.apply(state: currentState, layout: layout)
    panel.setFrame(layout.panelFrame, display: true)
    refreshPump()
    panel.orderFrontRegardless()
    assertSystemHide()
  }

  /// The user moved their own mouse (or the app deactivated): yield the
  /// pointer immediately instead of fighting them for it.
  private func userTookOver() {
    guard currentState.visible, !userSuspended else { return }
    userSuspended = true
    stopDisplayLink()
    stopCoarseTimer()
    movementEnd = 0
    pressTracker.reset()
    pointer.setPressed(false)
    panel.orderOut(nil)
    currentLayout = nil
    restoreSystemCursor()
  }

  private func appDidBecomeActive() {
    guard currentState.visible, !userSuspended else { return }
    assertSystemHide()
  }

  private func stopMoveMonitors() {
    for monitor in [globalMoveMonitor, localMoveMonitor].compactMap({ $0 }) {
      NSEvent.removeMonitor(monitor)
    }
    globalMoveMonitor = nil
    localMoveMonitor = nil
  }

  private func assertSystemHide() {
    visibilityTracker.assertHide(
      show: { CGDisplayShowCursor(CGMainDisplayID()) == .success },
      hide: { CGDisplayHideCursor(CGMainDisplayID()) == .success })
  }

  private func restoreSystemCursor() {
    visibilityTracker.restore { CGDisplayShowCursor(CGMainDisplayID()) == .success }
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
    // AppKit can show the cursor behind our back; re-assert every tick.
    assertSystemHide()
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
    visibilityTracker.restore { CGDisplayShowCursor(CGMainDisplayID()) == .success }
    for monitor in [globalMoveMonitor, localMoveMonitor].compactMap({ $0 }) {
      NSEvent.removeMonitor(monitor)
    }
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
