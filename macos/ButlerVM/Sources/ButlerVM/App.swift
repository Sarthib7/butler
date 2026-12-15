import AppKit
import Virtualization

/// The ego-shaped window: one VM display, a glow border while the agent acts,
/// and a status badge. This is the embryo of the agent-computer shell.
final class ShellWindow: NSWindow {
    let machineView = VZVirtualMachineView()
    let glowLayer = CAShapeLayer()
    private var glowTimer: Timer?

    init(machine: VZVirtualMachine, width: Int, height: Int) {
        let frame = NSRect(x: 0, y: 0, width: width + 24, height: height + 64)
        super.init(
            contentRect: frame,
            styleMask: [.titled, .closable, .miniaturizable, .resizable],
            backing: .buffered,
            defer: false
        )
        title = "Butler VM"
        machineView.virtualMachine = machine
        machineView.capturesSystemKeys = false

        let container = NSView(frame: NSRect(x: 0, y: 0, width: frame.width, height: frame.height))
        machineView.frame = NSRect(x: 12, y: 12, width: CGFloat(width), height: CGFloat(height))
        container.addSubview(machineView)

        let badge = NSTextField(labelWithString: "agent computer — booting")
        badge.frame = NSRect(x: 12, y: frame.height - 40, width: frame.width - 24, height: 24)
        badge.textColor = .secondaryLabelColor
        badge.font = .systemFont(ofSize: 12, weight: .medium)
        container.addSubview(badge)

        glowLayer.frame = machineView.frame
        glowLayer.lineWidth = 3
        glowLayer.fillColor = nil
        glowLayer.strokeColor = NSColor.systemOrange.cgColor
        glowLayer.path = CGPath(roundedRect: machineView.bounds, cornerWidth: 6, cornerHeight: 6, transform: nil)
        glowLayer.opacity = 0
        container.wantsLayer = true
        container.layer?.addSublayer(glowLayer)

        contentView = container
        center()
    }

    /// The ego-style signal: an animated breathing border while the agent is acting.
    func setAgentActive(_ active: Bool) {
        glowTimer?.invalidate()
        glowTimer = nil
        if active {
            let animation = CABasicAnimation(keyPath: "opacity")
            animation.fromValue = 0.25
            animation.toValue = 1.0
            animation.duration = 0.9
            animation.autoreverses = true
            animation.repeatCount = .infinity
            glowLayer.add(animation, forKey: "breathe")
        } else {
            glowLayer.removeAllAnimations()
            glowLayer.opacity = 0
        }
    }
}
