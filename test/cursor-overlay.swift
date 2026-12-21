import CoreGraphics
import Foundation

@main
struct CursorOverlayChecks {
  @MainActor static func main() {
    let actionTags: [(String, String)] = [
      ("Open application Notes", "OPENING"),
      ("Press enter", "CLICKING"),
      ("Click \"Save\" (button)", "CLICKING"),
      ("Move mouse to 10, 20 and click", "CLICKING"),
      ("Move mouse to 10, 20", "MOVING"),
      ("Drag from 0,0 to 10,10", "DRAGGING"),
      ("Type \"hello\" into the focused application", "TYPING"),
      ("Scroll down (0, -400)", "SCROLLING"),
      ("Inspect the visible UI", "READING"),
      ("Read the frontmost application", "READING"),
      ("Trigger menu File > Save", "MENU"),
      ("Do something else", "ACTIVE"),
    ]
    for (readback, expected) in actionTags {
      let state = CursorBadgeModel.forAction(readback)
      precondition(state.visible && state.label == expected && state.tone == .active,
                   "Unexpected action state for \(readback): \(state)")
    }
    let thinking = CursorBadgeModel.working(readback: "ignored", hasActions: false)
    precondition(thinking == CursorBadgeState(visible: true, label: "THINKING", tone: .active))
    let working = CursorBadgeModel.working(readback: "Open application Notes", hasActions: true)
    precondition(working == CursorBadgeState(visible: true, label: "OPENING", tone: .active))
    let approval = CursorBadgeModel.approval(tier: "T2")
    precondition(approval == CursorBadgeState(visible: true, label: "APPROVAL", tone: .approval))
    let critical = CursorBadgeModel.approval(tier: "T3")
    precondition(critical == CursorBadgeState(visible: true, label: "CONFIRM", tone: .critical))
    precondition(CursorBadgeState.hidden == CursorBadgeState(visible: false, label: "", tone: .active))

    var press = CursorPressTracker()
    precondition(press.update(isPressed: false) == nil)
    precondition(press.update(isPressed: true) == .pressed)
    precondition(press.update(isPressed: true) == nil)
    precondition(press.update(isPressed: false) == .released)
    precondition(press.update(isPressed: false) == nil)
    _ = press.update(isPressed: true)
    press.reset()
    precondition(press.update(isPressed: false) == nil)

    var hideCalls = 0
    var showCalls = 0
    var visibility = CursorVisibilityTracker()
    precondition(visibility.requestShow { showCalls += 1; return true } == false)
    precondition(showCalls == 0)
    precondition(visibility.requestHide { hideCalls += 1; return true } == true)
    precondition(visibility.holdsHide)
    precondition(visibility.requestHide { hideCalls += 1; return true } == false)
    precondition(hideCalls == 1)
    precondition(visibility.requestShow { showCalls += 1; return true } == true)
    precondition(!visibility.holdsHide)
    precondition(visibility.requestShow { showCalls += 1; return true } == false)
    precondition(showCalls == 1)
    precondition(visibility.requestHide { hideCalls += 1; return true } == true)
    precondition(hideCalls == 2)

    var failedHide = CursorVisibilityTracker()
    precondition(failedHide.requestHide { false } == false)
    precondition(!failedHide.holdsHide)
    var failedShow = CursorVisibilityTracker()
    precondition(failedShow.requestHide { true } == true)
    precondition(failedShow.requestShow { false } == false)
    precondition(failedShow.holdsHide)
    precondition(failedShow.requestShow { true } == true)
    precondition(!failedShow.holdsHide)

    let screen = CGRect(x: 0, y: 0, width: 1440, height: 900)
    let chip = CGSize(width: 80, height: 20)
    let gap = CursorOverlayLayout.chipGap
    let arrowWidth = CursorOverlayLayout.arrowSize.width

    func checkInside(_ layout: CursorOverlayLayout, visibleFrame: CGRect, label: String) {
      let margin = CursorOverlayLayout.edgeMargin
      let chipScreen = layout.chipFrame.offsetBy(dx: layout.panelFrame.minX, dy: layout.panelFrame.minY)
      precondition(chipScreen.minX >= visibleFrame.minX + margin - 0.001, "\(label): chip left clamp failed")
      precondition(chipScreen.maxX <= visibleFrame.maxX - margin + 0.001, "\(label): chip right clamp failed")
      precondition(chipScreen.minY >= visibleFrame.minY + margin - 0.001, "\(label): chip bottom clamp failed")
      precondition(chipScreen.maxY <= visibleFrame.maxY - margin + 0.001, "\(label): chip top clamp failed")
    }

    func checkTip(_ layout: CursorOverlayLayout, pointer: CGPoint, label: String) {
      precondition(abs(layout.panelFrame.minX + layout.tipPoint.x - pointer.x) < 0.001, "\(label): tip x drift")
      precondition(abs(layout.panelFrame.minY + layout.tipPoint.y - pointer.y) < 0.001, "\(label): tip y drift")
    }

    let centerPointer = CGPoint(x: 700, y: 450)
    let centered = CursorOverlayLayout.solve(pointer: centerPointer, chipSize: chip, visibleFrame: screen)
    precondition(centered.placement == .right)
    precondition(centered.chipFrame.width == 80)
    checkTip(centered, pointer: centerPointer, label: "center")
    checkInside(centered, visibleFrame: screen, label: "center")
    let centeredChip = centered.chipFrame.offsetBy(dx: centered.panelFrame.minX, dy: centered.panelFrame.minY)
    precondition(abs(centeredChip.minX - (centerPointer.x + arrowWidth + gap)) < 0.001)

    let rightEdge = CursorOverlayLayout.solve(pointer: CGPoint(x: 1430, y: 450), chipSize: chip, visibleFrame: screen)
    precondition(rightEdge.placement == .left, "Expected label to flip left near right edge")
    checkTip(rightEdge, pointer: CGPoint(x: 1430, y: 450), label: "right-edge")
    checkInside(rightEdge, visibleFrame: screen, label: "right-edge")
    let rightChip = rightEdge.chipFrame.offsetBy(dx: rightEdge.panelFrame.minX, dy: rightEdge.panelFrame.minY)
    precondition(rightChip.maxX <= 1430 - gap + 0.001, "Left placement should keep chip left of pointer")

    let leftEdge = CursorOverlayLayout.solve(pointer: CGPoint(x: 10, y: 450), chipSize: chip, visibleFrame: screen)
    precondition(leftEdge.placement == .right)
    checkTip(leftEdge, pointer: CGPoint(x: 10, y: 450), label: "left-edge")
    checkInside(leftEdge, visibleFrame: screen, label: "left-edge")

    let bottomEdge = CursorOverlayLayout.solve(pointer: CGPoint(x: 700, y: 1), chipSize: chip, visibleFrame: screen)
    checkTip(bottomEdge, pointer: CGPoint(x: 700, y: 1), label: "bottom-edge")
    checkInside(bottomEdge, visibleFrame: screen, label: "bottom-edge")
    let bottomChip = bottomEdge.chipFrame.offsetBy(dx: bottomEdge.panelFrame.minX, dy: bottomEdge.panelFrame.minY)
    precondition(bottomChip.minY >= 4)

    let topEdge = CursorOverlayLayout.solve(pointer: CGPoint(x: 700, y: 899), chipSize: chip, visibleFrame: screen)
    checkTip(topEdge, pointer: CGPoint(x: 700, y: 899), label: "top-edge")
    checkInside(topEdge, visibleFrame: screen, label: "top-edge")
    let topChip = topEdge.chipFrame.offsetBy(dx: topEdge.panelFrame.minX, dy: topEdge.panelFrame.minY)
    precondition(topChip.maxY <= 896)

    let wideLabel = CursorOverlayLayout.solve(pointer: centerPointer, chipSize: CGSize(width: 300, height: 20), visibleFrame: screen)
    precondition(wideLabel.chipFrame.width == 120)
    let narrowLabel = CursorOverlayLayout.solve(pointer: centerPointer, chipSize: CGSize(width: 10, height: 20), visibleFrame: screen)
    precondition(narrowLabel.chipFrame.width == 44)

    let secondary = CGRect(x: -1920, y: -200, width: 1920, height: 1080)
    let secondaryPointer = CGPoint(x: -1800, y: 100)
    let secondaryLayout = CursorOverlayLayout.solve(pointer: secondaryPointer, chipSize: chip, visibleFrame: secondary)
    precondition(secondaryLayout.panelFrame.minX < 0)
    precondition(secondaryLayout.panelFrame.minX >= secondary.minX)
    checkTip(secondaryLayout, pointer: secondaryPointer, label: "secondary")
    checkInside(secondaryLayout, visibleFrame: secondary, label: "secondary")

    let secondaryRight = CursorOverlayLayout.solve(pointer: CGPoint(x: -10, y: 100), chipSize: chip, visibleFrame: secondary)
    precondition(secondaryRight.placement == .left)
    checkTip(secondaryRight, pointer: CGPoint(x: -10, y: 100), label: "secondary-right")
    checkInside(secondaryRight, visibleFrame: secondary, label: "secondary-right")

    print("Cursor overlay: actual arrow geometry, tags, tones, press, and visibility checks passed")
  }
}
