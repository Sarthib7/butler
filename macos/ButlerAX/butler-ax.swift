import AppKit
import ApplicationServices
import Carbon
import CoreGraphics
import Foundation
import IOKit.hid
import ScreenCaptureKit
import CryptoKit

struct UIElementOut: Encodable {
  var ref = ""
  let role: String
  let label: String
  let x: Int
  let y: Int
  let w: Int
  let h: Int
}

struct VisualFallbackOut: Encodable {
  let needed: Bool
  let reason: String?
}

struct WindowBoundsOut: Encodable {
  let x: Int
  let y: Int
  let w: Int
  let h: Int
}

struct TreeOut: Encodable {
  let app: String
  let window: String
  let windowBounds: WindowBoundsOut?
  let elements: [UIElementOut]
  let visualFallback: VisualFallbackOut
}

struct EnsureWindowOut: Encodable {
  let app: String
  let window: String
  let windowBounds: WindowBoundsOut?
  let method: String
}

struct ScrollOut: Encodable {
  let ok = true
  let dx: Int32
  let dy: Int32
}

struct MenuItemOut: Encodable {
  let menu: String
  let title: String
}

struct MenuBarOut: Encodable {
  let app: String
  let items: [MenuItemOut]
}

struct PointOut: Encodable {
  let x: Double
  let y: Double
}

struct MouseActionOut: Encodable {
  let start: PointOut
  let end: PointOut
  let method: String?
}

let interactiveRoles: Set<String> = [
  "AXButton", "AXTextField", "AXTextArea", "AXComboBox", "AXPopUpButton",
  "AXCheckBox", "AXRadioButton", "AXMenuButton", "AXTab", "AXLink",
  "AXSearchField", "AXMenuItem",
]

func fail(_ message: String) -> Never {
  fputs(message + "\n", stderr)
  exit(1)
}

func emitJson<T: Encodable>(_ value: T) {
  do {
    FileHandle.standardOutput.write(try JSONEncoder().encode(value))
  } catch {
    fail("json encode failed")
  }
}

func copyAttr(_ el: AXUIElement, _ attr: String, deadline: CFAbsoluteTime? = nil) -> AnyObject? {
  if let deadline {
    let remaining = deadline - CFAbsoluteTimeGetCurrent()
    guard remaining > 0, AXUIElementSetMessagingTimeout(el, Float(remaining)) == .success else { return nil }
  }
  defer {
    if deadline != nil { AXUIElementSetMessagingTimeout(el, 0) }
  }
  var value: CFTypeRef?
  let err = AXUIElementCopyAttributeValue(el, attr as CFString, &value)
  guard err == .success, let value else { return nil }
  return value
}

func asAXElement(_ value: CFTypeRef?) -> AXUIElement? {
  guard let value, CFGetTypeID(value) == AXUIElementGetTypeID() else { return nil }
  return (value as! AXUIElement)
}

func axChildren(_ element: AXUIElement, deadline: CFAbsoluteTime? = nil, limit: Int = .max) -> [AXUIElement] {
  guard limit > 0 else { return [] }
  return (copyAttr(element, kAXChildrenAttribute, deadline: deadline) as? [AnyObject] ?? [])
    .prefix(limit).compactMap { asAXElement($0) }
}

func stringAttr(_ el: AXUIElement, _ attr: String, deadline: CFAbsoluteTime? = nil) -> String {
  if let s = copyAttr(el, attr, deadline: deadline) as? String { return s }
  return ""
}

func pointAttr(_ el: AXUIElement, _ attr: String, deadline: CFAbsoluteTime) -> CGPoint? {
  guard let val = copyAttr(el, attr, deadline: deadline), CFGetTypeID(val) == AXValueGetTypeID() else { return nil }
  var pt = CGPoint.zero
  if AXValueGetValue(val as! AXValue, .cgPoint, &pt) { return pt }
  return nil
}

func sizeAttr(_ el: AXUIElement, _ attr: String, deadline: CFAbsoluteTime) -> CGSize? {
  guard let val = copyAttr(el, attr, deadline: deadline), CFGetTypeID(val) == AXValueGetTypeID() else { return nil }
  var sz = CGSize.zero
  if AXValueGetValue(val as! AXValue, .cgSize, &sz) { return sz }
  return nil
}

func requireAccessibilityTrust() {
  if !AXIsProcessTrusted() {
    fail("macOS Accessibility permission is required for Butler (enable Butler in System Settings -> Privacy & Security -> Accessibility)")
  }
}

func requirePostAccess() {
  if IOHIDCheckAccess(kIOHIDRequestTypePostEvent) != kIOHIDAccessTypeGranted {
    fail("macOS Accessibility permission is required to post input events (enable Butler in System Settings -> Privacy & Security -> Accessibility)")
  }
}

func cursorPosition() -> CGPoint {
  guard let event = CGEvent(source: nil) else { fail("could not read cursor position") }
  return event.location
}

func insideActiveDisplay(_ point: CGPoint) -> Bool {
  for screen in NSScreen.screens {
    guard let num = screen.deviceDescription[NSDeviceDescriptionKey("NSScreenNumber")] as? NSNumber else { continue }
    let bounds = CGDisplayBounds(CGDirectDisplayID(num.uint32Value))
    if point.x >= bounds.origin.x && point.x < bounds.origin.x + bounds.size.width &&
       point.y >= bounds.origin.y && point.y < bounds.origin.y + bounds.size.height {
      return true
    }
  }
  return false
}

func postMotion(_ point: CGPoint, from previous: CGPoint, type: CGEventType) -> Bool {
  guard let event = CGEvent(mouseEventSource: nil, mouseType: type, mouseCursorPosition: point, mouseButton: .left),
        CGWarpMouseCursorPosition(point) == .success else { return false }
  event.setIntegerValueField(.mouseEventDeltaX, value: Int64(point.x - previous.x))
  event.setIntegerValueField(.mouseEventDeltaY, value: Int64(point.y - previous.y))
  event.post(tap: .cghidEventTap)
  return true
}

let easeInOutCubic: (Double) -> Double = { t in
  t < 0.5 ? 4 * t * t * t : 1 - pow(-2 * t + 2, 3) / 2
}

// Minimum-jerk profile: smooth acceleration and deceleration, like a hand-tracked cursor.
let easeMinimumJerk: (Double) -> Double = { t in
  10 * pow(t, 3) - 15 * pow(t, 4) + 6 * pow(t, 5)
}

// S4: BUTLER_MOTION=0 disables interpolated travel (instant warp) for tests/headless.
func motionEnabled() -> Bool {
  ProcessInfo.processInfo.environment["BUTLER_MOTION"] != "0"
}

// Skydive-feel pacing: short hops stay snappy, long travel is distance-scaled, capped at 400 ms.
func naturalMoveDurationMs(_ distance: Double) -> Double {
  guard distance >= 40 else { return 90 }
  return min(400, 180 + min(220, distance / 12))
}

func glide(from start: CGPoint, to target: CGPoint, duration: Double, interval: Double = 0.008,
           ease: (Double) -> Double = easeInOutCubic, post: (CGPoint, CGPoint) -> Bool) -> Bool {
  let startedAt = ProcessInfo.processInfo.systemUptime
  var elapsed = 0.0
  var tick = 1.0
  var previous = start
  repeat {
    let next = min(duration, tick * interval)
    let wait = startedAt + next - ProcessInfo.processInfo.systemUptime
    if wait > 0 { Thread.sleep(forTimeInterval: wait) }
    elapsed = min(duration, max(next, ProcessInfo.processInfo.systemUptime - startedAt))
    let t = duration == 0 ? 1 : elapsed / duration
    let ratio = ease(t)
    let pt = CGPoint(x: start.x + (target.x - start.x) * ratio, y: start.y + (target.y - start.y) * ratio)
    guard post(pt, previous) else { return false }
    previous = pt
    tick = max(tick + 1, floor(elapsed / interval) + 1)
  } while elapsed < duration
  return true
}

func smoothMove(to target: CGPoint) -> (start: CGPoint, end: CGPoint) {
  requirePostAccess()
  guard insideActiveDisplay(target) else { fail("point is outside the active displays") }
  let start = cursorPosition()
  let distance = hypot(target.x - start.x, target.y - start.y)
  let duration = motionEnabled() ? naturalMoveDurationMs(distance) / 1000 : 0
  guard glide(from: start, to: target, duration: duration, interval: 1.0 / 120.0, ease: easeMinimumJerk, post: {
    postMotion($0, from: $1, type: .mouseMoved)
  }) else { fail("could not move cursor") }
  Thread.sleep(forTimeInterval: 0.025)
  return (start, cursorPosition())
}

func dragPoints(_ raw: String) -> [CGPoint] {
  let pairs = raw.split(separator: ";", omittingEmptySubsequences: false)
  guard (2...64).contains(pairs.count) else { fail("drag requires 2 to 64 points") }
  return pairs.map { pair in
    let coordinates = pair.split(separator: ",", omittingEmptySubsequences: false)
    guard coordinates.count == 2, let x = Double(coordinates[0]), let y = Double(coordinates[1]),
          x.isFinite, y.isFinite else { fail("drag points require finite x,y coordinates") }
    let point = CGPoint(x: x, y: y)
    guard insideActiveDisplay(point) else { fail("drag point is outside the active displays") }
    return point
  }
}

func dragAlong(_ points: [CGPoint], durationMs: Int) -> MouseActionOut {
  let cancelOnEOF = ProcessInfo.processInfo.environment["BUTLER_DRAG_CANCEL_ON_EOF"] == "1"
  func cancelled() -> Bool {
    guard cancelOnEOF else { return false }
    var input = pollfd(fd: STDIN_FILENO, events: Int16(POLLIN), revents: 0)
    return poll(&input, 1, 0) != 0
  }
  let first = points[0]
  let moved = smoothMove(to: first)
  guard !cancelled() else { fail("drag cancelled") }
  guard abs(moved.end.x - first.x) <= 3, abs(moved.end.y - first.y) <= 3 else {
    fail("cursor did not reach the first drag point")
  }
  CGWarpMouseCursorPosition(first)
  guard let down = CGEvent(mouseEventSource: nil, mouseType: .leftMouseDown, mouseCursorPosition: first, mouseButton: .left),
        let up = CGEvent(mouseEventSource: nil, mouseType: .leftMouseUp, mouseCursorPosition: points[points.count - 1], mouseButton: .left)
  else { fail("could not create drag events") }
  down.post(tap: .cghidEventTap)
  Thread.sleep(forTimeInterval: 0.015)
  let duration = Double(min(5000, max(0, durationMs))) / 1000 / Double(points.count - 1)
  var reached = first
  var completed = true
  for target in points.dropFirst() {
    if !glide(from: reached, to: target, duration: duration, post: { point, previous in
      guard !cancelled(), postMotion(point, from: previous, type: .leftMouseDragged) else { return false }
      reached = point
      return true
    }) {
      completed = false
      break
    }
  }
  up.location = reached
  up.post(tap: .cghidEventTap)
  guard completed else { fail(cancelled() ? "drag cancelled" : "could not move cursor while dragging") }
  Thread.sleep(forTimeInterval: 0.025)
  let end = cursorPosition()
  return MouseActionOut(start: PointOut(x: first.x, y: first.y), end: PointOut(x: end.x, y: end.y), method: "drag")
}

func clickAt(_ target: CGPoint) -> (start: CGPoint, end: CGPoint) {
  let moved = smoothMove(to: target)
  if let down = CGEvent(mouseEventSource: nil, mouseType: .leftMouseDown, mouseCursorPosition: target, mouseButton: .left) {
    down.post(tap: .cghidEventTap)
  }
  Thread.sleep(forTimeInterval: 0.12) // S4: 120 ms press dwell
  if let up = CGEvent(mouseEventSource: nil, mouseType: .leftMouseUp, mouseCursorPosition: target, mouseButton: .left) {
    up.post(tap: .cghidEventTap)
  }
  Thread.sleep(forTimeInterval: 0.025)
  return (moved.start, cursorPosition())
}

func collectElements(maxItems: Int) -> (app: String, window: String, windowBounds: WindowBoundsOut?, elements: [(AXUIElement, UIElementOut)]) {
  let deadline = CFAbsoluteTimeGetCurrent() + 0.30
  guard let front = NSWorkspace.shared.frontmostApplication else {
    fail("no frontmost application")
  }
  let appEl = AXUIElementCreateApplication(front.processIdentifier)
  let windowEl = asAXElement(copyAttr(appEl, kAXFocusedWindowAttribute, deadline: deadline))
    ?? asAXElement(copyAttr(appEl, kAXMainWindowAttribute, deadline: deadline))
  let windowTitle = windowEl.map { stringAttr($0, kAXTitleAttribute, deadline: deadline) } ?? ""
  var windowBounds: WindowBoundsOut? = nil
  if let win = windowEl,
     let wPos = pointAttr(win, kAXPositionAttribute, deadline: deadline),
     let wSize = sizeAttr(win, kAXSizeAttribute, deadline: deadline),
     wSize.width > 10, wSize.height > 10 {
    windowBounds = WindowBoundsOut(
      x: Int(wPos.x.rounded()),
      y: Int(wPos.y.rounded()),
      w: Int(wSize.width.rounded()),
      h: Int(wSize.height.rounded())
    )
  }

  typealias Node = (element: AXUIElement, depth: Int)
  let bundleID = front.bundleIdentifier?.lowercased() ?? ""
  let pageFirst = ["com.brave.browser", "com.google.chrome", "com.apple.safari"].contains { bundleID.hasPrefix($0) }
  let maxVisit = 2500
  var windowQueue: [Node] = windowEl.map { [($0, 0)] } ?? []
  var pageQueue: [Node] = []
  var windowIndex = 0
  var pageIndex = 0
  var windowResults: [(AXUIElement, UIElementOut)] = []
  var pageResults: [(AXUIElement, UIElementOut)] = []

  while windowIndex + pageIndex < maxVisit,
        (pageFirst ? pageResults.count : windowResults.count) < maxItems,
        CFAbsoluteTimeGetCurrent() < deadline {
    let onPage = pageIndex < pageQueue.count
    let node: Node
    if onPage {
      node = pageQueue[pageIndex]
      pageIndex += 1
    } else if windowIndex < windowQueue.count {
      node = windowQueue[windowIndex]
      windowIndex += 1
    } else {
      break
    }

    let (el, depth) = node
    let role = stringAttr(el, kAXRoleAttribute, deadline: deadline)
    if role == kAXSecureTextFieldSubrole || stringAttr(el, kAXSubroleAttribute, deadline: deadline) == kAXSecureTextFieldSubrole { continue }
    let usePageResult = pageFirst && onPage
    if (usePageResult || windowResults.count < maxItems),
       interactiveRoles.contains(role),
       let pos = pointAttr(el, kAXPositionAttribute, deadline: deadline),
       let size = sizeAttr(el, kAXSizeAttribute, deadline: deadline),
       size.width > 2 && size.height > 2,
       let x = Int(exactly: (pos.x + size.width / 2).rounded()),
       let y = Int(exactly: (pos.y + size.height / 2).rounded()),
       let width = Int(exactly: size.width.rounded()),
       let height = Int(exactly: size.height.rounded()) {
      let rawLabel = [kAXTitleAttribute, kAXDescriptionAttribute, kAXPlaceholderValueAttribute]
        .lazy.map { stringAttr(el, $0, deadline: deadline) }.first { !$0.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty } ?? ""
      guard CFAbsoluteTimeGetCurrent() < deadline else { break }
      let label = String(rawLabel.trimmingCharacters(in: .whitespacesAndNewlines).prefix(80))
      let item = UIElementOut(
        role: role.replacingOccurrences(of: "AX", with: ""),
        label: label,
        x: x,
        y: y,
        w: width,
        h: height
      )
      if usePageResult {
        pageResults.append((el, item))
      } else {
        windowResults.append((el, item))
      }
    }
    if depth < 20, (pageFirst ? pageResults.count : windowResults.count) < maxItems {
      if onPage || role == "AXWebArea" {
        pageQueue.append(contentsOf: axChildren(el, deadline: deadline, limit: maxVisit - pageQueue.count)
          .map { ($0, depth + 1) })
      } else {
        windowQueue.append(contentsOf: axChildren(el, deadline: deadline, limit: maxVisit - windowQueue.count)
          .map { ($0, depth + 1) })
      }
    }
  }

  let results = (pageResults + windowResults).prefix(maxItems).enumerated().map { index, entry in
    let (element, item) = entry
    var metadata = item
    metadata.ref = "@e\(index + 1)"
    return (element, metadata)
  }
  return (front.localizedName ?? "unknown", windowTitle, windowBounds, results)
}

func emitTree(maxItems: Int) {
  let collected = collectElements(maxItems: maxItems)
  let sparse = collected.elements.count <= 2
  emitJson(TreeOut(
    app: collected.app,
    window: collected.window,
    windowBounds: collected.windowBounds,
    elements: collected.elements.map { $0.1 },
    visualFallback: VisualFallbackOut(needed: sparse, reason: sparse ? "sparse_ax_tree" : nil)
  ))
}

func focusedElement(_ root: AXUIElement, deadline: CFAbsoluteTime) -> AXUIElement? {
  return asAXElement(copyAttr(root, kAXFocusedUIElementAttribute, deadline: deadline))
}

func runningApplication(named query: String) -> NSRunningApplication? {
  let lowered = query.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
  return NSWorkspace.shared.runningApplications.first { app in
    app.localizedName?.lowercased() == lowered || app.bundleIdentifier?.lowercased() == lowered
  }
}

func axWindows(_ appEl: AXUIElement, deadline: CFAbsoluteTime) -> [AXUIElement] {
  (copyAttr(appEl, kAXWindowsAttribute, deadline: deadline) as? [AnyObject] ?? []).compactMap { asAXElement($0) }
}

func windowForOutput(_ window: AXUIElement, deadline: CFAbsoluteTime) -> (title: String, bounds: WindowBoundsOut)? {
  let position = pointAttr(window, kAXPositionAttribute, deadline: deadline)
  let size = sizeAttr(window, kAXSizeAttribute, deadline: deadline)
  guard let position, let size, size.width > 10, size.height > 10 else { return nil }
  let bounds = WindowBoundsOut(
    x: Int(position.x.rounded()),
    y: Int(position.y.rounded()),
    w: Int(size.width.rounded()),
    h: Int(size.height.rounded())
  )
  return (stringAttr(window, kAXTitleAttribute, deadline: deadline), bounds)
}

func sendReopenEvent(to app: NSRunningApplication) -> Bool {
  let target = NSAppleEventDescriptor(processIdentifier: app.processIdentifier)
  let event = NSAppleEventDescriptor(
    eventClass: AEEventClass(kCoreEventClass),
    eventID: AEEventID(kAEReopenApplication),
    targetDescriptor: target,
    returnID: AEReturnID(kAutoGenerateReturnID),
    transactionID: AETransactionID(kAnyTransactionID)
  )
  do {
    try event.sendEvent(options: [.noReply], timeout: 1.0)
    return true
  } catch {
    return false
  }
}

func ensureWindow(_ query: String) -> Never {
  requireAccessibilityTrust()
  let name = query.trimmingCharacters(in: .whitespacesAndNewlines)
  guard !name.isEmpty, let app = runningApplication(named: name) else {
    fail("no running application named \(name)")
  }
  let appEl = AXUIElementCreateApplication(app.processIdentifier)
  _ = app.unhide()
  app.activate(options: [.activateAllWindows])
  var method = "existing"
  var sentReopen = false
  let deadline = CFAbsoluteTimeGetCurrent() + 2.5
  while CFAbsoluteTimeGetCurrent() < deadline {
    let probeDeadline = min(deadline, CFAbsoluteTimeGetCurrent() + 0.30)
    for window in axWindows(appEl, deadline: probeDeadline) {
      let minimized = (copyAttr(window, kAXMinimizedAttribute, deadline: probeDeadline) as? Bool) ?? false
      if minimized {
        AXUIElementSetAttributeValue(window, kAXMinimizedAttribute as CFString, kCFBooleanFalse)
      }
      guard let info = windowForOutput(window, deadline: probeDeadline) else { continue }
      AXUIElementPerformAction(window, kAXRaiseAction as CFString)
      emitJson(EnsureWindowOut(
        app: app.localizedName ?? name,
        window: info.title,
        windowBounds: info.bounds,
        method: method
      ))
      exit(0)
    }
    if !sentReopen {
      sentReopen = true
      if sendReopenEvent(to: app) { method = "reopened" }
    }
    Thread.sleep(forTimeInterval: 0.1)
  }
  fail("no visible window for \(name)")
}

let keyMap: [String: CGKeyCode] = [
  "a": 0, "s": 1, "d": 2, "f": 3, "h": 4, "g": 5, "z": 6, "x": 7, "c": 8, "v": 9,
  "b": 11, "q": 12, "w": 13, "e": 14, "r": 15, "y": 16, "t": 17, "1": 18, "2": 19,
  "3": 20, "4": 21, "6": 22, "5": 23, "9": 25, "7": 26, "8": 28, "0": 29, "o": 31,
  "u": 32, "i": 34, "p": 35, "enter": 36, "l": 37, "j": 38, "k": 40, "n": 45, "m": 46,
  "tab": 48, "space": 49, "delete": 51, "escape": 53,
  "left": 123, "right": 124, "down": 125, "up": 126,
]

// MARK: - Live screen stream (interim reference implementation)

/*
 LIVE SCREEN PROTOCOL (keep in sync with the header comment in src/runtime/stream.ts;
 a Blood-built capture binary will replace this subcommand behind the same wire format).

   argv:  butler-ax stream <fps> <maxWidth> <quality>
          fps 1-4 integer, maxWidth 640-1920 integer, quality 0.3-0.95.
   stdout NDJSON, one JSON object per line:
          {"t": <epoch ms>, "hash": "<sha256 hex of the JPEG bytes>",
           "mediaType": "image/jpeg", "data": "<base64 JPEG>", "seq": <optional, ignored>}
          - the reader assigns its own monotonic seq; unknown fields are ignored;
          - lines that are not a valid frame are skipped silently;
          - a frame whose hash equals the previous emitted frame is not re-emitted;
          - a fatal problem is one line {"error": "<message>"} followed by exit code 2
            (same exit for bad args or an unsupported macOS).
   signals: exits 0 on SIGTERM/SIGINT; the reader escalates to SIGKILL after 2 s.
   storage: nothing is written to disk; frames exist only in stdout lines.

 Interim capture method: a timed loop per frame — SCScreenshotManager.captureImage on the
 main display (ScreenCaptureKit, requires Screen Recording permission; this SDK obsoletes
 CGDisplayCreateImage/CGWindowListCreateImage, so hosts older than macOS 14 get the JSON
 error + exit 2 like any unsupported host). Downscale via SCStreamConfiguration width/height,
 JPEG encode + SHA-256 dedup here. A Blood binary replaces this loop later, same wire format.
*/

struct StreamFrameOut: Encodable {
  let t: Int64
  let hash: String
  let mediaType: String
  let data: String
}

func streamFail(_ message: String) -> Never {
  if let data = try? JSONEncoder().encode(["error": message]) {
    var line = data
    line.append(contentsOf: "\n".utf8)
    FileHandle.standardOutput.write(line)
  }
  exit(2)
}

var streamShouldExit = false
func streamSignalHandler(_: Int32) { streamShouldExit = true }

func streamLoop(fps: Int, maxWidth: Int, quality: Double) -> Never {
  guard fps >= 1, fps <= 4 else { streamFail("fps must be an integer from 1 to 4") }
  guard maxWidth >= 640, maxWidth <= 1920 else { streamFail("maxWidth must be an integer from 640 to 1920") }
  guard quality >= 0.3, quality <= 0.95 else { streamFail("quality must be a number from 0.3 to 0.95") }
  guard #available(macOS 14, *) else {
    streamFail("live screen streaming requires macOS 14 or newer (ScreenCaptureKit screenshot API)")
  }
  signal(SIGTERM, streamSignalHandler)
  signal(SIGINT, streamSignalHandler)
  var shareable: SCShareableContent?
  let contentGate = DispatchSemaphore(value: 0)
  SCShareableContent.getExcludingDesktopWindows(false, onScreenWindowsOnly: true) { result, _ in
    shareable = result
    contentGate.signal()
  }
  contentGate.wait()
  guard let content = shareable,
        let display = content.displays.first(where: { $0.displayID == CGMainDisplayID() }) ?? content.displays.first else {
    streamFail("no capturable display; grant Screen Recording permission (System Settings -> Privacy & Security -> Screen Recording)")
  }
  let config = SCStreamConfiguration()
  let scale = min(1.0, Double(maxWidth) / Double(display.width))
  config.width = max(1, Int((Double(display.width) * scale).rounded()))
  config.height = max(1, Int((Double(display.height) * scale).rounded()))
  config.showsCursor = true
  let filter = SCContentFilter(display: display, excludingWindows: [])
  let interval = 1.0 / Double(fps)
  var lastHash = ""
  var nextTick = ProcessInfo.processInfo.systemUptime
  while !streamShouldExit {
    nextTick += interval
    var frameImage: CGImage?
    let frameGate = DispatchSemaphore(value: 0)
    SCScreenshotManager.captureImage(contentFilter: filter, configuration: config) { image, _ in
      frameImage = image
      frameGate.signal()
    }
    frameGate.wait()
    guard let image = frameImage else {
      streamFail("screen capture failed; grant Screen Recording permission (System Settings -> Privacy & Security -> Screen Recording)")
    }
    guard let jpeg = NSBitmapImageRep(cgImage: image)
      .representation(using: .jpeg, properties: [.compressionFactor: quality]) else {
      streamFail("jpeg encoding failed")
    }
    let hash = SHA256.hash(data: jpeg).map { String(format: "%02x", $0) }.joined()
    if hash != lastHash {
      lastHash = hash
      let frame = StreamFrameOut(t: Int64(Date().timeIntervalSince1970 * 1000),
                                 hash: hash, mediaType: "image/jpeg",
                                 data: jpeg.base64EncodedString())
      guard var data = try? JSONEncoder().encode(frame) else { streamFail("json encode failed") }
      data.append(contentsOf: "\n".utf8)
      FileHandle.standardOutput.write(data)
    }
    let wait = nextTick - ProcessInfo.processInfo.systemUptime
    if wait > 0 { Thread.sleep(forTimeInterval: wait) } else { nextTick = ProcessInfo.processInfo.systemUptime }
  }
  exit(0)
}

let args = Array(CommandLine.arguments.dropFirst())
let cmd = args.first ?? "tree"

switch cmd {
case "tree":
  requireAccessibilityTrust()
  let maxItems = min(80, max(5, Int(args.dropFirst().first ?? "40") ?? 40))
  emitTree(maxItems: maxItems)

case "focused":
  requireAccessibilityTrust()
  let deadline = CFAbsoluteTimeGetCurrent() + 0.50
  let front = NSWorkspace.shared.frontmostApplication
  let app = front?.localizedName ?? ""
  let element = front.flatMap { focusedElement(AXUIElementCreateApplication($0.processIdentifier), deadline: deadline) }
    ?? focusedElement(AXUIElementCreateSystemWide(), deadline: deadline)
  if let element {
    let role = stringAttr(element, kAXRoleAttribute, deadline: deadline)
    let label = [kAXTitleAttribute, kAXDescriptionAttribute, kAXPlaceholderValueAttribute]
      .lazy.map { stringAttr(element, $0, deadline: deadline) }.first { !$0.isEmpty } ?? ""
    var value = ""
    if role != kAXSecureTextFieldSubrole && stringAttr(element, kAXSubroleAttribute, deadline: deadline) != kAXSecureTextFieldSubrole {
      let rawValue = copyAttr(element, kAXValueAttribute, deadline: deadline)
      value = rawValue as? String ?? (rawValue as? NSNumber)?.stringValue ?? ""
    }
    emitJson(["app": app, "role": role, "label": label, "value": String(value.prefix(500))])
  } else {
    emitJson(["app": app, "role": "", "label": "", "value": ""])
  }

case "menus":
  requireAccessibilityTrust()
  guard let front = NSWorkspace.shared.frontmostApplication else { fail("no frontmost application") }
  let deadline = CFAbsoluteTimeGetCurrent() + 0.50
  let maxItems = min(120, max(10, Int(args.dropFirst().first ?? "80") ?? 80))
  let appEl = AXUIElementCreateApplication(front.processIdentifier)
  var items: [MenuItemOut] = []
  if let menuBar = asAXElement(copyAttr(appEl, kAXMenuBarAttribute, deadline: deadline)) {
    for top in axChildren(menuBar, deadline: deadline) {
      if CFAbsoluteTimeGetCurrent() >= deadline { break }
      let menuTitle = stringAttr(top, kAXTitleAttribute, deadline: deadline)
      if menuTitle.isEmpty || menuTitle == "Apple" { continue }
      for sub in axChildren(top, deadline: deadline) {
        if CFAbsoluteTimeGetCurrent() >= deadline { break }
        for item in axChildren(sub, deadline: deadline) {
          if items.count >= maxItems || CFAbsoluteTimeGetCurrent() >= deadline { break }
          let title = stringAttr(item, kAXTitleAttribute, deadline: deadline).trimmingCharacters(in: .whitespacesAndNewlines)
          if !title.isEmpty {
            items.append(MenuItemOut(menu: menuTitle, title: title))
          }
        }
      }
      if items.count >= maxItems { break }
    }
  }
  emitJson(MenuBarOut(app: front.localizedName ?? "unknown", items: items))

case "menu-press":
  requireAccessibilityTrust()
  guard args.count >= 3 else { fail("usage: butler-ax menu-press <menu> <item>") }
  let deadline = CFAbsoluteTimeGetCurrent() + 0.50
  let targetMenu = args[1].lowercased()
  let targetItem = args[2].lowercased()
  guard let front = NSWorkspace.shared.frontmostApplication else { fail("no frontmost application") }
  let appEl = AXUIElementCreateApplication(front.processIdentifier)
  guard let menuBar = asAXElement(copyAttr(appEl, kAXMenuBarAttribute, deadline: deadline)) else {
    fail("menu bar unavailable")
  }
  var pressed = false
  for top in axChildren(menuBar, deadline: deadline) {
    if CFAbsoluteTimeGetCurrent() >= deadline { break }
    if stringAttr(top, kAXTitleAttribute, deadline: deadline).lowercased() != targetMenu { continue }
    for sub in axChildren(top, deadline: deadline) {
      if CFAbsoluteTimeGetCurrent() >= deadline { break }
      for item in axChildren(sub, deadline: deadline) {
        if CFAbsoluteTimeGetCurrent() >= deadline { break }
        if stringAttr(item, kAXTitleAttribute, deadline: deadline).trimmingCharacters(in: .whitespacesAndNewlines).lowercased() == targetItem {
          let err = AXUIElementPerformAction(item, kAXPressAction as CFString)
          if err != .success { fail("AXPress failed on menu item (code \(err.rawValue))") }
          pressed = true
          break
        }
      }
      if pressed { break }
    }
    if pressed { break }
  }
  if !pressed { fail("menu item not found: \(args[1]) > \(args[2])") }
  emitJson(["ok": true])

case "ensure-window":
  guard args.count >= 2 else { fail("usage: butler-ax ensure-window <app>") }
  ensureWindow(args[1])

case "position":
  let pt = cursorPosition()
  emitJson(PointOut(x: pt.x, y: pt.y))

case "move":
  guard args.count >= 4, let x = Double(args[1]), let y = Double(args[2]), Int(args[3]) != nil else {
    fail("usage: butler-ax move <x> <y> <durationMs>")
  }
  let res = smoothMove(to: CGPoint(x: x, y: y))
  emitJson(MouseActionOut(start: PointOut(x: res.start.x, y: res.start.y), end: PointOut(x: res.end.x, y: res.end.y), method: "move"))

case "click":
  guard args.count >= 4, let x = Double(args[1]), let y = Double(args[2]), Int(args[3]) != nil else {
    fail("usage: butler-ax click <x> <y> <durationMs>")
  }
  let res = clickAt(CGPoint(x: x, y: y))
  emitJson(MouseActionOut(start: PointOut(x: res.start.x, y: res.start.y), end: PointOut(x: res.end.x, y: res.end.y), method: "click"))

case "drag":
  guard (2...3).contains(args.count), let duration = args.count == 3 ? Int(args[2]) : 400 else {
    fail("usage: butler-ax drag <x1,y1;x2,y2;...> [durationMs]")
  }
  requirePostAccess()
  emitJson(dragAlong(dragPoints(args[1]), durationMs: duration))

case "scroll":
  requirePostAccess()
  guard args.count == 3, let dx = Int32(args[1]), let dy = Int32(args[2]),
        (-2000...2000).contains(dx), (-2000...2000).contains(dy), dx != 0 || dy != 0 else {
    fail("usage: butler-ax scroll <dx> <dy> (integer deltas from -2000 to 2000; at least one nonzero)")
  }
  guard let event = CGEvent(scrollWheelEvent2Source: nil, units: .pixel, wheelCount: 2, wheel1: dy, wheel2: dx, wheel3: 0) else {
    fail("could not create scroll event")
  }
  event.post(tap: .cghidEventTap)
  emitJson(ScrollOut(dx: dx, dy: dy))

case "press":
  guard (2...3).contains(args.count) || args.count == 6 else {
    fail("usage: butler-ax press <@eN> [durationMs] [expectedApp expectedRole expectedLabel]")
  }
  let rawRef = args[1]
  guard rawRef.hasPrefix("@e"), let index = Int(rawRef.dropFirst(2)), index >= 1, rawRef == "@e\(index)" else {
    fail("invalid element ref: \(rawRef)")
  }
  let collected = collectElements(maxItems: max(index, 40))
  let stale = "stale element ref @e\(index): UI changed; run desktop.ui_tree again"
  guard index <= collected.elements.count else {
    fail(args.count == 6 ? stale : "element ref @e\(index) not found (only \(collected.elements.count) elements)")
  }
  let (el, meta) = collected.elements[index - 1]
  if args.count == 6 && (collected.app != args[3] || meta.role != args[4] || meta.label != args[5]) { fail(stale) }
  let target = CGPoint(x: Double(meta.x), y: Double(meta.y))
  let focusRoles: Set<String> = ["TextArea", "TextField", "SearchField", "ComboBox"]
  if focusRoles.contains(meta.role) {
    let clicked = clickAt(target)
    emitJson(MouseActionOut(start: PointOut(x: clicked.start.x, y: clicked.start.y), end: PointOut(x: clicked.end.x, y: clicked.end.y), method: "CGEventClick"))
  } else {
    let moved = smoothMove(to: target)
    let err = AXUIElementPerformAction(el, kAXPressAction as CFString)
    if err == .success {
      emitJson(MouseActionOut(start: PointOut(x: moved.start.x, y: moved.start.y), end: PointOut(x: moved.end.x, y: moved.end.y), method: "AXPress"))
    } else {
      let clicked = clickAt(target)
      emitJson(MouseActionOut(start: PointOut(x: moved.start.x, y: moved.start.y), end: PointOut(x: clicked.end.x, y: clicked.end.y), method: "CGEventClick"))
    }
  }

case "stream":
  guard args.count == 4, let fps = Int(args[1]), let maxWidth = Int(args[2]), let quality = Double(args[3]) else {
    streamFail("usage: butler-ax stream <fps 1-4> <maxWidth 640-1920> <quality 0.3-0.95>")
  }
  streamLoop(fps: fps, maxWidth: maxWidth, quality: quality)

case "key":
  guard args.count >= 2 else { fail("usage: butler-ax key <key> [modifiersCsv]") }
  requirePostAccess()
  let keyName = args[1].lowercased()
  guard let keyCode = keyMap[keyName] else { fail("unsupported key: \(keyName)") }
  var flags: CGEventFlags = []
  if args.count >= 3 && !args[2].isEmpty {
    for mod in args[2].lowercased().split(separator: ",") {
      switch mod {
      case "command", "cmd": flags.insert(.maskCommand)
      case "control", "ctrl": flags.insert(.maskControl)
      case "option", "alt": flags.insert(.maskAlternate)
      case "shift": flags.insert(.maskShift)
      default: fail("unsupported modifier: \(mod)")
      }
    }
  }
  guard let down = CGEvent(keyboardEventSource: nil, virtualKey: keyCode, keyDown: true),
        let up = CGEvent(keyboardEventSource: nil, virtualKey: keyCode, keyDown: false) else {
    fail("could not create keyboard event")
  }
  down.flags = flags
  up.flags = flags
  down.post(tap: .cghidEventTap)
  Thread.sleep(forTimeInterval: 0.02)
  up.post(tap: .cghidEventTap)
  emitJson(["ok": true])

case "type":
  guard args.count >= 2 else { fail("usage: butler-ax type <text>") }
  requirePostAccess()
  let text = args[1]
  let units = Array(text.utf16)
  var offset = 0
  let chunkSize = 16
  while offset < units.count {
    let end = min(units.count, offset + chunkSize)
    var chunk = Array(units[offset..<end])
    guard let down = CGEvent(keyboardEventSource: nil, virtualKey: 0, keyDown: true),
          let up = CGEvent(keyboardEventSource: nil, virtualKey: 0, keyDown: false) else {
      fail("could not create keyboard event")
    }
    chunk.withUnsafeMutableBufferPointer { buf in
      down.keyboardSetUnicodeString(stringLength: buf.count, unicodeString: buf.baseAddress)
      up.keyboardSetUnicodeString(stringLength: buf.count, unicodeString: buf.baseAddress)
    }
    down.post(tap: .cghidEventTap)
    up.post(tap: .cghidEventTap)
    offset = end
    if offset < units.count {
      Thread.sleep(forTimeInterval: 0.004)
    }
  }
  emitJson(["ok": true])

default:
  if let maxItems = Int(cmd) {
    emitTree(maxItems: min(80, max(5, maxItems)))
  } else {
    fail("unknown butler-ax command: \(cmd)")
  }
}
