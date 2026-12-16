import AppKit
import ApplicationServices
import Foundation

struct UIElementOut: Encodable {
  let role: String
  let label: String
  let x: Int
  let y: Int
  let w: Int
  let h: Int
}

struct TreeOut: Encodable {
  let app: String
  let window: String
  let elements: [UIElementOut]
}

let interactiveRoles: Set<String> = [
  "AXButton", "AXTextField", "AXTextArea", "AXComboBox", "AXPopUpButton",
  "AXCheckBox", "AXRadioButton", "AXMenuButton", "AXTab", "AXLink",
  "AXSearchField", "AXMenuItem",
]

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

let maxItems = min(80, max(5, Int(CommandLine.arguments.dropFirst().first ?? "40") ?? 40))

guard let front = NSWorkspace.shared.frontmostApplication else {
  fputs("no frontmost application\n", stderr)
  exit(1)
}

let appEl = AXUIElementCreateApplication(front.processIdentifier)
let windowEl = (copyAttr(appEl, kAXFocusedWindowAttribute) ?? copyAttr(appEl, kAXMainWindowAttribute)) as! AXUIElement?
let windowTitle = windowEl.map { stringAttr($0, kAXTitleAttribute) } ?? ""

var results: [UIElementOut] = []
var visited = 0
let maxVisit = 600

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
    results.append(UIElementOut(
      role: role.replacingOccurrences(of: "AX", with: ""),
      label: label,
      x: Int((pos.x + size.width / 2).rounded()),
      y: Int((pos.y + size.height / 2).rounded()),
      w: Int(size.width.rounded()),
      h: Int(size.height.rounded())
    ))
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

let out = TreeOut(app: front.localizedName ?? "unknown", window: windowTitle, elements: results)
let data = try JSONEncoder().encode(out)
FileHandle.standardOutput.write(data)
