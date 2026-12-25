import AppKit
import Foundation

@MainActor
final class FnKeyMonitor {
  private var globalFlagsMonitor: Any?
  private var localFlagsMonitor: Any?
  private var globalKeyMonitor: Any?
  private var localKeyMonitor: Any?

  private var comboArmed = false
  private var comboDirty = false
  private var lastCleanReleaseAt: CFAbsoluteTime = 0
  private let doubleTapWindow: CFAbsoluteTime = 0.35

  var onToggle: (@MainActor () -> Void)?
  var onEscapePressed: (@MainActor () -> Void)?
  var onLockToggled: (@MainActor () -> Void)?
  var now: @MainActor () -> CFAbsoluteTime = { CFAbsoluteTimeGetCurrent() }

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
    if comboArmed {
      comboDirty = true
    }
    if keyCode == 53 {
      onEscapePressed?()
    }
  }

  func handleFlags(_ flags: NSEvent.ModifierFlags) {
    let fnDown = flags.contains(.function)
    let cmdOrCtrlDown = flags.contains(.command) || flags.contains(.control)
    let extraModifiers = !flags.intersection([.option, .shift]).isEmpty

    if fnDown && cmdOrCtrlDown && !extraModifiers {
      if !comboArmed {
        comboArmed = true
        comboDirty = false
      }
    } else if comboArmed {
      if extraModifiers {
        comboDirty = true
      }
      if !fnDown && !cmdOrCtrlDown {
        let shouldFire = !comboDirty
        comboArmed = false
        comboDirty = false
        if shouldFire {
          let releaseTime = now()
          if lastCleanReleaseAt > 0 && releaseTime - lastCleanReleaseAt <= doubleTapWindow {
            lastCleanReleaseAt = 0
            onLockToggled?()
          } else {
            lastCleanReleaseAt = releaseTime
            onToggle?()
          }
        } else {
          lastCleanReleaseAt = 0
        }
      }
    }
  }
}
