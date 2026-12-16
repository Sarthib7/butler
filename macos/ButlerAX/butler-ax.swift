import AppKit
import ApplicationServices
import CoreGraphics
import Foundation
import IOKit.hid

struct UIElementOut: Encodable {
  let ref: String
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

struct TreeOut: Encodable {
  let app: String
  let window: String
  let elements: [UIElementOut]
  let visualFallback: VisualFallbackOut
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
  let data = try! JSONEncoder().encode(value)
  FileHandle.standardOutput.write(data)
}

func copyAttr(_ el: AXUIElement, _ attr: String) -> AnyObject? {
  var value: CFTypeRef?
  let err = AXUIElementCopyAttributeValue(el, attr as CFString, &value)
  guard err == .success, let value else { return nil }
  return value
}

func stringAttr(_ el: AXUIElement, _ attr: String) -> String {
  if let s = copyAttr(el, attr) as? String { return s }
  return ""
}

func pointAttr(_ el: AXUIElement, _ attr: String) -> CGPoint? {
  guard let val = copyAttr(el, attr), CFGetTypeID(val) == AXValueGetTypeID() else { return nil }
  var pt = CGPoint.zero
  if AXValueGetValue(val as! AXValue, .cgPoint, &pt) { return pt }
  return nil
}

func sizeAttr(_ el: AXUIElement, _ attr: String) -> CGSize? {
  guard let val = copyAttr(el, attr), CFGetTypeID(val) == AXValueGetTypeID() else { return nil }
  var sz = CGSize.zero
  if AXValueGetValue(val as! AXValue, .cgSize, &sz) { return sz }
  return nil
}

func requirePostAccess() {
  if IOHIDCheckAccess(kIOHIDRequestTypePostEvent) != kIOHIDAccessTypeGranted {
    fail("macOS Accessibility permission is required to post input events")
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

func postMouseMoved(_ point: CGPoint) {
  if let ev = CGEvent(mouseEventSource: nil, mouseType: .mouseMoved, mouseCursorPosition: point, mouseButton: .left) {
    ev.post(tap: .cghidEventTap)
  }
}

func smoothMove(to target: CGPoint, durationMs: Int) -> (start: CGPoint, end: CGPoint) {
  requirePostAccess()
  guard insideActiveDisplay(target) else { fail("point is outside the active displays") }
  let start = cursorPosition()
  let steps = max(1, durationMs / 16)
  for step in 1...steps {
    let ratio = Double(step) / Double(steps)
    let pt = CGPoint(x: start.x + (target.x - start.x) * ratio, y: start.y + (target.y - start.y) * ratio)
    postMouseMoved(pt)
    if step < steps {
      Thread.sleep(forTimeInterval: 0.016)
    }
  }
  postMouseMoved(target)
  Thread.sleep(forTimeInterval: 0.025)
  return (start, cursorPosition())
}

func clickAt(_ target: CGPoint, durationMs: Int) -> (start: CGPoint, end: CGPoint) {
  let moved = smoothMove(to: target, durationMs: durationMs)
  if let down = CGEvent(mouseEventSource: nil, mouseType: .leftMouseDown, mouseCursorPosition: target, mouseButton: .left) {
    down.post(tap: .cghidEventTap)
  }
  Thread.sleep(forTimeInterval: 0.035)
  if let up = CGEvent(mouseEventSource: nil, mouseType: .leftMouseUp, mouseCursorPosition: target, mouseButton: .left) {
    up.post(tap: .cghidEventTap)
  }
  Thread.sleep(forTimeInterval: 0.025)
  return (moved.start, cursorPosition())
}

func collectElements(maxItems: Int) -> (app: String, window: String, elements: [(AXUIElement, UIElementOut)]) {
  guard let front = NSWorkspace.shared.frontmostApplication else {
    fail("no frontmost application")
  }
  let appEl = AXUIElementCreateApplication(front.processIdentifier)
  let windowEl = (copyAttr(appEl, kAXFocusedWindowAttribute) ?? copyAttr(appEl, kAXMainWindowAttribute)) as! AXUIElement?
  let windowTitle = windowEl.map { stringAttr($0, kAXTitleAttribute) } ?? ""

  var results: [(AXUIElement, UIElementOut)] = []
  var visited = 0
  let maxVisit = 650

  func walk(_ el: AXUIElement, _ depth: Int) {
    if results.count >= maxItems || visited >= maxVisit || depth > 8 { return }
    visited += 1
    let role = stringAttr(el, kAXRoleAttribute)
    if interactiveRoles.contains(role),
       let pos = pointAttr(el, kAXPositionAttribute),
       let size = sizeAttr(el, kAXSizeAttribute),
       size.width > 2 && size.height > 2 {
      let rawLabel = [
        stringAttr(el, kAXTitleAttribute),
        stringAttr(el, kAXDescriptionAttribute),
        stringAttr(el, kAXHelpAttribute),
        stringAttr(el, kAXValueAttribute),
      ].first { !$0.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty } ?? ""
      let label = String(rawLabel.trimmingCharacters(in: .whitespacesAndNewlines).prefix(80))
      let ref = "@e\(results.count + 1)"
      let item = UIElementOut(
        ref: ref,
        role: role.replacingOccurrences(of: "AX", with: ""),
        label: label,
        x: Int((pos.x + size.width / 2).rounded()),
        y: Int((pos.y + size.height / 2).rounded()),
        w: Int(size.width.rounded()),
        h: Int(size.height.rounded())
      )
      results.append((el, item))
    }
    if let children = copyAttr(el, kAXChildrenAttribute) as? [AXUIElement] {
      for child in children {
        if results.count >= maxItems || visited >= maxVisit { break }
        walk(child, depth + 1)
      }
    }
  }

  if let windowEl {
    walk(windowEl, 0)
  }
  return (front.localizedName ?? "unknown", windowTitle, results)
}

func emitTree(maxItems: Int) {
  let collected = collectElements(maxItems: maxItems)
  let sparse = collected.elements.count <= 2
  emitJson(TreeOut(
    app: collected.app,
    window: collected.window,
    elements: collected.elements.map { $0.1 },
    visualFallback: VisualFallbackOut(needed: sparse, reason: sparse ? "sparse_ax_tree" : nil)
  ))
}

func focusedElement(_ root: AXUIElement) -> AXUIElement? {
  guard let element = copyAttr(root, kAXFocusedUIElementAttribute),
        CFGetTypeID(element) == AXUIElementGetTypeID() else { return nil }
  return (element as! AXUIElement)
}

let keyMap: [String: CGKeyCode] = [
  "a": 0, "s": 1, "d": 2, "f": 3, "h": 4, "g": 5, "z": 6, "x": 7, "c": 8, "v": 9,
  "b": 11, "q": 12, "w": 13, "e": 14, "r": 15, "y": 16, "t": 17, "1": 18, "2": 19,
  "3": 20, "4": 21, "6": 22, "5": 23, "9": 25, "7": 26, "8": 28, "0": 29, "o": 31,
  "u": 32, "i": 34, "p": 35, "enter": 36, "l": 37, "j": 38, "k": 40, "n": 45, "m": 46,
  "tab": 48, "space": 49, "delete": 51, "escape": 53,
  "left": 123, "right": 124, "down": 125, "up": 126,
]

let args = Array(CommandLine.arguments.dropFirst())
let cmd = args.first ?? "tree"

switch cmd {
case "tree":
  let maxItems = min(80, max(5, Int(args.dropFirst().first ?? "40") ?? 40))
  emitTree(maxItems: maxItems)

case "focused":
  let front = NSWorkspace.shared.frontmostApplication
  let app = front?.localizedName ?? ""
  let element = front.flatMap { focusedElement(AXUIElementCreateApplication($0.processIdentifier)) }
    ?? focusedElement(AXUIElementCreateSystemWide())
  if let element {
    let role = stringAttr(element, kAXRoleAttribute)
    let label = [kAXTitleAttribute, kAXDescriptionAttribute, kAXPlaceholderValueAttribute]
      .lazy.map { stringAttr(element, $0) }.first { !$0.isEmpty } ?? ""
    var value = ""
    if role != kAXSecureTextFieldSubrole && stringAttr(element, kAXSubroleAttribute) != kAXSecureTextFieldSubrole {
      let rawValue = copyAttr(element, kAXValueAttribute)
      value = rawValue as? String ?? (rawValue as? NSNumber)?.stringValue ?? ""
    }
    emitJson(["app": app, "role": role, "label": label, "value": String(value.prefix(500))])
  } else {
    emitJson(["app": app, "role": "", "label": "", "value": ""])
  }

case "menus":
  guard let front = NSWorkspace.shared.frontmostApplication else { fail("no frontmost application") }
  let maxItems = min(120, max(10, Int(args.dropFirst().first ?? "80") ?? 80))
  let appEl = AXUIElementCreateApplication(front.processIdentifier)
  var items: [MenuItemOut] = []
  if let menuBar = copyAttr(appEl, kAXMenuBarAttribute) as! AXUIElement?,
     let topMenus = copyAttr(menuBar, kAXChildrenAttribute) as? [AXUIElement] {
    for top in topMenus {
      let menuTitle = stringAttr(top, kAXTitleAttribute)
      if menuTitle.isEmpty || menuTitle == "Apple" { continue }
      if let subMenus = copyAttr(top, kAXChildrenAttribute) as? [AXUIElement] {
        for sub in subMenus {
          if let children = copyAttr(sub, kAXChildrenAttribute) as? [AXUIElement] {
            for item in children {
              if items.count >= maxItems { break }
              let title = stringAttr(item, kAXTitleAttribute).trimmingCharacters(in: .whitespacesAndNewlines)
              if !title.isEmpty {
                items.append(MenuItemOut(menu: menuTitle, title: title))
              }
            }
          }
        }
      }
      if items.count >= maxItems { break }
    }
  }
  emitJson(MenuBarOut(app: front.localizedName ?? "unknown", items: items))

case "menu-press":
  guard args.count >= 3 else { fail("usage: butler-ax menu-press <menu> <item>") }
  let targetMenu = args[1].lowercased()
  let targetItem = args[2].lowercased()
  guard let front = NSWorkspace.shared.frontmostApplication else { fail("no frontmost application") }
  let appEl = AXUIElementCreateApplication(front.processIdentifier)
  guard let menuBar = copyAttr(appEl, kAXMenuBarAttribute) as! AXUIElement?,
        let topMenus = copyAttr(menuBar, kAXChildrenAttribute) as? [AXUIElement] else {
    fail("menu bar unavailable")
  }
  var pressed = false
  for top in topMenus {
    if stringAttr(top, kAXTitleAttribute).lowercased() != targetMenu { continue }
    if let subMenus = copyAttr(top, kAXChildrenAttribute) as? [AXUIElement] {
      for sub in subMenus {
        if let children = copyAttr(sub, kAXChildrenAttribute) as? [AXUIElement] {
          for item in children {
            if stringAttr(item, kAXTitleAttribute).trimmingCharacters(in: .whitespacesAndNewlines).lowercased() == targetItem {
              let err = AXUIElementPerformAction(item, kAXPressAction as CFString)
              if err != .success { fail("AXPress failed on menu item (code \(err.rawValue))") }
              pressed = true
              break
            }
          }
        }
        if pressed { break }
      }
    }
    if pressed { break }
  }
  if !pressed { fail("menu item not found: \(args[1]) > \(args[2])") }
  emitJson(["ok": true])

case "position":
  let pt = cursorPosition()
  emitJson(PointOut(x: pt.x, y: pt.y))

case "move":
  guard args.count >= 4, let x = Double(args[1]), let y = Double(args[2]), let dur = Int(args[3]) else {
    fail("usage: butler-ax move <x> <y> <durationMs>")
  }
  let res = smoothMove(to: CGPoint(x: x, y: y), durationMs: dur)
  emitJson(MouseActionOut(start: PointOut(x: res.start.x, y: res.start.y), end: PointOut(x: res.end.x, y: res.end.y), method: "move"))

case "click":
  guard args.count >= 4, let x = Double(args[1]), let y = Double(args[2]), let dur = Int(args[3]) else {
    fail("usage: butler-ax click <x> <y> <durationMs>")
  }
  let res = clickAt(CGPoint(x: x, y: y), durationMs: dur)
  emitJson(MouseActionOut(start: PointOut(x: res.start.x, y: res.start.y), end: PointOut(x: res.end.x, y: res.end.y), method: "click"))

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
  guard args.count >= 2 else { fail("usage: butler-ax press <@eN> [durationMs]") }
  let rawRef = args[1].replacingOccurrences(of: "@e", with: "")
  guard let index = Int(rawRef), index >= 1 else { fail("invalid element ref: \(args[1])") }
  let dur = args.count >= 3 ? (Int(args[2]) ?? 200) : 200
  let collected = collectElements(maxItems: max(index, 40))
  guard index <= collected.elements.count else { fail("element ref @e\(index) not found (only \(collected.elements.count) elements)") }
  let (el, meta) = collected.elements[index - 1]
  let target = CGPoint(x: Double(meta.x), y: Double(meta.y))
  let moved = smoothMove(to: target, durationMs: dur)
  let err = AXUIElementPerformAction(el, kAXPressAction as CFString)
  if err == .success {
    emitJson(MouseActionOut(start: PointOut(x: moved.start.x, y: moved.start.y), end: PointOut(x: moved.end.x, y: moved.end.y), method: "AXPress"))
  } else {
    let clicked = clickAt(target, durationMs: 0)
    emitJson(MouseActionOut(start: PointOut(x: moved.start.x, y: moved.start.y), end: PointOut(x: clicked.end.x, y: clicked.end.y), method: "CGEventClick"))
  }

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

default:
  if let maxItems = Int(cmd) {
    emitTree(maxItems: min(80, max(5, maxItems)))
  } else {
    fail("unknown butler-ax command: \(cmd)")
  }
}
