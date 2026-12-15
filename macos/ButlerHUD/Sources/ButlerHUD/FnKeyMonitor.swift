import AppKit
import Foundation

@MainActor
final class FnKeyMonitor {
  private var globalFlagsMonitor: Any?
  private var localFlagsMonitor: Any?
  private var globalKeyMonitor: Any?
  private var localKeyMonitor: Any?

  private var fnCurrentlyDown = false
  private var fnDirty = false

  var onToggle: (@MainActor () -> Void)?
  var onEscapePressed: (@MainActor () -> Void)?

  func start() {
    globalFlagsMonitor = NSEvent.addGlobalMonitorForEvents(matching: .flagsChanged) { [weak self] event in
      let flags = event.modifierFlags
      Task { @MainActor [weak self] in
        self?.handleFlags(flags)
      }
    }
    localFlagsMonitor = NSEvent.addLocalMonitorForEvents(matching: .flagsChanged) { [weak self] event in
      self?.handleFlags(event.modifierFlags)
      return event
    }
    globalKeyMonitor = NSEvent.addGlobalMonitorForEvents(matching: .keyDown) { [weak self] event in
      let keyCode = event.keyCode
      Task { @MainActor [weak self] in
        self?.handleKeyDown(keyCode: keyCode)
      }
    }
    localKeyMonitor = NSEvent.addLocalMonitorForEvents(matching: .keyDown) { [weak self] event in
      self?.handleKeyDown(keyCode: event.keyCode)
      return event
    }
  }

  func stop() {
    for monitor in [globalFlagsMonitor, localFlagsMonitor, globalKeyMonitor, localKeyMonitor].compactMap({ $0 }) {
      NSEvent.removeMonitor(monitor)
    }
    globalFlagsMonitor = nil
    localFlagsMonitor = nil
    globalKeyMonitor = nil
    localKeyMonitor = nil
  }

  private func handleKeyDown(keyCode: UInt16) {
    if fnCurrentlyDown {
      fnDirty = true
    }
    if keyCode == 53 {
      onEscapePressed?()
    }
  }

  private func handleFlags(_ flags: NSEvent.ModifierFlags) {
    let fnDown = flags.contains(.function)
    let otherModifiers = !flags.intersection([.command, .control, .option, .shift]).isEmpty

    if fnDown && !fnCurrentlyDown {
      fnCurrentlyDown = true
      fnDirty = otherModifiers
    } else if fnDown && otherModifiers {
      fnDirty = true
    } else if !fnDown && fnCurrentlyDown {
      let wasCleanTap = !fnDirty && !otherModifiers
      fnCurrentlyDown = false
      fnDirty = false
      if wasCleanTap {
        onToggle?()
      }
    }
  }
}
